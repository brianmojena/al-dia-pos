const { getLocalDb } = require('../db/localDb');
const {
  getPendingOutbox, getSession, updateSessionSettings, applyServerCatalog, applyServerDayStock, resetStuckSyncing,
  getRegisterId, prepareDeltaSession, applyServerDelta, applyServerWarehouse, setSyncState,
} = require('../db/queries');
const { apiRequest } = require('./apiClient');
const { businessToday } = require('../lib/businessDay');

// ---------------------------------------------------------------------------
// Transiciones de estado del outbox
// ---------------------------------------------------------------------------

const markSyncing = (db, id) =>
  db.prepare(`
    UPDATE outbox SET status = 'syncing', last_attempt_at = datetime('now'), next_attempt_at = NULL WHERE id = ?
  `).run(id);

const markSynced = (db, id) =>
  db.prepare(`
    UPDATE outbox SET status = 'synced', last_error = NULL, next_attempt_at = NULL WHERE id = ?
  `).run(id);

const markConflict = (db, id, error) =>
  db.prepare(`
    UPDATE outbox SET status = 'conflict', last_error = ?, next_attempt_at = NULL WHERE id = ?
  `).run(error, id);

// Sin red no es un fallo de la operación: se reintenta en la próxima pasada,
// sin gastar el contador de intentos.
const markPending = (db, id, error) =>
  db.prepare(`UPDATE outbox SET status = 'pending', last_error = ? WHERE id = ?`).run(error, id);

// Error transitorio del servidor: espera creciente con variación aleatoria para
// que varias cajas no vuelvan a golpear a la vez. El techo es 15 minutos.
const retryDelaySeconds = (attempts) => {
  const base = Math.min(15 * 60, 5 * 2 ** Math.min(attempts, 8));
  return Math.round(base * (0.8 + Math.random() * 0.4));
};

const markRetry = (db, id, error) => {
  const previous = Number(db.prepare('SELECT attempts FROM outbox WHERE id = ?').get(id)?.attempts || 0);
  const next = new Date(Date.now() + retryDelaySeconds(previous) * 1000)
    .toISOString().slice(0, 19).replace('T', ' ');
  db.prepare(`
    UPDATE outbox SET status = 'pending', attempts = attempts + 1, last_error = ?, next_attempt_at = ?
    WHERE id = ?
  `).run(error, next, id);
};

const getProductServerId = (db, localId) => {
  const row = db.prepare('SELECT server_id FROM products WHERE id = ?').get(localId);
  return row ? row.server_id : null;
};

// ---------------------------------------------------------------------------
// Resolución de un paso del outbox a una llamada HTTP concreta
// ---------------------------------------------------------------------------

/**
 * Devuelve { skip: true } si la operación depende de un id local que todavía
 * no tiene server_id (p. ej. una venta de un producto creado offline cuyo
 * outbox de creación no sincronizó todavía). El propio orden FIFO del outbox
 * garantiza que esa dependencia se resuelva en una pasada anterior o en la
 * siguiente — nunca hace falta reordenar nada a mano.
 */
function buildRequest(db, row) {
  const payload = JSON.parse(row.payload);
  const registerId = getRegisterId();

  switch (row.op_type) {
    case 'product.create':
      return {
        method: 'POST',
        path: '/api/products',
        body: {
          name: payload.name,
          purchase_price: payload.purchase_price,
          sale_price: payload.sale_price,
          stock: payload.stock,
          unit: payload.unit ?? null,
          track_stock: payload.track_stock ?? 1,
        },
        onSuccess: (data) => {
          // Si el servidor lo unió con un producto que ya existía (mismo
          // nombre), esta caja puede tener ya ese producto, bajado del
          // catálogo. Dos filas visibles con el mismo server_id se verían como
          // dos productos iguales, así que esta copia se oculta. Conserva el
          // server_id: las ventas hechas con ella lo necesitan para subir.
          const other = db.prepare(
            'SELECT id FROM products WHERE server_id = ? AND id != ? AND deleted = 0'
          ).get(data.id, payload.local_product_id);
          db.prepare('UPDATE products SET server_id = ?, deleted = MAX(deleted, ?) WHERE id = ?')
            .run(data.id, other ? 1 : 0, payload.local_product_id);
        },
      };

    case 'product.update': {
      const serverId = getProductServerId(db, payload.local_product_id);
      if (!serverId) return { skip: true };
      return {
        method: 'PUT',
        path: `/api/products/${serverId}`,
        body: {
          name: payload.name,
          purchase_price: payload.purchase_price,
          sale_price: payload.sale_price,
          stock: payload.stock,
          // Motivo de un stock puesto a mano; solo viaja con el stock.
          stock_reason: payload.stock !== undefined ? payload.stock_reason : undefined,
          add_stock: payload.add_stock,
          unit: payload.unit,
          track_stock: payload.track_stock,
          // Si la respuesta se perdió, el reintento no vuelve a sumar stock:
          // el servidor guarda el recibo por esta clave.
          operation_id: row.client_op_id,
        },
      };
    }

    case 'warehouse.transfer': {
      // Va después del alta del producto en la cola (orden FIFO): el servidor
      // lo encuentra por nombre y le suma lo transferido.
      return {
        method: 'POST',
        path: '/api/warehouse/transfer',
        body: {
          warehouse_item_id: payload.warehouse_item_id,
          quantity: payload.quantity,
          sale_price: payload.sale_price,
          client_transfer_id: payload.client_transfer_id,
        },
      };
    }

    case 'product.delete': {
      const serverId = getProductServerId(db, payload.local_product_id);
      if (!serverId) return { skip: true };
      return { method: 'DELETE', path: `/api/products/${serverId}`, treatNotFoundAsSuccess: true };
    }

    case 'sale.create': {
      const items = [];
      for (const item of payload.items) {
        const serverId = getProductServerId(db, item.local_product_id);
        if (!serverId) return { skip: true };
        items.push({ product_id: serverId, quantity: item.quantity, unit_price: item.unit_price });
      }
      return {
        method: 'POST',
        path: '/api/sales',
        body: {
          items, payment_method: payload.payment_method, client_sale_id: payload.client_sale_id,
          // Hora real del cobro: el servidor la usa para el día del negocio y
          // para los cierres, aunque la venta suba horas después.
          ...(payload.sold_at ? { sold_at: payload.sold_at } : {}),
          transfer_amount: payload.transfer_amount ?? null,
          // Solo un cobro en divisa los trae; las ventas encoladas antes de
          // esta versión no tienen ninguno y se suben como siempre.
          ...(payload.payment_method === 'divisa' ? {
            foreign_currency: payload.foreign_currency,
            foreign_amount: payload.foreign_amount,
            exchange_rate: payload.exchange_rate,
            shop_rate: payload.shop_rate ?? null,
          } : {}),
          register_id: registerId,
        },
        onSuccess: (data) => {
          db.prepare('UPDATE sales SET server_id = ? WHERE client_sale_id = ?').run(data.id, payload.client_sale_id);
        },
      };
    }

    case 'currency_purchase.create':
      return {
        method: 'POST',
        path: '/api/currency-purchases',
        body: {
          client_purchase_id: payload.client_purchase_id,
          // Las filas en outbox antes de esta versión no traen kind: eran compras.
          kind: payload.kind ?? 'compra',
          foreign_currency: payload.foreign_currency,
          foreign_amount: payload.foreign_amount,
          exchange_rate: payload.exchange_rate,
          shop_rate: payload.shop_rate ?? null,
          sold_at: payload.sold_at,
          register_id: registerId,
        },
        onSuccess: (data) => {
          db.prepare('UPDATE currency_purchases SET server_id = ? WHERE client_purchase_id = ?')
            .run(data.id, payload.client_purchase_id);
        },
      };

    case 'cash_withdrawal.create':
      return {
        method: 'POST',
        path: '/api/cash-withdrawals',
        body: {
          client_withdrawal_id: payload.client_withdrawal_id,
          method: payload.method,
          amount: payload.amount,
          note: payload.note ?? null,
          withdrawn_at: payload.withdrawn_at,
          register_id: registerId,
        },
        onSuccess: (data) => {
          db.prepare('UPDATE cash_withdrawals SET server_id = ? WHERE client_withdrawal_id = ?')
            .run(data.id, payload.client_withdrawal_id);
        },
      };

    case 'cash_withdrawal.void':
      return {
        method: 'POST',
        path: `/api/cash-withdrawals/${payload.client_withdrawal_id}/void`,
        onSuccess: () => {
          // No hay nada que actualizar: la alineación viene del delta.
        },
      };

    case 'cash_close.create': {
      // El cierre viaja con los client_sale_id que cubrió, NO con fechas: el
      // servidor le pone a cada venta sincronizada su propia hora de llegada,
      // así que un período definido por timestamps no encontraría del otro lado
      // las ventas que acá ocurrieron horas antes. Con los ids, el servidor
      // suma exactamente las mismas ventas sin importar cuánto tardó el sync.
      //
      // Y se espera a que todas estén arriba: si alguna no sincronizó todavía,
      // el servidor calcularía el esperado sin ella y el descuadre saldría mal.
      // El orden FIFO garantiza que se resuelva en una pasada posterior —
      // mismo mecanismo que ya usan las ventas con sus productos.
      const ids = payload.client_sale_ids || [];
      const pendientes = ids.filter((clientSaleId) => {
        const sale = db.prepare('SELECT server_id FROM sales WHERE client_sale_id = ?').get(clientSaleId);
        return !sale || sale.server_id == null;
      });
      // Igual con las compras de divisa: sin ellas arriba el servidor
      // calcularía el esperado de pesos y billetes sin contarlas.
      const pendientesCompras = (payload.client_purchase_ids || []).filter((clientPurchaseId) => {
        const purchase = db.prepare('SELECT server_id FROM currency_purchases WHERE client_purchase_id = ?').get(clientPurchaseId);
        return !purchase || purchase.server_id == null;
      });
      // Y lo mismo con las extracciones.
      const pendientesExtracciones = (payload.client_withdrawal_ids || []).filter((clientWithdrawalId) => {
        const withdrawal = db.prepare('SELECT server_id FROM cash_withdrawals WHERE client_withdrawal_id = ?').get(clientWithdrawalId);
        return !withdrawal || withdrawal.server_id == null;
      });
      if (pendientes.length > 0 || pendientesCompras.length > 0 || pendientesExtracciones.length > 0) return { skip: true };

      return {
        method: 'POST',
        path: '/api/cash-closes',
        body: {
          client_close_id: payload.client_close_id,
          opening_float: payload.opening_float,
          counted_cash: payload.counted_cash,
          counted_usd: payload.counted_usd ?? 0,
          counted_eur: payload.counted_eur ?? 0,
          note: payload.note,
          // Hora real del cierre, no la de llegada al servidor.
          ...(payload.closed_at ? { closed_at: payload.closed_at } : {}),
          client_sale_ids: ids,
          client_purchase_ids: payload.client_purchase_ids || [],
          client_withdrawal_ids: payload.client_withdrawal_ids || [],
          register_id: registerId,
        },
        onSuccess: (data) => {
          db.prepare('UPDATE cash_closes SET server_id = ? WHERE client_close_id = ?')
            .run(data.id, payload.client_close_id);
          // El servidor recalcula el esperado y, si cierra la cuenta principal,
          // suma también las ventas de otros aparatos: su cuenta es la que vale.
          if (data.expected_cash != null) {
            db.prepare(`UPDATE cash_closes SET expected_cash = ?, difference = ?, expected_transfer = ?,
                          sales_count = ?, opened_at = COALESCE(?, opened_at),
                          expected_usd = ?, difference_usd = ?, expected_eur = ?, difference_eur = ?
                        WHERE client_close_id = ?`)
              .run(data.expected_cash, data.difference, data.expected_transfer ?? 0, data.sales_count ?? 0,
                data.opened_at ?? null, data.expected_usd ?? 0, data.difference_usd ?? 0,
                data.expected_eur ?? 0, data.difference_eur ?? 0, payload.client_close_id);
          }
        },
      };
    }

    case 'inventory_count.create': {
      const items = [];
      for (const item of payload.items) {
        const serverId = getProductServerId(db, item.local_product_id);
        if (!serverId) return { skip: true };
        items.push({ product_id: serverId, counted: item.counted });
      }
      return {
        method: 'POST',
        path: '/api/inventory-counts',
        body: {
          client_count_id: payload.client_count_id,
          note: payload.note,
          ...(payload.counted_at ? { counted_at: payload.counted_at } : {}),
          items,
        },
        onSuccess: (data) => {
          db.prepare('UPDATE inventory_counts SET server_id = ? WHERE client_count_id = ?')
            .run(data.id, payload.client_count_id);
        },
      };
    }

    default:
      throw new Error(`Tipo de operación desconocido en outbox: ${row.op_type}`);
  }
}

const sinceLast60Days = () => {
  const [year, month, day] = businessToday().split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() - 60);
  return date.toISOString().slice(0, 10);
};

/**
 * Baja lo que vendieron, cerraron o contaron las otras cajas y la web.
 *
 * Solo con sesión de dueño: son los mismos datos que el servidor le niega a un
 * cajero (requireOwner), y bajarlos a su máquina los dejaría a la vista.
 *
 * Máximo 10 páginas por pasada para que la primera sincronización de una
 * tienda con mucho historial no deje la pasada colgada; el resto sigue en la
 * siguiente, porque cada página guarda su cursor junto con sus filas.
 */
async function pullDelta(session, summary) {
  if (session.role === 'cajero') {
    try {
      // La delta general contiene correcciones e información de toda la tienda.
      // El snapshot de PWA ya ofrece una proyección personal sin costos.
      const res = await apiRequest('GET', '/api/sync/snapshot', { token: session.token });
      if (!res.ok) {
        summary.downSync = { error: res.data?.error || `HTTP ${res.status}` };
        return;
      }
      const snapshot = res.data;
      const maxId = (rows) => Math.max(0, ...(rows || []).map((row) => Number(row.id) || 0));
      const stats = applyServerDelta({
        sales: snapshot.sales || [], cash_closes: snapshot.cash_closes || [],
        inventory_counts: [], currency_purchases: snapshot.currency_purchases || [],
        purchase_states: snapshot.purchase_states || [], withdrawal_states: snapshot.withdrawal_states || [],
        cash_withdrawals: snapshot.cash_withdrawals || [], sale_corrections: [],
        cursors: { sale: maxId(snapshot.sales), close: maxId(snapshot.cash_closes), count: 0,
          purchase: maxId(snapshot.currency_purchases), withdrawal: maxId(snapshot.cash_withdrawals), correction: 0 },
      });
      summary.downSync = { sales: stats.sales, closes: stats.closes, purchases: stats.purchases, withdrawals: stats.withdrawals };
    } catch (err) {
      if (!err?.isNetworkError) summary.downSync = { error: err?.message || String(err) };
    }
    return;
  }
  let cursors = prepareDeltaSession(session.user_id);
  let pages = 0;
  let more = false;
  let error = null;
  const totals = { sales: 0, closes: 0, counts: 0, purchases: 0, withdrawals: 0, close_corrections: 0 };
  try {
    do {
      const query = new URLSearchParams({
        after_sale: String(cursors.sale), after_close: String(cursors.close),
        after_sale_state: String(cursors.sale_state),
        after_purchase_state: String(cursors.purchase_state), after_withdrawal_state: String(cursors.withdrawal_state),
        after_count: String(cursors.count), after_purchase: String(cursors.purchase),
        after_withdrawal: String(cursors.withdrawal), after_correction: String(cursors.correction), since: sinceLast60Days(), limit: '500', max_bytes: '524288',
      });
      query.set('after_close_correction', String(cursors.close_correction));
      const res = await apiRequest('GET', `/api/sync/delta?${query}`, { token: session.token });
      if (!res.ok) {
        error = res.data?.error || `HTTP ${res.status}`;
        break;
      }
      const stats = applyServerDelta(res.data);
      totals.sales += stats.sales;
      totals.closes += stats.closes;
      totals.counts += stats.counts;
      totals.purchases += stats.purchases;
      totals.withdrawals += stats.withdrawals;
      totals.close_corrections += stats.close_corrections;
      cursors = prepareDeltaSession(session.user_id);
      more = res.data.has_more === true;
      pages++;
    } while (more && pages < 10);
    if (!more && pages > 0) {
      setSyncState('delta_after_sale_state', 0);
      setSyncState('delta_after_purchase_state', 0);
      setSyncState('delta_after_withdrawal_state', 0);
    }
  } catch (err) {
    // Sin red es lo normal y no es un error: la próxima pasada retoma desde el
    // último cursor guardado. Cualquier otra cosa (una página que la base local
    // rechaza, una respuesta rota) se repetiría en cada pasada sin que nadie se
    // entere, así que se informa en el resumen.
    if (!err?.isNetworkError) {
      error = err?.message || String(err);
      console.error('[sync] no se pudo aplicar el delta:', err);
    }
  }
  if (!error && pages > 0) setSyncState('last_delta_at', new Date().toISOString());
  summary.downSync = { ...totals, more, error };
}

// ---------------------------------------------------------------------------
// Una pasada completa de sincronización
// ---------------------------------------------------------------------------

async function runSyncOnce({ fullRecovery = false } = {}) {
  const db = getLocalDb();
  const session = getSession();
  const summary = { processed: 0, synced: 0, conflicts: 0, skipped: 0, authExpired: false };

  if (!session?.token) return summary; // sin sesión, nada que sincronizar

  // Operaciones que una pasada anterior dejó a medio subir (la app se cerró
  // en plena petición). Al arrancar el proceso se recuperan todas; después,
  // solo las que llevan más de 5 minutos, para no quitarle una petición en
  // vuelo a otra pasada.
  summary.recovered = resetStuckSyncing({ staleOnly: !fullRecovery });

  const pending = getPendingOutbox();

  for (const row of pending) {
    if (summary.authExpired) break; // token vencido: no tiene sentido seguir intentando

    let step;
    try {
      step = buildRequest(db, row);
    } catch (err) {
      markConflict(db, row.id, err.message);
      summary.conflicts++;
      continue;
    }

    if (step.skip) { summary.skipped++; continue; }

    markSyncing(db, row.id);
    summary.processed++;

    let res;
    try {
      res = await apiRequest(step.method, step.path, { token: session.token, body: step.body });
    } catch (err) {
      // Sin red: la dejamos 'pending' para el próximo intento, sin gastar reintentos raros.
      markPending(db, row.id, err.message);
      continue;
    }

    if (res.ok) {
      step.onSuccess?.(res.data);
      markSynced(db, row.id);
      summary.synced++;
      continue;
    }

    // idempotent_replay: el servidor ya tenía esta venta (la respuesta se había
    // perdido en un intento anterior) — es un éxito, no un conflicto.
    if (res.status === 200 && res.data?.idempotent_replay) {
      step.onSuccess?.(res.data);
      markSynced(db, row.id);
      summary.synced++;
      continue;
    }

    if (step.treatNotFoundAsSuccess && res.status === 404) {
      markSynced(db, row.id);
      summary.synced++;
      continue;
    }

    if (res.status === 401) {
      markRetry(db, row.id, 'Sesión expirada');
      summary.authExpired = true;
      continue;
    }

    if (res.status === 409 || res.status === 400 || res.status === 403) {
      // Conflicto real (p. ej. stock insuficiente en el servidor, o una
      // operación que esta cuenta no tiene permiso para hacer) — no es un
      // problema de red, reintentar solo no lo arregla. Requiere revisión.
      // Antes un 403 caía en "transitorio" y se reintentaba para siempre.
      markConflict(db, row.id, res.data?.error || `HTTP ${res.status}`);
      summary.conflicts++;
      continue;
    }

    // 5xx u otro código inesperado: tratamos como transitorio.
    markRetry(db, row.id, res.data?.error || `HTTP ${res.status}`);
  }

  // Catálogo: lo que el dueño cargó o cambió en la web baja a esta caja.
  // Va DESPUÉS de subir la cola a propósito: así las ventas y altas hechas aquí
  // ya están arriba y quedan menos productos con cambios pendientes que haya
  // que saltarse (ver applyServerCatalog). Sin red se ignora: la caja sigue
  // vendiendo con el catálogo que ya tiene.
  if (!summary.authExpired) {
    try {
      const catalog = await apiRequest('GET', '/api/products', { token: session.token });
      if (catalog.ok && Array.isArray(catalog.data)) {
        const stats = applyServerCatalog(catalog.data);
        summary.catalog = stats;
        summary.catalogChanged = stats.changed;
      }
    } catch (_) { /* sin red — se reintenta en la próxima pasada */ }
  }

  // Almacén: se baja DESPUÉS de subir las transferencias para que el espejo
  // ya las incluya; las que no subieron se descuentan en applyServerWarehouse.
  if (!summary.authExpired) {
    try {
      const wh = await apiRequest('GET', '/api/warehouse', { token: session.token });
      if (wh.ok && Array.isArray(wh.data)) applyServerWarehouse(wh.data);
    } catch (_) { /* sin red — se reintenta en la próxima pasada */ }
  }

  if (!summary.authExpired) await pullDelta(session, summary);

  // El inicio canónico y el flag de control los calcula el servidor a partir de
  // los movimientos de toda la tienda. El stock actual de esta caja se toma de
  // products.stock al leer la ruta, así no se vuelve a aplicar la outbox.
  if (!summary.authExpired && session.role !== 'cajero') {
    try {
      const dailyStock = await apiRequest('GET', '/api/products/day-stock', { token: session.token });
      if (dailyStock.ok) {
        applyServerDayStock(dailyStock.data);
        summary.dayStockRefreshed = true;
      }
    } catch (_) { /* sin red: se conserva la última base y se valida su fecha al leer */ }
  }

  // El límite de transferencia y la tasa del dólar los cambia el dueño desde
  // su teléfono, no desde esta caja — así que la única forma de que la caja
  // se entere es preguntándole al servidor. Se aprovecha cada pasada del
  // sync worker (misma cadencia que ya existe) en vez de abrir una conexión
  // aparte solo para esto. Si no hay red, se ignora en silencio: el valor
  // guardado localmente sigue siendo válido hasta la próxima pasada exitosa.
  try {
    const me = await apiRequest('GET', '/api/auth/me', { token: session.token });
    if (me.ok) {
      updateSessionSettings({
        transfer_limit: me.data.user.transfer_limit,
        usd_rate: me.data.user.usd_rate,
        eur_rate: me.data.user.eur_rate ?? null,
        warehouse_enabled: me.data.user.warehouse_enabled,
      });
      summary.settingsRefreshed = true;
    }
  } catch (_) { /* sin red — se reintenta en la próxima pasada */ }

  return summary;
}

// Una sola pasada a la vez: el loop, las rutas que piden un sync tras una
// operación y la primera pasada del arranque comparten la misma promesa. Así
// ninguna petición se solapa con otra ni dos pasadas tocan la misma fila.
let activePass = null;
let hasRun = false;

function syncOnce() {
  if (activePass) return activePass;
  const fullRecovery = !hasRun;
  hasRun = true;
  activePass = runSyncOnce({ fullRecovery }).finally(() => { activePass = null; });
  return activePass;
}

/**
 * Arranca el loop periódico. Se llama una vez desde main.js. Devuelve una
 * función para detenerlo (útil en tests).
 */
function startSyncLoop({ intervalMs = 30000, onTick } = {}) {
  let stopped = false;

  const tick = async () => {
    if (stopped) return;
    try {
      const summary = await syncOnce();
      onTick?.(summary);
    } catch (err) {
      console.error('[sync] error inesperado en syncOnce:', err);
    }
    if (!stopped) setTimeout(tick, intervalMs);
  };

  tick(); // primera pasada inmediata al arrancar, no esperar el primer intervalo
  return () => { stopped = true; };
}

// buildRequest se exporta para poder probarlo sin levantar red ni Electron:
// es donde vive la lógica que decide si una operación puede subir todavía o
// tiene que esperar a que sus dependencias sincronicen.
module.exports = { syncOnce, startSyncLoop, buildRequest };
