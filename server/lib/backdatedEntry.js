const { businessToday, boundsForDate } = require('./businessDay');

const MAX_DAYS_BACK = 3;

/** Fecha de llegada que manda el dueño. Hoy se guarda como NULL: no hay nada atrasado. */
function parseReceivedOn(value) {
  if (value === undefined || value === null || value === '') return { receivedOn: null };
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  // Date acepta 2026-02-30 y lo pasa a marzo: la ida y vuelta lo delata.
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    return { error: 'La fecha de llegada no es válida' };
  }
  const today = businessToday();
  const oldest = new Date(`${today}T00:00:00Z`);
  oldest.setUTCDate(oldest.getUTCDate() - MAX_DAYS_BACK);
  if (value > today || value < oldest.toISOString().slice(0, 10)) {
    return { error: 'Solo se puede poner fecha de hoy o de hasta 3 días atrás' };
  }
  return { receivedOn: value === today ? null : value };
}

/**
 * ¿Se contó o corrigió el producto desde el inicio de ese día? Entonces la
 * mercancía puede estar ya sumada. El mismo día también cuenta: no se sabe si
 * el conteo fue antes o después de que llegara. Las correcciones que nacen de
 * anular una entrada no son un conteo.
 */
async function recountedSince(tx, userId, productId, receivedOn) {
  const { start } = boundsForDate(receivedOn);
  const result = await tx.execute({
    sql: `SELECT 1 FROM inventory_count_items i JOIN inventory_counts c ON c.id = i.count_id
          WHERE c.user_id = ? AND i.product_id = ? AND datetime(c.counted_at) >= datetime(?)
          UNION ALL
          SELECT 1 FROM stock_entries
          WHERE user_id = ? AND product_id = ? AND kind = 'correccion' AND datetime(created_at) >= datetime(?)
            AND COALESCE(reason, '') NOT LIKE 'Entrada #% anulada%'
          LIMIT 1`,
    args: [userId, productId, start, userId, productId, start],
  });
  return result.rows.length > 0;
}

module.exports = { parseReceivedOn, recountedSince };
