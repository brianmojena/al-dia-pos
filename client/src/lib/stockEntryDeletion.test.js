import test from 'node:test'
import assert from 'node:assert/strict'
import { deleteStockEntry, shortfallMessage } from './stockEntryDeletion.js'

const reply = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data })
const entry = { id: 7, product_name: 'Refresco', quantity: 5 }

test('si el servidor acepta a la primera, no se pregunta nada', async () => {
  const calls = []
  const result = await deleteStockEntry(entry, {
    request: async (path, options) => { calls.push([path, options.method, options.body]); return reply(200, { ok: true }) },
    confirm: () => { throw new Error('no debía preguntar') },
  })
  assert.deepEqual(result, { ok: true, adjusted: false, deducted: undefined, shortfall: undefined, orphan: false })
  assert.deepEqual(calls, [['/api/products/stock-entries/7', 'DELETE', undefined]])
})

test('con stock insuficiente pregunta, y solo si el dueño confirma repite con allow_shortfall', async () => {
  const bodies = []
  const asked = []
  const request = async (path, options) => {
    bodies.push(options.body ? JSON.parse(options.body) : null)
    return bodies.length === 1
      ? reply(409, { error: 'x', code: 'insufficient_stock', current_stock: 2, entry_quantity: 5, shortfall: 3 })
      : reply(200, { ok: true, adjusted: true, deducted: 2, shortfall: 3 })
  }
  const result = await deleteStockEntry(entry, { request, confirm: (text) => { asked.push(text); return true } })
  assert.deepEqual(bodies, [null, { allow_shortfall: true }])
  assert.equal(asked.length, 1)
  assert.match(asked[0], /Solo quedan 2 de Refresco/)
  assert.match(asked[0], /en 0/)
  assert.equal(result.adjusted, true); assert.equal(result.deducted, 2); assert.equal(result.shortfall, 3)
})

test('si el dueño no confirma, no se envía nada más', async () => {
  let sent = 0
  const result = await deleteStockEntry(entry, {
    request: async () => { sent += 1; return reply(409, { code: 'insufficient_stock', current_stock: 0, entry_quantity: 5 }) },
    confirm: () => false,
  })
  assert.equal(sent, 1)
  assert.deepEqual(result, { ok: false, cancelled: true })
})

test('otros errores se muestran tal cual y un 409 distinto no ofrece forzar', async () => {
  await assert.rejects(deleteStockEntry(entry, { request: async () => reply(400, { error: 'Solo se pueden borrar entradas de mercancía' }), confirm: () => true }), /Solo se pueden borrar entradas/)
  await assert.rejects(deleteStockEntry(entry, { request: async () => reply(409, { error: 'Este producto ya no lleva control de stock', code: 'not_tracked' }), confirm: () => { throw new Error('no debía preguntar') } }), /control de stock/)
  await assert.rejects(deleteStockEntry(entry, { request: async () => ({ ok: false, status: 500, json: async () => { throw new Error('no json') } }), confirm: () => true }), /No se pudo borrar la entrada/)
})

test('un producto ya borrado se reporta como huérfano', async () => {
  const result = await deleteStockEntry(entry, { request: async () => reply(200, { ok: true, orphan: true }), confirm: () => false })
  assert.equal(result.orphan, true)
})

test('el mensaje nombra el producto aunque falte el nombre', () => {
  assert.match(shortfallMessage({}, { current_stock: 1, entry_quantity: 4 }), /de el producto/)
})
