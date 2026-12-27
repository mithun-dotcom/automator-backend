-- Applied on every boot; every statement is idempotent.

CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL DEFAULT '',
  company       TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'client' CHECK (role IN ('client', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Invite-only access: an invite link is the only way to create an account
-- (or to reset the password of an existing one).
CREATE TABLE IF NOT EXISTS invites (
  id          SERIAL PRIMARY KEY,
  email       TEXT NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  company     TEXT NOT NULL DEFAULT '',
  token       TEXT NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pricing (
  inbox_type        TEXT PRIMARY KEY,
  label             TEXT NOT NULL,
  price_per_mailbox NUMERIC(10,2) NOT NULL,
  sort_order        INT NOT NULL DEFAULT 0
);

INSERT INTO pricing (inbox_type, label, price_per_mailbox, sort_order) VALUES
  ('google_workspace', 'Google Workspace',          3.00, 1),
  ('azure',            'Azure',                     2.00, 2),
  ('m365_admin',       'Microsoft 365 (Admin)',     3.00, 3),
  ('m365_non_admin',   'Microsoft 365 (Non-Admin)', 2.50, 4)
ON CONFLICT (inbox_type) DO NOTHING;

-- One order = one "batch" of mailboxes, billed monthly.
CREATE TABLE IF NOT EXISTS orders (
  id                   SERIAL PRIMARY KEY,
  user_id              INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  inbox_type           TEXT NOT NULL REFERENCES pricing(inbox_type),
  quantity             INT NOT NULL CHECK (quantity > 0),
  price_per_mailbox    NUMERIC(10,2) NOT NULL,
  domains              TEXT NOT NULL,
  usernames            TEXT NOT NULL,
  domain_access_method TEXT NOT NULL,
  registrar            TEXT NOT NULL DEFAULT '',
  registrar_email      TEXT NOT NULL DEFAULT '',
  domain_access_notes  TEXT NOT NULL DEFAULT '',
  sequencer            TEXT NOT NULL,
  sequencer_workspace  TEXT NOT NULL DEFAULT '',
  sequencer_email      TEXT NOT NULL DEFAULT '',
  sequencer_notes      TEXT NOT NULL DEFAULT '',
  notes                TEXT NOT NULL DEFAULT '',
  admin_notes          TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'in_progress', 'active', 'cancelled')),
  activated_at         TIMESTAMPTZ,
  billing_day          INT CHECK (billing_day BETWEEN 1 AND 31),
  next_billing_date    DATE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS invoices (
  id           SERIAL PRIMARY KEY,
  user_id      INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id     INT REFERENCES orders(id) ON DELETE SET NULL,
  period_start DATE,
  description  TEXT NOT NULL,
  amount       NUMERIC(10,2) NOT NULL,
  due_date     DATE NOT NULL,
  status       TEXT NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid', 'paid', 'void')),
  paid_at      TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- At most one invoice per order per billing period.
CREATE UNIQUE INDEX IF NOT EXISTS invoices_order_period
  ON invoices (order_id, period_start) WHERE order_id IS NOT NULL AND period_start IS NOT NULL;

CREATE TABLE IF NOT EXISTS notifications (
  id         SERIAL PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  read_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Makes the 7/3/1-day renewal reminders idempotent across restarts.
CREATE TABLE IF NOT EXISTS reminders_sent (
  order_id     INT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  billing_date DATE NOT NULL,
  days_before  INT NOT NULL,
  sent_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, billing_date, days_before)
);

-- Per-client price overrides. A missing row means the client pays the
-- standard price from `pricing`.
CREATE TABLE IF NOT EXISTS client_pricing (
  user_id           INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  inbox_type        TEXT NOT NULL REFERENCES pricing(inbox_type),
  price_per_mailbox NUMERIC(10,2) NOT NULL CHECK (price_per_mailbox >= 0),
  PRIMARY KEY (user_id, inbox_type)
);

-- Fully editable invoices: header fields plus any number of line items.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS issue_date DATE;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS discount NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS invoice_items (
  id          SERIAL PRIMARY KEY,
  invoice_id  INT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  inbox_type  TEXT NOT NULL DEFAULT '',  -- a pricing.inbox_type, 'other', or '' for none
  batch_name  TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  quantity    NUMERIC(10,2) NOT NULL CHECK (quantity > 0),
  unit_price  NUMERIC(10,2) NOT NULL CHECK (unit_price >= 0),
  sort_order  INT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS invoice_items_invoice ON invoice_items (invoice_id);

-- Admin-editable settings (key/value). Missing keys fall back to defaults in code.
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- The onboarding CSV uploaded with an order, AES-256-GCM encrypted (it holds passwords).
CREATE TABLE IF NOT EXISTS order_files (
  order_id   INT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  filename   TEXT NOT NULL,
  row_count  INT NOT NULL,
  data       BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Clients the admin adds before inviting them (to load existing batches and
-- billing) have no usable password until they accept their invite.
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_set BOOLEAN NOT NULL DEFAULT true;
-- Optional human name for a batch, e.g. "Q4 outreach".
ALTER TABLE orders ADD COLUMN IF NOT EXISTS batch_name TEXT NOT NULL DEFAULT '';

-- Billing cycle in months: 1 = monthly, 12 = yearly, anything else = custom.
-- Prices stay per mailbox per month; each invoice covers the whole cycle.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_months INT NOT NULL DEFAULT 1;

-- "Other" products (anything that isn't a mailbox type). Hidden from client
-- ordering and standard pricing; used for recurring Other invoice lines that
-- become batches.
INSERT INTO pricing (inbox_type, label, price_per_mailbox, sort_order)
VALUES ('other', 'Other', 0, 99) ON CONFLICT (inbox_type) DO NOTHING;
-- An "Other" invoice line marked recurring becomes a batch; unmarked lines are one-off charges.
ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS recurring BOOLEAN NOT NULL DEFAULT false;

-- Team members ("staff") use the admin panel; the owner ("admin") also manages
-- the team and settings.
-- (Resellers, added later, are allowed here too: this runs on every boot,
-- before the reseller section below, and must accept existing reseller rows.)
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('client', 'admin', 'staff', 'reseller', 'affiliate'));
ALTER TABLE invites ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'client';

-- Every admin-panel change: who, what, and the before/after of each field.
CREATE TABLE IF NOT EXISTS audit_log (
  id          SERIAL PRIMARY KEY,
  actor_id    INT,
  actor_name  TEXT NOT NULL DEFAULT '',
  actor_email TEXT NOT NULL DEFAULT '',
  actor_role  TEXT NOT NULL DEFAULT '',
  action      TEXT NOT NULL,
  title       TEXT NOT NULL,
  changes     JSONB NOT NULL DEFAULT '[]',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_log_created ON audit_log (created_at DESC);

-- Admin-managed mailbox types: hidden types stay valid for existing batches
-- but aren't offered to clients; description is shown on the order page.
ALTER TABLE pricing ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE pricing ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
UPDATE pricing SET description = CASE inbox_type
    WHEN 'google_workspace' THEN 'Google Workspace mailboxes set up on your domains.'
    WHEN 'azure' THEN 'Microsoft mailboxes provisioned through an Azure tenant.'
    WHEN 'm365_admin' THEN 'Microsoft 365 mailboxes, with admin access to the tenant.'
    WHEN 'm365_non_admin' THEN 'Microsoft 365 mailboxes, without tenant admin access.'
    ELSE description END
  WHERE description = '';

-- When a batch was cancelled, so Analytics can tell what was active in past
-- months. Batches cancelled before this column existed have no record of the
-- date; they're treated as never having been active.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
UPDATE orders SET cancelled_at = COALESCE(activated_at, created_at)
  WHERE status = 'cancelled' AND cancelled_at IS NULL;

-- The invoice a batch was created from, so re-saving that invoice updates its
-- recurring "Other" batches instead of adding them again.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS from_invoice_id INT REFERENCES invoices(id) ON DELETE SET NULL;

-- When an admin last emailed the invoice to the client (Send invoice button).
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;

-- Who made the sale (for commission). Admin-only; never sent to clients.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS sold_by TEXT NOT NULL DEFAULT '';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sold_by TEXT NOT NULL DEFAULT '';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS urgent_sent_at TIMESTAMPTZ;

-- Resellers: partners who manage their own clients' billing in the portal.
-- Their clients are ordinary client rows with reseller_id set; they don't log
-- in. White-label (set by the owner) brands those clients' emails and invoices
-- with the reseller's name, logo, sender and payment details.
ALTER TABLE users ADD COLUMN IF NOT EXISTS reseller_id INT REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS users_reseller ON users (reseller_id);

CREATE TABLE IF NOT EXISTS resellers (
  user_id       INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  brand_name    TEXT NOT NULL DEFAULT '',
  white_label   BOOLEAN NOT NULL DEFAULT false,
  active        BOOLEAN NOT NULL DEFAULT true,
  logo          BYTEA,
  logo_type     TEXT NOT NULL DEFAULT '',
  logo_version  INT NOT NULL DEFAULT 0,
  website       TEXT NOT NULL DEFAULT '',
  support_email TEXT NOT NULL DEFAULT '',
  payment_note  TEXT NOT NULL DEFAULT '',
  sender_name   TEXT NOT NULL DEFAULT '',
  sender_email  TEXT NOT NULL DEFAULT '',
  reply_to      TEXT NOT NULL DEFAULT '',
  smtp_host     TEXT NOT NULL DEFAULT '',
  smtp_port     INT NOT NULL DEFAULT 465,
  smtp_user     TEXT NOT NULL DEFAULT '',
  smtp_pass     BYTEA,  -- AES-256-GCM, like onboarding CSVs
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Mithmill's own (direct) business, without resellers' clients: used by
-- Analytics so reseller billing doesn't mix into Mithmill's numbers.
DROP VIEW IF EXISTS direct_orders;
CREATE VIEW direct_orders AS SELECT o.* FROM orders o JOIN users u ON u.id = o.user_id WHERE u.reseller_id IS NULL;
DROP VIEW IF EXISTS direct_invoices;
CREATE VIEW direct_invoices AS SELECT i.* FROM invoices i JOIN users u ON u.id = i.user_id WHERE u.reseller_id IS NULL;

-- "Sold by" belongs to the client: the team member who brought them in gets
-- the commission on all their batches and invoices. (Batches and invoices
-- carried it before; their old values are copied over once at boot.)
ALTER TABLE users ADD COLUMN IF NOT EXISTS sold_by TEXT NOT NULL DEFAULT '';
ALTER TABLE invites ADD COLUMN IF NOT EXISTS sold_by TEXT NOT NULL DEFAULT '';

-- Why a batch was cancelled: requested (by the client), no_payment, or other (free text).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT NOT NULL DEFAULT '';

-- New orders: the client confirms they've invited Mithmill's support address
-- to manage their domains' DNS and to their sequencer.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS domain_invited BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS sequencer_invited BOOLEAN NOT NULL DEFAULT false;

-- Whether clients ordering this type give us their domains (and domain
-- access). Pre-warmed mailboxes come on our own domains, so they don't.
ALTER TABLE pricing ADD COLUMN IF NOT EXISTS needs_domains BOOLEAN NOT NULL DEFAULT true;

-- Reseller prices: what each reseller pays MithMill per mailbox per month, by
-- type (missing = the standard price). A reseller's payout on an invoice is
-- its total minus their cost (reseller_cost, worked out from these prices
-- when the invoice is created or edited, and fixed once it's paid).
CREATE TABLE IF NOT EXISTS reseller_pricing (
  reseller_id       INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  inbox_type        TEXT NOT NULL REFERENCES pricing(inbox_type) ON DELETE CASCADE,
  price_per_mailbox NUMERIC(10,2) NOT NULL CHECK (price_per_mailbox >= 0),
  PRIMARY KEY (reseller_id, inbox_type)
);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS reseller_cost NUMERIC(10,2);
-- When the owner was alerted that this invoice is unpaid past its limit.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS overdue_alert_at TIMESTAMPTZ;

-- Separated team members only see the clients they added (users.added_by).
ALTER TABLE users ADD COLUMN IF NOT EXISTS separated BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS added_by INT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE invites ADD COLUMN IF NOT EXISTS separated BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE invites ADD COLUMN IF NOT EXISTS added_by INT REFERENCES users(id) ON DELETE SET NULL;

-- "Block VPN": these people can't accept an invite, log in or use the portal over a VPN or proxy.
ALTER TABLE users ADD COLUMN IF NOT EXISTS block_vpn BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE invites ADD COLUMN IF NOT EXISTS block_vpn BOOLEAN NOT NULL DEFAULT false;
-- Portal access paused by the owner (resellers use resellers.active instead).
ALTER TABLE users ADD COLUMN IF NOT EXISTS access_blocked BOOLEAN NOT NULL DEFAULT false;

-- Payouts the owner has made to a reseller.
CREATE TABLE IF NOT EXISTS reseller_payouts (
  id          SERIAL PRIMARY KEY,
  reseller_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount      NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  paid_on     DATE NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Signed reseller agreements: who signed which version, when, from where,
-- their signature image and the PDF that was emailed. A reseller can't use
-- their dashboard until they've signed the current version.
CREATE TABLE IF NOT EXISTS reseller_agreements (
  id             SERIAL PRIMARY KEY,
  reseller_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version        TEXT NOT NULL,
  signer_name    TEXT NOT NULL,
  signer_title   TEXT NOT NULL DEFAULT '',
  signature      BYTEA NOT NULL,
  signature_type TEXT NOT NULL,
  ip             TEXT NOT NULL DEFAULT '',
  user_agent     TEXT NOT NULL DEFAULT '',
  pdf            BYTEA NOT NULL,
  signed_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reseller_agreements_reseller ON reseller_agreements (reseller_id, signed_at DESC);
-- Agreed monthly order commitment (inboxes), shown in the agreement.
ALTER TABLE resellers ADD COLUMN IF NOT EXISTS monthly_commitment INT;

-- Where clients and resellers accept their invite and log in from (approximate,
-- from their IP address), plus their last known location on the user.
CREATE TABLE IF NOT EXISTS login_events (
  id           SERIAL PRIMARY KEY,
  user_id      INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,           -- invite | login | reset
  ip           TEXT NOT NULL DEFAULT '',
  city         TEXT NOT NULL DEFAULT '',
  region       TEXT NOT NULL DEFAULT '',
  country      TEXT NOT NULL DEFAULT '',
  country_code TEXT NOT NULL DEFAULT '',
  user_agent   TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_events_user ON login_events (user_id, created_at DESC);
-- The VPN check's answer, for people with "Block VPN" on.
ALTER TABLE login_events ADD COLUMN IF NOT EXISTS vpn BOOLEAN;
ALTER TABLE users ADD COLUMN IF NOT EXISTS city TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS region TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS country_code TEXT NOT NULL DEFAULT '';

-- Mailbox logins delivered to a client (uploaded as a CSV). Passwords are
-- encrypted like the onboarding CSVs.
CREATE TABLE IF NOT EXISTS mailboxes (
  id         SERIAL PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id   INT REFERENCES orders(id) ON DELETE SET NULL,
  email      TEXT NOT NULL,
  password   BYTEA NOT NULL,
  is_admin   BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS mailboxes_user_email ON mailboxes (user_id, email);
-- The mailbox type and the date it was created, from the upload.
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS inbox_type TEXT;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS created_on DATE;
-- 2-Step Verification: the mailbox's authenticator secret (encrypted JSON
-- { secret, digits, period, algorithm }); only its current code is ever shown.
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS totp_secret BYTEA;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS totp_set_at TIMESTAMPTZ;

-- A client's sending domains, the mailbox type each is set up on, and the
-- latest DNS check (MX/SPF/DMARC/DKIM, see dnscheck.js).
CREATE TABLE IF NOT EXISTS domains (
  id             SERIAL PRIMARY KEY,
  user_id        INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id       INT REFERENCES orders(id) ON DELETE SET NULL,
  domain         TEXT NOT NULL,
  inbox_type     TEXT,
  dns            JSONB,
  dns_status     TEXT,
  dns_checked_at TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS domains_user_domain ON domains (user_id, domain);

-- Clients' domain hosts (registrars), connected with their API keys
-- (encrypted), used to point their domains at Mithmill's Cloudflare.
CREATE TABLE IF NOT EXISTS registrar_accounts (
  id          SERIAL PRIMARY KEY,
  user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider    TEXT NOT NULL,
  label       TEXT NOT NULL DEFAULT '',
  creds       BYTEA NOT NULL,
  hint        TEXT NOT NULL DEFAULT '',
  last_ok_at  TIMESTAMPTZ,
  last_error  TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Cloudflare: the zone, its status and nameservers, and whether the
-- registrar was switched to them (updated / failed / manual / done).
ALTER TABLE domains ADD COLUMN IF NOT EXISTS registrar_account_id INT REFERENCES registrar_accounts(id) ON DELETE SET NULL;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS cf_zone_id TEXT;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS cf_status TEXT;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS cf_nameservers JSONB;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS cf_error TEXT NOT NULL DEFAULT '';
ALTER TABLE domains ADD COLUMN IF NOT EXISTS cf_checked_at TIMESTAMPTZ;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS ns_status TEXT;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS ns_error TEXT NOT NULL DEFAULT '';
ALTER TABLE domains ADD COLUMN IF NOT EXISTS ns_updated_at TIMESTAMPTZ;
ALTER TABLE domains ADD COLUMN IF NOT EXISTS added_by_client BOOLEAN NOT NULL DEFAULT false;

-- Clients' sequencers (Instantly, Smartlead, …), with API keys / logins
-- (encrypted). Mailboxes are connected by a background queue (connector.js):
-- connect_jobs is each attempt (step, error, on-screen details of a failure),
-- mailbox_connections the current state per mailbox and sequencer.
CREATE TABLE IF NOT EXISTS sequencer_accounts (
  id          SERIAL PRIMARY KEY,
  user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider    TEXT NOT NULL,
  label       TEXT NOT NULL DEFAULT '',
  creds       BYTEA NOT NULL,
  hint        TEXT NOT NULL DEFAULT '',
  last_ok_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mailbox_connections (
  mailbox_id   INT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  sequencer_id INT NOT NULL REFERENCES sequencer_accounts(id) ON DELETE CASCADE,
  status       TEXT NOT NULL,
  error        TEXT NOT NULL DEFAULT '',
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (mailbox_id, sequencer_id)
);
CREATE TABLE IF NOT EXISTS connect_jobs (
  id           SERIAL PRIMARY KEY,
  user_id      INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sequencer_id INT NOT NULL REFERENCES sequencer_accounts(id) ON DELETE CASCADE,
  mailbox_id   INT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  status       TEXT NOT NULL DEFAULT 'queued',
  step         TEXT NOT NULL DEFAULT '',
  error        TEXT NOT NULL DEFAULT '',
  diag         JSONB,
  attempts     INT NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at   TIMESTAMPTZ,
  finished_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS connect_jobs_queue ON connect_jobs (status, id);
-- Consent-based sequencers (PlusVibe): status 'authorize' while the client
-- opens the sign-in link (encrypted here) and approves it.
ALTER TABLE mailbox_connections ADD COLUMN IF NOT EXISTS consent_url BYTEA;
ALTER TABLE mailbox_connections ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ;

-- White-label reseller whose clients pay through Mithmill's processor
-- (Mixxbee LLC): their brand and logo, with "Payments powered by Mixxbee".
ALTER TABLE resellers ADD COLUMN IF NOT EXISTS use_mixxbee BOOLEAN NOT NULL DEFAULT false;

-- A reseller's own portal address (e.g. portal.theirbrand.com, a CNAME to
-- this service): opening it shows their brand; their clients' links use it.
ALTER TABLE resellers ADD COLUMN IF NOT EXISTS custom_domain TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS resellers_custom_domain ON resellers (lower(custom_domain)) WHERE custom_domain <> '';

-- One batch, several mailbox types: the extra types are parts of the main
-- batch (parent_order_id). Only the main batch renews with an invoice and
-- reminders; its invoice has a line per part.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS parent_order_id INT REFERENCES orders(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS orders_parent ON orders (parent_order_id) WHERE parent_order_id IS NOT NULL;

-- Some types are sold per domain, not per mailbox: per_domain is how many
-- inboxes one domain includes (0 = priced per mailbox). Azure: $X per domain
-- of up to 99 inboxes. Set once; the owner can change it under Settings.
ALTER TABLE pricing ADD COLUMN IF NOT EXISTS per_domain INT NOT NULL DEFAULT 0;
UPDATE pricing SET per_domain = 99 WHERE inbox_type = 'azure' AND per_domain = 0
  AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'azure_per_domain_v1');
INSERT INTO settings (key, value) VALUES ('azure_per_domain_v1', 'done') ON CONFLICT (key) DO NOTHING;

-- Pre-warmed inboxes: Mithmill's own stock of warmed mailboxes, sold to
-- clients. Stages: warming (14 days) -> available -> premium (after 30 days
-- unsold); sold when tagged to a client. status_since is when the current
-- stage began (moved forward by exactly 14 / 30 days on each automatic step).
CREATE TABLE IF NOT EXISTS prewarmed (
  id             SERIAL PRIMARY KEY,
  email          TEXT NOT NULL UNIQUE,
  password       BYTEA NOT NULL,
  domain         TEXT NOT NULL,
  inbox_type     TEXT,
  status         TEXT NOT NULL DEFAULT 'warming' CHECK (status IN ('warming', 'available', 'premium', 'sold')),
  status_since   TIMESTAMPTZ NOT NULL DEFAULT now(),
  warmup_started DATE,
  sold_to        INT REFERENCES users(id) ON DELETE SET NULL,
  sold_at        TIMESTAMPTZ,
  sold_from      TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS prewarmed_status ON prewarmed (status);
CREATE INDEX IF NOT EXISTS prewarmed_domain ON prewarmed (domain);
-- When each domain's registration expires (from RDAP), checked regularly.
CREATE TABLE IF NOT EXISTS domain_expiry (
  domain     TEXT PRIMARY KEY,
  expires_on DATE,
  registrar  TEXT NOT NULL DEFAULT '',
  checked_at TIMESTAMPTZ,
  error      TEXT NOT NULL DEFAULT ''
);
-- Lookups that rdap.org refused (403, before lookups went to the registries directly) are retried.
UPDATE domain_expiry SET checked_at = NULL WHERE expires_on IS NULL AND error LIKE 'Lookup failed (403)%';
-- Domains the .co registry rate-limited (429) are looked up again, now paced.
UPDATE domain_expiry SET checked_at = NULL WHERE expires_on IS NULL AND error LIKE 'Lookup failed (429)%';
-- .co lookups answered 'not found' by RDAP are retried with the WHOIS fallback.
UPDATE domain_expiry SET checked_at = NULL WHERE expires_on IS NULL AND error = 'Not found in the registry' AND domain LIKE '%.co';

-- Active domains: Mithmill's own sending domains (not clients'). The owner
-- sees all; team members the owner gives access (users.domains_access) see
-- only the ones they added. Cancelling one emails the alert addresses.
ALTER TABLE users ADD COLUMN IF NOT EXISTS domains_access BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS active_domains (
  id           SERIAL PRIMARY KEY,
  domain       TEXT NOT NULL,
  users_count  INT NOT NULL DEFAULT 0,
  created_on   DATE,
  provider     TEXT NOT NULL DEFAULT '',
  notes        TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  added_by     INT REFERENCES users(id) ON DELETE SET NULL,
  cancelled_at TIMESTAMPTZ,
  cancelled_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The team member a domain is sold by / pushed to (shows in their portal).
ALTER TABLE active_domains ADD COLUMN IF NOT EXISTS sold_by INT REFERENCES users(id) ON DELETE SET NULL;
UPDATE active_domains d SET sold_by = d.added_by FROM users u
  WHERE d.sold_by IS NULL AND u.id = d.added_by AND u.role = 'staff';
-- A domain can appear more than once: each line is a purchase (more users
-- bought on another date). So the domain is no longer unique.
DROP INDEX IF EXISTS active_domains_domain;
CREATE INDEX IF NOT EXISTS active_domains_lower ON active_domains (lower(domain));

-- Tags on active domains (e.g. "Client X", "Warm-up batch 3"), personal to each person (owner_id, below).
CREATE TABLE IF NOT EXISTS domain_tags (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  color      TEXT NOT NULL DEFAULT 'indigo',
  created_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS active_domain_tags (
  domain_id INT NOT NULL REFERENCES active_domains(id) ON DELETE CASCADE,
  tag_id    INT NOT NULL REFERENCES domain_tags(id) ON DELETE CASCADE,
  PRIMARY KEY (domain_id, tag_id)
);
CREATE INDEX IF NOT EXISTS active_domain_tags_tag ON active_domain_tags (tag_id);
-- Tags are personal: each person has their own (owner_id) and only sees
-- their own tags on domains. Existing tags belong to whoever created them.
ALTER TABLE domain_tags ADD COLUMN IF NOT EXISTS owner_id INT REFERENCES users(id) ON DELETE CASCADE;
UPDATE domain_tags SET owner_id = COALESCE(created_by, (SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1)) WHERE owner_id IS NULL;
DROP INDEX IF EXISTS domain_tags_name;
CREATE UNIQUE INDEX IF NOT EXISTS domain_tags_owner_name ON domain_tags (owner_id, lower(name));

-- Clients' own tags on their mailboxes (e.g. "Campaign A", "Client X").
CREATE TABLE IF NOT EXISTS mailbox_tags (
  id         SERIAL PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  color      TEXT NOT NULL DEFAULT 'indigo',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS mailbox_tags_user_name ON mailbox_tags (user_id, lower(name));
CREATE TABLE IF NOT EXISTS mailbox_tag_links (
  mailbox_id INT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  tag_id     INT NOT NULL REFERENCES mailbox_tags(id) ON DELETE CASCADE,
  PRIMARY KEY (mailbox_id, tag_id)
);

-- Offer emails ("Email clients", owner only). A client can opt out with the
-- unsubscribe link; service emails (invoices, renewals) still go out.
ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_opt_out BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS broadcasts (
  id          SERIAL PRIMARY KEY,
  subject     TEXT NOT NULL,
  body        TEXT NOT NULL,
  cta_label   TEXT NOT NULL DEFAULT '',
  cta_url     TEXT NOT NULL DEFAULT '',
  segments    TEXT[] NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'done', 'stopped')),
  created_by  INT REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS broadcast_recipients (
  broadcast_id INT NOT NULL REFERENCES broadcasts(id) ON DELETE CASCADE,
  user_id      INT REFERENCES users(id) ON DELETE SET NULL,
  email        TEXT NOT NULL,
  name         TEXT NOT NULL DEFAULT '',
  company      TEXT NOT NULL DEFAULT '',
  segment      TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  sent_at      TIMESTAMPTZ,
  PRIMARY KEY (broadcast_id, email)
);
CREATE INDEX IF NOT EXISTS broadcast_recipients_pending ON broadcast_recipients (broadcast_id) WHERE status = 'pending';

-- CC / BCC remembered per client for invoice emails (comma-separated).
ALTER TABLE users ADD COLUMN IF NOT EXISTS invoice_cc TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS invoice_bcc TEXT NOT NULL DEFAULT '';
ALTER TABLE invites ADD COLUMN IF NOT EXISTS invoice_cc TEXT NOT NULL DEFAULT '';
ALTER TABLE invites ADD COLUMN IF NOT EXISTS invoice_bcc TEXT NOT NULL DEFAULT '';

-- Affiliates: people paid a % commission on the clients they bring (see affiliates.js).
CREATE TABLE IF NOT EXISTS affiliates (
  user_id           INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code              TEXT NOT NULL UNIQUE,              -- referral link: /r/<code>
  default_rate      NUMERIC(6,3) NOT NULL DEFAULT 10 CHECK (default_rate >= 0 AND default_rate <= 100),
  type_rates        JSONB NOT NULL DEFAULT '{}',       -- mailbox type -> % (overrides the default)
  duration          TEXT NOT NULL DEFAULT 'lifetime' CHECK (duration IN ('lifetime', 'months', 'first')),
  duration_months   INT NOT NULL DEFAULT 12 CHECK (duration_months BETWEEN 1 AND 120),
  active            BOOLEAN NOT NULL DEFAULT true,     -- paused: no new commission
  notify_commission BOOLEAN NOT NULL DEFAULT true,
  payout_method     TEXT NOT NULL DEFAULT '',
  payout_details    BYTEA,                             -- encrypted
  note              TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS affiliate_id INT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS affiliate_since TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS affiliate_rate NUMERIC(6,3);  -- this client's own %, overrides the affiliate's
ALTER TABLE invites ADD COLUMN IF NOT EXISTS affiliate_id INT REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS users_affiliate ON users (affiliate_id) WHERE affiliate_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS affiliate_payouts (
  id           SERIAL PRIMARY KEY,
  affiliate_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount       NUMERIC(12,2) NOT NULL,
  method       TEXT NOT NULL DEFAULT '',
  reference    TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  paid_on      DATE NOT NULL DEFAULT CURRENT_DATE,
  created_by   INT REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS affiliate_commissions (
  id           SERIAL PRIMARY KEY,
  affiliate_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id    INT REFERENCES users(id) ON DELETE SET NULL,
  invoice_id   INT REFERENCES invoices(id) ON DELETE SET NULL,
  kind         TEXT NOT NULL DEFAULT 'earned' CHECK (kind IN ('earned', 'adjustment', 'manual')),
  base         NUMERIC(12,2) NOT NULL DEFAULT 0,   -- the invoice amount it's on
  rate         NUMERIC(6,3) NOT NULL DEFAULT 0,    -- % fixed when earned
  amount       NUMERIC(12,2) NOT NULL,
  note         TEXT NOT NULL DEFAULT '',
  earned_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  payout_id    INT REFERENCES affiliate_payouts(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS affiliate_commissions_aff ON affiliate_commissions (affiliate_id);
CREATE INDEX IF NOT EXISTS affiliate_commissions_inv ON affiliate_commissions (invoice_id);

CREATE TABLE IF NOT EXISTS affiliate_referrals (
  id           SERIAL PRIMARY KEY,
  affiliate_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL DEFAULT '',
  email        TEXT NOT NULL,
  company      TEXT NOT NULL DEFAULT '',
  message      TEXT NOT NULL DEFAULT '',
  source       TEXT NOT NULL DEFAULT 'link' CHECK (source IN ('link', 'portal')),
  status       TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'accepted', 'declined')),
  client_id    INT REFERENCES users(id) ON DELETE SET NULL,
  ip           TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at   TIMESTAMPTZ
);

-- Google Postmaster Tools (v2 API): each client domain's state there and its
-- daily Gmail stats. Rates are fractions (0.003 = 0.3%).
CREATE TABLE IF NOT EXISTS postmaster_domains (
  domain        TEXT PRIMARY KEY,
  state         TEXT NOT NULL DEFAULT 'missing',   -- missing | unverified | verified | error
  permission    TEXT,
  txt_token     TEXT,
  compliance    JSONB,
  error         TEXT,
  checked_at    TIMESTAMPTZ,
  stats_at      TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS postmaster_stats (
  domain        TEXT NOT NULL,
  day           DATE NOT NULL,
  spam_rate     DOUBLE PRECISION,
  spf_rate      DOUBLE PRECISION,
  dkim_rate     DOUBLE PRECISION,
  dmarc_rate    DOUBLE PRECISION,
  error_rate    DOUBLE PRECISION,
  PRIMARY KEY (domain, day)
);

-- Domain Guard: a client was told one of their domains' Gmail spam rate is
-- too high (stop sending, warm it up). Open while cleared_at is NULL; cleared
-- once the rate is back under 0.1%. Keeps alerts from repeating every sync.
CREATE TABLE IF NOT EXISTS domain_alerts (
  user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain      TEXT NOT NULL,
  spam_rate   DOUBLE PRECISION,
  alerted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_at  TIMESTAMPTZ,
  PRIMARY KEY (user_id, domain)
);

-- Each domain's Gmail health as of the last sync (see postmaster.level), so
-- every domain list can show it with a join: good | warn | bad | none.
ALTER TABLE postmaster_domains ADD COLUMN IF NOT EXISTS level TEXT;
ALTER TABLE postmaster_domains ADD COLUMN IF NOT EXISTS spam_now DOUBLE PRECISION;
ALTER TABLE postmaster_domains ADD COLUMN IF NOT EXISTS spam7 DOUBLE PRECISION;
ALTER TABLE postmaster_domains ADD COLUMN IF NOT EXISTS last_day DATE;

-- Pre-warmed inboxes' authenticator (2FA) keys, encrypted like mailboxes';
-- copied to the client's mailbox when the inbox is sold.
ALTER TABLE prewarmed ADD COLUMN IF NOT EXISTS totp_secret BYTEA;

-- A pre-warmed inbox sold to someone who isn't a client in the portal: just
-- the name from the upload (sold_to stays NULL).
ALTER TABLE prewarmed ADD COLUMN IF NOT EXISTS sold_to_name TEXT;
-- When an inbox was marked unsold by hand: a copy still in a client's Mailboxes from before then doesn't re-sell it.
ALTER TABLE prewarmed ADD COLUMN IF NOT EXISTS unsold_at TIMESTAMPTZ;

-- Automatic Google Workspace setup (gworkspace.js): one row per domain of an
-- order placed with the automatic form. users is [{ username, first_name,
-- last_name, password (encrypted, base64), is_admin, done, error }].
CREATE TABLE IF NOT EXISTS gw_setups (
  id           SERIAL PRIMARY KEY,
  order_id     INT REFERENCES orders(id) ON DELETE CASCADE,
  user_id      INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain_id    INT REFERENCES domains(id) ON DELETE SET NULL,
  domain       TEXT NOT NULL,
  zone_id      TEXT NOT NULL,
  users        JSONB NOT NULL DEFAULT '[]',
  step         TEXT NOT NULL DEFAULT 'create',
  failed_step  TEXT NOT NULL DEFAULT '',
  state        TEXT NOT NULL DEFAULT '',
  error        TEXT NOT NULL DEFAULT '',
  attempts     INT NOT NULL DEFAULT 0,
  workspace_id TEXT,
  dns_done     TEXT NOT NULL DEFAULT '',
  dns_at       TIMESTAMPTZ,
  verified_at  TIMESTAMPTZ,
  next_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gw_setups_order ON gw_setups (order_id);
-- The verification code read from the Admin console, how many times the
-- browser step ran, and what was on screen when it failed.
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS verification_code TEXT;
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS admin_runs INT NOT NULL DEFAULT 0;
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS admin_at TIMESTAMPTZ;
-- 'import': a Workspace that already exists (admin uploaded a CSV): no reseller
-- platform; skip lists the steps already done (users, dns, verify, twofa, sequencer, dkim).
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'reseller';
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS skip TEXT NOT NULL DEFAULT '';
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS diag JSONB;
-- 2FA and DKIM steps: when the client was told the mailboxes are ready, and DKIM.
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ;
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS dkim_selector TEXT;
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS dkim_at TIMESTAMPTZ;
-- PlusVibe step: when PlusVibe's app was trusted, the sequencer used, any note.
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS plusvibe_trusted_at TIMESTAMPTZ;
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS plusvibe_seq_id INT;
ALTER TABLE gw_setups ADD COLUMN IF NOT EXISTS plusvibe_note TEXT NOT NULL DEFAULT '';
-- App passwords made for a mailbox on request (beta clients): the 16 letters
-- (encrypted), and how the last request went: '' | queued | running | done | failed.
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS app_password BYTEA;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS app_pw_status TEXT NOT NULL DEFAULT '';
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS app_pw_error TEXT NOT NULL DEFAULT '';
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS app_pw_at TIMESTAMPTZ;
-- Mailbox password changes requested by the client (queued browser job).
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS pw_new BYTEA;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS pw_status TEXT NOT NULL DEFAULT '';
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS pw_error TEXT NOT NULL DEFAULT '';
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS pw_at TIMESTAMPTZ;
-- Extra permissions the owner grants a team member (see PERMS in server.js).
ALTER TABLE users ADD COLUMN IF NOT EXISTS perms TEXT[] NOT NULL DEFAULT '{}';
-- Whose portal a team member with the "watch" permission may open (view only).
ALTER TABLE users ADD COLUMN IF NOT EXISTS watch_ids INTEGER[] NOT NULL DEFAULT '{}';
-- Pre-warmed stock connected to Mithmill's own sequencers (admin panel):
-- the same queue (connect_jobs, with prewarmed_id instead of mailbox_id).
ALTER TABLE connect_jobs ALTER COLUMN mailbox_id DROP NOT NULL;
ALTER TABLE connect_jobs ADD COLUMN IF NOT EXISTS prewarmed_id INT REFERENCES prewarmed(id) ON DELETE CASCADE;
CREATE TABLE IF NOT EXISTS prewarmed_connections (
  prewarmed_id INT NOT NULL REFERENCES prewarmed(id) ON DELETE CASCADE,
  sequencer_id INT NOT NULL REFERENCES sequencer_accounts(id) ON DELETE CASCADE,
  status       TEXT NOT NULL,
  error        TEXT NOT NULL DEFAULT '',
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  consent_url  BYTEA,
  consent_at   TIMESTAMPTZ,
  PRIMARY KEY (prewarmed_id, sequencer_id)
);
-- Pre-warmed "already sold" sync looks mailboxes up by lower(email).
CREATE INDEX IF NOT EXISTS mailboxes_lower_email ON mailboxes (lower(email), created_at);
CREATE INDEX IF NOT EXISTS prewarmed_lower_email ON prewarmed (lower(email));
-- Pre-warmed stock is only pre-warmed: plain Google / Microsoft types become the pre-warmed ones.
UPDATE prewarmed SET inbox_type = 'google_pre_warmed'
 WHERE inbox_type IN ('google_workspace', 'google_workspace_non_admin') AND EXISTS (SELECT 1 FROM pricing WHERE inbox_type = 'google_pre_warmed');
UPDATE prewarmed SET inbox_type = 'microsoft_pre_warmed'
 WHERE inbox_type IN ('azure', 'm365_admin', 'm365_non_admin') AND EXISTS (SELECT 1 FROM pricing WHERE inbox_type = 'microsoft_pre_warmed');
-- Google pre-warmed connects run on our own laptops (connect workers) or by a
-- person at the connect desk: the server starts the sequencer's sign-in session
-- (its API key never leaves the server), the laptop / person signs in, the
-- server confirms it with the sequencer.
CREATE TABLE IF NOT EXISTS connect_workers (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  daily_limit  INT NOT NULL DEFAULT 300,
  enabled      BOOLEAN NOT NULL DEFAULT true,
  paused_until TIMESTAMPTZ,
  pause_reason TEXT NOT NULL DEFAULT '',
  last_seen    TIMESTAMPTZ,
  last_ip      TEXT,
  version      TEXT,
  created_by   INT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE connect_workers ADD COLUMN IF NOT EXISTS last_job_at TIMESTAMPTZ;
ALTER TABLE connect_workers ADD COLUMN IF NOT EXISTS refusals INT NOT NULL DEFAULT 0;
ALTER TABLE connect_workers ADD COLUMN IF NOT EXISTS refusal_since TIMESTAMPTZ;
ALTER TABLE connect_jobs ADD COLUMN IF NOT EXISTS worker_id INT REFERENCES connect_workers(id) ON DELETE SET NULL;
ALTER TABLE connect_jobs ADD COLUMN IF NOT EXISTS desk_by INT;
ALTER TABLE connect_jobs ADD COLUMN IF NOT EXISTS desk BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE connect_jobs ADD COLUMN IF NOT EXISTS handoff JSONB;
-- Leads from the public website (mithmill.com): Christmas deal requests, affiliate applications, ...
CREATE TABLE IF NOT EXISTS website_leads (
  id         SERIAL PRIMARY KEY,
  kind       TEXT NOT NULL,
  email      TEXT NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  data       JSONB NOT NULL DEFAULT '{}'::jsonb,
  page       TEXT NOT NULL DEFAULT '',
  ip         TEXT NOT NULL DEFAULT '',
  country    TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'new',
  note       TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS website_leads_created_idx ON website_leads (created_at DESC);
