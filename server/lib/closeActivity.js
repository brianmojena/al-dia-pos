const { instantFrom, shopLocalTime } = require('./businessDay');

const LATE_SALE_MINUTES = 5;
const GAP_MINUTES = 90;
const END_WINDOW_MINUTES = 90;

const MIN = 60_000;
const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Cómo fue el día de una caja, solo a partir de datos ya leídos (sin BD).
 * Es un indicio, no una prueba: describe, nunca concluye. Las horas son las de
 * la tienda (America/Havana vía businessDay, que respeta el horario de verano).
 */
function computeActivity({ close, sales = [], events = [], corrections = [], stockEntries = [], withdrawals = [], expenses = [] }) {
  const rows = sales
    .map((s) => ({ ...s, at: instantFrom(s.created_at), total: Number(s.total) || 0 }))
    .filter((s) => s.at)
    .sort((a, b) => a.at - b.at || a.id - b.id);

  const byHour = new Map();
  for (const s of rows) {
    const hour = Number(shopLocalTime(s.created_at).slice(0, 2));
    const h = byHour.get(hour) || { hour, sales: 0, total: 0 };
    h.sales += 1; h.total = round2(h.total + s.total);
    byHour.set(hour, h);
  }
  const hourly = [...byHour.values()].sort((a, b) => a.hour - b.hour);

  const gaps = [];
  for (let i = 1; i < rows.length; i++) {
    const minutes = Math.round((rows[i].at - rows[i - 1].at) / MIN);
    if (minutes > GAP_MINUTES) gaps.push({ from: shopLocalTime(rows[i - 1].created_at), to: shopLocalTime(rows[i].created_at), minutes });
  }

  const dayTotal = round2(rows.reduce((sum, s) => sum + s.total, 0));
  const closedAt = instantFrom(close?.closed_at) || rows.at(-1)?.at;
  const tail = closedAt ? rows.filter((s) => s.at >= closedAt - END_WINDOW_MINUTES * MIN) : [];
  const tailTotal = round2(tail.reduce((sum, s) => sum + s.total, 0));
  const endLoad = {
    minutes: END_WINDOW_MINUTES, sales: tail.length, total: tailTotal,
    pct: dayTotal > 0 ? Math.round((tailTotal / dayTotal) * 100) : 0,
  };

  // Históricos sin received_at: no hay dato (null), no ceros.
  const lags = rows.filter((s) => instantFrom(s.received_at))
    .map((s) => ({ total: s.total, minutes: (instantFrom(s.received_at) - s.at) / MIN }));
  const lateRows = lags.filter((l) => l.minutes > LATE_SALE_MINUTES);
  const late = lags.length === 0 ? null : {
    count: lateRows.length,
    total: round2(lateRows.reduce((sum, l) => sum + l.total, 0)),
    maxLagMinutes: Math.max(0, Math.round(Math.max(...lags.map((l) => l.minutes)))),
  };

  const bigSales = [...rows].sort((a, b) => b.total - a.total).slice(0, 3)
    .map((s) => ({ id: s.id, at: s.created_at, total: s.total, cash_received: s.cash_received ?? null }));

  const count = (kind) => events.filter((e) => e.kind === kind).length;
  const cart = events.length === 0 ? null : {
    removed_lines: count('cart_remove'), qty_down: count('cart_qty_down'), cleared_carts: count('cart_clear'),
    value: round2(events.reduce((sum, e) => sum + (Number(e.amount) || 0), 0)),
  };

  return {
    hourly, gaps, endLoad, late, bigSales, cart,
    corrections: {
      voids: corrections.filter((c) => c.action === 'anular').length,
      stock_adjustments: stockEntries.length,
      withdrawals: withdrawals.length,
      expenses: expenses.length,
    },
  };
}

module.exports = { LATE_SALE_MINUTES, GAP_MINUTES, END_WINDOW_MINUTES, computeActivity };
