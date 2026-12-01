const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, registerUser, createProduct, createCashier } = require('./helpers');

/**
 * ATLA-6: borrar entradas de inventario desde la cuenta dueña.
 *
 * Suposiciones (ver la PR): «cuenta admin» = la cuenta dueña de la tienda; «entradas de inventario» = las
 * entradas de mercancía (stock_entries). Se ANULAN (no se borran de la base: queda la auditoría) y el stock
 * queda coherente y nunca negativo.
 */
test('anular entradas de mercancía: casos que antes no se podían', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());
  const { api, db } = ctx;
  const stockOf = async (token, id) => Number((await api('GET', '/api/products', { token })).body.find((p) => p.id === id).stock);
  const history = async (token) => (await api('GET', '/api/products/stock-entries', { token })).body;
  const sell = (token, productId, quantity) => api('POST', '/api/sales', {
    token, body: { register_id: 'web', payment_method: 'efectivo', items: [{ product_id: productId, quantity, unit_price: 100 }] },
  });
  const entryPath = (entry) => `/api/products/stock-entries/${entry.id}`;

  await t.test('la entrada de un producto que ya se borró se puede anular (antes daba 409 para siempre)', async () => {
    const owner = await registerUser(api);
    const product = await createProduct(api, owner, { name: 'Descontinuado', stock: 6 });
    const before = (await history(owner)).find((e) => e.product_id === product);
    assert.ok(before, 'la alta con stock deja una entrada');
    assert.equal((await api('DELETE', `/api/products/${product}`, { token: owner })).status, 200);
    assert.ok((await history(owner)).some((e) => e.id === before.id), 'la entrada sigue en el historial');

    const res = await api('DELETE', entryPath(before), { token: owner });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(!(await history(owner)).some((e) => e.id === before.id));
    const row = (await db.execute({ sql: 'SELECT kind FROM stock_entries WHERE id = ?', args: [before.id] })).rows[0];
    assert.equal(row.kind, 'entrada_anulada', 'no se borra la fila: queda como anulada');
    assert.equal((await api('DELETE', entryPath(before), { token: owner })).status, 404);
  });

  await t.test('sin stock suficiente: 409 con datos claros; con confirmación se anula y el stock queda en cero, nunca negativo', async () => {
    const owner = await registerUser(api);
    const product = await createProduct(api, owner, { name: 'Refresco', stock: 10 });
    await api('PUT', `/api/products/${product}`, { token: owner, body: { add_stock: 5 } });
    assert.equal((await sell(owner, product, 13)).status, 201);
    assert.equal(await stockOf(owner, product), 2);
    const entry = (await history(owner)).find((e) => e.kind === 'entrada');

    const refused = await api('DELETE', entryPath(entry), { token: owner });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'insufficient_stock');
    assert.equal(Number(refused.body.current_stock), 2);
    assert.equal(Number(refused.body.entry_quantity), 5);
    assert.equal(await stockOf(owner, product), 2, 'rechazar no toca el stock');
    assert.ok((await history(owner)).some((e) => e.id === entry.id));

    const forced = await api('DELETE', entryPath(entry), { token: owner, body: { allow_shortfall: true } });
    assert.equal(forced.status, 200, JSON.stringify(forced.body));
    assert.equal(forced.body.adjusted, true);
    assert.equal(Number(forced.body.deducted), 2);
    assert.equal(Number(forced.body.shortfall), 3);
    assert.equal(await stockOf(owner, product), 0, 'cero, no -3');
    const log = (await history(owner)).find((e) => e.kind === 'correccion' && e.product_id === product);
    assert.ok(log, 'el descuento queda auditado');
    assert.equal(Number(log.quantity), -2);
    assert.match(String(log.reason), new RegExp(`#${entry.id}`));
    assert.match(String(log.reason), /faltaban 3/);
    assert.ok(!(await history(owner)).some((e) => e.id === entry.id));
    // El reconstruido del día sigue cuadrando: apertura 0, sin stock negativo ni apertura negativa.
    const day = (await api('GET', '/api/products/day-stock', { token: owner })).body.products.find((p) => p.id === product);
    assert.equal(Number(day.opening_stock), 0);
    assert.equal(Number(day.current_stock), 0);
  });

  await t.test('con stock suficiente, la confirmación no cambia nada: se descuenta la entrada completa', async () => {
    const owner = await registerUser(api);
    const product = await createProduct(api, owner, { name: 'Galletas', stock: 4 });
    await api('PUT', `/api/products/${product}`, { token: owner, body: { add_stock: 6 } });
    const entry = (await history(owner)).find((e) => e.kind === 'entrada');
    const res = await api('DELETE', entryPath(entry), { token: owner, body: { allow_shortfall: true } });
    assert.equal(res.status, 200);
    assert.notEqual(res.body.adjusted, true);
    assert.equal(await stockOf(owner, product), 4);
  });

  await t.test('las entradas por importación también se anulan', async () => {
    const owner = await registerUser(api);
    const imported = await api('POST', '/api/products/import', { token: owner, body: { items: [{ name: 'Importado', sale_price: 100, purchase_price: 50, stock: 7 }] } });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    const entry = (await history(owner)).find((e) => e.kind === 'importacion');
    assert.ok(entry);
    assert.equal((await api('DELETE', entryPath(entry), { token: owner })).status, 200);
    const product = (await api('GET', '/api/products', { token: owner })).body.find((p) => p.name === 'Importado');
    assert.equal(Number(product.stock), 0);
  });

  await t.test('las correcciones y las anulaciones de venta NO se borran, ni con confirmación (son la auditoría de otra operación)', async () => {
    const owner = await registerUser(api);
    const product = await createProduct(api, owner, { name: 'Leche', stock: 10 });
    await api('PUT', `/api/products/${product}`, { token: owner, body: { stock: 8 } });
    const correction = (await history(owner)).find((e) => e.kind === 'correccion');
    assert.ok(correction);
    for (const body of [undefined, { allow_shortfall: true }]) {
      const res = await api('DELETE', entryPath(correction), { token: owner, body });
      assert.equal(res.status, 400);
    }
    assert.equal(await stockOf(owner, product), 8);
  });

  await t.test('solo la cuenta dueña de la tienda: el cajero recibe 403 y otra tienda 404', async () => {
    const owner = await registerUser(api);
    const other = await registerUser(api);
    const cashier = await createCashier(api, owner);
    const product = await createProduct(api, owner, { name: 'Pan', stock: 3 });
    const entry = (await history(owner)).find((e) => e.product_id === product);
    assert.equal((await api('DELETE', entryPath(entry), { token: cashier.token, body: { allow_shortfall: true } })).status, 403);
    assert.equal((await api('DELETE', entryPath(entry), { token: other, body: { allow_shortfall: true } })).status, 404);
    assert.equal(await stockOf(owner, product), 3);
  });
});
