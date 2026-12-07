import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRows, checkRows, parseQuantity, toImportItems } from './merchandise.js'
import { prepareOperation } from './offlineModel.js'

const products = [
  { id: 1, name: 'Refresco', sale_price: 200, purchase_price: 140, stock: 10 },
  { id: 2, name: 'Arroz', sale_price: 300, purchase_price: 200, stock: 5, unit: 'lb', track_stock: 1 },
  { id: 3, name: 'Sal', sale_price: 50, purchase_price: 20, stock: 0, unit: 'lb', track_stock: 0 },
]
const item = (o) => ({ line: 'x', name: 'x', product_id: null, quantity: 1, unit_cost: null, note: null, ...o })
const check = (items) => checkRows(buildRows(items, products), products)

test('producto existente: nombre del catálogo, su precio y costo vacío se conserva', () => {
  const rows = check([item({ name: 'refresco lata', product_id: 1, quantity: 24 })])
  assert.deepEqual(rows[0].errors, [])
  assert.deepEqual(toImportItems(rows), [{ name: 'Refresco', sale_price: 200, purchase_price: null, stock: 24 }])
})

test('por peso admite 3 decimales; por unidad no', () => {
  assert.equal(parseQuantity('2,350'), 2.35)
  assert.deepEqual(check([item({ product_id: 2, quantity: 2.355 })])[0].errors, [])
  assert.equal(check([item({ product_id: 1, quantity: 1.5 })])[0].errors.length, 1)
})

test('errores: sin cantidad, nuevo sin precio, repetidos y nuevo con nombre existente', () => {
  assert.match(check([item({ product_id: 1, quantity: null })])[0].errors[0], /cantidad/)
  assert.match(check([item({ name: 'Galletas' })])[0].errors[0], /precio de venta/)
  const twice = check([item({ product_id: 1 }), item({ product_id: 1 })])
  assert.ok(twice.every((r) => r.errors.length === 1))
  assert.match(check([item({ name: 'REFRESCO' })])[0].errors[0], /Ya existe/)
})

test('sin control de stock no pide cantidad', () => {
  const rows = check([item({ product_id: 3, quantity: null })])
  assert.deepEqual(rows[0].errors, [])
  assert.equal(toImportItems(rows)[0].stock, null)
})

test('la cola offline acepta la suma decimal y conserva unidad y costo', () => {
  const [sent] = toImportItems(check([item({ product_id: 2, quantity: 1.255 })]))
  // Igual que la rama de importación de offlineClient.js.
  const { stock, ...body } = { ...sent, purchase_price: sent.purchase_price ?? 200 }
  const op = prepareOperation({ products }, 'PUT', '/api/products/2', { ...body, add_stock: stock },
    { account: 'u:1', user: { email: 'a@b.c' }, newId: () => 'id', localId: () => -1 })
  assert.equal(op.result.stock, 6.255)
  assert.equal(op.result.unit, 'lb')
  assert.equal(op.body.add_stock, 1.255)
  assert.equal(op.body.purchase_price, 200)
})
