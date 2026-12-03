// Values and small helpers shared by the Worker's files.

// band and rule color the top of each email and the printed cover sheet.
export const ORGS = {
  GBC: { name: 'Grace Baptist Church', band: '#3D6B2B', rule: '#28481C' },
  ICA: { name: 'Indiana Christian Academy', band: '#1F4E8C', rule: '#15365F' },
  FRH: { name: 'Fire Rescue House', band: '#B81D24', rule: '#7E1318' },
};
export const TYPES = ['Reimbursement', 'Credit card', 'Invoice'];
export const STATUSES = ['New', 'Approved', 'Denied', 'Paid', 'Void'];
export const SECTIONS = ['Expense accounts', 'Designated funds'];
export const NOT_SURE = '?';            // the account staff pick when they leave it to the office
export const NOT_SURE_LABEL = 'Account needed';
export const OFFICE_PENDING = 'Office: pending';
export const OFFICE_SENDING = 'Office: sending';
export const OFFICE_RETRYING = 'Office: retrying';
export const MAX_LINES = 20;

/** An error whose message is meant for the person using the page. */
export class Oops extends Error {}

// ---- Dates: stored and passed around as text ---------------------------------

/** Now in the office's time zone: {date 'YYYY-MM-DD', stamp 'YYYY-MM-DDTHH:MM:SS', short 'M/D h:mm AM'}. */
export function now(tz, at) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(at || new Date()).map((x) => [x.type, x.value]));
  const h = Number(p.hour);
  return {
    date: p.year + '-' + p.month + '-' + p.day,
    stamp: p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':' + p.second,
    short: Number(p.month) + '/' + Number(p.day) + ' ' + (h % 12 || 12) + ':' + p.minute + ' ' + (h >= 12 ? 'PM' : 'AM'),
  };
}

const ymd = (v) => String(v || '').slice(0, 10);
const atNoon = (v) => new Date(ymd(v) + 'T12:00:00Z');

/** "Mon, Nov 2, 2026" */
export function longDate(v) {
  if (!ymd(v)) return '';
  return atNoon(v).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}
/** "Nov 2, 2026" */
export function mediumDate(v) {
  if (!ymd(v)) return '';
  return atNoon(v).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
}
/** "11/2/2026" */
export function shortDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  return m ? Number(m[2]) + '/' + Number(m[3]) + '/' + m[1] : '';
}
/** "2026-10-29" checked and returned, or an error naming what's missing. */
export function parseDate(value, what) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  const d = m ? new Date(value + 'T12:00:00Z') : null;
  if (!d || isNaN(d) || d.toISOString().slice(0, 10) !== value) throw new Oops('Enter ' + (what || 'the date') + '.');
  return value;
}
/** A date in July 2026 through June 2027 -> "2026-27". */
export function fiscalYear(v) {
  const y = Number(ymd(v).slice(0, 4));
  const start = Number(ymd(v).slice(5, 7)) >= 7 ? y : y - 1;
  return start + '-' + String(start + 1).slice(2);
}

// ---- Money and text ------------------------------------------------------------

/** "$1,234.50" or "1234.5" -> 1234.5; anything else -> NaN. */
export function money(value) {
  const n = typeof value === 'number' ? value : Number(String(value || '').replace(/[$,\s]/g, ''));
  return isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}
export function dollars(n) {
  return '$' + Number(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
export function clean(value, max) {
  return String(value === null || value === undefined ? '' : value).trim().slice(0, max);
}
/** Tidies a typed name: trims, single spaces, and capitals if typed all lowercase. */
export function personName(value) {
  let s = clean(value, 60).replace(/\s+/g, ' ');
  if (s && s === s.toLowerCase()) {
    s = s.replace(/(^|[\s'-])([a-z])/g, (m, before, letter) => before + letter.toUpperCase());
  }
  return s;
}
export function cleanEmail(value) {
  const s = String(value || '').trim().toLowerCase();
  return /^[^\s@,;<>]+@[^\s@,;<>]+\.[a-z]{2,}$/.test(s) ? s : '';
}
export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---- Requests ------------------------------------------------------------------

/** "6230 Art", "GBC 5210 Youth" for another organization's account, or "Account needed". */
export function lineLabel(l, org) {
  if (l.qb === NOT_SURE) return NOT_SURE_LABEL;
  return (l.org && l.org !== org ? l.org + ' ' : '') + (l.number ? l.number + ' ' : '') + l.name;
}
/** "6230 Art $40.00; GBC 5210 Youth $5.10", or just "6230 Art" for one account. */
export function accountsText(lines, org) {
  if (lines.length === 1) return lineLabel(lines[0], org);
  return lines.map((l) => lineLabel(l, org) + ' ' + dollars(l.amount)).join('; ');
}
/** True when a credit card purchase went on another organization's card. */
export function otherCard(rec) {
  return rec.type === 'Credit card' && !!ORGS[rec.cardOrg] && rec.cardOrg !== rec.org;
}
export function requestFlags(rec) {
  const flags = [];
  if (otherCard(rec)) flags.push('Paid with ' + rec.cardOrg + ' card');
  if (rec.lines.some((l) => l.qb === NOT_SURE)) flags.push(NOT_SURE_LABEL);
  if (rec.receipt === 'To follow') flags.push('Invoice to follow');
  return flags;
}
export function fileUrls(rec) {
  return String(rec.files || '').split('\n').filter(String);
}
export function fileId(url) {
  const m = /\/d\/([-\w]{25,})/.exec(url) || /[?&]id=([-\w]{25,})/.exec(url);
  return m ? m[1] : '';
}

// ---- Bytes ---------------------------------------------------------------------

export function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
