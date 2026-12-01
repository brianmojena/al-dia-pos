# Escalabilidad de Al Día POS — auditoría (ATLA-1)

Fecha: 1 de diciembre de 2026. Alcance: servidor (Express sobre Vercel + Turso/libSQL), cliente PWA y cola offline. Es una **auditoría con evidencia**: lo medido está marcado como *medido*, lo leído en el código como *código* y lo que no se pudo comprobar como *no verificado*. Lo grande se **propone**; en la misma PR solo van mejoras de bajo riesgo, reversibles y con pruebas (sección 4).

## 1. Cómo se midió

`npm run probe:scale` (en `server/`) ejecuta `server/scripts/scale-probe.js`: crea una base **temporal** (nunca toca `inventory.db` ni Turso), la llena con **3.000 productos, 30.000 ventas, 90.000 líneas y 6.000 entradas de stock**, y para las consultas más usadas imprime el plan de SQLite, las filas, el peso en JSON y los milisegundos. Con `--with-indexes` aplica antes los índices propuestos para comparar. Los milisegundos son de SQLite local en una Mac muy cargada: **sirven para comparar entre sí, no como latencia real de Turso** (esa añade una ida y vuelta de red por sentencia, no medida aquí).

Resultados (30.000 ventas):

| Consulta | Filas | Peso JSON | ms | Plan |
|---|---|---|---|---|
| Catálogo completo (`GET /products`) | 3.000 | 824 KB | 56 | SCAN + ordenación temporal por nombre |
| Ventas del dueño sin fecha (LIMIT 200) | 200 | 69 KB | 11 | índice `(user_id, created_at)` |
| **Ventas de un cajero sin fecha (sin límite)** | **10.000** | **3,4 MB** | 174 | índice por usuario + filtro |
| Ventas de un día | 91 | 31 KB | 1 | índice `(user_id, created_at)` |
| Stock del día vía `datetime()` | 273 | 9 KB | 23 | índice de expresión `idx_sales_sync_date` ✔ |
| **Snapshot completo del dueño: ventas** | **30.000** | **10,3 MB** | 749 | índice por cursor |
| **Snapshot completo del dueño: líneas** | **90.000** | **13,5 MB** | 1.078 | SCAN + join |
| `initDb()` en frío / en caliente | — | — | 842 / 90 | **96 / 93 sentencias** |
| 2.000 búsquedas de producto por nombre (importación) | — | — | 890 | recorre los productos de la tienda |

## 2. Hallazgos priorizados

Escala: impacto (qué se rompe o cuánto cuesta), esfuerzo (S ≤ 1 día, M ≤ 1 semana, L > 1 semana) y riesgo de cambiarlo.

| # | Hallazgo | Impacto | Esfuerzo | Riesgo | Estado |
|---|---|---|---|---|---|
| H1 | Snapshot completo del dueño sin paginar | Alto | M | Medio | Propuesto |
| H2 | `initDb()` ejecuta ~96 sentencias en cada arranque en frío | Alto | M | Medio-alto | Propuesto |
| H3 | Arqueo de inventario: 2 sentencias por línea dentro de una transacción | Alto | M | Medio | Propuesto |
| H4 | Límite de cuerpo JSON de 100 kB (importaciones de >~1.100 filas daban 500) | Medio | S | Bajo | **Hecho** |
| H5 | Falta índice `(user_id, name)` en productos | Medio | S | Bajo | **Hecho** (script, no aplicado) |
| H6 | Ventas del cajero sin límite | Medio | S-M | Medio | **Parcial** (`?limit=` opcional) |
| H7 | Catálogo `GET /api/products` sin paginar y con `SELECT *` | Medio | M | Medio | Propuesto |
| H8 | Sin caché ni límite de peticiones efectivo en el catálogo público | Medio | S | Bajo | Propuesto |
| H9 | Subida de la cola offline: una petición por operación | Medio | M | Medio | Propuesto |
| H10 | Sin observabilidad de consultas lentas | Bajo | S | Bajo | Propuesto |
| H11 | Una sola base para todas las tiendas y respaldo completo cada 3 h | Bajo hoy | L | Alto | Vigilar |

### H1 — Snapshot completo del dueño (alto)
- *Medido*: con 30.000 ventas, `GET /api/sync/snapshot` **sin parámetros** arma ventas + líneas = **23,8 MB** de JSON (≈0,8 KB por venta con 3 líneas) en una sola transacción y respuesta. Según la documentación de Vercel el cuerpo de respuesta de una función tiene un tope de 4,5 MB (*no verificado en este proyecto*): se alcanzaría con unas **5.000-6.000 ventas**.
- *Código*: la sincronización normal **ya es incremental** (`offlineClient.js: changesPath`, `limit=200`, `max_bytes=512 KB`, 7 días iniciales, historial por meses). Los dos usos sin paginar son rutas de excepción: la rehidratación de cobertura de caja del cajero (`offlineClient.js:302`) y `resolveProductConflict` (`offlineClient.js:548`, que solo necesita **un producto** pero descarga todo).
- Propuesta: que `resolveProductConflict` lea `GET /api/products` (o un endpoint `GET /api/products/:id`) y que la rehidratación use el modo paginado. Esfuerzo M, riesgo medio (flujo offline: hace falta cubrirlo con las pruebas de `offlineClient`).

### H2 — Arranque en frío (alto)
- *Medido*: `initDb()` envía **96 sentencias** en un arranque en frío y **93 aunque la base ya esté al día**: las ~85 migraciones `ALTER TABLE ... ADD COLUMN` se reintentan y fallan (el error se ignora) en cada arranque.
- Impacto: cada instancia nueva de la función de Vercel paga ~93 idas y vueltas a Turso antes de atender la primera petición. Con 30-100 ms por ida y vuelta serían **3-9 s** (*estimación: la latencia a Turso no se midió*).
- Propuesta: una marca de versión de esquema (tabla `meta` o `PRAGMA user_version`) para saltar las migraciones ya aplicadas, dejando las migraciones aditivas como están. Riesgo medio-alto porque toca el arranque de producción: requiere ensayo en una copia de la base y una vía de vuelta atrás.

### H3 — Arqueo con muchas líneas (alto)
- *Código*: `routes/inventoryCounts.js` (≈138 y ≈210): por cada línea del arqueo hace **un SELECT del producto y un INSERT**, secuenciales, dentro de una transacción interactiva, y **no hay tope de líneas**. Un arqueo de 1.000 productos son ~2.000 sentencias seguidas.
- Estimación (*no medida*): a 40 ms por sentencia ≈ 80 s > `maxDuration` de 60 s de la función, y con la transacción abierta todo ese tiempo.
- Propuesta: leer los productos por lotes (`WHERE id IN (...)`, de 100 en 100), insertar con `db.batch`, y poner un tope de líneas. Toca dinero y auditoría: se hace con las pruebas de `inventoryCounts.test.js` y de arqueos como red.

### H4 — Límite de cuerpo JSON (medio) — **hecho**
- *Medido* (antes del cambio): `POST /api/products/import` con 900 filas (79 KB) respondía 200; con **1.200 filas (106 KB) respondía 500 «Error interno»**, aunque el máximo declarado de la ruta es 2.000 (`MAX_IMPORT_ROWS`).
- Cambio: `express.json({ limit: '1mb' })` y un 413 con mensaje claro para cuerpos mayores (antes 500). 1 MB cubre 2.000 filas (~175 KB) y queda por debajo de los 4,5 MB de Vercel.

### H5 — Índice de productos por nombre (medio) — **hecho (sin aplicar)**
- *Medido*: la importación hace una búsqueda por nombre por cada producto nuevo y el catálogo ordena por nombre. Sin índice: 2.000 búsquedas = **890 ms** (recorre todos los productos de la tienda cada vez) y ordenación temporal en cada lectura. Con `idx_products_user_name`: **218 ms** y se elimina la ordenación temporal.
- Cambio: `server/db/scale-indexes.js` (`npm run db:scale-indexes`). **No** está en `initDb()`: no se aplica solo en el próximo despliegue. Por defecto es un simulacro; `--apply` lo crea con `CREATE INDEX IF NOT EXISTS`. Se quita con `DROP INDEX idx_products_user_name`.

### H6 — Ventas del cajero (medio) — **parcial**
- *Medido*: un cajero con 10.000 ventas recibe **3,4 MB** en `GET /api/sales` sin fecha. Es intencional (el cajero rehidrata su historial, `routes/sales.js`), así que no se cambió el valor por defecto.
- Cambio: parámetro opcional `?limit=N` (1-500) para el dueño y el cajero; sin él todo queda igual. Propuesta: que el cliente pida lo reciente y baje el resto de forma incremental.

### H7 — Catálogo sin paginar (medio)
- *Medido*: 3.000 productos = **824 KB** por lectura (`SELECT *`, ~280 bytes por producto); a ~10.000 productos serían ~2,8 MB, cerca del tope de Vercel. La PWA lo descarga completo al sincronizar.
- Propuesta: paginar por cursor (compatible hacia atrás con `limit`/`after_id`), `ETag`/`If-None-Match`, y proyectar solo las columnas que usa cada pantalla.

### H8 — Catálogo público (medio)
- *Código*: `routes/catalog.js` limita 20 peticiones/min **en memoria por instancia** (en serverless cada instancia tiene su contador, así que no limita de verdad) y la respuesta no lleva `Cache-Control`: cada visita del catálogo compartido toca la base. Solo `admin`, cierres y cron fijan `no-store`.
- Propuesta: `Cache-Control: public, s-maxage=30, stale-while-revalidate=120` en el catálogo público y un límite real en el borde (Vercel Firewall) o con almacén compartido.

### H9 — Subida de la cola offline (medio)
- *Código*: `offlineClient.js` procesa la cola de a una operación (`while (stillCurrent()) { ... op = state.outbox[0] ... }`): tras un corte largo, 200 ventas pendientes son 200 peticiones seguidas (*no medido*).
- Propuesta: subida por lotes con idempotencia por `operation_id` (ya existe), con tope de tamaño de lote.

### H10 — Observabilidad (bajo)
- No hay registro de duración por petición ni de consultas lentas; las pruebas de este documento son sintéticas. Propuesta: middleware que registre rutas >500 ms (sin datos personales) para decidir con datos reales de producción.

### H11 — Una base para todas las tiendas (vigilar)
- *Código*: todas las tablas llevan `user_id` y los índices lo tienen como primera columna (bien para aislar y para buscar). Una sola base Turso para todas las tiendas implica que una tienda muy grande o el respaldo completo cada 3 h (`scripts/backup-to-supabase.js`) crecen con el total. *No medido*: tamaño real de la base de producción, límites del plan de Turso ni la región de Vercel (`server/vercel.json` no fija `regions`: conviene colocar la función junto a la base).

## 3. Lo que ya está bien
- La sincronización normal del cliente es **incremental y por páginas** (200 filas / 512 KB), con cursores.
- Las consultas por día usan índices (`idx_sales_user_created`, índices de expresión para `datetime()`), también la del stock del día (23 ms con 30.000 ventas).
- Las listas del panel y el historial de entradas ya llevan `LIMIT`.
- Las altas y la sincronización son idempotentes (índices únicos por `client_*_id`).

## 4. Qué entra en esta PR (bajo riesgo, con pruebas)
1. `express.json` a 1 MB + 413 claro (H4).
2. `?limit=N` opcional en `GET /api/sales` (H6).
3. `db/scale-indexes.js` (índice aditivo, **no aplicado**) y `scripts/scale-probe.js` (la sonda) (H5).
4. Pruebas: `server/test/scaleImprovements.test.js`.

**No se aplicó nada a producción.** Para aplicar el índice cuando se decida: `cd server && npm run db:scale-indexes` (simulacro) y `npm run db:scale-indexes -- --apply` con las variables de Turso de producción.

## 5. Orden recomendado
1. H1 (quitar los usos sin paginar del snapshot) y H3 (arqueo por lotes): evitan fallos duros al crecer.
2. H2 (arranque en frío): mejora cada primera petición tras una pausa, pero hay que ensayarla bien.
3. H8, H7, H9, H10: mejoras de coste y de tiempo de respuesta.
4. H11: decidir con datos de producción (tamaño de la base, región, plan).
