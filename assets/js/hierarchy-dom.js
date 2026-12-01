import {CURRENCY_DIGITS, moneyText} from './hierarchy-format.js';

export function el(tag, text, className) {
  const result = document.createElement(tag);
  if (text != null) result.textContent = text;
  if (className) result.className = className;
  return result;
}

export function button(text, handler, className) {
  const result = el('button', text, className);
  result.type = 'button';
  result.addEventListener('click', handler);
  return result;
}

export function link(text, hash, className) {
  const result = el('a', text, className);
  result.href = hash;
  return result;
}

export function term(description, value) {
  const result = el('div');
  result.append(el('dt', description), el('dd', value));
  return result;
}

export function budgetHash(section, id) {
  return `#${section === 'mine' ? 'mine' : 'explore'}/${encodeURIComponent(id)}`;
}

export function moneyFor(item, value, locale) {
  if (!item.currency || value == null) return '—';
  try {
    return moneyText(value, item.currency, item.minor_digits ?? CURRENCY_DIGITS[item.currency] ?? 2, locale);
  } catch {
    return '—';
  }
}

export function formatDate(value, locale) {
  const date = new Date(value || '');
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(locale, {dateStyle: 'medium', timeStyle: 'short'}).format(date);
}
