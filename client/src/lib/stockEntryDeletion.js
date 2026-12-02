// Anular una entrada de mercancía (ATLA-6). Si parte de la mercancía ya se vendió, el servidor responde 409 con
// `code: 'insufficient_stock'`; entonces se le pregunta al dueño y, solo si confirma, se repite con `allow_shortfall`.
// `request` y `confirm` se inyectan para poder probar el flujo sin pantalla ni red.

export function shortfallMessage(entry, info) {
  const name = entry.product_name || 'el producto'
  return `Solo quedan ${info.current_stock} de ${name} y la entrada es de ${info.entry_quantity}: ya se vendió o ajustó parte. ` +
    `¿Anularla igualmente? El stock quedará en 0 (no en negativo) y se anotará una corrección que lo explica.`
}

/** Devuelve { ok: true, adjusted, deducted, shortfall, orphan } o { ok: false, cancelled } o lanza Error con el mensaje del servidor. */
export async function deleteStockEntry(entry, { request, confirm }) {
  const send = async (body) => {
    const res = await request(`/api/products/stock-entries/${entry.id}`, {
      method: 'DELETE',
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    })
    const data = await res.json().catch(() => ({}))
    return { res, data: data || {} }
  }
  let { res, data } = await send()
  if (!res.ok && res.status === 409 && data.code === 'insufficient_stock') {
    if (!confirm(shortfallMessage(entry, data))) return { ok: false, cancelled: true }
    ;({ res, data } = await send({ allow_shortfall: true }))
  }
  if (!res.ok) throw new Error(data.error || 'No se pudo borrar la entrada')
  return { ok: true, adjusted: data.adjusted === true, deducted: data.deducted, shortfall: data.shortfall, orphan: data.orphan === true }
}
