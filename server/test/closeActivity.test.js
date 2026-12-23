const test = require('node:test');
const assert = require('node:assert/strict');
const { computeActivity } = require('../lib/closeActivity');

// La tienda usa UTC-4 fijo hasta noviembre de 2027 (ver businessDay): 21:00 UTC = 17:00 local.
const venta = (id, created_at, total, extra = {}) => ({ id, created_at, total, cash_received: null, received_at: null, ...extra });
const close = { opened_at: '2026-01-10 13:00:00', closed_at: '2026-01-11 03:20:00' }; // 9:00 → 23:20 local

test('hueco entre ventas consecutivas, en hora local', () => {
  const r = computeActivity({ close, sales: [venta(1, '2026-01-10 15:00:00', 100), venta(2, '2026-01-10 21:00:00', 100)] });
  assert.deepEqual(r.gaps, [{ from: '11:00', to: '17:00', minutes: 360 }]);
  assert.deepEqual(r.hourly, [{ hour: 11, sales: 1, total: 100 }, { hour: 17, sales: 1, total: 100 }]);
  assert.equal(computeActivity({ close, sales: [venta(1, '2026-01-10 15:00:00', 1), venta(2, '2026-01-10 16:00:00', 1)] }).gaps.length, 0);
});

test('concentración al final del día', () => {
  const sales = [venta(1, '2026-01-10 15:00:00', 100), venta(2, '2026-01-11 02:30:00', 200), venta(3, '2026-01-11 03:10:00', 700)];
  assert.deepEqual(computeActivity({ close, sales }).endLoad, { minutes: 90, sales: 2, total: 900, pct: 90 });
});

test('retraso: null sin received_at; con él cuenta solo lo que pasa del umbral', () => {
  const sin = computeActivity({ close, sales: [venta(1, '2026-01-10 15:00:00', 100)] });
  assert.equal(sin.late, null);
  const con = computeActivity({ close, sales: [
    venta(1, '2026-01-10 15:00:00', 100, { received_at: '2026-01-10 15:00:02' }),
    venta(2, '2026-01-10 15:10:00', 300, { received_at: '2026-01-10 17:10:00' }),
  ] });
  assert.deepEqual(con.late, { count: 1, total: 300, maxLagMinutes: 120 });
});

test('top 3 de ventas grandes y sin eventos cart es null', () => {
  const sales = [10, 500, 40, 300, 20].map((t, i) => venta(i + 1, `2026-01-10 15:0${i}:00`, t, { cash_received: t }));
  const r = computeActivity({ close, sales });
  assert.deepEqual(r.bigSales.map((s) => s.id), [2, 4, 3]);
  assert.equal(r.bigSales[0].at, '2026-01-10 15:01:00');
  assert.equal(r.cart, null);
  assert.deepEqual(r.corrections, { voids: 0, stock_adjustments: 0, withdrawals: 0, expenses: 0 });
});

test('resumen de carrito y correcciones', () => {
  const r = computeActivity({ close,
    events: [{ kind: 'cart_remove', amount: 50 }, { kind: 'cart_qty_down', amount: 10 }, { kind: 'cart_clear', amount: 200 }],
    corrections: [{ action: 'anular' }, { action: 'pago' }], stockEntries: [{}], withdrawals: [{}, {}], expenses: [{}] });
  assert.deepEqual(r.cart, { removed_lines: 1, qty_down: 1, cleared_carts: 1, value: 260 });
  assert.deepEqual(r.corrections, { voids: 1, stock_adjustments: 1, withdrawals: 2, expenses: 1 });
  assert.deepEqual(r.hourly, []);
});
