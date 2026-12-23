import { paymentSplit, purchaseSplit, purchaseCup, offShopRate, CURRENCIES, withdrawalSplit, withdrawalFields, WITHDRAWAL_METHODS, WITHDRAWAL_KINDS, classifyByMethod, expenseFields, expenseCup, EXPENSE_CATEGORIES } from './payment.js'
import { parseServerDate, CUBA_ZONE } from './dates.js'
import { operationNow } from './operationClock.js'
import { isValidUnit, validQuantity, roundQty, lineTotal, lineUnits } from './units.js'
import { dailyStockFor } from './dailyStock.js'

export const emptyData = () => ({ products: [], sales: [], cash_closes: [], inventory_counts: [], currency_purchases: [], cash_withdrawals: [], expenses: [], rejected_sales: [], cashiers: [], current_period: null })
export const CASH_CLOSE_COVERAGE_VERSION = 1
export const businessDate = (value = operationNow()) => {
  const date = value instanceof Date ? value : parseServerDate(value)
  if (!date) return ''
  return new Intl.DateTimeFormat('sv-SE', { timeZone: CUBA_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}
const normalize = (name) => String(name ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
const round = (n) => Math.round(n * 100) / 100
export const registerFor = (account, device = null) => device ? `shared:${device.id}${device.continuous ? '' : `:${account.split(':')[1]}`}` : `web:${account.split(':')[1]}`
const newest = (rows, field) => [...rows].sort((a, b) => (parseServerDate(b[field])?.getTime() || 0) - (parseServerDate(a[field])?.getTime() || 0))
const upsert = (rows, row, clientKey) => {
  const index = rows.findIndex((r) => r.id === row.id || (clientKey && row[clientKey] && r[clientKey] === row[clientKey]))
  if (index < 0) rows.push(row)
  else rows[index] = { ...rows[index], ...row }
}
const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000
/** Mercancía recibida hoy en esta caja (alta con stock o "añadir stock"), por
 * día y producto. Se guarda en `data.local_entries` para que "Entradas" sea
 * correcta sin conexión y para que sobreviva al acknowledge; el snapshot del
 * servidor reemplaza la base y trae la cifra ya confirmada, sin duplicar. */
function addLocalEntry(data, productId, quantity, at) {
  const qty = Number(quantity)
  const id = Number(productId)
  if (!(qty > 0) || !Number.isFinite(id)) return
  const date = businessDate(at || operationNow())
  if (!date) return
  data.local_entries ||= {}
  const day = (data.local_entries[date] ||= {})
  day[id] = round3((Number(day[id]) || 0) + qty)
}
export function applyOperation(data, op, result = op.result) {
  if (op.kind === 'product') {
    if (op.method === 'DELETE') data.products = data.products.filter((p) => p.id !== op.productId)
    else {
      // Copia: las ventas siguientes mutan el stock y no deben alterar el resultado guardado en la operación.
      const row = structuredClone(result)
      upsert(data.products, row)
      const tracked = !row.unit || Number(row.track_stock ?? 1) === 1
      // Un alta nace con su stock y un "añadir stock" suma mercancía; ambas son
      // entradas del día. Una corrección (stock a mano) no es mercancía recibida.
      // Si el servidor la fusionó con un producto existente (merged), su stock
      // ya estaba allá y no es una entrada nueva.
      if (tracked && op.method === 'POST' && result.merged !== true) addLocalEntry(data, row.id, row.stock, op.queued_at || row.created_at)
      else if (tracked && op.method === 'PUT' && op.body?.add_stock != null) addLocalEntry(data, row.id, op.body.add_stock, op.queued_at)
    }
  } else if (op.kind === 'sale') {
    // A replay of an already downloaded sale must not subtract stock twice.
    if (!data.sales.some((s) => s.client_sale_id === op.body.client_sale_id)) {
      for (const item of op.result.items) {
        const p = data.products.find((p) => p.id === item.product_id)
        if (p && (!p.unit || Number(p.track_stock ?? 1) === 1)) p.stock = Math.max(0, roundQty(p.stock - lineUnits(item)))
      }
    }
    upsert(data.sales, { ...op.result, ...result, items: op.result.items }, 'client_sale_id')
  } else if (op.kind === 'count') {
    if (!data.inventory_counts.some((c) => c.client_count_id === op.body.client_count_id)) {
      for (const item of op.result.items) {
        const p = data.products.find((p) => p.id === item.product_id)
        if (p) p.stock = item.counted
      }
    }
    upsert(data.inventory_counts, result, 'client_count_id')
  } else if (op.kind === 'purchase') {
    upsert(data.currency_purchases ||= [], { ...op.result, ...result }, 'client_purchase_id')
  } else if (op.kind === 'withdrawal') {
    upsert(data.cash_withdrawals ||= [], { ...op.result, ...result }, 'client_withdrawal_id')
  } else if (op.kind === 'withdrawal_void') {
    const w = (data.cash_withdrawals ||= []).find((w) => w.client_withdrawal_id === op.withdrawal_id)
    if (w) w.voided_at = result.voided_at
  } else if (op.kind === 'expense') {
    upsert(data.expenses ||= [], { ...op.result, ...result }, 'client_expense_id')
  } else if (op.kind === 'expense_void') {
    const e = (data.expenses ||= []).find((e) => e.client_expense_id === op.expense_id)
    if (e) {
      e.voided_at = result.voided_at
      if (result.voided_by_email) e.voided_by_email = result.voided_by_email
    }
  } else if (op.kind === 'close') {
    for (const sale of data.sales) if (op.saleIds.includes(sale.id)) sale.cash_close_id = result.id
    for (const purchase of data.currency_purchases || []) if (op.purchaseIds?.includes(purchase.id)) purchase.cash_close_id = result.id
    for (const withdrawal of data.cash_withdrawals || []) if (op.withdrawalIds?.includes(withdrawal.id)) withdrawal.cash_close_id = result.id
    upsert(data.cash_closes, result, 'client_close_id')
  } else if (op.kind === 'review') {
    const sale = data.rejected_sales.find((s) => s.id === op.productId)
    if (sale) sale.reviewed_at = op.result.reviewed_at
  }
  return data
}
export function project(state) {
  // Sin operaciones pendientes no hay nada que proyectar: devolver la base
  // evita clonar todo el historial en cada lectura. Las operaciones solo
  // necesitan copiar las entidades que realmente mutan.
  const kinds = new Set(state.outbox.map((op) => op.kind))
  if (kinds.size === 0) return state.base
  const data = { ...state.base }
  const copyRows = (key) => { data[key] = (state.base[key] || []).map((row) => ({ ...row })) }
  if (kinds.has('product') || kinds.has('sale') || kinds.has('count')) copyRows('products')
  if (kinds.has('sale') || kinds.has('review')) copyRows('sales')
  if (kinds.has('count')) copyRows('inventory_counts')
  if (kinds.has('purchase') || kinds.has('close')) copyRows('currency_purchases')
  if (kinds.has('withdrawal') || kinds.has('withdrawal_void') || kinds.has('close')) copyRows('cash_withdrawals')
  if (kinds.has('expense') || kinds.has('expense_void')) copyRows('expenses')
  if (kinds.has('close')) copyRows('cash_closes')
  if (kinds.has('review')) copyRows('rejected_sales')
  if (kinds.has('product')) data.local_entries = structuredClone(state.base.local_entries || {})
  for (const op of state.outbox) applyOperation(data, op)
  return data
}

// Aplica una página de /api/sync/snapshot (modo incremental) sobre la base.
// Es idempotente: repetir una página deja los mismos datos. El catálogo, los
// cajeros, el stock del día y los rechazados vienen completos en cada página.
export function applyChanges(base, page) {
  const copy = (key) => {
    if (Array.isArray(base[key])) base[key] = base[key].map((row) => ({ ...row }))
    else base[key] = []
  }
  if (Array.isArray(page.products)) base.products = page.products
  if (Array.isArray(page.cashiers)) base.cashiers = page.cashiers
  if (page.daily_stock !== undefined) {
    base.daily_stock = page.daily_stock
    // La cifra confirmada ya incluye lo que estaba en `local_entries`; las
    // operaciones aún pendientes lo vuelven a sumar al proyectar.
    base.local_entries = {}
  }
  if (page.current_period !== undefined) base.current_period = page.current_period
  if (page.current_periods !== undefined) base.current_periods = page.current_periods
  if (page.shared_device !== undefined) base.shared_device = page.shared_device
  const reconcileState = (key, states, { withdrawal = false } = {}) => {
    if (!Array.isArray(states) || !states.length) return
    copy(key)
    for (const state of states) {
      const row = base[key].find((entry) => Number(entry.id) === Number(state.id))
      if (!row) continue
      // Prefer the real close link; older servers only send the closed bit.
      // A pending local close remains authoritative until its outbox is acked.
      if (Object.hasOwn(state, 'cash_close_id')) {
        if (!(Number(row.cash_close_id) < 0)) row.cash_close_id = state.cash_close_id
        delete row.server_closed
      } else {
        row.server_closed = Number(state.closed) === 1
      }
      if (withdrawal) {
        if (Object.hasOwn(state, 'voided_at')) row.voided_at = state.voided_at
        else row.server_voided = Number(state.voided) === 1
      }
    }
  }
  if (Array.isArray(page.rejected_sales)) base.rejected_sales = page.rejected_sales
  if (page.sales?.length) { copy('sales'); for (const sale of page.sales) upsert(base.sales, sale, 'client_sale_id') }
  if (page.inventory_counts?.length) { copy('inventory_counts'); for (const count of page.inventory_counts) upsert(base.inventory_counts, count, 'client_count_id') }
  if (page.currency_purchases?.length) { copy('currency_purchases'); for (const purchase of page.currency_purchases) upsert(base.currency_purchases, purchase, 'client_purchase_id') }
  if (page.cash_withdrawals?.length) { copy('cash_withdrawals'); for (const withdrawal of page.cash_withdrawals) upsert(base.cash_withdrawals, withdrawal, 'client_withdrawal_id') }
  // Los gastos llegan solo cuando el cliente pidió el cursor (after_expense).
  if (page.expenses?.length) { copy('expenses'); base.expenses ||= []; for (const expense of page.expenses) upsert(base.expenses, expense, 'client_expense_id') }
  // Anulaciones de gastos hechas en otro aparato. Sin gaveta no hay
  // cash_close_id: solo importa voided_at.
  for (const state of page.expense_states || []) {
    copy('expenses')
    base.expenses ||= []
    const row = base.expenses.find((entry) => Number(entry.id) === Number(state.id))
    if (!row) continue
    if (Object.hasOwn(state, 'voided_at')) row.voided_at = state.voided_at
    else row.server_voided = Number(state.voided) === 1
  }
  for (const [key, rows, withdrawal = false] of [
    ['sales', page.sales, false], ['currency_purchases', page.currency_purchases, false], ['cash_withdrawals', page.cash_withdrawals, true],
  ]) for (const incoming of rows || []) {
    const row = base[key].find((entry) => Number(entry.id) === Number(incoming.id)
      || (incoming.client_sale_id && entry.client_sale_id === incoming.client_sale_id)
      || (incoming.client_purchase_id && entry.client_purchase_id === incoming.client_purchase_id)
      || (incoming.client_withdrawal_id && entry.client_withdrawal_id === incoming.client_withdrawal_id))
    if (!row || !Object.hasOwn(incoming, 'cash_close_id')) continue
    if (!(Number(row.cash_close_id) < 0)) row.cash_close_id = incoming.cash_close_id
    delete row.server_closed
    if (withdrawal) {
      row.voided_at = incoming.voided_at ?? null
      delete row.server_voided
    }
  }
  reconcileState('sales', page.sale_states)
  reconcileState('currency_purchases', page.purchase_states)
  reconcileState('cash_withdrawals', page.withdrawal_states, { withdrawal: true })
  const covered = { sales: new Map(), currency_purchases: new Map(), cash_withdrawals: new Map() }
  if (page.cash_closes?.length) {
    copy('cash_closes')
    for (const close of page.cash_closes) {
      upsert(base.cash_closes, close, 'client_close_id')
      for (const [key, ids] of [['sales', close.covered_sale_ids], ['currency_purchases', close.covered_purchase_ids], ['cash_withdrawals', close.covered_withdrawal_ids]]) {
        if (Array.isArray(ids)) for (const id of ids) covered[key].set(Number(id), close.id)
      }
    }
  }
  for (const [key, ids] of Object.entries(covered)) {
    if (!ids.size) continue
    copy(key)
    base[key] = base[key].map((row) => ids.has(Number(row.id)) ? { ...row, cash_close_id: ids.get(Number(row.id)) } : row)
  }
  for (const correction of page.sale_corrections || []) {
    if (correction.sale) { copy('sales'); upsert(base.sales, correction.sale, 'client_sale_id') }
    else {
      copy('sales')
      base.sales = base.sales.filter((sale) =>
        Number(sale.id) !== Number(correction.sale_id)
        && (!correction.client_sale_id || sale.client_sale_id !== correction.client_sale_id))
    }
    if (correction.cash_close) { copy('cash_closes'); upsert(base.cash_closes, correction.cash_close, 'client_close_id') }
  }
  for (const correction of page.cash_close_corrections || []) {
    if (correction.cash_close) { copy('cash_closes'); upsert(base.cash_closes, correction.cash_close, 'client_close_id') }
  }
  if (page.cash_close_coverage_version != null) base.cash_close_coverage_version = page.cash_close_coverage_version
  return base
}
// Una página de historial solo toca las entidades históricas: nunca reemplaza
// el catálogo, el stock del día ni el periodo abierto que ya están al día.
export function applyHistory(base, page) {
  return applyChanges(base, {
    sales: page.sales,
    cash_closes: page.cash_closes,
    inventory_counts: page.inventory_counts,
    currency_purchases: page.currency_purchases,
    cash_withdrawals: page.cash_withdrawals,
    expenses: page.expenses,
    sale_corrections: page.sale_corrections,
    cash_close_corrections: page.cash_close_corrections,
    cash_close_coverage_version: page.cash_close_coverage_version,
  })
}
export function replaceProductId(state, from, to) {
  state.base.products = (state.base.products || []).map((p) => p.id === from ? { ...p, id: to } : p)

  for (const op of state.outbox) {
    if (op.productId === from) {
      op.productId = to
      op.path = `/api/products/${to}`
      if (op.result?.id === from) op.result.id = to
    }
    for (const item of [...(op.body.items || []), ...(op.result.items || [])]) {
      if (item.product_id === from) item.product_id = to
    }
  }
}
const copyOperationBase = (base, kind) => {
  const copy = (key) => { base[key] = (base[key] || []).map((row) => ({ ...row })) }
  if (kind === 'product' || kind === 'sale' || kind === 'count') copy('products')
  if (kind === 'sale' || kind === 'review') copy('sales')
  if (kind === 'count') copy('inventory_counts')
  if (kind === 'purchase' || kind === 'close') copy('currency_purchases')
  if (kind === 'withdrawal' || kind === 'withdrawal_void' || kind === 'close') copy('cash_withdrawals')
  if (kind === 'expense' || kind === 'expense_void') copy('expenses')
  if (kind === 'close') copy('cash_closes')
  if (kind === 'review') copy('rejected_sales')
  if (kind === 'product') base.local_entries = structuredClone(base.local_entries || {})
}
export function acknowledgeOperation(state, opId, result) {
  const op = state.outbox.find((o) => o.id === opId)
  if (!op) return state
  copyOperationBase(state.base, op.kind)
  if (op.kind === 'product' && op.method === 'POST') {
    state.productIds ||= {}
    state.productIds[op.result.id] = Number(result.id)
    replaceProductId(state, op.result.id, Number(result.id))
  }
  if (op.kind === 'sale') {
    for (const pending of state.outbox) {
      if (pending.saleIds) pending.saleIds = pending.saleIds.map((id) => id === op.result.id ? Number(result.id) : id)
    }
  }
  if (op.kind === 'purchase') {
    for (const pending of state.outbox) {
      if (pending.purchaseIds) pending.purchaseIds = pending.purchaseIds.map((id) => id === op.result.id ? Number(result.id) : id)
    }
  }
  if (op.kind === 'withdrawal') {
    for (const pending of state.outbox) {
      if (pending.withdrawalIds) pending.withdrawalIds = pending.withdrawalIds.map((id) => id === op.result.id ? Number(result.id) : id)
    }
  }
  applyOperation(state.base, op, result)
  state.outbox = state.outbox.filter((o) => o.id !== opId)
  return state
}
const assert = (ok, error) => { if (!ok) throw new Error(error) }
const number = (n) => Number.isFinite(Number(n)) && Number(n) >= 0
const productById = (data, id) => {
  const p = data.products.find((p) => p.id === Number(id))
  assert(p, 'Producto no encontrado')
  return p
}
export function openSales(data, account, wholeShop = false, email = null) {
  const accountId = Number(account.split(':')[1])
  const belongsToAccount = (row) => Number(row.account_id) === accountId
    || (row.account_id == null && email && row.account_email === email)
  const scoped = (row) => wholeShop || (data.shared_device
    ? row.register_id === registerFor(account, data.shared_device)
    : belongsToAccount(row) && (row.register_id === registerFor(account) || row.register_id == null))
  return data.sales.filter((s) => s.cash_close_id == null && !s.server_closed && scoped(s))
}
export function openPurchases(data, account, wholeShop = false, email = null) {
  const accountId = Number(account.split(':')[1])
  const belongsToAccount = (row) => Number(row.account_id) === accountId
    || (row.account_id == null && email && row.account_email === email)
  const scoped = (row) => wholeShop || (data.shared_device
    ? row.register_id === registerFor(account, data.shared_device)
    : belongsToAccount(row) && (row.register_id === registerFor(account) || row.register_id == null))
  return (data.currency_purchases || []).filter((p) => p.cash_close_id == null && !p.server_closed && scoped(p))
}
export function openWithdrawals(data, account, wholeShop = false, email = null) {
  const accountId = Number(account.split(':')[1])
  const register = registerFor(account, data.shared_device)
  return (data.cash_withdrawals || []).filter((w) => {
    if (w.cash_close_id != null || w.voided_at != null || w.server_closed || w.server_voided) return false
    if (wholeShop) return true
    if (data.shared_device) return w.register_id === register
    const ownAccount = Number(w.account_id) === accountId || (w.account_id == null && email && w.account_email === email)
    return w.register_id === register || (w.register_id == null && ownAccount)
  })
}
export function prepareOperation(data, method, path, body, ctx) {
  const owner = ctx.user.role !== 'cajero'
  const now = ctx.now || new Date().toISOString()
  const meta = { account_email: ctx.user.email, account_id: Number(ctx.account.split(':')[1]) }
  const op = { account_key: ctx.account, id: ctx.newId(), method, path, body: structuredClone(body), queued_at: now, result: {} }
  if (path === '/api/products' || /^\/api\/products\/-?\d+$/.test(path)) {
    assert(owner || method === 'POST' || (method === 'PUT' && Object.keys(body).every((key) => key === 'sale_price' || key === 'add_stock')), 'Solo el dueño puede cambiar otros datos o borrar productos')
    if (method === 'PUT' && 'sale_price' in body) assert(body.sale_price != null && body.sale_price !== '' && number(body.sale_price), 'El precio de venta no es válido')
    op.kind = 'product'
    if (method === 'DELETE') {
      const previous = productById(data, path.split('/').pop())
      op.productId = previous.id
      op.before = { name: previous.name, sale_price: previous.sale_price, purchase_price: previous.purchase_price, stock: previous.stock, unit: previous.unit ?? null }
      op.result = { success: true }
      return op
    }
    const previous = method === 'PUT' ? productById(data, path.split('/').pop()) : null
    const { add_stock: addStock, ...rest } = body
    const p = { ...(previous || {}), ...rest }
    if (previous && addStock != null && addStock !== '') {
      assert(!previous.unit || Number(previous.track_stock ?? 1) === 1, 'Este producto no lleva control de stock')
      assert(Number(addStock) > 0 && validQuantity(addStock, previous.unit || null), 'La cantidad a añadir no es válida')
      p.stock = Math.round((Number(previous.stock) + Number(addStock)) * 1000) / 1000
    }
    assert(typeof p.name === 'string' && p.name.trim(), 'Falta el nombre del producto')
    assert(number(p.sale_price) && number(p.purchase_price ?? 0), 'Los precios deben ser números mayores o iguales a 0')
    assert(isValidUnit(p.unit), 'La unidad de medida no es válida (kg, g o lb)')
    // Solo un producto por peso puede no llevar stock; nace sin control salvo que se pida.
    const trackStock = !p.unit ? 1 : (body.track_stock === undefined ? (previous ? (Number(previous.track_stock ?? 1) === 1 ? 1 : 0) : 0) : (body.track_stock ? 1 : 0))
    if (!trackStock) p.stock = 0
    assert(validQuantity(p.stock ?? 0, p.unit || null), p.unit ? 'El stock debe ser un número mayor o igual a 0 (hasta 3 decimales)' : 'El stock debe ser un entero mayor o igual a 0')
    // Paquete: solo productos sin unidad, pack_size >= 2, pack_price >= 0.
    let packSize = undefined, packPrice = undefined
    if ('pack_size' in body) {
      const raw = body.pack_size
      if (raw === null || raw === '' || Number(raw) === 0) {
        packSize = null
        packPrice = null
      } else {
        const size = Number(raw)
        assert(Number.isInteger(size) && size >= 2 && size <= 10000, 'El paquete debe traer un número entero de unidades (2 o más)')
        assert(!p.unit, 'Un producto por peso no se vende por paquete')
        const price = Number(body.pack_price)
        assert(Number.isFinite(price) && price >= 0, 'Falta el precio del paquete')
        packSize = size
        packPrice = price
      }
    } else if (previous) {
      // No vino pack_size: conservar lo que había.
      packSize = previous.pack_size
      packPrice = previous.pack_price
    }
    // Si el producto se convierte a peso, eliminar paquete.
    if (p.unit) { packSize = null; packPrice = null }
    // Código de barras: mismas reglas que el servidor (lib/units.js). Vacío
    // significa "sin código" y se guarda como null; el tipo no se adivina aquí.
    let barcode
    if ('barcode' in body) {
      const raw = body.barcode
      barcode = raw == null || raw === '' ? null : (typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : false)
      if (barcode === '') barcode = null
      assert(barcode === null || (typeof barcode === 'string' && barcode.length <= 64), 'El código de barras no es válido (máximo 64 caracteres)')
    }
    if (!previous) {
      const existing = data.products.find((p) => normalize(p.name) === normalize(body.name))
      if (existing) {
        // El nombre ya existe: gana lo que había (mismo criterio del servidor).
        // El único dato nuevo que vale la pena subir es un código de barras
        // que el existente no tiene — re-registrar con el escáner le asigna el
        // suyo — y sube como edición del producto existente, no como alta.
        if (barcode && !existing.barcode) {
          return prepareOperation(data, 'PUT', `/api/products/${existing.id}`, {
            name: existing.name,
            purchase_price: existing.purchase_price,
            sale_price: existing.sale_price,
            stock: existing.stock,
            unit: existing.unit || null,
            track_stock: Number(existing.track_stock ?? 1) === 1,
            pack_size: existing.pack_size ?? null,
            pack_price: existing.pack_price ?? null,
            barcode,
          }, ctx)
        }
        return { ...op, kind: 'noop', result: { ...existing, merged: true } }
      }
    }
    op.productId = previous?.id
    if (previous) op.before = owner ? { name: previous.name, sale_price: previous.sale_price, purchase_price: previous.purchase_price, stock: previous.stock, unit: previous.unit ?? null, barcode: previous.barcode ?? null } : { sale_price: previous.sale_price }
    // La unidad viaja siempre en las altas y ediciones del dueño: si se omitiera,
    // una edición que no la menciona (p. ej. la importación) la dejaría en blanco.
    if (!previous || owner) { op.body.unit = p.unit || null; op.body.track_stock = trackStock; op.body.pack_size = packSize; op.body.pack_price = packPrice; if (barcode !== undefined) op.body.barcode = barcode }
    // La entrada de mercancía sube como cantidad a sumar, nunca como stock final:
    // si otra caja vendió mientras tanto, un total absoluto pisaría esas ventas.
    if (addStock != null && addStock !== '') { delete op.body.stock; op.body.add_stock = Number(addStock) }
    op.result = { ...p, id: previous?.id ?? ctx.localId(), name: p.name.trim().replace(/\s+/g, ' '), sale_price: Number(p.sale_price), purchase_price: Number(p.purchase_price ?? 0), stock: Number(p.stock ?? 0), unit: p.unit || null, track_stock: trackStock, pack_size: packSize ?? null, pack_price: packPrice ?? null, barcode: (barcode !== undefined ? barcode : previous?.barcode) ?? null, created_by_email: previous?.created_by_email ?? ctx.user.email, ...(!previous && { created_at: now }) }
  } else if (path === '/api/sales') {
    op.kind = 'sale'
    op.body.client_sale_id ||= ctx.newId()
    const existing = data.sales.find((s) => s.client_sale_id === op.body.client_sale_id)
    if (existing) return { ...op, kind: 'noop', result: existing }
    assert(Array.isArray(body.items) && body.items.length, 'La venta debe tener productos')
    assert(['efectivo', 'transferencia', 'mixto', 'divisa'].includes(body.payment_method), 'Forma de pago inválida')
    // Mismas reglas que el servidor (server/lib/payment.js): si aquí se
    // aceptara una divisa que allá se rechaza, la venta quedaría cobrada en el
    // teléfono y rechazada al subir.
    if (body.payment_method === 'divisa') {
      assert(CURRENCIES.includes(body.foreign_currency), 'Moneda inválida: solo USD o EUR')
      assert(number(body.foreign_amount) && Number(body.foreign_amount) > 0, 'Falta cuántos dólares o euros entregó el cliente')
      assert(number(body.exchange_rate) && Number(body.exchange_rate) > 0, 'Falta la tasa de cambio del cobro')
      op.body.foreign_amount = round(Number(body.foreign_amount))
      op.body.exchange_rate = Number(body.exchange_rate)
      op.body.shop_rate = body.shop_rate == null ? null : Number(body.shop_rate)
    } else {
      for (const key of ['foreign_currency', 'foreign_amount', 'exchange_rate', 'shop_rate']) delete op.body[key]
    }
    const remaining = new Map(data.products.map((p) => [p.id, p.stock]))
    const items = body.items.map((item, index) => {
      const p = productById(data, item.product_id)
      assert(validQuantity(item.quantity, p.unit || null, 0.001), p.unit ? `Cantidad inválida para ${p.name} (usa hasta 3 decimales)` : `${p.name} se vende por unidades enteras`)
      assert(number(item.unit_price), 'Precio inválido')
      // Paquete: quantity son paquetes enteros, precio y costo van por paquete.
      const pack = item.pack_size == null ? null : Number(item.pack_size)
      if (pack !== null) assert(!p.unit && Number.isInteger(pack) && pack >= 2, `Paquete inválido para ${p.name}`)
      const units = lineUnits(item)
      // Un producto por peso nunca bloquea la venta (igual que el servidor).
      if (!p.unit) assert(remaining.get(p.id) >= units, `Stock insuficiente para ${p.name}`)
      remaining.set(p.id, Math.max(0, roundQty(remaining.get(p.id) - units)))
      if (pack) return { ...item, id: index, pack_size: pack, product_name: `${p.name} (paquete de ${pack})`, unit_cost: round(Number(p.purchase_price || 0) * pack) }
      return { ...item, id: index, product_name: p.name, unit_cost: Number(p.purchase_price || 0) }
    })
    const total = round(items.reduce((n, i) => n + lineTotal(i.quantity, i.unit_price), 0))
    if (body.payment_method !== 'efectivo') {
      delete op.body.cash_received
    } else if (body.cash_received != null) {
      assert(number(body.cash_received) && round(Number(body.cash_received)) >= total, 'El efectivo recibido no puede ser menor que el total')
      op.body.cash_received = round(Number(body.cash_received))
    }
    if (body.payment_method === 'mixto') assert(number(body.transfer_amount) && body.transfer_amount > 0 && body.transfer_amount < total, 'Monto transferido inválido')
    const split = paymentSplit({ ...op.body, total })
    assert(ctx.user.transfer_limit == null || split.transfer <= Number(ctx.user.transfer_limit), 'Transferencia por encima del límite')
    op.body.sold_at = now
    op.body.register_id = data.shared_device ? registerFor(ctx.account, data.shared_device) : 'web'
    op.result = { ...op.body, ...meta, id: ctx.localId(), items, total, profit: round(items.reduce((n, i) => n + lineTotal(i.quantity, i.unit_price - i.unit_cost), 0)), created_at: now, register_id: registerFor(ctx.account, data.shared_device), cash_close_id: null, pending: true }
  } else if (path === '/api/currency-purchases') {
    op.kind = 'purchase'
    op.body.client_purchase_id ||= ctx.newId()
    const existing = (data.currency_purchases || []).find((p) => p.client_purchase_id === op.body.client_purchase_id)
    if (existing) return { ...op, kind: 'noop', result: existing }
    // Mismas reglas que el servidor (server/lib/payment.js, purchaseFields).
    op.body.kind = body.kind == null ? 'compra' : body.kind
    assert(op.body.kind === 'compra' || op.body.kind === 'venta', 'Tipo inválido: compra o venta')
    assert(CURRENCIES.includes(body.foreign_currency), 'Moneda inválida: solo USD o EUR')
    assert(number(body.foreign_amount) && round(Number(body.foreign_amount)) > 0, `Falta cuántos dólares o euros se ${op.body.kind === 'venta' ? 'venden' : 'compran'}`)
    assert(number(body.exchange_rate) && Number(body.exchange_rate) > 0, `Falta la tasa de la ${op.body.kind}`)
    op.body.foreign_amount = round(Number(body.foreign_amount))
    op.body.exchange_rate = Number(body.exchange_rate)
    op.body.shop_rate = body.shop_rate == null ? null : Number(body.shop_rate)
    delete op.body.cup_amount
    op.body.sold_at = now
    op.body.register_id = data.shared_device ? registerFor(ctx.account, data.shared_device) : 'web'
    op.result = { ...op.body, ...meta, id: ctx.localId(), cup_amount: purchaseCup(op.body.foreign_amount, op.body.exchange_rate), created_at: now, register_id: registerFor(ctx.account, data.shared_device), cash_close_id: null, pending: true }
  } else if (path === '/api/cash-withdrawals') {
    op.kind = 'withdrawal'
    if (!owner) {
      // Cajeros: solo efectivo y con nota obligatoria
      assert(body.method === 'efectivo', 'Los cajeros solo pueden sacar efectivo')
      const note = body.note == null ? null : String(body.note).trim()
      assert(note && note.length >= 3, 'Escribe para qué fue el dinero')
      body.note = note
    }
    op.body.client_withdrawal_id ||= ctx.newId()
    const existing = (data.cash_withdrawals || []).find((w) => w.client_withdrawal_id === op.body.client_withdrawal_id)
    if (existing) return { ...op, kind: 'noop', result: existing }
    const fields = withdrawalFields(body)
    op.body.method = fields.method
    op.body.amount = fields.amount
    op.body.note = fields.note
    // Sin tipo no se añade la propiedad: los cuerpos de los cajeros no cambian.
    if (fields.kind !== null) op.body.kind = fields.kind
    op.body.withdrawn_at = now
    op.body.register_id = data.shared_device ? registerFor(ctx.account, data.shared_device) : 'web'
    op.result = { ...op.body, ...meta, id: ctx.localId(), created_at: now, register_id: registerFor(ctx.account, data.shared_device), cash_close_id: null, voided_at: null, pending: true }
  } else if (/^\/api\/cash-withdrawals\/[\w-]+\/void$/.test(path)) {
    op.kind = 'withdrawal_void'
    const withdrawalId = path.split('/')[3]
    const withdrawal = (data.cash_withdrawals || []).find((w) => w.client_withdrawal_id === withdrawalId)
    assert(withdrawal, 'Extracción no encontrada')
    if (withdrawal.voided_at) return { ...op, kind: 'noop', result: { ...withdrawal, voided_at: withdrawal.voided_at } }
    assert(withdrawal.cash_close_id == null, 'Esta extracción ya entró en un cierre de caja y no se puede anular')
    if (!owner) {
      // Cajero: solo puede anular las suyas
      const accountId = Number(ctx.account.split(':')[1])
      assert(Number(withdrawal.account_id) === accountId, 'Solo puedes anular tus propias salidas')
    }
    op.withdrawal_id = withdrawalId
    op.result = { ...withdrawal, voided_at: now }
  } else if (path === '/api/accounting/expenses') {
    op.kind = 'expense'
    assert(owner, 'Solo el dueño puede registrar gastos')
    op.body.client_expense_id ||= ctx.newId()
    const existing = (data.expenses || []).find((e) => e.client_expense_id === op.body.client_expense_id)
    if (existing) return { ...op, kind: 'noop', result: existing }
    // Mismas reglas que el servidor (server/lib/payment.js, expenseFields):
    // si aquí se aceptara un gasto que allá se rechaza, quedaría contado en el
    // teléfono y rechazado al subir.
    const fields = expenseFields(body)
    op.body.method = fields.method
    op.body.amount = fields.amount
    op.body.concept = fields.concept
    if (fields.category !== null) op.body.category = fields.category
    op.body.spent_at = now
    // Tasa de la tienda que conoce esta sesión, para que el gasto en divisa
    // reste del resultado desde ya. El servidor congela la suya al subir y el
    // ack deja la fila real; si allá no hay tasa, la fila queda sin conversión.
    const frozen = expenseCup(fields.amount, fields.method === 'USD' ? ctx.user.usd_rate : fields.method === 'EUR' ? ctx.user.eur_rate : null)
    op.result = { ...op.body, ...meta, id: ctx.localId(), exchange_rate: frozen.exchange_rate, cup_amount: frozen.cup_amount, created_at: now, voided_at: null, pending: true }
  } else if (/^\/api\/accounting\/expenses\/[\w-]+\/void$/.test(path)) {
    op.kind = 'expense_void'
    assert(owner, 'Solo el dueño puede anular gastos')
    const expenseId = path.split('/')[4]
    const expense = (data.expenses || []).find((e) => e.client_expense_id === expenseId)
    assert(expense, 'Gasto no encontrado')
    if (expense.voided_at) return { ...op, kind: 'noop', result: { ...expense, voided_at: expense.voided_at } }
    // Un gasto nunca entra en un cierre de caja: se puede anular sin conexión.
    op.expense_id = expenseId
    op.result = { ...expense, voided_at: now, voided_by_email: ctx.user.email }
  } else if (path === '/api/inventory-counts') {
    op.kind = 'count'
    op.body.client_count_id ||= ctx.newId()
    const existing = data.inventory_counts.find((c) => c.client_count_id === op.body.client_count_id)
    if (existing) return { ...op, kind: 'noop', result: existing }
    assert(Array.isArray(body.items) && body.items.length, 'Hay que contar al menos un producto')
    assert(new Set(body.items.map((i) => i.product_id)).size === body.items.length, 'Producto repetido')
    const items = body.items.map((item, index) => {
      const p = productById(data, item.product_id)
      assert(!p.unit || Number(p.track_stock ?? 1) === 1, `${p.name} no lleva control de stock`)
      assert(validQuantity(item.counted, p.unit || null), 'Cantidad contada inválida')
      return { ...item, id: index, product_name: p.name, expected: p.stock, difference: roundQty(item.counted - p.stock), unit_cost: p.purchase_price || 0, unit_price: p.sale_price }
    })
    op.body.counted_at = now
    op.result = { ...op.body, ...meta, id: ctx.localId(), counted_at: now, items, lines_count: items.length, products_with_difference: items.filter((i) => i.difference).length, units_missing: items.reduce((n, i) => n + Math.max(0, -i.difference), 0), units_extra: items.reduce((n, i) => n + Math.max(0, i.difference), 0), value_missing: items.reduce((n, i) => n + Math.max(0, -i.difference) * i.unit_price, 0), pending: true }
  } else if (path === '/api/cash-closes') {
    op.kind = 'close'
    op.body.client_close_id ||= ctx.newId()
    const existing = data.cash_closes.find((c) => c.client_close_id === op.body.client_close_id)
    if (existing) return { ...op, kind: 'noop', result: existing }
    assert(number(body.counted_cash) && number(body.opening_float ?? 0), 'El efectivo debe ser mayor o igual a 0')
    assert(number(body.counted_usd ?? 0) && number(body.counted_eur ?? 0), 'Los dólares o euros contados no son válidos')
    const covered = openSales(data, ctx.account, owner, ctx.user.email)
    const coveredPurchases = openPurchases(data, ctx.account, owner, ctx.user.email)
    const coveredWithdrawals = openWithdrawals(data, ctx.account, owner, ctx.user.email)
    op.saleIds = covered.map((s) => s.id)
    op.purchaseIds = coveredPurchases.map((p) => p.id)
    op.withdrawalIds = coveredWithdrawals.map((w) => w.id)
    // El cierre es un corte sobre lo descargado antes del conteo. Enviar IDs
    // exactos también para cajeros evita que el servidor agregue ventas que
    // llegaron desde otra pestaña/dispositivo después de ese conteo.
    op.coverageVersion = data.cash_close_coverage_version
    op.coverageComplete = owner || data.cash_close_coverage_version === CASH_CLOSE_COVERAGE_VERSION
    op.coverageExact = op.coverageComplete
    if (op.coverageExact) {
      op.body.covered_sale_ids = op.saleIds
      op.body.covered_purchase_ids = op.purchaseIds
    } else {
      delete op.body.covered_sale_ids
      delete op.body.covered_purchase_ids
    }
    op.body.closed_at = now
    op.body.register_id = data.shared_device ? registerFor(ctx.account, data.shared_device) : 'web'
    const sumOf = (key) => round(covered.reduce((n, s) => n + paymentSplit(s)[key], 0) + coveredPurchases.reduce((n, p) => n + purchaseSplit(p)[key], 0) + coveredWithdrawals.reduce((n, w) => n + withdrawalSplit(w)[key], 0))
    const cash = sumOf('cash') + Number(body.opening_float || 0)
    const usd = sumOf('usd'), eur = sumOf('eur'), transfer = sumOf('transfer')
    const countedUsd = round(Number(body.counted_usd || 0)), countedEur = round(Number(body.counted_eur || 0))
    const withdrawnCash = round(coveredWithdrawals.reduce((n, w) => n + (w.method === 'efectivo' ? w.amount : 0), 0))
    const withdrawnTransfer = round(coveredWithdrawals.reduce((n, w) => n + (w.method === 'transferencia' ? w.amount : 0), 0))
    const withdrawnUsd = round(coveredWithdrawals.reduce((n, w) => n + (w.method === 'USD' ? w.amount : 0), 0))
    const withdrawnEur = round(coveredWithdrawals.reduce((n, w) => n + (w.method === 'EUR' ? w.amount : 0), 0))
    op.result = { ...body, ...meta, id: ctx.localId(), client_close_id: op.body.client_close_id, register_id: registerFor(ctx.account, data.shared_device), closed_at: now, opened_at: covered[0]?.created_at || coveredPurchases[0]?.created_at || coveredWithdrawals[0]?.created_at || now, expected_cash: cash, expected_transfer: transfer, difference: round(Number(body.counted_cash) - cash), expected_usd: usd, counted_usd: countedUsd, difference_usd: round(countedUsd - usd), expected_eur: eur, counted_eur: countedEur, difference_eur: round(countedEur - eur), withdrawn_cash: withdrawnCash, withdrawn_transfer: withdrawnTransfer, withdrawn_usd: withdrawnUsd, withdrawn_eur: withdrawnEur, sales_count: covered.length, pending: true, coverage_incomplete: !op.coverageComplete }
  } else if (/^\/api\/sales\/rejected\/\d+\/review$/.test(path)) {
    assert(owner, 'Solo el dueño puede revisar ventas')
    op.kind = 'review'
    op.productId = Number(path.split('/')[4])
    op.result = { success: true, reviewed_at: now }
  } else throw new Error('Esta operación necesita conexión')
  return op
}
export function monthlyReport(data, month) {
  const groups = new Map()
  const dayFor = (date) => {
    if (!groups.has(date)) groups.set(date, { date, sales_count: 0, off_rate_count: 0, total: 0, profit: 0, cash_total: 0, transfer_total: 0, foreign_total: 0, usd_total: 0, eur_total: 0, stock_moves: 0, closes: null })
    return groups.get(date)
  }
  for (const sale of data.sales) {
    const date = businessDate(sale.created_at)
    if (!date.startsWith(month)) continue
    const day = dayFor(date), split = paymentSplit(sale)
    day.sales_count++; day.total += Number(sale.total); day.profit += Number(sale.profit)
    day.cash_total += split.cash; day.transfer_total += split.transfer
    day.foreign_total += split.foreign_cup; day.usd_total += split.usd; day.eur_total += split.eur
    if (offShopRate(sale)) day.off_rate_count++
  }
  for (const close of data.cash_closes) {
    if (close.pending || close.coverage_incomplete) continue
    const date = businessDate(close.closed_at)
    if (!date.startsWith(month)) continue
    const day = dayFor(date)
    day.closes ||= { count: 0, difference: 0, difference_usd: 0, difference_eur: 0, short: false }
    day.closes.count++; day.closes.difference += Number(close.difference)
    day.closes.difference_usd = round(day.closes.difference_usd + Number(close.difference_usd || 0))
    day.closes.difference_eur = round(day.closes.difference_eur + Number(close.difference_eur || 0))
    day.closes.short ||= close.difference < -0.5 || close.difference_usd < -0.005 || close.difference_eur < -0.005
  }
  const days = [...groups.values()].sort((a, b) => b.date.localeCompare(a.date))
  const totals = { sales_count: 0, off_rate_count: 0, total: 0, profit: 0, cash_total: 0, transfer_total: 0, foreign_total: 0, usd_total: 0, eur_total: 0 }
  for (const day of days) for (const key of Object.keys(totals)) { day[key] = round(day[key]); totals[key] = round(totals[key] + day[key]) }
  return { month, days, totals }
}
/**
 * Resumen contable local del mes, con las mismas claves que monthAccounting
 * en server/routes/accounting.js: ingresos de monthlyReport más gastos y
 * extracciones de la base descargada. `previous` se omite a propósito: sin el
 * historial del mes anterior descargado, una comparación local daría cifras
 * falsas; las flechas de comparación solo se muestran con el resumen del
 * servidor.
 */
export function monthlyAccounting(data, month) {
  const report = monthlyReport(data, month)
  const allDays = new Map(report.days.map((d) => [d.date, { ...d }]))
  const expensesByDay = new Map()
  const dayExpense = (date) => {
    if (!expensesByDay.has(date)) expensesByDay.set(date, { expenses_cup: 0, expenses_usd: 0, expenses_eur: 0, merchandise_cup: 0, personal_cup: 0, unclassified_cup: 0 })
    return expensesByDay.get(date)
  }
  const categoryTotals = new Map()
  const addCategory = (category, cup, usd, eur) => {
    const byCategory = categoryTotals.get(category) || { cup: 0, usd: 0, eur: 0 }
    byCategory.cup = round(byCategory.cup + cup)
    byCategory.usd = round(byCategory.usd + usd)
    byCategory.eur = round(byCategory.eur + eur)
    categoryTotals.set(category, byCategory)
  }
  let missingRateCount = 0
  for (const row of data.expenses || []) {
    if (row.voided_at) continue
    const date = businessDate(row.created_at)
    if (!date.startsWith(month)) continue
    const d = dayExpense(date)
    const classified = classifyByMethod(row.method, row.amount)
    const converted = round(row.cup_amount || 0)
    d.expenses_cup += classified.cup + converted
    d.expenses_usd += classified.usd
    d.expenses_eur += classified.eur
    if (classified.usd + classified.eur > 0 && !converted) missingRateCount++
    const category = EXPENSE_CATEGORIES.includes(row.category) ? row.category : 'sin_categoria'
    addCategory(category, classified.cup + converted, classified.usd, classified.eur)
  }
  let unclassifiedCount = 0
  for (const row of data.cash_withdrawals || []) {
    if (row.voided_at) continue
    const date = businessDate(row.created_at)
    if (!date.startsWith(month)) continue
    if (!WITHDRAWAL_KINDS.includes(row.kind)) unclassifiedCount++
    const d = dayExpense(date)
    const classified = classifyByMethod(row.method, row.amount)
    if (row.kind === 'negocio') {
      d.expenses_cup += classified.cup + round(row.cup_amount || 0)
      d.expenses_usd += classified.usd
      d.expenses_eur += classified.eur
      // Salarios pagados desde la caja: como un gasto, pero solo si trae categoría
      if (EXPENSE_CATEGORIES.includes(row.category)) addCategory(row.category, classified.cup + round(row.cup_amount || 0), classified.usd, classified.eur)
    } else if (row.kind === 'mercancia') {
      d.merchandise_cup += classified.cup
    } else if (row.kind === 'personal') {
      d.personal_cup += classified.cup
    } else {
      d.unclassified_cup += classified.cup
    }
  }
  for (const [date, amounts] of expensesByDay) {
    const d = allDays.get(date)
    if (!d) allDays.set(date, { date, sales_count: 0, off_rate_count: 0, total: 0, profit: 0, cash_total: 0, transfer_total: 0, foreign_total: 0, usd_total: 0, eur_total: 0, stock_moves: 0, closes: null, ...amounts })
    else for (const key of Object.keys(amounts)) d[key] = (d[key] || 0) + amounts[key]
  }
  const days = [...allDays.values()].sort((a, b) => b.date.localeCompare(a.date)).map((d) => ({
    date: d.date,
    income: round(d.total || 0),
    profit: round(d.profit || 0),
    expenses_cup: round(d.expenses_cup || 0),
    expenses_usd: round(d.expenses_usd || 0),
    expenses_eur: round(d.expenses_eur || 0),
    merchandise_cup: round(d.merchandise_cup || 0),
    personal_cup: round(d.personal_cup || 0),
    unclassified_cup: round(d.unclassified_cup || 0),
    result_cup: round((d.profit || 0) - (d.expenses_cup || 0)),
  }))
  const totals = {
    income: report.totals.total,
    income_cash: report.totals.cash_total,
    income_transfer: report.totals.transfer_total,
    income_foreign_cup: report.totals.foreign_total,
    profit: report.totals.profit,
    expenses_cup: 0,
    expenses_usd: 0,
    expenses_eur: 0,
    merchandise_cup: 0,
    personal_cup: 0,
    unclassified_cup: 0,
    unclassified_count: unclassifiedCount,
    result_cup: 0,
    category_totals: Object.fromEntries(categoryTotals),
    missing_rate_count: missingRateCount,
  }
  for (const d of days) {
    totals.expenses_cup = round(totals.expenses_cup + d.expenses_cup)
    totals.expenses_usd = round(totals.expenses_usd + d.expenses_usd)
    totals.expenses_eur = round(totals.expenses_eur + d.expenses_eur)
    totals.merchandise_cup = round(totals.merchandise_cup + d.merchandise_cup)
    totals.personal_cup = round(totals.personal_cup + d.personal_cup)
    totals.unclassified_cup = round(totals.unclassified_cup + d.unclassified_cup)
  }
  totals.result_cup = round(totals.profit - totals.expenses_cup)
  return { month, totals, days }
}
export function readLocal(data, path, account, user) {
  const url = new URL(path, 'https://local.invalid'), route = url.pathname
  const owner = user.role !== 'cajero'
  const accountId = Number(account.split(':')[1])
  const belongsToAccount = (row) => Number(row.account_id) === accountId || (row.account_id == null && row.account_email === user.email)
  const ownSales = data.sales.filter(belongsToAccount)
  const cashierSale = (sale) => {
    if (!sale) return sale
    const { id, client_sale_id, total, payment_method, transfer_amount, foreign_currency,
      foreign_amount, exchange_rate, shop_rate, cash_received, created_at, register_id, cash_close_id,
      pending, items = [] } = sale
    return { id, client_sale_id, total, payment_method, transfer_amount, foreign_currency,
      foreign_amount, exchange_rate, shop_rate, cash_received, created_at, register_id, cash_close_id, pending,
      items: items.map(({ id: itemId, sale_id, product_id, product_name, quantity, unit_price, pack_size, unit }) =>
        ({ id: itemId, sale_id, product_id, product_name, quantity, unit_price, pack_size, unit })) }
  }
  if (route === '/api/sales') {
    const rows = owner ? data.sales : ownSales
    const filtered = newest(rows.filter((s) => !url.searchParams.has('date') || businessDate(s.created_at) === url.searchParams.get('date')), 'created_at')
    return owner ? filtered : filtered.map(cashierSale)
  }
  if (/^\/api\/sales\/-?\d+$/.test(route)) {
    const sale = data.sales.find((s) => s.id === Number(route.split('/').pop()))
    return sale && (owner || belongsToAccount(sale)) ? (owner ? sale : cashierSale(sale)) : undefined
  }
  if (route === '/api/cash-closes') {
    const rows = owner ? data.cash_closes : data.cash_closes.filter(belongsToAccount)
    return newest(rows, 'closed_at')
  }
  if (route === '/api/products') return [...data.products].sort((a, b) => a.name.localeCompare(b.name))
  if (route === '/api/cash-closes/current') {
    const sales = [...openSales(data, account, owner, user.email), ...openPurchases(data, account, owner, user.email)]
    const withdrawals = openWithdrawals(data, account, owner, user.email)
    const prior = newest(data.cash_closes.filter((c) => c.register_id === registerFor(account, data.shared_device)), 'closed_at')[0]
    const register = registerFor(account, data.shared_device)
    const period = data.current_periods?.[register] || (!data.shared_device || data.current_period?.register_id === register ? data.current_period : null)
    return { opened_at: prior?.closed_at || period?.opened_at || sales[0]?.created_at || withdrawals[0]?.created_at || null, has_sales: sales.length > 0 || withdrawals.length > 0 || (!prior && !!period?.has_sales), is_first_close: !prior && (period?.is_first_close ?? true) }
  }
  if (route === '/api/cash-withdrawals') {
    if (!owner) {
      // Cajero: solo sus propias salidas
      const accountId = Number(account.split(':')[1])
      const filtered = (data.cash_withdrawals || []).filter((w) => Number(w.account_id) === accountId && (!url.searchParams.has('date') || businessDate(w.created_at) === url.searchParams.get('date')))
      if (url.searchParams.has('open')) return newest(filtered.filter((w) => w.cash_close_id == null && !w.server_closed && !w.server_voided), 'created_at')
      return newest(filtered, 'created_at')
    }
    const filtered = (data.cash_withdrawals || []).filter((w) => !url.searchParams.has('date') || businessDate(w.created_at) === url.searchParams.get('date'))
    if (url.searchParams.has('open')) return newest(filtered.filter((w) => w.cash_close_id == null && !w.server_closed && !w.server_voided), 'created_at')
    return newest(filtered, 'created_at')
  }
  assert(owner, 'Solo el dueño puede ver esto')
  if (route === '/api/accounting/expenses') {
    const month = url.searchParams.get('month')
    return newest((data.expenses || []).filter((e) => !month || businessDate(e.created_at).startsWith(month)), 'created_at')
  }
  if (route === '/api/accounting/withdrawals') {
    const month = url.searchParams.get('month')
    return newest((data.cash_withdrawals || [])
      .filter((w) => w.voided_at == null && (!month || businessDate(w.created_at).startsWith(month)))
      .map(({ id, client_withdrawal_id, created_at, method, amount, note, kind, account_email }) => ({ id, client_withdrawal_id, created_at, method, amount, note, kind, account_email })), 'created_at')
  }
  if (route === '/api/accounting/summary') return monthlyAccounting(data, url.searchParams.get('month') || businessDate().slice(0, 7))
  if (route === '/api/products/day-stock') return dailyStockFor(data, businessDate())
  if (route === '/api/reports/days') return monthlyReport(data, url.searchParams.get('month') || businessDate().slice(0, 7))
  if (route === '/api/currency-purchases') return newest((data.currency_purchases || []).filter((p) => !url.searchParams.has('date') || businessDate(p.created_at) === url.searchParams.get('date')), 'created_at')
  if (route === '/api/sales/rejected') return data.rejected_sales.filter((s) => !s.reviewed_at)
  if (route === '/api/inventory-counts') return newest(data.inventory_counts, 'counted_at')
  if (/^\/api\/inventory-counts\/-?\d+$/.test(route)) return data.inventory_counts.find((c) => c.id === Number(route.split('/').pop()))
  if (route === '/api/cash-closes/summary') {
    const summary = new Map()
    for (const c of data.cash_closes) {
      if (c.pending || c.coverage_incomplete) continue
      const shared = /^shared:[^:]+$/.test(c.register_id || '')
      const key = shared ? c.register_id : `${c.account_id}:${c.account_email}`
      if (!summary.has(key)) summary.set(key, { account_id: shared ? null : c.account_id, account_email: shared ? null : c.account_email, ...(shared ? { attribution: 'register', register_id: c.register_id, register_name: 'Caja compartida' } : {}), closes: 0, total_difference: 0, worst_difference: 0, times_short: 0, total_difference_usd: 0, total_difference_eur: 0 })
      const s = summary.get(key); s.closes++; s.total_difference += Number(c.difference); s.worst_difference = Math.min(s.worst_difference, c.difference); s.times_short += c.difference < -0.5 ? 1 : 0
      s.total_difference_usd = round(s.total_difference_usd + Number(c.difference_usd || 0)); s.total_difference_eur = round(s.total_difference_eur + Number(c.difference_eur || 0))
    }
    return [...summary.values()].sort((a, b) => a.total_difference - b.total_difference)
  }
  if (route === '/api/auth/cashiers') return data.cashiers
  if (route === '/api/dashboard') {
    const sales = newest(data.sales.filter((s) => businessDate(s.created_at) === businessDate()), 'created_at')
    const holdings = { cash: 0, transfer: 0, usd: 0, eur: 0 }
    for (const sale of data.sales.filter((s) => s.cash_close_id == null)) {
      const split = paymentSplit(sale)
      for (const key of Object.keys(holdings)) holdings[key] += split[key]
    }
    for (const purchase of (data.currency_purchases || []).filter((p) => p.cash_close_id == null)) {
      const split = purchaseSplit(purchase)
      for (const key of Object.keys(holdings)) holdings[key] += split[key]
    }
    for (const withdrawal of (data.cash_withdrawals || []).filter((w) => w.cash_close_id == null && w.voided_at == null)) {
      const split = withdrawalSplit(withdrawal)
      for (const key of Object.keys(holdings)) holdings[key] += split[key]
    }
    for (const key of Object.keys(holdings)) holdings[key] = round(holdings[key])
    const openWithdrawals = newest((data.cash_withdrawals || []).filter((w) => w.cash_close_id == null && w.voided_at == null), 'created_at')
    const tracked = data.products.filter((p) => !p.unit || Number(p.track_stock ?? 1) === 1)
    const inventory = { cost: round(tracked.reduce((n, p) => n + p.stock * Number(p.purchase_price || 0), 0)), retail: round(tracked.reduce((n, p) => n + p.stock * Number(p.sale_price || 0), 0)), units: tracked.reduce((n, p) => n + (p.unit ? 0 : p.stock), 0) }
    return { holdings, inventory, today: { sales: sales.reduce((n, s) => n + Number(s.total), 0), profit: sales.reduce((n, s) => n + Number(s.profit), 0), count: sales.length }, lowStock: tracked.filter((p) => p.stock <= 5).sort((a, b) => a.stock - b.stock), recentSales: sales.slice(0, 5), open_withdrawals: openWithdrawals, audit: { rejectedSales: data.rejected_sales.filter((s) => !s.reviewed_at).length, offRateSales: sales.filter(offShopRate).length } }
  }
  return undefined
}
