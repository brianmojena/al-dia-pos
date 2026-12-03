import { useState, useEffect, useRef } from 'react'
import { WifiOff, AlertTriangle } from 'lucide-react'
import { apiFetch } from '../lib/api'
import { newId } from '../lib/newId'
import { fmtMoney as fmt } from '../lib/fmt.js'
import { dayLabel } from '../lib/months'
import { businessDate } from '../lib/offlineModel.js'
import { syncOffline } from '../lib/offlineClient.js'
import Modal from './Modal'

const CONEXION = 'Los trabajadores necesitan conexión.'
// Sin red no se llama a la API: el error técnico ("Failed to fetch") no le dice nada al dueño.
const workersFetch = (path, options) => (
  navigator.onLine === false ? Promise.resolve(null) : apiFetch(path, options).catch(() => null)
)

const pct = (n) => Number(n).toLocaleString('es-ES', { maximumFractionDigits: 2 })
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

// "$ 500 por día + 2 % de lo vendido". Un trabajador normal solo tiene la parte fija.
export const terminos = (w) => [
  w.daily_rate > 0 && `${fmt(w.daily_rate)} por día`,
  w.percent > 0 && `${pct(w.percent)} % de lo vendido`,
].filter(Boolean).join(' + ')

// Sin cuenta es un trabajador normal; con cuenta, el correo del cajero (o aviso si se borró).
export const cuentaLabel = (w) => {
  if (w.account_id == null) return 'Trabajador normal'
  return w.account_email || 'Cuenta de cajero eliminada'
}

const field = 'w-full border border-gray-200 rounded-xl px-4 py-3 text-base focus:outline-none focus:border-[#007AFF] focus:ring-1 focus:ring-[#007AFF] transition-colors'
const label = 'text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5 block'

// Lista de trabajadores con sus acciones. Quien pide las cifras es Trabajadores.
export function WorkerRows({ workers, onPay, onEdit, onRemove }) {
  if (workers.length === 0) {
    return <p className="px-5 py-6 text-sm text-gray-500">Todavía no tienes trabajadores. Agrega uno para pagarle.</p>
  }
  return (
    <div className="bg-white rounded-2xl shadow-sm overflow-hidden mb-6">
      {workers.map((w, idx) => (
        <div key={w.id} className={`px-5 py-4 ${idx < workers.length - 1 ? 'border-b border-gray-100' : ''}`}>
          <p className="text-sm font-semibold text-gray-900">{w.name}</p>
          <p className="text-xs text-gray-500">{cuentaLabel(w)}</p>
          <p className="text-xs text-gray-500">{terminos(w)}</p>
          <p className="text-xs text-gray-500">{w.last_period_end ? `Pagado hasta ${dayLabel(w.last_period_end)}` : 'Sin pagos todavía'}</p>
          <div className="flex items-center gap-2 mt-3">
            <button type="button" onClick={() => onPay(w)} className="bg-[#007AFF] text-white text-sm font-semibold px-4 py-2 rounded-xl hover:bg-blue-600 active:scale-[0.99] transition-all">
              Pagar
            </button>
            <button type="button" onClick={() => onEdit(w)} className="text-sm font-semibold text-[#007AFF] px-3 py-2 rounded-xl hover:bg-blue-50 transition-colors">
              Editar
            </button>
            <button type="button" onClick={() => onRemove(w)} className="text-sm font-semibold text-gray-500 px-3 py-2 rounded-xl hover:bg-red-50 hover:text-red-600 transition-colors">
              Quitar
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}

// Pagos hechos, los más recientes primero. Un pago anulado se ve atenuado.
export function PaymentRows({ payments }) {
  return (
    <div className="bg-white rounded-2xl shadow-sm overflow-hidden">
      {payments.map((p, idx) => (
        <div
          key={p.id}
          className={`px-5 py-4 flex items-start justify-between gap-3 ${idx < payments.length - 1 ? 'border-b border-gray-100' : ''} ${p.voided_at ? 'opacity-50' : ''}`}
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 mb-1 flex-wrap">
              <p className="text-sm font-semibold text-gray-900">{p.worker_name}</p>
              {p.voided_at && (
                <span className="text-xs font-semibold px-2 py-1 rounded-full bg-gray-200 text-gray-600">Anulado</span>
              )}
            </div>
            <p className="text-xs text-gray-500">{`${dayLabel(p.period_start)} – ${dayLabel(p.period_end)} · ${plural(p.days, 'día', 'días')}`}</p>
            <p className="text-xs text-gray-400 mt-1">{`${p.source === 'caja' ? 'De la caja' : 'De fuera'} · ${p.method}`}</p>
          </div>
          <span className="text-sm font-semibold text-gray-900 flex-shrink-0">{fmt(p.amount)}</span>
        </div>
      ))}
    </div>
  )
}

// Alta y edición. `linked` son las cuentas de cajero que ya usa otro trabajador activo.
export function WorkerForm({ worker, cashiers, linked, saving, error, onSave, onCancel }) {
  const [name, setName] = useState(worker?.name ?? '')
  const [accountId, setAccountId] = useState(worker?.account_id != null ? String(worker.account_id) : '')
  const [dailyRate, setDailyRate] = useState(worker ? String(worker.daily_rate) : '')
  const [percent, setPercent] = useState(worker ? String(worker.percent) : '')

  const opciones = cashiers.filter((c) => !linked.has(c.id))
  // Vínculo a un cajero ya borrado: se conserva para poder editar sin cambiarlo.
  const huerfana = worker?.account_id != null && !cashiers.some((c) => c.id === worker.account_id)

  const submit = (e) => {
    e.preventDefault()
    onSave({
      name: name.trim(),
      account_id: accountId ? Number(accountId) : null,
      daily_rate: Number(dailyRate) || 0,
      // El porcentaje solo existe con cuenta de cajero: sin cuenta el servidor lo fuerza a 0.
      percent: accountId ? Number(percent) || 0 : 0,
    })
  }

  return (
    <form onSubmit={submit} className="bg-white rounded-2xl shadow-sm p-6 mb-6">
      <p className="font-semibold text-gray-900 mb-4">{worker ? 'Editar trabajador' : 'Agregar trabajador'}</p>
      <div className="space-y-4">
        <div>
          <label htmlFor="trab-nombre" className={label}>Nombre</label>
          <input id="trab-nombre" type="text" required minLength={2} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} className={field} />
        </div>
        <div>
          <label htmlFor="trab-cuenta" className={label}>Cuenta de cajero</label>
          <select id="trab-cuenta" value={accountId} onChange={(e) => setAccountId(e.target.value)} className={field}>
            <option value="">Sin cuenta (trabajador normal)</option>
            {opciones.map((c) => <option key={c.id} value={String(c.id)}>{c.email}</option>)}
            {huerfana && <option value={String(worker.account_id)}>Cuenta de cajero eliminada</option>}
          </select>
        </div>
        <div>
          <label htmlFor="trab-pago-dia" className={label}>Pago fijo por día (CUP)</label>
          <input id="trab-pago-dia" type="number" min="0" step="any" inputMode="decimal" value={dailyRate} onChange={(e) => setDailyRate(e.target.value)} className={field} />
        </div>
        {accountId && (
          <div>
            <label htmlFor="trab-porcentaje" className={label}>Porcentaje de lo vendido</label>
            <input id="trab-porcentaje" type="number" min="0" max="100" step="any" inputMode="decimal" value={percent} onChange={(e) => setPercent(e.target.value)} className={field} />
          </div>
        )}
        {error && (
          <div className="flex items-start gap-2 bg-red-50 text-red-700 rounded-xl px-4 py-3 text-sm">
            <AlertTriangle size={16} className="flex-shrink-0 mt-0.5" />
            <p role="alert">{error}</p>
          </div>
        )}
        <div className="flex gap-2 pt-2">
          <button type="submit" disabled={saving} className="flex-1 bg-[#007AFF] text-white font-semibold py-3 rounded-2xl hover:bg-blue-600 active:scale-[0.99] transition-all disabled:opacity-50">
            {saving ? 'Guardando...' : 'Guardar'}
          </button>
          <button type="button" onClick={onCancel} disabled={saving} className="flex-1 bg-gray-100 text-gray-700 font-semibold py-3 rounded-2xl hover:bg-gray-200 active:scale-[0.99] transition-all disabled:opacity-50">
            Cancelar
          </button>
        </div>
      </div>
    </form>
  )
}

// Desglose del pago que devuelve el preview: días × tarifa, % de lo vendido y total.
export function PayBreakdown({ preview }) {
  if (!preview) return null
  return (
    <div className="rounded-xl bg-gray-50 px-4 py-3 text-sm space-y-1">
      {preview.daily_rate > 0 && (
        <div className="flex justify-between gap-3">
          <span className="text-gray-700">{`${plural(preview.days, 'día', 'días')} × ${fmt(preview.daily_rate)}`}</span>
          <span className="tabular-nums">{fmt(preview.fixed_amount)}</span>
        </div>
      )}
      {preview.percent > 0 && (
        <div className="flex justify-between gap-3">
          <span className="text-gray-700">{`${pct(preview.percent)} % de ${fmt(preview.sales_total)} (${plural(preview.sales_count, 'venta', 'ventas')})`}</span>
          <span className="tabular-nums">{fmt(preview.percent_amount)}</span>
        </div>
      )}
      <div className="flex justify-between gap-3 font-bold text-gray-900 border-t border-gray-200 pt-2">
        <span>Total</span>
        <span className="tabular-nums">{fmt(preview.amount)}</span>
      </div>
    </div>
  )
}

// Sin respuesta el servidor pudo haber guardado el pago: el reintento usa el mismo client_payment_id.
const PAGO_CONEXION = 'No se pudo confirmar el pago. Con conexión, toca Pagar otra vez: no se cobrará dos veces.'

// Pagar: calcula el preview, deja elegir el origen del dinero y registra el pago.
// Las respuestas de preview que llegan tarde se descartan (reqRef).
function PayModal({ worker, onClose, onPaid }) {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [days, setDays] = useState('')
  const [preview, setPreview] = useState(null)
  const [previewLoading, setPreviewLoading] = useState(true)
  const [previewError, setPreviewError] = useState('')
  const [source, setSource] = useState('') // 'caja' | 'fuera': sin elegir al abrir
  const [method, setMethod] = useState('efectivo')
  const [submitting, setSubmitting] = useState(false)
  const [payError, setPayError] = useState('')
  const reqRef = useRef(0)
  // Una clave por modal abierto: un reintento tras un corte no paga dos veces.
  const [paymentId] = useState(newId)

  // Sin `from`/`to`/`days` en params, el servidor sugiere esos valores y los adoptamos.
  const loadPreview = (params) => {
    const id = ++reqRef.current
    setPreviewLoading(true)
    setPreviewError('')
    return workersFetch(`/api/accounting/workers/${worker.id}/preview?${new URLSearchParams(params)}`)
      .then(async (res) => {
        if (id !== reqRef.current) return
        if (!res) throw new Error(CONEXION)
        const data = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(data.error || 'No se pudo calcular el pago.')
        setPreview(data)
        if (!('from' in params)) { setFrom(data.from); setTo(data.to) }
        if (!('days' in params)) setDays(String(data.days))
      })
      .catch((err) => {
        if (id !== reqRef.current) return
        setPreview(null)
        setPreviewError(err.message)
      })
      .finally(() => {
        if (id === reqRef.current) setPreviewLoading(false)
      })
  }

  useEffect(() => { loadPreview({}) }, [])

  const changeDates = (f, t) => {
    setFrom(f)
    setTo(t)
    if (f && t) loadPreview({ from: f, to: t })
  }
  const changeDays = (value) => {
    setDays(value)
    if (from && to && value !== '' && Number.isFinite(Number(value))) loadPreview({ from, to, days: value })
  }

  const daysOk = days !== '' && Number.isFinite(Number(days)) && Number(days) >= 0
  const canPay = !!preview && !previewLoading && !previewError && daysOk && preview.amount > 0 && !!source && !submitting
  // Fecha de hoy en Cuba: si "Hasta" es hoy, la venta de hoy puede seguir creciendo.
  const today = businessDate()

  const pagar = async () => {
    if (!canPay) return
    setSubmitting(true)
    setPayError('')
    try {
      const res = await workersFetch(`/api/accounting/workers/${worker.id}/payments`, {
        method: 'POST',
        body: JSON.stringify({ client_payment_id: paymentId, from, to, days: Number(days), source, method, amount: preview.amount }),
      })
      if (!res) throw new Error(PAGO_CONEXION)
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        // Que la caja local vea la extracción; si falla, la próxima sincronización la trae.
        await syncOffline().catch(() => {})
        onPaid()
        return
      }
      if (data.code === 'AMOUNT_CHANGED') {
        setPayError(data.error)
        loadPreview({ from, to, days })
        return
      }
      throw new Error(data.error || 'No se pudo registrar el pago.')
    } catch (err) {
      setPayError(err.message)
    } finally {
      setSubmitting(false)
    }
  }

  const option = (active) => `py-2 px-3 rounded-lg text-sm font-semibold transition-colors ${
    active ? 'bg-[#007AFF] text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
  }`

  return (
    <Modal title={`Pagar a ${worker.name}`} onClose={() => { if (!submitting) onClose() }}>
      <div className="px-6 py-5 space-y-4">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="pago-desde" className={label}>Desde</label>
            <input id="pago-desde" type="date" value={from} onChange={(e) => changeDates(e.target.value, to)} className={field} />
          </div>
          <div>
            <label htmlFor="pago-hasta" className={label}>Hasta</label>
            <input id="pago-hasta" type="date" value={to} onChange={(e) => changeDates(from, e.target.value)} className={field} />
          </div>
        </div>

        <div>
          <label htmlFor="pago-dias" className={label}>Días trabajados</label>
          <input id="pago-dias" type="number" min="0" step="any" inputMode="decimal" value={days} onChange={(e) => changeDays(e.target.value)} className={field} />
        </div>

        {previewLoading && <p className="text-xs text-gray-500">Calculando...</p>}
        {previewError && <p role="alert" className="text-sm text-red-600">{previewError}</p>}
        {!previewLoading && <PayBreakdown preview={preview} />}

        {worker.account_id != null && (
          <div className="space-y-1">
            <p className="text-xs text-gray-500">Cuenta solo las ventas que ya se subieron.</p>
            {to === today && (
              <p className="text-xs text-amber-700">Si hoy se va a seguir vendiendo, paga hasta ayer: lo que se venda después no entra en este pago.</p>
            )}
          </div>
        )}

        <div role="group" aria-labelledby="pago-origen" className="space-y-2">
          <p id="pago-origen" className={label}>¿De dónde sale el dinero?</p>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" aria-pressed={source === 'caja'} onClick={() => setSource('caja')} className={option(source === 'caja')}>De la caja</button>
            <button type="button" aria-pressed={source === 'fuera'} onClick={() => setSource('fuera')} className={option(source === 'fuera')}>De fuera de la caja</button>
          </div>
        </div>

        <div role="group" aria-labelledby="pago-metodo" className="space-y-2">
          <p id="pago-metodo" className={label}>¿Cómo se pagó?</p>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" aria-pressed={method === 'efectivo'} onClick={() => setMethod('efectivo')} className={option(method === 'efectivo')}>Efectivo</button>
            <button type="button" aria-pressed={method === 'transferencia'} onClick={() => setMethod('transferencia')} className={option(method === 'transferencia')}>Transferencia</button>
          </div>
        </div>

        {payError && <p role="alert" className="text-sm text-red-600">{payError}</p>}

        <button
          type="button"
          onClick={pagar}
          disabled={!canPay}
          className="w-full bg-[#007AFF] text-white font-semibold py-3 rounded-2xl hover:bg-blue-600 active:scale-[0.99] transition-all disabled:opacity-50"
        >
          {submitting ? 'Pagando...' : `Pagar ${preview && !previewLoading ? fmt(preview.amount) : ''}`.trim()}
        </button>
      </div>
    </Modal>
  )
}

// Vista "Trabajadores" de Contabilidad: solo con conexión, igual que Cierres.
export default function Trabajadores() {
  const [workers, setWorkers] = useState([])
  const [payments, setPayments] = useState([])
  const [cashiers, setCashiers] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState(null) // trabajador en edición; null = alta
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [paying, setPaying] = useState(null)
  const [removing, setRemoving] = useState(null)
  const [removingBusy, setRemovingBusy] = useState(false)
  const [actionError, setActionError] = useState('')

  const load = () => {
    setLoading(true)
    setError('')
    Promise.all([
      workersFetch('/api/accounting/workers'),
      workersFetch('/api/accounting/workers/payments'),
      workersFetch('/api/auth/cashiers'),
    ])
      .then(async ([w, p, c]) => {
        if (!w?.ok || !p?.ok || !c?.ok) throw new Error(CONEXION)
        setWorkers(await w.json())
        setPayments(await p.json())
        setCashiers(await c.json())
      })
      .catch(() => setError(CONEXION))
      .finally(() => setLoading(false))
  }

  useEffect(() => { load() }, [])

  const openNew = () => { setEditing(null); setFormError(''); setShowForm(true) }
  const openEdit = (w) => { setEditing(w); setFormError(''); setShowForm(true) }
  const closeForm = () => { setShowForm(false); setFormError('') }

  const save = async (body) => {
    setSaving(true)
    setFormError('')
    try {
      const path = editing ? `/api/accounting/workers/${editing.id}` : '/api/accounting/workers'
      const res = await workersFetch(path, { method: editing ? 'PUT' : 'POST', body: JSON.stringify(body) })
      if (!res) throw new Error(CONEXION)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || 'No se pudo guardar el trabajador.')
      setShowForm(false)
      load()
    } catch (err) {
      setFormError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const quitar = async () => {
    setRemovingBusy(true)
    setActionError('')
    try {
      const res = await workersFetch(`/api/accounting/workers/${removing.id}`, { method: 'DELETE' })
      if (!res) throw new Error(CONEXION)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || 'No se pudo quitar el trabajador.')
      setRemoving(null)
      load()
    } catch (err) {
      setRemoving(null)
      setActionError(err.message)
    } finally {
      setRemovingBusy(false)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="w-8 h-8 border-2 border-[#007AFF] border-t-transparent rounded-full animate-spin" />
      </div>
    )
  }
  if (error) {
    return (
      <div className="bg-white rounded-2xl py-12 text-center text-gray-400 shadow-sm px-6 mb-6">
        <WifiOff size={32} className="mx-auto mb-3 opacity-30" />
        <p className="text-sm text-gray-500 mb-3">{error}</p>
        <button onClick={load} className="text-sm font-semibold text-[#007AFF]">Reintentar</button>
      </div>
    )
  }

  // Una cuenta de cajero solo puede ir a un trabajador activo: se ocultan las que ya usa otro.
  const linked = new Set(workers.filter((w) => w.id !== editing?.id).map((w) => w.account_id).filter((id) => id != null))

  return (
    <div>
      {actionError && <p role="alert" className="text-sm text-red-600 mb-3">{actionError}</p>}

      {showForm ? (
        <WorkerForm
          key={editing?.id ?? 'nuevo'}
          worker={editing}
          cashiers={cashiers}
          linked={linked}
          saving={saving}
          error={formError}
          onSave={save}
          onCancel={closeForm}
        />
      ) : (
        <button
          type="button"
          onClick={openNew}
          className="w-full bg-white border border-gray-200 text-gray-700 font-semibold text-sm py-3 rounded-2xl shadow-sm hover:bg-gray-50 active:scale-[0.99] transition-all mb-6"
        >
          + Agregar trabajador
        </button>
      )}

      <h3 className="font-semibold text-gray-900 mb-3">Trabajadores</h3>
      <WorkerRows workers={workers} onPay={setPaying} onEdit={openEdit} onRemove={setRemoving} />

      <h3 className="font-semibold text-gray-900 mb-1">Pagos hechos</h3>
      <p className="text-xs text-gray-500 mb-3">
        Para anular un pago: si salió de la caja, anúlalo en Inicio (antes de cerrar la caja); si salió de fuera, en Gastos del mes.
      </p>
      {payments.length > 0
        ? <PaymentRows payments={payments} />
        : <p className="text-sm text-gray-500">Todavía no has pagado a nadie.</p>}

      {paying && (
        // Al cerrar se recarga: un pago que sí se guardó sin confirmarse aparece igual.
        <PayModal key={paying.id} worker={paying} onClose={() => { setPaying(null); load() }} onPaid={() => { setPaying(null); load() }} />
      )}

      {removing && (
        <Modal title="Quitar trabajador" onClose={() => { if (!removingBusy) setRemoving(null) }}>
          <div className="px-6 py-5">
            <p className="text-sm text-gray-700">
              ¿Quitar a <span className="font-semibold">{removing.name}</span> de la lista? Ya no aparecerá para pagarle.
            </p>
            <div className="flex gap-2 mt-5">
              <button
                type="button"
                onClick={quitar}
                disabled={removingBusy}
                className="flex-1 bg-red-500 text-white font-semibold py-3 rounded-2xl hover:bg-red-600 active:scale-[0.99] transition-all disabled:opacity-50"
              >
                {removingBusy ? 'Quitando...' : 'Quitar'}
              </button>
              <button
                type="button"
                onClick={() => setRemoving(null)}
                disabled={removingBusy}
                className="flex-1 bg-gray-100 text-gray-700 font-semibold py-3 rounded-2xl hover:bg-gray-200 active:scale-[0.99] transition-all disabled:opacity-50"
              >
                Cancelar
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
