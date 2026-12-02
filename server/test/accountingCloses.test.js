const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { startTestServer, createCashier } = require('./helpers');
const { businessToday } = require('../lib/businessDay');

const suffix = () => `${Date.now()}${Math.random().toString(36).slice(2)}`;

// Fechas 'YYYY-MM-DD' con la misma zona que usa el servidor para "hoy".
const dayOf = (ymd) => new Date(`${ymd}T00:00:00Z`);
const addDays = (ymd, n) => new Date(dayOf(ymd).getTime() + n * 86400000).toISOString().slice(0, 10);
const today = businessToday();
const thisMonday = addDays(today, -((dayOf(today).getUTCDay() + 6) % 7));
const lastWeek = addDays(thisMonday, -7);
const lastWeekEnd = addDays(lastWeek, 6);
const lastMonth = addDays(`${today.slice(0, 8)}01`, -1).slice(0, 7);

/**
 * Cierres contables semanal y mensual: foto congelada, permisos y pendientes.
 */
test('contabilidad: cierres', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const registerWithPlan = (api, suffix_, plan) =>
    api('POST', '/api/auth/register', {
      body: {
        email: `owner-${suffix_}@test.local`,
        password: 'test1234',
        store_name: 'Tienda Test',
        ...(plan ? { plan } : {}),
      },
    });

  const enterpriseOwner = async () => {
    const s = suffix();
    const res = await registerWithPlan(ctx.api, s, 'enterprise');
    return { token: res.body.token, email: `owner-${s}@test.local` };
  };

  await t.test('Basic y cajero en Enterprise -> 403', async () => {
    const basic = await registerWithPlan(ctx.api, suffix());
    const basicGet = await ctx.api('GET', '/api/accounting/closes', { token: basic.body.token });
    assert.equal(basicGet.status, 403);
    assert.equal(basicGet.body.code, 'PLAN_REQUIRED');

    const owner = await enterpriseOwner();
    const cashier = await createCashier(ctx.api, owner.token, { email: `cashier-${suffix()}@test.local` });
    const post = await ctx.api('POST', '/api/accounting/closes', {
      token: cashier.token,
      body: { period_type: 'week', period_start: lastWeek },
    });
    assert.equal(post.status, 403);
    assert.match(post.body.error, /dueño/);
  });

  await t.test('cerrar semana pasada -> 201 y duplicado -> 409', async () => {
    const owner = await enterpriseOwner();

    const res = await ctx.api('POST', '/api/accounting/closes', {
      token: owner.token,
      body: { period_type: 'week', period_start: lastWeek },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.period_type, 'week');
    assert.equal(res.body.period_start, lastWeek);
    assert.equal(res.body.period_end, lastWeekEnd);
    assert.equal(res.body.closed_by_email, owner.email);
    assert.equal('snapshot' in res.body, false);

    const dup = await ctx.api('POST', '/api/accounting/closes', {
      token: owner.token,
      body: { period_type: 'week', period_start: lastWeek },
    });
    assert.equal(dup.status, 409);
    assert.match(dup.body.error, /ya está cerrado/);
  });

  await t.test('semana que no empieza en lunes, formato o tipo inválidos -> 400', async () => {
    const owner = await enterpriseOwner();
    const post = (body) => ctx.api('POST', '/api/accounting/closes', { token: owner.token, body });

    const martes = await post({ period_type: 'week', period_start: addDays(lastWeek, 1) });
    assert.equal(martes.status, 400);
    assert.match(martes.body.error, /lunes/);

    const formato = await post({ period_type: 'week', period_start: '02/11/2026' });
    assert.equal(formato.status, 400);

    const mes = await post({ period_type: 'month', period_start: '2026-13' });
    assert.equal(mes.status, 400);

    const tipo = await post({ period_type: 'year', period_start: '2026' });
    assert.equal(tipo.status, 400);
  });

  await t.test('período sin terminar (semana y mes actuales) -> 400', async () => {
    const owner = await enterpriseOwner();
    const post = (body) => ctx.api('POST', '/api/accounting/closes', { token: owner.token, body });

    const semanaActual = await post({ period_type: 'week', period_start: thisMonday });
    assert.equal(semanaActual.status, 400);
    assert.match(semanaActual.body.error, /no ha terminado/);

    const mesActual = await post({ period_type: 'month', period_start: today.slice(0, 7) });
    assert.equal(mesActual.status, 400);
    assert.match(mesActual.body.error, /no ha terminado/);
  });

  await t.test('cierre mensual del mes pasado -> 201', async () => {
    const owner = await enterpriseOwner();
    const res = await ctx.api('POST', '/api/accounting/closes', {
      token: owner.token,
      body: { period_type: 'month', period_start: lastMonth },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.period_start, lastMonth);
    assert.equal(res.body.period_end, addDays(`${today.slice(0, 8)}01`, -1));
  });

  await t.test('foto congelada: anular un gasto después no cambia el cierre', async () => {
    const owner = await enterpriseOwner();
    const auth = { token: owner.token };

    // Gasto a mediodía (hora de Cuba) de un día de la semana pasada.
    const expense = await ctx.api('POST', '/api/accounting/expenses', {
      ...auth,
      body: {
        client_expense_id: 'exp-frozen',
        method: 'efectivo',
        amount: 500,
        concept: 'Gasto de la semana pasada',
        spent_at: `${lastWeek}T15:00:00Z`,
      },
    });
    assert.equal(expense.status, 201);

    const close = await ctx.api('POST', '/api/accounting/closes', {
      ...auth,
      body: { period_type: 'week', period_start: lastWeek },
    });
    assert.equal(close.status, 201);

    const voided = await ctx.api('POST', '/api/accounting/expenses/exp-frozen/void', auth);
    assert.equal(voided.status, 200);

    const detail = await ctx.api('GET', `/api/accounting/closes/${close.body.id}`, auth);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.snapshot.totals.expenses_cup, 500);
    assert.equal(detail.body.live.expenses_cup, 0);
    assert.equal(detail.body.changed, true);
    assert.equal(detail.body.snapshot.days.length, 1);
    assert.equal(detail.body.snapshot.days[0].date, lastWeek);
    assert.equal(detail.body.snapshot.days[0].expenses_cup, 500);
  });

  await t.test('GET /closes/:id sin cambios -> changed false', async () => {
    const owner = await enterpriseOwner();
    const close = await ctx.api('POST', '/api/accounting/closes', {
      token: owner.token,
      body: { period_type: 'week', period_start: lastWeek },
    });
    const detail = await ctx.api('GET', `/api/accounting/closes/${close.body.id}`, { token: owner.token });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.changed, false);
    assert.equal('user_id' in detail.body, false);
  });

  await t.test('export del cierre: xlsx con hojas Resumen por día y Cierre', async () => {
    const owner = await enterpriseOwner();
    await ctx.api('POST', '/api/accounting/expenses', {
      token: owner.token,
      body: {
        client_expense_id: 'exp-export-close',
        method: 'efectivo',
        amount: 300,
        concept: 'Gasto para el cierre',
        spent_at: `${lastWeek}T15:00:00Z`,
      },
    });
    const close = await ctx.api('POST', '/api/accounting/closes', {
      token: owner.token,
      body: { period_type: 'week', period_start: lastWeek },
    });
    assert.equal(close.status, 201);

    const res = await fetch(`${ctx.baseUrl}/api/accounting/closes/${close.body.id}/export`, {
      headers: { Authorization: `Bearer ${owner.token}` },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /spreadsheetml/);
    assert.match(res.headers.get('content-disposition'), new RegExp(`cierre-semana-${lastWeek}\\.xlsx`));

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await res.arrayBuffer());
    assert.deepEqual(workbook.worksheets.map((ws) => ws.name), ['Resumen por día', 'Cierre']);

    const resumen = workbook.getWorksheet('Resumen por día');
    const totalRow = resumen.getRow(resumen.rowCount);
    assert.equal(totalRow.getCell(1).value, 'Total de la semana');
    assert.equal(totalRow.getCell(4).value, 300);

    const cierre = workbook.getWorksheet('Cierre');
    const labels = cierre.getColumn(1).values.slice(2);
    assert.deepEqual(labels, ['Tipo', 'Período', 'Cerrado por', 'Fecha de cierre']);
    assert.equal(cierre.getCell(4, 2).value, owner.email);
  });

  await t.test('otro usuario no ve el cierre -> 404', async () => {
    const owner = await enterpriseOwner();
    const other = await enterpriseOwner();
    const close = await ctx.api('POST', '/api/accounting/closes', {
      token: owner.token,
      body: { period_type: 'week', period_start: lastWeek },
    });

    const detail = await ctx.api('GET', `/api/accounting/closes/${close.body.id}`, { token: other.token });
    assert.equal(detail.status, 404);

    const exp = await fetch(`${ctx.baseUrl}/api/accounting/closes/${close.body.id}/export`, {
      headers: { Authorization: `Bearer ${other.token}` },
    });
    assert.equal(exp.status, 404);

    const list = await ctx.api('GET', '/api/accounting/closes', { token: other.token });
    assert.equal(list.body.closes.length, 0);

    const missing = await ctx.api('GET', '/api/accounting/closes/abc', { token: owner.token });
    assert.equal(missing.status, 404);
  });

  await t.test('GET /closes: pendientes coherentes con los cierres guardados', async () => {
    const owner = await enterpriseOwner();
    const auth = { token: owner.token };

    const empty = await ctx.api('GET', '/api/accounting/closes', auth);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.closes, []);
    assert.deepEqual(empty.body.pending, {
      week: { start: lastWeek, end: lastWeekEnd },
      month: lastMonth,
    });

    await ctx.api('POST', '/api/accounting/closes', {
      ...auth,
      body: { period_type: 'week', period_start: lastWeek },
    });
    const afterWeek = await ctx.api('GET', '/api/accounting/closes', auth);
    assert.equal(afterWeek.body.pending.week, null);
    assert.equal(afterWeek.body.pending.month, lastMonth);
    assert.equal(afterWeek.body.closes.length, 1);
    assert.deepEqual(Object.keys(afterWeek.body.closes[0].totals).sort(),
      ['expenses_cup', 'income', 'profit', 'result_cup']);

    await ctx.api('POST', '/api/accounting/closes', {
      ...auth,
      body: { period_type: 'month', period_start: lastMonth },
    });
    const afterMonth = await ctx.api('GET', '/api/accounting/closes', auth);
    assert.equal(afterMonth.body.pending.week, null);
    assert.equal(afterMonth.body.pending.month, null);
    assert.equal(afterMonth.body.closes.length, 2);
    assert.equal('snapshot' in afterMonth.body.closes[0], false);
  });
});
