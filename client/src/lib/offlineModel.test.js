import test from 'node:test'
import assert from 'node:assert/strict'
import { emptyData, project, prepareOperation, acknowledgeOperation, monthlyReport, monthlyAccounting, readLocal, businessDate, applyChanges, openSales, openPurchases, openWithdrawals } from './offlineModel.js'
import { monthCsv, accountingCsv } from './offlineExport.js'
import { summarizeCashierSales } from './cashierSalesSummary.js'
import { withdrawalSplit } from './payment.js'
import { dailyStockFor } from './dailyStock.js'
const user = { id: 1, role: 'dueño', email: 'owner@test.local', transfer_limit: 200 }
const fixture = () => ({ base: { ...emptyData(), cash_close_coverage_version: 1, products: [{ id: 10, name: 'Pan', purchase_price: 6, sale_price: 10, stock: 20 }] }, outbox: [], nextId: -1 })
let sequence = 0
const ctx = (state, overrides = {}) => ({ account: '1:1', user, now: '2026-09-15T14:00:00.000Z', newId: () => `test-${++sequence}`, localId: () => state.nextId--, ...overrides })
const add = (state, method, path, body, overrides) => { const op = prepareOperation(project(state), method, path, body, ctx(state, overrides)); if (op.kind !== 'noop') state.outbox.push(op); return op }
const sell = (state, quantity = 2, overrides) => add(state, 'POST', '/api/sales', { client_sale_id: `sale-${++sequence}`, payment_method: 'efectivo', items: [{ product_id: 10, unit_price: 10, quantity }] }, overrides)

test('venta local persiste al reabrir y aparece en stock, historial, detalle e Inicio', () => {
  const state = fixture(), sale = sell(state)
  const reopened = structuredClone(state), data = project(reopened)
  assert.equal(data.products[0].stock, 18)
  assert.equal(readLocal(data, '/api/sales?date=2026-09-15', '1:1', user)[0].id, sale.result.id)
  assert.equal(readLocal(data, `/api/sales/${sale.result.id}`, '1:1', user).items[0].product_name, 'Pan')
  const report = monthlyReport(data, '2026-09')
  assert.deepEqual(report.totals, { sales_count: 1, off_rate_count: 0, total: 20, profit: 8, cash_total: 20, transfer_total: 0, foreign_total: 0, usd_total: 0, eur_total: 0 })
  assert.equal(state.base.products[0].stock, 20, 'la base no se modifica al proyectar')
})
test('inicio del día local es solo para dueño, conserva la apertura y refleja ventas y conteos pendientes', () => {
  const state = fixture()
  state.base.daily_stock = { date: businessDate(), products: [{ id: 10, opening_stock: 20, entries_stock: 6 }] }
  sell(state, 3)
  const count = add(state, 'POST', '/api/inventory-counts', { items: [{ product_id: 10, counted: 15 }] })
  const ownerRows = readLocal(project(state), '/api/products/day-stock', '1:1', user)
  assert.deepEqual(ownerRows.products[0], { id: 10, opening_stock: 20, entries_stock: 6, current_stock: 15, tracked: true })
  assert.throws(() => readLocal(project(state), '/api/products/day-stock', '1:2', { ...user, id: 2, role: 'cajero' }), /Solo el dueño/)
  assert.equal(count.result.items[0].counted, 15)
})
test('producto nuevo → editar → venta → conteo → cierre conserva dependencias al obtener IDs de nube', () => {
  const state = fixture()
  const create = add(state, 'POST', '/api/products', { name: 'Leche', purchase_price: 3, sale_price: 5, stock: 10 })
  const local = create.result.id
  add(state, 'PUT', `/api/products/${local}`, { name: 'Leche', purchase_price: 3, sale_price: 6, stock: 10 })
  const sale = add(state, 'POST', '/api/sales', { client_sale_id: 'new-product-sale', payment_method: 'mixto', transfer_amount: 4, items: [{ product_id: local, unit_price: 6, quantity: 2 }] })
  const count = add(state, 'POST', '/api/inventory-counts', { items: [{ product_id: local, counted: 7 }] })
  const close = add(state, 'POST', '/api/cash-closes', { counted_cash: 8, opening_float: 0 })
  assert.equal(project(state).products.find((p) => p.id === local).stock, 7)
  assert.equal(count.result.units_missing, 1)
  assert.equal(close.result.difference, 0)
  acknowledgeOperation(state, create.id, { ...create.result, id: 44 })
  assert.equal(state.productIds[local], 44)
  assert.equal(state.outbox[0].path, '/api/products/44')
  assert.equal(sale.body.items[0].product_id, 44)
  assert.equal(count.body.items[0].product_id, 44)
  assert.equal(project(state).products.find((p) => p.id === 44).stock, 7)
  const saleId = sale.result.id
  acknowledgeOperation(state, sale.id, { ...sale.result, id: 50 })
  assert.deepEqual(close.saleIds, [50])
  assert.equal(project(state).sales[0].id, 50)
  assert.notEqual(saleId, 50)
})
test('un producto creado localmente guarda timestamp y tiene apertura cero ese día', () => {
  const state = fixture()
  const created = add(state, 'POST', '/api/products', { name: 'Jugo', purchase_price: 2, sale_price: 3, stock: 6 })
  const date = businessDate(created.result.created_at)
  assert.equal(created.result.created_at, '2026-09-15T14:00:00.000Z')
  assert.equal(dailyStockFor({ products: [created.result] }, date).products[0].opening_stock, 0)
})
test('el ejemplo 1 + 24 - 3 se ve al proyectar y la entrada sigue tras confirmarla', () => {
  const state = fixture()
  const date = businessDate('2026-09-15T14:00:00.000Z')
  state.base.products[0].stock = 1
  state.base.daily_stock = { date, products: [{ id: 10, opening_stock: 1, entries_stock: 0, current_stock: 1 }] }
  const received = add(state, 'PUT', '/api/products/10', { name: 'Pan', purchase_price: 6, sale_price: 10, add_stock: 24 })
  sell(state, 3)
  const dayRow = (data) => dailyStockFor(data, date).products.find((p) => p.id === 10)
  assert.deepEqual(dayRow(project(state)), { id: 10, opening_stock: 1, entries_stock: 24, current_stock: 22, tracked: true })
  // Al confirmar la entrada (ACK) la cifra sigue en la base, ya no depende de la cola.
  acknowledgeOperation(state, received.id, { ...received.result, id: 10, stock: 25, pending: false })
  assert.equal(state.outbox.some((op) => op.id === received.id), false)
  assert.equal(dayRow(project(state)).entries_stock, 24)
})
test('un alta fusionada por el servidor no cuenta el stock ya existente como entrada', () => {
  const state = fixture()
  const date = businessDate('2026-09-15T14:00:00.000Z')
  state.base.daily_stock = { date, products: [{ id: 10, opening_stock: 20, entries_stock: 0 }] }
  const created = add(state, 'POST', '/api/products', { name: 'Nuevo', purchase_price: 6, sale_price: 10, stock: 5 })
  const local = created.result.id
  assert.equal(dailyStockFor(project(state), date).products.find((p) => p.id === local).entries_stock, 5)
  acknowledgeOperation(state, created.id, { id: 10, name: 'Pan', purchase_price: 6, sale_price: 10, stock: 20, merged: true })
  assert.equal(state.base.local_entries?.[date]?.[10] ?? 0, 0)
  assert.equal(dailyStockFor(project(state), date).products.find((p) => p.id === 10).entries_stock, 0)
})
test('el código de barras viaja en el alta y edición offline; re-registrar por nombre le asigna el código al existente', () => {
  const state = fixture()
  // Alta con código: body, resultado y proyección local llevan el código limpio.
  const alta = add(state, 'POST', '/api/products', { name: 'Detergente', purchase_price: 220, sale_price: 300, stock: 8, barcode: ' 7501234500015 ' })
  assert.equal(alta.body.barcode, '7501234500015')
  assert.equal(alta.result.barcode, '7501234500015')
  assert.equal(project(state).products.find((p) => p.id === alta.result.id).barcode, '7501234500015')

  // Edición del existente: el expected (op.before) incluye el código para el
  // conflicto optimista del servidor; vacío lo quita.
  const edicion = add(state, 'PUT', `/api/products/${alta.result.id}`, { name: 'Detergente', purchase_price: 220, sale_price: 300, stock: 8, barcode: '' })
  assert.equal(edicion.before.barcode, '7501234500015')
  assert.equal(edicion.body.barcode, null)
  assert.equal(project(state).products.find((p) => p.id === alta.result.id).barcode, null)

  // Re-registrar con el escáner un nombre que ya existe ('Pan', sin código):
  // no se descarta el código, sube como edición del existente que se lo asigna.
  const asigna = add(state, 'POST', '/api/products', { name: '  pan ', purchase_price: 99, sale_price: 99, stock: 999, barcode: '7790001112223' })
  assert.equal(asigna.method, 'PUT', 'sube como edición, no como alta')
  assert.equal(asigna.productId, 10)
  assert.equal(asigna.body.barcode, '7790001112223')
  assert.equal(asigna.result.name, 'Pan')
  assert.equal(asigna.result.sale_price, 10, 'el precio del existente manda')
  assert.equal(project(state).products.find((p) => p.id === 10).barcode, '7790001112223')

  // Nombre existente y código que ya le pertenece: no se crea ni se sube nada.
  const fusion = add(state, 'POST', '/api/products', { name: 'Pan', purchase_price: 6, sale_price: 10, stock: 5, barcode: '7790001112223' })
  assert.equal(fusion.kind, 'noop')
  assert.equal(state.outbox.some((op) => op.id === fusion.id), false)
})
test('cierre cubre exactamente sus ventas y no incluye la siguiente venta offline', () => {
  const state = fixture(), first = sell(state)
  const close = add(state, 'POST', '/api/cash-closes', { counted_cash: 20, opening_float: 0 })
  const second = sell(state, 1)
  const data = project(state)
  assert.equal(data.sales.find((s) => s.id === first.result.id).cash_close_id, close.result.id)
  assert.equal(data.sales.find((s) => s.id === second.result.id).cash_close_id, null)
  assert.equal(readLocal(data, '/api/cash-closes/current', '1:1', user).has_sales, true)
})
test('cajero ve su historial personal abierto y cerrado sin datos de costo o ganancia', () => {
  const state = fixture(), cashier = { ...user, id: 2, role: 'cajero', email: 'cashier@test.local' }
  const own = sell(state, 1, { user: cashier, account: '1:2' })
  const other = sell(state, 2, { user, account: '1:1' })
  other.result.cash_close_id = 90

  const openHistory = readLocal(project(state), '/api/sales', '1:2', cashier)
  assert.deepEqual(openHistory.map((sale) => sale.id), [own.result.id], 've su venta abierta, nunca la de otra cuenta')
  assert.equal('profit' in openHistory[0], false)
  assert.equal('unit_cost' in openHistory[0].items[0], false)
  const close = add(state, 'POST', '/api/cash-closes', { counted_cash: 10 }, { user: cashier, account: '1:2' })
  const data = project(state)
  data.sales.find((sale) => sale.id === own.result.id).account_id = null
  data.cash_closes.find((item) => item.id === close.result.id).account_id = null
  assert.deepEqual(readLocal(data, '/api/sales', '1:2', cashier).map((sale) => sale.id), [own.result.id])
  assert.equal(readLocal(data, `/api/sales/${other.result.id}`, '1:2', cashier), undefined)
  assert.deepEqual(readLocal(data, '/api/cash-closes', '1:2', cashier).map((item) => item.id), [close.result.id])
})
test('resumen de hoy usa la fecha de negocio, pagos en CUP y pendientes del mismo día solamente', () => {
  const state = fixture()
  state.base.sales = [
    { id: 41, account_id: 2, account_email: 'cashier@test.local', total: 20, payment_method: 'mixto', transfer_amount: 5, created_at: '2026-09-15T14:00:00.000Z' },
    { id: 42, account_id: 2, account_email: 'cashier@test.local', total: 30, payment_method: 'divisa', foreign_currency: 'USD', foreign_amount: 0.1, exchange_rate: 100, created_at: '2026-09-15T15:00:00.000Z' },
    { id: 43, account_id: 2, account_email: 'cashier@test.local', total: 40, payment_method: 'efectivo', created_at: '2026-09-16T14:00:00.000Z', pending: true },
    { id: 44, account_id: 3, account_email: 'second-cashier@test.local', total: 500, payment_method: 'efectivo', created_at: '2026-09-15T14:00:00.000Z' },
    { id: 45, account_id: 1, account_email: 'owner@test.local', total: 900, payment_method: 'efectivo', created_at: '2026-09-15T14:00:00.000Z' },
  ]
  const cashier = { ...user, id: 2, role: 'cajero', email: 'cashier@test.local' }
  const personal = readLocal(project(state), '/api/sales', '1:2', cashier)
  assert.deepEqual(summarizeCashierSales(personal, '2026-09-15T16:00:00.000Z'), { count: 2, total: 50, pendingCount: 0 })
  assert.equal('profit' in personal[0], false)
  assert.deepEqual(summarizeCashierSales(personal, '2026-09-16T16:00:00.000Z'), { count: 1, total: 40, pendingCount: 1 })

  const filteredDate = readLocal(project(state), '/api/sales?date=2026-09-15', '1:2', cashier)
  assert.deepEqual(summarizeCashierSales(filteredDate, '2026-09-15T16:00:00.000Z'), { count: 2, total: 50, pendingCount: 0 }, 'suma total en CUP y no vuelve a sumar los billetes USD')

  const secondCashier = { ...user, id: 3, role: 'cajero', email: 'second-cashier@test.local' }
  assert.deepEqual(summarizeCashierSales(readLocal(project(state), '/api/sales', '1:3', secondCashier), '2026-09-15T16:00:00.000Z'), { count: 1, total: 500, pendingCount: 0 })
  const emptyCashier = { ...user, id: 4, role: 'cajero', email: 'empty@test.local' }
  assert.deepEqual(summarizeCashierSales(readLocal(project(state), '/api/sales', '1:4', emptyCashier), '2026-09-15T16:00:00.000Z'), { count: 0, total: 0, pendingCount: 0 })
})
test('resumen diario cambia de fecha de negocio a las 04:00 UTC y descarta fechas inválidas', () => {
  const sales = [
    { total: 10.5, pending: true, created_at: '2026-10-15 03:59:00' },
    { total: 25, created_at: '2026-10-15T04:00:00.000Z' },
    { total: 100, created_at: 'fecha inválida' },
    { total: 200, pending: true },
  ]
  assert.deepEqual(summarizeCashierSales(sales, '2026-10-15T03:59:00.000Z'), { count: 1, total: 10.5, pendingCount: 1 }, '03:59 UTC todavía pertenece al día anterior en La Habana')
  assert.deepEqual(summarizeCashierSales(sales, '2026-10-15T04:00:00.000Z'), { count: 1, total: 25, pendingCount: 0 }, '04:00 UTC inicia el nuevo día de negocio')
  assert.deepEqual(summarizeCashierSales(sales, 'not a date'), { count: 0, total: 0, pendingCount: 0 })
})
test('cierre offline del cajero suma venta sincronizada y cobertura exacta para el conteo', () => {
  const state = fixture(), cashier = { ...user, id: 2, role: 'cajero', email: 'cashier@test.local' }
  state.base.sales = [{ id: 101, client_sale_id: 'synced-cash', account_id: 2, account_email: cashier.email,
    register_id: 'web:2', cash_close_id: null, total: 300, payment_method: 'efectivo', created_at: '2026-09-15 10:00:00',
    profit: 250, items: [{ id: 1, product_name: 'Pan', quantity: 1, unit_price: 300, unit_cost: 50 }] }]
  const close = add(state, 'POST', '/api/cash-closes', { counted_cash: 1300, opening_float: 1000 }, { user: cashier, account: '1:2' })
  assert.equal(close.result.expected_cash, 1300, 'fondo 1000 + venta en efectivo sincronizada 300')
  assert.equal(close.result.difference, 0)
  assert.equal(close.coverageExact, true, 'la cobertura exacta también se envía para cajeros')
  assert.deepEqual(close.body.covered_sale_ids, [101])
  state.base.sales.push({ id: 102, client_sale_id: 'arrived-after-count', account_id: 2, account_email: cashier.email,
    register_id: 'web:2', cash_close_id: null, total: 90, payment_method: 'efectivo', created_at: '2026-09-15 10:05:00' })
  assert.deepEqual(close.body.covered_sale_ids, [101], 'una venta llegada desde otro dispositivo después del conteo queda fuera')
})
test('cierre antiguo con caché sin marcador no declara resultado ni cobertura exacta', () => {
  const state = fixture(), cashier = { ...user, id: 2, role: 'cajero', email: 'cashier@test.local' }
  delete state.base.cash_close_coverage_version
  state.base.current_period = { has_sales: true }
  state.base.sales = []
  const close = add(state, 'POST', '/api/cash-closes', { counted_cash: 1300, opening_float: 1000, client_close_id: 'legacy-cache-close' }, { user: cashier, account: '1:2' })
  assert.equal(close.coverageComplete, false)
  assert.equal(close.coverageExact, false)
  assert.equal(close.result.coverage_incomplete, true)
  assert.equal(close.result.pending, true)
  assert.equal('covered_sale_ids' in close.body, false)
  assert.equal(readLocal(project(state), '/api/cash-closes/summary', '1:2', user).length, 0, 'un cierre incompleto no contamina el resumen')
})
test('la cobertura exacta incluye todas las ventas abiertas aunque superen 200', () => {
  const state = fixture(), cashier = { ...user, id: 2, role: 'cajero', email: 'cashier@test.local' }
  state.base.sales = Array.from({ length: 237 }, (_, index) => ({ id: index + 1, client_sale_id: `open-${index + 1}`, account_id: 2, account_email: cashier.email, register_id: 'web:2', cash_close_id: null, total: 1, payment_method: 'efectivo' }))
  const close = add(state, 'POST', '/api/cash-closes', { counted_cash: 1237 }, { user: cashier, account: '1:2' })
  assert.equal(close.saleIds.length, 237)
  assert.equal(close.body.covered_sale_ids.length, 237)
  assert.equal(close.result.expected_cash, 237)
})
test('cierre offline conserva mezcla de pagos, compras y retiros solo de su register', () => {
  const state = fixture(), cashier = { ...user, id: 2, role: 'cajero', email: 'cashier@test.local' }
  state.base.sales = [
    { id: 201, client_sale_id: 'cash-300', account_id: 2, register_id: 'web:2', cash_close_id: null, total: 300, payment_method: 'efectivo' },
    { id: 202, client_sale_id: 'mixed-200', account_id: 2, register_id: 'web:2', cash_close_id: null, total: 200, payment_method: 'mixto', transfer_amount: 50 },
  ]
  state.base.currency_purchases = [{ id: 31, client_purchase_id: 'usd-buy', account_id: 2, account_email: cashier.email, register_id: 'web:2', cash_close_id: null, foreign_currency: 'USD', foreign_amount: 1, cup_amount: 100 }]
  state.base.cash_withdrawals = [{ id: 41, client_withdrawal_id: 'owner-withdrawal', register_id: 'web:1', cash_close_id: null, method: 'efectivo', amount: 50, voided_at: null }]
  const close = add(state, 'POST', '/api/cash-closes', { counted_cash: 1350, opening_float: 1000 }, { user: cashier, account: '1:2' })
  assert.equal(close.result.expected_cash, 1350, '1000 + 300 + (200−50) − 100; excluye el retiro de otro register')
  assert.equal(close.result.difference, 0)
  assert.deepEqual(close.body.covered_sale_ids, [201, 202])
  assert.deepEqual(close.body.covered_purchase_ids, [31])
  assert.deepEqual(close.withdrawalIds, [], 'no cubre retiros del dueño en otro register')
})
test('reintentar el mismo client_sale_id no duplica ni descuenta stock otra vez', () => {
  const state = fixture(), sale = sell(state)
  const replay = add(state, 'POST', '/api/sales', sale.body)
  assert.equal(replay.kind, 'noop')
  assert.equal(state.outbox.length, 1)
  acknowledgeOperation(state, sale.id, { ...sale.result, id: 22, pending: false })
  assert.equal(project(state).products[0].stock, 18)
  assert.equal(project(state).sales.length, 1)
  acknowledgeOperation(state, sale.id, { ...sale.result, id: 22 })
  assert.equal(project(state).products[0].stock, 18)
})
test('no permite sobreventa con líneas repetidas ni superar el límite de transferencia', () => {
  const state = fixture()
  assert.throws(() => sell(state, 21), /Stock insuficiente/)
  assert.throws(() => add(state, 'POST', '/api/sales', { payment_method: 'efectivo', items: [{ product_id: 10, unit_price: 10, quantity: 11 }, { product_id: 10, unit_price: 10, quantity: 10 }] }), /Stock insuficiente/)
  assert.throws(() => add(state, 'POST', '/api/sales', { payment_method: 'transferencia', items: [{ product_id: 10, unit_price: 300, quantity: 1 }] }), /límite/)
  assert.equal(state.outbox.length, 0)
})
test('el día y mes del negocio usan Cuba incluso cerca de medianoche y cambio de horario', () => {
  assert.equal(businessDate('2026-10-01T02:00:00Z'), '2026-09-30')
  assert.equal(businessDate('2026-11-01T05:30:00Z'), '2026-11-01')
  const state = fixture(); sell(state, 1, { now: '2026-10-01T02:00:00.000Z' })
  assert.equal(monthlyReport(project(state), '2026-09').totals.sales_count, 1)
  assert.equal(monthlyReport(project(state), '2026-10').totals.sales_count, 0)
})
test('cajero conserva restricciones locales y no descarga auditoría por una ruta alternativa', () => {
  const state = fixture(), cashier = { ...user, role: 'cajero' }
  const edited = add(state, 'PUT', '/api/products/10', { sale_price: 12.5 }, { user: cashier })
  assert.equal(project(state).products[0].sale_price, 12.5)
  assert.equal(project(state).products[0].stock, 20)
  assert.equal(project(state).products[0].purchase_price, 6)
  assert.deepEqual(edited.body, { sale_price: 12.5 })
  assert.deepEqual(edited.before, { sale_price: 10 })
  for (const body of [{ stock: 90 }, { name: 'Otro' }, { purchase_price: 0 }, { sale_price: 1, stock: 90 }]) {
    assert.throws(() => add(state, 'PUT', '/api/products/10', body, { user: cashier }), /Solo el dueño/)
  }
  for (const sale_price of [-1, null, '', 'abc']) {
    assert.throws(() => add(state, 'PUT', '/api/products/10', { sale_price }, { user: cashier }), /precio de venta/)
  }
  assert.throws(() => add(state, 'DELETE', '/api/products/10', {}, { user: cashier }), /Solo el dueño/)
  assert.throws(() => readLocal(project(state), '/api/dashboard', '1:2', cashier), /Solo el dueño/)
  assert.throws(() => readLocal(project(state), '/api/reports/days', '1:2', cashier), /Solo el dueño/)
  assert.equal(readLocal(project(state), '/api/products', '1:2', cashier).length, 1)
})
test('exportación local contiene líneas y escapa nombres que Excel interpretaría como fórmulas', () => {
  const state = fixture(); state.base.products[0].name = '=1+2;"Pan"'; sell(state)
  const csv = monthCsv(project(state).sales, '2026-09')
  assert.ok(csv.startsWith('\uFEFF'))
  assert.ok(csv.includes("'=1+2;"))
  assert.ok(csv.includes('""Pan""'))
  assert.ok(csv.includes('2026-09-15'))
})
test('cobro en divisa sin internet: vuelto en pesos, arqueo por moneda y aviso de tasa', () => {
  const state = fixture()
  state.base.products[0] = { id: 10, name: 'Aceite', purchase_price: 5000, sale_price: 6000, stock: 5 }
  const divisa = (extra) => add(state, 'POST', '/api/sales', { client_sale_id: `usd-${++sequence}`, payment_method: 'divisa', foreign_currency: 'USD', foreign_amount: 20, exchange_rate: 350, shop_rate: 360, items: [{ product_id: 10, unit_price: 6000, quantity: 1 }], ...extra })
  const sale = divisa()
  assert.equal(sale.body.exchange_rate, 350)
  assert.equal(sale.body.shop_rate, 360)
  assert.throws(() => divisa({ foreign_currency: 'CAD' }), /Moneda/)
  assert.throws(() => divisa({ foreign_amount: 0 }), /dólares o euros/)
  assert.throws(() => divisa({ exchange_rate: null }), /tasa/)
  // El techo de transferencia (200) no aplica a la divisa.
  assert.equal(state.outbox.length, 1)

  const data = project(state)
  const { totals } = monthlyReport(data, '2026-09')
  assert.equal(totals.cash_total, -1000)
  assert.equal(totals.foreign_total, 7000)
  assert.equal(totals.usd_total, 20)
  assert.equal(totals.off_rate_count, 1)

  const close = add(state, 'POST', '/api/cash-closes', { counted_cash: 1000, opening_float: 2000, counted_usd: 15 })
  assert.equal(close.result.expected_cash, 1000)
  assert.equal(close.result.difference, 0)
  assert.equal(close.result.expected_usd, 20)
  assert.equal(close.result.difference_usd, -5)
  assert.ok(monthCsv(project(state).sales, '2026-09').includes('20 USD a 350'))
})

test('venta en efectivo con cash_received se conserva si es >= total, se rechaza si es menor', () => {
  const state = fixture()
  const sale = add(state, 'POST', '/api/sales', { client_sale_id: 'cash-received-1', payment_method: 'efectivo', cash_received: 25, items: [{ product_id: 10, unit_price: 10, quantity: 2 }] })
  assert.equal(sale.result.total, 20)
  assert.equal(sale.body.cash_received, 25)
  assert.equal(sale.result.cash_received, 25)

  // Con vuelto exacto
  const exact = add(state, 'POST', '/api/sales', { client_sale_id: 'cash-received-2', payment_method: 'efectivo', cash_received: 20, items: [{ product_id: 10, unit_price: 10, quantity: 2 }] })
  assert.equal(exact.result.cash_received, 20)

  // Rechaza si es menor que el total
  assert.throws(() => add(state, 'POST', '/api/sales', { client_sale_id: 'cash-received-3', payment_method: 'efectivo', cash_received: 15, items: [{ product_id: 10, unit_price: 10, quantity: 2 }] }), /no puede ser menor/)

  // Rechaza si no es un número válido
  assert.throws(() => add(state, 'POST', '/api/sales', { client_sale_id: 'cash-received-4', payment_method: 'efectivo', cash_received: 'abc', items: [{ product_id: 10, unit_price: 10, quantity: 2 }] }), /no puede ser menor/)
})

test('transferencia con cash_received lo descarta sin error', () => {
  const state = fixture()
  const sale = add(state, 'POST', '/api/sales', { client_sale_id: 'transfer-1', payment_method: 'transferencia', cash_received: 25, items: [{ product_id: 10, unit_price: 10, quantity: 2 }] })
  assert.equal(sale.result.total, 20)
  assert.equal('cash_received' in sale.body, false, 'cash_received se descarta para transferencia')
  assert.equal('cash_received' in sale.result, false)
})

test('producto por peso: se vende en fracciones, el total se redondea y el stock decimal se descuenta', () => {
  const state = fixture()
  const created = add(state, 'POST', '/api/products', { name: 'Frijoles', purchase_price: 80, sale_price: 120, stock: 10, unit: 'lb', track_stock: true })
  assert.equal(created.body.unit, 'lb')
  const local = created.result.id
  const sale = add(state, 'POST', '/api/sales', { client_sale_id: 'peso-1', payment_method: 'efectivo', items: [{ product_id: local, unit_price: 120, quantity: 2.35 }] })
  assert.equal(sale.result.total, 282)
  assert.equal(sale.result.profit, 94)
  assert.equal(project(state).products.find((p) => p.id === local).stock, 7.65)
  const oversell = add(state, 'POST', '/api/sales', { client_sale_id: 'peso-2', payment_method: 'efectivo', items: [{ product_id: local, unit_price: 120, quantity: 8 }] })
  assert.equal(oversell.result.total, 960, 'un producto por peso no bloquea por stock')
  assert.equal(project(state).products.find((p) => p.id === local).stock, 0, 'y el stock queda en 0, no negativo')
  const free = add(state, 'POST', '/api/products', { name: 'Queso', sale_price: 100, stock: 9, unit: 'lb' })
  assert.equal(free.result.track_stock, 0, 'por defecto un producto por peso no lleva stock')
  assert.equal(free.result.stock, 0)
  add(state, 'POST', '/api/sales', { client_sale_id: 'peso-4', payment_method: 'efectivo', items: [{ product_id: free.result.id, unit_price: 100, quantity: 1.5 }] })
  assert.equal(project(state).products.find((p) => p.id === free.result.id).stock, 0)
  assert.throws(() => add(state, 'POST', '/api/inventory-counts', { items: [{ product_id: free.result.id, counted: 3 }] }), /no lleva control/)
  assert.throws(() => add(state, 'POST', '/api/sales', { client_sale_id: 'peso-3', payment_method: 'efectivo', items: [{ product_id: 10, unit_price: 10, quantity: 1.5 }] }), /unidades enteras/)
  assert.throws(() => add(state, 'POST', '/api/products', { name: 'Raro', sale_price: 1, stock: 1, unit: 'oz' }), /unidad/)
  const count = add(state, 'POST', '/api/inventory-counts', { items: [{ product_id: local, counted: 2.25 }] })
  assert.equal(count.result.units_extra, 2.25)
})

test('añadir stock sin internet sube como cantidad a sumar, no como stock final', () => {
  const state = fixture()
  const op = add(state, 'PUT', '/api/products/10', { name: 'Pan', purchase_price: 6, sale_price: 10, stock: 20, add_stock: 5 })
  assert.equal(op.result.stock, 25)
  assert.equal(op.body.add_stock, 5)
  assert.equal('stock' in op.body, false)
  const cashier = { ...user, role: 'cajero' }
  const byCashier = add(state, 'PUT', '/api/products/10', { sale_price: 11, add_stock: 2 }, { user: cashier })
  assert.deepEqual(byCashier.body, { sale_price: 11, add_stock: 2 })
  assert.equal(project(state).products[0].stock, 27)
  assert.throws(() => add(state, 'PUT', '/api/products/10', { add_stock: 0 }), /no es válida/)
})

test('withdrawalSplit resta solo del método extractado y respeta voided_at', () => {
  const w = { method: 'efectivo', amount: 100, voided_at: null }
  assert.deepEqual(withdrawalSplit(w), { cash: -100, transfer: 0, usd: 0, eur: 0 })
  const voided = { ...w, voided_at: '2026-09-15T14:00:00Z' }
  assert.deepEqual(withdrawalSplit(voided), { cash: 0, transfer: 0, usd: 0, eur: 0 })
  const transfer = { method: 'transferencia', amount: 250, voided_at: null }
  assert.deepEqual(withdrawalSplit(transfer), { cash: 0, transfer: -250, usd: 0, eur: 0 })
  const usd = { method: 'USD', amount: 50, voided_at: null }
  assert.deepEqual(withdrawalSplit(usd), { cash: 0, transfer: 0, usd: -50, eur: 0 })
})

test('extracción offline reduce holdings y cierre la cubre', () => {
  const state = fixture()
  sell(state, 1) // 10 en efectivo
  const w = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 4, note: 'prueba' })
  assert.equal(w.kind, 'withdrawal')
  assert.equal(w.result.amount, 4)
  assert.equal(w.result.note, 'prueba')
  const dashboard = readLocal(project(state), '/api/dashboard', '1:1', user)
  assert.equal(dashboard.holdings.cash, 6)
  assert.equal(dashboard.open_withdrawals.length, 1)
  const close = add(state, 'POST', '/api/cash-closes', { counted_cash: 6, opening_float: 0 })
  assert.equal(close.result.expected_cash, 6)
  assert.equal(close.result.withdrawn_cash, 4)
  assert.equal(project(state).cash_withdrawals[0].cash_close_id, close.result.id)
})

test('extracción offline lleva su tipo; sin tipo el cuerpo queda igual que antes', () => {
  const state = fixture()
  const w = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 4, kind: 'negocio' })
  assert.equal(w.body.kind, 'negocio')
  assert.equal(w.result.kind, 'negocio')
  const plain = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 3 })
  assert.equal('kind' in plain.body, false)
  assert.equal('kind' in plain.result, false)
})

test('anular extracción restaura holdings, pero no si ya entró en cierre', () => {
  const state = fixture()
  sell(state, 1)
  const w = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 4 })
  let dashboard = readLocal(project(state), '/api/dashboard', '1:1', user)
  assert.equal(dashboard.holdings.cash, 6)
  const void1 = add(state, 'POST', `/api/cash-withdrawals/${w.result.client_withdrawal_id}/void`, {})
  assert.equal(void1.kind, 'withdrawal_void')
  dashboard = readLocal(project(state), '/api/dashboard', '1:1', user)
  assert.equal(dashboard.holdings.cash, 10)
  assert.equal(dashboard.open_withdrawals.length, 0)
  const w2 = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 3 })
  const close = add(state, 'POST', '/api/cash-closes', { counted_cash: 7, opening_float: 0 })
  assert.throws(() => add(state, 'POST', `/api/cash-withdrawals/${w2.result.client_withdrawal_id}/void`, {}), /ya entró en un cierre/)
})

test('cajero puede extraer solo efectivo con nota obligatoria', () => {
  const state = fixture()
  const cashier = { ...user, role: 'cajero' }

  // Sin nota falla
  assert.throws(() => add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 100 }, { user: cashier }), /Escribe para qué fue/)

  // Nota muy corta falla
  assert.throws(() => add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 100, note: 'ab' }, { user: cashier }), /Escribe para qué fue/)

  // USD falla aunque tenga nota
  assert.throws(() => add(state, 'POST', '/api/cash-withdrawals', { method: 'USD', amount: 100, note: 'prueba' }, { user: cashier }), /Los cajeros solo pueden sacar efectivo/)

  // Con nota válida funciona
  const w = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 50, note: 'cambio menudo' }, { user: cashier, account: '1:2' })
  assert.equal(w.kind, 'withdrawal')
  assert.equal(w.result.method, 'efectivo')
  assert.equal(w.result.amount, 50)
  assert.equal(w.result.note, 'cambio menudo')

  // El dueño sigue pudiendo extraer sin nota (si los campos son válidos)
  const ownerW = add(state, 'POST', '/api/cash-withdrawals', { method: 'transferencia', amount: 100, note: '' })
  assert.equal(ownerW.kind, 'withdrawal')
  assert.equal(ownerW.result.method, 'transferencia')
})

test('cajero anula solo sus propias salidas', () => {
  const state = fixture()
  const cashier = { ...user, role: 'cajero' }

  // Cajero crea su extracción
  const w1 = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 50, note: 'cambio' }, { user: cashier, account: '1:2' })

  // Dueño crea la suya
  const w2 = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 100 })

  // Cajero anula la suya
  const void1 = add(state, 'POST', `/api/cash-withdrawals/${w1.result.client_withdrawal_id}/void`, {}, { user: cashier, account: '1:2' })
  assert.equal(void1.kind, 'withdrawal_void')
  assert.ok(void1.result.voided_at)

  // Cajero NO puede anular la del dueño
  assert.throws(() => add(state, 'POST', `/api/cash-withdrawals/${w2.result.client_withdrawal_id}/void`, {}, { user: cashier, account: '1:2' }), /Solo puedes anular tus propias salidas/)
})

test('cierre del cajero cubre sus salidas y del dueño pero no la de otro cajero', () => {
  const state = fixture()
  const cashier1 = { ...user, id: 2, role: 'cajero', email: 'cashier1@test.local' }
  const cashier2 = { ...user, id: 3, role: 'cajero', email: 'cashier2@test.local' }

  // Dueño crea una extracción
  const ownerW = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 50, note: 'fondo inicial' })

  // Cajero1 crea una extracción
  const w1 = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 30, note: 'cambio' }, { user: cashier1, account: '1:2' })

  // Cajero2 crea una extracción
  const w2 = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 20, note: 'otro' }, { user: cashier2, account: '1:3' })

  // Venta para dar dinero
  sell(state, 1, { user: cashier1, account: '1:2' })

  // Cierre del cajero1 solo cubre su retiro, sin incorporar dueño ni cajero2.
  const c1Close = add(state, 'POST', '/api/cash-closes', { counted_cash: 0, opening_float: 0 }, { user: cashier1, account: '1:2' })
  assert.deepEqual(c1Close.withdrawalIds, [w1.result.id])
  assert.equal(ownerW.result.cash_close_id, null)
  assert.equal(w2.result.cash_close_id, null)
})


test('applyChanges fusiona una página incremental, aplica cobertura y respeta anulaciones', () => {
  const base = {
    ...emptyData(),
    products: [{ id: 10, name: 'Pan', stock: 20 }, { id: 11, name: 'Leche', stock: 5 }],
    sales: [
      { id: 100, client_sale_id: 'a', total: 10, cash_close_id: null },
      { id: 101, client_sale_id: 'b', total: 20, cash_close_id: null },
    ],
    currency_purchases: [{ id: 5, client_purchase_id: 'p', cash_close_id: null }],
    cash_withdrawals: [{ id: 7, client_withdrawal_id: 'w', cash_close_id: null }],
  }
  applyChanges(base, {
    products: [{ id: 10, name: 'Pan', stock: 19 }],
    sales: [{ id: 100, client_sale_id: 'a', total: 30, cash_close_id: null }],
    cash_closes: [{ id: 80, client_close_id: 'c', covered_sale_ids: [100], covered_purchase_ids: [5], covered_withdrawal_ids: [7] }],
    sale_corrections: [{ sale_id: 101, sale: null, client_sale_id: 'b' }],
    daily_stock: { date: '2026-09-15', products: [] },
    cash_close_coverage_version: 1,
  })
  assert.deepEqual(base.products.map((row) => row.id), [10], 'el catálogo completo refleja productos borrados')
  assert.equal(base.sales.length, 1)
  assert.equal(base.sales[0].total, 30, 'la venta existente se actualiza')
  assert.equal(base.sales[0].cash_close_id, 80)
  assert.equal(base.currency_purchases[0].cash_close_id, 80)
  assert.equal(base.cash_withdrawals[0].cash_close_id, 80)
  assert.equal(base.cash_closes[0].id, 80)
  assert.deepEqual(base.local_entries, {})
  assert.equal(base.cash_close_coverage_version, 1)
})

test('applyChanges conserva las líneas al recibir una corrección de pago sin items', () => {
  const base = { ...emptyData(), sales: [{ id: 100, client_sale_id: 'a', total: 10, payment_method: 'efectivo', items: [{ product_id: 10, quantity: 1, unit_price: 10 }] }] }
  applyChanges(base, {
    sale_corrections: [{ sale_id: 100, sale: { id: 100, client_sale_id: 'a', total: 12, payment_method: 'transferencia' }, cash_close: { id: 81, client_close_id: 'c' } }],
  })
  assert.equal(base.sales[0].payment_method, 'transferencia')
  assert.equal(base.sales[0].items[0].product_id, 10, 'el cliente conserva las líneas que no reenvía el servidor')
  assert.equal(base.cash_closes[0].id, 81)
})

test('la reconciliación compacta cierra y reabre ventas sin quitar operaciones pendientes', () => {
  const state = fixture()
  const cashier = { ...user, id: 2, role: 'cajero', email: 'cashier@test.local' }
  state.base.sales = [
    { id: 41, client_sale_id: 'old-sale', account_id: 2, register_id: 'web:2', cash_close_id: null, total: 100 },
    { id: 42, client_sale_id: 'other-sale', account_id: 3, register_id: 'web:3', cash_close_id: null, total: 200 },
  ]
  const pendingClose = add(state, 'POST', '/api/cash-closes', { counted_cash: 0 }, { user: cashier, account: '1:2' })
  const queued = state.outbox.find((op) => op.id === pendingClose.id)
  assert.ok(queued)

  applyChanges(state.base, { sale_states: [{ id: 41, cash_close_id: 901, closed: 1 }] })
  assert.equal(openSales(state.base, '1:2', false, cashier.email).length, 0)
  assert.equal(state.base.sales.find((sale) => sale.id === 41).cash_close_id, 901, 'se conserva el enlace real sin descargar el cierre privado')
  assert.equal(state.base.sales.find((sale) => sale.id === 42).server_closed, undefined, 'otra cuenta no se toca')
  assert.equal(state.base.sales.find((sale) => sale.id === 41).server_closed, undefined)
  assert.ok(state.outbox.includes(queued), 'la reconciliación no borra el cierre offline pendiente')

  applyChanges(state.base, { sale_states: [{ id: 41, cash_close_id: null, closed: 0 }] })
  assert.equal(openSales(state.base, '1:2', false, cashier.email).length, 1, 'una reapertura vuelve al período')
  assert.ok(state.outbox.includes(queued))
})

test('el estado del dueño restaura una venta aunque se haya retirado el cierre de caché', () => {
  const data = { ...emptyData(), sales: [{ id: 71, client_sale_id: 'owner-sale', cash_close_id: 901, total: 80 }],
    cash_closes: [{ id: 901, client_close_id: 'deleted-close' }] }
  data.cash_closes = [] // dropMissingCashCloses retiró el cierre eliminado
  assert.equal(openSales(data, '1:1', true).length, 0)
  applyChanges(data, { sale_states: [{ id: 71, cash_close_id: null, closed: 0 }] })
  assert.equal(openSales(data, '1:1', true).length, 1)
})

test('cierres offline solo cubren ventas/compras de la cuenta y retiros del register o legado propio', () => {
  const email = 'cashier@test.local'
  const data = { ...emptyData(), sales: [
    { id: 1, account_id: 2, register_id: 'web:2', cash_close_id: null },
    { id: 2, account_id: 3, register_id: 'web:2', cash_close_id: null },
    { id: 3, account_id: null, account_email: email, register_id: null, cash_close_id: null },
    { id: 4, account_id: null, register_id: null, cash_close_id: null },
    { id: 5, account_id: 2, account_email: email, register_id: 'web:other', cash_close_id: null },
  ], currency_purchases: [
    { id: 11, account_id: 2, account_email: email, register_id: 'web:2', cash_close_id: null },
    { id: 12, account_id: 3, register_id: 'web:2', cash_close_id: null },
    { id: 13, account_id: 2, account_email: email, register_id: 'web:other', cash_close_id: null },
  ], cash_withdrawals: [
    { id: 21, account_id: 2, register_id: 'web:2', cash_close_id: null },
    { id: 22, account_id: 1, register_id: 'web:1', cash_close_id: null },
    { id: 23, account_id: 2, register_id: null, account_email: email, cash_close_id: null },
    { id: 24, account_id: null, register_id: null, cash_close_id: null },
  ] }
  assert.deepEqual(openSales(data, '1:2', false, email).map((row) => row.id), [1, 3])
  assert.deepEqual(openPurchases(data, '1:2', false, email).map((row) => row.id), [11])
  assert.deepEqual(openWithdrawals(data, '1:2', false, email).map((row) => row.id), [21, 23])
  assert.equal(openWithdrawals(data, '1:1', true, 'owner@test.local').length, 4, 'dueño consolida todas las cuentas')
})

test('GET /api/cash-withdrawals: cajero solo ve las suyas, dueño ve todas', () => {
  const state = fixture()
  const cashier1 = { ...user, id: 2, role: 'cajero', email: 'cashier1@test.local' }
  const cashier2 = { ...user, id: 3, role: 'cajero', email: 'cashier2@test.local' }

  // Dueño crea una extracción
  const ownerW = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 50, note: 'fondo' })

  // Cajero1 crea una extracción
  const w1 = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 30, note: 'cambio' }, { user: cashier1, account: '1:2' })

  // Cajero2 crea una extracción
  const w2 = add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 20, note: 'otro' }, { user: cashier2, account: '1:3' })

  const data = project(state)

  // Dueño ve todas
  const ownerAll = readLocal(data, '/api/cash-withdrawals', '1:1', user)
  assert.deepEqual(ownerAll.map((w) => w.id), [ownerW.result.id, w1.result.id, w2.result.id])

  // Cajero1 solo ve la suya
  const c1All = readLocal(data, '/api/cash-withdrawals', '1:2', cashier1)
  assert.deepEqual(c1All.map((w) => w.id), [w1.result.id])

  // Cajero2 solo ve la suya
  const c2All = readLocal(data, '/api/cash-withdrawals', '1:3', cashier2)
  assert.deepEqual(c2All.map((w) => w.id), [w2.result.id])
})

test('gasto offline: tasa congelada de la tienda, categoría y resumen contable', () => {
  const state = fixture()
  const op = add(state, 'POST', '/api/accounting/expenses', { method: 'USD', amount: 10, concept: 'Bolsas para pan', category: 'insumos' }, { user: { ...user, usd_rate: 400 } })
  assert.equal(op.kind, 'expense')
  assert.equal(op.result.pending, true)
  assert.equal(op.result.exchange_rate, 400)
  assert.equal(op.result.cup_amount, 4000)
  // Mismas reglas de validación que el servidor: un gasto aceptado aquí no puede ser rechazado allá.
  assert.throws(() => add(state, 'POST', '/api/accounting/expenses', { method: 'efectivo', amount: 5, concept: 'Categoría inventada', category: 'inventado' }), /Categoría inválida/)
  assert.throws(() => add(state, 'POST', '/api/accounting/expenses', { method: 'efectivo', amount: 0, concept: 'Sin monto' }), /monto/)
  assert.throws(() => add(state, 'POST', '/api/accounting/expenses', { method: 'efectivo', amount: 5, concept: 'ab' }), /3 y 200/)

  const data = project(state)
  const rows = readLocal(data, '/api/accounting/expenses?month=2026-09', '1:1', user)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].category, 'insumos')
  const summary = readLocal(data, '/api/accounting/summary?month=2026-09', '1:1', user)
  assert.equal(summary.totals.expenses_usd, 10)
  assert.equal(summary.totals.expenses_cup, 4000, 'el gasto en divisa resta por su tasa congelada')
  assert.equal(summary.totals.result_cup, -4000)
  assert.deepEqual(summary.totals.category_totals, { insumos: { cup: 4000, usd: 10, eur: 0 } })
  assert.equal(summary.totals.missing_rate_count, 0)
  // Idempotencia por client_expense_id, igual que en la cola de ventas
  const again = add(state, 'POST', '/api/accounting/expenses', { client_expense_id: op.body.client_expense_id, method: 'USD', amount: 10, concept: 'Bolsas para pan' })
  assert.equal(again.kind, 'noop')
})

test('salarios de la caja cuentan en el desglose por categoría igual que un gasto, una sola vez', () => {
  const at = '2026-09-15 12:00:00'
  const data = { ...emptyData(), expenses: [
    { id: 9, client_expense_id: 'e9', created_at: at, method: 'efectivo', amount: 100, concept: 'Salario fuera', category: 'salarios', cup_amount: null, voided_at: null },
  ], cash_withdrawals: [
    { id: 1, created_at: at, method: 'efectivo', amount: 300, kind: 'negocio', category: 'salarios', cup_amount: null, voided_at: null },
    { id: 2, created_at: at, method: 'USD', amount: 10, kind: 'negocio', category: 'salarios', cup_amount: 4000, voided_at: null },
    // No cuentan: anulado, otro apartado, sin categoría de salario
    { id: 3, created_at: at, method: 'efectivo', amount: 70, kind: 'negocio', category: 'salarios', cup_amount: null, voided_at: '2026-09-16 09:00:00' },
    { id: 4, created_at: at, method: 'efectivo', amount: 50, kind: 'mercancia', category: 'salarios', cup_amount: null, voided_at: null },
    { id: 5, created_at: at, method: 'efectivo', amount: 80, kind: 'negocio', category: null, cup_amount: null, voided_at: null },
  ] }
  const summary = monthlyAccounting(data, '2026-09')
  assert.deepEqual(summary.totals.category_totals, { salarios: { cup: 4400, usd: 10, eur: 0 } })
  // El negocio sin categoría (id 5) sí resta del resultado, pero no aparece en salarios
  assert.equal(summary.totals.expenses_cup, 4480, 'la extracción de caja resta una vez, igual que el gasto')
  assert.equal(summary.totals.merchandise_cup, 50)
})

test('gasto en divisa sin tasa no resta del resultado y se avisa', () => {
  const state = fixture()
  add(state, 'POST', '/api/accounting/expenses', { method: 'EUR', amount: 20, concept: 'Gasto sin tasa' })
  add(state, 'POST', '/api/cash-withdrawals', { method: 'USD', amount: 5, note: 'Salida en dólares' })
  add(state, 'POST', '/api/cash-withdrawals', { method: 'efectivo', amount: 30, note: 'Surtir la tienda', kind: 'mercancia' })
  const summary = readLocal(project(state), '/api/accounting/summary?month=2026-09', '1:1', user)
  assert.equal(summary.totals.expenses_cup, 0)
  assert.equal(summary.totals.expenses_eur, 20)
  assert.equal(summary.totals.missing_rate_count, 1)
  assert.equal(summary.totals.unclassified_cup, 0, 'en divisa sin clasificar solo suma su parte CUP (0)')
  assert.equal(summary.totals.unclassified_count, 1)
  assert.equal(summary.totals.merchandise_cup, 30)
})

test('anular gasto offline deja quién anuló y el resumen deja de contarlo', () => {
  const state = fixture()
  const op = add(state, 'POST', '/api/accounting/expenses', { method: 'efectivo', amount: 50, concept: 'Almuerzo de repartidores' })
  const voidOp = add(state, 'POST', `/api/accounting/expenses/${op.body.client_expense_id}/void`, {})
  assert.equal(voidOp.kind, 'expense_void')
  assert.equal(voidOp.result.voided_by_email, user.email)
  assert.throws(() => add(state, 'POST', '/api/accounting/expenses/no-existe/void', {}), /no encontrado/)
  const data = project(state)
  assert.equal(data.expenses[0].voided_at, voidOp.result.voided_at)
  assert.equal(data.expenses[0].voided_by_email, user.email)
  const summary = readLocal(data, '/api/accounting/summary?month=2026-09', '1:1', user)
  assert.equal(summary.totals.expenses_cup, 0)
})

test('solo el dueño registra y anula gastos', () => {
  const state = fixture()
  assert.throws(() => add(state, 'POST', '/api/accounting/expenses', { method: 'efectivo', amount: 5, concept: 'Gasto de cajero' }, { user: { ...user, role: 'cajero' }, account: '1:2' }), /Solo el dueño/)
  assert.throws(() => add(state, 'POST', '/api/accounting/expenses/x/void', {}, { user: { ...user, role: 'cajero' }, account: '1:2' }), /Solo el dueño/)
})

test('el snapshot trae gastos y reconcilia anulaciones de otro aparato', () => {
  const state = fixture()
  const base = applyChanges(state.base, {
    expenses: [{ id: 7, client_expense_id: 'srv-1', method: 'efectivo', amount: 20, concept: 'Gasto del servidor', category: 'otros', created_at: '2026-09-20 12:00:00', voided_at: null }],
    expense_states: [{ id: 7, voided_at: null, voided: 0 }],
  })
  assert.equal(base.expenses.length, 1)
  // La misma página dos veces deja lo mismo (idempotente)
  assert.equal(applyChanges(structuredClone(base), { expenses: base.expenses }).expenses.length, 1)
  const after = applyChanges(structuredClone(base), { expense_states: [{ id: 7, voided_at: '2026-09-21 10:00:00', voided: 1 }] })
  assert.equal(after.expenses[0].voided_at, '2026-09-21 10:00:00')
  const summary = monthlyAccounting(after, '2026-09')
  assert.equal(summary.totals.expenses_cup, 0)
})

test('monthlyAccounting respeta el mes y combina días de solo gastos', () => {
  const state = fixture()
  sell(state, 1) // 10 en efectivo, 4 de utilidad (10 - 6 de costo)
  add(state, 'POST', '/api/accounting/expenses', { method: 'efectivo', amount: 3, concept: 'Gasto del día de venta' })
  add(state, 'POST', '/api/accounting/expenses', { method: 'efectivo', amount: 2, concept: 'Gasto sin ventas', client_expense_id: 'otro-dia' }, { now: '2026-09-20T14:00:00.000Z' })
  const summary = monthlyAccounting(project(state), '2026-09')
  assert.equal(summary.days.length, 2, 'un día con solo gastos aparece en el resumen')
  const noSales = summary.days.find((d) => d.date === '2026-09-20')
  assert.equal(noSales.income, 0)
  assert.equal(noSales.expenses_cup, 2)
  assert.equal(noSales.result_cup, -2)
  assert.equal(summary.totals.expenses_cup, 5)
  assert.equal(summary.totals.result_cup, -1)
  assert.equal(monthlyAccounting(project(state), '2026-10').totals.expenses_cup, 0, 'otro mes no mezcla gastos')
})

test('accountingCsv sin conexión incluye resumen, categorías y escape anti-fórmula', () => {
  const csv = accountingCsv(
    { totals: { income: 100, profit: 40, expenses_cup: 10, expenses_usd: 0, expenses_eur: 0, result_cup: 30 }, days: [{ date: '2026-09-15', income: 100, profit: 40, expenses_cup: 10, expenses_usd: 0, expenses_eur: 0, result_cup: 30 }] },
    [{ created_at: '2026-09-15 12:00:00', concept: '=peligro', category: 'salarios', method: 'efectivo', amount: 10, voided_at: null }],
    '2026-09',
  )
  assert.match(csv, /Total 2026-09/)
  assert.match(csv, /"'=peligro/)
  assert.match(csv, /Salarios/)
  assert.match(csv, /Activo/)
})
