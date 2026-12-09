const { operationTime } = require('./operationTime');

const KINDS = ['cart_remove', 'cart_qty_down', 'cart_clear'];
const MAX_EVENTS = 50;

const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
// undefined/null = sin dato; cualquier otra cosa debe ser un número finito.
const num = (v) => (v == null ? null : (typeof v === 'number' && Number.isFinite(v) ? v : NaN));

/** Un evento válido listo para insertar, o null si hay que descartarlo. */
function validateEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const clientEventId = text(raw.client_event_id, 80);
  if (!clientEventId || !KINDS.includes(raw.kind)) return null;
  const fields = { quantity: num(raw.quantity), amount: num(raw.amount), cart_total: num(raw.cart_total), product_id: num(raw.product_id) };
  if (Object.values(fields).some(Number.isNaN)) return null;
  let occurredAt;
  try { occurredAt = operationTime(raw.occurred_at); } catch { return null; }
  return {
    client_event_id: clientEventId, kind: raw.kind, ...fields,
    product_name: text(raw.product_name, 120), draft_sale_id: text(raw.draft_sale_id, 80),
    register_id: raw.register_id, occurred_at: occurredAt,
  };
}

module.exports = { KINDS, MAX_EVENTS, validateEvent };
