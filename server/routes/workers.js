const express = require('express');
const router = express.Router();
const { getDb } = require('../db/database');
const { asyncHandler } = require('../lib/asyncHandler');
const { boundsForDate, businessToday, shopLocalDate } = require('../lib/businessDay');
const { describeAccount } = require('../lib/account');
const { resolveRegisterId } = require('../lib/register');
const { round2 } = require('../lib/payment');

/**
 * Trabajadores y pago de salarios. Montado dentro de /api/accounting, así que
 * hereda dueño + Enterprise. Lo pagado sale de la caja o de fuera como un
 * movimiento normal: anular ese movimiento anula el pago y libera el período.
 */

const isUniqueViolation = (err) => {
  const msg = String(err?.message || '');
  return msg.includes('UNIQUE constraint failed') || msg.includes('SQLITE_CONSTRAINT_UNIQUE');
};

// Un pago está anulado cuando anulan su movimiento. Un pago sin movimiento cuenta como vivo.
const MOVEMENT_VOIDED = `COALESCE(
  (SELECT cw.voided_at FROM cash_withdrawals cw WHERE p.source = 'caja' AND cw.user_id = p.user_id AND cw.client_withdrawal_id = p.movement_client_id),
  (SELECT ex.voided_at FROM expenses ex WHERE p.source = 'fuera' AND ex.user_id = p.user_id AND ex.client_expense_id = p.movement_client_id))`;

// Error de negocio con su respuesta ya armada; `handle` lo convierte en HTTP.
class Fail extends Error {
  constructor(status, body) { super(body.error); this.status = status; this.body = body; }
}
const fail = (status, error, code) => new Fail(status, code ? { error, code } : { error });

const handle = (fn) => asyncHandler(async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (err instanceof Fail) return res.status(err.status).json(err.body);
    throw err;
  }
});

// Fecha 'YYYY-MM-DD' como Date en UTC; aritmética UTC para que la zona del servidor no mueva el día.
const parseDay = (text) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text || ''));
  if (!m) return null;
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return date.getUTCDate() === Number(m[3]) ? date : null;
};
const dayAfter = (text) => new Date(parseDay(text).getTime() + 86400000).toISOString().slice(0, 10);

const findWorker = async (db, userId, rawId) => {
  const id = Number(rawId);
  if (!Number.isInteger(id)) return null;
  const result = await db.execute({
    sql: 'SELECT * FROM workers WHERE id = ? AND user_id = ? AND active = 1',
    args: [id, userId],
  });
  return result.rows[0] || null;
};

const findPayment = async (db, userId, clientPaymentId) => {
  const result = await db.execute({
    sql: 'SELECT * FROM salary_payments WHERE user_id = ? AND client_payment_id = ?',
    args: [userId, clientPaymentId],
  });
  return result.rows[0] || null;
};

// Valida y normaliza un trabajador. `current` es la fila actual en un PUT (null en un POST).
async function validateWorker(db, userId, body, current) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length < 2 || name.length > 80) throw fail(400, 'El nombre tiene que tener entre 2 y 80 caracteres');

  const dailyRate = Number(body.daily_rate ?? 0);
  if (!Number.isFinite(dailyRate) || dailyRate < 0 || dailyRate > 1e9) throw fail(400, 'El pago fijo por día no es válido');

  const accountId = body.account_id == null || body.account_id === '' ? null : Number(body.account_id);
  if (accountId !== null && !Number.isInteger(accountId)) throw fail(400, 'Cuenta de cajero inválida');

  // El porcentaje solo existe si el trabajador tiene cuenta de cajero.
  const percent = accountId === null ? 0 : Number(body.percent ?? 0);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw fail(400, 'El porcentaje tiene que estar entre 0 y 100');
  if (dailyRate <= 0 && percent <= 0) throw fail(400, 'Pon un pago fijo por día o un porcentaje mayor que 0');

  // Un enlace que no cambió se deja pasar aunque el cajero ya se haya borrado.
  if (accountId !== null && !(current && Number(current.account_id) === accountId)) {
    const cashier = await db.execute({
      sql: 'SELECT id FROM users WHERE id = ? AND owner_id = ?',
      args: [accountId, userId],
    });
    if (!cashier.rows[0]) throw fail(400, 'Esa cuenta de cajero no existe en esta tienda');
  }
  if (accountId !== null) {
    const taken = await db.execute({
      sql: 'SELECT name FROM workers WHERE user_id = ? AND account_id = ? AND active = 1 AND id <> ?',
      args: [userId, accountId, current ? current.id : 0],
    });
    if (taken.rows[0]) throw fail(409, `Esa cuenta de cajero ya está vinculada a ${taken.rows[0].name}`);
  }

  return { name, account_id: accountId, daily_rate: dailyRate, percent };
}

/**
 * Cuánto se le debe a un trabajador en un rango. Lo usan la vista previa y el
 * pago; el pago lo recalcula dentro de su transacción para que nadie cobre
 * con cifras viejas.
 */
async function quote(db, userId, worker, query) {
  const today = businessToday();
  const paid = await db.execute({
    sql: `SELECT MAX(p.period_end) AS last FROM salary_payments p
          WHERE p.user_id = ? AND p.worker_id = ? AND ${MOVEMENT_VOIDED} IS NULL`,
    args: [userId, worker.id],
  });
  const paidUntil = paid.rows[0].last;

  const to = query.to || today;
  const from = query.from || (paidUntil ? dayAfter(paidUntil) : shopLocalDate(worker.created_at));
  const start = parseDay(from);
  const end = parseDay(to);
  if (!start || !end) throw fail(400, 'Fechas inválidas');
  if (start > end) {
    throw paidUntil && to <= paidUntil
      ? fail(400, `Ya está pagado hasta ${paidUntil}`)
      : fail(400, 'La fecha de inicio tiene que ser anterior o igual a la de fin');
  }
  if (to > today) throw fail(400, 'La fecha de fin no puede ser futura');
  const numDays = Math.round((end - start) / 86400000) + 1;
  if (numDays > 366) throw fail(400, 'El rango no puede pasar de 366 días');

  const overlap = await db.execute({
    sql: `SELECT period_start, period_end FROM salary_payments p
          WHERE p.user_id = ? AND p.worker_id = ? AND p.period_start <= ? AND p.period_end >= ?
            AND ${MOVEMENT_VOIDED} IS NULL
          LIMIT 1`,
    args: [userId, worker.id, to, from],
  });
  const busy = overlap.rows[0];
  if (busy) {
    throw fail(409, `Ya hay un pago de ${busy.period_start} a ${busy.period_end} que cubre esas fechas`, 'PERIOD_PAID');
  }

  // Solo los trabajadores con cuenta de cajero tienen ventas que contar.
  let salesTotal = 0;
  let salesCount = 0;
  const salesDays = new Set();
  if (worker.account_id != null) {
    const sales = await db.execute({
      sql: `SELECT created_at, total FROM sales
            WHERE user_id = ? AND account_id = ? AND created_at >= ? AND created_at < ?`,
      args: [userId, worker.account_id, boundsForDate(from).start, boundsForDate(to).end],
    });
    for (const sale of sales.rows) {
      salesTotal += Number(sale.total) || 0;
      salesCount += 1;
      salesDays.add(shopLocalDate(sale.created_at));
    }
  }
  salesTotal = round2(salesTotal);
  const suggestedDays = salesDays.size;

  const days = query.days == null || query.days === '' ? suggestedDays : Number(query.days);
  if (!Number.isFinite(days) || days < 0 || days > numDays) {
    throw fail(400, `Los días trabajados tienen que estar entre 0 y ${numDays}`);
  }

  const dailyRate = Number(worker.daily_rate);
  const percent = Number(worker.percent);
  const fixedAmount = round2(days * dailyRate);
  const percentAmount = round2(salesTotal * percent / 100);
  return {
    from,
    to,
    days,
    suggested_days: suggestedDays,
    daily_rate: dailyRate,
    percent,
    sales_total: salesTotal,
    sales_count: salesCount,
    fixed_amount: fixedAmount,
    percent_amount: percentAmount,
    amount: round2(fixedAmount + percentAmount),
  };
}

// Va antes de '/:id': los 100 pagos más recientes, anulados incluidos.
router.get('/payments', asyncHandler(async (req, res) => {
  const result = await getDb().execute({
    sql: `SELECT p.*, w.name AS worker_name, ${MOVEMENT_VOIDED} AS voided_at
          FROM salary_payments p
          JOIN workers w ON w.id = p.worker_id
          WHERE p.user_id = ?
          ORDER BY p.created_at DESC, p.id DESC
          LIMIT 100`,
    args: [req.userId],
  });
  res.json(result.rows);
}));

router.get('/', asyncHandler(async (req, res) => {
  const result = await getDb().execute({
    sql: `SELECT w.id, w.name, w.account_id, u.email AS account_email, w.daily_rate, w.percent,
                 (SELECT MAX(p.period_end) FROM salary_payments p
                  WHERE p.user_id = w.user_id AND p.worker_id = w.id AND ${MOVEMENT_VOIDED} IS NULL) AS last_period_end
          FROM workers w
          LEFT JOIN users u ON u.id = w.account_id AND u.owner_id = w.user_id
          WHERE w.user_id = ? AND w.active = 1
          ORDER BY w.id`,
    args: [req.userId],
  });
  res.json(result.rows);
}));

router.post('/', handle(async (req, res) => {
  const db = getDb();
  const fields = await validateWorker(db, req.userId, req.body || {}, null);
  let inserted;
  try {
    inserted = await db.execute({
      sql: 'INSERT INTO workers (user_id, name, account_id, daily_rate, percent) VALUES (?, ?, ?, ?, ?)',
      args: [req.userId, fields.name, fields.account_id, fields.daily_rate, fields.percent],
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw fail(409, 'Esa cuenta de cajero ya está vinculada a otro trabajador');
    throw err;
  }
  const row = await db.execute({ sql: 'SELECT * FROM workers WHERE id = ?', args: [Number(inserted.lastInsertRowid)] });
  res.status(201).json(row.rows[0]);
}));

router.put('/:id', handle(async (req, res) => {
  const db = getDb();
  const current = await findWorker(db, req.userId, req.params.id);
  if (!current) throw fail(404, 'Trabajador no encontrado');
  const fields = await validateWorker(db, req.userId, req.body || {}, current);
  try {
    await db.execute({
      sql: 'UPDATE workers SET name = ?, account_id = ?, daily_rate = ?, percent = ? WHERE id = ? AND user_id = ?',
      args: [fields.name, fields.account_id, fields.daily_rate, fields.percent, current.id, req.userId],
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw fail(409, 'Esa cuenta de cajero ya está vinculada a otro trabajador');
    throw err;
  }
  const row = await db.execute({ sql: 'SELECT * FROM workers WHERE id = ?', args: [current.id] });
  res.json(row.rows[0]);
}));

// Baja lógica: los pagos ya hechos se conservan con su nombre.
router.delete('/:id', handle(async (req, res) => {
  const db = getDb();
  const current = await findWorker(db, req.userId, req.params.id);
  if (!current) throw fail(404, 'Trabajador no encontrado');
  await db.execute({ sql: 'UPDATE workers SET active = 0 WHERE id = ? AND user_id = ?', args: [current.id, req.userId] });
  res.json({ success: true });
}));

router.get('/:id/preview', handle(async (req, res) => {
  const db = getDb();
  const worker = await findWorker(db, req.userId, req.params.id);
  if (!worker) throw fail(404, 'Trabajador no encontrado');
  res.json(await quote(db, req.userId, worker, req.query));
}));

router.post('/:id/payments', handle(async (req, res) => {
  const db = getDb();
  const body = req.body || {};
  const clientPaymentId = body.client_payment_id;
  if (typeof clientPaymentId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(clientPaymentId)) {
    throw fail(400, 'Identificador de pago inválido');
  }
  const account = await describeAccount(db, req);

  const tx = await db.transaction('write');
  try {
    // Reintento del mismo pago: se devuelve lo ya guardado, sin volver a pagar.
    const again = await findPayment(tx, req.userId, clientPaymentId);
    if (again) {
      await tx.rollback();
      return res.status(200).json({ ...again, idempotent_replay: true });
    }

    const worker = await findWorker(tx, req.userId, req.params.id);
    if (!worker) throw fail(404, 'Trabajador no encontrado');
    if (!body.from || !body.to || body.days == null || body.days === '') {
      throw fail(400, 'Faltan las fechas o los días trabajados');
    }
    if (body.source !== 'caja' && body.source !== 'fuera') throw fail(400, 'Indica si el dinero sale de la caja o de fuera');
    if (body.method !== 'efectivo' && body.method !== 'transferencia') throw fail(400, 'Indica si el pago es en efectivo o transferencia');
    const amount = Number(body.amount);
    if (body.amount == null || !Number.isFinite(amount) || round2(amount) <= 0) throw fail(400, 'El monto del pago tiene que ser mayor que 0');

    const q = await quote(tx, req.userId, worker, body);
    if (round2(amount) !== q.amount) {
      throw fail(409, 'Las ventas cambiaron. Revisa el cálculo de nuevo.', 'AMOUNT_CHANGED');
    }

    const movement = `sal-${clientPaymentId}`;
    const text = `Salario ${worker.name} (${q.from} a ${q.to})`;
    const inserted = await tx.execute({
      sql: `INSERT INTO salary_payments
              (user_id, client_payment_id, worker_id, period_start, period_end, days, daily_rate,
               percent, sales_total, amount, source, method, movement_client_id, account_email)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        req.userId, clientPaymentId, worker.id, q.from, q.to, q.days, q.daily_rate,
        q.percent, q.sales_total, q.amount, body.source, body.method, movement, account.email,
      ],
    });
    if (body.source === 'caja') {
      await tx.execute({
        sql: `INSERT INTO cash_withdrawals
                (user_id, client_withdrawal_id, method, amount, note, kind, category,
                 register_id, account_id, account_email)
              VALUES (?, ?, ?, ?, ?, 'negocio', 'salarios', ?, ?, ?)`,
        args: [
          req.userId, movement, body.method, q.amount, text,
          resolveRegisterId(req, 'web'), account.id, account.email,
        ],
      });
    } else {
      await tx.execute({
        sql: `INSERT INTO expenses
                (user_id, client_expense_id, method, amount, concept, category, account_id, account_email)
              VALUES (?, ?, ?, ?, ?, 'salarios', ?, ?)`,
        args: [req.userId, movement, body.method, q.amount, text, account.id, account.email],
      });
    }

    const row = await tx.execute({
      sql: 'SELECT * FROM salary_payments WHERE id = ?',
      args: [Number(inserted.lastInsertRowid)],
    });
    await tx.commit();
    return res.status(201).json(row.rows[0]);
  } catch (err) {
    await tx.rollback().catch(() => { /* transacción ya cerrada */ });
    // Dos envíos iguales a la vez: el segundo choca con el UNIQUE y recibe lo que ya quedó guardado.
    if (isUniqueViolation(err)) {
      const existing = await findPayment(db, req.userId, clientPaymentId);
      if (existing) return res.status(200).json({ ...existing, idempotent_replay: true });
    }
    throw err;
  }
}));

module.exports = router;
