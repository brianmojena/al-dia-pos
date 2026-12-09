// Carga de mercancía desde la foto de una factura o una lista de WhatsApp:
// filas de revisión, validación y lo que se manda a /api/products/import.
import { normalizeName, parseNumber } from './productImport.js'
import { roundMoney, roundQty, validQuantity } from './units.js'

const text = (n) => (n === null || n === undefined ? '' : String(n))

// Un producto por peso puede venderse sin control de stock: no admite entradas.
export const isTracked = (p) => !p?.unit || Number(p.track_stock ?? 1) === 1

/** "2,350" son 2.35 libras, no dos mil: en cantidades el separador es decimal. */
export const parseQuantity = (raw) => {
  const s = String(raw ?? '').trim()
  if (s === '') return null
  return /^\d*[.,]?\d*$/.test(s) ? Number(s.replace(',', '.')) : NaN
}

/** Elegir (o quitar) el producto de una fila: el precio de venta es el suyo. */
export const withProduct = (row, product) => ({
  ...row, product_id: product?.id ?? null, sale_price: text(product?.sale_price),
})

export const buildRows = (items, products) =>
  items.map((item, key) => {
    const product = products.find((p) => p.id === item.product_id)
    return withProduct({
      key,
      line: item.line || '',
      name: item.name || '',
      note: item.note || '',
      quantity: item.quantity == null ? '' : String(roundQty(item.quantity)),
      unit_cost: item.unit_cost == null ? '' : String(roundMoney(item.unit_cost)),
    }, product)
  })

/** Cada fila con su producto, sus números y sus errores. */
export function checkRows(rows, products) {
  const checked = rows.map((row) => {
    const product = products.find((p) => p.id === row.product_id) || null
    const name = (product ? product.name : row.name).trim().replace(/\s+/g, ' ')
    const tracked = isTracked(product)
    const quantity = tracked ? parseQuantity(row.quantity) : null
    const cost = parseNumber(row.unit_cost)
    const sale = parseNumber(row.sale_price)
    const errors = []

    if (!name) errors.push('Falta el nombre')
    else if (name.length > 120) errors.push('El nombre es demasiado largo')
    else {
      // La importación busca por nombre y toma el primero que coincide.
      const match = products.find((p) => normalizeName(p.name) === normalizeName(name))
      if (!product && match) errors.push('Ya existe un producto con ese nombre: elígelo en la lista')
      if (product && match.id !== product.id) errors.push('Hay dos productos con este nombre: cambia el nombre de uno en Productos')
    }

    if (tracked) {
      if (quantity === null) errors.push('Falta la cantidad')
      else if (!(quantity > 0)) errors.push('La cantidad tiene que ser mayor que 0')
      else if (!validQuantity(quantity, product?.unit)) {
        errors.push(product?.unit ? 'La cantidad admite hasta 3 decimales' : 'La cantidad tiene que ser un número entero')
      }
    }

    if (cost !== null && !(cost >= 0)) errors.push('El costo no es válido')
    if (sale === null) errors.push('Falta el precio de venta')
    else if (!(sale >= 0)) errors.push('El precio de venta no es válido')

    return { ...row, product, name, quantity, cost, sale, errors }
  })

  const count = new Map()
  const keyOf = (r) => normalizeName(r.name)
  for (const r of checked) if (r.name) count.set(keyOf(r), (count.get(keyOf(r)) || 0) + 1)
  for (const r of checked) if (count.get(keyOf(r)) > 1) r.errors.push('Este producto está en más de una fila: deja solo una')
  return checked
}

/** Solo para filas sin errores. `stock` es la cantidad a sumar; costo null = el que había. */
export const toImportItems = (checked) =>
  checked.map((r) => ({ name: r.product ? r.product.name : r.name, sale_price: r.sale, purchase_price: r.cost, stock: r.quantity }))
