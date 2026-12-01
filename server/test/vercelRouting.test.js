const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { startTestServer } = require('./helpers');
const { restoreOriginalUrl, withOriginalUrl } = require('../lib/restoreOriginalUrl');

// ATLA-18: Vercel puede entregar a la función la ruta original (comportamiento
// antiguo) o la de destino de la rewrite (comportamiento nuevo). Express debe
// ver siempre la ruta original.
const urlAfter = (url) => restoreOriginalUrl({ url }).url;

test('comportamiento antiguo: la ruta original no se toca', () => {
  assert.equal(urlAfter('/api/auth/me'), '/api/auth/me');
  assert.equal(urlAfter('/api/sales?limit=5&from=2026-01-01'), '/api/sales?limit=5&from=2026-01-01');
});

test('comportamiento nuevo: se reconstruye la ruta original y se conserva la consulta', () => {
  assert.equal(urlAfter('/api/index?__path=auth/me'), '/api/auth/me');
  assert.equal(urlAfter('/api/index?__path=sales&limit=5'), '/api/sales?limit=5');
  assert.equal(urlAfter('/api/index?limit=5&__path=products%2F12%2Fstock'), '/api/products/12/stock?limit=5');
  assert.equal(urlAfter('/api/index?__path=public/catalog/mi%20tienda'), '/api/public/catalog/mi%20tienda');
  assert.equal(urlAfter('/api/index?__path='), '/api/');
});

test('el parámetro auxiliar nunca llega a las rutas', () => {
  assert.equal(urlAfter('/api/products?__path=products&q=a'), '/api/products?q=a');
  assert.equal(urlAfter('/api/index'), '/api/index');
});

test('vercel.json y api/index.js usan el parámetro de restauración', () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.deepEqual(vercel.rewrites, [{ source: '/api/(.*)', destination: '/api/index?__path=$1' }]);
  const entry = fs.readFileSync(path.join(__dirname, '..', 'api', 'index.js'), 'utf8');
  assert.match(entry, /withOriginalUrl\(app\)/);
});

test('rutas protegidas devuelven 401 (no 404) con ambos comportamientos de Vercel', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());
  const app = require('../app');

  const listen = (handler) => new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const wrapped = await listen(withOriginalUrl(app));   // api/index.js nuevo
  const bare = await listen(app);                       // sin corregir (el fallo)
  t.after(() => { wrapped.close(); bare.close(); });
  const get = async (server, url) =>
    (await fetch(`http://127.0.0.1:${server.address().port}${url}`)).status;

  const routes = ['auth/me', 'sales', 'products'];
  for (const route of routes) {
    // Antiguo: Vercel entrega /api/<ruta>
    assert.equal(await get(wrapped, `/api/${route}`), 401, `antiguo ${route}`);
    // Nuevo: Vercel entrega /api/index?__path=<ruta>
    assert.equal(await get(wrapped, `/api/index?__path=${route}`), 401, `nuevo ${route}`);
  }
  assert.equal(await get(wrapped, '/api/index?__path=no-existe'), 404);
  assert.equal(await get(wrapped, '/api/index?__path=sales&limit=5'), 401);
  // Sin la corrección, el comportamiento nuevo rompe todo (esto es lo que se evita).
  assert.equal(await get(bare, '/api/index?__path=sales'), 404);
});
