import { useState, useEffect, useRef } from 'react'
import { Link, Navigate } from 'react-router-dom'
import { ArrowLeft, Camera, Image as ImageIcon, Trash2, X, AlertTriangle, CheckCircle, WifiOff } from 'lucide-react'
import { apiFetch, isElectron } from '../lib/api'
import { useAuth } from '../context/AuthContext'
import { planOf } from '../lib/plans'
import { buildRows, checkRows, isTracked, toImportItems, withProduct } from '../lib/merchandise'
import { formatQty, roundQty } from '../lib/units'

const MAX_PHOTOS = 3
const MAX_PHOTO_CHARS = 1_200_000 // 3 fotos + texto quedan por debajo de ~4 MB
const INPUT = 'w-full border border-gray-200 rounded-xl px-3 py-2.5 text-base bg-white focus:outline-none focus:border-[#007AFF] focus:ring-1 focus:ring-[#007AFF]'

async function downscale(file) {
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    const canvas = document.createElement('canvas')
    let side = 1600
    for (;;) {
      const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight))
      canvas.width = Math.round(img.naturalWidth * scale)
      canvas.height = Math.round(img.naturalHeight * scale)
      const context = canvas.getContext('2d')
      context.fillStyle = '#fff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(img, 0, 0, canvas.width, canvas.height)
      const data = canvas.toDataURL('image/jpeg', 0.8)
      if (data.length <= MAX_PHOTO_CHARS) return data
      side = Math.round(side * 0.8)
    }
  } finally {
    URL.revokeObjectURL(url)
  }
}

export default function CargarMercancia() {
  const { user } = useAuth()
  if (isElectron() || user?.role === 'cajero' || planOf(user?.plan) !== 'enterprise') return <Navigate to="/products" replace />
  return <CargarContent />
}

function CargarContent() {
  const [products, setProducts] = useState(null)
  const [photos, setPhotos] = useState([])
  const [text, setText] = useState('')
  const [rows, setRows] = useState(null)
  const [busy, setBusy] = useState('') // 'leyendo' | 'guardando'
  const [error, setError] = useState('')
  const [done, setDone] = useState(null)
  const [online, setOnline] = useState(navigator.onLine)
  const saving = useRef(false)

  useEffect(() => {
    apiFetch('/api/products')
      .then(async (r) => {
        const data = await r.json()
        if (!r.ok) throw new Error(data.error)
        setProducts(data)
      })
      .catch((e) => setError(e.message || 'No se pudieron cargar los productos'))
    const update = () => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update) }
  }, [])

  const addPhotos = async (e) => {
    const files = [...e.target.files]
    e.target.value = ''
    setError(files.length > MAX_PHOTOS - photos.length ? `Solo se pueden usar ${MAX_PHOTOS} fotos` : '')
    try {
      const added = await Promise.all(files.slice(0, MAX_PHOTOS - photos.length).map(downscale))
      setPhotos((current) => [...current, ...added].slice(0, MAX_PHOTOS))
    } catch {
      setError('No se pudo abrir la foto. Prueba con otra.')
    }
  }

  const read = async () => {
    setBusy('leyendo'); setError('')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 55_000)
    try {
      const res = await apiFetch('/api/products/read-list', {
        method: 'POST',
        body: JSON.stringify({ ...(photos.length && { images: photos }), ...(text.trim() && { text: text.trim() }) }),
        signal: controller.signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !Array.isArray(data.items)) setError(data.error || 'No se pudo leer la lista. Vuelve a intentar.')
      else if (!data.items.length) setError('No se encontró mercancía en la lista. Prueba con una foto más clara.')
      else setRows(buildRows(data.items, products))
    } catch {
      setError(controller.signal.aborted
        ? 'Tardó demasiado. Revisa tu internet y vuelve a intentar.'
        : 'No hay conexión. Revisa tu internet y vuelve a intentar.')
    } finally {
      clearTimeout(timer)
      setBusy('')
    }
  }

  const checked = rows ? checkRows(rows, products) : []
  const bad = checked.filter((r) => r.errors.length).length

  const save = async () => {
    if (saving.current || !checked.length || bad) return
    saving.current = true
    setBusy('guardando'); setError('')
    try {
      const res = await apiFetch('/api/products/import', {
        method: 'POST',
        body: JSON.stringify({ items: toImportItems(checked), stock_mode: 'sumar' }),
      })
      const data = await res.json()
      if (res.ok) setDone(data)
      else setError(data.error || 'No se pudo guardar')
    } catch {
      setError('No se pudo guardar en este dispositivo. Vuelve a intentar.')
    } finally {
      saving.current = false
      setBusy('')
    }
  }

  const patch = (key, change) => setRows((current) => current.map((r) => (r.key === key ? { ...r, ...change } : r)))

  const errorBox = error && (
    <div role="alert" className="flex items-start gap-2.5 bg-red-50 text-red-700 rounded-2xl px-4 py-3 mb-4 text-sm">
      <AlertTriangle size={18} className="flex-shrink-0 mt-0.5" /><span>{error}</span>
    </div>
  )

  if (done) return (
    <div className="p-5 md:p-8 max-w-2xl mx-auto">
      <div className="bg-green-500 text-white rounded-3xl p-8 text-center shadow-lg shadow-green-200 mb-5">
        <CheckCircle size={40} className="mx-auto mb-3" />
        <p className="text-2xl font-bold">Mercancía cargada</p>
        <p className="opacity-90 mt-1">{done.created} nuevos · {done.updated} actualizados</p>
      </div>
      {done.pending && !online && <p className="text-sm text-amber-700 mb-4">Guardado en este dispositivo. Se sube solo cuando haya conexión.</p>}
      <Link to="/products" className="block text-center w-full bg-[#007AFF] text-white py-4 rounded-2xl font-bold text-lg">Ver productos</Link>
    </div>
  )

  return (
    <div className="p-5 md:p-8 max-w-2xl mx-auto pb-32">
      <div className="flex items-center gap-3 mb-5">
        <Link to="/products" aria-label="Volver a productos" className="p-2 -ml-2 rounded-xl hover:bg-gray-100 text-gray-400"><ArrowLeft size={20} /></Link>
        <h2 className="text-2xl font-bold text-gray-900">Cargar mercancía</h2>
      </div>

      {!rows ? (
        <>
          <div className="bg-white rounded-2xl shadow-sm p-5 mb-3">
            <p className="text-sm text-gray-600 mb-3">Toma foto de la factura (hasta {MAX_PHOTOS}) o pega la lista que te mandaron por WhatsApp. Después revisas todo antes de guardar.</p>
            <div className="grid grid-cols-2 gap-2">
              {[['Tomar foto', Camera, { capture: 'environment' }], ['Elegir de galería', ImageIcon, { multiple: true }]].map(([label, Icon, props]) => (
                <label key={label} className={`flex items-center justify-center gap-2 bg-gray-100 text-gray-700 px-3 py-3 rounded-xl font-semibold text-sm ${photos.length >= MAX_PHOTOS || busy ? 'opacity-40' : 'cursor-pointer'}`}>
                  <Icon size={17} /> {label}
                  <input type="file" accept="image/*" {...props} onChange={addPhotos} disabled={photos.length >= MAX_PHOTOS || !!busy} className="sr-only" />
                </label>
              ))}
            </div>
            {photos.length > 0 && (
              <div className="flex gap-3 mt-3">
                {photos.map((src, i) => (
                  <div key={i} className="relative">
                    <img src={src} alt={`Foto ${i + 1}`} className="w-20 h-20 object-cover rounded-xl border border-gray-200" />
                    <button aria-label={`Quitar foto ${i + 1}`} disabled={!!busy} onClick={() => setPhotos(photos.filter((_, j) => j !== i))} className="absolute -top-2 -right-2 bg-gray-800 text-white rounded-full p-1"><X size={14} /></button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              aria-label="Lista de mercancía"
              value={text}
              onChange={(e) => setText(e.target.value)}
              maxLength={6000}
              rows={5}
              disabled={!!busy}
              placeholder={'O pega aquí la lista:\n24 refrescos a 140\n10 lb de arroz a 200'}
              className={`${INPUT} mt-3`}
            />
          </div>
          {!online && (
            <p className="flex items-center gap-2 bg-amber-50 text-amber-800 rounded-2xl px-4 py-3 mb-4 text-sm">
              <WifiOff size={18} className="flex-shrink-0" /> Para leer la lista hace falta internet. Conéctate y vuelve a intentar.
            </p>
          )}
          {errorBox}
          <button
            onClick={read}
            disabled={!online || !products || !!busy || (!photos.length && !text.trim())}
            className="w-full bg-[#007AFF] text-white py-4 rounded-2xl font-bold text-lg disabled:opacity-40"
          >
            {busy ? 'Leyendo la lista…' : 'Leer lista'}
          </button>
          {busy && (
            <div role="status" className="flex flex-col items-center gap-3 mt-5 text-sm text-gray-500">
              <div className="w-8 h-8 border-2 border-[#007AFF] border-t-transparent rounded-full animate-spin" />
              Puede tardar hasta un minuto. No cierres esta pantalla.
            </div>
          )}
        </>
      ) : (
        <>
          <p className="text-sm text-gray-600 mb-3">Revisa cada producto antes de guardar. La cantidad se <strong>suma</strong> a lo que ya hay.</p>
          {checked.map((r, index) => (
            <Card key={r.key} row={rows[index]} checked={r} products={products} disabled={!!busy}
              onChange={(change) => patch(r.key, change)}
              onRemove={() => setRows(rows.filter((x) => x.key !== r.key))} />
          ))}
          {errorBox}
          {bad > 0 && <p className="text-sm text-red-600 text-center mb-2">Corrige o quita {bad === 1 ? 'la fila marcada' : `las ${bad} filas marcadas`} para guardar.</p>}
          <button onClick={save} disabled={!checked.length || bad > 0 || !!busy} className="w-full bg-[#007AFF] text-white py-4 rounded-2xl font-bold text-lg disabled:opacity-40">
            {busy ? 'Guardando…' : `Cargar ${checked.length} ${checked.length === 1 ? 'producto' : 'productos'}`}
          </button>
          <button onClick={() => { setRows(null); setError('') }} disabled={!!busy} className="w-full text-gray-500 py-3 text-sm">Volver a la foto o la lista</button>
        </>
      )}
    </div>
  )
}

function Card({ row, checked, products, disabled, onChange, onRemove }) {
  const { product, quantity, cost, sale, errors } = checked
  const tracked = isTracked(product)
  const oldCost = product ? Number(product.purchase_price || 0) : null
  const costChanged = product && cost >= 0 && cost !== null && cost !== oldCost
  const finalCost = cost ?? oldCost
  const losing = sale !== null && sale >= 0 && finalCost > 0 && finalCost >= sale
  const unit = product?.unit

  return (
    <fieldset disabled={disabled} className={`bg-white rounded-2xl shadow-sm p-4 mb-3 border ${errors.length ? 'border-red-300' : 'border-transparent'}`}>
      <div className="flex items-start gap-2 mb-3">
        <p className="flex-1 text-sm text-gray-500 break-words">Se leyó: “{row.line}”</p>
        <button onClick={onRemove} aria-label="Quitar fila" className="p-2 -m-2 text-gray-400 hover:text-red-600"><Trash2 size={18} /></button>
      </div>

      <label className="block text-xs font-semibold text-gray-500 mb-2">
        Producto
        <select value={row.product_id ?? ''} className={INPUT}
          onChange={(e) => onChange(withProduct(row, products.find((p) => String(p.id) === e.target.value)))}>
          <option value="">Producto nuevo</option>
          {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>
      {!product && (
        <label className="block text-xs font-semibold text-gray-500 mb-2">
          Nombre
          <input value={row.name} onChange={(e) => onChange({ name: e.target.value })} className={INPUT} />
        </label>
      )}

      <div className="grid grid-cols-3 gap-2 text-xs font-semibold text-gray-500">
        <label className="flex flex-col justify-end">
          Llegaron{unit ? ` (${unit})` : ''}
          <input inputMode={unit ? 'decimal' : 'numeric'} value={tracked ? row.quantity : ''} disabled={!tracked}
            onChange={(e) => onChange({ quantity: e.target.value })} className={INPUT} />
        </label>
        <label className="flex flex-col justify-end">
          Costo{unit ? ` por ${unit}` : ' c/u'}
          <input inputMode="decimal" value={row.unit_cost} placeholder={product ? String(oldCost) : ''}
            onChange={(e) => onChange({ unit_cost: e.target.value })} className={INPUT} />
        </label>
        <label className="flex flex-col justify-end">
          Precio venta
          <input inputMode="decimal" value={row.sale_price} onChange={(e) => onChange({ sale_price: e.target.value })} className={INPUT} />
        </label>
      </div>

      {!tracked && <p className="text-xs text-gray-500 mt-2">Este producto no lleva control de stock: solo se actualizan costo y precio.</p>}
      {tracked && quantity > 0 && (
        <p className="text-sm text-gray-600 mt-2">
          Stock: {formatQty(product?.stock ?? 0, unit)} → <strong>{formatQty(roundQty(Number(product?.stock ?? 0) + quantity), unit)}</strong>
        </p>
      )}
      {losing ? (
        <p className="text-sm font-semibold text-red-700 bg-red-50 rounded-xl px-3 py-2 mt-2">
          {costChanged ? `Antes ${oldCost}, ahora ${cost}. ` : ''}No ganas nada: el costo ({finalCost}) no es menor que el precio de venta ({sale}).
        </p>
      ) : costChanged && (
        <p className="text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2 mt-2">Antes {oldCost}, ahora {cost}. Revisa el precio de venta.</p>
      )}
      {row.note && <p className="text-xs text-amber-700 mt-2">Nota: {row.note}</p>}
      {errors.length > 0 && <p role="alert" className="text-sm text-red-600 mt-2">{errors.join(' · ')}</p>}
    </fieldset>
  )
}
