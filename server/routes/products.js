const express = require('express');
const router = express.Router();
const { getDb } = require('../db/database');
const { asyncHandler } = require('../lib/asyncHandler');
const { withOperation } = require('../lib/clientOperations');
const { requireOwner } = require('../middleware/auth');
const { describeAccount } = require('../lib/account');
const { stockChangeStatement } = require('../lib/stockLog');
const { parseUnit, validQuantity, trackStockFor, roundQty, parsePack, parseBarcode, barcodeOwner } = require('../lib/units');
const { dailyStock } = require('../lib/dailyStock');
const { parseReceivedOn, recountedSince } = require('../lib/backdatedEntry');

// Leer el catálogo lo necesita cualquiera que cobre: es la pantalla del POS.
//
// DAR DE ALTA un producto nuevo también lo puede hacer un empleado: muchos
// dueños delegan la carga de la mercancía que llega. Lo que queda para el
// dueño es editar otros datos y borrar productos; el cajero puede cambiar
// únicamente el precio de venta de los que ya existen.
router.get('/', asyncHandler(async (req, res) => {
  const result = await getDb().execute({
    sql: 'SELECT * FROM products WHERE user_id = ? ORDER BY name ASC',
    args: [req.userId],
  });
  res.json(result.rows);
}));

// Historial de mercancía añadida al stock: solo el dueño, porque es el que
// revisa que nadie infle el inventario.
router.get('/stock-entries', requireOwner, asyncHandler(async (req, res) => {
  const result = await getDb().execute({
    sql: "SELECT * FROM stock_entries WHERE user_id = ? AND kind != 'entrada_anulada' ORDER BY created_at DESC, id DESC LIMIT 200",
    args: [req.userId],
  });
  res.json(result.rows);
}));

/**
 * Anula una entrada de mercancía (no la borra de la base: la fila queda como 'entrada_anulada' y el descuento
 * queda auditado como una corrección).
 *
 *  - Si el producto ya no existe, solo se anula la entrada: no hay stock que dejar coherente.
 *  - Si el stock actual es menor que la entrada (parte ya se vendió) responde 409 con `code: 'insufficient_stock'`,
 *    el stock actual y la cantidad de la entrada, para que la pantalla pregunte. Si el dueño confirma
 *    (`allow_shortfall: true`) se anula igual y el stock queda en CERO, nunca negativo; la corrección anotada
 *    descuenta solo lo que había y dice cuántas unidades faltaban.
 *  - Las correcciones y las anulaciones de venta no se pueden borrar: son la auditoría de otra operación.
 */
router.delete('/stock-entries/:id', requireOwner, asyncHandler(async (req, res) => {
  const db = getDb();
  const account = await describeAccount(db, req);
  const allowShortfall = req.body?.allow_shortfall === true;
  const tx = await db.transaction('write');
  try {
    const entry = (await tx.execute({
      sql: 'SELECT * FROM stock_entries WHERE id = ? AND user_id = ?',
      args: [req.params.id, req.userId],
    })).rows[0];
    if (!entry || entry.kind === 'entrada_anulada') {
      await tx.rollback();
      return res.status(404).json({ error: 'Entrada no encontrada' });
    }
    const quantity = Number(entry.quantity);
    if (!['entrada', 'nuevo', 'importacion'].includes(entry.kind) || quantity <= 0 || roundQty(Number(entry.stock_after) - Number(entry.stock_before)) !== roundQty(quantity)) {
      await tx.rollback();
      return res.status(400).json({ error: 'Solo se pueden borrar entradas de mercancía' });
    }
    const product = entry.product_id == null ? null : (await tx.execute({
      sql: 'SELECT * FROM products WHERE id = ? AND user_id = ?',
      args: [entry.product_id, req.userId],
    })).rows[0];
    if (!product) {
      // El producto se borró: la entrada queda huérfana y no hay stock que descontar.
      await tx.execute({ sql: "UPDATE stock_entries SET kind = 'entrada_anulada' WHERE id = ? AND user_id = ?", args: [entry.id, req.userId] });
      await tx.commit();
      return res.json({ ok: true, orphan: true });
    }
    if (Number(product.track_stock) !== 1) {
      await tx.rollback();
      return res.status(409).json({ error: 'Este producto ya no lleva control de stock', code: 'not_tracked' });
    }
    const current = Number(product.stock);
    const shortfall = roundQty(Math.max(0, quantity - current));
    if (shortfall > 0 && !allowShortfall) {
      await tx.rollback();
      return res.status(409).json({
        error: 'El producto no tiene stock suficiente para descontar esta entrada',
        code: 'insufficient_stock', current_stock: current, entry_quantity: quantity, shortfall,
      });
    }
    const after = roundQty(Math.max(0, current - quantity));
    const reason = shortfall > 0
      ? `Entrada #${entry.id} anulada (faltaban ${shortfall} por descontar: ya se habían vendido o ajustado)`
      : `Entrada #${entry.id} anulada`;
    await tx.execute({ sql: 'UPDATE products SET stock = ? WHERE id = ? AND user_id = ?', args: [after, product.id, req.userId] });
    await tx.execute({ sql: "UPDATE stock_entries SET kind = 'entrada_anulada' WHERE id = ? AND user_id = ?", args: [entry.id, req.userId] });
    await tx.execute(stockChangeStatement({ userId: req.userId, product, before: product.stock, after, account, kind: 'correccion', reason, receivedOn: entry.received_on }));
    await tx.commit();
    res.json(shortfall > 0 ? { ok: true, adjusted: true, deducted: roundQty(current - after), shortfall } : { ok: true });
  } catch (error) { await tx.rollback().catch(() => {}); throw error; }
}));

router.get('/day-stock', requireOwner, asyncHandler(async (req, res) => {
  const tx = await getDb().transaction('read');
  try {
    const result = await dailyStock(tx, req.userId);
    await tx.commit();
    res.json(result);
  } catch (error) { await tx.rollback().catch(() => {}); throw error; }
}));

/**
 * Alta de un producto. Si ya existe uno con el mismo nombre —sin distinguir
 * mayúsculas, acentos ni espacios, igual que la importación— NO se crea otro:
 * se devuelve el existente con `merged: true` y sin tocar su precio ni su stock.
 *
 * Eso cubre tres casos reales:
 *   - la cajera, sin internet, crea "arroz (1 lb)" que el dueño ya había cargado;
 *   - la caja reintenta un alta cuya respuesta se perdió (sin id de
 *     idempotencia, antes eso creaba un duplicado en el servidor);
 *   - un empleado que intentara "cambiar" un precio creando el producto de nuevo.
 * El precio y el stock del existente mandan: lo decidido para el negocio es que
 * gane lo que ya cargó el dueño.
 *
 * Límite conocido: dos altas simultáneas con el mismo nombre pueden colarse
 * ambas (la comparación normalizada no se puede expresar como índice UNIQUE en
 * SQLite). En una tienda con una o dos cajas es muy improbable.
 */
router.post('/', asyncHandler(async (req, res) => {
  const name = typeof req.body.name === 'string' ? req.body.name.trim().replace(/\s+/g, ' ') : '';
  const { purchase_price, sale_price, stock } = req.body;
  const unit = parseUnit(req.body.unit);
  if (unit === false) return res.status(400).json({ error: 'La unidad de medida no es válida (kg, g o lb)' });
  const pack = parsePack(req.body, unit) ?? { pack_size: null, pack_price: null };
  if (pack.error) return res.status(400).json({ error: pack.error });
  const barcode = parseBarcode(req.body.barcode);
  if (barcode === false) {
    return res.status(400).json({ error: 'El código de barras no es válido (máximo 64 caracteres)' });
  }
  // Publicar en el catálogo público es del dueño; el empleado da de alta la
  // mercancía pero no decide qué se muestra a los clientes.
  if (req.body.catalog_visible !== undefined && req.role !== 'dueño') {
    return res.status(403).json({ error: 'El cajero no puede publicar en el catálogo de clientes' });
  }
  const rawVisible = req.body.catalog_visible;
  if (rawVisible !== undefined && rawVisible !== null
      && rawVisible !== true && rawVisible !== false
      && rawVisible !== 0 && rawVisible !== 1 && rawVisible !== '0' && rawVisible !== '1') {
    return res.status(400).json({ error: 'El valor de visible en catálogo no es válido' });
  }
  const catalogVisible = rawVisible === true || rawVisible === 1 || rawVisible === '1' ? 1 : 0;

  if (req.body.received_on !== undefined && req.role !== 'dueño') {
    return res.status(403).json({ error: 'Solo el dueño puede poner una fecha anterior' });
  }
  const { receivedOn, error: dateError } = parseReceivedOn(req.body.received_on);
  if (dateError) return res.status(400).json({ error: dateError });

  if (!name || sale_price === undefined || sale_price === null || sale_price === '') {
    return res.status(400).json({ error: 'Nombre y precio de venta son requeridos' });
  }
  const sale = Number(sale_price);
  if (!Number.isFinite(sale) || sale < 0) {
    return res.status(400).json({ error: 'El precio de venta no es válido' });
  }
  const hasPurchase = purchase_price !== undefined && purchase_price !== null && purchase_price !== '';
  const purchase = hasPurchase ? Number(purchase_price) : 0;
  if (!Number.isFinite(purchase) || purchase < 0) {
    return res.status(400).json({ error: 'El precio de compra no es válido' });
  }
  if (stock !== undefined && stock !== null && stock !== '' && !validQuantity(stock, unit)) {
    return res.status(400).json({
      error: unit
        ? 'El stock debe ser un número mayor o igual a 0 (hasta 3 decimales)'
        : 'El stock debe ser un número entero mayor o igual a 0',
    });
  }

  const db = getDb();

  // normalizeName se define más abajo, junto a la importación: misma regla.
  const key = normalizeName(name);
  const existingResult = await db.execute({
    sql: 'SELECT * FROM products WHERE user_id = ?',
    args: [req.userId],
  });
  const existing = existingResult.rows.find((p) => normalizeName(p.name) === key);
  if (existing) {
    // Re-registrar con el escáner: si el producto ya existe por nombre y no
    // tiene código, el escaneado le asigna el suyo. Si el código ya es de otro
    // producto, gana 409 — la interfaz ofrece abrir al dueño del código.
    if (barcode && !existing.barcode) {
      const owner = await barcodeOwner(db, req.userId, barcode, existing.id);
      if (owner) return res.status(409).json({ error: `Ese código de barras ya pertenece al producto «${owner.name}»` });
      await db.execute({
        sql: 'UPDATE products SET barcode = ? WHERE id = ? AND user_id = ?',
        args: [barcode, existing.id, req.userId],
      });
      existing.barcode = barcode;
    }
    return res.status(200).json({ ...existing, merged: true });
  }

  const barcodeOwnerRow = await barcodeOwner(db, req.userId, barcode);
  if (barcodeOwnerRow) {
    return res.status(409).json({ error: `Ese código de barras ya pertenece al producto «${barcodeOwnerRow.name}»` });
  }

  const account = await describeAccount(db, req);
  // Un producto por peso nace SIN control de stock salvo que se pida: lo común
  // en una bodega es pesar y cobrar sin contar las libras que quedan.
  const trackStock = trackStockFor(unit, req.body.track_stock, 0);
  if (receivedOn && !(trackStock && Number(stock) > 0)) {
    return res.status(400).json({ error: 'Para poner una fecha anterior hay que indicar la cantidad que llegó' });
  }
  const insertResult = await db.execute({
    sql: `INSERT INTO products
            (user_id, name, purchase_price, sale_price, stock, unit, track_stock, pack_size, pack_price,
             catalog_visible, barcode, created_by_account_id, created_by_email)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [req.userId, name, purchase, sale, trackStock ? Number(stock) || 0 : 0, unit ?? null, trackStock,
           pack.pack_size, pack.pack_price, catalogVisible, barcode, account.id, account.email],
  });
  const newId = Number(insertResult.lastInsertRowid);
  const result = await db.execute({
    sql: 'SELECT * FROM products WHERE id = ?',
    args: [newId],
  });

  // Log stock entry if product tracks stock and has initial stock > 0
  const storedStock = trackStock ? Number(stock) || 0 : 0;
  if (trackStock && storedStock > 0) {
    const logStatement = stockChangeStatement({
      userId: req.userId,
      product: { id: newId, name },
      before: 0,
      after: storedStock,
      account,
      kind: 'nuevo',
      receivedOn,
    });
    if (logStatement) await db.execute(logStatement);
  }

  res.status(201).json(result.rows[0]);
}));

/**
 * Carga masiva desde una hoja de cálculo (el cliente ya la interpretó y mostró
 * la vista previa; aquí se vuelve a validar todo, porque el cliente no es de
 * fiar).
 *
 * Un producto que ya existe con el mismo nombre —sin distinguir mayúsculas,
 * acentos ni espacios— se ACTUALIZA en vez de duplicarse: así se puede corregir
 * la lista y volver a subirla. Precio de compra y stock vacíos (null) significan
 * "no cambiar" en un producto existente y 0 en uno nuevo.
 *
 * Todo va en un solo db.batch(): una única ida y vuelta a Turso, y o entran
 * todas las filas o ninguna. Con una transacción interactiva serían dos
 * peticiones HTTP por fila, y 300 productos no caben en el tiempo de una función.
 */
const MAX_IMPORT_ROWS = 2000;

const normalizeName = (name) =>
  String(name ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();

const optionalNumber = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
};

router.post('/import', requireOwner, asyncHandler((req, res) => withOperation(req, res, async (db, res) => {
  const { items } = req.body;
  const addStock = req.body.stock_mode === 'sumar';
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'No hay productos para importar' });
  }
  if (items.length > MAX_IMPORT_ROWS) {
    return res.status(400).json({ error: `Máximo ${MAX_IMPORT_ROWS} productos por importación` });
  }

  const errors = [];
  const clean = [];
  const seen = new Set();

  items.forEach((item, index) => {
    const fail = (error) => errors.push({ index, error });
    const name = typeof item?.name === 'string' ? item.name.trim().replace(/\s+/g, ' ') : '';
    if (!name) return fail('Falta el nombre');
    if (name.length > 120) return fail(`"${name.slice(0, 30)}…": nombre demasiado largo`);

    const sale = optionalNumber(item.sale_price);
    if (sale === null || Number.isNaN(sale) || sale < 0) return fail(`"${name}": precio de venta no válido`);

    const purchase = optionalNumber(item.purchase_price);
    if (Number.isNaN(purchase) || (purchase !== null && purchase < 0)) return fail(`"${name}": precio de compra no válido`);

    const stock = optionalNumber(item.stock);
    if (Number.isNaN(stock) || (stock !== null && (!Number.isInteger(stock) || stock < 0))) {
      return fail(`"${name}": el stock tiene que ser un entero mayor o igual a 0`);
    }

    const key = normalizeName(name);
    if (seen.has(key)) return fail(`"${name}": aparece repetido`);
    seen.add(key);

    clean.push({ name, key, sale, purchase, stock });
  });

  if (errors.length > 0) {
    return res.status(400).json({ error: 'Hay filas con errores; no se importó nada', errors });
  }

  const account = await describeAccount(db, req);
  const existingResult = await db.execute({
    sql: 'SELECT id, name, stock, unit, track_stock FROM products WHERE user_id = ?',
    args: [req.userId],
  });
  const existing = new Map();
  for (const row of existingResult.rows) {
    const key = normalizeName(row.name);
    if (!existing.has(key)) existing.set(key, row);
  }

  let created = 0;
  let updated = 0;
  const statements = clean.map((p) => {
    const existingRow = existing.get(p.key);
    if (existingRow !== undefined) {
      updated++;
      const before = Number(existingRow.stock);
      const after = addStock ? before + (p.stock ?? 0) : (p.stock ?? before);

      // Only log if product tracks stock and stock changed
      const shouldTrack = existingRow.unit ? existingRow.track_stock === 1 : true;
      // Sumar es recibir mercancía → 'importacion' (entrada). Reemplazar el
      // stock es un ajuste → 'correccion', que NO cuenta como entrada, igual
      // que un stock puesto a mano. (Las filas históricas ya escritas como
      // 'importacion' se conservan tal cual: no se puede saber a posteriori si
      // fueron suma o reemplazo, y no se inventan datos.)
      const stockLogStmt = shouldTrack && after !== before
        ? stockChangeStatement({
            userId: req.userId,
            product: { id: existingRow.id, name: p.name },
            before,
            after,
            account,
            kind: addStock ? 'importacion' : 'correccion',
            reason: addStock ? null : 'Importación: reemplazo de stock',
          })
        : null;

      return [
        {
          sql: `UPDATE products
                SET name = ?, sale_price = ?,
                    purchase_price = COALESCE(?, purchase_price),
                    stock = ${addStock ? 'stock + COALESCE(?, 0)' : 'COALESCE(?, stock)'}
                WHERE id = ? AND user_id = ?`,
          args: [p.name, p.sale, p.purchase, p.stock, existingRow.id, req.userId],
        },
        ...(stockLogStmt ? [stockLogStmt] : []),
      ];
    }
    created++;

    // For new products, add stock log after the INSERT using a subquery
    const stmts = [
      {
        sql: 'INSERT INTO products (user_id, name, purchase_price, sale_price, stock) VALUES (?, ?, ?, ?, ?)',
        args: [req.userId, p.name, p.purchase ?? 0, p.sale, p.stock ?? 0],
      },
    ];

    if (p.stock > 0) {
      stmts.push({
        sql: `INSERT INTO stock_entries
                (user_id, product_id, product_name, quantity, stock_before, stock_after, account_id, account_email, kind)
              VALUES (?, (SELECT id FROM products WHERE user_id = ? AND name = ? ORDER BY id DESC LIMIT 1), ?, ?, ?, ?, ?, ?, ?)`,
        args: [req.userId, req.userId, p.name, p.name, p.stock, 0, p.stock, account.id, account.email, 'importacion'],
      });
    }

    return stmts;
  }).flat();

  await db.batch(statements, 'write');
  res.json({ created, updated, total: clean.length });
})));

router.put('/:id', asyncHandler(async (req, res) => {
  if (req.role !== 'dueño' && Object.keys(req.body).some((key) => !['sale_price', 'add_stock', 'operation_id'].includes(key))) {
    return res.status(403).json({ error: 'El cajero solo puede cambiar el precio de venta y añadir stock' });
  }
  const operationId = req.body.operation_id;
  if (operationId !== undefined
      && (typeof operationId !== 'string' || operationId.length === 0 || operationId.length > 100)) {
    return res.status(400).json({ error: 'Identificador de operación inválido' });
  }
  if ('sale_price' in req.body && (req.body.sale_price === null || req.body.sale_price === ''
      || !Number.isFinite(Number(req.body.sale_price)) || Number(req.body.sale_price) < 0)) {
    return res.status(400).json({ error: 'El precio de venta no es válido' });
  }
  const parsedUnit = parseUnit(req.body.unit);
  if (parsedUnit === false) return res.status(400).json({ error: 'La unidad de medida no es válida (kg, g o lb)' });
  const barcode = parseBarcode(req.body.barcode);
  if (barcode === false) {
    return res.status(400).json({ error: 'El código de barras no es válido (máximo 64 caracteres)' });
  }

  const db = getDb();
  const account = await describeAccount(db, req);
  const tx = await db.transaction('write');
  try {
    // Recibo y cambio en la misma transacción: si la respuesta se pierde, el
    // reintento devuelve lo que ya se aplicó en vez de sumar el stock dos veces.
    if (operationId) {
      const receipt = (await tx.execute({
        sql: 'SELECT response FROM pwa_product_operations WHERE user_id = ? AND account_id = ? AND operation_id = ?',
        args: [req.userId, req.accountId, operationId],
      })).rows[0];
      if (receipt) {
        await tx.commit();
        return res.json(JSON.parse(receipt.response));
      }
    }

    const existing = (await tx.execute({
      sql: 'SELECT * FROM products WHERE id = ? AND user_id = ?',
      args: [req.params.id, req.userId],
    })).rows[0];
    if (!existing) {
      await tx.rollback();
      return res.status(404).json({ error: 'Producto no encontrado' });
    }

    // Un código de barras no puede estar ya en otro producto de la tienda.
    const barcodeOwnerRow = await barcodeOwner(tx, req.userId, barcode, existing.id);
    if (barcodeOwnerRow) {
      await tx.rollback();
      return res.status(409).json({ error: `Ese código de barras ya pertenece al producto «${barcodeOwnerRow.name}»` });
    }

    const { name, purchase_price, sale_price } = req.body;
    const stock = req.body.stock;
    const unit = parsedUnit === undefined ? (existing.unit ?? null) : parsedUnit;
    // Si no viene, el paquete se conserva (la app de escritorio no lo conoce);
    // un producto que pasa a venderse por peso deja de tener paquete.
    const parsedPack = parsePack(req.body, unit);
    if (parsedPack?.error) {
      await tx.rollback();
      return res.status(400).json({ error: parsedPack.error });
    }
    const pack = parsedPack ?? ((parsedUnit !== undefined && unit)
      ? { pack_size: null, pack_price: null } : null);
    if (stock !== undefined && !validQuantity(stock, unit)) {
      await tx.rollback();
      return res.status(400).json({
        error: unit
          ? 'El stock debe ser un número mayor o igual a 0 (hasta 3 decimales)'
          : 'El stock debe ser un número entero mayor o igual a 0',
      });
    }
    // Mercancía recibida: se suma al stock actual. Va como cantidad (no como
    // total) para que dos personas añadiendo a la vez no se pisen.
    const addStock = req.body.add_stock;
    const hasAdd = addStock !== undefined && addStock !== null && addStock !== '';
    if (hasAdd && !validQuantity(addStock, unit)) {
      await tx.rollback();
      return res.status(400).json({
        error: unit
          ? 'La cantidad a añadir debe ser un número mayor o igual a 0 (hasta 3 decimales)'
          : 'La cantidad a añadir debe ser un número entero mayor o igual a 0',
      });
    }
    const addedQty = hasAdd ? Number(addStock) : 0;
    const trackStock = trackStockFor(unit, req.body.track_stock, Number(existing.track_stock ?? 1));
    if (addedQty > 0 && !trackStock) {
      await tx.rollback();
      return res.status(400).json({ error: 'Este producto no lleva control de stock' });
    }
    // Pasar un producto a "por pieza" con stock decimal lo dejaría inconsistente.
    if (!unit && stock === undefined && !Number.isInteger(Number(existing.stock))) {
      await tx.rollback();
      return res.status(400).json({ error: 'Al quitar la unidad de medida hay que poner el stock en piezas enteras' });
    }
    // Se valida después del recibo: un reintento pasada la medianoche no debe fallar.
    const { receivedOn, error: dateError } = parseReceivedOn(req.body.received_on);
    if (dateError || (receivedOn && !(addedQty > 0))) {
      await tx.rollback();
      return res.status(400).json({ error: dateError || 'Para poner una fecha anterior hay que indicar la cantidad que llegó' });
    }
    if (receivedOn && await recountedSince(tx, req.userId, existing.id, receivedOn)) {
      await tx.rollback();
      return res.status(409).json({
        code: 'already_counted',
        error: 'Este producto se contó o se corrigió el mismo día o después de esa fecha, así que esa mercancía puede estar ya sumada. Si de verdad falta, corrige el stock o el arqueo.',
      });
    }

    // Solo se escribe lo que vino en la petición. Antes el UPDATE reescribía
    // el stock con el valor leído fuera de la transacción: una venta cobrada
    // entre la lectura y la escritura se perdía (el stock "resucitaba").
    const sets = [];
    const args = [];
    const set = (column, value) => { sets.push(`${column} = ?`); args.push(value); };

    if ('name' in req.body) set('name', name ?? existing.name);
    if ('purchase_price' in req.body) set('purchase_price', purchase_price ?? existing.purchase_price);
    if ('sale_price' in req.body) set('sale_price', sale_price ?? existing.sale_price);
    if (hasAdd && addedQty > 0) {
      sets.push('stock = ROUND(stock + ?, 3)');
      args.push(addedQty);
    } else if (stock !== undefined) {
      set('stock', trackStock ? Number(stock) : 0);
    } else if (!trackStock && Number(existing.track_stock ?? 1) === 1) {
      // Dejar de llevar stock lo pone a 0, pero solo cuando se pidió el cambio.
      set('stock', 0);
    }
    if (parsedUnit !== undefined || 'track_stock' in req.body) set('track_stock', trackStock);
    if (parsedUnit !== undefined) set('unit', unit);
    if (pack) { set('pack_size', pack.pack_size); set('pack_price', pack.pack_price); }
    // El código se escribe siempre que venga (vacío = quitarlo); la petición de
    // un cajero ya fue rechazada más arriba por esta clave.
    if ('barcode' in req.body) set('barcode', barcode);
    // Publicar en el catálogo público lo decide el dueño producto por producto
    // (la petición de un cajero ya fue rechazada más arriba por esta clave).
    if ('catalog_visible' in req.body) {
      const v = req.body.catalog_visible;
      if (v !== true && v !== false && v !== 0 && v !== 1 && v !== '0' && v !== '1') {
        await tx.rollback();
        return res.status(400).json({ error: 'El valor de visible en catálogo no es válido' });
      }
      set('catalog_visible', v === true || v === 1 || v === '1' ? 1 : 0);
    }

    let after = Number(existing.stock);
    if (sets.length > 0) {
      await tx.execute({
        sql: `UPDATE products SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
        args: [...args, req.params.id, req.userId],
      });
      after = Number((await tx.execute({
        sql: 'SELECT stock FROM products WHERE id = ?',
        args: [req.params.id],
      })).rows[0]?.stock ?? after);
    }

    // La cuenta principal pone el stock a mano: queda anotado de cuánto a cuánto.
    if (!hasAdd && stock !== undefined && trackStock && after !== Number(existing.stock)) {
      const correction = stockChangeStatement({
        userId: req.userId, product: { id: existing.id, name: name ?? existing.name },
        before: existing.stock, after, account, kind: 'correccion', reason: req.body.stock_reason,
      });
      if (correction) await tx.execute(correction);
    }
    if (addedQty > 0) {
      await tx.execute({
        sql: `INSERT INTO stock_entries
                (user_id, product_id, product_name, quantity, stock_before, stock_after, account_id, account_email, received_on)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [req.userId, existing.id, name ?? existing.name, addedQty, Number(existing.stock), after, account.id, account.email, receivedOn],
      });
    }

    const product = (await tx.execute({
      sql: 'SELECT * FROM products WHERE id = ? AND user_id = ?',
      args: [req.params.id, req.userId],
    })).rows[0];
    if (operationId) {
      await tx.execute({
        sql: 'INSERT INTO pwa_product_operations (user_id, account_id, operation_id, response) VALUES (?, ?, ?, ?)',
        args: [req.userId, req.accountId, operationId, JSON.stringify(product)],
      });
    }
    await tx.commit();
    res.json(product);
  } catch (error) {
    await tx.rollback().catch(() => {});
    throw error;
  }
}));

router.delete('/:id', requireOwner, asyncHandler(async (req, res) => {
  const result = await getDb().execute({
    sql: 'DELETE FROM products WHERE id = ? AND user_id = ?',
    args: [req.params.id, req.userId],
  });
  if (result.rowsAffected === 0) return res.status(404).json({ error: 'Producto no encontrado' });
  res.json({ success: true });
}));

module.exports = router;
