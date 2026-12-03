const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, createCashier, createProduct } = require('./helpers');
const { businessCurrentMonth } = require('../lib/businessDay');

/**
 * Trabajadores y pago de salarios: solo dueño + Enterprise.
 * Cada caso monta su propia tienda para no compartir ventas ni pagos.
 */

const suffix = () => `${Date.now()}${Math.random().toString(36).slice(2)}`;
const DAY = '2026-11-10';

test('trabajadores y salarios', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const hire = (token, body) => ctx.api('POST', '/api/accounting/workers', { token, body });
  const preview = (token, id, qs) => ctx.api('GET', `/api/accounting/workers/${id}/preview?${qs}`, { token });
  const pay = (token, id, body) => ctx.api('POST', `/api/accounting/workers/${id}/payments`, { token, body });

  // Tienda Enterprise con un cajero y un producto. `sell` vende con la cuenta indicada en la fecha indicada.
  const shop = async () => {
    const s = suffix();
    const owner = await ctx.api('POST', '/api/auth/register', {
      body: { email: `owner-${s}@test.local`, password: 'test1234', store_name: 'Tienda Test', plan: 'enterprise' },
    });
    const token = owner.body.token;
    const cashier = await createCashier(ctx.api, token, { email: `cajero-${s}@test.local` });
    const productId = await createProduct(ctx.api, token, { name: 'Pan', stock: 1000, sale_price: 100, purchase_price: 60 });
    const sell = async (accountToken, price, day = DAY) => {
      const res = await ctx.api('POST', '/api/sales', {
        token: accountToken,
        body: {
          register_id: 'web',
          items: [{ product_id: productId, quantity: 1, unit_price: price }],
          payment_method: 'efectivo',
          sold_at: `${day}T15:00:00.000Z`,
        },
      });
      assert.equal(res.status, 201, JSON.stringify(res.body));
    };
    // Id único por tienda: el movimiento de caja es único por usuario, pero los tests comparten la base.
    const pid = (n) => `pago-${s}-${n}`;
    return { s, token, cashier, sell, pid };
  };

  await t.test('validación del trabajador', async () => {
    const { token, cashier } = await shop();
    const invalid = [
      { name: 'A', daily_rate: 100 },
      { name: 'Ana', daily_rate: -1 },
      { name: 'Ana', daily_rate: 1e9 + 1 },
      { name: 'Ana', daily_rate: 100, account_id: cashier.id, percent: 101 },
      { name: 'Ana', daily_rate: 0, percent: 50 }, // sin cuenta el porcentaje vale 0: no hay pago
      { name: 'Ana', daily_rate: 0 },
      { name: 'Ana', daily_rate: 100, account_id: 'abc' },
    ];
    for (const body of invalid) {
      const res = await hire(token, body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }

    const normal = await hire(token, { name: 'Ana', daily_rate: 100, percent: 50 });
    assert.equal(normal.status, 201);
    assert.equal(normal.body.account_id, null);
    assert.equal(normal.body.percent, 0, 'el porcentaje se fuerza a 0 sin cuenta');
    assert.equal(normal.body.active, 1);

    const linked = await hire(token, { name: '  Luis  ', account_id: cashier.id, percent: 5 });
    assert.equal(linked.status, 201);
    assert.equal(linked.body.name, 'Luis', 'el nombre se recorta');
  });

  await t.test('el cajero tiene que ser de esta tienda', async () => {
    const a = await shop();
    const b = await shop();
    const otraTienda = await hire(a.token, { name: 'Ana', account_id: b.cashier.id, percent: 5 });
    assert.equal(otraTienda.status, 400);
    const inexistente = await hire(a.token, { name: 'Ana', account_id: 999999, percent: 5 });
    assert.equal(inexistente.status, 400);
  });

  await t.test('una cuenta de cajero solo puede estar en un trabajador activo', async () => {
    const { token, cashier } = await shop();
    const ana = await hire(token, { name: 'Ana', account_id: cashier.id, percent: 5 });
    assert.equal(ana.status, 201);

    const dup = await hire(token, { name: 'Luis', account_id: cashier.id, percent: 5 });
    assert.equal(dup.status, 409);
    assert.match(dup.body.error, /vinculada a Ana/);

    const del = await ctx.api('DELETE', `/api/accounting/workers/${ana.body.id}`, { token });
    assert.deepEqual(del.body, { success: true });
    const libre = await hire(token, { name: 'Luis', account_id: cashier.id, percent: 5 });
    assert.equal(libre.status, 201, 'al quitar a Ana la cuenta queda libre');
  });

  await t.test('id desconocido o de otra tienda: 404', async () => {
    const a = await shop();
    const b = await shop();
    const ajena = await hire(b.token, { name: 'Ana', daily_rate: 100 });
    const payment = { client_payment_id: 'pago-404-0001', from: DAY, to: DAY, days: 1, source: 'fuera', method: 'efectivo', amount: 100 };
    for (const id of [999999, ajena.body.id]) {
      const body = { name: 'Ana', daily_rate: 100 };
      assert.equal((await ctx.api('PUT', `/api/accounting/workers/${id}`, { token: a.token, body })).status, 404);
      assert.equal((await ctx.api('DELETE', `/api/accounting/workers/${id}`, { token: a.token })).status, 404);
      assert.equal((await preview(a.token, id, `from=${DAY}&to=${DAY}`)).status, 404);
      assert.equal((await pay(a.token, id, payment)).status, 404);
    }
  });

  await t.test('cajero: días sugeridos y porcentaje solo de sus propias ventas', async () => {
    const a = await shop();
    const otro = await createCashier(ctx.api, a.token, { email: `otro-${a.s}@test.local` });
    await a.sell(a.cashier.token, 100);
    await a.sell(a.cashier.token, 200);
    await a.sell(a.cashier.token, 700, '2026-11-09'); // otro día: fuera del rango
    await a.sell(a.token, 500); // del dueño: no cuenta
    await a.sell(otro.token, 900); // de otro cajero: no cuenta

    const juan = await hire(a.token, { name: 'Juan', account_id: a.cashier.id, daily_rate: 500, percent: 10 });
    assert.equal(juan.status, 201);

    const res = await preview(a.token, juan.body.id, `from=${DAY}&to=${DAY}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.sales_total, 300);
    assert.equal(res.body.sales_count, 2);
    assert.equal(res.body.suggested_days, 1);
    assert.equal(res.body.days, 1, 'por defecto, los días sugeridos');
    assert.equal(res.body.fixed_amount, 500);
    assert.equal(res.body.percent_amount, 30);
    assert.equal(res.body.amount, 530);

    // Rango de dos días (el segundo sin ventas): los días escritos a mano cuentan aunque no haya ventas.
    const dos = await preview(a.token, juan.body.id, `from=${DAY}&to=2026-11-11&days=2`);
    assert.equal(dos.status, 200, JSON.stringify(dos.body));
    assert.equal(dos.body.suggested_days, 1);
    assert.equal(dos.body.amount, 1030);
    assert.equal((await preview(a.token, juan.body.id, `from=${DAY}&to=${DAY}&days=2`)).status, 400);
  });

  await t.test('trabajador normal: los días los escribe el dueño', async () => {
    const a = await shop();
    const pedro = await hire(a.token, { name: 'Pedro', daily_rate: 200 });
    const sin = await preview(a.token, pedro.body.id, `from=2026-11-06&to=${DAY}`);
    assert.equal(sin.status, 200);
    assert.equal(sin.body.suggested_days, 0);
    assert.equal(sin.body.days, 0);
    assert.equal(sin.body.sales_count, 0);
    assert.equal(sin.body.amount, 0);

    const tres = await preview(a.token, pedro.body.id, `from=2026-11-06&to=${DAY}&days=3`);
    assert.equal(tres.body.amount, 600);
    const seis = await preview(a.token, pedro.body.id, `from=2026-11-06&to=${DAY}&days=6`);
    assert.equal(seis.status, 400, 'más días que los del rango');
  });

  await t.test('preview: fechas y días inválidos', async () => {
    const a = await shop();
    const ana = await hire(a.token, { name: 'Ana', daily_rate: 100 });
    const cases = [
      [`from=${DAY}&to=2026-11-01`, 400, /anterior/],
      ['from=abc&to=2026-11-10', 400, /Fechas inválidas/],
      ['from=2026-11-10&to=2099-01-01', 400, /futura/],
      ['from=2025-01-01&to=2026-01-05', 400, /366/],
      [`from=${DAY}&to=${DAY}&days=2`, 400],
      [`from=${DAY}&to=${DAY}&days=-1`, 400],
      [`from=${DAY}&to=${DAY}&days=abc`, 400],
    ];
    for (const [qs, status, msg] of cases) {
      const res = await preview(a.token, ana.body.id, qs);
      assert.equal(res.status, status, qs);
      if (msg) assert.match(res.body.error, msg, qs);
    }
  });

  await t.test('pago desde la caja: movimiento, totales una sola vez, idempotencia y solape', async () => {
    const a = await shop();
    await a.sell(a.cashier.token, 100);
    await a.sell(a.cashier.token, 200);
    const juan = await hire(a.token, { name: 'Juan', account_id: a.cashier.id, daily_rate: 500, percent: 10 });
    const body = { client_payment_id: a.pid(1), from: DAY, to: DAY, days: 1, source: 'caja', method: 'efectivo', amount: 530 };

    const created = await pay(a.token, juan.body.id, body);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.amount, 530);
    assert.equal(created.body.movement_client_id, `sal-${a.pid(1)}`);

    const [mov] = (await ctx.db.execute({
      sql: 'SELECT kind, category, amount, note FROM cash_withdrawals WHERE client_withdrawal_id = ?',
      args: [`sal-${a.pid(1)}`],
    })).rows;
    assert.equal(mov.kind, 'negocio');
    assert.equal(mov.category, 'salarios');
    assert.equal(mov.amount, 530);
    assert.equal(mov.note, `Salario Juan (${DAY} a ${DAY})`);

    // El pago sale de la caja como gasto del negocio: cuenta una sola vez en el resultado.
    const mes = businessCurrentMonth();
    const sum = await ctx.api('GET', `/api/accounting/summary?month=${mes}`, { token: a.token });
    assert.equal(sum.body.totals.expenses_cup, 530);
    assert.equal(sum.body.totals.category_totals.salarios.cup, 530);
    assert.equal(sum.body.totals.result_cup, Math.round((sum.body.totals.profit - 530) * 100) / 100);

    // Reintento del mismo pago: 200 con lo ya guardado, sin segundo movimiento.
    const again = await pay(a.token, juan.body.id, body);
    assert.equal(again.status, 200);
    assert.equal(again.body.idempotent_replay, true);
    assert.equal(again.body.id, created.body.id);
    const [{ n: movs }] = (await ctx.db.execute({
      sql: 'SELECT COUNT(*) AS n FROM cash_withdrawals WHERE client_withdrawal_id = ?',
      args: [`sal-${a.pid(1)}`],
    })).rows;
    assert.equal(movs, 1);

    // El mismo rango con otro pago: choca con el período ya pagado.
    const solapa = await pay(a.token, juan.body.id, { ...body, client_payment_id: a.pid(2) });
    assert.equal(solapa.status, 409);
    assert.equal(solapa.body.code, 'PERIOD_PAID');
    const prev = await preview(a.token, juan.body.id, `from=${DAY}&to=${DAY}`);
    assert.equal(prev.status, 409);
    assert.equal(prev.body.code, 'PERIOD_PAID');

    const yaPagado = await preview(a.token, juan.body.id, `to=${DAY}`);
    assert.equal(yaPagado.status, 400);
    assert.equal(yaPagado.body.error, `Ya está pagado hasta ${DAY}`);
    const siguiente = await preview(a.token, juan.body.id, '');
    assert.equal(siguiente.status, 200);
    assert.equal(siguiente.body.from, '2026-11-11', 'desde = el día después de lo pagado');

    const lista = await ctx.api('GET', '/api/accounting/workers', { token: a.token });
    assert.equal(lista.body[0].last_period_end, DAY);
    assert.equal(lista.body[0].account_email, `cajero-${a.s}@test.local`);
  });

  await t.test('pago desde la caja: reclasificar la extracción la saca de la categoría', async () => {
    const a = await shop();
    await a.sell(a.cashier.token, 100);
    const juan = await hire(a.token, { name: 'Juan', account_id: a.cashier.id, daily_rate: 500, percent: 10 });
    const paid = await pay(a.token, juan.body.id, {
      client_payment_id: a.pid(1), from: DAY, to: DAY, days: 1, source: 'caja', method: 'efectivo', amount: 510,
    });
    assert.equal(paid.status, 201, JSON.stringify(paid.body));

    const mes = businessCurrentMonth();
    const antes = await ctx.api('GET', `/api/accounting/summary?month=${mes}`, { token: a.token });
    assert.equal(antes.body.totals.category_totals.salarios.cup, 510);

    const patch = await ctx.api('PATCH', `/api/cash-withdrawals/sal-${a.pid(1)}/kind`, { token: a.token, body: { kind: 'personal' } });
    assert.equal(patch.status, 200);
    const despues = await ctx.api('GET', `/api/accounting/summary?month=${mes}`, { token: a.token });
    assert.equal(despues.body.totals.category_totals.salarios, undefined);
  });

  await t.test('anular el movimiento libera el período; pago desde fuera y gasto anulado', async () => {
    const a = await shop();
    await a.sell(a.cashier.token, 100);
    const juan = await hire(a.token, { name: 'Juan', account_id: a.cashier.id, daily_rate: 500, percent: 10 });
    const paid = await pay(a.token, juan.body.id, {
      client_payment_id: a.pid(1), from: DAY, to: DAY, days: 1, source: 'caja', method: 'efectivo', amount: 510,
    });
    assert.equal(paid.status, 201);

    const anulada = await ctx.api('POST', `/api/cash-withdrawals/sal-${a.pid(1)}/void`, { token: a.token });
    assert.equal(anulada.status, 200);

    const pagos = await ctx.api('GET', '/api/accounting/workers/payments', { token: a.token });
    const mio = pagos.body.find((p) => p.client_payment_id === a.pid(1));
    assert.equal(mio.worker_name, 'Juan');
    assert.ok(mio.voided_at, 'el pago figura como anulado');

    const libre = await preview(a.token, juan.body.id, `from=${DAY}&to=${DAY}`);
    assert.equal(libre.status, 200, 'anulado: ya no bloquea el período');
    assert.equal(libre.body.amount, 510);

    const sinPagos = await ctx.api('GET', '/api/accounting/workers', { token: a.token });
    assert.equal(sinPagos.body[0].last_period_end, null);

    const fuera = await pay(a.token, juan.body.id, {
      client_payment_id: a.pid(2), from: DAY, to: DAY, days: 1, source: 'fuera', method: 'transferencia', amount: 510,
    });
    assert.equal(fuera.status, 201, JSON.stringify(fuera.body));

    const [gasto] = (await ctx.db.execute({
      sql: 'SELECT category, method, concept FROM expenses WHERE client_expense_id = ?',
      args: [`sal-${a.pid(2)}`],
    })).rows;
    assert.equal(gasto.category, 'salarios');
    assert.equal(gasto.method, 'transferencia');
    assert.equal(gasto.concept, `Salario Juan (${DAY} a ${DAY})`);

    const mes = businessCurrentMonth();
    const conGasto = await ctx.api('GET', `/api/accounting/summary?month=${mes}`, { token: a.token });
    assert.equal(conGasto.body.totals.category_totals.salarios.cup, 510);
    assert.equal(conGasto.body.totals.expenses_cup, 510);

    const voidExp = await ctx.api('POST', `/api/accounting/expenses/sal-${a.pid(2)}/void`, { token: a.token });
    assert.equal(voidExp.status, 200);
    const sinGasto = await ctx.api('GET', `/api/accounting/summary?month=${mes}`, { token: a.token });
    assert.equal(sinGasto.body.totals.category_totals.salarios, undefined);
    assert.equal(sinGasto.body.totals.expenses_cup, 0);
  });

  await t.test('AMOUNT_CHANGED: si cambian las ventas, no se paga con cifras viejas', async () => {
    const a = await shop();
    await a.sell(a.cashier.token, 100, '2026-11-11');
    const ana = await hire(a.token, { name: 'Ana', account_id: a.cashier.id, daily_rate: 0, percent: 10 });
    const range = 'from=2026-11-11&to=2026-11-11';
    const antes = await preview(a.token, ana.body.id, range);
    assert.equal(antes.body.amount, 10);

    await a.sell(a.cashier.token, 100, '2026-11-11');
    const viejo = await pay(a.token, ana.body.id, {
      client_payment_id: a.pid(1), from: '2026-11-11', to: '2026-11-11', days: 1, source: 'fuera', method: 'efectivo', amount: 10,
    });
    assert.equal(viejo.status, 409);
    assert.equal(viejo.body.code, 'AMOUNT_CHANGED');
    const [{ n: pagos }] = (await ctx.db.execute({
      sql: 'SELECT COUNT(*) AS n FROM salary_payments WHERE client_payment_id = ?',
      args: [a.pid(1)],
    })).rows;
    assert.equal(pagos, 0, 'un rechazo no deja nada guardado');

    const nuevo = await pay(a.token, ana.body.id, {
      client_payment_id: a.pid(2), from: '2026-11-11', to: '2026-11-11', days: 1, source: 'fuera', method: 'efectivo', amount: 20,
    });
    assert.equal(nuevo.status, 201, JSON.stringify(nuevo.body));
  });

  await t.test('validación del pago', async () => {
    const a = await shop();
    const ana = await hire(a.token, { name: 'Ana', daily_rate: 100 });
    const base = { client_payment_id: a.pid(1), from: DAY, to: DAY, days: 1, source: 'fuera', method: 'efectivo', amount: 100 };
    const invalid = [
      { ...base, client_payment_id: 'abc' },
      { ...base, from: undefined },
      { ...base, days: '' },
      { ...base, source: 'banco' },
      { ...base, method: 'USD' },
      { ...base, amount: 0 },
    ];
    for (const body of invalid) {
      const res = await pay(a.token, ana.body.id, body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  await t.test('editar y quitar: el enlace a un cajero borrado se puede dejar, uno nuevo no', async () => {
    const a = await shop();
    const borrado = await createCashier(ctx.api, a.token, { email: `borrado-${a.s}@test.local` });
    const nuevo = await createCashier(ctx.api, a.token, { email: `nuevo-${a.s}@test.local` });
    const ana = await hire(a.token, { name: 'Ana', account_id: borrado.id, percent: 5 });
    await ctx.db.execute({ sql: 'DELETE FROM users WHERE id = ?', args: [borrado.id] });

    const lista = await ctx.api('GET', '/api/accounting/workers', { token: a.token });
    assert.equal(lista.body[0].account_email, null, 'cajero eliminado: sin email');

    const igual = await ctx.api('PUT', `/api/accounting/workers/${ana.body.id}`, {
      token: a.token, body: { name: 'Ana M', account_id: borrado.id, percent: 5 },
    });
    assert.equal(igual.status, 200, 'mismo enlace roto: se permite');

    const cambio = await ctx.api('PUT', `/api/accounting/workers/${ana.body.id}`, {
      token: a.token, body: { name: 'Ana M', account_id: nuevo.id, percent: 5 },
    });
    assert.equal(cambio.status, 200);
    assert.equal(cambio.body.account_id, nuevo.id);

    const vuelta = await ctx.api('PUT', `/api/accounting/workers/${ana.body.id}`, {
      token: a.token, body: { name: 'Ana M', account_id: borrado.id, percent: 5 },
    });
    assert.equal(vuelta.status, 400, 'un cajero borrado no se puede enlazar de nuevo');
  });

  await t.test('plan Basic y cajero: sin acceso', async () => {
    const s = suffix();
    const basic = await ctx.api('POST', '/api/auth/register', {
      body: { email: `basic-${s}@test.local`, password: 'test1234', store_name: 'Tienda Basica' },
    });
    const res = await ctx.api('GET', '/api/accounting/workers', { token: basic.body.token });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'PLAN_REQUIRED');

    const a = await shop();
    const cajero = await ctx.api('GET', '/api/accounting/workers', { token: a.cashier.token });
    assert.equal(cajero.status, 403);
  });
});
