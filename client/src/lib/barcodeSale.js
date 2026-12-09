// Venta por código de barras: lógica pura de POS.jsx y BarcodeScanner.jsx.

// Mismo normalizado con el que se guarda el código (server/lib/units.js).
const normalize = (code) => String(code ?? '').trim().replace(/\s+/g, ' ')

export function findByBarcode(products, code) {
  const wanted = normalize(code)
  return (wanted && products.find((p) => normalize(p.barcode) === wanted)) || null
}

// Para distinguir en el buscador un código desconocido de un nombre mal escrito.
export const looksLikeCode = (text) => /^\S*\d{6,}\S*$/.test(normalize(text))

// La cámara lee el mismo código varias veces por segundo: solo vuelve a contar
// si dejó de verse durante `pauseMs`. Cada lectura renueva la espera.
export function createScanGate(pauseMs = 2000) {
  const seen = new Map()
  return (code, now = Date.now()) => {
    const last = seen.get(code)
    seen.set(code, now)
    return last === undefined || now - last >= pauseMs
  }
}

// Por qué no cabe otra unidad (o paquete) en la venta; null si cabe.
// `used` son los sueltos de ese producto que ya están en el carrito.
export function stockProblem(product, used, isPack = false) {
  if (used + (isPack ? Number(product.pack_size) : 1) <= product.stock) return null
  return product.stock > 0
    ? `No queda más «${product.name}»: hay ${product.stock} y ya están en la venta`
    : `«${product.name}» está agotado`
}
