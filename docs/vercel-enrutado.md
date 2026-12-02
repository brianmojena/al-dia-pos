# Enrutado de la API en Vercel (ATLA-18)

`server/vercel.json` reenvía todo `/api/*` a la función `api/index.js`. Vercel avisa en
cada build de que, en proyectos de backend con framework, las *rewrites internas*
pasarán a entregar a la función la **ruta de destino** (`/api/index`) en vez de la
original (`/api/auth/me`). Si eso ocurriera sin preparación, Express vería siempre
`/api/index` y todas las rutas darían 404.

## Qué hace el arreglo

- `vercel.json`: destino `/api/index?__path=$1` (la ruta original viaja en la consulta).
- `server/lib/restoreOriginalUrl.js`: antes de entregar la petición a Express,
  reconstruye `/api/<ruta>?<resto de parámetros>` y elimina `__path`.
  - Comportamiento antiguo (la función recibe la ruta original): no cambia nada.
  - Comportamiento nuevo (recibe `/api/index?__path=...`): restaura la ruta.
- `server/api/index.js` envuelve la app con `withOriginalUrl(app)`.

No se tocan rutas, autenticación ni base de datos. `/api/index?__path=x` equivale a
pedir `/api/x`: pasa por los mismos middlewares de autenticación, no abre nada nuevo.

## Cómo comprobarlo

- Local: `cd server && npm test` (`test/vercelRouting.test.js` simula ambos
  comportamientos y verifica 401 en `/api/auth/me`, `/api/sales`, `/api/products`).
- Contra un despliegue (solo GET sin credenciales, no escribe nada):
  `node scripts/smoke-routes.js https://<despliegue>` → espera 401/401/401 y 404 para una
  ruta inexistente. Previews con protección: `SMOKE_BYPASS_TOKEN=<token>` por entorno.
  Un 5xx indica que la función no arranca (p. ej. falta `JWT_SECRET` en ese entorno).

## Límite conocido

No se pudo comprobar en Vercel real cuál de los dos comportamientos aplica hoy ni
con previews: los previews no tienen `JWT_SECRET`/base de datos y la función no
arranca. Hay que revisar `npm run smoke:routes` tras el primer despliegue a producción.
