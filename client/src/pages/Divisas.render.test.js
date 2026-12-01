import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import reactPlugin from '@vitejs/plugin-react'

test('Divisas: el selector Comprar | Vender arranca en Comprar', async () => {
  const values = new Map()
  globalThis.localStorage = { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, String(v)), removeItem: (k) => values.delete(k) }
  const previousChannel = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = undefined
  const vite = await createServer({ configFile: false, plugins: [reactPlugin()], root: process.cwd(), server: { middlewareMode: true, hmr: false }, appType: 'custom', logLevel: 'silent' })
  try {
    const { default: Divisas } = await vite.ssrLoadModule('/src/pages/Divisas.jsx')
    const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.jsx')
    const html = renderToStaticMarkup(React.createElement(AuthProvider, null, React.createElement(Divisas)))
    assert.match(html, /aria-pressed="true"[^>]*>Comprar</)
    assert.match(html, /aria-pressed="false"[^>]*>Vender</)
    assert.match(html, /<h2[^>]*>Comprar divisas</)
  } finally {
    globalThis.BroadcastChannel = previousChannel
    await vite.close()
  }
})
