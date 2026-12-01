const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, registerUser, createProduct, createCashier } = require('./helpers');
const { applyScaleIndexes, SCALE_INDEXES } = require('../db/scale-indexes');

// ATLA-1: mejoras de bajo riesgo de la auditoría de escalabilidad (docs/escalabilidad.md).
test('escalabilidad: cuerpos grandes, límite opcional de ventas e índices aditivos', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());
  const { api, db } = ctx;

  await t.test('una importación de 1.500 productos (dentro del máximo de 2.000) ya no falla por el tamaño del cuerpo', async () => {
    const owner = await registerUser(api);
    const items = Array.from({ length: 1500 }, (_, i) => ({ name: `Producto de prueba numero ${i}`, sale_price: 100, purchase_price: 50, stock: 5 }));
    assert.ok(JSON.stringify({ items }).length > 100 * 1024, 'el cuerpo supera el límite antiguo de 100 kB');
    const res = await api('POST', '/api/products/import', { token: owner, body: { items } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.created, 1500);
  });

  await t.test('un cuerpo desmesurado responde 413 con un mensaje claro, no 500', async () => {
    const owner = await registerUser(api);
    const res = await api('POST', '/api/products/import', { token: owner, body: { items: [{ name: 'x'.repeat(1.3 * 1024 * 1024), sale_price: 1 }] } });
    assert.equal(res.status, 413);
    assert.match(res.body.error, /demasiado grande/);
  });

  await t.test('GET /api/sales?limit=N devuelve solo las N más recientes y sin él nada cambia', async () => {
    const owner = await registerUser(api);
    const cashier = await createCashier(api, owner);
    const product = await createProduct(api, owner, { name: 'Galleta', stock: 50 });
    for (let i = 0; i < 5; i++) {
      const sale = await api('POST', '/api/sales', { token: cashier.token, body: { register_id: 'web', payment_method: 'efectivo', items: [{ product_id: product, quantity: 1, unit_price: 100 }] } });
      assert.equal(sale.status, 201, JSON.stringify(sale.body));
    }
    for (const token of [owner, cashier.token]) {
      const all = await api('GET', '/api/sales', { token });
      assert.equal(all.status, 200); assert.equal(all.body.length, 5, 'sin limit: todas');
      const two = await api('GET', '/api/sales?limit=2', { token });
      assert.equal(two.status, 200); assert.equal(two.body.length, 2);
      assert.deepEqual(two.body.map((s) => s.id), all.body.slice(0, 2).map((s) => s.id), 'son las más recientes, en el mismo orden');
      const big = await api('GET', '/api/sales?limit=500', { token });
      assert.equal(big.body.length, 5);
    }
    for (const bad of ['0', '501', '-3', 'abc', '2.5']) {
      assert.equal((await api('GET', `/api/sales?limit=${bad}`, { token: owner })).status, 400, `limit=${bad}`);
    }
    // El límite no abre ventas ajenas: otra tienda no ve nada.
    const other = await registerUser(api);
    assert.equal((await api('GET', '/api/sales?limit=2', { token: other })).body.length, 0);
  });

  await t.test('el índice (user_id, name) es aditivo, se aplica solo a petición, es repetible y lo usan las consultas por nombre', async () => {
    const owner = await registerUser(api);
    await createProduct(api, owner, { name: 'Arroz', stock: 3 });
    const plan = async (sql, args) => (await db.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args })).rows.map((r) => r.detail).join(' | ');
    const byName = 'SELECT id FROM products WHERE user_id = ? AND name = ?';
    const ordered = 'SELECT * FROM products WHERE user_id = ? ORDER BY name';
    const before = { byName: await plan(byName, [1, 'Arroz']), ordered: await plan(ordered, [1]) };
    assert.match(before.byName, /idx_products_user \(user_id=\?\)/, 'hoy recorre todos los productos de la tienda y filtra por nombre');
    assert.doesNotMatch(before.byName, /idx_products_user_name/);
    assert.match(before.ordered, /TEMP B-TREE/);
    const rowsBefore = (await db.execute('SELECT * FROM products ORDER BY id')).rows;

    // initDb() NO lo crea: no se aplica solo a producción en un despliegue.
    assert.equal(SCALE_INDEXES.length, 1);
    const dry = await applyScaleIndexes(db);
    assert.deepEqual(dry, { missing: ['idx_products_user_name'], created: [] });
    assert.doesNotMatch(await plan(byName, [1, 'Arroz']), /idx_products_user_name/, 'el simulacro no cambia nada');

    const applied = await applyScaleIndexes(db, { apply: true });
    assert.deepEqual(applied.created, ['idx_products_user_name']);
    assert.match(await plan(byName, [1, 'Arroz']), /idx_products_user_name \(user_id=\? AND name=\?\)/);
    assert.doesNotMatch(await plan(ordered, [1]), /TEMP B-TREE/);
    assert.deepEqual(await applyScaleIndexes(db, { apply: true }), { missing: [], created: [] }, 'repetir no hace nada');

    assert.deepEqual((await db.execute('SELECT * FROM products ORDER BY id')).rows, rowsBefore, 'los datos no cambian');
    assert.deepEqual((await api('GET', '/api/products', { token: owner })).body.map((p) => p.name), ['Arroz']);
  });
});
