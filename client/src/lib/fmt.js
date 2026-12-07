// '$ 1.234' para las cifras contables: es-ES, sin decimales. Contabilidad
// e Inicio mostraban dinero con esta misma línea copiada;
// ahora todos leen de acá para que el formato no se diverga.
export const fmtMoney = (n) => '$ ' + new Intl.NumberFormat('es-ES', { maximumFractionDigits: 0 }).format(Math.round(Number(n) || 0))
