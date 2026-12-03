// Google, as business@indianachristianacademy.org: Gmail to send, Drive to
// file receipts in the Business Office shared drive, and Sheets for the
// one-time import. One OAuth refresh token for that account covers all three.

import * as DB from './db.js';
import { Oops, now, bytesToBase64 } from './util.js';

let tokenCache = { value: '', exp: 0 };
let errorNoted = null; // what google_error was last set to by this instance

export function connected(env) {
  return !!env.GOOGLE_REFRESH_TOKEN;
}

/**
 * An access token, kept for most of its hour. A refusal (the account's
 * password changed, or access was taken away) is written to settings so the
 * office page can say so.
 */
async function accessToken(env) {
  if (tokenCache.value && Date.now() < tokenCache.exp - 60000) return tokenCache.value;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = data.error_description || data.error || String(res.status);
    if (data.error === 'invalid_grant') await noteError(env, 'Google sign-in for the business office account stopped working on ' + now(env.TIMEZONE).short + ' (' + why + ').');
    throw new Error('Google token: ' + why);
  }
  tokenCache = { value: data.access_token, exp: Date.now() + data.expires_in * 1000 };
  await noteError(env, '');
  return tokenCache.value;
}

async function noteError(env, text) {
  if (errorNoted === text) return;
  try {
    if (text || (await DB.readSettings(env.DB)).google_error) await DB.setSetting(env.DB, 'google_error', text);
    errorNoted = text;
  } catch (err) {
    console.error('Could not note the Google error: ' + err.message);
  }
}

async function call(env, url, init) {
  const token = await accessToken(env);
  init = init || {};
  init.headers = Object.assign({ Authorization: 'Bearer ' + token }, init.headers || {});
  return fetch(url, init);
}

async function jsonCall(env, url, init) {
  const res = await call(env, url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error((data.error && data.error.message) || 'Google ' + res.status);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---- Gmail ---------------------------------------------------------------------

const wrap = (s) => s.replace(/.{1,76}/g, '$&\r\n');
const utf8 = (s) => bytesToBase64(new TextEncoder().encode(s));
const encWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + utf8(s) + '?=');
const header = (s) => String(s).replace(/[\r\n]+/g, ' ').trim();

/** m: {to: [..], replyTo, subject, text, html, attachments: [{name, bytes}]} */
function mime(env, m) {
  const mix = 'mix_' + crypto.randomUUID();
  const alt = 'alt_' + crypto.randomUUID();
  const lines = [
    'From: "' + encWord(header(env.MAIL_FROM_NAME || '')) + '" <' + env.MAIL_FROM + '>',
    'To: ' + m.to.map((a) => '<' + header(a) + '>').join(', '),
  ];
  if (m.replyTo) lines.push('Reply-To: ' + header(m.replyTo));
  lines.push(
    'Subject: ' + encWord(header(m.subject)),
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="' + mix + '"',
    '',
    '--' + mix,
    'Content-Type: multipart/alternative; boundary="' + alt + '"',
    '',
    '--' + alt,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap(utf8(m.text)),
    '--' + alt,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap(utf8(m.html)),
    '--' + alt + '--');
  (m.attachments || []).forEach((a) => {
    const name = encWord(header(a.name).replace(/"/g, ''));
    lines.push(
      '--' + mix,
      'Content-Type: application/pdf; name="' + name + '"',
      'Content-Disposition: attachment; filename="' + name + '"',
      'Content-Transfer-Encoding: base64',
      '',
      wrap(bytesToBase64(a.bytes)));
  });
  lines.push('--' + mix + '--', '');
  return lines.join('\r\n');
}

/** Sends one email. Throws with Google's reason if it can't. Without a Google connection (local preview) it's only logged. */
export async function sendMail(env, m) {
  if (!connected(env)) {
    console.log('[mail not sent: Google is not connected] To: ' + m.to.join(', ') + '\nSubject: ' + m.subject +
      '\nAttachments: ' + (m.attachments || []).map((a) => a.name + ' (' + a.bytes.length + ' bytes)').join(', ') + '\n\n' + m.text);
    return;
  }
  await jsonCall(env, 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media', {
    method: 'POST',
    headers: { 'Content-Type': 'message/rfc822' },
    body: mime(env, m),
  });
}

// ---- Drive ---------------------------------------------------------------------

const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const ALL = 'supportsAllDrives=true';

export function folderIdFromLink(link) {
  const m = /[-\w]{25,}/.exec(String(link || ''));
  return m ? m[0] : '';
}

// Local preview has no Google connection: files are kept in memory so the
// pages can be tried out end to end. Nothing here runs once Google is connected.
const fake = new Map();
function fakeFolder(parentId, name) {
  for (const [id, f] of fake) if (f.folder && f.parents[0] === parentId && f.name === name) return id;
  const id = 'localfolder' + String(fake.size).padStart(20, '0');
  fake.set(id, { folder: true, name: name, parents: [parentId] });
  return id;
}

/** The folder called name inside parent, made if it isn't there. Remembered in the database. */
export async function childFolder(env, parentId, name) {
  if (!connected(env)) return fakeFolder(parentId, name);
  const known = await DB.cachedFolder(env.DB, parentId, name);
  if (known) return known;
  const q = "'" + parentId + "' in parents and name = '" + name.replace(/['\\]/g, '\\$&') +
    "' and mimeType = 'application/vnd.google-apps.folder' and trashed = false";
  const found = await jsonCall(env, DRIVE + '?' + ALL + '&includeItemsFromAllDrives=true&fields=files(id)&q=' + encodeURIComponent(q));
  let id = found.files && found.files[0] && found.files[0].id;
  if (!id) {
    const made = await jsonCall(env, DRIVE + '?' + ALL + '&fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }),
    });
    id = made.id;
  }
  await DB.cacheFolder(env.DB, parentId, name, id);
  return id;
}

/** Saves a PDF in a folder. Returns {id, url, name}. */
export async function uploadPdf(env, folderId, name, bytes) {
  if (!connected(env)) {
    const id = 'localfile' + String(fake.size).padStart(22, '0');
    fake.set(id, { name: name, parents: [folderId], bytes: bytes, mimeType: 'application/pdf' });
    return { id: id, name: name, url: 'https://drive.google.com/file/d/' + id + '/view?usp=drivesdk' };
  }
  const boundary = 'up_' + crypto.randomUUID();
  const head = '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify({ name: name, parents: [folderId], mimeType: 'application/pdf' }) +
    '\r\n--' + boundary + '\r\nContent-Type: application/pdf\r\n\r\n';
  const tail = '\r\n--' + boundary + '--';
  const file = await jsonCall(env, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&' + ALL + '&fields=id,name,webViewLink', {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
    body: new Blob([head, bytes, tail]),
  });
  return { id: file.id, name: file.name, url: file.webViewLink || 'https://drive.google.com/file/d/' + file.id + '/view?usp=drivesdk' };
}

/** {id, name, mimeType, parents} */
export async function fileInfo(env, id) {
  if (!connected(env)) {
    const f = fake.get(id);
    if (!f) throw new Error('Drive 404');
    return { id: id, name: f.name, mimeType: f.mimeType || 'application/vnd.google-apps.folder', parents: f.parents };
  }
  return jsonCall(env, DRIVE + '/' + id + '?' + ALL + '&fields=id,name,mimeType,parents');
}

export async function fileBytes(env, id) {
  if (!connected(env)) {
    if (!fake.get(id) || !fake.get(id).bytes) throw new Error('Drive 404');
    return fake.get(id).bytes;
  }
  const res = await call(env, DRIVE + '/' + id + '?' + ALL + '&alt=media');
  if (!res.ok) throw new Error('Drive ' + res.status);
  return new Uint8Array(await res.arrayBuffer());
}

/** Renames a file and/or moves it from one folder to another. */
export async function updateFile(env, id, name, addParent, removeParent) {
  if (!connected(env)) {
    const f = fake.get(id);
    if (name) f.name = name;
    if (addParent) f.parents = [addParent];
    console.log('[local Drive] ' + id + ' is now ' + f.name + ' in ' + f.parents[0]);
    return { id: id };
  }
  let url = DRIVE + '/' + id + '?' + ALL + '&fields=id';
  if (addParent) url += '&addParents=' + addParent + (removeParent ? '&removeParents=' + removeParent : '');
  return jsonCall(env, url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(name ? { name: name } : {}),
  });
}

/** For office messages: turns a Drive failure into something a person can act on. */
export function driveOops(err) {
  if (/^Google token/.test(err.message)) return new Oops('The purchase request system has lost its connection to Google. Tell the business office.');
  return new Oops('The Purchase Orders folder in Google Drive couldn\u2019t be reached (' + err.message + '). Try again, or tell the business office.');
}

// ---- Sheets (one-time import) ------------------------------------------------------

/** {tabName: rows} with numbers and dates unformatted (dates as serial numbers). */
export async function sheetTabs(env, sheetId, tabs) {
  const url = 'https://sheets.googleapis.com/v4/spreadsheets/' + sheetId + '/values:batchGet?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER' +
    tabs.map((t) => '&ranges=' + encodeURIComponent("'" + t + "'")).join('');
  const data = await jsonCall(env, url);
  const out = {};
  tabs.forEach((t, i) => { out[t] = (data.valueRanges[i] && data.valueRanges[i].values) || []; });
  return out;
}
