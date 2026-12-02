import test from 'node:test'
import assert from 'node:assert/strict'
import { purchaseSplit } from './payment.js'
import { emptyData, project, prepareOperation, readLocal } from './offlineModel.js'

test('purchaseSplit: la venta invierte la compra; sin kind cuenta como compra', () => {
  const usd = { foreign_currency: 'USD', foreign_amount: 20, cup_amount: 6800 }
  assert.deepEqual(purchaseSplit({ ...usd, kind: 'compra' }), { cash: -6800, transfer: 0, usd: 20, eur: 0 })
  assert.deepEqual(purchaseSplit(usd), { cash: -6800, transfer: 0, usd: 20, eur: 0 }, 'fila vieja sin kind')
  assert.deepEqual(purchaseSplit({ ...usd, kind: 'venta' }), { cash: 6800, transfer: 0, usd: -20, eur: 0 })

  const eur = { foreign_currency: 'EUR', foreign_amount: 10, cup_amount: 3900, kind: 'venta' }
  assert.deepEqual(purchaseSplit(eur), { cash: 3900, transfer: 0, usd: 0, eur: -10 })
})

const user = { id: 1, role: 'dueño', email: 'owner@test.local', transfer_limit: 200 }
let sequence = 0
const fixture = () => ({ base: { ...emptyData(), products: [] }, outbox: [], nextId: -1 })
const ctx = (state) => ({ account: '1:1', user, now: '2026-09-15T14:00:00.000Z', newId: () => `sale-test-${++sequence}`, localId: () => state.nextId-- })
const add = (state, path, body) => {
  const op = prepareOperation(project(state), 'POST', path, body, ctx(state))
  if (op.kind !== 'noop') state.outbox.push(op)
  return op
}

test('venta de divisa sin internet: resta billetes, suma pesos y cuadra el arqueo', () => {
  const state = fixture()
  const operacion = (extra) => ({ client_purchase_id: `op-${++sequence}`, foreign_currency: 'USD', exchange_rate: 340, shop_rate: 350, ...extra })

  const compra = add(state, '/api/currency-purchases', operacion({ kind: 'compra', foreign_amount: 20 }))
  assert.equal(compra.result.kind, 'compra')
  const sinTipo = add(state, '/api/currency-purchases', operacion({ foreign_amount: 1 }))
  assert.equal(sinTipo.result.kind, 'compra', 'sin kind se guarda como compra')
  assert.throws(() => add(state, '/api/currency-purchases', operacion({ kind: 'prestamo', foreign_amount: 1 })), /Tipo inválido: compra o venta/)
  assert.throws(() => add(state, '/api/currency-purchases', operacion({ kind: 'venta', foreign_amount: 0 })), /Falta cuántos dólares o euros se venden/)

  const venta = add(state, '/api/currency-purchases', operacion({ kind: 'venta', foreign_amount: 5, exchange_rate: 350 }))
  assert.equal(venta.body.kind, 'venta')
  assert.equal(venta.result.kind, 'venta')
  assert.equal(venta.result.cup_amount, 1750)

  // Compra 20 USD + 1 USD, vende 5 USD: quedan 16 USD y se pagan 6800+340 y entran 1750 pesos.
  const data = project(state)
  const holdings = readLocal(data, '/api/dashboard', '1:1', user).holdings
  assert.equal(holdings.usd, 16)
  assert.equal(holdings.cash, -(6800 + 340) + 1750)

  const close = add(state, '/api/cash-closes', { counted_cash: 10000 + holdings.cash, opening_float: 10000, counted_usd: 16 })
  assert.equal(close.result.expected_cash, 10000 + holdings.cash)
  assert.equal(close.result.expected_usd, 16)
  assert.equal(close.result.difference, 0)
  assert.equal(close.result.difference_usd, 0)
})
