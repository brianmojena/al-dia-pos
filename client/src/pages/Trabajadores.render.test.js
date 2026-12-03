import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import reactPlugin from '@vitejs/plugin-react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// Un solo servidor de Vite para todo el archivo; BroadcastChannel no existe en Node como en el navegador.
const vite = await createServer({
  configFile: false,
  plugins: [reactPlugin()],
  root: process.cwd(),
  server: { middlewareMode: true, hmr: false },
  appType: 'custom',
  logLevel: 'silent',
})
const previousBroadcastChannel = globalThis.BroadcastChannel
globalThis.BroadcastChannel = undefined
after(async () => {
  globalThis.BroadcastChannel = previousBroadcastChannel
  await vite.close()
})
const T = await vite.ssrLoadModule('/src/components/Trabajadores.jsx')
const noop = () => {}

test('Trabajadores: términos y cuenta de cada trabajador', () => {
  assert.equal(T.terminos({ daily_rate: 500, percent: 2 }), '$ 500 por día + 2 % de lo vendido')
  assert.equal(T.terminos({ daily_rate: 0, percent: 2.5 }), '2,5 % de lo vendido')
  assert.equal(T.terminos({ daily_rate: 300, percent: 0 }), '$ 300 por día')
  assert.equal(T.cuentaLabel({ account_id: null, account_email: null }), 'Trabajador normal')
  assert.equal(T.cuentaLabel({ account_id: 3, account_email: 'caja@test.local' }), 'caja@test.local')
  assert.equal(T.cuentaLabel({ account_id: 3, account_email: null }), 'Cuenta de cajero eliminada')
})

test('Trabajadores: lista con pagos, acciones y estado vacío', () => {
  const empty = renderToStaticMarkup(createElement(T.WorkerRows, { workers: [], onPay: noop, onEdit: noop, onRemove: noop }))
  assert.match(empty, /Todavía no tienes trabajadores/)

  const workers = [
    { id: 1, name: 'Ana', account_id: null, account_email: null, daily_rate: 500, percent: 0, last_period_end: '2026-11-17' },
    { id: 2, name: 'Luis', account_id: 7, account_email: 'caja@test.local', daily_rate: 0, percent: 2, last_period_end: null },
    { id: 3, name: 'Rosa', account_id: 8, account_email: null, daily_rate: 100, percent: 1, last_period_end: null },
  ]
  const html = renderToStaticMarkup(createElement(T.WorkerRows, { workers, onPay: noop, onEdit: noop, onRemove: noop }))
  assert.match(html, /Ana/)
  assert.match(html, /Trabajador normal/)
  assert.match(html, /Pagado hasta martes 17 nov/)
  assert.match(html, /caja@test\.local/)
  assert.match(html, /2 % de lo vendido/)
  assert.match(html, /Cuenta de cajero eliminada/)
  assert.match(html, /Sin pagos todavía/)
  assert.equal((html.match(/>Pagar</g) || []).length, 3)
  assert.equal((html.match(/>Editar</g) || []).length, 3)
  assert.equal((html.match(/>Quitar</g) || []).length, 3)
})

test('Trabajadores: pagos hechos con anulados y origen', () => {
  const payments = [
    { id: 1, worker_name: 'Ana', period_start: '2026-11-01', period_end: '2026-11-15', days: 1, amount: 500, source: 'caja', method: 'efectivo', voided_at: null },
    { id: 2, worker_name: 'Luis', period_start: '2026-11-01', period_end: '2026-11-15', days: 3, amount: 60, source: 'fuera', method: 'transferencia', voided_at: '2026-11-16 10:00:00' },
  ]
  const html = renderToStaticMarkup(createElement(T.PaymentRows, { payments }))
  assert.match(html, /De la caja · efectivo/)
  assert.match(html, /De fuera · transferencia/)
  assert.equal((html.match(/>Anulado</g) || []).length, 1, 'solo el pago anulado lleva la etiqueta')
  assert.match(html, /opacity-50/)
  assert.match(html, /1 día/)
  assert.match(html, /3 días/)
})

test('Trabajadores: el porcentaje solo aparece con cuenta de cajero', () => {
  const cashiers = [{ id: 7, email: 'caja@test.local' }, { id: 8, email: 'otra@test.local' }]
  const base = { cashiers, saving: false, error: '', onSave: noop, onCancel: noop }

  const normal = renderToStaticMarkup(createElement(T.WorkerForm, { ...base, worker: null, linked: new Set() }))
  assert.match(normal, /Agregar trabajador/)
  assert.doesNotMatch(normal, /Porcentaje de lo vendido/)
  assert.match(normal, /Sin cuenta \(trabajador normal\)/)

  const withAccount = renderToStaticMarkup(createElement(T.WorkerForm, {
    ...base,
    worker: { id: 1, name: 'Luis', account_id: 7, daily_rate: 0, percent: 2 },
    linked: new Set(),
  }))
  assert.match(withAccount, /Editar trabajador/)
  assert.match(withAccount, /Porcentaje de lo vendido/)
  assert.match(withAccount, /<option value="7" selected="">caja@test\.local<\/option>/)
})

test('Trabajadores: un cajero ya ligado a otro trabajador no se ofrece', () => {
  const cashiers = [{ id: 7, email: 'caja@test.local' }, { id: 8, email: 'otra@test.local' }]
  const html = renderToStaticMarkup(createElement(T.WorkerForm, {
    worker: null, cashiers, linked: new Set([7]), saving: false, error: '', onSave: noop, onCancel: noop,
  }))
  assert.doesNotMatch(html, /caja@test\.local/)
  assert.match(html, /otra@test\.local/)
})

test('Trabajadores: cuenta de cajero borrada se conserva al editar', () => {
  const html = renderToStaticMarkup(createElement(T.WorkerForm, {
    worker: { id: 1, name: 'Luis', account_id: 9, daily_rate: 0, percent: 2 },
    cashiers: [{ id: 8, email: 'otra@test.local' }],
    linked: new Set(),
    saving: false,
    error: 'El porcentaje no puede pasar de 100.',
    onSave: noop,
    onCancel: noop,
  }))
  assert.match(html, /<option value="9" selected="">Cuenta de cajero eliminada<\/option>/)
  assert.match(html, /El porcentaje no puede pasar de 100\./)
})

test('Trabajadores: desglose del pago con días, porcentaje y total', () => {
  assert.equal(T.PayBreakdown({ preview: null }), null)
  const html = renderToStaticMarkup(createElement(T.PayBreakdown, {
    preview: { days: 5, daily_rate: 100, percent: 2, sales_total: 3000, sales_count: 4, fixed_amount: 500, percent_amount: 60, amount: 560 },
  }))
  assert.match(html, /5 días × \$ 100/)
  assert.match(html, /2 % de \$ 3000 \(4 ventas\)/)
  assert.match(html, /\$ 560/)

  const oneDay = renderToStaticMarkup(createElement(T.PayBreakdown, {
    preview: { days: 1, daily_rate: 100, percent: 0, sales_total: 0, sales_count: 0, fixed_amount: 100, percent_amount: 0, amount: 100 },
  }))
  assert.match(oneDay, /1 día × \$ 100/)
  assert.doesNotMatch(oneDay, /de \$ 0/, 'sin porcentaje no se muestra la fila de ventas')
})
