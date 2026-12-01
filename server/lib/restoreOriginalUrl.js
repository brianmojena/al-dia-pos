// Enrutado en Vercel (ATLA-18).
//
// vercel.json reenvía todo /api/* a la función api/index.js. Vercel avisa de que,
// en proyectos de backend con framework, las "rewrites internas" pasarán a entregar
// a la función la RUTA DE DESTINO (/api/index) en vez de la ruta original
// (/api/auth/me). Con ese cambio Express vería siempre "/api/index" y todas las
// rutas darían 404.
//
// Solución compatible con ambos comportamientos: la rewrite guarda la ruta original
// en un parámetro de consulta (`/api/index?__path=$1`) y este módulo la restaura:
//   - comportamiento antiguo: req.url ya es la ruta original → solo se limpia el
//     parámetro auxiliar si aparece;
//   - comportamiento nuevo: req.url es /api/index?__path=auth/me&... → se reconstruye
//     /api/auth/me&... conservando el resto de parámetros.
const PATH_PARAM = '__path';
const FUNCTION_PATH = '/api/index';

function restoreOriginalUrl(req) {
  const raw = req.url || '/';
  const queryAt = raw.indexOf('?');
  const pathname = queryAt === -1 ? raw : raw.slice(0, queryAt);
  const search = queryAt === -1 ? '' : raw.slice(queryAt + 1);
  if (!search.includes(PATH_PARAM)) return req;

  const params = new URLSearchParams(search);
  const original = params.get(PATH_PARAM);
  params.delete(PATH_PARAM);
  const rest = params.toString();

  let nextPath = pathname;
  if (pathname === FUNCTION_PATH && original !== null) {
    const clean = original.replace(/^\/+/, '');
    const encoded = clean.split('/').map((segment) => encodeURIComponent(segment)).join('/');
    nextPath = `/api/${encoded}`;
  }
  req.url = rest ? `${nextPath}?${rest}` : nextPath;
  return req;
}

// Envuelve la app Express (o cualquier handler (req,res)) para restaurar la URL antes.
function withOriginalUrl(handler) {
  return (req, res) => handler(restoreOriginalUrl(req), res);
}

module.exports = { restoreOriginalUrl, withOriginalUrl, PATH_PARAM, FUNCTION_PATH };
