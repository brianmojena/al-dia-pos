const express = require('express');
const cors = require('cors');
const { requireAuth, requireOwner, requireAdmin } = require('./middleware/auth');
const { requireEnterprise } = require('./middleware/plan');
const authRouter      = require('./routes/auth');
const productsRouter  = require('./routes/products');
const salesRouter     = require('./routes/sales');
const dashboardRouter = require('./routes/dashboard');
const cashClosesRouter = require('./routes/cashCloses');
const cashWithdrawalsRouter = require('./routes/cashWithdrawals');
const inventoryCountsRouter = require('./routes/inventoryCounts');
const reportsRouter = require('./routes/reports');
const accountingRouter = require('./routes/accounting');
const syncRouter = require('./routes/sync');
const auditCronRouter = require('./routes/auditCron');
const { ownerRouter: auditRouter, adminRouter: adminAuditRouter } = require('./routes/audit');

const app = express();

app.use(cors());
// El límite por defecto de Express es 100 kB: una importación de 1.200 productos (la ruta admite hasta 2.000) ya lo
// superaba y respondía 500. 1 MB cubre con holgura las importaciones y los lotes de sincronización, y queda por debajo
// del tope de 4,5 MB del cuerpo de una función de Vercel.
const JSON_BODY_LIMIT = '1mb';
// Va antes del límite global: las fotos de la factura necesitan más, y solo se leen tras autenticar.
app.post('/api/products/read-list', require('./routes/readList'));
app.use(express.json({ limit: JSON_BODY_LIMIT }));

// El cron externo no tiene una sesión de usuario: se autentica con CRON_SECRET.
app.use('/api/cron/audit', auditCronRouter);

app.use('/api/auth', authRouter);
// Activación remota de una caja compartida: el código de un solo uso es la
// credencial (lo dicta el administrador), por eso va sin requireAuth.
app.use('/api/shared', require('./routes/sharedEnroll'));
// Catálogo público por negocio (/t/<slug> en el cliente): el enlace compartible
// es la credencial de lectura del cliente. Solo expone nombre, precios y
// disponibilidad — nunca costos ni stock exacto (ver routes/catalog.js).
app.use('/api/public/catalog', require('./routes/catalog').publicRouter);

// Confirmación de tiendas desde el panel del administrador (ver routes/admin.js;
// el privilegio se comprueba con users.is_admin).
app.use('/api/admin/shared-devices', requireAuth, requireAdmin, require('./routes/sharedDevices'));
// Va antes de /api/admin para que el router general no se coma estas rutas.
app.use('/api/admin/audit', requireAuth, requireAdmin, adminAuditRouter);
app.use('/api/admin', requireAuth, requireAdmin, require('./routes/admin'));

app.use('/api/products',  requireAuth, productsRouter);
app.use('/api/warehouse', requireAuth, require('./routes/warehouse'));
app.use('/api/sales',     requireAuth, salesRouter);
// El dashboard dice cuánto se vendió hoy — justo lo que un cajero no puede
// saber antes de declarar el efectivo contado.
app.use('/api/dashboard', requireAuth, requireOwner, dashboardRouter);
app.use('/api/push', requireAuth, requireOwner, require('./routes/push'));
app.use('/api/currency-purchases', requireAuth, require('./routes/currencyPurchases'));
app.use('/api/cash-withdrawals', requireAuth, cashWithdrawalsRouter);
app.use('/api/cash-closes', requireAuth, cashClosesRouter);
app.use('/api/inventory-counts', requireAuth, inventoryCountsRouter);
// Histórico de días pasados y su descarga en Excel — solo el dueño (requireOwner
// vive dentro de cada ruta, igual que en /api/sales y /api/cash-closes).
app.use('/api/reports', requireAuth, reportsRouter);
// Contabilidad: solo dueño + plan Enterprise.
app.use('/api/accounting', requireAuth, requireOwner, requireEnterprise, accountingRouter);
// Tienda online del dueño: configuración del catálogo público y sus reservas
// (el catálogo que ve el cliente vive en /api/public/catalog, más arriba).
app.use('/api/catalog', requireAuth, requireOwner, require('./routes/catalog').ownerRouter);
// Informes de auditoría de la propia tienda: el router exige rol de dueño.
app.use('/api/audit', requireAuth, auditRouter);
app.use('/api/sync', requireAuth, require('./routes/pwaSync'));
app.use('/api/sync', requireAuth, requireOwner, syncRouter);

app.use((err, req, res, next) => {
  // Un cuerpo demasiado grande es un error del cliente, no del servidor.
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'La petición es demasiado grande. Envíala en partes más pequeñas.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Error interno del servidor' });
});

module.exports = app;
