const Database = require('better-sqlite3');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

let db;

/**
 * Inicializa (o reabre) la base local. Debe llamarse una vez al arrancar,
 * con una ruta explícita — en la app real es app.getPath('userData'),
 * en scripts de prueba puede ser cualquier archivo temporal.
 */
function initLocalDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    -- Fila única con la sesión activa. Se cachea localmente para que la app
    -- abra sin red; el JWT solo hace falta cuando el sync worker llama al servidor.
    CREATE TABLE IF NOT EXISTS session (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      user_id INTEGER,
      email TEXT,
      store_name TEXT,
      plan TEXT,
      token TEXT,
      transfer_limit REAL,
      usd_rate REAL,
      eur_rate REAL,
      role TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- Espejo local de products. server_id queda NULL hasta que el outbox de
    -- creación de ESTE producto se sincroniza — ver sync/syncWorker.js.
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER,
      name TEXT NOT NULL,
      purchase_price REAL NOT NULL DEFAULT 0,
      sale_price REAL NOT NULL DEFAULT 0,
      stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      deleted INTEGER NOT NULL DEFAULT 0
    );

    -- Espejo local de sales. client_sale_id es la MISMA clave de idempotencia
    -- que ya entiende el backend (server/routes/sales.js) — se genera una sola
    -- vez por venta y viaja intacta hasta Turso, sin importar cuántos reintentos.
    CREATE TABLE IF NOT EXISTS sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER,
      client_sale_id TEXT NOT NULL UNIQUE,
      origin TEXT NOT NULL DEFAULT 'local',
      register_id TEXT,
      cash_close_id INTEGER,
      account_email TEXT,
      total REAL NOT NULL,
      profit REAL NOT NULL DEFAULT 0,
      payment_method TEXT NOT NULL DEFAULT 'efectivo',
      transfer_amount REAL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER NOT NULL REFERENCES sales(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price REAL NOT NULL,
      unit_cost REAL NOT NULL DEFAULT 0
    );

    -- Arqueo de caja hecho en ESTA caja. Se calcula y se guarda entero sin
    -- red: el registro local es la verdad de lo que pasó acá, y el servidor
    -- recibe después una copia para que el dueño la vea desde su teléfono.
    CREATE TABLE IF NOT EXISTS cash_closes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER,
      client_close_id TEXT NOT NULL UNIQUE,
      opened_at TEXT NOT NULL,
      closed_at TEXT NOT NULL DEFAULT (datetime('now')),
      opening_float REAL NOT NULL DEFAULT 0,
      expected_cash REAL NOT NULL,
      counted_cash REAL NOT NULL,
      difference REAL NOT NULL,
      expected_transfer REAL NOT NULL DEFAULT 0,
      sales_count INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      origin TEXT NOT NULL DEFAULT 'local',
      register_id TEXT,
      account_email TEXT
    );

    -- Compra de divisa: la tienda paga pesos de la gaveta y recibe billetes.
    -- client_purchase_id es la clave de idempotencia, igual que en sales.
    -- kind 'venta' es el movimiento inverso: la tienda entrega billetes y recibe pesos.
    CREATE TABLE IF NOT EXISTS currency_purchases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER,
      client_purchase_id TEXT NOT NULL UNIQUE,
      origin TEXT NOT NULL DEFAULT 'local',
      register_id TEXT,
      cash_close_id INTEGER,
      account_email TEXT,
      kind TEXT NOT NULL DEFAULT 'compra',
      foreign_currency TEXT NOT NULL,
      foreign_amount REAL NOT NULL,
      exchange_rate REAL NOT NULL,
      shop_rate REAL,
      cup_amount REAL NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Extracción de caja: el dueño retira dinero de un apartado.
    -- client_withdrawal_id es la clave de idempotencia.
    CREATE TABLE IF NOT EXISTS cash_withdrawals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER,
      client_withdrawal_id TEXT NOT NULL UNIQUE,
      origin TEXT NOT NULL DEFAULT 'local',
      register_id TEXT,
      cash_close_id INTEGER,
      account_email TEXT,
      method TEXT NOT NULL,
      amount REAL NOT NULL,
      note TEXT,
      voided_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS cash_close_corrections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER UNIQUE,
      cash_close_server_id INTEGER NOT NULL,
      correction_revision INTEGER NOT NULL,
      account_id INTEGER,
      account_email TEXT,
      before TEXT NOT NULL,
      after TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS inventory_counts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER,
      client_count_id TEXT NOT NULL UNIQUE,
      counted_at TEXT NOT NULL DEFAULT (datetime('now')),
      lines_count INTEGER NOT NULL DEFAULT 0,
      products_with_difference INTEGER NOT NULL DEFAULT 0,
      units_missing INTEGER NOT NULL DEFAULT 0,
      units_extra INTEGER NOT NULL DEFAULT 0,
      value_missing REAL NOT NULL DEFAULT 0,
      note TEXT,
      origin TEXT NOT NULL DEFAULT 'local',
      account_email TEXT
    );

    CREATE TABLE IF NOT EXISTS inventory_count_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      count_id INTEGER NOT NULL REFERENCES inventory_counts(id),
      product_id INTEGER REFERENCES products(id),
      product_name TEXT NOT NULL,
      expected INTEGER NOT NULL,
      counted INTEGER NOT NULL,
      difference INTEGER NOT NULL,
      unit_cost REAL NOT NULL DEFAULT 0,
      unit_price REAL NOT NULL DEFAULT 0
    );

    -- La cola de sincronización. Cada fila es UNA operación pendiente de subir.
    -- payload guarda ids LOCALES cuando hace falta (p.ej. product_id de una venta);
    -- el sync worker los traduce a server_id recién al armar el POST.
    CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      op_type TEXT NOT NULL,              -- 'product.create' | 'product.update' | 'product.delete' | 'sale.create' | 'currency_purchase.create' | 'cash_withdrawal.create' | 'cash_withdrawal.void' | 'cash_close.create' | 'inventory_count.create'
      client_op_id TEXT NOT NULL UNIQUE,
      local_ref_id INTEGER,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',  -- pending | syncing | synced | conflict | failed
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_attempt_at TEXT
    );

    -- Registro local de mercancía añadida al stock (quién, cuánto y cuándo).
    CREATE TABLE IF NOT EXISTS stock_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER,
      product_name TEXT NOT NULL,
      quantity REAL NOT NULL,
      stock_before REAL NOT NULL,
      stock_after REAL NOT NULL,
      account_email TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Espejo del almacén de la tienda. El id es el del servidor: los artículos
    -- solo se dan de alta allá (cuenta principal, con internet) y bajan aquí.
    CREATE TABLE IF NOT EXISTS warehouse_items (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      unit TEXT,
      cost REAL NOT NULL DEFAULT 0,
      quantity REAL NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_outbox_status  ON outbox(status, id);
    CREATE INDEX IF NOT EXISTS idx_products_server ON products(server_id);
    CREATE INDEX IF NOT EXISTS idx_sales_client_id  ON sales(client_sale_id);
    CREATE INDEX IF NOT EXISTS idx_cash_closes_closed ON cash_closes(closed_at);
    CREATE INDEX IF NOT EXISTS idx_inv_items_count    ON inventory_count_items(count_id);
  `);

  // Migración aditiva: instalaciones ya existentes tienen una tabla session
  // creada antes de que transfer_limit/usd_rate existieran — el CREATE TABLE
  // IF NOT EXISTS de arriba no las agrega a una tabla que ya existe.
  for (const sql of [
    'ALTER TABLE session ADD COLUMN transfer_limit REAL',
    'ALTER TABLE session ADD COLUMN usd_rate REAL',
    // Mismo caso que las dos de arriba, y el mismo error que costó la 1.0.1:
    // el login SÍ recibe el rol del servidor, pero si la sesión local no tiene
    // dónde guardarlo se descarta antes de tocar disco y /api/auth/me local lo
    // devuelve siempre undefined. Sin esta columna, un cajero que entre en el
    // escritorio vería el panel del dueño.
    'ALTER TABLE session ADD COLUMN role TEXT',
    "ALTER TABLE sales ADD COLUMN origin TEXT NOT NULL DEFAULT 'local'",
    'ALTER TABLE sales ADD COLUMN register_id TEXT',
    'ALTER TABLE sales ADD COLUMN cash_close_id INTEGER',
    'ALTER TABLE sales ADD COLUMN account_email TEXT',
    // Cobro mixto: la parte transferida; el efectivo es el resto del total.
    'ALTER TABLE sales ADD COLUMN transfer_amount REAL',
    "ALTER TABLE cash_closes ADD COLUMN origin TEXT NOT NULL DEFAULT 'local'",
    'ALTER TABLE cash_closes ADD COLUMN register_id TEXT',
    "ALTER TABLE inventory_counts ADD COLUMN origin TEXT NOT NULL DEFAULT 'local'",
    // Cobro en divisa: billetes, moneda y la tasa con que se tomaron, más la
    // tasa de la tienda que conocía la caja — ver src/lib/payment.js.
    'ALTER TABLE session ADD COLUMN eur_rate REAL',
    // Almacén apagado para esta tienda (lo decide el servidor). NULL = sesión
    // anterior a la columna: se muestra, como en todas las tiendas.
    'ALTER TABLE session ADD COLUMN warehouse_enabled INTEGER',
    'ALTER TABLE sales ADD COLUMN foreign_currency TEXT',
    'ALTER TABLE sales ADD COLUMN foreign_amount REAL',
    'ALTER TABLE sales ADD COLUMN exchange_rate REAL',
    'ALTER TABLE sales ADD COLUMN shop_rate REAL',
    // El arqueo cuenta dólares y euros cada uno por su lado.
    'ALTER TABLE cash_closes ADD COLUMN expected_usd REAL NOT NULL DEFAULT 0',
    'ALTER TABLE cash_closes ADD COLUMN counted_usd REAL NOT NULL DEFAULT 0',
    'ALTER TABLE cash_closes ADD COLUMN difference_usd REAL NOT NULL DEFAULT 0',
    'ALTER TABLE cash_closes ADD COLUMN expected_eur REAL NOT NULL DEFAULT 0',
    'ALTER TABLE cash_closes ADD COLUMN counted_eur REAL NOT NULL DEFAULT 0',
    'ALTER TABLE cash_closes ADD COLUMN difference_eur REAL NOT NULL DEFAULT 0',
    // Cierre recalculado en el servidor porque la cuenta principal corrigió
    // una de sus ventas (ver server/lib/saleCorrections.js).
    'ALTER TABLE cash_closes ADD COLUMN corrected_at TEXT',
    'ALTER TABLE cash_closes ADD COLUMN original_difference REAL',
    'ALTER TABLE cash_closes ADD COLUMN original_expected_cash REAL',
    'ALTER TABLE cash_closes ADD COLUMN correction_revision INTEGER NOT NULL DEFAULT 0',
    // Las entradas de stock locales también distinguen la corrección a mano.
    "ALTER TABLE stock_entries ADD COLUMN kind TEXT NOT NULL DEFAULT 'entrada'",
    'ALTER TABLE stock_entries ADD COLUMN reason TEXT',
    // Productos por peso: NULL = por unidad; 'kg' | 'g' | 'lb' = precio y stock
    // por esa unidad, con decimales. Las columnas stock/quantity/expected/counted
    // se declararon INTEGER, pero la afinidad INTEGER de SQLite guarda un REAL
    // como REAL cuando no es entero (2.35 no se trunca), así que no hace falta
    // tocar esas tablas; el CHECK (stock >= 0) también vale para decimales.
    'ALTER TABLE products ADD COLUMN unit TEXT',
    // Solo aplica a productos con unit: 0 = no llevar control de stock (el
    // stock se ignora). Los productos por unidad siempre quedan en 1.
    'ALTER TABLE products ADD COLUMN track_stock INTEGER NOT NULL DEFAULT 1',
    // Extracción de caja: lo retirado en cada moneda en un cierre.
    'ALTER TABLE cash_closes ADD COLUMN withdrawn_cash REAL NOT NULL DEFAULT 0',
    'ALTER TABLE cash_closes ADD COLUMN withdrawn_transfer REAL NOT NULL DEFAULT 0',
    'ALTER TABLE cash_closes ADD COLUMN withdrawn_usd REAL NOT NULL DEFAULT 0',
    'ALTER TABLE cash_closes ADD COLUMN withdrawn_eur REAL NOT NULL DEFAULT 0',
    // Venta de divisa en la misma tabla: las filas anteriores son compras.
    "ALTER TABLE currency_purchases ADD COLUMN kind TEXT NOT NULL DEFAULT 'compra'",
    // Cobertura del resumen diario: una operación ya sincronizada se marca al
    // bajar un snapshot nuevo, que ya incluye su entrada, para no sumarla dos
    // veces. Sin esta marca, una entrada confirmada cuyo GET del resumen falló
    // desaparecería de "Entradas de hoy".
    'ALTER TABLE outbox ADD COLUMN covered_by_snapshot INTEGER NOT NULL DEFAULT 0',
    // Espera creciente ante errores transitorios: la fila no vuelve a
    // intentarse hasta esta marca. NULL = se puede intentar ya.
    'ALTER TABLE outbox ADD COLUMN next_attempt_at TEXT',
  ]) {
    try { db.exec(sql); } catch (_) { /* la columna ya existe */ }
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_server_id
      ON sales(server_id) WHERE server_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_closes_server_id
      ON cash_closes(server_id) WHERE server_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_server_id
      ON currency_purchases(server_id) WHERE server_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_counts_server_id
      ON inventory_counts(server_id) WHERE server_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_withdrawals_server_id
      ON cash_withdrawals(server_id) WHERE server_id IS NOT NULL;
  `);

  const register = db.prepare('SELECT value FROM sync_state WHERE key = ?').get('register_id');
  if (!register) {
    db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?)')
      .run('register_id', `desk-${crypto.randomUUID()}`);
  }

  // Una instalación 1.2.1 no tenía ni origen ni vínculo de cierre. Se marca
  // una sola vez para conservar exactamente el período abierto que ya veía la
  // caja, y el identificador de instalación no se borra al cerrar sesión.
  const backfill = db.prepare('SELECT value FROM sync_state WHERE key = ?').get('local_backfill_v1');
  if (!backfill) {
    const registerId = db.prepare('SELECT value FROM sync_state WHERE key = ?').get('register_id').value;
    // No se inventa autoría en instalaciones compartidas. Las filas históricas
    // sin cuenta conservan NULL y las consultas locales del cajón las incluyen.
    db.prepare(`UPDATE sales SET register_id = ? WHERE origin = 'local' AND register_id IS NULL`).run(registerId);
    db.exec(`
      UPDATE sales SET cash_close_id = (
        SELECT c.id FROM cash_closes c
        WHERE c.origin = 'local' AND c.closed_at >= sales.created_at
        ORDER BY c.closed_at ASC LIMIT 1
      ) WHERE origin = 'local' AND cash_close_id IS NULL
    `);
    db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?)').run('local_backfill_v1', '1');
  }

  return db;
}

function getLocalDb() {
  if (!db) throw new Error('Base local no inicializada — llamá initLocalDb(dbPath) primero.');
  return db;
}

function closeLocalDb() {
  if (db) { db.close(); db = undefined; }
}

module.exports = { initLocalDb, getLocalDb, closeLocalDb };
