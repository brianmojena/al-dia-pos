#!/usr/bin/env node
/**
 * Índices ADITIVOS recomendados por la auditoría de escalabilidad (ver docs/escalabilidad.md, ATLA-1).
 *
 * NO forman parte de initDb() a propósito: así no se aplican solos a producción en el próximo despliegue. Se
 * revisan y se aplican cuando el dueño decida.
 *
 *   node db/scale-indexes.js            # simulacro: muestra qué índices faltan y no cambia nada
 *   node db/scale-indexes.js --apply    # los crea (CREATE INDEX IF NOT EXISTS: se puede repetir sin riesgo)
 *
 * Usa TURSO_DATABASE_URL / TURSO_AUTH_TOKEN del entorno, igual que el resto de scripts. Los índices solo añaden
 * una estructura de búsqueda: no cambian datos ni resultados, y se pueden quitar con DROP INDEX.
 */

// Cada entrada: nombre, SQL y por qué. Evidencia: server/scripts/scale-probe.js (3.000 productos, 30.000 ventas).
const SCALE_INDEXES = [
  {
    name: 'idx_products_user_name',
    sql: 'CREATE INDEX IF NOT EXISTS idx_products_user_name ON products(user_id, name)',
    why: 'La importación y el alta buscan un producto por nombre (recorre todos los productos de la tienda por cada fila nueva) y el catálogo ordena por nombre (TEMP B-TREE en cada lectura).',
  },
];

async function existingIndexes(db) {
  const rows = (await db.execute("SELECT name FROM sqlite_master WHERE type = 'index'")).rows;
  return new Set(rows.map((row) => row.name));
}

/** Devuelve { missing, created }. Con apply=false no escribe nada. */
async function applyScaleIndexes(db, { apply = false } = {}) {
  const present = await existingIndexes(db);
  const missing = SCALE_INDEXES.filter((index) => !present.has(index.name));
  const created = [];
  if (apply) {
    for (const index of missing) {
      await db.execute(index.sql);
      created.push(index.name);
    }
  }
  return { missing: missing.map((index) => index.name), created };
}

async function main() {
  const { getDb } = require('./database');
  const apply = process.argv.includes('--apply');
  const target = String(process.env.TURSO_DATABASE_URL || 'server/db/inventory.db (local)').replace(/\/\/.*@/, '//***@');
  console.log(`Base de datos: ${target}`);
  const result = await applyScaleIndexes(getDb(), { apply });
  if (result.missing.length === 0) { console.log('Todos los índices ya existen. Nada que hacer.'); return; }
  for (const index of SCALE_INDEXES.filter((item) => result.missing.includes(item.name))) console.log(`- ${index.name}: ${index.why}\n  ${index.sql}`);
  console.log(apply ? `Creados: ${result.created.join(', ')}` : 'Simulacro: no se cambió nada. Repite con --apply para crearlos.');
}

if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; });

module.exports = { SCALE_INDEXES, applyScaleIndexes };
