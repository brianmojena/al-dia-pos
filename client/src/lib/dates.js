// El servidor devuelve las fechas como 'YYYY-MM-DD HH:MM:SS' en UTC, sin
// sufijo de zona. `new Date(...)` sobre ese texto lo interpreta como hora
// LOCAL, así que las ventas se mostraban corridas varias horas y se agrupaban
// bajo el día equivocado. Basta con decirle al navegador que es UTC.
//
// Lo mismo vale para las filas que traen la 'T' de ISO pero tampoco dicen la
// zona (datos de demostración y filas viejas): antes se dejaban pasar tal cual
// y JavaScript las leía como hora local, así que la misma venta aparecía a una
// hora en la pantalla y a otra en el Excel del mes, que lo resuelve el
// servidor (ver server/lib/businessDay.js). Solo se respeta la zona cuando el
// texto la trae de verdad.
// Cuba no atrasó la hora en noviembre de 2026 y sigue en UTC−4 hasta el
// 2027-11-07 (IANA 2026f). Los motores sin esa versión aplican UTC−5.
// shortcut: UTC−4 fijo también antes de marzo de 2026; no hay datos tan viejos.
export const CUBA_ZONE = Date.now() < Date.parse('2027-11-07T05:00:00Z') ? 'Etc/GMT+4' : 'America/Havana'

const TIENE_ZONA = /(Z|[+-]\d{2}:?\d{2})$/

export const parseServerDate = (value) => {
  if (!value) return null
  const s = String(value).trim().replace(' ', 'T')
  const d = new Date(TIENE_ZONA.test(s) ? s : `${s}Z`)
  return Number.isNaN(d.getTime()) ? null : d
}

export const formatTime = (value) =>
  parseServerDate(value)?.toLocaleTimeString('es-ES', { timeZone: CUBA_ZONE, hour: '2-digit', minute: '2-digit' }) ?? '—'

export const formatDayLabel = (value) =>
  parseServerDate(value)?.toLocaleDateString('es-ES', {
    timeZone: CUBA_ZONE, weekday: 'long', day: 'numeric', month: 'long',
  }) ?? '—'

export const formatDateTime = (value) =>
  parseServerDate(value)?.toLocaleString('es-ES', {
    timeZone: CUBA_ZONE, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  }) ?? '—'

// Fechas de calendario ('YYYY-MM-DD', sin hora): se calculan y formatean en UTC
// para que la zona del dispositivo no las corra un día.
const calendarDate = (value) => new Date(`${value}T00:00:00Z`)

/** Días que se pueden elegir como llegada de mercancía: hoy y los 3 anteriores. */
export const receivedDayOptions = (today) => [{ value: '', label: 'Hoy' }, ...[1, 2, 3].map((back) => {
  const date = calendarDate(today)
  date.setUTCDate(date.getUTCDate() - back)
  const label = date.toLocaleDateString('es-ES', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }).replace(',', '')
  return { value: date.toISOString().slice(0, 10), label: back === 1 ? `Ayer, ${label}` : label }
})]

export const formatReceivedOn = (value) =>
  calendarDate(value).toLocaleDateString('es-ES', { timeZone: 'UTC', day: 'numeric', month: 'short' })
