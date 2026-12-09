const express = require('express');
const { getDb } = require('../db/database');
const { asyncHandler } = require('../lib/asyncHandler');
const { describeAccount } = require('../lib/account');
const { resolveRegisterId } = require('../lib/register');
const { MAX_EVENTS, validateEvent } = require('../lib/registerEvents');

const router = express.Router();

// Bitácora del carrito: dueño y cajero pueden enviar. Mejor esfuerzo: un evento
// malo se descarta y se cuenta, nunca tumba el lote.
router.post('/', asyncHandler(async (req, res) => {
  const { events } = req.body || {};
  if (!Array.isArray(events)) return res.status(400).json({ error: 'Falta la lista de eventos' });
  if (events.length > MAX_EVENTS) return res.status(400).json({ error: `Máximo ${MAX_EVENTS} eventos por envío` });

  const valid = events.map(validateEvent).filter(Boolean);
  const db = getDb();
  const account = await describeAccount(db, req);
  const statements = valid.map((e) => ({
    sql: `INSERT OR IGNORE INTO register_events
            (user_id, client_event_id, kind, account_id, account_email, register_id, product_id,
             product_name, quantity, amount, cart_total, draft_sale_id, occurred_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`,
    args: [req.userId, e.client_event_id, e.kind, account.id, account.email, resolveRegisterId(req, e.register_id),
           e.product_id, e.product_name, e.quantity, e.amount, e.cart_total, e.draft_sale_id, e.occurred_at],
  }));
  // Retención de 90 días, aprovechando la misma llamada.
  statements.push({
    sql: "DELETE FROM register_events WHERE user_id = ? AND occurred_at < datetime('now','-90 days')",
    args: [req.userId],
  });
  const results = await db.batch(statements, 'write');
  const accepted = results.slice(0, valid.length).filter((r) => r.rowsAffected > 0).length;
  res.json({ accepted, ignored: events.length - accepted });
}));

module.exports = router;
