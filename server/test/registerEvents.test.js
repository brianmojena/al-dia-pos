const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, registerUser, createCashier } = require('./helpers');

const evento = (id, extra = {}) => ({ client_event_id: id, kind: 'cart_remove', product_name: 'Pan', quantity: 1, amount: 100, ...extra });
const count = async (ctx) => Number((await ctx.db.execute('SELECT COUNT(*) AS n FROM register_events')).rows[0].n);

test('bitácora del carrito: POST /api/events', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());
  const token = await registerUser(ctx.api);
  const post = (tk, events) => ctx.api('POST', '/api/events', { token: tk, body: { events } });

  await t.test('lote válido, reenvío idempotente, inválidos descartados', async () => {
    const lote = [evento('a'), evento('b', { kind: 'cart_clear' }), evento('c', { kind: 'cart_qty_down' }),
      evento('d', { kind: 'otra_cosa' }), evento('e', { amount: 'mucho' }), evento('f', { occurred_at: 'ayer' }), { kind: 'cart_remove' }];
    const first = await post(token, lote);
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, { accepted: 3, ignored: 4 });
    const again = await post(token, lote);
    assert.equal(again.status, 200);
    assert.equal(again.body.accepted, 0);
    assert.equal(await count(ctx), 3);
  });

  await t.test('cuerpo sin lista, o con más de 50, da 400 en español', async () => {
    const sin = await ctx.api('POST', '/api/events', { token, body: {} });
    assert.equal(sin.status, 400);
    assert.match(sin.body.error, /eventos/);
    assert.equal((await post(token, Array.from({ length: 51 }, (_, i) => evento(`x${i}`)))).status, 400);
    assert.equal((await ctx.api('POST', '/api/events', { body: { events: [] } })).status, 401);
  });

  await t.test('cajero envía y queda atribuido a la tienda del dueño; otra tienda no se mezcla', async () => {
    const { token: cajero } = await createCashier(ctx.api, token);
    const res = await post(cajero, [evento('c1', { register_id: 'web' })]);
    assert.equal(res.body.accepted, 1);
    const row = (await ctx.db.execute("SELECT user_id, account_id, register_id FROM register_events WHERE client_event_id = 'c1'")).rows[0];
    const owner = (await ctx.db.execute("SELECT id FROM users WHERE owner_id IS NULL ORDER BY id LIMIT 1")).rows[0];
    assert.equal(Number(row.user_id), Number(owner.id));
    assert.notEqual(Number(row.account_id), Number(owner.id));
    assert.equal(row.register_id, `web:${row.account_id}`);

    const otra = await registerUser(ctx.api);
    assert.equal((await post(otra, [evento('c1')])).body.accepted, 1, 'mismo client_event_id en otra tienda es otro evento');
    const [a, b] = (await ctx.db.execute("SELECT user_id FROM register_events WHERE client_event_id = 'c1' ORDER BY id")).rows;
    assert.notEqual(a.user_id, b.user_id);
  });

  await t.test('borra lo de más de 90 días de la tienda, no de otras', async () => {
    const otra = await registerUser(ctx.api);
    await post(otra, [evento('viejo-otra')]);
    await post(token, [evento('viejo')]);
    await ctx.db.execute("UPDATE register_events SET occurred_at = datetime('now','-91 days') WHERE client_event_id IN ('viejo','viejo-otra')");
    await post(token, [evento('nuevo')]);
    const ids = (await ctx.db.execute("SELECT client_event_id FROM register_events WHERE client_event_id LIKE 'viejo%'")).rows.map((r) => r.client_event_id);
    assert.deepEqual(ids, ['viejo-otra']);
  });
});
