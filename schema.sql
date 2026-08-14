-- BROKR real backend — D1 schema
-- Mirrors src/types/index.ts in brokr-app as closely as possible so the
-- eventual client integration is a straight mapping, not a redesign.
-- All money fields are stored in cents (integer) to avoid float rounding;
-- convert to Rand in the API layer before returning to the client.

PRAGMA foreign_keys = ON;

-- ---------- identity ----------

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,          -- PBKDF2 via Web Crypto, see worker.ts
  role          TEXT NOT NULL CHECK (role IN ('customer','broker')),
  full_name     TEXT NOT NULL,
  phone         TEXT,
  id_number     TEXT,                   -- SA ID number — see POPIA checklist re: encryption at rest
  address       TEXT,
  date_of_birth TEXT,
  created_at    INTEGER NOT NULL
);

CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,          -- random token, returned to client as bearer token
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

-- Failed-login brute-force guard — see checkLoginRateLimit() in worker.ts.
-- Self-pruning: old rows are deleted on every check rather than needing a
-- separate cleanup job, so this table never grows unbounded.
CREATE TABLE login_attempts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  email        TEXT NOT NULL,
  attempted_at INTEGER NOT NULL
);
CREATE INDEX idx_login_attempts_email ON login_attempts(email, attempted_at);

-- ---------- broker's book of business ----------
-- A "client" is the broker's view of a customer. customer_user_id is nullable
-- because a broker can have clients who haven't created an app login yet.

CREATE TABLE clients (
  id               TEXT PRIMARY KEY,
  broker_user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  customer_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  name             TEXT NOT NULL,
  renewal_date     TEXT NOT NULL,
  health_score     INTEGER,
  status           TEXT NOT NULL CHECK (status IN ('active','renewal_risk','lapsed')),
  renewal_status   TEXT CHECK (renewal_status IN ('pending','accepted','declined')),
  decline_reason   TEXT,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_clients_broker ON clients(broker_user_id);
CREATE INDEX idx_clients_customer ON clients(customer_user_id);

CREATE TABLE client_policies (
  id        TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  product   TEXT NOT NULL CHECK (product IN ('motor','home','business','life')),
  premium_c INTEGER NOT NULL             -- cents
);
CREATE INDEX idx_policies_client ON client_policies(client_id);

-- ---------- broker queue (needs analysis / renewal / claim / gap alert / quote) ----------

CREATE TABLE queue_items (
  id             TEXT PRIMARY KEY,
  broker_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id      TEXT REFERENCES clients(id) ON DELETE SET NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('needs_analysis','renewal','claim','gap_alert','quote','wills_referral')),
  client_name    TEXT NOT NULL,
  summary        TEXT NOT NULL,
  ai_draft       TEXT NOT NULL,
  confidence     TEXT NOT NULL CHECK (confidence IN ('confirmed','estimated','unsure')),
  status         TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')) DEFAULT 'pending',
  created_at     INTEGER NOT NULL
);
CREATE INDEX idx_queue_broker ON queue_items(broker_user_id);
CREATE INDEX idx_queue_status ON queue_items(status);

-- ---------- commission ----------

CREATE TABLE commission_records (
  id             TEXT PRIMARY KEY,
  broker_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id      TEXT REFERENCES clients(id) ON DELETE SET NULL,
  client_name    TEXT NOT NULL,
  policy         TEXT NOT NULL,
  premium_c      INTEGER NOT NULL,
  type           TEXT NOT NULL CHECK (type IN ('new_business','renewal','override')),
  pct            REAL NOT NULL,
  amount_c       INTEGER NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('paid','pending','awaiting_bind','clawback_risk')),
  created_at     INTEGER NOT NULL
);
CREATE INDEX idx_commission_broker ON commission_records(broker_user_id);

-- ---------- appointments ----------

CREATE TABLE appointments (
  id             TEXT PRIMARY KEY,
  broker_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id      TEXT REFERENCES clients(id) ON DELETE SET NULL,
  client_name    TEXT NOT NULL,
  purpose        TEXT NOT NULL,
  starts_at      INTEGER NOT NULL,
  duration_mins  INTEGER NOT NULL,
  method         TEXT NOT NULL CHECK (method IN ('call','video','in_person')),
  completed      INTEGER NOT NULL DEFAULT 0   -- 0/1
);
CREATE INDEX idx_appt_broker ON appointments(broker_user_id);

-- ---------- customer-side data ----------

CREATE TABLE claim_history (
  id               TEXT PRIMARY KEY,
  customer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_name      TEXT NOT NULL,
  claim_type       TEXT NOT NULL,
  claim_date       TEXT NOT NULL,
  amount_c         INTEGER,               -- null while still being assessed
  status           TEXT NOT NULL CHECK (status IN ('paid','in_review','declined')),
  queue_item_id    TEXT REFERENCES queue_items(id) ON DELETE SET NULL
);
CREATE INDEX idx_claims_customer ON claim_history(customer_user_id);

CREATE TABLE policy_documents (
  id               TEXT PRIMARY KEY,
  customer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product          TEXT NOT NULL CHECK (product IN ('motor','home','business','life')),
  type             TEXT NOT NULL CHECK (type IN ('schedule','wording','certificate')),
  name             TEXT NOT NULL,
  policy_number    TEXT NOT NULL,
  issued_at        INTEGER NOT NULL,
  size_kb          INTEGER NOT NULL,
  r2_key           TEXT                    -- set once a real file is uploaded to R2; null = mock/no file yet
);
CREATE INDEX idx_docs_customer ON policy_documents(customer_user_id);

CREATE TABLE billing_records (
  id               TEXT PRIMARY KEY,
  customer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period           TEXT NOT NULL,
  amount_c         INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('paid','failed','upcoming')),
  paid_at          INTEGER
);
CREATE INDEX idx_billing_customer ON billing_records(customer_user_id);

CREATE TABLE household_members (
  id               TEXT PRIMARY KEY,
  customer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  relationship     TEXT NOT NULL,
  date_of_birth    TEXT NOT NULL
);
CREATE INDEX idx_household_customer ON household_members(customer_user_id);

CREATE TABLE asset_rooms (
  id               TEXT PRIMARY KEY,
  customer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  room             TEXT NOT NULL,
  item_count       INTEGER NOT NULL,
  estimated_value_c INTEGER NOT NULL,
  photo_uri        TEXT
);
CREATE INDEX idx_assets_customer ON asset_rooms(customer_user_id);

CREATE TABLE support_tickets (
  id               TEXT PRIMARY KEY,
  customer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type             TEXT NOT NULL CHECK (type IN ('complaint','compliment','query')),
  subject          TEXT NOT NULL,
  message          TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('open','resolved')) DEFAULT 'open',
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_tickets_customer ON support_tickets(customer_user_id);

-- ---------- shared ----------

CREATE TABLE notifications (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  audience      TEXT NOT NULL CHECK (audience IN ('customer','broker')),
  kind          TEXT NOT NULL CHECK (kind IN ('needs_analysis','renewal','claim','gap_alert','quote','wills_referral')),
  tone          TEXT NOT NULL CHECK (tone IN ('info','success','warning')),
  client_name   TEXT NOT NULL,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  read          INTEGER NOT NULL DEFAULT 0,
  queue_item_id TEXT REFERENCES queue_items(id) ON DELETE SET NULL
);
CREATE INDEX idx_notifications_user ON notifications(user_id);

CREATE TABLE chat_messages (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  content    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_chat_user ON chat_messages(user_id);

-- ---------- wills referral ----------
-- Deliberately minimal: this is a lead-capture handoff to the broker, not a
-- document generator. Drafting an actual will has real legal-formality
-- requirements (SA Wills Act: signed, witnessed by 2 people present
-- simultaneously) that a self-serve in-app flow shouldn't attempt.

CREATE TABLE wills_referrals (
  id               TEXT PRIMARY KEY,
  customer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  full_name        TEXT NOT NULL,
  contact_number   TEXT NOT NULL,
  preferred_time   TEXT,
  note             TEXT,
  status           TEXT NOT NULL CHECK (status IN ('new','contacted','closed')) DEFAULT 'new',
  queue_item_id    TEXT REFERENCES queue_items(id) ON DELETE SET NULL,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_wills_customer ON wills_referrals(customer_user_id);
