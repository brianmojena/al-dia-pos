import test from 'node:test'
import assert from 'node:assert/strict'
import { parseServerDate, receivedDayOptions, formatReceivedOn } from './dates.js'

// El servidor guarda siempre en UTC. Lo que cambia es CÓMO viene escrito el
// texto, y de ahí salía que la misma venta tuviera una hora en la pantalla y
// otra en el Excel del mes.

test('la fecha de SQLite ("2026-07-14 09:10:00") se lee como UTC', () => {
  assert.equal(parseServerDate('2026-07-14 09:10:00').toISOString(), '2026-07-14T09:10:00.000Z')
})

test('una fecha con la T de ISO pero sin zona también es UTC', () => {
  // Antes se le pasaba tal cual a new Date(), que la leía como hora local: en
  // Cuba la venta aparecía 4 horas más tarde de lo que fue.
  assert.equal(parseServerDate('2026-07-14T09:10:00').toISOString(), '2026-07-14T09:10:00.000Z')
})

test('si el texto ya dice su zona, se respeta', () => {
  assert.equal(parseServerDate('2026-07-14T09:10:00Z').toISOString(), '2026-07-14T09:10:00.000Z')
  assert.equal(parseServerDate('2026-07-14T05:10:00-04:00').toISOString(), '2026-07-14T09:10:00.000Z')
})

test('sin fecha o con basura no explota', () => {
  assert.equal(parseServerDate(null), null)
  assert.equal(parseServerDate(''), null)
  assert.equal(parseServerDate('no es una fecha'), null)
})

test('las fechas de llegada son hoy y los 3 días anteriores', () => {
  assert.deepEqual(receivedDayOptions('2026-12-24'), [
    { value: '', label: 'Hoy' },
    { value: '2026-12-23', label: 'Ayer, miércoles 23 de diciembre' },
    { value: '2026-12-22', label: 'martes 22 de diciembre' },
    { value: '2026-12-21', label: 'lunes 21 de diciembre' },
  ])
  assert.equal(formatReceivedOn('2026-12-22'), '22 dic')
})

test('las fechas de llegada cruzan de mes y de año', () => {
  const values = (today) => receivedDayOptions(today).slice(1).map((o) => o.value)
  assert.deepEqual(values('2027-01-02'), ['2027-01-01', '2026-12-31', '2026-12-30'])
  assert.deepEqual(values('2027-03-01'), ['2027-02-28', '2027-02-27', '2027-02-26'])
})
