import { useState, useEffect } from 'react'
import { apiFetch } from '../lib/api'
import { formatTime } from '../lib/dates'

const fmt = (n) => '$ ' + new Intl.NumberFormat('es-ES', { maximumFractionDigits: 0 }).format(Math.round(n || 0))
// "04:00" → "4:00": así se lee mejor en el teléfono.
const clock = (hhmm) => String(hhmm).replace(/^0/, '')
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`
const duration = (min) => (min >= 60 ? `${Math.round(min / 6) / 10} h`.replace('.', ',') : `${min} min`)

const NO_DATA = <span className="text-gray-400">Sin dato</span>

function Row({ label, children }) {
  return (
    <div className="flex justify-between gap-4 py-1.5 border-b border-gray-50 last:border-0 text-sm">
      <span className="text-gray-500">{label}</span>
      <span className="font-semibold text-right text-gray-900">{children}</span>
    </div>
  )
}

// Exportado aparte para poder probar el dibujo sin pedir nada a la red.
export function ActivityPanel({ data }) {
  const { hourly = [], gaps = [], endLoad, late, bigSales = [], cart, corrections } = data
  const active = hourly.filter((h) => h.sales > 0)
  const first = active.length ? Math.min(...active.map((h) => h.hour)) : 0
  const last = active.length ? Math.max(...active.map((h) => h.hour)) : -1
  const shown = hourly.filter((h) => h.hour >= first && h.hour <= last)
  const peak = Math.max(1, ...shown.map((h) => h.sales))

  return (
    <div className="bg-white rounded-2xl shadow-sm p-5 mb-4">
      <h3 className="font-semibold text-sm mb-1 text-gray-900">Cómo fue el día de esta caja</h3>
      <p className="text-xs text-gray-500 mb-4">Esto es un indicio, no una prueba: ayuda a saber qué preguntar.</p>

      <p className="text-xs font-semibold text-gray-700 mb-2">Ventas por hora</p>
      {shown.length ? (
        <div className="flex items-end gap-0.5 h-24 mb-4" role="img" aria-label="Ventas por hora">
          {shown.map((h) => (
            <div key={h.hour} className="flex-1 min-w-0 flex flex-col items-center justify-end h-full" title={`${h.hour}:00 · ${plural(h.sales, 'venta', 'ventas')} · ${fmt(h.total)}`}>
              <div className="w-full rounded-t bg-[#007AFF]/70" style={{ height: `${Math.max(h.sales ? 4 : 0, (h.sales / peak) * 100)}%` }} />
              <span className="text-[10px] text-gray-400 mt-1">{h.hour}</span>
            </div>
          ))}
        </div>
      ) : <p className="text-sm text-gray-400 mb-4">No hay ventas en este cierre.</p>}

      <div className="mb-4">
        {gaps.length
          ? gaps.map((g, i) => (
              <p key={i} className="rounded-xl bg-amber-50 text-amber-800 text-sm px-4 py-2 mb-2">
                Sin ventas entre {clock(g.from)} y {clock(g.to)} ({duration(g.minutes)})
              </p>
            ))
          : <p className="text-sm text-gray-500">Sin huecos largos entre ventas.</p>}
      </div>

      <div className="mb-4">
        <Row label="Registrado al final del día">
          {endLoad
            ? `${Math.round(endLoad.pct)} % en los últimos ${endLoad.minutes} min (${plural(endLoad.sales, 'venta', 'ventas')}, ${fmt(endLoad.total)})`
            : NO_DATA}
        </Row>
        <Row label="Ventas anotadas después">
          {late == null ? NO_DATA : late.count === 0
            ? 'Ninguna'
            : `${plural(late.count, 'venta', 'ventas')} (${fmt(late.total)}) · hasta ${duration(late.maxLagMinutes)} después`}
        </Row>
        <Row label="Productos quitados del carrito">
          {cart == null ? NO_DATA
            : `${plural(cart.removed_lines, 'línea', 'líneas')} quitadas · ${plural(cart.qty_down, 'cantidad bajada', 'cantidades bajadas')} · ${plural(cart.cleared_carts, 'carrito vaciado', 'carritos vaciados')} · ${fmt(cart.value)}`}
        </Row>
        {corrections && (
          <Row label="Correcciones del periodo">
            {`${plural(corrections.voids, 'venta anulada', 'ventas anuladas')} · ${plural(corrections.stock_adjustments, 'ajuste de stock', 'ajustes de stock')} · ${plural(corrections.withdrawals, 'extracción', 'extracciones')} · ${plural(corrections.expenses, 'gasto', 'gastos')}`}
          </Row>
        )}
      </div>

      {bigSales.length > 0 && (
        <div className="mb-4">
          <p className="text-xs font-semibold text-gray-700 mb-2">Ventas más grandes</p>
          {bigSales.map((s) => (
            <Row key={s.id} label={`#${s.id} · ${formatTime(s.at)}`}>
              {fmt(s.total)}{s.cash_received != null && <span className="block text-xs font-normal text-gray-400">recibido {fmt(s.cash_received)}</span>}
            </Row>
          ))}
        </div>
      )}

      <p className="rounded-xl bg-blue-50 text-blue-800 text-sm px-4 py-3">
        Pregunta para el equipo: ¿Hubo un apagón o se anotó algo a mano?
      </p>
    </div>
  )
}

export default function CloseActivity({ closeId }) {
  const [data, setData] = useState(null)

  useEffect(() => {
    let alive = true
    setData(null)
    apiFetch(`/api/cash-closes/${closeId}/activity`)
      .then(async (res) => { const body = await res.json(); if (!res.ok) throw new Error(); return body })
      .then((body) => { if (alive) setData(body) })
      .catch(() => { /* panel secundario: si falla, se oculta y el detalle sigue igual */ })
    return () => { alive = false }
  }, [closeId])

  return data ? <ActivityPanel data={data} /> : null
}
