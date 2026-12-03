// Every database query lives in this file, in plain SQL, so the rest of the
// Worker never touches the database directly. A request ("rec") is shaped the
// way the pages use it: {id, org, amount (dollars), date 'YYYY-MM-DD', ...,
// lines: [{org, number, name, qb, amount}]}.

import { NOT_SURE, NOT_SURE_LABEL, OFFICE_PENDING, OFFICE_SENDING, OFFICE_RETRYING } from './util.js';

// Page field -> column.
const COLS = {
  id: 'id', submitted: 'submitted', org: 'org', type: 'type', date: 'date', cardholder: 'cardholder',
  cardOrg: 'card_org', payeeType: 'payee_type', payTo: 'pay_to', description: 'description',
  amount: 'amount_cents', accounts: 'accounts', requestedBy: 'requested_by', email: 'email',
  receipt: 'receipt', files: 'files', status: 'status', approvedBy: 'approved_by', approvedOn: 'approved_on',
  approverNotes: 'approver_notes', issued: 'issued', checkNo: 'check_no', notes: 'notes', inQb: 'in_qb',
  changedAt: 'changed_at', changedBy: 'changed_by', version: 'version', emailed: 'emailed',
};
const FIELDS = Object.keys(COLS);
const cents = (n) => Math.round((Number(n) || 0) * 100);

function toColumn(field, value) {
  if (field === 'amount') return cents(value);
  if (field === 'version') return Number(value) || 1;
  return value === null || value === undefined ? '' : String(value);
}

function fromRow(row) {
  const rec = {};
  FIELDS.forEach((f) => { rec[f] = row[COLS[f]]; });
  rec.amount = (Number(row.amount_cents) || 0) / 100;
  rec.version = Number(row.version) || 1;
  return rec;
}

function lineFromRow(r) {
  return { org: r.org, number: r.number, name: r.name, qb: r.qb, amount: (Number(r.amount_cents) || 0) / 100 };
}

const idNumber = (id) => Number(String(id).replace(/\D/g, '')) || 0;

// ---- Requests ------------------------------------------------------------------

/** One request with its lines, or null. */
export async function getRequest(db, id) {
  const [req, lines] = await db.batch([
    db.prepare('SELECT * FROM requests WHERE id = ?').bind(String(id)),
    db.prepare('SELECT * FROM lines WHERE request_id = ? ORDER BY pos').bind(String(id)),
  ]);
  if (!req.results.length) return null;
  const rec = fromRow(req.results[0]);
  rec.lines = lines.results.map(lineFromRow);
  return rec;
}

/** Every request with its lines, newest first. */
export async function listRequests(db) {
  const [reqs, lines] = await db.batch([
    db.prepare('SELECT * FROM requests ORDER BY num DESC'),
    db.prepare('SELECT * FROM lines ORDER BY request_id, pos'),
  ]);
  const byId = {};
  lines.results.forEach((r) => { (byId[r.request_id] = byId[r.request_id] || []).push(lineFromRow(r)); });
  return reqs.results.map((row) => {
    const rec = fromRow(row);
    rec.lines = byId[rec.id] || [];
    return rec;
  });
}

function insertRequestStatement(db, rec) {
  const names = FIELDS.map((f) => COLS[f]).concat(['num', 'save_token']);
  const values = FIELDS.map((f) => toColumn(f, rec[f])).concat([idNumber(rec.id), '']);
  return db.prepare('INSERT INTO requests (' + names.join(', ') + ') VALUES (' + names.map(() => '?').join(', ') + ')').bind(...values);
}

function lineValues(id, org, l, i) {
  return [id, i, l.org || org, l.number || '', l.qb === NOT_SURE ? NOT_SURE_LABEL : l.name, l.qb, cents(l.amount)];
}

/** Adds a new request and its lines. */
export async function insertRequest(db, rec) {
  const statements = [insertRequestStatement(db, rec)];
  rec.lines.forEach((l, i) => {
    statements.push(db.prepare('INSERT INTO lines (request_id, pos, org, number, name, qb, amount_cents) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(...lineValues(rec.id, rec.org, l, i)));
  });
  await db.batch(statements);
}

/**
 * Saves a changed request, but only if it's still at version `expect` (and
 * still has status `onlyStatus`, if given). The lines and the change log entry
 * are written only when the request itself was: each is tied to this save's
 * token, so a refused save writes nothing. Returns true if it saved.
 * opts: {expect, onlyStatus, lines (omit to leave them), log: {at, who, change}}
 */
export async function saveRequest(db, rec, opts) {
  const token = crypto.randomUUID();
  const fields = FIELDS.filter((f) => f !== 'id');
  let sql = 'UPDATE requests SET ' + fields.map((f) => COLS[f] + ' = ?').join(', ') + ', save_token = ? WHERE id = ? AND version = ?';
  const values = fields.map((f) => toColumn(f, rec[f])).concat([token, rec.id, Number(opts.expect)]);
  if (opts.onlyStatus) { sql += ' AND status = ?'; values.push(opts.onlyStatus); }
  const saved = 'EXISTS (SELECT 1 FROM requests WHERE id = ? AND save_token = ?)';
  const statements = [db.prepare(sql).bind(...values)];
  if (opts.lines) {
    statements.push(db.prepare('DELETE FROM lines WHERE request_id = ? AND ' + saved).bind(rec.id, rec.id, token));
    opts.lines.forEach((l, i) => {
      statements.push(db.prepare('INSERT INTO lines (request_id, pos, org, number, name, qb, amount_cents) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ' + saved)
        .bind(...lineValues(rec.id, rec.org, l, i), rec.id, token));
    });
  }
  if (opts.log) {
    statements.push(db.prepare('INSERT INTO change_log (at, who, request_id, change) SELECT ?, ?, ?, ? WHERE ' + saved)
      .bind(opts.log.at, opts.log.who, rec.id, opts.log.change, rec.id, token));
  }
  const results = await db.batch(statements);
  return results[0].meta.changes === 1;
}

/** Sets In QuickBooks without touching the version. */
export async function setInQb(db, id, value, log) {
  await db.batch([
    db.prepare('UPDATE requests SET in_qb = ? WHERE id = ?').bind(value, id),
    db.prepare('INSERT INTO change_log (at, who, request_id, change) VALUES (?, ?, ?, ?)').bind(log.at, log.who, id, log.change),
  ]);
}

export async function setEmailed(db, id, text) {
  await db.prepare('UPDATE requests SET emailed = ? WHERE id = ?').bind(text, id).run();
}

/** Swaps one piece of the Emailed text for another; true if the piece was there. */
export async function swapEmailed(db, id, from, to) {
  const r = await db.prepare('UPDATE requests SET emailed = replace(emailed, ?, ?) WHERE id = ? AND instr(emailed, ?) > 0')
    .bind(from, to, id, from).run();
  return r.meta.changes === 1;
}

/** IDs of decided requests whose office email was never finished, last changed before `before`. */
export async function stuckOfficeEmails(db, before) {
  const r = await db.prepare('SELECT id, emailed FROM requests WHERE (instr(emailed, ?) > 0 OR instr(emailed, ?) > 0) AND changed_at < ? AND instr(emailed, ?) = 0 LIMIT 10')
    .bind(OFFICE_PENDING, OFFICE_SENDING, before, OFFICE_RETRYING).all();
  return r.results;
}

export async function log(db, at, who, id, change) {
  await db.prepare('INSERT INTO change_log (at, who, request_id, change) VALUES (?, ?, ?, ?)').bind(at, who, id || '', change).run();
}

/** Hands out the next request number, once. */
export async function takeNextId(db) {
  const row = await db.prepare("UPDATE counters SET value = value + 1 WHERE name = 'NEXT_ID' RETURNING value").first();
  if (!row) throw new Error('NEXT_ID is missing from the counters table.');
  return row.value - 1;
}

// ---- Lists ---------------------------------------------------------------------

export async function readAccounts(db) {
  const r = await db.prepare('SELECT * FROM accounts ORDER BY pos').all();
  return r.results.map((a) => ({ org: a.org, section: a.section, group: a.grp, number: a.number, name: a.name, qb: a.qb, active: !!a.active }));
}

export async function readCardholders(db) {
  const r = await db.prepare('SELECT * FROM cardholders ORDER BY pos').all();
  return r.results.map((c) => ({ org: c.org, name: c.name, active: !!c.active }));
}

export async function readNotify(db) {
  const r = await db.prepare('SELECT * FROM notify_emails ORDER BY pos').all();
  return r.results.map((p) => ({ email: p.email, name: p.name }));
}

/** Runs statements in batches small enough for the database. */
async function runAll(db, statements) {
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
}

/** Replaces a whole list. The delete and the first rows go together, and lists are short. */
async function replaceList(db, table, columns, rows, logEntry) {
  const statements = [db.prepare('DELETE FROM ' + table)];
  rows.forEach((row, i) => {
    statements.push(db.prepare('INSERT INTO ' + table + ' (pos, ' + columns.join(', ') + ') VALUES (?' + ', ?'.repeat(columns.length) + ')').bind(i, ...row));
  });
  if (logEntry) statements.push(db.prepare('INSERT INTO change_log (at, who, request_id, change) VALUES (?, ?, ?, ?)').bind(logEntry.at, logEntry.who, '', logEntry.change));
  if (statements.length <= 90) await db.batch(statements);
  else await runAll(db, statements);
}

export function replaceAccounts(db, rows, logEntry) {
  return replaceList(db, 'accounts', ['org', 'section', 'grp', 'number', 'name', 'qb', 'active'],
    rows.map((a) => [a.org, a.section, a.group, a.number, a.name, a.qb, a.active ? 1 : 0]), logEntry);
}
export function replaceCardholders(db, rows, logEntry) {
  return replaceList(db, 'cardholders', ['org', 'name', 'active'], rows.map((c) => [c.org, c.name, c.active ? 1 : 0]), logEntry);
}
export function replaceNotify(db, rows, logEntry) {
  return replaceList(db, 'notify_emails', ['email', 'name'], rows.map((p) => [p.email, p.name]), logEntry);
}

// ---- Settings ------------------------------------------------------------------

/** {folder, office_link, test_email, approver_name, approver_email, google_error} */
export async function readSettings(db) {
  const r = await db.prepare('SELECT key, value FROM settings').all();
  const out = {};
  r.results.forEach((s) => { out[s.key] = String(s.value || '').trim(); });
  return out;
}

export async function setSetting(db, key, value) {
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .bind(key, String(value)).run();
}

// ---- Staff code misses -----------------------------------------------------------

/** Wrong codes counted in the 10-minute window that's open now. */
export async function codeMisses(db, name, nowMs) {
  const row = await db.prepare('SELECT count, window_start FROM code_misses WHERE name = ?').bind(name).first();
  return row && nowMs - row.window_start < 600000 ? row.count : 0;
}

export async function addCodeMiss(db, name, nowMs) {
  await db.prepare('INSERT INTO code_misses (name, count, window_start) VALUES (?, 1, ?) ' +
    'ON CONFLICT (name) DO UPDATE SET count = CASE WHEN ? - window_start < 600000 THEN count + 1 ELSE 1 END, ' +
    'window_start = CASE WHEN ? - window_start < 600000 THEN window_start ELSE ? END')
    .bind(name, nowMs, nowMs, nowMs, nowMs).run();
}

// ---- Drive folders already found ---------------------------------------------------

export async function cachedFolder(db, parentId, name) {
  const row = await db.prepare('SELECT folder_id FROM drive_folders WHERE parent_id = ? AND name = ?').bind(parentId, name).first();
  return row ? row.folder_id : '';
}
export async function cacheFolder(db, parentId, name, folderId) {
  await db.prepare('INSERT INTO drive_folders (parent_id, name, folder_id) VALUES (?, ?, ?) ON CONFLICT (parent_id, name) DO UPDATE SET folder_id = excluded.folder_id')
    .bind(parentId, name, folderId).run();
}
export async function forgetFolders(db) {
  await db.prepare('DELETE FROM drive_folders').run();
}

// ---- Office users ----------------------------------------------------------------

export async function officeUser(db, email) {
  return db.prepare('SELECT email, name FROM office_users WHERE email = ?').bind(String(email).toLowerCase()).first();
}

export async function readOfficeUsers(db) {
  const r = await db.prepare('SELECT email, name FROM office_users ORDER BY name COLLATE NOCASE, email').all();
  return r.results.map((u) => ({ email: u.email, name: u.name }));
}

/** Replaces the office user list, with its change log entry, in one batch. */
export async function replaceOfficeUsers(db, rows, logEntry) {
  const statements = [db.prepare('DELETE FROM office_users')];
  rows.forEach((u) => statements.push(db.prepare('INSERT INTO office_users (email, name) VALUES (?, ?)').bind(u.email, u.name)));
  if (logEntry) statements.push(db.prepare('INSERT INTO change_log (at, who, request_id, change) VALUES (?, ?, ?, ?)').bind(logEntry.at, logEntry.who, '', logEntry.change));
  await db.batch(statements);
}

// ---- One-time import from the Sheet --------------------------------------------------

/**
 * Replaces every request, line, list and log entry with what came from the
 * Sheet. data: {requests (recs with lines), accounts, cardholders, notify,
 * log: [{at, who, id, change}], nextId}. Settings and office users are left
 * alone.
 */
export async function importAll(db, data) {
  const statements = ['requests', 'lines', 'accounts', 'cardholders', 'notify_emails', 'change_log']
    .map((t) => db.prepare('DELETE FROM ' + t));
  data.requests.forEach((rec) => {
    statements.push(insertRequestStatement(db, rec));
    rec.lines.forEach((l, i) => {
      statements.push(db.prepare('INSERT INTO lines (request_id, pos, org, number, name, qb, amount_cents) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(...lineValues(rec.id, rec.org, l, i)));
    });
  });
  data.accounts.forEach((a, i) => {
    statements.push(db.prepare('INSERT INTO accounts (pos, org, section, grp, number, name, qb, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(i, a.org, a.section, a.group, a.number, a.name, a.qb, a.active ? 1 : 0));
  });
  data.cardholders.forEach((c, i) => {
    statements.push(db.prepare('INSERT INTO cardholders (pos, org, name, active) VALUES (?, ?, ?, ?)').bind(i, c.org, c.name, c.active ? 1 : 0));
  });
  data.notify.forEach((p, i) => {
    statements.push(db.prepare('INSERT INTO notify_emails (pos, email, name) VALUES (?, ?, ?)').bind(i, p.email, p.name));
  });
  data.log.forEach((e) => {
    statements.push(db.prepare('INSERT INTO change_log (at, who, request_id, change) VALUES (?, ?, ?, ?)').bind(e.at, e.who, e.id, e.change));
  });
  statements.push(db.prepare("UPDATE counters SET value = ? WHERE name = 'NEXT_ID'").bind(Number(data.nextId)));
  await runAll(db, statements);
}

export async function counts(db) {
  const out = {};
  for (const t of ['requests', 'lines', 'accounts', 'cardholders', 'notify_emails', 'change_log']) {
    out[t] = (await db.prepare('SELECT COUNT(*) AS n FROM ' + t).first()).n;
  }
  out.nextId = (await db.prepare("SELECT value FROM counters WHERE name = 'NEXT_ID'").first()).value;
  return out;
}
