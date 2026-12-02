#!/usr/bin/env node
/**
 * Sonda de escalabilidad (ATLA-1). SOLO LECTURA sobre una base TEMPORAL que ella misma crea y borra:
 * nunca toca server/db/inventory.db ni Turso (fija TURSO_DATABASE_URL a un archivo temporal ANTES de cargar
 * la capa de base de datos y se niega a seguir si no es así).
 *
 *   node scripts/scale-probe.js [productos] [ventas] [--with-indexes]
 *     (por defecto 3000 productos y 30000 ventas, 3 líneas cada una; --with-indexes aplica antes db/scale-indexes.js)
 *
 * Imprime, para las consultas más usadas, el plan de SQLite (SEARCH/SCAN, índice, ordenación temporal), las filas
 * y los milisegundos, y el peso en JSON de las respuestas que crecen con el historial.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mypimes-probe-'));
const file = path.join(dir, 'probe.db');
process.env.TURSO_DATABASE_URL = `file:${file}`;
delete process.env.TURSO_AUTH_TOKEN;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'probe';
process.env.NODE_ENV = 'test';

const numbers = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const PRODUCTS = Number(numbers[0]) || 3000;
const SALES = Number(numbers[1]) || 30000;
const WITH_INDEXES = process.argv.includes('--with-indexes');

async function main() {
  const { initDb, getDb } = require('../db/database');
  const db = getDb();
  if (!String(process.env.TURSO_DATABASE_URL).startsWith('file:') || !process.env.TURSO_DATABASE_URL.includes('mypimes-probe-')) {
    throw new Error('La sonda solo corre contra su base temporal');
  }
  let calls = 0;
  const realExecute = db.execute.bind(db);
  db.execute = (...args) => { calls += 1; return realExecute(...args); };
  const t0 = Date.now();
  await initDb();
  const coldInit = { ms: Date.now() - t0, statements: calls };
  calls = 0;
  const t1 = Date.now();
  await initDb();
  const warmInit = { ms: Date.now() - t1, statements: calls };
  db.execute = realExecute;

  await db.execute({ sql: "INSERT INTO users (email, password_hash, store_name) VALUES ('probe@test.local', 'x', 'Probe')" });
  const userId = 1;
  const batch = async (statements) => { for (let i = 0; i < statements.length; i += 500) await db.batch(statements.slice(i, i + 500), 'write'); };
  await batch(Array.from({ length: PRODUCTS }, (_, i) => ({
    sql: 'INSERT INTO products (user_id, name, purchase_price, sale_price, stock) VALUES (?, ?, 50, 100, ?)',
    args: [userId, `Producto ${String(i).padStart(5, '0')}`, i % 40],
  })));
  const day = (n) => new Date(Date.UTC(2026, 0, 1) + n * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const cashiers = ['a@test.local', 'b@test.local', 'c@test.local'];
  await batch(Array.from({ length: SALES }, (_, i) => ({
    sql: `INSERT INTO sales (user_id, total, profit, payment_method, created_at, account_id, account_email, register_id)
          VALUES (?, 300, 150, 'efectivo', ?, NULL, ?, 'web')`,
    args: [userId, day(i % 330), cashiers[i % 3]],
  })));
  const itemStatements = [];
  for (let i = 1; i <= SALES; i++) for (let j = 0; j < 3; j++) {
    itemStatements.push({ sql: 'INSERT INTO sale_items (sale_id, product_id, product_name, quantity, unit_price, unit_cost) VALUES (?, ?, ?, 1, 100, 50)', args: [i, ((i * 7 + j * 13) % PRODUCTS) + 1, 'Producto'] });
  }
  await batch(itemStatements);
  await batch(Array.from({ length: Math.min(PRODUCTS * 2, 8000) }, (_, i) => ({
    sql: "INSERT INTO stock_entries (user_id, product_id, product_name, quantity, stock_before, stock_after, kind, created_at) VALUES (?, ?, 'P', 5, 0, 5, 'entrada', ?)",
    args: [userId, (i % PRODUCTS) + 1, day(i % 330)],
  })));
  if (WITH_INDEXES) await require('../db/scale-indexes').applyScaleIndexes(db, { apply: true });
  await db.execute('ANALYZE');

  const probes = [
    ['Catálogo completo (GET /products, sin paginar)', 'SELECT * FROM products WHERE user_id = ? ORDER BY name', [userId]],
    ['Stock bajo del panel', 'SELECT * FROM products WHERE user_id = ? AND stock <= 5 AND (unit IS NULL OR track_stock = 1) ORDER BY stock ASC', [userId]],
    ['Ventas del dueño sin fecha (LIMIT 200)', 'SELECT * FROM sales WHERE user_id = ? ORDER BY created_at DESC LIMIT 200', [userId]],
    ['Ventas de un cajero sin fecha (SIN límite)', "SELECT * FROM sales WHERE user_id = ? AND (account_id = ? OR (account_id IS NULL AND account_email = ?)) ORDER BY created_at DESC, id DESC", [userId, 999, 'a@test.local']],
    ['Ventas de un día (índice user_id, created_at)', 'SELECT * FROM sales WHERE user_id = ? AND created_at >= ? AND created_at < ? ORDER BY created_at DESC', [userId, day(100), day(101)]],
    ['Ventas de un día vía datetime() (stock del día)', 'SELECT i.product_id, i.quantity FROM sales s JOIN sale_items i ON i.sale_id = s.id WHERE s.user_id = ? AND datetime(s.created_at) >= datetime(?) AND datetime(s.created_at) < datetime(?)', [userId, day(100), day(101)]],
    ['Entradas de stock de un producto', 'SELECT * FROM stock_entries WHERE user_id = ? AND product_id = ? ORDER BY created_at DESC', [userId, 17]],
    ['Producto por nombre exacto (alta/importación)', 'SELECT id FROM products WHERE user_id = ? AND name = ?', [userId, 'Producto 01500']],
    ['Líneas de venta de un producto (ranking)', 'SELECT SUM(quantity) FROM sale_items WHERE product_id = ?', [17]],
    ['Snapshot completo del dueño: ventas', 'SELECT * FROM sales WHERE user_id = ? ORDER BY id', [userId]],
    ['Snapshot completo del dueño: líneas', 'SELECT i.* FROM sale_items i JOIN sales s ON s.id = i.sale_id WHERE s.user_id = ? ORDER BY i.id', [userId]],
  ];
  const rows = [];
  for (const [label, sql, args] of probes) {
    const plan = (await db.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args })).rows.map((r) => r.detail).join(' | ');
    const t = process.hrtime.bigint();
    const result = await db.execute({ sql, args });
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    const bytes = Buffer.byteLength(JSON.stringify(result.rows));
    rows.push({ label, rows: result.rows.length, kb: Math.round(bytes / 1024), ms: Math.round(ms * 10) / 10, plan });
  }
  // Lo que hace la importación por cada producto nuevo: buscar su id por nombre (2.000 filas = 2.000 búsquedas).
  const importLookups = Math.min(PRODUCTS, 2000);
  const tLoop = process.hrtime.bigint();
  for (let i = 0; i < importLookups; i++) {
    await db.execute({ sql: 'SELECT id FROM products WHERE user_id = ? AND name = ? ORDER BY id DESC LIMIT 1', args: [userId, `Producto ${String((i * 7) % PRODUCTS).padStart(5, '0')}`] });
  }
  const lookupMs = Math.round(Number(process.hrtime.bigint() - tLoop) / 1e6);
  console.log(JSON.stringify({ con_indices: WITH_INDEXES, busquedas_por_nombre: { cantidad: importLookups, ms_total: lookupMs }, productos: PRODUCTS, ventas: SALES, lineas: SALES * 3, init_frio: coldInit, init_caliente: warmInit, consultas: rows }, null, 2));
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ya borrado */ } });
