import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { records, resetStore, failWrites } from './testSupport/memoryStore.js'
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'idb-keyval') return { url: new URL('./testSupport/memoryStore.js', import.meta.url).href, shortCircuit: true }
  return next(specifier, context)
} })
const values = new Map()
globalThis.localStorage = { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, String(v)), removeItem: (k) => values.delete(k) }
globalThis.window = new EventTarget()
globalThis.BroadcastChannel = undefined
const { logEvent, flushEvents } = await import('./eventLog.js')
const KEY = 'mypimes_event_log'
const login = (shop = 1) => values.set('mypimes_token', `x.${Buffer.from(JSON.stringify({ userId: shop, accountId: shop })).toString('base64url')}.x`)
const reset = () => { resetStore(); values.clear(); delete globalThis.window.electronAPI; login() }

test('un evento queda guardado con id, hora y cuenta, y al subirlo se borra del teléfono', async () => {
  reset()
  await logEvent('cart_remove', { product_id: 5, product_name: 'Pan', quantity: 2 })
  const [saved] = records.get(KEY)
  assert.equal(saved.kind, 'cart_remove')
  assert.equal(saved.account_key, '1:1')
  assert.ok(saved.client_event_id && saved.occurred_at)

  const calls = []
  globalThis.fetch = async (path, init) => { calls.push({ path, body: JSON.parse(init.body) }); return new Response('{"accepted":1,"ignored":0}', { status: 200 }) }
  await flushEvents()
  assert.equal(calls[0].path, '/api/events')
  assert.equal(calls[0].body.events[0].client_event_id, saved.client_event_id)
  assert.equal('account_key' in calls[0].body.events[0], false, 'el dato interno del teléfono no viaja')
  assert.deepEqual(records.get(KEY), [])
})

test('sin red o con error del servidor se conservan; el siguiente intento los sube', async () => {
  reset()
  await logEvent('cart_clear', { quantity: 3 })
  globalThis.fetch = async () => { throw new TypeError('sin red') }
  await flushEvents()
  assert.equal(records.get(KEY).length, 1)
  globalThis.fetch = async () => new Response('{}', { status: 500 })
  await flushEvents()
  assert.equal(records.get(KEY).length, 1)
  globalThis.fetch = async () => new Response('{}', { status: 200 })
  await flushEvents()
  assert.deepEqual(records.get(KEY), [])
})

test('sube en lotes de 50 y solo los de la cuenta abierta', async () => {
  reset()
  for (let i = 0; i < 120; i++) await logEvent('cart_remove', { quantity: i })
  login(2); await logEvent('cart_remove', { quantity: 999 }); login(1)
  const sizes = []
  globalThis.fetch = async (_p, init) => { sizes.push(JSON.parse(init.body).events.length); return new Response('{}', { status: 200 }) }
  await flushEvents()
  assert.deepEqual(sizes, [50, 50, 20])
  assert.equal(records.get(KEY).length, 1, 'el de la otra cuenta espera a que esa cuenta entre')
})

test('el tope local descarta los más viejos', async () => {
  reset()
  records.set(KEY, Array.from({ length: 500 }, (_, i) => ({ kind: 'cart_remove', client_event_id: `old-${i}`, account_key: '1:1' })))
  await logEvent('cart_clear', {})
  const list = records.get(KEY)
  assert.equal(list.length, 500)
  assert.equal(list[0].client_event_id, 'old-1')
  assert.equal(list.at(-1).kind, 'cart_clear')
})

test('nunca lanza, ni con el almacenamiento roto', async () => {
  reset()
  failWrites(new Error('disco lleno'))
  await assert.doesNotReject(logEvent('cart_remove', {}))
  resetStore()
  records.set(KEY, [{ kind: 'cart_remove', client_event_id: 'a', account_key: '1:1' }])
  globalThis.fetch = async () => { throw new Error('boom') }
  await assert.doesNotReject(flushEvents())
})

test('en escritorio o sin sesión no hace nada', async () => {
  reset()
  globalThis.window.electronAPI = {}
  await logEvent('cart_remove', {})
  assert.equal(records.get(KEY), undefined)
  delete globalThis.window.electronAPI
  values.clear()
  await logEvent('cart_remove', {})
  assert.equal(records.get(KEY), undefined)
})
