// What the pages ask for. Each action takes the page's JSON body and returns
// the JSON answer, the same shapes the Apps Script version gave.
//
//   Staff page (staff code):  load, submit
//   Approval page (link key): approveLoad, approveReceipt, approveDecide, approveNotify
//   Office page (sign-in):    officeLoad, officeSave, officeQb, officeAttach,
//                             officeReceipt, officeSettings, importSheet

import * as DB from './db.js';
import * as G from './google.js';
import { sendApprovalRequest, sendOfficeNotice, sendDenied, sendCopy } from './email.js';
import {
  ORGS, TYPES, STATUSES, SECTIONS, NOT_SURE, NOT_SURE_LABEL, OFFICE_PENDING, OFFICE_SENDING, OFFICE_RETRYING, MAX_LINES,
  Oops, now, shortDate, parseDate, fiscalYear, money, dollars, clean, personName, cleanEmail, accountsText,
  fileUrls, fileId, bytesToBase64, base64ToBytes,
} from './util.js';

const MAX_BAD_CODES = 20;         // wrong codes allowed per 10 minutes, across all phones
const MAX_RECEIPT_CHARS = 14e6;   // about 10 MB of PDF once decoded; the pages shrink bigger files first

// ---- Who's asking ----------------------------------------------------------------

/**
 * Checks the staff code, refusing everything for 10 minutes after too many
 * wrong ones.
 */
export async function staffCodeIsRight(env, code) {
  const expected = String(env.STAFF_CODE || '').trim();
  if (!expected) throw new Oops('The staff code hasn’t been set up yet. Tell the business office.');
  const misses = await DB.codeMisses(env.DB, 'STAFF_CODE', Date.now());
  if (misses >= MAX_BAD_CODES) throw new Oops('Too many wrong codes. Wait 10 minutes and try again.');
  if (sameText(String(code || '').trim(), expected)) return true;
  await DB.addCodeMiss(env.DB, 'STAFF_CODE', Date.now());
  return false;
}

export function importKeyIsRight(env, key) {
  const expected = String(env.IMPORT_KEY || '');
  return env.ALLOW_IMPORT === 'true' && expected.length >= 20 && sameText(String(key || ''), expected);
}

/** Compares two strings without stopping at the first difference. */
function sameText(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return diff === 0;
}

/**
 * The key in a request's approval link: HMAC-SHA256 of the ID, web-safe
 * base64, first 24 characters. Only the Worker can make it, so the link works
 * for that one request and can't be guessed for another. It matches the keys
 * the Apps Script version put in its emails, so those links still work.
 */
export async function approvalKey(env, id) {
  if (!env.APPROVAL_SECRET) throw new Oops('Approval links haven’t been set up yet. Tell the business office.');
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(env.APPROVAL_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(String(id))));
  return bytesToBase64(sig).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 24);
}

/** The request an approval page asks about, if its link is right. */
async function approvalRequest(env, body) {
  const id = String(body.id || '');
  if (!/^PR-\d+$/.test(id) || !sameText(String(body.key || ''), await approvalKey(env, id))) {
    throw new Oops('This approval link isn’t complete. Open it again from the email.');
  }
  return findRequest(env, id);
}

async function findRequest(env, id) {
  const rec = await DB.getRequest(env.DB, String(id || ''));
  if (!rec) throw new Oops('Request ' + id + ' isn’t in the system. Reload the page.');
  return rec;
}

// ---- Settings ----------------------------------------------------------------------

/** {name, email} of the person who approves requests, or null when no approver email is set. */
function approverOf(settings) {
  const email = cleanEmail(settings.approver_email);
  if (!email) return null;
  return { email: email, name: personName(settings.approver_name) || email };
}

/** What the email senders need. */
async function mailContext(env, settings) {
  settings = settings || await DB.readSettings(env.DB);
  const notify = (await DB.readNotify(env.DB)).filter((p) => p.email.indexOf('@') > 0);
  return { env: env, settings: settings, notify: notify, approver: approverOf(settings), today: now(env.TIMEZONE).date };
}

/** The approval page for a request: approve/#PR-1001/key, next to the office page. */
async function approvalLink(env, settings, id) {
  const office = (settings.office_link || env.SITE_URL + '/office/').replace(/#.*$/, '');
  return office.replace(/office\/?(index\.html)?$/, '').replace(/\/?$/, '/') + 'approve/#' + id + '/' + await approvalKey(env, id);
}

// ---- Staff page ------------------------------------------------------------------

/** The lists the staff page shows: active accounts and cardholders by organization. */
export async function staffConfig(env) {
  const accounts = {};
  const cardholders = {};
  Object.keys(ORGS).forEach((org) => { accounts[org] = []; cardholders[org] = []; });
  const [allAccounts, allCards] = await Promise.all([DB.readAccounts(env.DB), DB.readCardholders(env.DB)]);
  allAccounts.forEach((a) => {
    if (a.active && accounts[a.org]) accounts[a.org].push({ qb: a.qb, section: a.section, group: a.group, number: a.number, name: a.name });
  });
  allCards.forEach((c) => { if (c.active && cardholders[c.org]) cardholders[c.org].push(c.name); });
  return { status: 'ok', accounts: accounts, cardholders: cardholders };
}

/**
 * Saves one request from the staff page: the receipt PDF to Drive, the
 * request and its accounts to the database, then the emails.
 */
export async function submitRequest(env, form, receipt) {
  form = form || {};
  const settings = await DB.readSettings(env.DB);
  const rec = checkRequest(form, false, await DB.readAccounts(env.DB));
  rec.requestedBy = personName(form.requestedBy);
  if (!rec.requestedBy) throw new Oops('Enter your name.');
  // The email is optional: it's only there when the person asked for a copy.
  rec.email = cleanEmail(form.email);
  if (String(form.email || '').trim() && !rec.email) throw new Oops('Check your email address.');
  const toFollow = rec.type === 'Invoice' && !!form.receiptToFollow;
  const pdf = receiptBytes(receipt, !toFollow);
  if (pdf && !G.folderIdFromLink(settings.folder)) {
    throw new Oops('The Purchase Orders folder isn’t set up yet. Ask the business office.');
  }

  rec.id = 'PR-' + await DB.takeNextId(env.DB);
  rec.submitted = now(env.TIMEZONE).stamp;
  rec.status = 'New';
  rec.receipt = pdf ? 'Attached' : 'To follow';
  rec.files = '';
  rec.version = 1;
  rec.emailed = 'Sending';
  if (pdf) rec.files = (await saveReceipt(env, settings, pdf, rec, 0)).url;
  await DB.insertRequest(env.DB, rec);

  // The approver sees it first. Without one, it goes straight to the office.
  const ctx = await mailContext(env, settings);
  const [first, copy] = await Promise.all([
    ctx.approver ? approvalLink(env, settings, rec.id).then((link) => sendApprovalRequest(ctx, rec, pdf, link))
      : sendOfficeNotice(ctx, rec, pdf ? [pdf] : []),
    rec.email ? sendCopy(ctx, rec, pdf) : { status: 'Copy: not asked for', sent: false },
  ]);
  await DB.setEmailed(env.DB, rec.id, first.status + '; ' + copy.status);
  return { status: 'saved', id: rec.id, notified: first.names, copySent: copy.sent };
}

/**
 * Checks and tidies the request fields shared by both pages. Office edits may
 * use accounts that are no longer active. Returns a record with lines
 * [{org, qb, number, name, amount}].
 */
function checkRequest(form, office, accounts) {
  const rec = {};
  rec.org = String(form.org || '');
  if (!ORGS[rec.org]) throw new Oops('Pick the organization: GBC, ICA or FRH.');
  rec.type = String(form.type || '');
  if (TYPES.indexOf(rec.type) === -1) throw new Oops('Pick reimbursement, credit card or invoice.');
  rec.date = parseDate(form.date, rec.type === 'Invoice' ? 'the invoice date' : 'the date of purchase');
  rec.cardholder = rec.type === 'Credit card' ? personName(form.cardholder) : '';
  if (rec.type === 'Credit card' && !rec.cardholder) throw new Oops('Pick whose card was used.');
  // Staff sometimes buy for one organization on another's card.
  rec.cardOrg = rec.type === 'Credit card' ? (ORGS[form.cardOrg] ? String(form.cardOrg) : rec.org) : '';
  rec.payeeType = rec.type === 'Reimbursement' ? 'Individual' : rec.type === 'Credit card' ? 'Vendor'
    : (form.payeeType === 'Individual' ? 'Individual' : 'Vendor');
  rec.payTo = clean(form.payTo, 120);
  if (!rec.payTo) {
    throw new Oops(rec.type === 'Reimbursement' ? 'Enter who should be reimbursed.'
      : rec.type === 'Credit card' ? 'Enter the store or vendor.' : 'Enter who the check is made out to.');
  }
  rec.description = clean(form.description, 2000);
  if (!rec.description) throw new Oops('Describe what was bought and what it’s for.');
  rec.amount = money(form.amount);
  if (!(rec.amount > 0)) throw new Oops('Enter the amount.');
  if (rec.amount > 1000000) throw new Oops('That amount is too large. Check it and try again.');

  rec.lines = checkLines(rec.org, rec.amount, form.lines, accounts, (a) => a.active || office);
  rec.accounts = accountsText(rec.lines, rec.org);
  return rec;
}

/**
 * Checks a request's accounts, [{qb, org, amount}], against the account
 * lists. A line can use another organization's account, for a purchase split
 * between ministries; without org it's the request's organization.
 * allowed(account) says which accounts may be used. Returns
 * [{org, qb, number, name, amount}] adding up to amount.
 */
function checkLines(org, amount, lines, accounts, allowed) {
  const known = {};
  accounts.forEach((a) => { if (allowed(a)) known[a.org + '|' + a.qb] = a; });
  lines = (Array.isArray(lines) ? lines : []).slice(0, MAX_LINES + 1);
  if (!lines.length) throw new Oops('Pick an account.');
  if (lines.length > MAX_LINES) throw new Oops('A request can be split across at most ' + MAX_LINES + ' accounts.');
  const out = lines.map((l) => {
    l = l || {};
    const qb = String(l.qb || '');
    const lineOrg = ORGS[l.org] ? String(l.org) : org;
    const each = lines.length === 1 ? amount : money(l.amount);
    if (!(each > 0)) throw new Oops('Enter an amount for each account.');
    if (qb === NOT_SURE) return { org: lineOrg, qb: NOT_SURE, number: '', name: NOT_SURE_LABEL, amount: each };
    if (!qb) throw new Oops(lines.length === 1 ? 'Pick an account.' : 'Pick an account for each line.');
    const a = known[lineOrg + '|' + qb];
    // A page opened before the office changed the list may still offer an old account.
    if (!a) throw new Oops('"' + qb + '" isn’t on the ' + lineOrg + ' account list any more. Reload the page and pick again.');
    return { org: lineOrg, qb: a.qb, number: a.number, name: a.name, amount: each };
  });
  const cents = out.reduce((n, l) => n + Math.round(l.amount * 100), 0);
  if (cents !== Math.round(amount * 100)) {
    throw new Oops('The accounts add up to ' + dollars(cents / 100) + ', not ' + dollars(amount) + '.');
  }
  return out;
}

/** The PDF the page made, as bytes, or null if there's none and none is needed. */
function receiptBytes(receipt, required) {
  const data = receipt && typeof receipt.pdf === 'string' ? receipt.pdf : '';
  if (!data) {
    if (required) throw new Oops('Add a picture or PDF of the receipt.');
    return null;
  }
  if (data.length > MAX_RECEIPT_CHARS) throw new Oops('The receipt is too large to send. Remove a page or two and try again.');
  let bytes;
  try { bytes = base64ToBytes(data); } catch (err) { bytes = new Uint8Array(0); }
  if (String.fromCharCode.apply(null, bytes.subarray(0, 4)) !== '%PDF') throw new Oops('The receipt didn’t come through as a PDF. Try adding it again.');
  return bytes;
}

// ---- Receipts in Drive --------------------------------------------------------------

/** "2026-11-02 ICA PR-1001 - Walmart - $45.10 - Jane Smith.pdf"; n > 0 adds " (n+1)". */
function receiptName(rec, n) {
  const name = rec.date + ' ' + rec.org + ' ' + rec.id + ' - ' +
    rec.payTo + ' - ' + dollars(rec.amount) + ' - ' + rec.requestedBy + (n ? ' (' + (n + 1) + ')' : '');
  return name.replace(/^'/, '').replace(/[\\/:*?"<>|#%\u0000-\u001f]/g, '-').slice(0, 200) + '.pdf';
}

/** Purchase Orders/ICA/2026-27, making the folders the first time. July starts a fiscal year. */
async function receiptFolder(env, settings, rec) {
  const root = G.folderIdFromLink(settings.folder);
  if (!root) throw new Oops('The Purchase Orders folder isn’t set up yet. Ask the business office.');
  return G.childFolder(env, await G.childFolder(env, root, rec.org), fiscalYear(rec.date));
}

/** Saves a receipt PDF in its organization's fiscal year folder. Returns {id, url, name}. */
async function saveReceipt(env, settings, bytes, rec, n) {
  try {
    try {
      return await G.uploadPdf(env, await receiptFolder(env, settings, rec), receiptName(rec, n), bytes);
    } catch (err) {
      if (err instanceof Oops || err.status !== 404) throw err;
      // A remembered folder was deleted in Drive: look them up again.
      await DB.forgetFolders(env.DB);
      return await G.uploadPdf(env, await receiptFolder(env, settings, rec), receiptName(rec, n), bytes);
    }
  } catch (err) {
    if (err instanceof Oops) throw err;
    console.error('Could not save the receipt for ' + rec.id + ': ' + err.message);
    throw G.driveOops(err);
  }
}

/**
 * After an office edit, renames the receipts and moves them if the
 * organization or fiscal year changed. In test mode only files already under
 * the Purchase Orders folder set now are touched, so trying things out on a
 * copy of the real requests can't rename or move the real receipts.
 */
async function refileReceipts(env, rec) {
  const urls = fileUrls(rec);
  if (!urls.length) return;
  try {
    const settings = await DB.readSettings(env.DB);
    const root = G.folderIdFromLink(settings.folder);
    const folder = await receiptFolder(env, settings, rec);
    for (let i = 0; i < urls.length; i++) {
      const id = fileId(urls[i]);
      if (!id) continue;
      try {
        const file = await G.fileInfo(env, id);
        const parent = (file.parents || [])[0] || '';
        if (cleanEmail(settings.test_email) && !(await isUnder(env, parent, root))) {
          console.log('Test mode: left ' + file.name + ' alone, it isn’t in the test folder.');
          continue;
        }
        const name = receiptName(rec, i);
        const move = parent !== folder;
        if (file.name !== name || move) await G.updateFile(env, id, file.name !== name ? name : '', move ? folder : '', move ? parent : '');
      } catch (err) {
        console.error('Could not refile ' + urls[i] + ': ' + err.message);
      }
    }
  } catch (err) {
    console.error('Could not refile the receipts for ' + rec.id + ': ' + err.message);
  }
}

/** True if folder id is root or within three levels below it. */
async function isUnder(env, id, root) {
  for (let i = 0; i < 3 && id; i++) {
    if (id === root) return true;
    id = ((await G.fileInfo(env, id)).parents || [])[0] || '';
  }
  return id === root;
}

/** [{name, type, data}] for each of a request's receipt files, data as base64. */
async function receiptFiles(env, rec) {
  const files = await Promise.all(fileUrls(rec).map(async (url) => {
    const id = fileId(url);
    if (!id) return null;
    try {
      const [info, bytes] = await Promise.all([G.fileInfo(env, id), G.fileBytes(env, id)]);
      return { name: info.name, type: info.mimeType, data: bytesToBase64(bytes) };
    } catch (err) {
      console.error('Could not open ' + url + ': ' + err.message);
      if (/^Google token/.test(err.message)) throw G.driveOops(err);
      throw new Oops('The receipt for ' + rec.id + ' couldn’t be opened. It may have been moved or deleted in Drive.');
    }
  }));
  return files.filter(Boolean);
}

/** A request's receipt files from Drive, as bytes; one that can't be opened is left out. */
async function driveReceipts(env, rec) {
  const all = await Promise.all(fileUrls(rec).map(async (url) => {
    try {
      return await G.fileBytes(env, fileId(url));
    } catch (err) {
      console.error('Could not open ' + url + ': ' + err.message);
      return null;
    }
  }));
  return all.filter(Boolean);
}

// ---- Approval page ------------------------------------------------------------------

/** A request as the approval page gets it: without the office's notes. */
function forApprover(rec) {
  const out = Object.assign({}, rec);
  delete out.notes;
  delete out.emailed;
  return out;
}

/**
 * What the approval page shows: the request, every organization's accounts
 * (for a split between ministries), and the approver's name.
 */
export async function approveLoad(env, body) {
  const rec = await approvalRequest(env, body);
  const used = rec.lines.map((l) => (l.org || rec.org) + '|' + l.qb);
  const accounts = (await DB.readAccounts(env.DB))
    .filter((a) => a.active || used.indexOf(a.org + '|' + a.qb) !== -1)
    .map((a) => ({ org: a.org, qb: a.qb, section: a.section, group: a.group, number: a.number, name: a.name }));
  const approver = approverOf(await DB.readSettings(env.DB));
  return { status: 'ok', request: forApprover(rec), accounts: accounts, approver: approver ? approver.name : '' };
}

/** The receipt files, for the approval page to show. */
export async function approveReceipt(env, body) {
  return { status: 'ok', files: await receiptFiles(env, await approvalRequest(env, body)) };
}

/**
 * Approves or denies a request from the approval page. body: {id, key,
 * decision: 'approve' or 'deny', lines, notes, version and asIs (from Yes,
 * Approve: keep the accounts, and only approve that version), notify}.
 * Approving sets the accounts; denying needs a note. It answers as soon as
 * the request is saved, with Emailed saying "Office: pending". The page then
 * asks for approveNotify, which emails the office; with notify (Yes, Approve,
 * whose page may already be closed) the email goes out right after this
 * answers. Only a New request can be decided: anything else comes back as it
 * is, so a second tap or an old email can't change it.
 */
export async function approveDecide(env, body, later) {
  const deny = body.decision === 'deny';
  const notes = clean(body.notes, 2000);
  if (deny && !notes) throw new Oops('Add a note saying why it’s denied.');
  const old = await approvalRequest(env, body);
  const approver = approverOf(await DB.readSettings(env.DB)) || { name: 'Approver' };
  if (old.status !== 'New') return { status: 'decided', request: forApprover(old) };
  // From Yes, Approve: only the request the email showed.
  if (body.version && Number(body.version) !== Number(old.version)) return { status: 'changed', request: forApprover(old) };

  const rec = Object.assign({}, old);
  const oldLines = old.lines;
  if (!deny && body.asIs) {
    if (!oldLines.length || oldLines.some((l) => l.qb === NOT_SURE)) throw new Oops('Pick the ministry account.');
  } else if (!deny) {
    rec.lines = checkLines(old.org, Number(old.amount), body.lines, await DB.readAccounts(env.DB),
      (a) => a.active || oldLines.some((l) => l.qb === a.qb && (l.org || old.org) === a.org));
    if (rec.lines.some((l) => l.qb === NOT_SURE)) {
      throw new Oops(rec.lines.length > 1 ? 'Pick an account for each line.' : 'Pick the ministry account.');
    }
    rec.accounts = accountsText(rec.lines, rec.org);
  }
  const at = now(env.TIMEZONE);
  rec.status = deny ? 'Denied' : 'Approved';
  rec.approvedBy = approver.name;
  rec.approvedOn = at.date;
  rec.approverNotes = notes;
  rec.changedAt = at.stamp;
  rec.changedBy = approver.name;
  rec.version = Number(old.version || 1) + 1;
  const changes = ['Status: New -> ' + rec.status];
  const before = oldLines.length ? accountsText(oldLines, old.org) : String(old.accounts || '');
  if (deny || body.asIs) rec.accounts = before;
  if (before !== rec.accounts) changes.push('Accounts: ' + (before || '(blank)') + ' -> ' + rec.accounts);
  if (notes) changes.push('Note: ' + notes);
  rec.emailed = [String(old.emailed || ''), (deny ? 'Denied, ' : 'Approved, ') + OFFICE_PENDING].filter(String).join('; ');

  const saved = await DB.saveRequest(env.DB, rec, {
    expect: old.version,
    onlyStatus: 'New',
    lines: before !== rec.accounts ? rec.lines : null,
    log: { at: at.stamp, who: approver.name + ' (approval page)', change: changes.join('; ') },
  });
  if (!saved) {
    // Someone else changed or decided it in the same moment.
    const current = await findRequest(env, old.id);
    return { status: current.status !== 'New' ? 'decided' : 'changed', request: forApprover(current) };
  }
  if (body.notify) later(notifyPending(env, rec.id, OFFICE_PENDING));
  return { status: 'saved', request: forApprover(rec) };
}

/**
 * Emails the office about a request the approver just decided, once: the page
 * asks for it right after approveDecide answers. Emailed goes from "Office:
 * pending" to "Office: sending" and then to how the email went, so a second
 * ask sends nothing, and one that never finished shows on the office page.
 */
export async function approveNotify(env, body) {
  const rec = await approvalRequest(env, body);
  return notifyPending(env, rec.id, OFFICE_PENDING);
}

/**
 * Sends a decided request's office email if its Emailed text still has
 * `from` in it. Claiming it (pending -> sending) is one database statement,
 * so two asks at once send one email.
 */
async function notifyPending(env, id, from, mark) {
  mark = mark || OFFICE_SENDING;
  if (!(await DB.swapEmailed(env.DB, id, from, mark))) return { status: 'ok', sent: false };
  let status;
  try {
    const rec = await findRequest(env, id);
    const ctx = await mailContext(env);
    const sent = rec.status === 'Denied' ? await sendDenied(ctx, rec) : await sendOfficeNotice(ctx, rec, await driveReceipts(env, rec));
    status = sent.status;
  } catch (err) {
    console.error('Office email for ' + id + ': ' + (err.stack || err.message));
    status = 'Office: failed (' + err.message + ')';
  }
  await DB.swapEmailed(env.DB, id, mark, status);
  return { status: 'ok', sent: true };
}

/**
 * Hourly: an office email that was claimed but never finished (the Worker
 * was cut off mid-send) gets one more try. It's marked "retrying" first, so
 * a request that can't be sent isn't tried forever.
 */
export async function retryStuckEmails(env) {
  const before = now(env.TIMEZONE, new Date(Date.now() - 10 * 60000)).stamp;
  for (const row of await DB.stuckOfficeEmails(env.DB, before)) {
    const from = row.emailed.indexOf(OFFICE_SENDING) !== -1 ? OFFICE_SENDING : OFFICE_PENDING;
    await notifyPending(env, row.id, from, OFFICE_RETRYING);
  }
}

// ---- Office page ------------------------------------------------------------------

/** Everything the office page shows: every request with its lines, and the lists it manages. */
export async function officeLoad(env, user) {
  const [requests, accounts, cardholders, notify, settings, officeUsers] = await Promise.all([
    DB.listRequests(env.DB), DB.readAccounts(env.DB), DB.readCardholders(env.DB), DB.readNotify(env.DB), DB.readSettings(env.DB),
    DB.readOfficeUsers(env.DB),
  ]);
  return {
    status: 'ok',
    requests: requests,
    accounts: accounts,
    cardholders: cardholders,
    notify: notify,
    officeUsers: officeUsers,
    approver: (approverOf(settings) || {}).name || '',
    folderSet: !!G.folderIdFromLink(settings.folder),
    testMode: cleanEmail(settings.test_email),
    googleError: settings.google_error || '',
    user: { name: user.name, email: user.email },
  };
}

/**
 * Saves the office's changes to one request. body: {id, version, form, lines}.
 * If someone else saved it since the page loaded it, nothing is saved and the
 * current request comes back instead.
 */
export async function officeSave(env, body, who, later) {
  const form = body.form || {};
  form.lines = body.lines;
  const old = await findRequest(env, body.id);
  if (Number(body.version) !== Number(old.version)) return { status: 'conflict', request: old };
  const settings = await DB.readSettings(env.DB);

  const rec = checkRequest(form, true, await DB.readAccounts(env.DB));
  rec.requestedBy = personName(form.requestedBy);
  if (!rec.requestedBy) throw new Oops('Enter who requested it.');
  rec.email = cleanEmail(form.email);
  ['id', 'submitted', 'files', 'emailed', 'inQb', 'receipt'].forEach((k) => { rec[k] = old[k]; });
  rec.notes = clean(form.notes, 2000);
  rec.checkNo = clean(form.checkNo, 30);

  rec.status = String(form.status || old.status);
  if (STATUSES.indexOf(rec.status) === -1) throw new Oops('Unknown status: ' + rec.status);
  rec.approvedBy = old.approvedBy;
  rec.approvedOn = old.approvedOn;
  rec.approverNotes = old.approverNotes;
  rec.issued = form.issued ? parseDate(form.issued, 'the date issued') : '';
  if (rec.status === 'Paid' && !rec.issued) throw new Oops('Enter the date the payment was issued.');
  const at = now(env.TIMEZONE);
  // Approving or denying here records who did it, and takes the place of an
  // earlier decision the other way (with its note).
  const decision = (s) => (s === 'Approved' || s === 'Paid' ? 'yes' : s === 'Denied' ? 'no' : '');
  const decided = decision(rec.status);
  if (decided && (!rec.approvedBy || decided !== (decision(old.status) || decided))) {
    rec.approvedBy = who;
    rec.approvedOn = at.date;
    rec.approverNotes = clean(form.approverNotes, 2000);
    if (rec.status === 'Denied' && !rec.approverNotes) throw new Oops('Add a note saying why it’s denied.');
  }
  // Approving or denying here emails the office, the same as the approval
  // page does, when there's an approver (without one, the office already
  // had the request and is deciding it itself).
  const tell = (rec.status === 'Approved' || rec.status === 'Denied') && decision(old.status) !== decided && !!approverOf(settings);
  if (tell) rec.emailed = [String(old.emailed || ''), rec.status + ', ' + OFFICE_PENDING].filter(String).join('; ');
  if (rec.status === 'New') {
    rec.approvedBy = '';
    rec.approvedOn = '';
    rec.approverNotes = '';
  }
  rec.changedAt = at.stamp;
  rec.changedBy = who;
  rec.version = Number(old.version || 1) + 1;

  const changes = describeChanges(old, rec);
  if (!changes.length) return { status: 'saved', request: old, unchanged: true };
  if (rec.approverNotes && rec.approverNotes !== old.approverNotes) changes.push('Note: ' + rec.approverNotes);
  const saved = await DB.saveRequest(env.DB, rec, {
    expect: old.version,
    lines: rec.lines,
    log: { at: at.stamp, who: who, change: changes.join('; ') },
  });
  if (!saved) return { status: 'conflict', request: await findRequest(env, rec.id) };

  later(refileReceipts(env, rec));
  // The save already went through; a failed email shows as "Office email not sent".
  if (tell) await notifyPending(env, rec.id, OFFICE_PENDING);
  return { status: 'saved', request: await findRequest(env, rec.id) };
}

/** "Status: New -> Approved", one entry per field the office changed. */
function describeChanges(old, rec) {
  const labels = {
    org: 'Org', type: 'Type', date: 'Purchase Date', cardholder: 'Cardholder', cardOrg: 'Card Org', payeeType: 'Payee Type',
    payTo: 'Pay To', description: 'Description', amount: 'Amount', requestedBy: 'Requested By', email: 'Requester Email',
    status: 'Status', issued: 'Date Issued', checkNo: 'Check #', notes: 'Office Notes',
  };
  const show = (k, v) => {
    if (v === null || v === undefined || v === '') return '';
    if (k === 'date' || k === 'issued') return shortDate(v) || String(v);
    if (k === 'amount') return dollars(v);
    return String(v).replace(/^'/, '');
  };
  const changes = [];
  Object.keys(labels).forEach((k) => {
    const a = show(k, old[k]);
    const b = show(k, rec[k]);
    if (a !== b) changes.push(labels[k] + ': ' + (a || '(blank)') + ' -> ' + (b || '(blank)'));
  });
  const before = old.lines.length ? accountsText(old.lines, old.org) : String(old.accounts || '');
  if (before !== rec.accounts) changes.push('Accounts: ' + (before || '(blank)') + ' -> ' + rec.accounts);
  return changes;
}

/**
 * Marks a request as entered in QuickBooks, or not: {id, inQb}. The field gets
 * who marked it and when. It doesn't change the request's version, so it
 * never makes someone's open edits on the same request conflict.
 */
export async function officeQb(env, body, who) {
  const rec = await findRequest(env, body.id);
  const at = now(env.TIMEZONE);
  const value = body.inQb ? who + ', ' + shortDate(at.date) : '';
  if (!!rec.inQb === !!value) return { status: 'ok', inQb: String(rec.inQb || '') };
  await DB.setInQb(env.DB, rec.id, value, { at: at.stamp, who: who, change: value ? 'In QuickBooks' : 'Not in QuickBooks' });
  return { status: 'ok', inQb: value };
}

/** A request's receipt files, for printing with its cover sheet: [{name, type, data}]. */
export async function officeReceipt(env, body) {
  return { status: 'ok', files: await receiptFiles(env, await findRequest(env, body.id)) };
}

/** Adds a receipt PDF to a request (an invoice that came later, or another page). */
export async function officeAttach(env, body, who) {
  const pdf = receiptBytes(body.receipt, true);
  const settings = await DB.readSettings(env.DB);
  let rec = await findRequest(env, body.id);
  const file = await saveReceipt(env, settings, pdf, rec, fileUrls(rec).length);
  // If someone saves the request in the same moment, add the file to their version.
  for (let tries = 0; ; tries++) {
    const at = now(env.TIMEZONE);
    const next = Object.assign({}, rec, {
      files: fileUrls(rec).concat([file.url]).join('\n'),
      receipt: 'Attached',
      changedAt: at.stamp,
      changedBy: who,
      version: Number(rec.version || 1) + 1,
    });
    const saved = await DB.saveRequest(env.DB, next, {
      expect: rec.version,
      log: { at: at.stamp, who: who, change: 'Attached receipt ' + file.name },
    });
    if (saved) break;
    if (tries >= 3) throw new Oops('The receipt was saved in Drive, but the request was busy. Reload the page and attach it again.');
    rec = await findRequest(env, body.id);
  }
  return { status: 'saved', request: await findRequest(env, body.id) };
}

/** Replaces the account, cardholder or notify list with the one from the office page. */
export async function officeSettings(env, body, user) {
  const who = user.name;
  const at = now(env.TIMEZONE).stamp;
  if (Array.isArray(body.accounts)) {
    const seen = {};
    const rows = body.accounts.map((a) => {
      a = a || {};
      const org = String(a.org || '');
      if (!ORGS[org]) throw new Oops('An account has no organization.');
      const name = clean(a.name, 100);
      if (!name) throw new Oops('Every account needs a name.');
      const number = clean(a.number, 10);
      const group = clean(a.group, 100);
      const qb = clean(a.qb, 200) || (group ? group.replace(/^\d+\s*/, '') + ':' : '') + name;
      if (seen[org + qb]) throw new Oops(org + ' has two accounts with the QuickBooks name "' + qb + '".');
      seen[org + qb] = true;
      return { org: org, section: SECTIONS.indexOf(a.section) === -1 ? SECTIONS[0] : a.section, group: group, number: number, name: name, qb: qb, active: a.active !== false };
    });
    await DB.replaceAccounts(env.DB, rows, { at: at, who: who, change: 'Account list saved (' + rows.length + ' accounts)' });
  }
  if (Array.isArray(body.cardholders)) {
    const rows = body.cardholders.map((c) => {
      c = c || {};
      if (!ORGS[c.org]) throw new Oops('A cardholder has no organization.');
      return { org: c.org, name: personName(c.name), active: c.active !== false };
    }).filter((c) => c.name);
    await DB.replaceCardholders(env.DB, rows, { at: at, who: who, change: 'Cardholder list saved (' + rows.length + ' names)' });
  }
  if (Array.isArray(body.notify)) {
    const rows = body.notify.map((p) => {
      p = p || {};
      const email = cleanEmail(p.email);
      if (!email) throw new Oops('"' + p.email + '" isn’t an email address.');
      return { email: email, name: personName(p.name) };
    });
    await DB.replaceNotify(env.DB, rows, { at: at, who: who, change: 'Notify emails saved: ' + rows.map((r) => r.email).join(', ') });
  }
  if (Array.isArray(body.officeUsers)) {
    const me = (await saveOfficeUsers(env, body.officeUsers, user, at)).find((u) => u.email === user.email);
    user = { email: user.email, name: me.name };
  }
  return officeLoad(env, user);
}

// Cloudflare Access lets in any ICA Google account; this list decides which of
// them get past the sign-in. New names have to be ICA accounts, since no other
// account can sign in.
const OFFICE_DOMAIN = '@indianachristianacademy.org';

async function saveOfficeUsers(env, list, user, at) {
  const before = await DB.readOfficeUsers(env.DB);
  const had = {};
  before.forEach((u) => { had[u.email] = u.name; });
  const seen = {};
  const rows = list.map((u) => {
    u = u || {};
    const typed = String(u.email || '').trim();
    const lower = typed.toLowerCase();
    const email = lower in had ? lower : cleanEmail(typed).toLowerCase();
    if (!email) throw new Oops('"' + typed + '" isn\u2019t an email address.');
    if (!(email in had) && !email.endsWith(OFFICE_DOMAIN)) throw new Oops(email + ' can\u2019t sign in here. Only ' + OFFICE_DOMAIN.slice(1) + ' Google accounts can.');
    if (seen[email]) throw new Oops(email + ' is listed twice.');
    seen[email] = true;
    const name = personName(u.name);
    if (!name) throw new Oops('Give ' + email + ' a name. It\u2019s what the change log shows.');
    return { email: email, name: name };
  });
  if (!seen[user.email]) throw new Oops('You can\u2019t take yourself off the list. Ask someone else on it to do that.');
  const added = rows.filter((u) => !(u.email in had)).map((u) => u.email + ' (' + u.name + ')');
  const removed = before.filter((u) => !seen[u.email]).map((u) => u.email);
  const renamed = rows.filter((u) => u.email in had && had[u.email] !== u.name).map((u) => u.email + ' is now ' + u.name);
  const parts = [];
  if (added.length) parts.push('added ' + added.join(', '));
  if (removed.length) parts.push('removed ' + removed.join(', '));
  if (renamed.length) parts.push(renamed.join(', '));
  if (parts.length) await DB.replaceOfficeUsers(env.DB, rows, { at: at, who: user.name, change: 'Office users: ' + parts.join('; ') });
  return rows;
}

// ---- One-time import from the Sheet ----------------------------------------------------

// Requests tab: page field -> column header.
const SHEET_FIELDS = {
  id: 'ID', submitted: 'Submitted', org: 'Org', type: 'Type', date: 'Purchase Date', cardholder: 'Cardholder',
  cardOrg: 'Card Org', payeeType: 'Payee Type', payTo: 'Pay To', description: 'Description', amount: 'Amount',
  accounts: 'Accounts', requestedBy: 'Requested By', email: 'Requester Email', receipt: 'Receipt',
  files: 'Receipt Files', status: 'Status', approvedBy: 'Approved By', approvedOn: 'Approved On',
  approverNotes: 'Approver Notes', issued: 'Date Issued', checkNo: 'Check #', notes: 'Office Notes',
  inQb: 'In QuickBooks', changedAt: 'Changed At', changedBy: 'Changed By', version: 'Version', emailed: 'Emailed',
};
const SHEET_SETTINGS = {
  'Purchase Orders folder': 'folder', 'Office page link': 'office_link', 'Test mode: send all email to': 'test_email',
  'Approver name': 'approver_name', 'Approver email': 'approver_email',
};

/** A Sheets date (days since 12/30/1899, in the Sheet's own time zone) as 'YYYY-MM-DDTHH:MM:SS'. */
function sheetStamp(v) {
  if (typeof v === 'number') return new Date(Math.round((v - 25569) * 86400) * 1000).toISOString().slice(0, 19);
  const s = String(v === null || v === undefined ? '' : v).trim();
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) return m[3] + '-' + ('0' + m[1]).slice(-2) + '-' + ('0' + m[2]).slice(-2) + 'T12:00:00';
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? (s + 'T12:00:00').slice(0, 19) : '';
}
const sheetDate = (v) => sheetStamp(v).slice(0, 10);
const cell = (v) => String(v === null || v === undefined ? '' : v).trim();
const yes = (v) => !/^(no|n|false)$/i.test(cell(v));

/**
 * Reads the live Sheet's tabs and replaces what's in the database with them.
 * body: {sheetId, nextId, settings (true to also copy the approver), folder
 * ('test' files receipts in a TEST folder inside the Sheet's Purchase Orders
 * folder, 'live' in that folder itself; left out, the folder isn't changed)}.
 * The office link and test mode are never copied. Only runs while
 * ALLOW_IMPORT is "true".
 */
export async function importSheet(env, body) {
  if (env.ALLOW_IMPORT !== 'true') throw new Oops('Importing is switched off.');
  const sheetId = G.folderIdFromLink(body.sheetId);
  if (!sheetId) throw new Oops('Give the Sheet’s link or ID.');
  const tabs = await G.sheetTabs(env, sheetId, ['Requests', 'Lines', 'Accounts', 'Cardholders', 'Notify Emails', 'Settings', 'Change Log']);

  const head = (tabs.Requests[0] || []).map(cell);
  const col = {};
  Object.keys(SHEET_FIELDS).forEach((k) => { col[k] = head.indexOf(SHEET_FIELDS[k]); });
  const lines = {};
  tabs.Lines.slice(1).forEach((r) => {
    const id = cell(r[0]);
    if (!id) return;
    (lines[id] = lines[id] || []).push({ org: cell(r[1]), number: cell(r[2]), name: cell(r[3]), qb: cell(r[4]), amount: Number(r[5]) || 0 });
  });
  const requests = tabs.Requests.slice(1).map((row) => {
    const rec = {};
    Object.keys(SHEET_FIELDS).forEach((k) => { rec[k] = col[k] === -1 ? '' : row[col[k]]; });
    ['date', 'approvedOn', 'issued'].forEach((k) => { rec[k] = sheetDate(rec[k]); });
    ['submitted', 'changedAt'].forEach((k) => { rec[k] = typeof rec[k] === 'number' ? sheetStamp(rec[k]) : (sheetStamp(rec[k]) || ''); });
    Object.keys(rec).forEach((k) => { if (k !== 'amount' && k !== 'version') rec[k] = cell(rec[k]); });
    rec.amount = Number(rec.amount) || 0;
    rec.version = Number(rec.version) || 1;
    rec.lines = lines[rec.id] || [];
    return rec;
  }).filter((r) => /^PR-\d+$/.test(r.id));

  const accounts = tabs.Accounts.slice(1).map((r) => ({
    org: cell(r[0]), section: SECTIONS.indexOf(cell(r[1])) === -1 ? SECTIONS[0] : cell(r[1]), group: cell(r[2]), number: cell(r[3]),
    name: cell(r[4]), qb: cell(r[5]) || cell(r[4]), active: yes(r[6]),
  })).filter((a) => ORGS[a.org] && a.name);
  const cardholders = tabs.Cardholders.slice(1).map((r) => ({ org: cell(r[0]), name: cell(r[1]), active: yes(r[2]) }))
    .filter((c) => ORGS[c.org] && c.name);
  const notify = tabs['Notify Emails'].slice(1).map((r) => ({ email: cell(r[0]), name: cell(r[1]) })).filter((p) => p.email.indexOf('@') > 0);
  const log = tabs['Change Log'].slice(1).map((r) => ({ at: sheetStamp(r[0]), who: cell(r[1]), id: cell(r[2]), change: cell(r[3]) }))
    .filter((e) => e.change);
  const top = requests.reduce((n, r) => Math.max(n, Number(r.id.slice(3))), 1000);
  const nextId = Number(body.nextId) || top + 1;
  if (nextId <= top) throw new Oops('The next request number has to be above PR-' + top + '.');

  await DB.importAll(env.DB, { requests: requests, accounts: accounts, cardholders: cardholders, notify: notify, log: log, nextId: nextId });
  const sheetSettings = {};
  tabs.Settings.slice(1).forEach((r) => { if (SHEET_SETTINGS[cell(r[0])]) sheetSettings[SHEET_SETTINGS[cell(r[0])]] = cell(r[1]); });
  if (body.settings) {
    await DB.setSetting(env.DB, 'approver_name', sheetSettings.approver_name || '');
    await DB.setSetting(env.DB, 'approver_email', sheetSettings.approver_email || '');
  }
  if (body.folder === 'test' || body.folder === 'live') {
    const root = G.folderIdFromLink(sheetSettings.folder);
    if (!root) throw new Oops('The Sheet has no Purchase Orders folder on its Settings tab.');
    const id = body.folder === 'test' ? await G.childFolder(env, root, 'TEST') : root;
    await DB.setSetting(env.DB, 'folder', 'https://drive.google.com/drive/folders/' + id);
  }
  const settings = await DB.readSettings(env.DB);
  return {
    status: 'ok', imported: await DB.counts(env.DB),
    sheet: { approver: sheetSettings.approver_name || '', testMode: !!sheetSettings.test_email, folderSet: !!sheetSettings.folder },
    now: { folder: settings.folder, testEmail: settings.test_email, approver: settings.approver_name },
  };
}
