const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, registerUser, createProduct, createCashier } = require('./helpers');
const { businessToday } = require('../lib/businessDay');

const daysAgo = (n) => {
  const date = new Date(`${businessToday()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - n);
  return date.toISOString().slice(0, 10);
};

test('mercancía con fecha de llegada anterior', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());
  const { api, db } = ctx;
  const owner = await registerUser(api);
  const cashier = await createCashier(api, owner);

  const put = (id, body, token = owner) => api('PUT', `/api/products/${id}`, { token, body });
  const productRow = async (id) => (await db.execute({ sql: 'SELECT * FROM products WHERE id = ?', args: [id] })).rows[0];
  const entriesOf = async (id) => (await db.execute({ sql: 'SELECT * FROM stock_entries WHERE product_id = ? ORDER BY id', args: [id] })).rows;
  const dayRow = async (id) => (await api('GET', '/api/products/day-stock', { token: owner })).body.products.find((p) => p.id === id);
  // Producto que ya existía de antes, para que ni su alta ni sus filas sean de hoy.
  let n = 0;
  const oldProduct = async (stock = 10) => {
    const id = await createProduct(api, owner, { name: `Viejo ${++n}`, stock });
    await db.execute({ sql: "UPDATE products SET created_at = '2020-01-01 12:00:00' WHERE id = ?", args: [id] });
    await db.execute({ sql: "UPDATE stock_entries SET created_at = '2020-01-01 12:00:00' WHERE product_id = ?", args: [id] });
    return id;
  };

  await t.test('3 días atrás suma stock y guarda ambas fechas', async () => {
    const id = await oldProduct();
    const res = await put(id, { add_stock: 5, received_on: daysAgo(3) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(Number(res.body.stock), 15);
    const entry = (await entriesOf(id)).at(-1);
    assert.equal(entry.received_on, daysAgo(3));
    assert.equal(entry.created_at.slice(0, 10), new Date().toISOString().slice(0, 10));
    const row = await dayRow(id);
    assert.deepEqual([row.opening_stock, row.entries_stock, row.current_stock], [15, 0, 15]);
  });

  await t.test('fechas fuera de rango o inválidas no cambian nada', async () => {
    const id = await oldProduct();
    for (const received_on of [daysAgo(4), daysAgo(-1), '2026-02-30', 'ayer', 5]) {
      assert.equal((await put(id, { add_stock: 5, received_on })).status, 400, String(received_on));
    }
    assert.equal((await put(id, { received_on: daysAgo(1) })).status, 400);
    assert.equal((await api('POST', '/api/products', { token: owner, body: { name: 'Sin cantidad', sale_price: 1, received_on: daysAgo(1) } })).status, 400);
    assert.equal(Number((await productRow(id)).stock), 10);
  });

  await t.test('hoy se guarda como NULL', async () => {
    const id = await oldProduct();
    assert.equal((await put(id, { add_stock: 1, received_on: daysAgo(0) })).status, 200);
    assert.equal((await entriesOf(id)).at(-1).received_on, null);
  });

  await t.test('el cajero no puede y otra tienda tampoco', async () => {
    const id = await oldProduct();
    assert.equal((await put(id, { add_stock: 5, received_on: daysAgo(1) }, cashier.token)).status, 403);
    assert.equal((await api('POST', '/api/products', { token: cashier.token, body: { name: 'Del cajero', sale_price: 1, stock: 2, received_on: daysAgo(1) } })).status, 403);
    const other = await registerUser(api);
    assert.equal((await put(id, { add_stock: 5, received_on: daysAgo(1) }, other)).status, 404);
    assert.equal(Number((await productRow(id)).stock), 10);
  });

  await t.test('el mismo operation_id suma una sola vez', async () => {
    const id = await oldProduct();
    const body = { add_stock: 5, received_on: daysAgo(1), operation_id: 'atrasada-1' };
    assert.equal((await put(id, body)).status, 200);
    assert.equal((await put(id, body)).status, 200);
    assert.equal(Number((await productRow(id)).stock), 15);
  });

  await t.test('un arqueo desde ese día bloquea; uno anterior no', async () => {
    const id = await oldProduct();
    const count = await api('POST', '/api/inventory-counts', { token: owner, body: { items: [{ product_id: id, counted: 10 }] } });
    assert.ok(count.status < 300, JSON.stringify(count.body));
    const blocked = await put(id, { add_stock: 5, sale_price: 999, received_on: daysAgo(2) });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, 'already_counted');
    const product = await productRow(id);
    assert.deepEqual([Number(product.stock), Number(product.sale_price)], [10, 100]);
    await db.execute({ sql: "UPDATE inventory_counts SET counted_at = datetime('now', '-6 days')", args: [] });
    assert.equal((await put(id, { add_stock: 5, received_on: daysAgo(2) })).status, 200);
  });

  await t.test('una corrección a mano bloquea', async () => {
    const id = await oldProduct();
    assert.equal((await put(id, { stock: 8 })).status, 200);
    assert.equal((await put(id, { add_stock: 5, received_on: daysAgo(1) })).status, 409);
    assert.equal(Number((await productRow(id)).stock), 8);
  });

  await t.test('anular una entrada atrasada no infla el inicial y deja repetirla', async () => {
    const id = await oldProduct();
    assert.equal((await put(id, { add_stock: 5, received_on: daysAgo(1) })).status, 200);
    const entry = (await entriesOf(id)).at(-1);
    assert.equal((await api('DELETE', `/api/products/stock-entries/${entry.id}`, { token: owner })).status, 200);
    assert.equal((await entriesOf(id)).at(-1).received_on, daysAgo(1));
    const row = await dayRow(id);
    assert.deepEqual([row.opening_stock, row.entries_stock, row.current_stock], [10, 0, 10]);
    assert.equal((await put(id, { add_stock: 4, received_on: daysAgo(1) })).status, 200);
    assert.equal(Number((await productRow(id)).stock), 14);
  });

  await t.test('producto creado hoy: lo atrasado va en el inicial, también tras vender', async () => {
    const created = await api('POST', '/api/products', { token: owner, body: { name: 'Nuevo atrasado', sale_price: 10, stock: 7, received_on: daysAgo(2) } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = Number(created.body.id);
    assert.equal((await entriesOf(id))[0].received_on, daysAgo(2));
    let row = await dayRow(id);
    assert.deepEqual([row.opening_stock, row.entries_stock, row.current_stock], [7, 0, 7]);
    const sale = await api('POST', '/api/sales', { token: cashier.token, body: { items: [{ product_id: id, quantity: 3, unit_price: 10 }] } });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    row = await dayRow(id);
    assert.deepEqual([row.opening_stock, row.entries_stock, row.current_stock], [7, 0, 4]);
  });

  await t.test('el día y el mes la muestran en la fecha de llegada', async () => {
    const shop = await registerUser(api);
    const id = await createProduct(api, shop, { name: 'Informe', stock: 0 });
    assert.equal((await put(id, { add_stock: 5, received_on: daysAgo(2) }, shop)).status, 200);
    const day = async (date) => (await api('GET', `/api/dashboard/day?date=${date}`, { token: shop })).body.stockEntries;
    assert.equal((await day(daysAgo(2))).length, 1);
    assert.equal((await day(daysAgo(0))).length, 0);
    const month = await api('GET', `/api/reports/days?month=${daysAgo(2).slice(0, 7)}`, { token: shop });
    assert.deepEqual(month.body.days.map((d) => [d.date, d.stock_moves]), [[daysAgo(2), 1]]);
  });
});
