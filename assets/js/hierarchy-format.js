export const TOTAL_POINTS = 10000;
export const CURRENCY_DIGITS = Object.freeze({BRL: 2, USD: 2, EUR: 2, JPY: 0});

export function parseDecimal(value, digits) {
  const text = value.trim();
  if (!/^\d+(?:[.,]\d+)?$/.test(text)) return null;
  const [whole, fraction = ''] = text.split(/[.,]/);
  if (fraction.length > digits) return null;
  return BigInt(whole + fraction.padEnd(digits, '0'));
}

export function parsePercent(value) {
  if (value.trim() === '') return 0;
  const result = parseDecimal(value, 2);
  return result !== null && result <= BigInt(TOTAL_POINTS) ? Number(result) : null;
}

export function moneyText(value, currency, digits, locale) {
  if (value === null || value === undefined) return '—';
  const minor = BigInt(value);
  const divisor = 10n ** BigInt(digits);
  const format = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  const fraction = (minor % divisor).toString().padStart(digits, '0');
  return format.formatToParts(minor / divisor).map(part =>
    part.type === 'fraction' ? fraction : part.value).join('');
}

export function percentText(points, locale) {
  return new Intl.NumberFormat(locale, {
    style: 'percent', maximumFractionDigits: 2,
  }).format(points / TOTAL_POINTS);
}

export function previewAmounts(total, allocations) {
  const divisor = BigInt(TOTAL_POINTS);
  const amount = BigInt(total);
  const rows = allocations.map(([id, points]) => {
    const numerator = amount * BigInt(points);
    return {id, units: numerator / divisor, remainder: numerator % divisor};
  });
  const sum = allocations.reduce((previous, [, points]) => previous + points, 0);
  if (sum === TOTAL_POINTS) {
    const assigned = rows.reduce((previous, row) => previous + row.units, 0n);
    const byRemainder = rows.slice().sort((left, right) => {
      if (left.remainder !== right.remainder) return left.remainder > right.remainder ? -1 : 1;
      if (left.id === right.id) return 0;
      return left.id < right.id ? -1 : 1;
    });
    for (let i = 0; i < Number(amount - assigned); i++) byRemainder[i].units += 1n;
  }
  return new Map(rows.map(row => [row.id, row.units]));
}

export function sectorPath(start, angle) {
  const x = radians => 120 + 109 * Math.cos(radians);
  const y = radians => 120 + 109 * Math.sin(radians);
  const fullCircle = 2 * Math.PI;
  if (angle >= fullCircle - 0.00001) return 'M120 11 A109 109 0 1 1 120 229 A109 109 0 1 1 120 11Z';
  if (angle <= 0) return '';
  return `M120 120 L${x(start)} ${y(start)} A109 109 0 ${angle > Math.PI ? 1 : 0} 1 ${x(start + angle)} ${y(start + angle)}Z`;
}
