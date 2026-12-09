const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { startTestServer, registerUser, createProduct, createCashier } = require('./helpers');

/**
 * El arqueo de caja es la función que le da sentido comercial al POS frente al
 * dueño: contesta "¿está todo el dinero que debería estar?". Estos tests cubren
 * las garantías de las que depende esa respuesta:
 *
 *   1. El monto esperado NO llega al navegador antes de que el cajero declare
 *      (si se filtrara, el conteo a ciegas dejaría de serlo).
 *   2. Solo el efectivo cuenta; las transferencias no están en la gaveta.
 *   3. Los cierres son contiguos: ningún tramo de ventas se cuenta dos veces.
 *   4. Un doble toque en "Cerrar caja" no produce dos arqueos.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const venta = (api, token, { productId, quantity = 1, unit_price = 100, payment_method = 'efectivo' }) =>
  api('POST', '/api/sales', {
    token,
    body: { items: [{ product_id: productId, quantity, unit_price }], payment_method },
  });

const crearCajeroToken = async (api, tokenDueño) => {
  const email = `cj${Date.now()}${Math.floor(Math.random() * 1e6)}@test.local`;
  await api('POST', '/api/auth/cashiers', { token: tokenDueño, body: { email, password: 'cajero1234' } });
  return (await api('POST', '/api/auth/login', { body: { email, password: 'cajero1234' } })).body.token;
};

test('cierre de caja', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  await t.test('GET /current no revela el efectivo esperado', async () => {
    const token = await registerUser(ctx.api);
    const productId = await createProduct(ctx.api, token, { name: 'Ron', stock: 20 });

    await venta(ctx.api, token, { productId, quantity: 4, unit_price: 500 });

    const res = await ctx.api('GET', '/api/cash-closes/current', { token });
    assert.equal(res.status, 200);

    // Guarda explícita: el día que alguien agregue expected_cash aquí "para
    // mostrarlo más cómodo", este test tiene que fallar. Sin esto, cualquiera
    // puede leer el total en la pestaña de red antes de declarar lo contado.
    assert.deepEqual(
      Object.keys(res.body).sort(),
      ['has_sales', 'is_first_close', 'opened_at'],
      'el período abierto solo puede describir CUÁNDO empieza, nunca CUÁNTO se espera'
    );

    const serializado = JSON.stringify(res.body);
    assert.ok(!serializado.includes('2000'), 'el total de las ventas no puede aparecer en la respuesta');
  });

  await t.test('el esperado suma fondo + efectivo, y deja fuera las transferencias', async () => {
    const token = await registerUser(ctx.api);
    const productId = await createProduct(ctx.api, token, { name: 'Cerveza', stock: 50 });

    await venta(ctx.api, token, { productId, quantity: 5, unit_price: 100, payment_method: 'efectivo' });
    await venta(ctx.api, token, { productId, quantity: 3, unit_price: 100, payment_method: 'transferencia' });

    const res = await ctx.api('POST', '/api/cash-closes', {
      token,
      body: { opening_float: 1000, counted_cash: 1500 },
    });

    assert.equal(res.status, 201);
    assert.equal(Number(res.body.expected_cash), 1500, 'fondo 1000 + 500 en efectivo');
    assert.equal(Number(res.body.expected_transfer), 300, 'las transferencias se registran aparte');
    assert.equal(Number(res.body.difference), 0, 'la caja cuadra');
    assert.equal(Number(res.body.sales_count), 2);
  });

  await t.test('detecta un faltante y un sobrante', async () => {
    const tokenFalta = await registerUser(ctx.api);
    const p1 = await createProduct(ctx.api, tokenFalta, { name: 'Pan', stock: 20 });
    await venta(ctx.api, tokenFalta, { productId: p1, quantity: 10, unit_price: 100 });

    const falta = await ctx.api('POST', '/api/cash-closes', {
      token: tokenFalta,
      body: { counted_cash: 700 },   // deberían ser 1000
    });
    assert.equal(Number(falta.body.expected_cash), 1000);
    assert.equal(Number(falta.body.difference), -300, 'faltan 300 pesos');

    const tokenSobra = await registerUser(ctx.api);
    const p2 = await createProduct(ctx.api, tokenSobra, { name: 'Sal', stock: 20 });
    await venta(ctx.api, tokenSobra, { productId: p2, quantity: 2, unit_price: 100 });

    const sobra = await ctx.api('POST', '/api/cash-closes', {
      token: tokenSobra,
      body: { counted_cash: 250 },   // deberían ser 200
    });
    assert.equal(Number(sobra.body.difference), 50, 'sobran 50 pesos');
  });

  await t.test('el segundo cierre no vuelve a contar las ventas del primero', async () => {
    const token = await registerUser(ctx.api);
    const productId = await createProduct(ctx.api, token, { name: 'Aceite', stock: 50 });

    // Dos ventas sueltas, no una de dos unidades: sales_count cuenta ventas.
    await venta(ctx.api, token, { productId, unit_price: 100 });
    await venta(ctx.api, token, { productId, unit_price: 100 });
    const primero = await ctx.api('POST', '/api/cash-closes', {
      token,
      body: { counted_cash: 200 },
    });
    assert.equal(Number(primero.body.expected_cash), 200);
    assert.equal(Number(primero.body.sales_count), 2);

    // created_at y closed_at tienen resolución de un segundo, y la frontera del
    // período es estricta (created_at > corte anterior). Esperamos algo más de
    // un segundo para que esta venta caiga inequívocamente en el período nuevo.
    // En producción la dirección del redondeo es la segura: una venta hecha en
    // el mismo segundo del cierre se cuenta en el período siguiente, nunca dos veces.
    await sleep(1100);

    await venta(ctx.api, token, { productId, unit_price: 100 });
    await venta(ctx.api, token, { productId, unit_price: 100 });
    await venta(ctx.api, token, { productId, unit_price: 100 });
    const segundo = await ctx.api('POST', '/api/cash-closes', {
      token,
      body: { counted_cash: 300 },
    });

    assert.equal(Number(segundo.body.expected_cash), 300, 'solo las ventas posteriores al primer cierre');
    assert.equal(Number(segundo.body.sales_count), 3);
    assert.equal(Number(segundo.body.difference), 0);
    assert.equal(segundo.body.opened_at, primero.body.closed_at, 'el período arranca donde cerró el anterior');
  });

  await t.test('un doble toque con el mismo client_close_id deja un solo cierre', async () => {
    const token = await registerUser(ctx.api);
    const productId = await createProduct(ctx.api, token, { name: 'Café', stock: 20 });
    await venta(ctx.api, token, { productId, quantity: 5, unit_price: 100 });

    const clientCloseId = randomUUID();
    const cerrar = () =>
      ctx.api('POST', '/api/cash-closes', {
        token,
        body: { client_close_id: clientCloseId, counted_cash: 500 },
      });

    const [a, b] = await Promise.all([cerrar(), cerrar()]);

    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 201], 'uno crea el cierre y el otro recibe la réplica');
    assert.equal(a.body.id, b.body.id, 'ambas respuestas describen el mismo cierre');

    const filas = await ctx.db.execute({
      sql: 'SELECT COUNT(*) AS n FROM cash_closes WHERE client_close_id = ?',
      args: [clientCloseId],
    });
    assert.equal(Number(filas.rows[0].n), 1, 'solo puede existir una fila para ese client_close_id');
  });

  await t.test('un client_close_id usado por otro cajero no revela ni reusa el cierre', async () => {
    const owner = await registerUser(ctx.api);
    const { token: cashierA } = await createCashier(ctx.api, owner);
    const { token: cashierB } = await createCashier(ctx.api, owner);
    const first = await ctx.api('POST', '/api/cash-closes', {
      token: cashierA, body: { client_close_id: 'close-replay-cross-account', register_id: 'web', counted_cash: 0 },
    });
    assert.equal(first.status, 201);
    const replay = await ctx.api('POST', '/api/cash-closes', {
      token: cashierB, body: { client_close_id: 'close-replay-cross-account', register_id: 'web', counted_cash: 900 },
    });
    assert.equal(replay.status, 409);
    assert.match(replay.body.error, /otra caja o cuenta/);
  });

  await t.test('los cierres de una tienda no se ven ni afectan a otra', async () => {
    const tokenA = await registerUser(ctx.api);
    const tokenB = await registerUser(ctx.api);
    const productoA = await createProduct(ctx.api, tokenA, { name: 'Azúcar', stock: 20 });
    const productoB = await createProduct(ctx.api, tokenB, { name: 'Azúcar', stock: 20 });

    await venta(ctx.api, tokenA, { productId: productoA, quantity: 7, unit_price: 100 });
    await venta(ctx.api, tokenB, { productId: productoB, quantity: 2, unit_price: 100 });

    const cierreA = await ctx.api('POST', '/api/cash-closes', { token: tokenA, body: { counted_cash: 700 } });
    assert.equal(Number(cierreA.body.expected_cash), 700, 'A solo cuenta sus propias ventas');

    // El cierre de A no debe consumir el período de B.
    const cierreB = await ctx.api('POST', '/api/cash-closes', { token: tokenB, body: { counted_cash: 200 } });
    assert.equal(Number(cierreB.body.expected_cash), 200, 'B conserva sus ventas sin contar');

    const listaB = await ctx.api('GET', '/api/cash-closes', { token: tokenB });
    assert.equal(listaB.body.length, 1, 'B solo ve su propio cierre');
    assert.equal(listaB.body[0].id, cierreB.body.id);
  });

  await t.test('un cierre que llega del escritorio se calcula sobre las ventas que él señala', async () => {
    const ctx2 = await startTestServer();
    const dueño = await registerUser(ctx2.api);
    const productId = await createProduct(ctx2.api, dueño, { name: 'Ron', stock: 50, sale_price: 100 });
    // Un cajero cierra solo lo suyo; la cuenta principal cierra toda la tienda.
    const token = await crearCajeroToken(ctx2.api, dueño);

    // Tres ventas ya sincronizadas. El escritorio cerró la caja cuando solo
    // existían las dos primeras; la tercera es de después del corte.
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const clientSaleId = randomUUID();
      await ctx2.api('POST', '/api/sales', {
        token,
        body: {
          items: [{ product_id: productId, quantity: 1, unit_price: 100 }],
          payment_method: 'efectivo',
          client_sale_id: clientSaleId,
        },
      });
      ids.push(clientSaleId);
    }

    const cierre = await ctx2.api('POST', '/api/cash-closes', {
      token,
      body: {
        client_close_id: randomUUID(),
        counted_cash: 200,
        client_sale_ids: ids.slice(0, 2),
      },
    });

    assert.equal(cierre.status, 201);
    assert.equal(Number(cierre.body.expected_cash), 200, 'solo las dos ventas señaladas, no la tercera');
    assert.equal(Number(cierre.body.sales_count), 2);
    assert.equal(Number(cierre.body.difference), 0);

    await ctx2.close();
  });

  await t.test('el servidor ignora un expected_cash mandado por el cliente', async () => {
    const ctx2 = await startTestServer();
    const token = await registerUser(ctx2.api);
    const productId = await createProduct(ctx2.api, token, { name: 'Café', stock: 20, sale_price: 100 });

    await ctx2.api('POST', '/api/sales', {
      token,
      body: { items: [{ product_id: productId, quantity: 3, unit_price: 100 }], payment_method: 'efectivo' },
    });

    // Si el servidor tomara estos valores como dato, bastaría con mandar
    // contado y esperado iguales para que la caja cuadre siempre — y el conteo
    // a ciegas dejaría de significar nada.
    const cierre = await ctx2.api('POST', '/api/cash-closes', {
      token,
      body: { counted_cash: 50, expected_cash: 50, difference: 0 },
    });

    assert.equal(Number(cierre.body.expected_cash), 300, 'lo recalcula el servidor');
    assert.equal(Number(cierre.body.difference), -250, 'el faltante aparece igual');

    await ctx2.close();
  });

  await t.test('rechaza un efectivo contado inválido', async () => {
    const token = await registerUser(ctx.api);

    const negativo = await ctx.api('POST', '/api/cash-closes', { token, body: { counted_cash: -50 } });
    assert.equal(negativo.status, 400);

    const noNumero = await ctx.api('POST', '/api/cash-closes', { token, body: { counted_cash: 'mucho' } });
    assert.equal(noNumero.status, 400);
  });

  await t.test('la cuenta principal que cierra desde el escritorio suma también las ventas abiertas de otros aparatos, sin duplicar las suyas', async () => {
    const token = await registerUser(ctx.api);
    const productId = await createProduct(ctx.api, token, { name: 'Ron', stock: 20 });
    const propia = randomUUID();
    await ctx.api('POST', '/api/sales', {
      token,
      body: { client_sale_id: propia, items: [{ product_id: productId, quantity: 1, unit_price: 500 }], payment_method: 'efectivo' },
    });
    await venta(ctx.api, token, { productId, quantity: 1, unit_price: 200 }); // "teléfono"

    const res = await ctx.api('POST', '/api/cash-closes', {
      token,
      body: { client_close_id: randomUUID(), register_id: 'desk-x', client_sale_ids: [propia], counted_cash: 700 },
    });
    assert.equal(res.status, 201);
    assert.equal(Number(res.body.sales_count), 2);
    assert.equal(Number(res.body.expected_cash), 700);
  });

  await t.test('received_at y actividad del día', async (t) => {
    const token = await registerUser(ctx.api);
    const productId = await createProduct(ctx.api, token, { name: 'Pan', stock: 20 });
    await venta(ctx.api, token, { productId, quantity: 1, unit_price: 100 });
    await ctx.api('POST', '/api/sales', { token, body: { register_id: 'web', items: [{ product_id: productId, quantity: 2, unit_price: 100 }] } });
    const ev = { kind: 'cart_remove', product_name: 'Pan', amount: 100, register_id: 'web' };
    assert.equal((await ctx.api('POST', '/api/events', { token, body: { events: [{ ...ev, client_event_id: 'e1' }] } })).status, 200);

    const close = await ctx.api('POST', '/api/cash-closes', { token, body: { counted_cash: 200, register_id: 'web' } });
    assert.equal(close.status, 201);
    const stored = (await ctx.db.execute({ sql: "SELECT (julianday('now') - julianday(received_at)) * 86400 AS age FROM cash_closes WHERE id = ?", args: [close.body.id] })).rows[0];
    assert.ok(stored.age >= 0 && stored.age < 30, 'el cierre guarda received_at');

    await t.test('dueño: 200 con la forma completa', async () => {
      const res = await ctx.api('GET', `/api/cash-closes/${close.body.id}/activity`, { token });
      assert.equal(res.status, 200);
      assert.deepEqual(Object.keys(res.body).sort(), ['bigSales', 'cart', 'corrections', 'endLoad', 'gaps', 'hourly', 'late', 'cart'].sort().filter((k, i, a) => a.indexOf(k) === i));
      assert.equal(res.body.bigSales.length, 2, 'la caja web también cubre las ventas sin caja');
      assert.equal(res.body.cart.removed_lines, 1);
      assert.equal(res.body.late.count, 0);
    });

    await t.test('cajero: 403', async () => {
      const { token: cajero } = await createCashier(ctx.api, token);
      assert.equal((await ctx.api('GET', `/api/cash-closes/${close.body.id}/activity`, { token: cajero })).status, 403);
    });

    await t.test('cierre de otra tienda o inexistente: 404', async () => {
      const otra = await registerUser(ctx.api);
      assert.equal((await ctx.api('GET', `/api/cash-closes/${close.body.id}/activity`, { token: otra })).status, 404);
      assert.equal((await ctx.api('GET', '/api/cash-closes/999999/activity', { token })).status, 404);
    });
  });
});
