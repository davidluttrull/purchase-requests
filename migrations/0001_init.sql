-- Purchase requests for GBC, ICA and FRH. Money is whole cents. Dates are
-- text: YYYY-MM-DD, and YYYY-MM-DDTHH:MM:SS in Eastern time.

CREATE TABLE requests (
  id TEXT PRIMARY KEY,               -- PR-1001
  num INTEGER NOT NULL,              -- 1001, for newest-first order
  submitted TEXT NOT NULL DEFAULT '',
  org TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL DEFAULT '',
  cardholder TEXT NOT NULL DEFAULT '',
  card_org TEXT NOT NULL DEFAULT '',
  payee_type TEXT NOT NULL DEFAULT '',
  pay_to TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL DEFAULT 0,
  accounts TEXT NOT NULL DEFAULT '',
  requested_by TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  receipt TEXT NOT NULL DEFAULT '',
  files TEXT NOT NULL DEFAULT '',     -- Drive links, one per line
  status TEXT NOT NULL DEFAULT 'New',
  approved_by TEXT NOT NULL DEFAULT '',
  approved_on TEXT NOT NULL DEFAULT '',
  approver_notes TEXT NOT NULL DEFAULT '',
  issued TEXT NOT NULL DEFAULT '',
  check_no TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  in_qb TEXT NOT NULL DEFAULT '',
  changed_at TEXT NOT NULL DEFAULT '',
  changed_by TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  emailed TEXT NOT NULL DEFAULT '',
  save_token TEXT NOT NULL DEFAULT '' -- set by each save; ties a save's other rows to it
);
CREATE INDEX requests_num ON requests (num);

CREATE TABLE lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  pos INTEGER NOT NULL,
  org TEXT NOT NULL DEFAULT '',
  number TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  qb TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX lines_request ON lines (request_id, pos);

CREATE TABLE accounts (
  pos INTEGER PRIMARY KEY,
  org TEXT NOT NULL,
  section TEXT NOT NULL,
  grp TEXT NOT NULL DEFAULT '',
  number TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  qb TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE cardholders (
  pos INTEGER PRIMARY KEY,
  org TEXT NOT NULL,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE notify_emails (
  pos INTEGER PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT ''
);

-- folder, office_link, test_email, approver_name, approver_email, google_error
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

CREATE TABLE change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  who TEXT NOT NULL DEFAULT '',
  request_id TEXT NOT NULL DEFAULT '',
  change TEXT NOT NULL DEFAULT ''
);

CREATE TABLE counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

-- Wrong staff codes in the current 10-minute window.
CREATE TABLE code_misses (
  name TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

-- Drive folder IDs already looked up or made: Purchase Orders/ICA/2026-27.
CREATE TABLE drive_folders (
  parent_id TEXT NOT NULL,
  name TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  PRIMARY KEY (parent_id, name)
);

-- Who may use the office page, and the name the change log shows for them.
CREATE TABLE office_users (
  email TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT ''
);

INSERT INTO counters (name, value) VALUES ('NEXT_ID', 9001);
INSERT INTO settings (key, value) VALUES
  ('folder', ''),
  ('office_link', 'https://purchases.gbcweb.app/office/'),
  ('test_email', ''),
  ('approver_name', ''),
  ('approver_email', ''),
  ('google_error', '');
