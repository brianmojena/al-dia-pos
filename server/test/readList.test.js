const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, registerUser, createCashier, createProduct } = require('./helpers');
const { withOriginalUrl } = require('../lib/restoreOriginalUrl');

const IMG = 'data:image/jpeg;base64,/9j/4AAQ';

test('leer factura o lista', async (t) => {
  const ctx = await startTestServer();
  const realFetch = global.fetch;
  const env = { ...process.env };
  t.after(() => { global.fetch = realFetch; process.env = env; return ctx.close(); });
  process.env.GROQ_API_KEY = 'clave-falsa';
  delete process.env.AI_READS_PER_DAY;
  delete process.env.GROQ_VISION_MODEL;

  // Solo se falsea Groq; las peticiones a la API de prueba siguen siendo reales.
  let reply;
  const calls = [];
  global.fetch = (url, options) => {
    if (!String(url).startsWith('https://api.groq.com/')) return realFetch(url, options);
    calls.push(JSON.parse(options.body));
    return Promise.resolve(reply());
  };
  const answer = (content) => () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  const items = (list) => answer(JSON.stringify({ items: list }));

  const owner = async (plan = 'enterprise') => {
    const token = await registerUser(ctx.api);
    const me = (await ctx.api('GET', '/api/auth/me', { token })).body;
    await ctx.db.execute({ sql: 'UPDATE users SET plan = ? WHERE email = ?', args: [plan, (me.user || me).email] });
    return token;
  };
  const token = await owner();
  const read = (body, as = token) => ctx.api('POST', '/api/products/read-list', { token: as, body });

  const cola = await createProduct(ctx.api, token, { name: 'Cola', purchase_price: 77, sale_price: 99 });
  const arroz = await createProduct(ctx.api, token, { name: 'Arroz' });
  await ctx.db.execute({ sql: "UPDATE products SET unit = 'kg' WHERE id = ?", args: [arroz] });
  const ajeno = await createProduct(ctx.api, await owner(), { name: 'Ajeno' });

  await t.test('camino feliz: solo id, nombre y unidad salen de la tienda', async () => {
    reply = items([{ line: '2 cajas x 24 cola', name: 'Cola', product_id: cola, quantity: 48, unit_cost: 100 / 3, note: null }]);
    const res = await read({ text: '2 cajas x 24 cola', images: [IMG] });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      items: [{ line: '2 cajas x 24 cola', name: 'Cola', product_id: cola, quantity: 48, unit_cost: 33.33, note: null }],
      remaining: 29,
    });
    const sent = calls.at(-1);
    assert.equal(sent.model, 'qwen/qwen3.8-27b');
    const [textPart, imagePart] = sent.messages[1].content;
    assert.equal(imagePart.image_url.url, IMG);
    assert.deepEqual(JSON.parse(textPart.text.split('\n')[1]), [
      { id: cola, name: 'Cola', unit: null }, { id: arroz, name: 'Arroz', unit: 'kg' },
    ]);
  });

  await t.test('la salida del modelo se limpia y el producto de otra tienda se descarta', async () => {
    reply = items([
      { line: 'x', name: 'Ajeno', product_id: ajeno, quantity: -3, unit_cost: -1 },
      { line: 'y', name: 'Cola', product_id: cola, quantity: 1.5, unit_cost: 'mucho' },
      { line: 'z', name: 'Arroz', product_id: arroz, quantity: 2.5, unit_cost: 0 },
      { name: 'N'.repeat(999), quantity: true, unit_cost: null, note: 'n'.repeat(999) },
      null, { quantity: 3 },
      ...Array.from({ length: 300 }, () => ({ name: 'relleno' })),
    ]);
    const { body, status } = await read({ text: 'lista' });
    assert.equal(status, 200);
    assert.equal(body.items.length, 200);
    const [a, b, c, d] = body.items;
    assert.deepEqual([a.product_id, a.quantity, a.unit_cost], [null, null, null]);
    assert.deepEqual([b.product_id, b.quantity, b.unit_cost, b.note], [cola, null, null, 'Revisa la cantidad']);
    assert.deepEqual([c.quantity, c.unit_cost], [2.5, 0]);
    assert.deepEqual([d.name.length, d.note.length, d.quantity], [120, 200, null]);
  });

  await t.test('IA caída o con basura: 502', async () => {
    for (const bad of [answer('no es json'), answer('{"otra":1}'), () => new Response('{}', { status: 500 })]) {
      reply = bad;
      assert.equal((await read({ text: 'lista' })).status, 502);
    }
  });

  await t.test('cajero y plan basic: 403', async () => {
    const cashier = await createCashier(ctx.api, token);
    assert.equal((await read({ text: 'a' }, cashier.token)).status, 403);
    const res = await read({ text: 'a' }, await owner('basic'));
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'PLAN_REQUIRED');
    assert.doesNotMatch(res.body.error, /contabilidad/);
  });

  await t.test('entrada inválida: 400 sin llamar al modelo', async () => {
    const before = calls.length;
    for (const body of [
      {}, { text: '   ' }, { text: 'a'.repeat(6001) }, { images: 'x' }, { images: [IMG, IMG, IMG, IMG] },
      { images: ['data:image/gif;base64,AAAA'] }, { images: ['https://example.com/a.jpg'] },
      { images: [`data:image/png;base64,${'A'.repeat(3_900_000)}`] },
    ]) {
      assert.equal((await read(body)).status, 400);
    }
    assert.equal(calls.length, before);
  });

  await t.test('admite más de 1 MB también con la rewrite de Vercel; las demás rutas no', async () => {
    const app = require('../app');
    const server = await new Promise((resolve) => {
      const s = require('node:http').createServer(withOriginalUrl(app)).listen(0, '127.0.0.1', () => resolve(s));
    });
    reply = items([]);
    const post = (path, body) => realFetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    const big = { images: [`data:image/png;base64,${'A'.repeat(2_000_000)}`] };
    assert.equal((await post('/api/index?__path=products/read-list', big)).status, 200);
    assert.equal((await post('/api/index?__path=products', big)).status, 413);
    server.close();
  });

  await t.test('tope diario con peticiones en paralelo: 429', async () => {
    process.env.AI_READS_PER_DAY = '3';
    const fresh = await owner();
    reply = items([]);
    const before = calls.length;
    const results = await Promise.all(Array.from({ length: 8 }, () => read({ text: 'a' }, fresh)));
    assert.equal(results.filter((r) => r.status === 200).length, 3);
    assert.equal(results.filter((r) => r.status === 429).length, 5);
    assert.equal(calls.length, before + 3);
  });

  await t.test('sin clave: 503', async () => {
    delete process.env.GROQ_API_KEY;
    assert.equal((await read({ text: 'a' })).status, 503);
  });
});
