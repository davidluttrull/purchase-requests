// The printed purchase request: a cover sheet laid out like the office page
// prints it, followed by the receipt pages. The cover is written as raw PDF
// drawing commands (ported from the Apps Script version) and assembled with
// pdf-lib, which also copies in the receipt pages.

import { PDFDocument, PDFName } from 'pdf-lib';
import { LOGO_JPEGS } from './logos.js';
import { ORGS, lineLabel as lineLabel_, otherCard as otherCard_, dollars as dollars_, mediumDate, base64ToBytes } from './util.js';

const PDF_W = 612;     // letter, in points
const PDF_H = 792;
const PDF_MARGIN = 36;
const PDF_INK = '#1C232B';
const PDF_SLATE = '#2B3440';
const PDF_MUTED = '#5B6470';
const PDF_LINE = '#CBD0D6';
const PDF_RULE = '#E1E4E8';
/** The cover as PDF drawing commands, one string per page. today is 'YYYY-MM-DD'. */
function coverPages_(rec, today) {
  const date = function (d) { return d ? mediumDate(d) : ''; };
  const text = function (v) { return String(v === null || v === undefined ? '' : v).replace(/^'/, ''); };
  const account = function (l) { return lineLabel_(l, rec.org); };
  const W = PDF_W - PDF_MARGIN * 2;
  const half = (W - 10.5) / 2;
  const pages = [];
  let d;     // the page being drawn
  let y;     // how far down it, in points from the top
  const newPage = function () { d = pdfDraw_(); pages.push(d); y = PDF_MARGIN; };
  const room = function (h) { if (y + h > PDF_H - PDF_MARGIN) newPage(); };
  // Two fields side by side, as tall as the taller one.
  const pairHeight = function (a, b, w) { return Math.max(a((w - 10.5) / 2).h, b((w - 10.5) / 2).h); };
  const pair = function (a, b, x, w) {
    x = x || PDF_MARGIN;
    w = w || W;
    const colW = (w - 10.5) / 2;
    const h = pairHeight(a, b, w);
    room(h);
    a(colW).draw(d, x, y, h);
    b(colW).draw(d, x + colW + 10.5, y, h);
    y += h;
  };
  const heading = function (s, x) {
    d.text(s.toUpperCase(), x || PDF_MARGIN, y, 7.5, { bold: true, color: PDF_SLATE, track: 0.9 });
    y += 15;
  };
  newPage();

  // Colored bar, logo on the left, the number and status on the right.
  d.box(PDF_MARGIN, y, W, 4.5, 2.25, ORGS[rec.org].band);
  y += 16.5;
  const head = 54;
  const logo = LOGO_JPEGS[rec.org];
  if (logo) {
    const lh = 43.5;
    d.image(PDF_MARGIN, y + (head - lh) / 2, Math.min(259, lh * logo.width / logo.height), lh);
  } else {
    d.text(ORGS[rec.org].name, PDF_MARGIN, y + 18, 16, { bold: true, color: PDF_SLATE });
  }
  const right = PDF_MARGIN + W;
  d.text('PURCHASE REQUEST', right, y, 7.5, { bold: true, color: PDF_MUTED, track: 0.9, align: 'right', lh: 10.5 });
  d.text(rec.id, right, y + 10.5, 24, { bold: true, color: PDF_SLATE, align: 'right', lh: 26.4 });
  const status = text(rec.status);
  const pillW = pdfWidth_(status, 8.5, true) + 15;
  d.box(right - pillW, y + 40.65, pillW, 13.4, 6.7, '#EEF0F3');
  d.text(status, right - 7.5, y + 40.65, 8.5, { bold: true, color: PDF_SLATE, align: 'right', lh: 13.4 });
  y += head + 10.5;
  d.box(PDF_MARGIN, y, W, 0.75, 0, PDF_RULE);
  y += 0.75 + 12;

  // Dates
  pair(pdfField_('Today\u2019s date', date(rec.submitted)),
    pdfField_(rec.type === 'Invoice' ? 'Invoice date' : 'Date of purchase', date(rec.date)));
  y += 12;

  // Type, with the chosen one dark
  const types = [['Reimbursement', 'Reimbursement'], ['Credit Card Purchase', 'Credit card'], ['Invoice', 'Invoice']];
  const tileW = (W - 15) / 3;
  const sub = rec.type === 'Credit card' ? text(rec.cardholder) : '';
  const tileH = sub ? 37.8 : 25.6;
  room(tileH);
  types.forEach(function (t, i) {
    const x = PDF_MARGIN + i * (tileW + 7.5);
    const on = rec.type === t[1];
    d.box(x, y, tileW, tileH, 4.5, on ? PDF_SLATE : null, on ? PDF_SLATE : PDF_LINE);
    const by = y + (tileH - 12) / 2;
    d.box(x + 8.25, by, 12, 12, 3, on ? '#FFFFFF' : null, on ? '#FFFFFF' : '#8A94A3', 1.125);
    if (on) d.check(x + 8.25, by, PDF_SLATE);
    const tx = x + 8.25 + 12 + 6.75;
    const look = { bold: on, color: on ? '#FFFFFF' : PDF_MUTED, lh: 12.6, maxW: x + tileW - 8.25 - tx };
    if (on && sub) {
      const top = y + (tileH - 24.3) / 2;
      d.text(t[0], tx, top, 10.5, look);
      d.text(sub, tx, top + 14.1, 8.5, { color: '#FFFFFF', lh: 10.2, maxW: look.maxW });
    } else {
      d.text(t[0], tx, y + (tileH - 12.6) / 2, 10.5, look);
    }
  });
  y += tileH + 12;
  if (otherCard_(rec)) {
    // Bought for this organization on another one's card: hard to miss.
    room(26);
    d.box(PDF_MARGIN, y, W, 22, 4.5, '#FDF0D5', '#E0B65A');
    d.text('Paid with a ' + ORGS[rec.cardOrg].name + ' card (' + rec.cardOrg + '), for ' + ORGS[rec.org].name,
      PDF_MARGIN + 9, y, 10, { bold: true, color: '#7A4E00', lh: 22, maxW: W - 18 });
    y += 22 + 12;
  }

  // Payee
  room(15 + 36.25);
  heading('Make Payable To');
  pair(pdfField_('Vendor', rec.payeeType === 'Vendor' ? text(rec.payTo) : ''),
    pdfField_('Individual', rec.payeeType === 'Individual' ? text(rec.payTo) : ''));
  y += 12;

  // Description
  const desc = pdfField_('Description of ministry purchase', text(rec.description), { minH: 97.2 })(W);
  room(desc.h);
  desc.draw(d, PDF_MARGIN, y, desc.h);
  y += desc.h + 12;

  // Amount and account
  const split = rec.lines.length > 1;
  pair(pdfField_('Amount requested', dollars_(rec.amount), { size: 20, bold: true, color: PDF_SLATE, lh: 24 }),
    pdfField_('Ministry account', split ? 'Split between ' + rec.lines.length + ' accounts (below)' : account(rec.lines[0] || { name: rec.accounts }),
      { size: 12.5, bold: true, lh: 17.5, padTop: 4.5 }));
  if (split) {
    y += 7.5;
    const row = function (a, b, look, h, rule) {
      room(h);
      d.text(a, PDF_MARGIN + 7.5, y, look.size, Object.assign({ lh: h, maxW: W - 120 }, look));
      d.text(b, right - 7.5, y, look.size, Object.assign({ lh: h, align: 'right' }, look));
      y += h;
      d.box(PDF_MARGIN, y - 0.75, W, 0.75, 0, rule);
    };
    row('ACCOUNT', 'AMOUNT', { size: 7.5, bold: true, color: PDF_MUTED, track: 0.9 }, 16.5, PDF_LINE);
    rec.lines.forEach(function (l) { row(account(l), dollars_(l.amount), { size: 10, color: PDF_INK }, 21.5, PDF_RULE); });
  }
  y += 12;

  // Who asked and who approved
  const authorized = rec.approvedBy && rec.status !== 'Denied';
  pair(pdfField_('Requested by', text(rec.requestedBy)),
    pdfField_(rec.status === 'Denied' ? 'Denied by' : 'Authorized by', rec.approvedBy ? text(rec.approvedBy) + ' (' + date(rec.approvedOn) + ')' : ''));
  y += 12;
  if (rec.approverNotes) {
    const note = pdfField_(authorized ? 'Approver\u2019s note' : 'Reason denied', text(rec.approverNotes))(W);
    room(note.h);
    note.draw(d, PDF_MARGIN, y, note.h);
    y += note.h + 12;
  }

  // Business office panel
  const inner = W - 18;
  const issued = pdfField_('Date issued', date(rec.issued));
  const check = pdfField_('Check #', text(rec.checkNo));
  const notes = rec.notes ? pdfField_('Notes', text(rec.notes))(inner) : null;
  const officeH = 7.5 + 15 + pairHeight(issued, check, inner) + (notes ? 7.5 + notes.h : 0) + 9;
  room(officeH);
  d.box(PDF_MARGIN, y, W, officeH, 6, '#F4F5F7');
  y += 7.5;
  heading('Business Office', PDF_MARGIN + 9);
  pair(issued, check, PDF_MARGIN + 9, inner);
  if (notes) {
    y += 7.5;
    notes.draw(d, PDF_MARGIN + 9, y, notes.h);
    y += notes.h;
  }
  y += 9 + 12;

  // Footer
  room(18);
  d.box(PDF_MARGIN, y, W, 0.75, 0, PDF_RULE);
  y += 6;
  d.text(ORGS[rec.org].name, PDF_MARGIN, y, 8.5, { color: PDF_MUTED, lh: 12 });
  d.text('Emailed ' + date(today), right, y, 8.5, { color: PDF_MUTED, lh: 12, align: 'right' });
  return pages.map(function (p) { return p.ops.join('\n'); });
}

/**
 * A labeled box: the label small and gray on top, the value below. Returns
 * width -> {h, draw(page, x, top, h)} so a row of them can share the tallest
 * height.
 */
function pdfField_(label, value, look) {
  look = Object.assign({ size: 11, bold: false, color: PDF_INK, lh: 15.4, padTop: 0, minH: 16 }, look || {});
  return function (w) {
    const lines = pdfWrap_(value, look.size, look.bold, w - 15);
    const valueH = Math.max(look.minH, look.padTop + lines.length * look.lh);
    return {
      h: 3.75 + 11.25 + valueH + 5.25,
      draw: function (d, x, top, h) {
        d.box(x, top, w, h, 4.5, '#FFFFFF', PDF_LINE);
        d.text(label.toUpperCase(), x + 7.5, top + 3.75, 7.5, { bold: true, color: PDF_MUTED, track: 0.9, lh: 10.5 });
        lines.forEach(function (line, i) {
          d.text(line, x + 7.5, top + 15 + look.padTop + i * look.lh, look.size, { bold: look.bold, color: look.color, lh: look.lh });
        });
      },
    };
  };
}

// -- Drawing --

/** Collects one page's drawing commands. Positions are in points from the top left. */
function pdfDraw_() {
  const ops = [];
  const n = function (v) { return String(Math.round(v * 100) / 100); };
  const color = function (hex, op) {
    const c = parseInt(hex.slice(1), 16);
    return n((c >> 16 & 255) / 255) + ' ' + n((c >> 8 & 255) / 255) + ' ' + n((c & 255) / 255) + ' ' + op;
  };
  const flip = function (top) { return PDF_H - top; };
  return {
    ops: ops,
    /** A rectangle with rounded corners, filled and/or outlined. */
    box: function (x, top, w, h, r, fill, stroke, width) {
      const b = flip(top + h), t = flip(top), R = x + w, k = 0.5523 * r;
      const path = r ? [
        n(x + r), n(b), 'm', n(R - r), n(b), 'l', n(R - r + k), n(b), n(R), n(b + r - k), n(R), n(b + r), 'c',
        n(R), n(t - r), 'l', n(R), n(t - r + k), n(R - r + k), n(t), n(R - r), n(t), 'c',
        n(x + r), n(t), 'l', n(x + r - k), n(t), n(x), n(t - r + k), n(x), n(t - r), 'c',
        n(x), n(b + r), 'l', n(x), n(b + r - k), n(x + r - k), n(b), n(x + r), n(b), 'c', 'h',
      ].join(' ') : [n(x), n(b), n(w), n(h), 're'].join(' ');
      if (!fill && !stroke) return;
      ops.push('q');
      if (fill) ops.push(color(fill, 'rg'));
      if (stroke) ops.push(color(stroke, 'RG') + ' ' + n(width || 0.75) + ' w');
      ops.push(path, fill && stroke ? 'B' : fill ? 'f' : 'S', 'Q');
    },
    /** A check mark in a 12-point box. */
    check: function (x, top, hex) {
      ops.push('q', color(hex, 'RG'), '1.6 w 1 J 1 j', n(x + 2.8) + ' ' + n(flip(top + 6.3)) + ' m', n(x + 5) + ' ' + n(flip(top + 8.6)) + ' l',
        n(x + 9.3) + ' ' + n(flip(top + 3.6)) + ' l S', 'Q');
    },
    /** The organization's logo. */
    image: function (x, top, w, h) {
      ops.push('q', n(w) + ' 0 0 ' + n(h) + ' ' + n(x) + ' ' + n(flip(top + h)) + ' cm', '/Logo Do', 'Q');
    },
    /**
     * One line of Helvetica, set in a line box of height lh starting at top.
     * align 'right' puts its end at x. maxW shortens it with an ellipsis.
     */
    text: function (s, x, top, size, o) {
      o = o || {};
      const track = o.track || 0;
      if (o.maxW) s = pdfFit_(s, size, o.bold, o.maxW, track);
      const lh = o.lh || size * 1.4;
      const base = top + (lh - 0.925 * size) / 2 + 0.718 * size;
      if (o.align === 'right') x -= pdfWidth_(s, size, o.bold, track);
      ops.push('BT', color(o.color || PDF_INK, 'rg'), (o.bold ? '/F2 ' : '/F1 ') + n(size) + ' Tf', n(track) + ' Tc',
        '1 0 0 1 ' + n(x) + ' ' + n(flip(base)) + ' Tm', '(' + pdfString_(s) + ') Tj', 'ET');
    },
  };
}

// -- Helvetica: widths and text --

// Widths of the characters from space to ~, in thousandths of the font size.
const HELVETICA_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556,
  556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELVETICA_BOLD_WIDTHS = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611,
  611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
// Characters outside ASCII that Helvetica has: their code in the font, and widths (regular, bold).
const PDF_EXTRA = {
  '\u2018': [0x91, 222, 278], '\u2019': [0x92, 222, 278], '\u201C': [0x93, 333, 500], '\u201D': [0x94, 333, 500],
  '\u2022': [0x95, 350, 350], '\u2013': [0x96, 556, 556], '\u2014': [0x97, 1000, 1000], '\u2026': [0x85, 1000, 1000],
  '\u20AC': [0x80, 556, 556], '\u2122': [0x99, 1000, 1000], '\u00A0': [0xA0, 278, 278],
};

/**
 * Each character's code in the font (WinAnsi) and width. Letters it doesn't
 * have become ?, and emoji and other symbols are left out.
 */
function pdfChars_(s, bold) {
  const widths = bold ? HELVETICA_BOLD_WIDTHS : HELVETICA_WIDTHS;
  return Array.from(String(s).replace(/[\t\r\n]+/g, ' ')).filter(function (ch) {
    return ch.charCodeAt(0) < 0x2000 || PDF_EXTRA[ch] || /\p{L}/u.test(ch);
  }).map(function (ch) {
    const c = ch.charCodeAt(0);
    if (c >= 32 && c <= 126) return [c, widths[c - 32]];
    if (PDF_EXTRA[ch]) return [PDF_EXTRA[ch][0], PDF_EXTRA[ch][bold ? 2 : 1]];
    if (c >= 0xC0 && c <= 0xFF) {
      // Accented letters: as wide as the plain letter.
      const plain = ch.normalize('NFD').charCodeAt(0);
      return [c, plain >= 32 && plain <= 126 ? widths[plain - 32] : 556];
    }
    if (c >= 0xA1 && c <= 0xBF) return [c, 556];
    return [63, widths[63 - 32]];
  });
}

function pdfWidth_(s, size, bold, track) {
  const chars = pdfChars_(s, bold);
  return chars.reduce(function (sum, c) { return sum + c[1]; }, 0) * size / 1000 + (track || 0) * Math.max(0, chars.length - 1);
}

/** The text inside ( ) in a PDF: font codes, with \ ( ) and codes past ~ escaped. */
function pdfString_(s) {
  return pdfChars_(s, false).map(function (c) {
    const code = c[0];
    if (code === 40 || code === 41 || code === 92) return '\\' + String.fromCharCode(code);
    if (code > 126) return '\\' + ('00' + code.toString(8)).slice(-3);
    return String.fromCharCode(code);
  }).join('');
}

/** Shortens s with an ellipsis until it fits in maxW. */
function pdfFit_(s, size, bold, maxW, track) {
  s = String(s);
  if (pdfWidth_(s, size, bold, track) <= maxW) return s;
  while (s && pdfWidth_(s + '\u2026', size, bold, track) > maxW) s = s.slice(0, -1);
  return s.replace(/\s+$/, '') + '\u2026';
}

/** Breaks text into lines that fit in maxW, keeping its own line breaks. */
function pdfWrap_(s, size, bold, maxW) {
  const out = [];
  String(s || '').split(/\r?\n/).forEach(function (para) {
    let line = '';
    para.split(/ +/).forEach(function (word) {
      const next = line ? line + ' ' + word : word;
      if (pdfWidth_(next, size, bold) <= maxW) { line = next; return; }
      if (line) out.push(line);
      // A word too long for a line is broken where it has to be.
      line = word;
      while (pdfWidth_(line, size, bold) > maxW) {
        let cut = line.length - 1;
        while (cut > 1 && pdfWidth_(line.slice(0, cut), size, bold) > maxW) cut--;
        out.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    });
    out.push(line);
  });
  while (out.length > 1 && !out[out.length - 1]) out.pop();
  return out;
}

// -- Putting the file together --

// Receipts bigger than this together aren't merged in: the office's email
// gets the cover sheet alone, with its View Receipt link.
const MAX_MERGE_BYTES = 8e6;

function logoBytes(org) {
  const logo = LOGO_JPEGS[org];
  if (!logo) return null;
  return base64ToBytes(Array.isArray(logo.data) ? logo.data.join('') : logo.data);
}

/**
 * The PDFs to attach to the office's email, [{name, bytes}]: the cover sheet
 * followed by every receipt's pages in one file. A receipt that can't be read
 * as a PDF is attached on its own after it. Receipts too large to merge are
 * left out (the email links to them). [] if the cover couldn't be made.
 * receipts: [Uint8Array], today: 'YYYY-MM-DD'.
 */
export async function printAttachments(rec, receipts, today) {
  const name = rec.id + ' Purchase Request.pdf';
  let doc;
  try {
    const pages = coverPages_(rec, today);
    doc = await PDFDocument.create();
    const font = (base) => doc.context.register(doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: base, Encoding: 'WinAnsiEncoding' }));
    const resources = { Font: { F1: font('Helvetica'), F2: font('Helvetica-Bold') } };
    const jpeg = logoBytes(rec.org);
    if (jpeg) resources.XObject = { Logo: (await doc.embedJpg(jpeg)).ref };
    pages.forEach((content) => {
      const page = doc.addPage([PDF_W, PDF_H]);
      page.node.set(PDFName.of('Resources'), doc.context.obj(resources));
      page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(content)));
    });
  } catch (err) {
    console.error('Could not make the cover sheet: ' + (err.stack || err.message));
    return [];
  }
  const total = receipts.reduce((n, r) => n + r.length, 0);
  const apart = [];
  let merged = 0;
  if (total <= MAX_MERGE_BYTES) {
    for (let i = 0; i < receipts.length; i++) {
      try {
        const src = await PDFDocument.load(receipts[i], { ignoreEncryption: true });
        (await doc.copyPages(src, src.getPageIndices())).forEach((p) => doc.addPage(p));
        merged++;
      } catch (err) {
        console.error('Could not put receipt ' + (i + 1) + ' of ' + rec.id + ' behind the cover: ' + err.message);
        apart.push({ name: rec.id + ' Receipt' + (receipts.length > 1 ? ' (' + (i + 1) + ')' : '') + '.pdf', bytes: receipts[i] });
      }
    }
  }
  const out = [{ name: receipts.length && !merged ? rec.id + ' Cover Sheet.pdf' : name, bytes: await doc.save() }];
  return out.concat(apart);
}
