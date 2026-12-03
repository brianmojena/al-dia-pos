const express = require('express');
const router = express.Router();
const ExcelJS = require('exceljs');
const { getDb } = require('../db/database');
const { asyncHandler } = require('../lib/asyncHandler');
const { operationTime, operationTimeFailure } = require('../lib/operationTime');
const {
  shopLocalDate, shopLocalTime, monthBounds, boundsForDate, businessToday,
} = require('../lib/businessDay');
const { describeAccount } = require('../lib/account');
const { requireOwner } = require('../middleware/auth');
const {
  WITHDRAWAL_KINDS, round2, EXPENSE_CATEGORIES, EXPENSE_CATEGORY_LABELS, expenseFields, expenseCup,
} = require('../lib/payment');
const {
  daySummaries, sumTotals, resolveMonth, buildExtraccionesSheet, styleHeaderRow,
} = require('./reports');

/**
 * Módulo de contabilidad: gastos del dueño + extracciones de caja.
 * Solo disponible en plan Enterprise.
 */

const isUniqueViolation = (err) => {
  const msg = String(err?.message || '');
  return msg.includes('UNIQUE constraint failed') || msg.includes('SQLITE_CONSTRAINT_UNIQUE');
};

const findByClientId = (db, userId, clientId) =>
  db.execute({
    sql: 'SELECT * FROM expenses WHERE user_id = ? AND client_expense_id = ?',
    args: [userId, clientId],
  });

/**
 * Clasifica una cantidad por método en los apartados contables.
 * Devuelve { cup, usd, eur } con los montos clasificados.
 */
const classifyByMethod = (method, amount) => {
  const amt = round2(amount);
  if (method === 'efectivo' || method === 'transferencia') {
    return { cup: amt, usd: 0, eur: 0 };
  }
  if (method === 'USD') {
    return { cup: 0, usd: amt, eur: 0 };
  }
  if (method === 'EUR') {
    return { cup: 0, usd: 0, eur: amt };
  }
  return { cup: 0, usd: 0, eur: 0 };
};

/**
 * Calcula ingresos y gastos del mes para el summary y el export.
 * Devuelve { totals, days } donde days está ordenado más reciente primero.
 *
 * totals: { income, income_cash, income_transfer, income_foreign_cup, profit,
 *           expenses_cup, expenses_usd, expenses_eur, merchandise_cup, personal_cup,
 *           unclassified_cup, unclassified_count, result_cup,
 *           category_totals: { [categoria]: { cup, usd, eur } }, missing_rate_count }
 * days: [{ date, income, profit, expenses_cup, expenses_usd, expenses_eur,
 *          merchandise_cup, personal_cup, unclassified_cup, result_cup }, ...]
 *
 * Solo las extracciones 'negocio' restan del resultado: la compra de mercancía
 * ya está en el costo que la utilidad descuenta, y la personal no es del negocio.
 * Los gastos en divisa con tasa congelada (cup_amount) restan del resultado por
 * su equivalente en pesos; sin tasa definida no hay conversión y se avisa
 * (missing_rate_count) para que el dueño ponga la tasa de la tienda.
 */
async function monthAccounting(db, userId, bounds) {
  // Ingresos desde daySummaries
  const days = await daySummaries(db, userId, bounds);
  const totals = sumTotals(days);

  // Gastos no anulados
  const expensesResult = await db.execute({
    sql: `SELECT created_at, method, amount, category, cup_amount FROM expenses
          WHERE user_id = ? AND created_at >= ? AND created_at < ? AND voided_at IS NULL
          ORDER BY created_at ASC`,
    args: [userId, bounds.start, bounds.end],
  });

  // Extracciones no anuladas
  const withdrawalsResult = await db.execute({
    sql: `SELECT created_at, method, amount, kind, category, cup_amount FROM cash_withdrawals
          WHERE user_id = ? AND created_at >= ? AND created_at < ? AND voided_at IS NULL
          ORDER BY created_at ASC`,
    args: [userId, bounds.start, bounds.end],
  });

  // Agrupar gastos y extracciones por día
  const expensesByDay = new Map();
  const dayExpense = (date) => {
    if (!expensesByDay.has(date)) {
      expensesByDay.set(date, {
        expenses_cup: 0, expenses_usd: 0, expenses_eur: 0,
        merchandise_cup: 0, personal_cup: 0, unclassified_cup: 0,
      });
    }
    return expensesByDay.get(date);
  };

  // Desglose "¿a qué se va el dinero?" por categoría de gasto. De las extracciones
  // 'negocio' solo entran las que traen categoría (los salarios pagados desde la caja).
  const categoryTotals = new Map();
  const addCategory = (category, cup, usd, eur) => {
    const byCategory = categoryTotals.get(category) || { cup: 0, usd: 0, eur: 0 };
    byCategory.cup = round2(byCategory.cup + cup);
    byCategory.usd = round2(byCategory.usd + usd);
    byCategory.eur = round2(byCategory.eur + eur);
    categoryTotals.set(category, byCategory);
  };
  let missingRateCount = 0;

  for (const row of expensesResult.rows) {
    const date = shopLocalDate(row.created_at);
    if (!date) continue;
    const d = dayExpense(date);
    const classified = classifyByMethod(row.method, row.amount);
    const converted = round2(row.cup_amount || 0);
    d.expenses_cup += classified.cup + converted;
    d.expenses_usd += classified.usd;
    d.expenses_eur += classified.eur;
    if (classified.usd + classified.eur > 0 && !converted) missingRateCount += 1;
    const category = EXPENSE_CATEGORIES.includes(row.category) ? row.category : 'sin_categoria';
    addCategory(category, classified.cup + converted, classified.usd, classified.eur);
  }

  let unclassifiedCount = 0;
  for (const row of withdrawalsResult.rows) {
    const date = shopLocalDate(row.created_at);
    if (!date) continue;
    if (!WITHDRAWAL_KINDS.includes(row.kind)) unclassifiedCount += 1;
    const d = dayExpense(date);
    const classified = classifyByMethod(row.method, row.amount);
    // Las extracciones en USD/EUR clasificadas como gasto del negocio restan por
    // su cup_amount congelado al momento de clasificarlas; sin tasa, solo su
    // parte en CUP (0) y se ven en el desglose de divisas.
    if (row.kind === 'negocio') {
      d.expenses_cup += classified.cup + round2(row.cup_amount || 0);
      d.expenses_usd += classified.usd;
      d.expenses_eur += classified.eur;
      // Un pago de salario sacado de la caja es un gasto más: va a su categoría igual que un gasto.
      if (EXPENSE_CATEGORIES.includes(row.category)) {
        addCategory(row.category, classified.cup + round2(row.cup_amount || 0), classified.usd, classified.eur);
      }
    } else if (row.kind === 'mercancia') {
      d.merchandise_cup += classified.cup;
    } else if (row.kind === 'personal') {
      d.personal_cup += classified.cup;
    } else {
      d.unclassified_cup += classified.cup;
    }
  }

  // Combinar con los días de daySummaries
  const allDays = {};
  for (const d of days) {
    allDays[d.date] = { ...d };
  }

  // Añadir días que solo tienen gastos o extracciones
  for (const [date, amounts] of expensesByDay) {
    if (!allDays[date]) {
      allDays[date] = {
        date,
        sales_count: 0,
        total: 0,
        cash_total: 0,
        transfer_total: 0,
        profit: 0,
        foreign_total: 0,
        usd_total: 0,
        eur_total: 0,
        off_rate_count: 0,
        stock_moves: 0,
        closes: null,
        ...amounts,
      };
    } else {
      for (const key of Object.keys(amounts)) {
        allDays[date][key] = (allDays[date][key] || 0) + amounts[key];
      }
    }
  }

  // Calcular resultado_cup por día y convertir a array ordenado
  const resultDays = Object.values(allDays)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .map((d) => ({
      date: d.date,
      income: round2(d.total || 0),
      profit: round2(d.profit || 0),
      expenses_cup: round2(d.expenses_cup || 0),
      expenses_usd: round2(d.expenses_usd || 0),
      expenses_eur: round2(d.expenses_eur || 0),
      merchandise_cup: round2(d.merchandise_cup || 0),
      personal_cup: round2(d.personal_cup || 0),
      unclassified_cup: round2(d.unclassified_cup || 0),
      result_cup: round2((d.profit || 0) - (d.expenses_cup || 0)),
    }));

  // Totales
  const summaryTotals = {
    income: totals.total,
    income_cash: totals.cash_total,
    income_transfer: totals.transfer_total,
    income_foreign_cup: totals.foreign_total,
    profit: totals.profit,
    expenses_cup: 0,
    expenses_usd: 0,
    expenses_eur: 0,
    merchandise_cup: 0,
    personal_cup: 0,
    unclassified_cup: 0,
    unclassified_count: unclassifiedCount,
    result_cup: 0,
    category_totals: Object.fromEntries(categoryTotals),
    missing_rate_count: missingRateCount,
  };

  for (const d of resultDays) {
    summaryTotals.expenses_cup = round2(summaryTotals.expenses_cup + d.expenses_cup);
    summaryTotals.expenses_usd = round2(summaryTotals.expenses_usd + d.expenses_usd);
    summaryTotals.expenses_eur = round2(summaryTotals.expenses_eur + d.expenses_eur);
    summaryTotals.merchandise_cup = round2(summaryTotals.merchandise_cup + d.merchandise_cup);
    summaryTotals.personal_cup = round2(summaryTotals.personal_cup + d.personal_cup);
    summaryTotals.unclassified_cup = round2(summaryTotals.unclassified_cup + d.unclassified_cup);
  }
  summaryTotals.result_cup = round2(summaryTotals.profit - summaryTotals.expenses_cup);

  return { totals: summaryTotals, days: resultDays };
}

const MONEY_FMT = '#,##0.00';

// Hoja 'Resumen por día' compartida por el export mensual y el de un cierre.
function addResumenSheet(workbook, days, totals, totalLabel) {
  const resumenSheet = workbook.addWorksheet('Resumen por día');
  resumenSheet.columns = [
    { header: 'Fecha', key: 'fecha', width: 12 },
    { header: 'Ingresos', key: 'ingresos', width: 14, style: { numFmt: MONEY_FMT } },
    { header: 'Ganancia', key: 'ganancia', width: 14, style: { numFmt: MONEY_FMT } },
    { header: 'Gastos CUP', key: 'gastos_cup', width: 14, style: { numFmt: MONEY_FMT } },
    { header: 'Gastos USD', key: 'gastos_usd', width: 14, style: { numFmt: MONEY_FMT } },
    { header: 'Gastos EUR', key: 'gastos_eur', width: 14, style: { numFmt: MONEY_FMT } },
    { header: 'Resultado CUP', key: 'resultado_cup', width: 14, style: { numFmt: MONEY_FMT } },
    // Al final para no mover las columnas de arriba: el Excel ya se comparte así.
    { header: 'Compra de mercancía', key: 'mercancia_cup', width: 18, style: { numFmt: MONEY_FMT } },
    { header: 'Retiro personal', key: 'personal_cup', width: 16, style: { numFmt: MONEY_FMT } },
    { header: 'Sin clasificar', key: 'sin_clasificar_cup', width: 16, style: { numFmt: MONEY_FMT } },
  ];
  styleHeaderRow(resumenSheet.getRow(1));

  // Filas de días
  for (const d of days) {
    resumenSheet.addRow({
      fecha: d.date,
      ingresos: d.income,
      ganancia: d.profit,
      gastos_cup: d.expenses_cup,
      gastos_usd: d.expenses_usd,
      gastos_eur: d.expenses_eur,
      resultado_cup: d.result_cup,
      mercancia_cup: d.merchandise_cup,
      personal_cup: d.personal_cup,
      sin_clasificar_cup: d.unclassified_cup,
    });
  }

  // Fila de totales
  const totalRow = resumenSheet.addRow({
    fecha: totalLabel,
    ingresos: totals.income,
    ganancia: totals.profit,
    gastos_cup: totals.expenses_cup,
    gastos_usd: totals.expenses_usd,
    gastos_eur: totals.expenses_eur,
    resultado_cup: totals.result_cup,
    mercancia_cup: totals.merchandise_cup,
    personal_cup: totals.personal_cup,
    sin_clasificar_cup: totals.unclassified_cup,
  });
  totalRow.font = { bold: true };
  return resumenSheet;
}

// Fecha 'YYYY-MM-DD' como Date en UTC; aritmética UTC para que la zona del servidor no mueva el día.
const parseDay = (text) => {
  const m = /^([12]\d{3})-(\d{2})-(\d{2})$/.exec(String(text || ''));
  if (!m) return null;
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return date.getUTCDate() === Number(m[3]) ? date : null;
};
const addDays = (date, n) => new Date(date.getTime() + n * 86400000);
const dayString = (date) => date.toISOString().slice(0, 10);

// Período cerrable (semana lun-dom o mes); null si es inválido. period_end es inclusivo.
function resolvePeriod(periodType, periodStart) {
  if (periodType === 'week') {
    const start = parseDay(periodStart);
    if (!start || start.getUTCDay() !== 1) return null;
    const periodEnd = dayString(addDays(start, 6));
    return {
      period_start: periodStart,
      period_end: periodEnd,
      bounds: { start: boundsForDate(periodStart).start, end: boundsForDate(periodEnd).end },
    };
  }
  if (periodType === 'month') {
    if (!/^[12]\d{3}-(0[1-9]|1[0-2])$/.test(String(periodStart))) return null;
    const [year, month] = periodStart.split('-').map(Number);
    return {
      period_start: periodStart,
      period_end: dayString(new Date(Date.UTC(year, month, 0))),
      bounds: monthBounds(periodStart),
    };
  }
  return null;
}

// Los totales que el cierre muestra en la lista y que se comparan contra vivo.
const headlineTotals = (t) => ({
  income: t.income, profit: t.profit, expenses_cup: t.expenses_cup, result_cup: t.result_cup,
});

// Fila de cierre sin la foto ni el user_id: lo que la API expone de la fila.
const publicClose = (row) => ({
  id: row.id,
  period_type: row.period_type,
  period_start: row.period_start,
  period_end: row.period_end,
  created_at: row.created_at,
  closed_by_email: row.closed_by_email,
});

const findClose = async (db, userId, rawId) => {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const result = await db.execute({
    sql: 'SELECT * FROM accounting_closes WHERE id = ? AND user_id = ?',
    args: [id, userId],
  });
  return result.rows[0] || null;
};

/**
 * GET /expenses?month=YYYY-MM
 * Devuelve gastos del mes, incluyendo anulados.
 */
router.get('/expenses', requireOwner, asyncHandler(async (req, res) => {
  let bounds;
  try {
    bounds = resolveMonth(req.query.month);
  } catch (_) {
    return res.status(400).json({ error: 'Mes inválido' });
  }

  const db = getDb();
  const result = await db.execute({
    sql: `SELECT * FROM expenses
          WHERE user_id = ? AND created_at >= ? AND created_at < ?
          ORDER BY created_at DESC, id DESC`,
    args: [req.userId, bounds.start, bounds.end],
  });

  res.json(result.rows);
}));

/**
 * POST /expenses
 * Crea un gasto. Idempotente por client_expense_id. La categoría es opcional
 * (enum cerrado) y la tasa de la divisa la congela el servidor: no se acepta
 * la del cliente.
 */
router.post('/expenses', requireOwner, asyncHandler(async (req, res) => {
  let operationDate;
  try { operationDate = operationTime(req.body.spent_at); }
  catch (error) { return operationTimeFailure(res, error); }

  let fields;
  try { fields = expenseFields(req.body); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  // Validar client_expense_id
  const { client_expense_id = null } = req.body;
  if (!client_expense_id) {
    return res.status(400).json({ error: 'client_expense_id es requerido' });
  }

  const db = getDb();

  // Idempotencia (camino rápido)
  const replay = await findByClientId(db, req.userId, client_expense_id);
  if (replay.rows[0]) return res.status(200).json({ ...replay.rows[0], idempotent_replay: true });

  // Tasa vigente de la tienda para convertir el gasto en divisa. Sin tasa
  // definida no hay conversión: el gasto no resta del resultado.
  const shop = (await db.execute({
    sql: 'SELECT usd_rate, eur_rate FROM users WHERE id = ?',
    args: [req.userId],
  })).rows[0] || {};
  const shopRate = fields.method === 'USD' ? shop.usd_rate : fields.method === 'EUR' ? shop.eur_rate : null;
  const frozen = expenseCup(fields.amount, shopRate);

  const account = await describeAccount(db, req);

  try {
    const inserted = await db.execute({
      sql: `INSERT INTO expenses
              (user_id, client_expense_id, method, amount, concept, category,
               exchange_rate, cup_amount,
               account_id, account_email, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`,
      args: [
        req.userId, client_expense_id, fields.method, fields.amount, fields.concept, fields.category,
        frozen.exchange_rate, frozen.cup_amount,
        account.id, account.email, operationDate,
      ],
    });
    const row = await db.execute({
      sql: 'SELECT * FROM expenses WHERE id = ?',
      args: [Number(inserted.lastInsertRowid)],
    });
    return res.status(201).json(row.rows[0]);
  } catch (err) {
    if (client_expense_id && isUniqueViolation(err)) {
      const existing = await findByClientId(db, req.userId, client_expense_id);
      if (existing.rows[0]) return res.status(200).json({ ...existing.rows[0], idempotent_replay: true });
    }
    throw err;
  }
}));

/**
 * PATCH /expenses/:clientExpenseId/category
 * Recategoriza un gasto. Como clasificar una extracción: no mueve dinero, así
 * que se permite sobre gastos anulados o de meses pasados.
 */
router.patch('/expenses/:clientExpenseId/category', requireOwner, asyncHandler(async (req, res) => {
  const category = req.body?.category == null || req.body.category === '' ? null : req.body.category;
  if (category !== null && !EXPENSE_CATEGORIES.includes(category)) {
    return res.status(400).json({ error: 'Categoría inválida' });
  }

  const db = getDb();
  const found = await findByClientId(db, req.userId, req.params.clientExpenseId);
  if (!found.rows[0]) return res.status(404).json({ error: 'Gasto no encontrado' });

  await db.execute({ sql: 'UPDATE expenses SET category = ? WHERE id = ?', args: [category, found.rows[0].id] });
  const updated = await db.execute({ sql: 'SELECT * FROM expenses WHERE id = ?', args: [found.rows[0].id] });
  res.status(200).json(updated.rows[0]);
}));

/**
 * POST /expenses/:clientExpenseId/void
 * Anula un gasto (pone voided_at). Idempotente. El email de quien anula queda
 * congelado (voided_by_email), igual que la atribución de las creaciones.
 */
router.post('/expenses/:clientExpenseId/void', requireOwner, asyncHandler(async (req, res) => {
  const db = getDb();
  const { clientExpenseId } = req.params;
  const account = await describeAccount(db, req);

  const tx = await db.transaction('write');
  try {
    const expense = await tx.execute({
      sql: 'SELECT * FROM expenses WHERE user_id = ? AND client_expense_id = ?',
      args: [req.userId, clientExpenseId],
    });

    if (expense.rows.length === 0) {
      await tx.rollback();
      return res.status(404).json({ error: 'Gasto no encontrado' });
    }

    const row = expense.rows[0];

    // Ya estaba anulado - idempotente
    if (row.voided_at) {
      await tx.rollback();
      return res.status(200).json(row);
    }

    // Anular el gasto
    await tx.execute({
      sql: 'UPDATE expenses SET voided_at = datetime(\'now\'), voided_by_email = ? WHERE id = ? AND voided_at IS NULL',
      args: [account.email, row.id],
    });

    await tx.commit();

    const updated = await db.execute({
      sql: 'SELECT * FROM expenses WHERE id = ?',
      args: [row.id],
    });
    return res.status(200).json(updated.rows[0]);
  } catch (error) {
    await tx.rollback().catch(() => {});
    throw error;
  }
}));

/**
 * GET /withdrawals?month=YYYY-MM
 * Extracciones no anuladas del mes, para que el dueño les ponga tipo.
 */
router.get('/withdrawals', requireOwner, asyncHandler(async (req, res) => {
  let bounds;
  try {
    bounds = resolveMonth(req.query.month);
  } catch (_) {
    return res.status(400).json({ error: 'Mes inválido' });
  }

  const db = getDb();
  const result = await db.execute({
    sql: `SELECT id, client_withdrawal_id, created_at, method, amount, note, kind, account_email
          FROM cash_withdrawals
          WHERE user_id = ? AND created_at >= ? AND created_at < ? AND voided_at IS NULL
          ORDER BY created_at DESC, id DESC`,
    args: [req.userId, bounds.start, bounds.end],
  });

  res.json(result.rows);
}));

/**
 * GET /summary?month=YYYY-MM
 * Resumen mensual de ingresos y gastos, con los totales del mes anterior para
 * que la UI muestre la variación sin una segunda petición.
 */
router.get('/summary', requireOwner, asyncHandler(async (req, res) => {
  let bounds;
  try {
    bounds = resolveMonth(req.query.month);
  } catch (_) {
    return res.status(400).json({ error: 'Mes inválido' });
  }

  const db = getDb();
  const { totals, days } = await monthAccounting(db, req.userId, bounds);

  const [year, month] = bounds.month.split('-').map(Number);
  const prevMonth = month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`;
  const previous = await monthAccounting(db, req.userId, monthBounds(prevMonth));
  const previousTotals = {
    income: previous.totals.income,
    profit: previous.totals.profit,
    expenses_cup: previous.totals.expenses_cup,
    result_cup: previous.totals.result_cup,
  };

  res.json({
    month: bounds.month,
    totals,
    days,
    previous: previousTotals,
  });
}));

/**
 * GET /year?year=YYYY
 * Vista anual: los meses con datos del año, para comparar de una mirada.
 * En el año en curso solo van los meses transcurridos.
 */
router.get('/year', requireOwner, asyncHandler(async (req, res) => {
  if (!/^\d{4}$/.test(String(req.query.year || '').trim())) {
    return res.status(400).json({ error: 'Año inválido' });
  }
  const year = Number(req.query.year);
  const db = getDb();

  const now = new Date();
  const currentYear = now.getUTCFullYear();
  const currentMonth = now.getUTCMonth() + 1;
  const lastMonth = year < currentYear ? 12 : year === currentYear ? currentMonth : 0;

  const months = [];
  const totals = { income: 0, profit: 0, expenses_cup: 0, expenses_usd: 0, expenses_eur: 0, result_cup: 0 };
  const categoryTotals = {};
  for (let m = 1; m <= lastMonth; m++) {
    const monthKey = `${year}-${String(m).padStart(2, '0')}`;
    const { totals: t } = await monthAccounting(db, req.userId, monthBounds(monthKey));
    months.push({
      month: monthKey,
      income: t.income,
      profit: t.profit,
      expenses_cup: t.expenses_cup,
      expenses_usd: t.expenses_usd,
      expenses_eur: t.expenses_eur,
      result_cup: t.result_cup,
      category_totals: t.category_totals,
    });
    totals.income = round2(totals.income + t.income);
    totals.profit = round2(totals.profit + t.profit);
    totals.expenses_cup = round2(totals.expenses_cup + t.expenses_cup);
    totals.expenses_usd = round2(totals.expenses_usd + t.expenses_usd);
    totals.expenses_eur = round2(totals.expenses_eur + t.expenses_eur);
    totals.result_cup = round2(totals.result_cup + t.result_cup);
    for (const [category, v] of Object.entries(t.category_totals)) {
      const acc = categoryTotals[category] || { cup: 0, usd: 0, eur: 0 };
      categoryTotals[category] = {
        cup: round2(acc.cup + v.cup),
        usd: round2(acc.usd + v.usd),
        eur: round2(acc.eur + v.eur),
      };
    }
  }

  res.json({ year, months, totals, category_totals: categoryTotals });
}));

/**
 * GET /export?month=YYYY-MM
 * Descarga Excel con contabilidad del mes.
 */
router.get('/export', requireOwner, asyncHandler(async (req, res) => {
  let bounds;
  try {
    bounds = resolveMonth(req.query.month);
  } catch (_) {
    return res.status(400).json({ error: 'Mes inválido' });
  }

  const db = getDb();
  const { totals, days } = await monthAccounting(db, req.userId, bounds);

  const workbook = new ExcelJS.Workbook();

  // Hoja: Resumen por día
  addResumenSheet(workbook, days, totals, 'Total del mes');

  // Hoja: Gastos
  const gastosSheet = workbook.addWorksheet('Gastos');
  gastosSheet.columns = [
    { header: 'Fecha', key: 'fecha', width: 12 },
    { header: 'Hora', key: 'hora', width: 8 },
    { header: 'Concepto', key: 'concepto', width: 30 },
    { header: 'Apartado', key: 'apartado', width: 14 },
    { header: 'Monto', key: 'monto', width: 14, style: { numFmt: MONEY_FMT } },
    { header: 'Registró', key: 'registro', width: 24 },
    { header: 'Estado', key: 'estado', width: 12 },
    // Al final para no mover las columnas que ya se comparten.
    { header: 'Categoría', key: 'categoria', width: 16 },
  ];
  styleHeaderRow(gastosSheet.getRow(1));

  const allExpensesResult = await db.execute({
    sql: `SELECT created_at, method, amount, concept, category, account_email, voided_at FROM expenses
          WHERE user_id = ? AND created_at >= ? AND created_at < ?
          ORDER BY created_at ASC`,
    args: [req.userId, bounds.start, bounds.end],
  });

  const methodLabels = {
    'efectivo': 'Efectivo',
    'transferencia': 'Transferencia',
    'USD': 'Dólares',
    'EUR': 'Euros',
  };

  for (const row of allExpensesResult.rows) {
    let estado = 'Activo';
    if (row.voided_at) {
      estado = 'Anulado';
    }

    gastosSheet.addRow({
      fecha: shopLocalDate(row.created_at),
      hora: shopLocalTime(row.created_at),
      concepto: row.concept,
      apartado: methodLabels[row.method] || row.method,
      monto: Number(row.amount) || 0,
      registro: row.account_email || '',
      estado,
      categoria: EXPENSE_CATEGORY_LABELS[row.category] || 'Sin categoría',
    });
  }

  // Hoja: Extracciones (reutiliza buildExtraccionesSheet)
  await buildExtraccionesSheet(workbook, db, req.userId, bounds);

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="contabilidad-${bounds.month}.xlsx"`);
  await workbook.xlsx.write(res);
  res.end();
}));

// GET /closes: cierres guardados y el último período terminado sin cerrar.
router.get('/closes', requireOwner, asyncHandler(async (req, res) => {
  const db = getDb();
  const result = await db.execute({
    sql: `SELECT id, period_type, period_start, period_end, created_at, closed_by_email, snapshot
          FROM accounting_closes WHERE user_id = ?
          ORDER BY period_end DESC, id DESC`,
    args: [req.userId],
  });

  const closes = result.rows.map((row) => ({
    ...publicClose(row),
    totals: headlineTotals(JSON.parse(row.snapshot).totals),
  }));
  const closed = new Set(result.rows.map((row) => `${row.period_type}|${row.period_start}`));

  // Hoy en la zona de la tienda: una semana termina el domingo, un mes el último día.
  const todayStr = businessToday();
  const today = parseDay(todayStr);
  const lastWeekStart = dayString(addDays(today, -((today.getUTCDay() + 6) % 7) - 7));
  const lastMonth = dayString(addDays(parseDay(`${todayStr.slice(0, 8)}01`), -1)).slice(0, 7);

  const week = resolvePeriod('week', lastWeekStart);
  const month = resolvePeriod('month', lastMonth);

  res.json({
    closes,
    pending: {
      week: closed.has(`week|${week.period_start}`) ? null : { start: week.period_start, end: week.period_end },
      month: closed.has(`month|${month.period_start}`) ? null : month.period_start,
    },
  });
}));

// POST /closes: congela la foto del período; lo que se anule después no la mueve.
router.post('/closes', requireOwner, asyncHandler(async (req, res) => {
  const { period_type: periodType, period_start: periodStart } = req.body || {};
  if (periodType !== 'week' && periodType !== 'month') {
    return res.status(400).json({ error: 'Tipo de período inválido' });
  }
  const period = resolvePeriod(periodType, periodStart);
  if (!period) {
    return res.status(400).json({ error: 'Período inválido: la semana debe empezar en lunes (YYYY-MM-DD) o el mes va como YYYY-MM' });
  }
  if (period.period_end >= businessToday()) {
    return res.status(400).json({ error: 'El período todavía no ha terminado' });
  }

  const db = getDb();
  const existing = await db.execute({
    sql: 'SELECT id FROM accounting_closes WHERE user_id = ? AND period_type = ? AND period_start = ?',
    args: [req.userId, periodType, period.period_start],
  });
  if (existing.rows[0]) return res.status(409).json({ error: 'Este período ya está cerrado' });

  const { totals, days } = await monthAccounting(db, req.userId, period.bounds);
  const account = await describeAccount(db, req);

  try {
    const inserted = await db.execute({
      sql: `INSERT INTO accounting_closes
              (user_id, period_type, period_start, period_end, snapshot, closed_by_email)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: [req.userId, periodType, period.period_start, period.period_end,
        JSON.stringify({ totals, days }), account.email],
    });
    const row = await db.execute({
      sql: 'SELECT * FROM accounting_closes WHERE id = ?',
      args: [Number(inserted.lastInsertRowid)],
    });
    return res.status(201).json(publicClose(row.rows[0]));
  } catch (err) {
    if (isUniqueViolation(err)) return res.status(409).json({ error: 'Este período ya está cerrado' });
    throw err;
  }
}));

// GET /closes/:id: foto congelada vs. totales vivos; changed avisa si algo cambió.
router.get('/closes/:id', requireOwner, asyncHandler(async (req, res) => {
  const db = getDb();
  const row = await findClose(db, req.userId, req.params.id);
  if (!row) return res.status(404).json({ error: 'Cierre no encontrado' });

  const snapshot = JSON.parse(row.snapshot);
  const period = resolvePeriod(row.period_type, row.period_start);
  const { totals } = await monthAccounting(db, req.userId, period.bounds);
  const live = headlineTotals(totals);
  const frozen = headlineTotals(snapshot.totals);
  const changed = Object.keys(live).some((key) => round2(live[key]) !== round2(frozen[key]));

  res.json({ ...publicClose(row), snapshot, live, changed });
}));

// GET /closes/:id/export: Excel de la foto guardada, sin recalcular.
router.get('/closes/:id/export', requireOwner, asyncHandler(async (req, res) => {
  const row = await findClose(getDb(), req.userId, req.params.id);
  if (!row) return res.status(404).json({ error: 'Cierre no encontrado' });

  const { totals, days } = JSON.parse(row.snapshot);
  const isWeek = row.period_type === 'week';
  const workbook = new ExcelJS.Workbook();
  addResumenSheet(workbook, days, totals, isWeek ? 'Total de la semana' : 'Total del mes');

  const cierreSheet = workbook.addWorksheet('Cierre');
  cierreSheet.columns = [
    { header: 'Dato', key: 'dato', width: 18 },
    { header: 'Valor', key: 'valor', width: 40 },
  ];
  styleHeaderRow(cierreSheet.getRow(1));
  cierreSheet.addRows([
    { dato: 'Tipo', valor: isWeek ? 'Semana (lunes a domingo)' : 'Mes' },
    { dato: 'Período', valor: isWeek ? `${row.period_start} a ${row.period_end}` : row.period_start },
    { dato: 'Cerrado por', valor: row.closed_by_email || '' },
    { dato: 'Fecha de cierre', valor: `${shopLocalDate(row.created_at)} ${shopLocalTime(row.created_at)}` },
  ]);

  const name = `cierre-${isWeek ? 'semana' : 'mes'}-${row.period_start}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  await workbook.xlsx.write(res);
  res.end();
}));

router.use('/workers', require('./workers'));

module.exports = router;
module.exports.monthAccounting = monthAccounting;
