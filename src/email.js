// The emails: the approver's request with its buttons, the office's notice
// (approved, with the PDF to print) or denial, and the requester's copy. Each
// sender returns the text that goes in the request's Emailed field.
//
// ctx: {env, settings, notify: [{email, name}], approver: {name, email} or null, today 'YYYY-MM-DD'}

import { sendMail } from './google.js';
import { printAttachments } from './pdf.js';
import {
  ORGS, NOT_SURE, NOT_SURE_LABEL, now, longDate, dollars, cleanEmail, esc, lineLabel, accountsText, otherCard,
  requestFlags, fileUrls,
} from './util.js';

/**
 * Emails a request to everyone on the notify list, with the request and
 * receipts attached as one PDF ready to print. Used for a new request when
 * there's no approver, and for an approved one. receipts: [Uint8Array].
 */
export async function sendOfficeNotice(ctx, rec, receipts) {
  const people = ctx.notify;
  if (!people.length) return { status: 'Office: not sent, no addresses on Notify Emails', names: [] };
  const approved = rec.status === 'Approved';
  const flags = requestFlags(rec);
  const subject = rec.id + ': ' + rec.org + ' ' + dollars(rec.amount) + ', ' + rec.payTo + ' (' + rec.requestedBy + ')' +
    (flags.length ? ' - ' + flags.join(', ') : '');
  const sent = await send(ctx, {
    to: people.map((p) => p.email),
    replyTo: rec.email,
    subject: (approved ? 'Approved: purchase request ' : 'Purchase request ') + subject,
    intro: approved ? rec.approvedBy + ' approved ' + rec.requestedBy + '’s purchase request. The PDF is ready to print.'
      : rec.requestedBy + ' sent a purchase request.',
    rec: rec,
    flags: flags,
    buttons: officeButtons(ctx, rec, true),
    attachments: await printAttachments(rec, receipts, ctx.today),
  });
  return {
    status: 'Office: ' + sent,
    names: sent.indexOf('Sent') === 0 ? people.map((p) => p.name || p.email) : [],
  };
}

/** Tells the business office the approver denied a request, with the reason. */
export async function sendDenied(ctx, rec) {
  const people = ctx.notify;
  if (!people.length) return { status: 'Office: not sent, no addresses on Notify Emails' };
  const sent = await send(ctx, {
    to: people.map((p) => p.email),
    replyTo: rec.email,
    subject: 'Denied: purchase request ' + rec.id + ': ' + rec.org + ' ' + dollars(rec.amount) + ', ' + rec.payTo + ' (' + rec.requestedBy + ')',
    intro: rec.approvedBy + ' denied ' + rec.requestedBy + '’s purchase request. Their note is below.',
    rec: rec,
    flags: ['Denied'],
    buttons: officeButtons(ctx, rec, false),
  });
  return { status: 'Office: ' + sent };
}

/** Open in the Office Page, Print Request (if print) and View Receipt. */
function officeButtons(ctx, rec, print) {
  const officeLink = ctx.settings.office_link;
  const buttons = [];
  if (officeLink) {
    const page = officeLink.replace(/#.*$/, '') + '#' + rec.id;
    buttons.push(['Open in the Office Page', page]);
    // The office page opens the request and prints it with its receipt.
    if (print) buttons.push(['Print Request', page + '/print']);
  }
  const files = fileUrls(rec);
  if (files.length) buttons.push(['View Receipt', files[0]]);
  return buttons;
}

/**
 * Emails the approver a new request with its receipt. If staff picked the
 * account, the email asks whether it's right: Yes, Approve opens the approval
 * page, which approves it as it is right away, and No, Change It opens the
 * full page. If they left it to the office, Choose Account and Approve opens
 * the full page. Deny opens it ready for a note.
 *
 * Yes, Approve approves from the page's script, not from the link itself: a
 * mail filter that checks links by fetching them doesn't run the script, and
 * the key after the # never reaches a server. The link carries the request's
 * version, so it can't approve accounts the office changed after the email.
 * link: the request's approval page address. pdf: Uint8Array or null.
 */
export async function sendApprovalRequest(ctx, rec, pdf, link) {
  const approver = ctx.approver;
  const picked = !rec.lines.some((l) => l.qb === NOT_SURE);
  const sent = await send(ctx, {
    to: [approver.email],
    replyTo: rec.email,
    subject: 'Approve purchase request ' + rec.id + ': ' + rec.org + ' ' + dollars(rec.amount) + ', ' + rec.payTo + ' (' + rec.requestedBy + ')',
    intro: rec.requestedBy + ' sent a purchase request.' + (picked ? '' : ' They left the ministry account for you to choose.'),
    rec: rec,
    flags: requestFlags(rec).filter((f) => f !== NOT_SURE_LABEL),
    callout: picked ? {
      title: rec.requestedBy + ' picked ' + (rec.lines.length > 1 ? 'these accounts. Are they right?' : 'this account. Is it right?'),
      lines: rec.lines.map((l) => lineLabel(l, rec.org) + (rec.lines.length > 1 ? ': ' + dollars(l.amount) : '')),
      tone: 'ok',
    } : { title: 'No account picked', lines: ['You’ll choose it when you approve.'], tone: 'warn' },
    buttons: picked
      ? [['Yes, Approve', link + '/yes/' + rec.version], ['No, Change It', link], ['Deny', link + '/deny']]
      : [['Choose Account and Approve', link], ['Deny', link + '/deny']],
    attachments: pdf ? [{ name: rec.id + ' Receipt.pdf', bytes: pdf }] : [],
  });
  return {
    status: 'Approver: ' + sent,
    names: sent.indexOf('Sent') === 0 ? [approver.name] : [],
  };
}

/** Emails the person who sent the request a copy, with the receipt attached. */
export async function sendCopy(ctx, rec, pdf) {
  const approver = ctx.approver;
  const next = approver ? approver.name + ' will look it over, then the business office.' : 'The business office has your receipt.';
  const intro = rec.receipt === 'To follow'
    ? 'Your purchase request is in. ' + (approver ? next + ' ' : '') + 'When the invoice arrives, reply to this email with it attached, or send it to the business office.'
    : 'Your purchase request is in. ' + next + ' Your receipt is attached here too.';
  const sent = await send(ctx, {
    to: [rec.email],
    replyTo: ctx.notify.map((p) => p.email).join(','),
    subject: 'Your purchase request ' + rec.id + ': ' + dollars(rec.amount) + ', ' + rec.payTo,
    intro: intro,
    rec: rec,
    flags: [],
    buttons: [],
    attachments: pdf ? [{ name: rec.id + ' receipt.pdf', bytes: pdf }] : [],
  });
  return { status: 'Copy: ' + sent, sent: sent.indexOf('Sent') === 0 };
}

/**
 * Sends one email. In test mode (an address in settings) every email goes to
 * that address instead, saying who it would have gone to. Returns "Sent 11/2
 * 3:04 PM" or "failed (why)".
 */
async function send(ctx, m) {
  const test = cleanEmail(ctx.settings.test_email);
  const to = test ? [test] : m.to;
  let intro = m.intro;
  if (test) intro = 'TEST MODE: this would have gone to ' + m.to.join(', ') + '. ' + intro;
  try {
    await sendMail(ctx.env, {
      to: to,
      replyTo: m.replyTo || '',
      subject: (test ? '[Test] ' : '') + m.subject,
      text: emailText(intro, m.rec, m.flags, m.buttons, m.callout),
      html: emailHtml(intro, m.rec, m.flags, m.buttons, m.callout),
      attachments: m.attachments || [],
    });
  } catch (err) {
    console.error('Could not send the email: ' + err.message);
    return 'failed (' + err.message + ')';
  }
  return 'Sent ' + now(ctx.env.TIMEZONE).short + (test ? ' (test)' : '');
}

/** "Kim Plew", or "Robert Tucker (Grace Baptist Church card)" for another organization's card. */
function cardLabel(rec) {
  return rec.cardholder + (otherCard(rec) ? ' (' + ORGS[rec.cardOrg].name + ' card)' : '');
}

/** [label, value] pairs shown in every email. */
function emailRows(rec) {
  const rows = [
    ['Organization', ORGS[rec.org].name],
    ['Type', rec.type],
  ];
  if (rec.cardholder) rows.push(['Card', cardLabel(rec)]);
  rows.push(
    [rec.type === 'Invoice' ? 'Invoice date' : 'Purchase date', longDate(rec.date)],
    [rec.payeeType === 'Individual' ? 'Pay to (individual)' : rec.type === 'Credit card' ? 'Store or vendor' : 'Pay to (vendor)', rec.payTo],
    ['Amount', dollars(rec.amount)]);
  if (rec.lines.length === 1) {
    rows.push(['Account', accountsText(rec.lines, rec.org)]);
  } else {
    rec.lines.forEach((l, i) => {
      rows.push([i ? '' : 'Accounts', lineLabel(l, rec.org) + ': ' + dollars(l.amount)]);
    });
  }
  rows.push(['Description', rec.description]);
  rows.push(['Requested by', rec.requestedBy + (rec.email ? ' <' + rec.email + '>' : '')]);
  if (rec.approvedBy && (rec.status === 'Approved' || rec.status === 'Denied')) {
    rows.push([rec.status === 'Denied' ? 'Denied by' : 'Approved by', rec.approvedBy + ', ' + longDate(rec.approvedOn)]);
    if (rec.approverNotes) rows.push(['Note', String(rec.approverNotes).replace(/^'/, '')]);
  }
  rows.push(['Receipt', rec.receipt === 'To follow' ? 'Invoice to follow' : 'Attached']);
  return rows;
}

function emailText(intro, rec, flags, buttons, callout) {
  const lines = [intro, '', rec.id + (flags.length ? ' (' + flags.join(', ') + ')' : ''), ''];
  if (callout) lines.push(callout.title, '    ' + callout.lines.join('\n    '), '');
  emailRows(rec).forEach((r) => { lines.push((r[0] ? r[0] + ': ' : '    ') + r[1]); });
  buttons.forEach((b) => { lines.push('', b[0] + ': ' + b[1]); });
  return lines.join('\n');
}

/**
 * The same look as the staff page: a colored band with the organization's
 * name on top, white cards on gray, and a slate band at the bottom holding
 * the buttons. callout {title, lines, tone: 'ok' or 'warn'} is a tinted box
 * under the amount, for the account in the approver's email.
 */
function emailHtml(intro, rec, flags, buttons, callout) {
  const org = ORGS[rec.org];
  const card = 'background:#FFFFFF;border:1px solid #E1E4E8;border-radius:8px;padding:14px 16px 16px;';
  const heading = 'margin:0 0 4px;font-size:13px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#2B3440;';
  const rows = emailRows(rec).map((r, i) => {
    const line = i ? 'border-top:1px solid #E1E4E8;' : '';
    return '<tr><td style="' + line + 'padding:8px 12px 8px 0;color:#5B6470;font-size:14px;width:130px;vertical-align:top;">' + esc(r[0]) + '</td>' +
      '<td style="' + line + 'padding:8px 0;color:#1C232B;white-space:pre-wrap;">' + esc(r[1]) + '</td></tr>';
  }).join('');
  const flagHtml = flags.map((f) => '<span style="display:inline-block;margin:0 6px 8px 0;padding:3px 10px;border-radius:999px;background:#FDF0D5;' +
    'color:#7A4E00;font-size:13px;font-weight:700;">' + esc(f) + '</span>').join('');
  const buttonHtml = buttons.map((b, i) => {
    const look = i ? 'background:#2B3440;border:1px solid #8A94A3;' : 'background:#2563A8;border:1px solid #2563A8;';
    return '<a href="' + esc(b[1]) + '" style="display:inline-block;margin:0 4px 10px;padding:12px 20px;border-radius:6px;' +
      look + 'color:#FFFFFF;text-decoration:none;font-weight:600;">' + esc(b[0]) + '</a>';
  }).join('');
  return '<div style="padding:12px 0;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Arial,sans-serif;' +
    'font-size:15px;line-height:1.4;color:#1C232B;">' +
    '<div style="max-width:560px;margin:0 auto;background:#F4F5F7;border:1px solid #E1E4E8;border-radius:8px;overflow:hidden;">' +
    '<div style="background:' + org.band + ';border-bottom:3px solid ' + org.rule + ';padding:16px 20px;color:#FFFFFF;">' +
    '<div style="font-size:19px;font-weight:600;line-height:1.2;color:#FFFFFF;">' + esc(org.name) + '</div>' +
    '<div style="font-size:12.5px;letter-spacing:.1em;text-transform:uppercase;color:#FFFFFF;opacity:.85;">Purchase Request ' + esc(rec.id) + '</div></div>' +
    '<div style="padding:12px;">' +
    '<div style="' + card + '">' +
    '<p style="margin:0 0 10px;">' + esc(intro) + '</p>' + flagHtml +
    '<div style="font-size:30px;font-weight:700;line-height:1.15;">' + esc(dollars(rec.amount)) + '</div>' +
    '<div style="color:#5B6470;">' + esc(rec.payTo) + '</div>' +
    (callout ? '<div style="margin-top:12px;padding:10px 12px;border-radius:6px;' +
      (callout.tone === 'ok' ? 'background:#E6F3EA;border:1px solid #B9DEC6;color:#24603F;' : 'background:#FDF0D5;border:1px solid #F2D59A;color:#7A4E00;') + '">' +
      '<div style="font-size:14px;">' + esc(callout.title) + '</div>' +
      callout.lines.map((l) => '<div style="font-size:17px;font-weight:700;color:#1C232B;">' + esc(l) + '</div>').join('') +
      '</div>' : '') + '</div>' +
    '<div style="' + card + 'margin-top:12px;"><h2 style="' + heading + '">Details</h2>' +
    '<table style="width:100%;border-collapse:collapse;">' + rows + '</table></div></div>' +
    '<div style="background:#2B3440;border-top:3px solid #8A94A3;padding:20px 16px 12px;text-align:center;">' + buttonHtml +
    '<p style="margin:' + (buttons.length ? '2px' : '0') + ' 0 0;color:#C9CFD8;font-size:12.5px;">Sent by the purchase request page.</p></div>' +
    '</div></div>';
}
