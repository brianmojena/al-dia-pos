import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import reactPlugin from '@vitejs/plugin-react'

const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, sales: hour === 10 ? 5 : hour === 21 ? 20 : 0, total: hour === 10 ? 500 : hour === 21 ? 9000 : 0 }))
const base = {
  hourly,
  gaps: [{ from: '10:30', to: '21:00', minutes: 630 }],
  endLoad: { minutes: 90, sales: 20, total: 9000, pct: 79.4 },
  bigSales: [{ id: 11011, at: '2026-12-09 02:10:00', total: 39600, cash_received: 40000 }],
  corrections: { voids: 1, stock_adjustments: 0, withdrawals: 2, expenses: 0 },
}

test('el panel de actividad usa lenguaje neutro y muestra "Sin dato" donde falta', async () => {
  const vite = await createServer({ configFile: false, plugins: [reactPlugin()], root: process.cwd(), server: { middlewareMode: true, hmr: false }, appType: 'custom', logLevel: 'silent' })
  const previous = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = undefined
  try {
    const { ActivityPanel } = await vite.ssrLoadModule('/src/components/CloseActivity.jsx')
    const view = (data) => renderToStaticMarkup(React.createElement(ActivityPanel, { data }))

    const old = view({ ...base, late: null, cart: null })
    assert.match(old, /Cómo fue el día de esta caja/)
    assert.match(old, /Esto es un indicio, no una prueba: ayuda a saber qué preguntar\./)
    assert.match(old, /¿Hubo un apagón o se anotó algo a mano\?/)
    assert.match(old, /Sin ventas entre 10:30 y 21:00/)
    assert.match(old, /79 % en los últimos 90 min/)
    assert.match(old, /#11011/)
    assert.equal((old.match(/Sin dato/g) || []).length, 2, 'retraso y carrito sin dato, no ceros')

    const full = view({ ...base, late: { count: 3, total: 1200, maxLagMinutes: 95 }, cart: { removed_lines: 4, qty_down: 2, cleared_carts: 1, value: 800 } })
    assert.match(full, /3 ventas \(\$ 1200\) · hasta 1,6 h después/)
    assert.match(full, /4 líneas quitadas/)
    assert.doesNotMatch(full, /Sin dato/)
    assert.doesNotMatch(full, /culpa|sospech|robo|fraude|cajero/i)
  } finally {
    globalThis.BroadcastChannel = previous
    await vite.close()
  }
})
