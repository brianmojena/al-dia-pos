#!/usr/bin/env node
// Prueba de humo de enrutado (ATLA-18): sin sesión, las rutas protegidas deben
// responder 401 y una ruta inexistente 404. Un 404 en una ruta protegida significa
// que el enrutado de Vercel está roto; un 5xx, que la función no arranca (p. ej.
// falta JWT_SECRET en ese entorno).
//
// Solo hace GET sin credenciales: no escribe nada. Uso:
//   node scripts/smoke-routes.js https://<despliegue>.vercel.app
//   SMOKE_BASE_URL=https://... [SMOKE_BYPASS_TOKEN=...] node scripts/smoke-routes.js
// Los previews con protección de Vercel exigen SMOKE_BYPASS_TOKEN (cabecera
// x-vercel-protection-bypass); el token se pasa por entorno, nunca por argumento.
const BASE = (process.argv[2] || process.env.SMOKE_BASE_URL || '').replace(/\/+$/, '');
if (!BASE) {
  console.error('Uso: node scripts/smoke-routes.js <url-base>');
  process.exit(2);
}

const CHECKS = [
  ['/api/auth/me', 401],
  ['/api/sales', 401],
  ['/api/products', 401],
  ['/api/ruta-que-no-existe', 404],
];

async function main() {
  const headers = process.env.SMOKE_BYPASS_TOKEN
    ? { 'x-vercel-protection-bypass': process.env.SMOKE_BYPASS_TOKEN }
    : {};
  let failed = 0;
  for (const [route, expected] of CHECKS) {
    let status;
    try {
      status = (await fetch(BASE + route, { headers, redirect: 'manual' })).status;
    } catch (error) {
      status = `error de red (${error.message})`;
    }
    const ok = status === expected;
    if (!ok) failed += 1;
    console.log(`${ok ? 'OK  ' : 'FALLO'} GET ${route} -> ${status} (esperado ${expected})`);
  }
  if (failed) console.error(`\n${failed} comprobación(es) fallida(s).`);
  process.exit(failed ? 1 : 0);
}
main();
