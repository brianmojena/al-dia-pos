import test from 'node:test'
import assert from 'node:assert/strict'
import { findByBarcode, looksLikeCode, createScanGate, stockProblem } from './barcodeSale.js'

test('solo coincide el código exacto, nunca un producto sin código', () => {
  const products = [{ id: 1, barcode: null }, { id: 2, barcode: '7501234567895' }]
  assert.equal(findByBarcode(products, ' 7501234567895 ').id, 2)
  assert.equal(findByBarcode(products, '750123456789'), null)
  assert.equal(findByBarcode(products, ''), null)
  assert.equal(looksLikeCode('7501234567895'), true)
  assert.equal(looksLikeCode('arroz'), false)
  assert.equal(looksLikeCode('leche 1000000'), false)
})

test('un código quieto delante de la cámara cuenta una sola vez', () => {
  const gate = createScanGate(2000)
  assert.equal(gate('A', 0), true)
  for (let t = 500; t <= 10000; t += 500) assert.equal(gate('A', t), false)
  assert.equal(gate('B', 10100), true)
  assert.equal(gate('A', 10200), false, 'alternar dos códigos a la vista no repite')
  assert.equal(gate('A', 12200), true, 'tras 2 s sin verlo vuelve a contar')
})

test('límite de stock para sueltos y paquetes', () => {
  const p = { name: 'Cigarros', stock: 21, pack_size: 20 }
  assert.equal(stockProblem(p, 0, true), null)
  assert.match(stockProblem(p, 2, true), /No queda más/)
  assert.equal(stockProblem(p, 20), null)
  assert.match(stockProblem(p, 21), /No queda más/)
  assert.match(stockProblem({ ...p, stock: 0 }, 0), /agotado/)
})
