// Purchase requests for Grace Baptist Church, Indiana Christian Academy and
// Fire Rescue House, at purchases.gbcweb.app.
//
//   /             staff page (staff code)
//   /approve/     approval page (each email link carries its own key)
//   /office/      business office page (Cloudflare Access sign-in)
//   POST /api          staff and approval actions, body {action, ...}
//   POST /api/office   office actions; Access guards it, and it's checked here too
//
// The pages themselves are static files in public/. Hourly, an office email
// that was cut off mid-send gets another try.

import * as A from './actions.js';
import { getOfficeUser } from './auth.js';
import { Oops } from './util.js';

const json = (data, status) => new Response(JSON.stringify(data), {
  status: status || 200,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

async function readBody(request) {
  try { return JSON.parse(await request.text()) || {}; } catch (e) { throw new Oops('The page sent something that couldn’t be read. Reload the page.'); }
}

async function staffOrApproval(request, env, ctx) {
  const body = await readBody(request);
  const action = String(body.action || '');
  const later = (p) => ctx.waitUntil(p);
  // The approver's link carries its own key for one request instead of a code.
  if (action === 'approveLoad') return A.approveLoad(env, body);
  if (action === 'approveReceipt') return A.approveReceipt(env, body);
  if (action === 'approveDecide') return A.approveDecide(env, body, later);
  if (action === 'approveNotify') return A.approveNotify(env, body);
  if (action === 'load' || action === 'submit') {
    if (!(await A.staffCodeIsRight(env, body.code))) return { status: 'badcode' };
    return action === 'load' ? A.staffConfig(env) : A.submitRequest(env, body.form, body.receipt);
  }
  // The one-time import is run from the command line with its own key, while
  // ALLOW_IMPORT is "true" and the IMPORT_KEY secret exists.
  if (action === 'importSheet' && A.importKeyIsRight(env, body.importKey)) return A.importSheet(env, body);
  throw new Oops('The page asked for something the system doesn’t know. Reload the page.');
}

async function office(request, env, ctx, url) {
  // A signed-in browser only sends office requests from this site's own pages.
  const origin = request.headers.get('Origin');
  if (origin !== url.origin) return { status: 'error', message: 'That request didn’t come from the office page.' };
  const user = await getOfficeUser(request, env);
  if (user.denied === 'signin') return { status: 'signin' };
  if (user.denied) return { status: 'error', message: user.email + ' isn’t set up for the office page. Ask David Luttrull to add you.' };
  const body = await readBody(request);
  const action = String(body.action || '');
  const later = (p) => ctx.waitUntil(p);
  if (action === 'officeLoad') return A.officeLoad(env, user);
  if (action === 'officeSave') return A.officeSave(env, body, user.name, later);
  if (action === 'officeQb') return A.officeQb(env, body, user.name);
  if (action === 'officeAttach') return A.officeAttach(env, body, user.name);
  if (action === 'officeReceipt') return A.officeReceipt(env, body);
  if (action === 'officeSettings') return A.officeSettings(env, body, user);
  throw new Oops('The page asked for something the system doesn’t know. Reload the page.');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '');
    if (path === '/api' || path === '/api/office') {
      if (request.method !== 'POST') return json({ app: 'Purchase Requests', status: 'ok' });
      try {
        return json(await (path === '/api' ? staffOrApproval(request, env, ctx) : office(request, env, ctx, url)));
      } catch (err) {
        if (err instanceof Oops) return json({ status: 'error', message: err.message });
        console.error(err.stack || err);
        return json({ status: 'error', message: 'Something went wrong on our end. Try again in a minute.' });
      }
    }
    if (path.startsWith('/api/')) return json({ status: 'error', message: 'Not found.' }, 404);
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(A.retryStuckEmails(env));
  },
};
