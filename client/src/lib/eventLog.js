// Bitácora de eventos "negativos" del carrito (quitar, bajar cantidad, vaciar).
// Es telemetría de mejor esfuerzo: NUNCA lanza, nunca bloquea el cobro y nunca
// muestra nada al cajero. Se guarda en IndexedDB y se sube por lotes a
// POST /api/events; no pasa por offlineRequest a propósito (como reportRejected).
//
// v1: en aparato compartido (SharedCashier) no se registra nada, porque cada
// cajero allí usa su propia credencial. En escritorio tampoco.
import { get, update } from 'idb-keyval'
import { networkFetch, getToken, isElectron } from './network.js'
import { accountKeyFromToken, splitByAccount } from './queueOwnership.js'
import { operationNow } from './operationClock.js'
import { newId } from './newId.js'
import { getSharedContext } from './sharedDevice.js'

const KEY = 'mypimes_event_log'
const MAX_LOCAL = 500 // tope local: se descartan los más viejos
const BATCH = 50 // máximo por llamada del servidor

let flushing = false

/** Anota un evento del carrito. Devuelve una promesa que nunca se rechaza. */
export async function logEvent(kind, data = {}) {
  try {
    if (isElectron() || getSharedContext()) return
    const account_key = accountKeyFromToken(getToken())
    if (!account_key) return
    const event = { ...data, kind, client_event_id: newId(), occurred_at: operationNow(), account_key }
    await update(KEY, (list = []) => [...list, event].slice(-MAX_LOCAL))
  } catch { /* la bitácora jamás estorba al cobro */ }
}

/** Sube por lotes los eventos de la cuenta abierta. Se conservan si hay error de red o del servidor. */
export async function flushEvents() {
  if (flushing) return
  flushing = true
  try {
    if (isElectron() || getSharedContext()) return
    const accountKey = accountKeyFromToken(getToken())
    if (!accountKey) return
    for (;;) {
      const mine = splitByAccount((await get(KEY)) || [], accountKey).mine.slice(0, BATCH)
      if (!mine.length) return
      const res = await networkFetch('/api/events', {
        method: 'POST', preserveSession: true,
        body: JSON.stringify({ events: mine.map(({ account_key, ...event }) => event) }),
      })
      // Un 400 repetiría para siempre y bloquearía los eventos que vienen detrás.
      if (!res.ok && res.status !== 400) return
      const sent = new Set(mine.map((e) => e.client_event_id))
      await update(KEY, (list = []) => list.filter((e) => !sent.has(e.client_event_id)))
    }
  } catch { /* sin red: se reintenta en el próximo cobro o al reconectar */ }
  finally { flushing = false }
}
