/**
 * Portfolio Tracker — Backend API Server
 * v3.0 — Multi-User / Multi-Portfolio Edition
 *
 * New in v3:
 *  - users table: username + PIN (bcrypt)
 *  - portfolios now belong to a user (user_id FK)
 *  - user auth routes: /api/users/login, /api/users/register
 *  - portfolio routes scoped under authenticated user
 *  - historical price lookup: /api/quotes/lookup/:symbol/:date
 *  - all v2 features preserved (Yahoo/AV quotes, FX, AV usage)
 */

const express     = require('express');
const cors        = require('cors');
const helmet      = require('helmet');
const compression = require('compression');
const rateLimit   = require('express-rate-limit');
const Database    = require('better-sqlite3');
const bcrypt      = require('bcrypt');
const fetch       = require('node-fetch');
const path        = require('path');
const crypto      = require('crypto');
const nodemailer  = require('nodemailer');
const { generateRegistrationOptions, verifyRegistrationResponse,
        generateAuthenticationOptions, verifyAuthenticationResponse } = require('@simplewebauthn/server');
const fs          = require('fs');
const ExcelJS     = require('exceljs');
const pdfParse    = require('pdf-parse');
// yahoo-finance2 v3: must be instantiated (was a default export in v2)
const YahooFinance = require('yahoo-finance2').default;
const yahooFinance = new YahooFinance();

// Silence yahoo-finance2 survey notices
try {
  yahooFinance.suppressNotices(['yahooSurvey', 'ripHistorical']);
} catch (_) { /* method may not exist in all versions */ }

// ─── Config ──────────────────────────────────────────────────────────────────
const app           = express();
const PORT          = process.env.PORT          || 3001;
const DB_PATH       = process.env.DATABASE_PATH || path.join(__dirname, 'data', 'portfolio.db');
// QUOTE_TTL_MIN kept only as override; smart TTL is used by default
const QUOTE_TTL_MIN_OVERRIDE = process.env.QUOTE_TTL_MIN ? parseInt(process.env.QUOTE_TTL_MIN, 10) : null;
const FX_TTL_MIN             = parseInt(process.env.FX_TTL_MIN || '60', 10);

// ── Smart TTL: 60 min during market hours (Mon–Fri 08:00–22:00 local server time)
//              24h outside market hours (nights, weekends)
//              Force-refresh always bypasses this
function getQuoteTtlMin() {
  if (QUOTE_TTL_MIN_OVERRIDE !== null) return QUOTE_TTL_MIN_OVERRIDE;
  const now  = new Date();
  const day  = now.getDay();          // 0=Sun, 6=Sat
  const hour = now.getHours() + now.getMinutes() / 60;
  const isWeekday     = day >= 1 && day <= 5;
  const isMarketHours = hour >= 8 && hour < 22;
  return (isWeekday && isMarketHours) ? 60 : 1440; // 1h vs 24h
}
const LOG_LEVEL     = process.env.LOG_LEVEL || 'info';
const BCRYPT_ROUNDS = 10;

// ─── Logger ──────────────────────────────────────────────────────────────────
const log = {
  info:  (...a) => ['info','debug'].includes(LOG_LEVEL) && console.log('[INFO]',  ...a),
  warn:  (...a) => ['info','debug','warn'].includes(LOG_LEVEL) && console.warn('[WARN]', ...a),
  error: (...a) => console.error('[ERROR]', ...a),
  debug: (...a) => LOG_LEVEL === 'debug' && console.log('[DEBUG]', ...a),
};

// ─── DB Setup ────────────────────────────────────────────────────────────────
const dataDir = path.dirname(DB_PATH);
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ── Schema v3 ────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    username    TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    pin_hash    TEXT    NOT NULL,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS portfolios (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER,
    name        TEXT    NOT NULL,
    color       TEXT    DEFAULT '#3b82f6',
    deleted_at  DATETIME,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    portfolio_id INTEGER NOT NULL,
    symbol       TEXT    NOT NULL,
    name         TEXT,
    quantity     REAL    NOT NULL,
    price        REAL    NOT NULL,
    price_usd    REAL    NOT NULL DEFAULT 0,
    date         TEXT    NOT NULL,
    type         TEXT    NOT NULL CHECK(type IN ('BUY','SELL')),
    currency     TEXT    DEFAULT 'USD',
    notes        TEXT,
    created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (portfolio_id) REFERENCES portfolios(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS settings (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      INTEGER NOT NULL UNIQUE,
    data_source  TEXT    DEFAULT 'yahoo',
    api_keys     TEXT    DEFAULT '{}',
    display_ccy  TEXT    DEFAULT 'USD',
    updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS quotes_cache (
    symbol     TEXT    PRIMARY KEY,
    data       TEXT    NOT NULL,
    source     TEXT    DEFAULT 'yahoo',
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Parsed quote store: lightweight row per symbol, no raw JSON blob needed for display
  CREATE TABLE IF NOT EXISTS parsed_quotes (
    symbol      TEXT    PRIMARY KEY,
    data        TEXT    NOT NULL,     -- JSON: price, changePct, refs, name, pe, etc.
    source      TEXT    DEFAULT 'yahoo',
    market_date TEXT,                 -- YYYY-MM-DD of the trading day this price belongs to
    updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_pq_updated ON parsed_quotes(updated_at);

  CREATE TABLE IF NOT EXISTS fx_cache (
    pair       TEXT    PRIMARY KEY,
    rate       REAL    NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS av_usage (
    date        TEXT    PRIMARY KEY,
    calls       INTEGER NOT NULL DEFAULT 0,
    updated_at  TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS user_kv (
    user_id    INTEGER NOT NULL,
    key        TEXT    NOT NULL,
    value      TEXT    NOT NULL DEFAULT '{}',
    updated_at TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, key)
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT    PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  -- Registration is invite-only: one-time codes created by logged-in users
  CREATE TABLE IF NOT EXISTS invites (
    code       TEXT    PRIMARY KEY,               -- normalised: 6 chars, no dash
    created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TEXT    NOT NULL,
    used_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    used_at    TEXT
  );
  -- Passkeys (WebAuthn). credential_id and public_key are base64url.
  CREATE TABLE IF NOT EXISTS passkeys (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT    NOT NULL UNIQUE,
    public_key    TEXT    NOT NULL,
    counter       INTEGER NOT NULL DEFAULT 0,   -- stays 0 for synced (Apple/Google) passkeys
    transports    TEXT,                         -- JSON array
    device_name   TEXT,
    created_at    TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at  TEXT
  );
  -- One-time challenges of running WebAuthn ceremonies (5 min)
  CREATE TABLE IF NOT EXISTS webauthn_challenges (
    challenge  TEXT PRIMARY KEY,               -- base64url, as it comes back in clientDataJSON
    purpose    TEXT NOT NULL,                  -- 'register' | 'login'
    user_id    INTEGER,                        -- NULL for login: the user is not known yet
    expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_etfs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    ticker     TEXT    NOT NULL,
    name       TEXT,
    provider   TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, ticker),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS savings_plans (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    portfolio_id      INTEGER NOT NULL,
    symbol            TEXT    NOT NULL,
    name              TEXT,
    currency          TEXT    DEFAULT 'USD',
    start_date        TEXT    NOT NULL,
    end_date          TEXT    NOT NULL,
    periodicity       TEXT    NOT NULL,
    budget_per_period REAL    NOT NULL,
    last_booked_date  TEXT,
    created_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (portfolio_id) REFERENCES portfolios(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_tx_portfolio ON transactions(portfolio_id);
  CREATE INDEX IF NOT EXISTS idx_tx_symbol    ON transactions(symbol);
  CREATE INDEX IF NOT EXISTS idx_tx_date      ON transactions(date);
  CREATE INDEX IF NOT EXISTS idx_portfolios_user ON portfolios(user_id);
  CREATE INDEX IF NOT EXISTS idx_plans_portfolio ON savings_plans(portfolio_id);

  CREATE TABLE IF NOT EXISTS symbol_isin (
    symbol     TEXT     PRIMARY KEY,
    isin       TEXT,
    source     TEXT     DEFAULT 'yahoo',
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// ── Migrations: add columns to existing DBs that predate schema version ────────
try {
  const txCols = db.prepare('PRAGMA table_info(transactions)').all().map(c => c.name);
  if (!txCols.includes('deleted_at')) {
    db.prepare('ALTER TABLE transactions ADD COLUMN deleted_at DATETIME').run();
    log.info('Migration: added deleted_at to transactions table');
  }
  if (!txCols.includes('notes')) {
    db.prepare('ALTER TABLE transactions ADD COLUMN notes TEXT').run();
    log.info('Migration: added notes to transactions table');
  }
  if (!txCols.includes('isin')) {
    db.prepare('ALTER TABLE transactions ADD COLUMN isin TEXT').run();
    log.info('Migration: added isin to transactions table');
  }
} catch(e) { log.warn('Migration check failed:', e.message); }

// ── Migrations from v2 ───────────────────────────────────────────────────────
// Add user_id to portfolios if upgrading from v2
try { db.exec(`ALTER TABLE portfolios ADD COLUMN user_id INTEGER`); log.info('Migration: portfolios.user_id added'); } catch {}
// Add color to portfolios
try { db.exec(`ALTER TABLE portfolios ADD COLUMN color TEXT DEFAULT '#3b82f6'`); log.info('Migration: portfolios.color added'); } catch {}
// Add name to transactions
try { db.exec(`ALTER TABLE transactions ADD COLUMN name TEXT`); log.info('Migration: transactions.name added'); } catch {}
// Settings: migrate from portfolio_id to user_id scope (keep old column for compat)
try { db.exec(`ALTER TABLE settings ADD COLUMN user_id INTEGER`); log.info('Migration: settings.user_id added'); } catch {}
// Profile + password reset. email is NULL for accounts created before it existed.
// The reset token itself is never stored, only its SHA-256.
try { db.exec(`ALTER TABLE users ADD COLUMN email TEXT`); log.info('Migration: users.email added'); } catch {}
try { db.exec(`ALTER TABLE users ADD COLUMN password_reset_hash TEXT`); log.info('Migration: users.password_reset_hash added'); } catch {}
try { db.exec(`ALTER TABLE users ADD COLUMN password_reset_expires TEXT`); log.info('Migration: users.password_reset_expires added'); } catch {}
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(lower(email)) WHERE email IS NOT NULL`);

log.info('Database ready:', DB_PATH);

// ─── Async route errors ───────────────────────────────────────────────────────
// Express 4 ignores the promise of an async handler. A throw outside its try/catch
// became an unhandled rejection, which ends the Node process, so one bad request could
// take the backend down. Every handler registered below passes its rejection to next().
for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
  const register = app[method].bind(app);
  app[method] = (path, ...handlers) => register(path, ...handlers.map(h =>
    typeof h !== 'function' ? h : (req, res, next) => {
      const out = h(req, res, next);
      if (typeof out?.catch === 'function') out.catch(next);
      return out;
    }));
}

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '1mb' }));
// Rate limit: protect against abuse but generous enough for a private portfolio app.
// 50 symbols × (batch + 2 chart fetches on hover) × multiple users = needs headroom.
// Default 2000/15min = ~133/min which is plenty for personal use.
// Trust nginx reverse proxy (required for correct IP detection behind Docker/nginx)
app.set('trust proxy', 1);

app.use('/api/', rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '2000', 10),
  standardHeaders: true, legacyHeaders: false,
}));

// ─── Helpers ─────────────────────────────────────────────────────────────────
const err = (res, status, msg, detail) =>
  res.status(status).json({ error: msg, ...(detail ? { detail } : {}) });

// In-flight dedup: if two requests come in for the same symbol simultaneously,
// only one fetch goes to Yahoo — the second awaits the first.
const _inFlight = new Map();
function dedupFetch(key, fn) {
  if (_inFlight.has(key)) return _inFlight.get(key);
  const promise = fn().finally(() => _inFlight.delete(key));
  _inFlight.set(key, promise);
  return promise;
}

let cacheHits = 0, cacheMisses = 0;

// AV usage helpers
function avCountToday() {
  const today = new Date().toISOString().slice(0, 10);
  return db.prepare('SELECT calls FROM av_usage WHERE date = ?').get(today)?.calls ?? 0;
}
function avCountIncrement(n = 1) {
  const today = new Date().toISOString().slice(0, 10);
  db.prepare(`
    INSERT INTO av_usage (date, calls, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(date) DO UPDATE SET calls = calls + ?, updated_at = CURRENT_TIMESTAMP
  `).run(today, n, n);
}

// ════════════════════════════════════════════════════════════════════════════
// USER ROUTES
// ════════════════════════════════════════════════════════════════════════════

// Sessions: login/register issue a random token, the client sends it as
// "Authorization: Bearer <token>". Stored in SQLite so rebuilds don't log tabs out.
const SESSION_TTL = '-30 days';

function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('DELETE FROM sessions WHERE created_at < datetime(\'now\', ?)').run(SESSION_TTL);
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)').run(token, userId);
  return token;
}

const bearerToken = req => req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1] ?? null;

// Logged-in user id for this request, or null
function getUserId(req) {
  const token = bearerToken(req);
  if (!token) return null;
  return db.prepare('SELECT user_id FROM sessions WHERE token = ? AND created_at >= datetime(\'now\', ?)')
           .get(token, SESSION_TTL)?.user_id ?? null;
}

// ── Route guards ─────────────────────────────────────────────────────────────
// 401 without a valid session. Resources of other users answer 404 (not 403) so
// their ids aren't confirmed. Each guard sets req.uid for the handler.
function requireLogin(req, res, next) {
  req.uid = getUserId(req);
  if (!req.uid) return err(res, 401, 'Not logged in');
  next();
}

// :userId (or :id on /users/:id/…) must be the logged-in user
function requireSelf(req, res, next) {
  requireLogin(req, res, () => {
    if (req.uid !== parseInt(req.params.userId ?? req.params.id, 10)) return err(res, 403, 'Forbidden');
    next();
  });
}

const ownsPortfolio = (uid, pid) =>
  !!db.prepare('SELECT 1 FROM portfolios WHERE id=? AND user_id=?').get(pid, uid);

// Builds a guard: `lookup(id, uid)` must find a row owned by the caller
const requireOwned = (what, lookup) => (req, res, next) => {
  requireLogin(req, res, () => {
    if (!lookup(req.params.id, req.uid)) return err(res, 404, `${what} not found`);
    next();
  });
};
const requirePortfolio   = requireOwned('Portfolio',   (id, uid) => ownsPortfolio(uid, id));
const requireTransaction = requireOwned('Transaction', (id, uid) => db.prepare(
  'SELECT 1 FROM transactions t JOIN portfolios p ON p.id = t.portfolio_id WHERE t.id=? AND p.user_id=?').get(id, uid));
const requirePlan        = requireOwned('Savings plan', (id, uid) => db.prepare(
  'SELECT 1 FROM savings_plans s JOIN portfolios p ON p.id = s.portfolio_id WHERE s.id=? AND p.user_id=?').get(id, uid));

// ── Accounts: invites, passwords, mail ───────────────────────────────────────
// Same concept as Budget-Pal's password reset: reset tokens are stored only as
// SHA-256, live 30 min, travel in the URL fragment, and links are built from
// APP_BASE_URL — never from the request's Host header.
const MIN_PASSWORD = 8;
const EMAIL_RE     = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const APP_BASE_URL = (process.env.APP_BASE_URL || 'http://localhost:3002').replace(/\/+$/, '');
const sha256       = s => crypto.createHash('sha256').update(s).digest('hex');
const normEmail    = s => String(s ?? '').trim().toLowerCase();

// Plain SMTP through one mailbox (production: Strato, smtp.strato.de:465 SSL).
// Without SMTP_HOST nothing is sent; outside production the mail goes to the log.
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '465', 10);
const mailer = process.env.SMTP_HOST ? nodemailer.createTransport({
  host: process.env.SMTP_HOST, port: SMTP_PORT, secure: SMTP_PORT === 465,   // 465 = SSL, else STARTTLS
  auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
}) : null;

// Fire-and-forget: never throws, and never logs the body in production (it may hold a reset link)
function sendMail(to, [subject, text]) {
  if (!mailer) {
    if (process.env.NODE_ENV === 'production') log.warn(`No SMTP configured — mail to ${to} not sent (${subject})`);
    else log.warn(`No SMTP configured — mail to ${to}:\n${subject}\n${text}`);
    return;
  }
  mailer.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, text })
    .catch(e => log.error(`Mail to ${to} failed: ${e.message}`));
}

const MAILS = {
  de: {
    reset: ['Fintools: Passwort zurücksetzen',
      'Hallo {name}\n\nFür dein Fintools-Konto wurde ein neues Passwort angefordert. Mit diesem Link setzt du es. Er gilt 30 Minuten und nur einmal:\n\n{link}\n\nHast du das nicht angefordert, ignoriere diese Mail. Dein Passwort bleibt, wie es ist.'],
    changed: ['Fintools: Passwort geändert',
      'Hallo {name}\n\nDas Passwort deines Fintools-Kontos wurde eben geändert. Alle anderen Geräte sind abgemeldet.\n\nWarst du das nicht, setze das Passwort sofort über „Passwort vergessen?“ zurück:\n{link}'],
    passkey: ['Fintools: neuer Passkey',
      'Hallo {name}\n\nFür dein Fintools-Konto wurde eben ein neuer Passkey angelegt.\n\nWarst du das nicht, setze das Passwort sofort über „Passwort vergessen?“ zurück. Dabei werden auch alle Passkeys entfernt:\n{link}'],
  },
  en: {
    reset: ['Fintools: reset your password',
      'Hello {name}\n\nA new password was requested for your Fintools account. Use this link to set it. It is valid for 30 minutes and works once:\n\n{link}\n\nIf you did not request this, ignore this email. Your password stays as it is.'],
    changed: ['Fintools: password changed',
      'Hello {name}\n\nThe password of your Fintools account was just changed. All other devices have been signed out.\n\nIf this wasn\'t you, reset your password right away via “Forgot password?”:\n{link}'],
    passkey: ['Fintools: new passkey',
      'Hello {name}\n\nA new passkey was just added to your Fintools account.\n\nIf this wasn\'t you, reset your password right away via “Forgot password?”. That also removes all passkeys:\n{link}'],
  },
};
const mailText = (lang, kind, name, link) => {
  const [subject, text] = (MAILS[lang] ?? MAILS.en)[kind];
  return [subject, text.replace('{name}', name).replace('{link}', link)];
};

// The only way to set a password: ends every other session (all of them when
// keepToken is null) and invalidates an open reset link.
async function setPassword(userId, password, keepToken = null) {
  const hash = await bcrypt.hash(String(password), BCRYPT_ROUNDS);
  db.prepare(`UPDATE users SET pin_hash=?, password_reset_hash=NULL, password_reset_expires=NULL,
              updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(hash, userId);
  db.prepare('DELETE FROM sessions WHERE user_id=? AND token IS NOT ?').run(userId, keepToken);
}

// Invite codes: 6 chars without look-alikes (0/O, 1/I) → 32^6 ≈ 1e9 possibilities
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newInviteCode   = () => Array.from({ length: 6 }, () => INVITE_ALPHABET[crypto.randomInt(INVITE_ALPHABET.length)]).join('');
const normInvite      = s => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const inviteIsOpen    = code => !!db.prepare(
  `SELECT 1 FROM invites WHERE code=? AND used_at IS NULL AND expires_at > datetime('now')`).get(code);

// Per-route limits on top of the global /api limiter (in-memory, per process)
const limit = (max, minutes, keyGenerator) => rateLimit({
  windowMs: minutes * 60 * 1000, max, standardHeaders: true, legacyHeaders: false,
  ...(keyGenerator ? { keyGenerator } : {}),
  message: { error: 'Too many attempts. Try again later.' },
});
const registerLimiter    = limit(10, 15);
const forgotIpLimiter    = limit(10, 15);
const forgotEmailLimiter = limit(3, 15, req => normEmail(req.body?.email));   // nobody floods one mailbox
const resetLimiter       = limit(10, 15);
const changeLimiter      = limit(5, 5, req => `user:${req.uid}`);             // after requireLogin

// POST /api/users/register  — invite-only; the very first account (empty DB) needs no code
app.post('/api/users/register', registerLimiter, async (req, res) => {
  const { username, pin, email, invite } = req.body;
  const code = normInvite(invite);
  const isBootstrap = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
  // Invite first, so uninvited callers learn nothing about existing names or addresses
  if (!isBootstrap() && !inviteIsOpen(code)) return err(res, 403, 'Invalid or expired invite code');

  const uname = String(username ?? '').trim();
  const mail  = normEmail(email);
  if (uname.length < 2 || uname.length > 32) return err(res, 400, 'username must be 2–32 chars');
  if (!EMAIL_RE.test(mail) || mail.length > 254) return err(res, 400, 'A valid email address is required');
  if (String(pin ?? '').length < MIN_PASSWORD) return err(res, 400, `Password must be at least ${MIN_PASSWORD} characters`);
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(uname)) return err(res, 409, 'Username already taken');
  if (db.prepare('SELECT 1 FROM users WHERE lower(email) = ?').get(mail)) return err(res, 409, 'Email address already in use');

  try {
    const pin_hash = await bcrypt.hash(String(pin), BCRYPT_ROUNDS);
    // Re-check and consume the invite atomically: it may have been used while bcrypt ran
    const userId = db.transaction(() => {
      const bootstrap = isBootstrap();
      if (!bootstrap && !inviteIsOpen(code)) return null;
      const id = db.prepare('INSERT INTO users (username, pin_hash, email) VALUES (?, ?, ?)')
                   .run(uname, pin_hash, mail).lastInsertRowid;
      if (!bootstrap) db.prepare('UPDATE invites SET used_by=?, used_at=CURRENT_TIMESTAMP WHERE code=?').run(id, code);
      return id;
    })();
    if (!userId) return err(res, 403, 'Invalid or expired invite code');
    log.info('New user registered:', uname, code ? `(invite ${code})` : '(bootstrap)');
    res.status(201).json({ id: userId, username: uname, email: mail, token: newSession(userId) });
  } catch(e) {
    log.error('Register error:', e.message);
    err(res, 500, 'Registration failed');
  }
});

// POST /api/users/login  — verify username + PIN, return user + portfolios
app.post('/api/users/login', async (req, res) => {
  const { username, pin } = req.body;
  if (!username?.trim() || !pin) return err(res, 400, 'username and pin required');

  // Username or email (as in Budget-Pal). An exact username match wins, so a
  // username that looks like someone else's address can't shadow their login.
  const id   = username.trim();
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(id)
            ?? (id.includes('@') ? db.prepare('SELECT * FROM users WHERE lower(email) = ?').get(normEmail(id)) : undefined);
  if (!user) return err(res, 401, 'Invalid username or PIN');

  const ok = await bcrypt.compare(String(pin), user.pin_hash);
  if (!ok) return err(res, 401, 'Invalid username or PIN');

  log.info('User logged in:', user.username);
  res.json(loginResponse(user));
});

// What a successful login returns (password or passkey): user, new session token,
// portfolios and settings
function loginResponse(user, token = newSession(user.id)) {
  const portfolios = db.prepare(`
    SELECT id, name, color, created_at FROM portfolios
    WHERE user_id = ? AND deleted_at IS NULL
    ORDER BY created_at ASC
  `).all(user.id);
  const settings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(user.id);
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    token,
    portfolios,
    settings: settings ? JSON.parse(settings.data_source ? JSON.stringify({
      data_source: settings.data_source,
      api_keys: settings.api_keys ? JSON.parse(settings.api_keys) : {},
      display_ccy: settings.display_ccy,
    }) : '{}') : { data_source: 'yahoo', api_keys: {}, display_ccy: 'USD' },
  };
}

// POST /api/users/logout  — revoke the caller's session token
app.post('/api/users/logout', (req, res) => {
  const token = bearerToken(req);
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.clearCookie(SESSION_COOKIE, sessionCookieOptions);
  res.json({ ok: true });
});

// "Stay logged in": an HttpOnly cookie holds the session token across reloads, so no
// script can read it from storage. It is sent to /api/session only (Path) and never from
// another site (SameSite); every other route keeps using the bearer token.
const SESSION_COOKIE = 'pp_session';
const sessionCookieOptions = { path: '/api/session', httpOnly: true, sameSite: 'strict', secure: APP_BASE_URL.startsWith('https:') };

// POST — remember the session of this bearer token
app.post('/api/session', requireLogin, (req, res) => {
  res.cookie(SESSION_COOKIE, bearerToken(req), { ...sessionCookieOptions, maxAge: 30 * 86400_000 });
  res.json({ ok: true });
});

// GET — same answer as a login, or { user: null } when there is nothing to resume
app.get('/api/session', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const token = req.headers.cookie?.match(/(?:^|;\s*)pp_session=([0-9a-f]{64})(?:;|$)/)?.[1];
  const user  = token && db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.created_at >= datetime('now', ?)`).get(token, SESSION_TTL);
  if (token && !user) res.clearCookie(SESSION_COOKIE, sessionCookieOptions);
  res.json({ user: user ? loginResponse(user, token) : null });
});

// GET/PUT /api/users/me  — own profile (username, email)
const profileOf = id => db.prepare('SELECT id, username, email, created_at FROM users WHERE id=?').get(id);

app.get('/api/users/me', requireLogin, (req, res) => res.json(profileOf(req.uid)));

app.put('/api/users/me', requireLogin, async (req, res) => {
  const { username, email, current_password } = req.body;
  const user  = db.prepare('SELECT * FROM users WHERE id=?').get(req.uid);
  const uname = username === undefined ? user.username : String(username).trim();
  const mail  = email === undefined ? user.email : normEmail(email);
  if (uname.length < 2 || uname.length > 32) return err(res, 400, 'username must be 2–32 chars');
  if (mail !== user.email) {
    if (!EMAIL_RE.test(mail || '') || mail.length > 254) return err(res, 400, 'A valid email address is required');
    // The email decides where reset links go: changing it needs the password, so a
    // hijacked session can't redirect them and take over the account.
    if (!await bcrypt.compare(String(current_password ?? ''), user.pin_hash))
      return err(res, 400, 'Current password is incorrect');
    if (db.prepare('SELECT 1 FROM users WHERE lower(email)=? AND id!=?').get(mail, req.uid))
      return err(res, 409, 'Email address already in use');
  }
  if (db.prepare('SELECT 1 FROM users WHERE username=? AND id!=?').get(uname, req.uid))
    return err(res, 409, 'Username already taken');
  db.prepare('UPDATE users SET username=?, email=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(uname, mail, req.uid);
  res.json(profileOf(req.uid));
});

// POST /api/users/password/change  — {current_password, new_password, lang}
// Wrong current password is 400, not 401: a 401 would sign the frontend out.
app.post('/api/users/password/change', requireLogin, changeLimiter, async (req, res) => {
  const { current_password, new_password, lang } = req.body;
  if (String(new_password ?? '').length < MIN_PASSWORD) return err(res, 400, `Password must be at least ${MIN_PASSWORD} characters`);
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.uid);
  if (!await bcrypt.compare(String(current_password ?? ''), user.pin_hash))
    return err(res, 400, 'Current password is incorrect');
  await setPassword(user.id, new_password, bearerToken(req));   // this session stays, all others end
  if (user.email) sendMail(user.email, mailText(lang, 'changed', user.username, `${APP_BASE_URL}/forgot-password`));
  res.json({ ok: true });
});

// POST /api/users/password/forgot  — {email, lang}. Always the same answer, so it
// doesn't reveal whether an account exists; the mail goes out in the background.
app.post('/api/users/password/forgot', forgotIpLimiter, forgotEmailLimiter, (req, res) => {
  const mail = normEmail(req.body?.email);
  const user = EMAIL_RE.test(mail) && db.prepare('SELECT id, username, email FROM users WHERE lower(email)=?').get(mail);
  if (user) {
    const token = crypto.randomBytes(32).toString('base64url');
    db.prepare(`UPDATE users SET password_reset_hash=?, password_reset_expires=datetime('now', '+30 minutes') WHERE id=?`)
      .run(sha256(token), user.id);
    // Token in the fragment: browsers never send it to a server, so it's in no access log or Referer
    sendMail(user.email, mailText(req.body.lang, 'reset', user.username, `${APP_BASE_URL}/reset-password#token=${token}`));
  }
  res.status(202).json({ detail: 'If an account exists for this address, an email is on its way.' });
});

// POST /api/users/password/reset  — {token, new_password, lang}. Link works once; every session ends.
app.post('/api/users/password/reset', resetLimiter, async (req, res) => {
  const { token, new_password, lang } = req.body ?? {};
  if (String(new_password ?? '').length < MIN_PASSWORD) return err(res, 400, `Password must be at least ${MIN_PASSWORD} characters`);
  const hash = sha256(String(token ?? ''));
  const user = db.prepare(`SELECT id, username, email FROM users
                           WHERE password_reset_hash=? AND password_reset_expires > datetime('now')`).get(hash);
  // Consume the link before the slow bcrypt, so two parallel requests can't both use it
  if (!user || !db.prepare('UPDATE users SET password_reset_hash=NULL WHERE id=? AND password_reset_hash=?').run(user.id, hash).changes)
    return err(res, 400, 'This link is invalid or has expired.');
  await setPassword(user.id, new_password);
  // The reset is the account-recovery path: a passkey planted with a stolen session must not survive it
  db.prepare('DELETE FROM passkeys WHERE user_id=?').run(user.id);
  if (user.email) sendMail(user.email, mailText(lang, 'changed', user.username, `${APP_BASE_URL}/forgot-password`));
  res.json({ ok: true });
});

// ── Invites  — every logged-in user can invite; codes are one-time, 7 days ──
const INVITE_STATUS = `CASE WHEN i.used_at IS NOT NULL THEN 'used'
                           WHEN i.expires_at <= datetime('now') THEN 'expired' ELSE 'open' END`;

app.get('/api/invites', requireLogin, (req, res) => {
  res.json(db.prepare(`
    SELECT i.code, i.created_at, i.expires_at, i.used_at, u.username AS used_by, ${INVITE_STATUS} AS status
    FROM invites i LEFT JOIN users u ON u.id = i.used_by
    WHERE i.created_by = ? ORDER BY i.created_at DESC`).all(req.uid));
});

app.post('/api/invites', requireLogin, (req, res) => {
  const open = db.prepare(`SELECT COUNT(*) AS n FROM invites
                           WHERE created_by=? AND used_at IS NULL AND expires_at > datetime('now')`).get(req.uid).n;
  if (open >= 10) return err(res, 429, 'Too many open invites. Revoke some or let them expire.');
  let code;
  do { code = newInviteCode(); } while (db.prepare('SELECT 1 FROM invites WHERE code=?').get(code));
  db.prepare(`INSERT INTO invites (code, created_by, expires_at) VALUES (?, ?, datetime('now', '+7 days'))`).run(code, req.uid);
  res.status(201).json(db.prepare(`SELECT i.code, i.created_at, i.expires_at, i.used_at, NULL AS used_by, ${INVITE_STATUS} AS status
                                   FROM invites i WHERE i.code=?`).get(code));
});

app.delete('/api/invites/:code', requireLogin, (req, res) => {
  const r = db.prepare('DELETE FROM invites WHERE code=? AND created_by=? AND used_at IS NULL')
              .run(normInvite(req.params.code), req.uid);
  if (!r.changes) return err(res, 404, 'Invite not found');
  res.json({ ok: true });
});

// ── Passkeys (WebAuthn) ──────────────────────────────────────────────────────
// Same flow as Budget-Pal (verified live there), including its review fixes:
//  - a response's challenge is read from its own clientDataJSON and consumed —
//    never "the newest open challenge", which breaks parallel logins and lets
//    anyone spamming the open options endpoint block every passkey login
//  - adding a passkey needs the current password and sends a notice mail, and
//    a password reset deletes all passkeys (reset is the recovery path)
//  - userVerification "required": a PIN-less security key alone must not log in
// rpID/origins come from config (WEBAUTHN_*), never from the request.
const RP_ID      = process.env.WEBAUTHN_RP_ID || 'localhost';
const RP_ORIGINS = (process.env.WEBAUTHN_ORIGINS || 'http://localhost:3002').split(',').map(s => s.trim()).filter(Boolean);
const b64url     = bytes => Buffer.from(bytes).toString('base64url');
const transportsOf = row => row.transports ? JSON.parse(row.transports) : undefined;

function storeChallenge(challenge, purpose, userId = null) {
  db.prepare(`DELETE FROM webauthn_challenges WHERE expires_at < datetime('now')`).run();
  db.prepare(`INSERT INTO webauthn_challenges (challenge, purpose, user_id, expires_at)
              VALUES (?, ?, ?, datetime('now', '+5 minutes'))`).run(challenge, purpose, userId);
}

// The challenge this response answers, taken from its clientDataJSON and deleted
// on the spot (one-time use). null if unknown, expired, used or for another purpose/user.
function takeChallenge(credential, purpose, userId = null) {
  let challenge;
  try { challenge = JSON.parse(Buffer.from(String(credential?.response?.clientDataJSON ?? ''), 'base64url')).challenge; }
  catch { return null; }
  if (typeof challenge !== 'string') return null;
  const r = db.prepare(`DELETE FROM webauthn_challenges
                        WHERE challenge=? AND purpose=? AND user_id IS ? AND expires_at >= datetime('now')`)
              .run(challenge, purpose, userId);
  return r.changes ? challenge : null;
}

const passkeyRows = uid => db.prepare(`SELECT id, device_name, created_at, last_used_at FROM passkeys
                                       WHERE user_id=? ORDER BY created_at DESC`).all(uid);
const passkeyAddLimiter     = limit(5, 5, req => `user:${req.uid}`);   // guessing the current password
const passkeyOptionsLimiter = limit(30, 1);
const passkeyVerifyLimiter  = limit(30, 1);

// POST /api/passkeys/register/options  — {current_password}
app.post('/api/passkeys/register/options', requireLogin, passkeyAddLimiter, async (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.uid);
  if (!await bcrypt.compare(String(req.body?.current_password ?? ''), user.pin_hash))
    return err(res, 400, 'Current password is incorrect');
  const options = await generateRegistrationOptions({
    rpName: 'Fintools', rpID: RP_ID,
    userID: Buffer.from(String(user.id)), userName: user.email || user.username, userDisplayName: user.username,
    attestationType: 'none',
    // Don't register the same authenticator twice
    excludeCredentials: db.prepare('SELECT credential_id, transports FROM passkeys WHERE user_id=?').all(req.uid)
      .map(c => ({ id: c.credential_id, transports: transportsOf(c) })),
    // Discoverable credential: login needs no username, the authenticator picks the passkey
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  storeChallenge(options.challenge, 'register', req.uid);
  res.json(options);
});

// POST /api/passkeys/register/verify  — {credential, device_name, lang}
app.post('/api/passkeys/register/verify', requireLogin, async (req, res) => {
  const { credential, device_name, lang } = req.body ?? {};
  const challenge = takeChallenge(credential, 'register', req.uid);
  if (!challenge) return err(res, 400, 'Passkey could not be verified');
  let cred;
  try {
    const v = await verifyRegistrationResponse({ response: credential, expectedChallenge: challenge,
      expectedOrigin: RP_ORIGINS, expectedRPID: RP_ID, requireUserVerification: true });
    if (!v.verified) throw new Error('not verified');
    cred = v.registrationInfo.credential;
  } catch(e) {
    log.warn('Passkey registration rejected:', e.message);
    return err(res, 400, 'Passkey could not be verified');
  }
  try {
    db.prepare(`INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, device_name)
                VALUES (?, ?, ?, ?, ?, ?)`)
      .run(req.uid, cred.id, b64url(cred.publicKey), cred.counter,
           cred.transports ? JSON.stringify(cred.transports) : null,
           String(device_name ?? '').trim().slice(0, 60) || null);
  } catch { return err(res, 409, 'This passkey is already registered'); }
  const user = db.prepare('SELECT username, email FROM users WHERE id=?').get(req.uid);
  if (user.email) sendMail(user.email, mailText(lang, 'passkey', user.username, `${APP_BASE_URL}/forgot-password`));
  res.status(201).json(passkeyRows(req.uid)[0]);
});

// POST /api/passkeys/login/options  — open; no user yet, the authenticator chooses
app.post('/api/passkeys/login/options', passkeyOptionsLimiter, async (req, res) => {
  const options = await generateAuthenticationOptions({ rpID: RP_ID, userVerification: 'required' });
  storeChallenge(options.challenge, 'login');
  res.json(options);
});

// POST /api/passkeys/login/verify  — {credential} → same answer as /api/users/login
app.post('/api/passkeys/login/verify', passkeyVerifyLimiter, async (req, res) => {
  const { credential } = req.body ?? {};
  const challenge = takeChallenge(credential, 'login');
  if (!challenge) return err(res, 400, 'Passkey could not be verified');
  const pk = db.prepare('SELECT * FROM passkeys WHERE credential_id=?').get(String(credential?.id ?? ''));
  if (!pk) return err(res, 401, 'Passkey not accepted');
  let v;
  try {
    v = await verifyAuthenticationResponse({ response: credential, expectedChallenge: challenge,
      expectedOrigin: RP_ORIGINS, expectedRPID: RP_ID, requireUserVerification: true,
      credential: { id: pk.credential_id, publicKey: Buffer.from(pk.public_key, 'base64url'),
                    counter: pk.counter, transports: transportsOf(pk) } });
    if (!v.verified) throw new Error('not verified');
  } catch(e) {
    log.warn('Passkey login rejected:', e.message);
    return err(res, 401, 'Passkey not accepted');
  }
  db.prepare('UPDATE passkeys SET counter=?, last_used_at=CURRENT_TIMESTAMP WHERE id=?').run(v.authenticationInfo.newCounter, pk.id);
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(pk.user_id);
  log.info('User logged in (passkey):', user.username);
  res.json(loginResponse(user));
});

app.get('/api/passkeys', requireLogin, (req, res) => res.json(passkeyRows(req.uid)));

app.delete('/api/passkeys/:id', requireLogin, (req, res) => {
  const r = db.prepare('DELETE FROM passkeys WHERE id=? AND user_id=?').run(req.params.id, req.uid);
  if (!r.changes) return err(res, 404, 'Passkey not found');
  res.json({ ok: true });
});

// GET /api/users/:userId/portfolios  — list portfolios for a user
app.get('/api/users/:userId/portfolios', requireSelf, (req, res) => {
  const rows = db.prepare(`
    SELECT id, name, color, created_at FROM portfolios
    WHERE user_id = ? AND deleted_at IS NULL
    ORDER BY created_at ASC
  `).all(req.params.userId);
  res.json(rows);
});

// POST /api/users/:userId/portfolios  — create portfolio for user
app.post('/api/users/:userId/portfolios', requireSelf, (req, res) => {
  const { name, color } = req.body;
  if (!name?.trim()) return err(res, 400, 'name required');
  const result = db.prepare(
    'INSERT INTO portfolios (user_id, name, color) VALUES (?, ?, ?)'
  ).run(req.params.userId, name.trim(), color || '#3b82f6');
  res.status(201).json({ id: result.lastInsertRowid, name: name.trim(), color: color || '#3b82f6' });
});

// PUT /api/portfolios/:id  — rename or recolor portfolio
app.put('/api/portfolios/:id', requirePortfolio, (req, res) => {
  const { name, color } = req.body;
  if (name) db.prepare('UPDATE portfolios SET name=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(name, req.params.id);
  if (color) db.prepare('UPDATE portfolios SET color=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(color, req.params.id);
  res.json({ ok: true });
});

// DELETE /api/portfolios/:id
app.delete('/api/portfolios/:id', requirePortfolio, (req, res) => {
  db.prepare('UPDATE portfolios SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════════════════
// TRANSACTION ROUTES  (unchanged from v2)
// ════════════════════════════════════════════════════════════════════════════

app.get('/api/portfolios/:id/transactions', requirePortfolio, (req, res) => {
  const rows = db.prepare(`
    SELECT id, portfolio_id, symbol, name, isin, quantity, price, price_usd, date, type, currency, notes, created_at
    FROM transactions WHERE portfolio_id = ? ORDER BY date DESC, created_at DESC
  `).all(req.params.id);
  res.json(rows);
});

app.post('/api/portfolios/:id/transactions', requirePortfolio, async (req, res) => {
  const { symbol, name, isin, quantity, price, price_usd, date, type, currency, notes } = req.body;
  if (!symbol||!quantity||!price||!date||!type) return err(res, 400, 'symbol, quantity, price, date, type required');

  // Compute price_usd server-side when currency is not USD and frontend didn't provide it (or sent 0)
  let finalPriceUSD = price_usd && price_usd > 0 ? price_usd : price;
  const ccy = (currency || 'USD').toUpperCase();
  if (ccy !== 'USD' && !(price_usd > 0)) {
    try {
      // Use historical FX rate for the transaction date
      const fxDate = date; // YYYY-MM-DD
      const cacheKey = `hist_${fxDate}_${ccy}_USD`;
      const cached = db.prepare('SELECT rate FROM fx_cache WHERE pair=?').get(cacheKey);
      if (cached) {
        finalPriceUSD = price * cached.rate;
      } else {
        const url = `https://api.frankfurter.app/${fxDate}?from=${ccy}&to=USD`;
        const resp = await fetch(url);
        if (resp.ok) {
          const data = await resp.json();
          const rate = data.rates?.USD;
          if (rate) {
            finalPriceUSD = price * rate;
            db.prepare('INSERT OR REPLACE INTO fx_cache (pair, rate, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)')
              .run(cacheKey, rate);
            log.info(`FX ${ccy}→USD on ${fxDate}: ${rate} (server-side)`);
          }
        }
      }
    } catch(e) {
      log.warn('Server-side FX lookup failed, using frontend value or fallback:', e.message);
      // Fallback: use live rates from fx_cache
      const liveRate = db.prepare('SELECT rate FROM fx_cache WHERE pair=?').get(ccy);
      if (liveRate?.rate) finalPriceUSD = price / liveRate.rate;
    }
  }

  const result = db.prepare(`
    INSERT INTO transactions (portfolio_id, symbol, name, isin, quantity, price, price_usd, date, type, currency, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(req.params.id, symbol.toUpperCase(), name||null, isin||null, quantity, price, finalPriceUSD, date, type.toUpperCase(), ccy, notes||null);
  // Cache the ISIN so other callers can reuse it without a network hit
  if (isin) db.prepare(`INSERT OR REPLACE INTO symbol_isin (symbol, isin, source, updated_at)
    VALUES (?, ?, 'user', CURRENT_TIMESTAMP)`).run(symbol.toUpperCase(), isin);
  const tx = db.prepare('SELECT * FROM transactions WHERE id=?').get(result.lastInsertRowid);
  log.info(`TX saved: ${symbol} price=${price} ${ccy} → price_usd=${finalPriceUSD.toFixed(4)}`);
  res.status(201).json(tx);
});

app.put('/api/transactions/:id', requireTransaction, async (req, res) => {
  const { symbol, name, isin, quantity, price, price_usd, date, type, currency, notes, portfolio_id } = req.body;
  if (portfolio_id && !ownsPortfolio(req.uid, portfolio_id)) return err(res, 404, 'Portfolio not found');
  let finalPriceUSD = price_usd && price_usd > 0 ? price_usd : price;
  const ccy = (currency || 'USD').toUpperCase();
  if (ccy !== 'USD' && !(price_usd > 0)) {
    try {
      const cacheKey = `hist_${date}_${ccy}_USD`;
      const cached = db.prepare('SELECT rate FROM fx_cache WHERE pair=?').get(cacheKey);
      if (cached) {
        finalPriceUSD = price * cached.rate;
      } else {
        const url = `https://api.frankfurter.app/${date}?from=${ccy}&to=USD`;
        const resp = await fetch(url);
        if (resp.ok) {
          const data = await resp.json();
          const rate = data.rates?.USD;
          if (rate) {
            finalPriceUSD = price * rate;
            db.prepare('INSERT OR REPLACE INTO fx_cache (pair, rate, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)')
              .run(cacheKey, rate);
          }
        }
      }
    } catch(e) {
      log.warn('Server-side FX lookup (PUT) failed:', e.message);
      const liveRate = db.prepare('SELECT rate FROM fx_cache WHERE pair=?').get(ccy);
      if (liveRate?.rate) finalPriceUSD = price / liveRate.rate;
    }
  }
  // Build UPDATE dynamically — include portfolio_id only when explicitly provided (move transaction)
  const portfolioClause = portfolio_id ? ', portfolio_id=?' : '';
  const params = [symbol?.toUpperCase(), name||null, isin??null, quantity, price, finalPriceUSD, date, type?.toUpperCase(), ccy, notes||null];
  if (portfolio_id) params.push(portfolio_id);
  params.push(req.params.id);
  db.prepare(`
    UPDATE transactions SET symbol=?, name=?, isin=?, quantity=?, price=?, price_usd=?, date=?, type=?, currency=?, notes=?${portfolioClause}
    WHERE id=?
  `).run(...params);
  if (isin) db.prepare(`INSERT OR REPLACE INTO symbol_isin (symbol, isin, source, updated_at)
    VALUES (?, ?, 'user', CURRENT_TIMESTAMP)`).run(symbol?.toUpperCase(), isin);
  if (portfolio_id) log.info(`TX ${req.params.id} moved to portfolio ${portfolio_id}`);
  res.json(db.prepare('SELECT * FROM transactions WHERE id=?').get(req.params.id));
});

app.delete('/api/transactions/:id', requireTransaction, (req, res) => {
  db.prepare('DELETE FROM transactions WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ── Savings Plans ────────────────────────────────────────────────────────────
app.get('/api/portfolios/:id/plans', requirePortfolio, (req, res) => {
  const plans = db.prepare(
    'SELECT * FROM savings_plans WHERE portfolio_id = ? ORDER BY created_at DESC'
  ).all(req.params.id);
  res.json(plans);
});

app.post('/api/portfolios/:id/plans', requirePortfolio, (req, res) => {
  const { symbol, name, currency, start_date, end_date, periodicity, budget_per_period, last_booked_date } = req.body;
  if (!symbol || !start_date || !end_date || !periodicity || !budget_per_period)
    return err(res, 400, 'symbol, start_date, end_date, periodicity and budget_per_period are required');
  const result = db.prepare(`
    INSERT INTO savings_plans (portfolio_id, symbol, name, currency, start_date, end_date, periodicity, budget_per_period, last_booked_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(req.params.id, symbol, name ?? symbol, currency ?? 'USD', start_date, end_date, periodicity, budget_per_period, last_booked_date ?? null);
  const plan = db.prepare('SELECT * FROM savings_plans WHERE id = ?').get(result.lastInsertRowid);
  res.json(plan);
});

app.put('/api/plans/:id', requirePlan, (req, res) => {
  const { end_date, periodicity, budget_per_period, last_booked_date } = req.body;
  db.prepare(`
    UPDATE savings_plans
    SET end_date          = COALESCE(?, end_date),
        periodicity       = COALESCE(?, periodicity),
        budget_per_period = COALESCE(?, budget_per_period),
        last_booked_date  = COALESCE(?, last_booked_date),
        updated_at        = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(end_date ?? null, periodicity ?? null, budget_per_period ?? null, last_booked_date ?? null, req.params.id);
  const plan = db.prepare('SELECT * FROM savings_plans WHERE id = ?').get(req.params.id);
  res.json(plan);
});

app.delete('/api/plans/:id', requirePlan, (req, res) => {
  db.prepare('DELETE FROM savings_plans WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Execution dates of a savings plan — mirrors generatePeriodDates() in App.jsx
function planDates(startDate, endDate, periodicity) {
  if (!startDate || !endDate) return [];
  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  const endMs = Date.UTC(ey, em - 1, ed);
  const dates = [];
  let y = sy, mo = sm - 1, d = sd;
  for (let i = 0; i < 1000; i++) {
    if (Date.UTC(y, mo, d) > endMs) break;
    dates.push(`${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
    switch (periodicity) {
      case 'daily':         d  += 1; break;
      case 'weekly':        d  += 7; break;
      case 'monthly':       mo += 1; break;
      case 'quarterly':     mo += 3; break;
      case 'semi-annually': mo += 6; break;
      case 'annually':      y  += 1; break;
    }
    const norm = new Date(Date.UTC(y, mo, d));
    y = norm.getUTCFullYear(); mo = norm.getUTCMonth(); d = norm.getUTCDate();
  }
  return dates;
}

// Close of `symbol` on each date, in `currency` (+ price_usd), using that day's FX rates.
// → { [date]: { price, price_usd, tradeDate } | { error } }
async function pricesOnDates(symbol, currency, dates) {
  const data   = await loadHist10y(symbol);
  const srcCcy = data.chart?.result?.[0]?.meta?.currency ?? 'USD';
  const out = {};
  for (const d of dates) {
    try {
      const close = closeOnOrBefore(data, d);
      const price = close.price * await fxRateOn(close.date, srcCcy, currency);
      out[d] = { price, price_usd: price * await fxRateOn(close.date, currency, 'USD'), tradeDate: close.date };
    } catch(e) { out[d] = { error: e.message }; }
  }
  return out;
}

// POST /api/quotes/prices-on-dates  { symbol, currency, dates[] } — used to book savings-plan executions
app.post('/api/quotes/prices-on-dates', requireLogin, async (req, res) => {
  const { symbol, currency = 'USD', dates } = req.body ?? {};
  if (!symbol || !Array.isArray(dates) || dates.length > 1000)
    return err(res, 400, 'symbol and dates (max 1000) are required');
  try {
    res.json({ prices: await pricesOnDates(String(symbol).toUpperCase(), String(currency).toUpperCase(), dates) });
  } catch(e) {
    log.warn('prices-on-dates error:', symbol, e.message);
    err(res, 502, e.message);
  }
});

// POST /api/plans/:id/reprice
// Plan executions used to be booked with one price for every date (the start date's or the
// confirmation day's). Re-prices each booked BUY on a plan date to that day's close, keeping
// the invested amount (quantity × price) — so earlier budget changes survive. Idempotent.
app.post('/api/plans/:id/reprice', requirePlan, async (req, res) => {
  const plan  = db.prepare('SELECT * FROM savings_plans WHERE id = ?').get(req.params.id);
  const dates = new Set(planDates(plan.start_date, plan.last_booked_date, plan.periodicity));
  // ponytail: matches by portfolio + symbol + plan date; a manual buy of the same symbol on a plan date is re-priced too
  const txs = db.prepare(
    `SELECT id, quantity, price, currency, date FROM transactions
     WHERE portfolio_id = ? AND symbol = ? AND type = 'BUY' AND date BETWEEN ? AND ?`
  ).all(plan.portfolio_id, plan.symbol, plan.start_date, plan.last_booked_date ?? '').filter(t => dates.has(t.date));

  let fixed = 0, failed = 0;
  const upd = db.prepare('UPDATE transactions SET quantity = ?, price = ?, price_usd = ? WHERE id = ?');
  const byCcy = {};
  for (const tx of txs) (byCcy[(tx.currency || 'USD').toUpperCase()] ??= []).push(tx);
  try {
    for (const [ccy, list] of Object.entries(byCcy)) {
      const prices = await pricesOnDates(plan.symbol, ccy, list.map(t => t.date));
      for (const tx of list) {
        const p = prices[tx.date];
        if (!(p?.price > 0)) { failed++; continue; }
        upd.run(tx.quantity * tx.price / p.price, p.price, p.price_usd, tx.id);
        fixed++;
      }
    }
  } catch(e) {
    log.warn('plan reprice error:', plan.symbol, e.message);
    return err(res, 502, e.message);
  }
  log.info(`Plan ${plan.id} (${plan.symbol}) re-priced: ${fixed} fixed, ${failed} failed`);
  res.json({ fixed, failed });
});

// POST /api/transactions/recalculate-fx
// Recalculates price_usd for the caller's transactions where currency != 'USD' and price_usd = price
// (meaning it was saved without proper FX conversion).
// This can be called once to fix existing data.
app.post('/api/transactions/recalculate-fx', requireLogin, async (req, res) => {
  const txs = db.prepare(
    `SELECT t.id, t.price, t.price_usd, t.currency, t.date FROM transactions t
     JOIN portfolios p ON p.id = t.portfolio_id
     WHERE p.user_id = ? AND t.currency IS NOT NULL AND t.currency != 'USD'`
  ).all(req.uid);

  let fixed = 0, skipped = 0, failed = 0;
  for (const tx of txs) {
    // If price_usd == price or price_usd is 0, it was saved without conversion
    if (Math.abs(tx.price_usd - tx.price) < 0.001 || tx.price_usd === 0) {
      try {
        const ccy = tx.currency.toUpperCase();
        const cacheKey = `hist_${tx.date}_${ccy}_USD`;
        let rate = null;
        const cached = db.prepare('SELECT rate FROM fx_cache WHERE pair=?').get(cacheKey);
        if (cached) {
          rate = cached.rate;
        } else {
          const url = `https://api.frankfurter.app/${tx.date}?from=${ccy}&to=USD`;
          const resp = await fetch(url);
          if (resp.ok) {
            const data = await resp.json();
            rate = data.rates?.USD;
            if (rate) {
              db.prepare('INSERT OR REPLACE INTO fx_cache (pair, rate, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)')
                .run(cacheKey, rate);
            }
          }
          // Throttle to avoid rate limits
          await new Promise(r => setTimeout(r, 300));
        }
        if (rate) {
          const newPriceUSD = tx.price * rate;
          db.prepare('UPDATE transactions SET price_usd=? WHERE id=?').run(newPriceUSD, tx.id);
          log.info(`Recalc TX ${tx.id}: ${tx.price} ${ccy} → $${newPriceUSD.toFixed(4)} (rate ${rate})`);
          fixed++;
        } else {
          skipped++;
        }
      } catch(e) {
        log.warn(`Recalc TX ${tx.id} failed:`, e.message);
        failed++;
      }
    } else {
      skipped++; // already has correct conversion
    }
  }
  res.json({ total: txs.length, fixed, skipped, failed });
});

// ════════════════════════════════════════════════════════════════════════════
// SETTINGS ROUTES  (now user-scoped)
// ════════════════════════════════════════════════════════════════════════════

// Settings hold every API key in plain text — only the logged-in owner may read/write them (requireSelf).
app.get('/api/users/:userId/settings', requireSelf, (req, res) => {
  const row = db.prepare('SELECT * FROM settings WHERE user_id=?').get(req.params.userId);
  if (!row) return res.json({ data_source:'yahoo', api_keys:{}, display_ccy:'USD' });
  res.json({ data_source: row.data_source, api_keys: JSON.parse(row.api_keys||'{}'), display_ccy: row.display_ccy });
});

app.put('/api/users/:userId/settings', requireSelf, (req, res) => {
  // Fields the request leaves out keep their value
  const old = db.prepare('SELECT data_source, api_keys, display_ccy FROM settings WHERE user_id=?').get(req.params.userId);
  const { data_source = old?.data_source, api_keys, display_ccy = old?.display_ccy } = req.body;
  db.prepare(`
    INSERT INTO settings (user_id, data_source, api_keys, display_ccy, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id) DO UPDATE SET
      data_source=excluded.data_source,
      api_keys=excluded.api_keys,
      display_ccy=excluded.display_ccy,
      updated_at=CURRENT_TIMESTAMP
  `).run(req.params.userId, data_source||'yahoo',
    api_keys ? JSON.stringify(api_keys) : old?.api_keys ?? '{}', display_ccy||'USD');
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════════════════
// PDF TOOLS
// ════════════════════════════════════════════════════════════════════════════

// multer instance for PDF uploads (defined here; the xlsx upload instance
// is defined later near the import endpoint)
const multerPdf = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// Deutsche Zahlenformatierung: "5.100,00" → 5100.0, "16,85" → 16.85
function parseDeGerman(str) {
  if (!str) return NaN;
  return parseFloat(str.replace(/\./g, '').replace(',', '.'));
}

// Regex-Fallback für Comdirect-Wertpapierabrechnungen
// Note: pdf-parse omits spaces between words in PDFs; regexes must tolerate concatenation.
function tryComdirectRegex(text) {
  const typeM = text.match(/Wertpapier(kauf|verkauf)/i);
  // Date: "Geschäftstag: 08.05.2026" (sometimes concatenated as "Geschäftstag:08.05.2026")
  const dateM = text.match(/Gesch[äa]ftstag[:\s]+(\d{2}\.\d{2}\.\d{4})/i);
  // ISIN: always 12 chars, capital letters + digits
  const isinM = text.match(/\b([A-Z]{2}[A-Z0-9]{9}[0-9])\b/);
  // Quantity: "St. 300" or "St.300" (concatenated with EUR in pdf-parse output)
  const qtyM  = text.match(/St[.\s]\s*([\d.]+)/);
  // Price per share: appears on same line as quantity — "St.300EUR16,85" or "St. 300 EUR 16,85"
  // Also try "ZumKursvon...EUR16,85" pattern (spaces removed)
  const kursM = text.match(/St[.\s]\s*[\d.]+\s*EUR\s*([\d.,]+)/i)
             || text.match(/Zum\s*Kurs\s*von[\s\S]{0,20}EUR\s*([\d.,]+)/i);
  // Currency from Kurswert line
  const ccyM  = text.match(/Kurswert[:\s]+(EUR|USD|GBP|CHF|HKD|CNY|SGD|JPY|CAD|AUD)/i);

  if (!typeM || !dateM || !isinM || !qtyM || !kursM) return null;

  // Try to extract name: the line after "Wertpapier-Bezeichnung"
  // In concatenated form: "Wertpapier-BezeichnungWPKNR/ISIN\nCompanyNameWKN\nSubtitleISIN"
  const nameBlock = text.match(/Wertpapier-Bezeichnung[^\n]*\n([^\n]{5,})\n/);
  let name = '';
  if (nameBlock) {
    // Strip the WKN (6 alphanumeric chars) from the end if present
    name = nameBlock[1].replace(/[A-Z0-9]{6}$/, '').trim();
    // Re-space common concatenation artifacts (e.g. "ScottishMortgage" → keep as-is, AI will clean up)
  }

  const [d, m, y] = dateM[1].split('.');
  return {
    type:     typeM[1].toLowerCase() === 'kauf' ? 'BUY' : 'SELL',
    date:     `${y}-${m}-${d}`,
    name,
    isin:     isinM[1],
    quantity: parseDeGerman(qtyM[1].replace(/\./g, '')),
    price:    parseDeGerman(kursM[1]),
    currency: ccyM ? ccyM[1] : 'EUR',
  };
}

// Resolve the best Yahoo Finance ticker for a given ISIN.
// Searches Yahoo, then picks the candidate whose current price is closest to
// targetPrice in targetCurrency. Returns null if nothing found.
async function resolveSymbolFromIsin(isin, targetPrice, targetCurrency) {
  if (!isin) return null;
  try {
    // 1. Yahoo Finance symbol search by ISIN
    const searchUrl = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(isin)}&quotesCount=10&newsCount=0&listsCount=0`;
    const searchResp = await fetch(searchUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' },
      timeout: 8000,
    });
    if (!searchResp.ok) return null;
    const searchJson = await searchResp.json();

    const candidates = (searchJson.quotes || [])
      .filter(q => q.symbol && !['OPTION', 'FUTURE', 'INDEX'].includes(q.quoteType))
      .map(q => q.symbol);

    if (!candidates.length) return null;
    if (candidates.length === 1) {
      log.info(`ISIN ${isin} → single match: ${candidates[0]}`);
      return candidates[0];
    }

    log.info(`ISIN ${isin} → ${candidates.length} candidates: ${candidates.join(', ')} — fetching prices`);

    // 2. Fetch current quotes for up to 6 candidates (parallel, best-effort)
    const priced = (await Promise.all(
      candidates.slice(0, 6).map(async sym => {
        try {
          const q = await yahooFinance.quote(sym, {}, { validateResult: false });
          return { symbol: sym, price: q.regularMarketPrice ?? 0, currency: q.currency ?? '' };
        } catch { return null; }
      })
    )).filter(Boolean).filter(c => c.price > 0);

    if (!priced.length) return candidates[0];

    // 3. Prefer currency match, then pick closest price
    const sameCcy = priced.filter(c => c.currency?.toUpperCase() === (targetCurrency || 'EUR').toUpperCase());
    const pool    = sameCcy.length ? sameCcy : priced;
    pool.sort((a, b) => Math.abs(a.price - targetPrice) - Math.abs(b.price - targetPrice));

    log.info(`ISIN ${isin} best match: ${pool[0].symbol} (price ${pool[0].price} ${pool[0].currency}, target ${targetPrice} ${targetCurrency})`);
    return pool[0].symbol;
  } catch(e) {
    log.warn(`resolveSymbolFromIsin(${isin}) failed: ${e.message}`);
    return null;
  }
}

// ── AI provider adapter ──────────────────────────────────────────────────────
// ai = { provider, endpoint, model, key }. Anthropic speaks its native Messages API,
// every other provider (local, OpenAI, Gemini, xAI, Meta, Mistral, DeepSeek, Qwen, Kimi,
// Z.AI, MiniMax, MiMo, StepFun, OpenRouter — list lives in AI_PROVIDERS in App.jsx)
// the OpenAI-compatible /chat/completions + /models.
const IN_DOCKER = require('fs').existsSync('/.dockerenv');
const LOCAL_AI  = new Set(['lmstudio', 'ollama']);

function aiBase(endpoint) {
  let base = (endpoint || 'http://localhost:1234').replace(/\/+$/, '');
  // Inside Docker, "localhost" is the container itself — LM Studio/Ollama run on the host.
  if (IN_DOCKER) base = base.replace(/\/\/(localhost|127\.0\.0\.1)(?=[:/]|$)/, '//host.docker.internal');
  // Bare host (LM Studio/Ollama) → /v1; otherwise the path is taken as-is
  // (Z.AI …/paas/v4, Gemini …/v1beta/openai, Kimi Code …/coding/v1)
  return /^https?:\/\/[^/]+$/.test(base) ? `${base}/v1` : base;
}

function aiHeaders(ai) {
  if (ai.provider === 'anthropic')
    return { 'Content-Type': 'application/json', 'x-api-key': ai.key || '', 'anthropic-version': '2023-06-01' };
  return { 'Content-Type': 'application/json', ...(ai.key ? { Authorization: `Bearer ${ai.key}` } : {}) };
}

async function aiHttpError(resp) {
  return new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
}

// Chat-capable model ids for this provider + key, sorted
async function aiListModels(ai) {
  const qs   = ai.provider === 'anthropic' ? '?limit=1000' : '';
  const resp = await fetch(`${aiBase(ai.endpoint)}/models${qs}`, { headers: aiHeaders(ai), timeout: 15000 });
  if (!resp.ok) throw await aiHttpError(resp);
  const json = await resp.json();
  return (json.data || [])
    .map(m => m.id?.replace(/^models\//, ''))   // Gemini prefixes ids with "models/"
    .filter(id => id && !/embed|tts|whisper|dall-e|moderation|transcri|realtime|audio|image|rerank/i.test(id))
    .sort();
}

// One-shot completion → { text, model }
async function aiChat(ai, system, user, maxTokens, timeout) {
  const base = aiBase(ai.endpoint);
  let url = `${base}/chat/completions`, body;
  if (ai.provider === 'anthropic') {
    url  = `${base}/messages`;
    body = { model: ai.model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] };
  } else if (LOCAL_AI.has(ai.provider)) {
    // Local reasoning models (Qwen3 etc.) otherwise burn the whole token budget on thinking
    body = { model: ai.model || 'default', reasoning_effort: 'none', temperature: 0.1, max_tokens: maxTokens,
             messages: [{ role: 'system', content: `/no_think ${system}` }, { role: 'user', content: user }] };
  } else {
    // Cloud: no temperature (OpenAI reasoning models reject non-default values);
    // OpenAI's newer models reject max_tokens in favour of max_completion_tokens
    body = { model: ai.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
             [ai.provider === 'openai' ? 'max_completion_tokens' : 'max_tokens']: maxTokens };
  }
  const resp = await fetch(url, { method: 'POST', headers: aiHeaders(ai), body: JSON.stringify(body), timeout });
  if (!resp.ok) throw await aiHttpError(resp);
  const json = await resp.json();
  const text = ai.provider === 'anthropic'
    ? (json.content || []).filter(b => b.type === 'text').map(b => b.text).join('')
    : json.choices?.[0]?.message?.content || '';
  return { text, model: json.model || ai.model };
}

// POST /api/tools/parse-pdf — extract transaction data from a broker PDF
// Multipart: field "file" = PDF binary.  Requires login (Bearer token)
app.post('/api/tools/parse-pdf', multerPdf.single('file'), async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return err(res, 401, 'Not logged in');
  if (!req.file) return err(res, 400, 'No PDF file uploaded');

  // 1. Extract text from PDF
  let pdfText;
  try {
    const data = await pdfParse(req.file.buffer);
    pdfText = data.text;
  } catch(e) {
    return err(res, 422, 'PDF konnte nicht gelesen werden: ' + e.message);
  }

  // 2. Load AI settings for this user
  const settingsRow = db.prepare('SELECT api_keys FROM settings WHERE user_id=?').get(userId);
  const apiKeys = JSON.parse(settingsRow?.api_keys || '{}');
  const ai = apiKeys.ai || {};

  // helper: enrich parsed result with Yahoo symbol and return
  const sendParsed = async (parsed, source) => {
    const symbol = await resolveSymbolFromIsin(parsed.isin, parsed.price, parsed.currency);
    return res.json({ ...parsed, symbol: symbol || null, source });
  };

  // 3. No AI configured → try Comdirect regex fallback
  if (!ai.provider || ai.provider === 'disabled') {
    const parsed = tryComdirectRegex(pdfText);
    if (parsed) return sendParsed(parsed, 'regex');
    return err(res, 422, 'Kein KI-Modell konfiguriert und kein unterstütztes PDF-Format erkannt.');
  }

  // 4. Build structured extraction prompt
  const prompt = `Du bist ein Finanz-Dokumentenparser. Extrahiere die Transaktionsdaten aus diesem Broker-Abrechnungs-PDF und gib NUR gültiges JSON zurück, keine Erklärung.

Pflichtfelder:
- type: "BUY" bei Kauf, "SELL" bei Verkauf
- date: Handelsdatum als "YYYY-MM-DD". Bei mehreren Datumsangaben das Ausführungsdatum (Geschäftstag / Execution time / Trade date) nehmen, nie Valuta/Settlement date
- name: vollständige Wertpapierbezeichnung
- isin: ISIN-Code (12 Zeichen, z.B. "DE000EXAMPLE00")
- quantity: Stückzahl als Zahl (kein Tausenderpunkt)
- price: Kurs/Preis pro Stück als Dezimalzahl (Punkt als Dezimaltrennzeichen)
- currency: 3-stelliger Währungscode ("EUR", "USD", etc.)

Deutsche Zahlenformatierung: "5.000" = 5000 (Tausendertrennzeichen), "16,85" = 16.85 (Komma = Dezimalzeichen).

PDF-Inhalt:
${pdfText.slice(0, 4000)}`;

  // 5. Call AI model
  try {
    const { text: rawContent } = await aiChat(ai,
      'You are a precise financial document parser. Return only valid JSON, no explanation.',
      prompt, 8000, 170000);   // generous: cloud reasoning models count thinking against this
    // Take the outermost {...} — tolerates code fences and <think> blocks
    const jsonStr   = rawContent.replace(/<think>[\s\S]*?<\/think>/g, '').match(/\{[\s\S]*\}/)?.[0];
    if (!jsonStr) throw new Error('Modell lieferte kein JSON (evtl. max_tokens erreicht)');
    const parsed    = JSON.parse(jsonStr);
    parsed.type     = String(parsed.type || '').toUpperCase().startsWith('S') ? 'SELL' : 'BUY';
    // Small local models occasionally truncate the ISIN — snap it to the full one in the PDF text
    if (/^[A-Z0-9]{8,11}$/.test(parsed.isin || ''))
      parsed.isin = pdfText.match(new RegExp(`${parsed.isin.slice(0, 8)}[A-Z0-9]{4}`))?.[0] || parsed.isin;
    if (parsed.date && !/^\d{4}-\d{2}-\d{2}$/.test(parsed.date)) {
      const d = new Date(parsed.date);   // e.g. "19 Aug 2026"
      if (!isNaN(d)) parsed.date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    return sendParsed(parsed, 'ai');
  } catch(e) {
    // AI failed → regex fallback before giving up
    const fallback = tryComdirectRegex(pdfText);
    if (fallback) return sendParsed(fallback, 'regex_fallback');
    return err(res, 502, 'KI-Extraktion fehlgeschlagen: ' + e.message);
  }
});

// POST /api/tools/test-ai — validate endpoint/key, list available models, and
// (if a model is chosen) ping it with a minimal request.
// Body: { provider, endpoint, model, key }  (config values from the UI, not necessarily saved yet)
// → { ok, models: string[]|null, model?, reply?, latencyMs? }
app.post('/api/tools/test-ai', express.json(), async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return err(res, 401, 'Not logged in');

  const { provider, endpoint, model, key } = req.body || {};
  if (!endpoint) return err(res, 400, 'endpoint required');
  const ai = { provider, endpoint, model, key };

  let models = null, listErr = null;
  try { models = await aiListModels(ai); } catch(e) { listErr = e; }
  if (!model) return models ? res.json({ ok: true, models }) : err(res, 502, listErr.message);

  const t0 = Date.now();
  try {
    const r = await aiChat(ai, 'Reply with the single word OK.', 'OK?', 200, 30000);
    res.json({ ok: true, models, model: r.model, reply: r.text.trim() || '(empty)', latencyMs: Date.now() - t0 });
  } catch(e) {
    err(res, 502, e.message);
  }
});

// ════════════════════════════════════════════════════════════════════════════
// QUOTE ROUTES  (unchanged from v2)
// ════════════════════════════════════════════════════════════════════════════

// User-Agent rotation for Yahoo
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2.1 Safari/605.1.15',
];
let uaIndex = 0;
const nextUA = () => USER_AGENTS[uaIndex++ % USER_AGENTS.length];

// ── Range-string → period1 (start date) helper ──────────────────────────────
// yahoo-finance2 wants Date objects, not Yahoo's "2y"/"1mo" range syntax.
function rangeToPeriod1(range) {
  const now = Date.now();
  const D   = (days) => new Date(now - days * 86400000);
  switch (range) {
    case '1d':  return D(2);     // include yesterday for intraday weekend lookups
    case '2d':  return D(3);
    case '5d':  return D(7);
    case '1mo': return D(31);
    case '3mo': return D(93);
    case '6mo': return D(186);
    case '1y':  return D(366);
    case '2y':  return D(732);
    case '5y':  return D(5  * 366);
    case '10y': return D(10 * 366);
    case '15y': return D(15 * 366);
    case 'ytd': return new Date(new Date().getFullYear(), 0, 1);
    case 'max': return new Date(0);
    default:    return D(366);
  }
}

// Convert yahoo-finance2's parsed chart shape back to raw Yahoo shape that
// the rest of this server (and the frontend) already knows how to consume.
function ynt2RawChart(yfResult) {
  const { meta, quotes = [], events = {} } = yfResult || {};
  const timestamp = quotes.map(q => Math.floor(new Date(q.date).getTime() / 1000));
  const open      = quotes.map(q => q.open      ?? null);
  const high      = quotes.map(q => q.high      ?? null);
  const low       = quotes.map(q => q.low       ?? null);
  const close     = quotes.map(q => q.close     ?? null);
  const volume    = quotes.map(q => q.volume    ?? null);
  const adjclose  = quotes.map(q => q.adjclose  ?? null);

  // Convert events arrays → keyed-object format that Yahoo's raw API uses
  const evOut = {};
  if (Array.isArray(events.dividends) && events.dividends.length) {
    evOut.dividends = {};
    for (const d of events.dividends) {
      const ts = Math.floor(new Date(d.date).getTime() / 1000);
      evOut.dividends[ts] = { amount: d.amount, date: ts };
    }
  }
  if (Array.isArray(events.splits) && events.splits.length) {
    evOut.splits = {};
    for (const s of events.splits) {
      const ts = Math.floor(new Date(s.date).getTime() / 1000);
      evOut.splits[ts] = { date: ts, numerator: s.numerator, denominator: s.denominator,
                           splitRatio: s.splitRatio };
    }
  }

  return {
    chart: {
      result: [{
        meta: meta || {},
        timestamp,
        events: evOut,
        indicators: {
          quote:    [{ open, high, low, close, volume }],
          adjclose: [{ adjclose }],
        },
      }],
      error: null,
    },
  };
}

// ── fetchYahoo: now backed by yahoo-finance2 (handles crumb / cookie / session)
//   Returns the same RAW shape we used to fetch directly, so callers don't change.
async function fetchYahoo(symbol, range = '2y', interval = '1d', events = null) {
  const opts = {
    period1:  rangeToPeriod1(range),
    interval: interval,        // '1m' | '5m' | '1d' | '1wk' | '1mo' | ...
  };
  if (events) opts.events = events; // 'history' | 'div' | 'split' | 'div|split'

  // Tolerate schema drift in Yahoo payloads
  const moduleOpts = { validateResult: false };

  try {
    const result = await yahooFinance.chart(symbol, opts, moduleOpts);
    return ynt2RawChart(result);
  } catch (e) {
    const msg = String(e && e.message || e);
    if (/HTTP 429|Too Many Requests|rate.?limit/i.test(msg)) {
      throw new Error('Yahoo Finance rate limit — try again in a minute');
    }
    if (/not found|HTTP 404|404/.test(msg)) {
      throw new Error(`Symbol "${symbol}" not found on Yahoo Finance`);
    }
    if (e.name === 'AbortError' || /timeout/i.test(msg)) {
      throw new Error('Yahoo Finance request timed out');
    }
    throw e;
  }
}

// GET /api/quotes/yahoo/:symbol
app.get('/api/quotes/yahoo/:symbol', async (req, res) => {
  const symbol       = req.params.symbol.toUpperCase();
  const forceRefresh = req.query.refresh === '1';
  const range        = req.query.range    || '2y';
  const interval     = req.query.interval || '1d';
  const isIntraday   = interval !== '1d';
  // Include range in cache key so requests with different ranges don't collide.
  // Keep the legacy key for the default '2y' range so existing cached rows are still used.
  const cacheKey = isIntraday
    ? `${symbol}_${interval}`
    : (range === '2y' ? symbol : `${symbol}_r${range}`);
  const ttl = isIntraday ? 15 : getQuoteTtlMin();  // intraday: 15 min; daily: smart TTL

  try {
    if (!forceRefresh) {
      const cached = db.prepare(`
        SELECT data, updated_at FROM quotes_cache
        WHERE symbol=? AND datetime(updated_at) > datetime('now', '-${ttl} minutes')
      `).get(cacheKey);
      if (cached) { cacheHits++; return res.json({ ...JSON.parse(cached.data), _cached:true }); }
    }
    cacheMisses++;
    const data = await dedupFetch(`yahoo_${cacheKey}`, () => fetchYahoo(symbol, range, interval));
    if (data.chart?.error) throw new Error(data.chart.error.description ?? 'Yahoo error');
    const result = data.chart?.result?.[0];
    if (!result) throw new Error('No data returned from Yahoo Finance');
    db.prepare("INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'yahoo', CURRENT_TIMESTAMP)")
      .run(cacheKey, JSON.stringify(data));
    // Keep etf_quote_summary_cache in sync whenever we have fresh daily chart data
    if (!isIntraday) {
      const summary = extractSummaryFromRaw(data);
      if (summary) {
        db.prepare(`INSERT OR REPLACE INTO etf_quote_summary_cache (symbol, data, updated_at)
                    VALUES (?, ?, CURRENT_TIMESTAMP)`)
          .run(symbol, JSON.stringify(summary));
      }
    }
    res.json(data);
  } catch(e) {
    log.warn('Yahoo error:', symbol, e.message);
    err(res, 502, e.message);
  }
});

// GET /api/quotes/lookup/:symbol/:date  — historical close + company name
// Uses 10y range to handle older purchase dates; caches the raw data for 60min
// 10y daily history per symbol, cached 60 min — shared by the lookup and savings-plan pricing
async function loadHist10y(symbol) {
  const cacheKey = `${symbol}_hist10y`;
  const cached = db.prepare(
    `SELECT data, updated_at FROM quotes_cache
     WHERE symbol=? AND datetime(updated_at) > datetime('now', '-60 minutes')`
  ).get(cacheKey);
  if (cached) return JSON.parse(cached.data);
  const data = await dedupFetch(cacheKey, () => fetchYahoo(symbol, '10y', '1d'));
  if (data.chart?.error) throw new Error(data.chart.error.description ?? 'Yahoo error');
  db.prepare("INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'yahoo', CURRENT_TIMESTAMP)")
    .run(cacheKey, JSON.stringify(data));
  return data;
}

// Close of the last trading day on or before `date` → { price, date: actual trading day }
function closeOnOrBefore(data, date) {
  const result = data.chart?.result?.[0];
  if (!result) throw new Error('No data returned');
  const timestamps = result.timestamp ?? [];
  const closes     = result.indicators?.quote?.[0]?.close ?? [];
  const targetTs = Math.floor(new Date(date + 'T18:00:00Z').getTime() / 1000);
  let bestIdx = -1;
  for (let i = timestamps.length - 1; i >= 0; i--) {
    if (timestamps[i] <= targetTs && closes[i] != null) { bestIdx = i; break; }
  }
  // Fallback: first available data point (for very old dates before 10y range)
  if (bestIdx === -1) {
    for (let i = 0; i < timestamps.length; i++) {
      if (closes[i] != null) { bestIdx = i; break; }
    }
  }
  if (bestIdx === -1) throw new Error('No price data found for this date');
  return { price: closes[bestIdx], date: new Date(timestamps[bestIdx] * 1000).toISOString().slice(0, 10) };
}

app.get('/api/quotes/lookup/:symbol/:date', async (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  const date   = req.params.date;
  try {
    // 10y range so purchases up to 10 years old work
    const data        = await loadHist10y(symbol);
    const meta        = data.chart?.result?.[0]?.meta ?? {};
    const companyName = meta.longName ?? meta.shortName ?? symbol;
    const close       = closeOnOrBefore(data, date);

    const actualDate    = close.date;
    const isToday       = actualDate === new Date().toISOString().slice(0, 10);
    const daysOff       = Math.round(Math.abs(new Date(actualDate) - new Date(date)) / 86400000);
    const isHistorical  = !isToday && daysOff < 5; // within a week = normal (weekends/holidays)

    res.json({
      symbol, companyName,
      price:         close.price,
      date:          actualDate,      // actual trading day used
      requestedDate: date,            // what the user asked for
      daysOff,                        // how many days off from requested date
      isHistorical:  !isToday,        // true = historical price, false = today's price
      currency:      meta.currency ?? 'USD',
    });
  } catch(e) {
    log.warn('lookup error:', symbol, date, e.message);
    err(res, 502, e.message);
  }
});

// Alpha Vantage fetch helper
async function fetchAlphaVantage(symbol, apiKey) {
  if (!apiKey) throw new Error('No Alpha Vantage API key configured');
  const quoteUrl = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(symbol)}&apikey=${apiKey}`;
  const histUrl  = `https://www.alphavantage.co/query?function=TIME_SERIES_DAILY_ADJUSTED&symbol=${encodeURIComponent(symbol)}&outputsize=full&apikey=${apiKey}`;
  const [quoteResp, histResp] = await Promise.all([fetch(quoteUrl), fetch(histUrl)]);
  const [quoteData, histData] = await Promise.all([quoteResp.json(), histResp.json()]);
  avCountIncrement(2);
  const q = quoteData['Global Quote'];
  if (!q || !q['05. price']) throw new Error(quoteData.Note || quoteData.Information || `No quote data for ${symbol}`);
  const price    = parseFloat(q['05. price']);
  const prevClose = parseFloat(q['08. previous close'] || price);
  const change   = parseFloat(q['09. change'] || 0);
  const changePct = parseFloat((q['10. change percent'] || '0%').replace('%',''));
  const timeSeries = histData['Time Series (Daily)'] ?? {};
  const dates  = Object.keys(timeSeries).sort().reverse();
  const refs   = {};
  const periodDays = { '1W':7, '1M':30, '6M':180, 'YTD':null, '1Y':365, '2Y':730 };
  for (const [label, days] of Object.entries(periodDays)) {
    if (label === 'YTD') {
      const jan1 = `${new Date().getFullYear()}-01-01`;
      const d = dates.find(d => d <= jan1);
      if (d) refs[label] = parseFloat(timeSeries[d]['4. close']);
    } else {
      const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - days);
      const cutStr = cutoff.toISOString().slice(0,10);
      const d = dates.find(d => d <= cutStr);
      if (d) refs[label] = parseFloat(timeSeries[d]['4. close']);
    }
  }
  let name = symbol;
  try {
    const ovUrl  = `https://www.alphavantage.co/query?function=OVERVIEW&symbol=${encodeURIComponent(symbol)}&apikey=${apiKey}`;
    const ovData = await (await fetch(ovUrl)).json();
    avCountIncrement(1);
    if (ovData.Name) name = ovData.Name;
  } catch {}
  return { price, prevClose, open:price, change, changePct, name, refs, fetchedAt:Date.now(), source:'alphavantage' };
}

app.get('/api/quotes/alphavantage/:symbol', async (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  const apiKey = req.query.apikey || process.env.AV_API_KEY || '';
  try {
    const result = await fetchAlphaVantage(symbol, apiKey);
    db.prepare("INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'alphavantage', CURRENT_TIMESTAMP)")
      .run(symbol, JSON.stringify(result));
    res.json(result);
  } catch(e) {
    log.warn('Alpha Vantage error:', symbol, e.message);
    err(res, 502, 'Failed to fetch quote from Alpha Vantage', e.message);
  }
});

// POST /api/quotes/batch
app.post('/api/quotes/batch', async (req, res) => {
  const { symbols, source, apiKey, force } = req.body;
  if (!Array.isArray(symbols) || !symbols.length) return err(res, 400, 'symbols array required');

  const results = {};
  const errors  = {};
  const ttl     = getQuoteTtlMin();  // smart TTL: 60 min market hours, 24h otherwise
  const PERIODS = ['1W','1M','6M','YTD','1Y','2Y'];

  // ── Parse raw Yahoo chart data into a compact quote object ──────────────────
  const parseYahooQuote = (sym, data) => {
    const r        = data.chart?.result?.[0];
    if (!r) return null;
    const meta     = r.meta ?? {};
    const timestamps = r.timestamp ?? [];
    const closes   = r.indicators?.quote?.[0]?.close ?? [];
    const opens    = r.indicators?.quote?.[0]?.open  ?? [];
    const validCloses = closes.filter(v => v != null);
    const lastClose = validCloses[validCloses.length - 2] ?? null;
    const price    = meta.regularMarketPrice ?? closes[closes.length-1] ?? 0;
    const prevClose = lastClose ?? meta.previousClose ?? price;
    const change   = price - prevClose;
    const changePct = prevClose > 0 ? (change/prevClose)*100 : 0;
    const refs     = {};
    for (const period of PERIODS) {
      const days = period==='1W'?7:period==='1M'?30:period==='6M'?180:period==='YTD'?null:period==='1Y'?365:730;
      let cutoffTs;
      if (period === 'YTD') { const jan1 = new Date(new Date().getFullYear(),0,1); cutoffTs = jan1.getTime()/1000; }
      else { const d = new Date(); d.setDate(d.getDate()-days); cutoffTs = d.getTime()/1000; }
      let bestIdx=-1, bestDiff=Infinity;
      for (let i=0;i<timestamps.length;i++) {
        if (closes[i]==null) continue;
        const diff = Math.abs(timestamps[i]-cutoffTs);
        if (diff < bestDiff) { bestDiff=diff; bestIdx=i; }
      }
      if (bestIdx>=0) refs[period] = closes[bestIdx];
    }
    // Derive the market date from the last valid timestamp or today
    const lastTs = timestamps[timestamps.length - 1];
    const marketDate = lastTs
      ? new Date(lastTs * 1000).toISOString().slice(0, 10)
      : new Date().toISOString().slice(0, 10);
    return {
      price, prevClose, open: opens[opens.length-1]??price,
      change, changePct, refs,
      shortName: meta.shortName ?? sym,
      name: meta.shortName ?? meta.longName ?? sym,
      longName: meta.longName ?? null,
      currency: meta.currency ?? 'USD',
      instrumentType: meta.instrumentType ?? null,   // EQUITY | ETF | MUTUALFUND | …
      trailingPE:  meta.trailingPE   ?? null,
      forwardPE:   meta.forwardPE    ?? null,
      marketCap:   meta.marketCap    ?? null,
      exchange:    meta.exchangeName ?? meta.fullExchangeName ?? null,
      fetchedAt: Date.now(), source: 'yahoo', marketDate,
    };
  };

  // ── Persist parsed quote to parsed_quotes table ─────────────────────────────
  const saveParsedQuote = (sym, parsed, src) => {
    try {
      db.prepare(`INSERT OR REPLACE INTO parsed_quotes
        (symbol, data, source, market_date, updated_at)
        VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`)
        .run(sym, JSON.stringify(parsed), src, parsed.marketDate ?? null);
    } catch(e) { log.warn('saveParsedQuote error:', e.message); }
  };

  // ── Check if a parsed_quotes row is still fresh ─────────────────────────────
  // Fresh = updated within TTL minutes. During closed market hours (nights/weekends),
  // a quote from before market close is also considered fresh (TTL is 24h then).
  const isParsedFresh = (row) => {
    if (!row) return false;
    const updatedMs = new Date(row.updated_at + 'Z').getTime();
    return (Date.now() - updatedMs) < ttl * 60 * 1000;
  };

  for (const sym of symbols) {
    try {
      if (source === 'alphavantage') {
        // AlphaVantage: use quotes_cache with smart TTL
        if (!force) {
          const cached = db.prepare(
            `SELECT data, updated_at FROM quotes_cache
             WHERE symbol=? AND source='alphavantage'
             AND datetime(updated_at) > datetime('now', '-${ttl} minutes')`
          ).get(sym);
          if (cached) { cacheHits++; results[sym] = JSON.parse(cached.data); continue; }
        }
        cacheMisses++;
        const result = await fetchAlphaVantage(sym, apiKey || process.env.AV_API_KEY || '');
        db.prepare("INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'alphavantage', CURRENT_TIMESTAMP)")
          .run(sym, JSON.stringify(result));
        results[sym] = result;

      } else {
        // Yahoo: check parsed_quotes first (fastest — no JSON blob parsing)
        if (!force) {
          const pq = db.prepare('SELECT data, updated_at FROM parsed_quotes WHERE symbol=?').get(sym);
          if (pq && isParsedFresh(pq)) {
            cacheHits++;
            results[sym] = JSON.parse(pq.data);
            continue;
          }
          // Fallback: check raw quotes_cache (may exist from previous version)
          const rawCached = db.prepare(
            `SELECT data, updated_at FROM quotes_cache
             WHERE symbol=? AND datetime(updated_at) > datetime('now', '-${ttl} minutes')`
          ).get(sym);
          if (rawCached) {
            cacheHits++;
            const parsed = parseYahooQuote(sym, JSON.parse(rawCached.data));
            if (parsed) {
              saveParsedQuote(sym, parsed, 'yahoo');   // migrate to parsed_quotes
              results[sym] = parsed;
            } else {
              results[sym] = JSON.parse(rawCached.data);
            }
            continue;
          }
        }

        // Cache miss (or force) — fetch from Yahoo (deduped: only 1 request per symbol)
        cacheMisses++;
        const chartData = await dedupFetch(`batch_${sym}`, () => fetchYahoo(sym));
        // Store raw chart in quotes_cache (needed by /api/quotes/yahoo/:symbol for sparklines)
        db.prepare("INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'yahoo', CURRENT_TIMESTAMP)")
          .run(sym, JSON.stringify(chartData));
        const parsed = parseYahooQuote(sym, chartData);
        if (parsed) {
          saveParsedQuote(sym, parsed, 'yahoo');
          results[sym] = parsed;
        } else {
          errors[sym] = 'Parse error';
        }
      }
    } catch(e) {
      log.warn('batch quote error:', sym, e.message);
      // On Yahoo error: try to serve stale parsed_quotes (better than nothing)
      const stale = db.prepare('SELECT data FROM parsed_quotes WHERE symbol=?').get(sym);
      if (stale) {
        results[sym] = { ...JSON.parse(stale.data), _stale: true };
        log.info('Serving stale parsed quote for', sym);
      } else {
        errors[sym] = e.message;
      }
    }
  }
  res.json({ results, errors });
});

// ════════════════════════════════════════════════════════════════════════════
// FX ROUTES  (unchanged from v2)
// ════════════════════════════════════════════════════════════════════════════

// Historical FX rate from→to on `date` (Frankfurter; weekends resolve to the prior business day). Cached forever.
async function fxRateOn(date, from, to) {
  if (from === to) return 1;
  const cacheKey = `hist_${date}_${from}_${to}`;
  const cached = db.prepare('SELECT rate FROM fx_cache WHERE pair=?').get(cacheKey);
  if (cached) return cached.rate;
  const resp = await fetch(`https://api.frankfurter.app/${date}?from=${from}&to=${to}`);
  if (!resp.ok) throw new Error(`Frankfurter HTTP ${resp.status}`);
  const rate = (await resp.json()).rates?.[to];
  if (!rate) throw new Error(`No rate for ${from}→${to} on ${date}`);
  db.prepare('INSERT OR REPLACE INTO fx_cache (pair, rate, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(cacheKey, rate);
  return rate;
}

app.get('/api/fx/historical/:date/:from/:to', async (req, res) => {
  const { date, from, to } = req.params;
  try {
    res.json({ rate: await fxRateOn(date, from, to), date, from, to });
  } catch(e) {
    err(res, 502, 'FX historical fetch failed', e.message);
  }
});

// All latest USD-based rates Frankfurter (ECB) publishes, ~30 currencies. Not a fixed list:
// a missing currency (MXN for TSMN.MX) silently fell back to 1 in the frontend, valuing pesos as dollars.
// Spot rows are the 3-letter pairs in fx_cache; '_ALL' marks when they were last fetched together.
const spotRates = () => {
  const out = { USD: 1 };
  for (const r of db.prepare("SELECT pair, rate FROM fx_cache WHERE length(pair) = 3").all()) out[r.pair] = r.rate;
  // Yahoo quotes some exchanges in minor units: pence, agorot, cents
  if (out.GBP) out.GBp = out.GBP * 100;
  if (out.ILS) out.ILA = out.ILS * 100;
  if (out.ZAR) out.ZAc = out.ZAR * 100;
  return out;
};

app.get('/api/fx/all', async (_req, res) => {
  try {
    const fresh = db.prepare(`SELECT 1 FROM fx_cache WHERE pair = '_ALL' AND datetime(updated_at) > datetime('now', '-${FX_TTL_MIN} minutes')`).get();
    if (!fresh) {
      const resp = await fetch('https://api.frankfurter.app/latest?from=USD');
      if (!resp.ok) throw new Error(`Frankfurter HTTP ${resp.status}`);
      const data = await resp.json();
      const put = db.prepare('INSERT OR REPLACE INTO fx_cache (pair, rate, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)');
      db.transaction(() => {
        for (const [k, v] of Object.entries(data.rates ?? {})) put.run(k, v);
        put.run('_ALL', 1);
      })();
    }
    res.json(spotRates());
  } catch(e) {
    log.warn('FX all error:', e.message);
    res.json({ ...spotRates(), _fallback: true });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// AV USAGE / HEALTH / STATS
// ════════════════════════════════════════════════════════════════════════════

app.get('/api/av/usage', (_req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const todayRow = db.prepare('SELECT calls FROM av_usage WHERE date = ?').get(today);
  const history  = db.prepare("SELECT date, calls FROM av_usage WHERE date >= date('now', '-7 days') ORDER BY date ASC").all();
  const used      = todayRow?.calls ?? 0;
  const limit     = 25;
  res.json({ date: today, today: used, limit, remaining: Math.max(0, limit - used), history });
});

app.get('/api/health', (_req, res) => {
  const userCount = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
  const portCount = db.prepare('SELECT COUNT(*) as c FROM portfolios WHERE deleted_at IS NULL').get().c;
  const txCount   = db.prepare('SELECT COUNT(*) as c FROM transactions').get().c;
  res.json({ status:'ok', version:'3.0', users: userCount, portfolios: portCount,
             transactions: txCount, cacheHits, cacheMisses, uptime: process.uptime() });
});

app.get('/api/stats', (_req, res) => {
  const users        = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
  const portfolios   = db.prepare('SELECT COUNT(*) as c FROM portfolios WHERE deleted_at IS NULL').get().c;
  const transactions = db.prepare('SELECT COUNT(*) as c FROM transactions').get().c;
  const cacheSize    = db.prepare('SELECT COUNT(*) as c FROM quotes_cache').get().c;
  const parsedCount  = db.prepare('SELECT COUNT(*) as c FROM parsed_quotes').get().c;
  const ttl          = getQuoteTtlMin();
  const now          = new Date();
  const day          = now.getDay();
  const hour         = now.getHours() + now.getMinutes() / 60;
  const marketOpen   = day >= 1 && day <= 5 && hour >= 8 && hour < 22;
  res.json({
    users, portfolios, transactions,
    rawCacheCount: cacheSize, parsedQuoteCount: parsedCount,
    cacheHits, cacheMisses,
    hitRate: cacheHits + cacheMisses > 0
      ? (cacheHits/(cacheHits+cacheMisses)*100).toFixed(1)+'%' : 'n/a',
    quoteTtlMin: ttl, marketOpen,
  });
});

app.get('/', (_req, res) => res.json({ name:'Portfolio Tracker API', version:'3.0', status:'ok' }));

// ─── Start ───────────────────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  log.info(`Portfolio Tracker v3.0 backend listening on port ${PORT}`);
});

process.on('SIGTERM', () => { db.close(); process.exit(0); });
process.on('SIGINT',  () => { db.close(); process.exit(0); });

// ════════════════════════════════════════════════════════════════════════════
// ETF EXPLORER ROUTES  — no auth required, public endpoints
// ════════════════════════════════════════════════════════════════════════════

// ── DB tables for ETF caches ─────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS etf_holdings_cache (
    ticker     TEXT    PRIMARY KEY,
    holdings   TEXT    NOT NULL,
    fetched_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Compiled price + period-performance refs for each holding symbol.
  -- Much smaller than full raw chart JSON; re-derived whenever quotes_cache is refreshed.
  CREATE TABLE IF NOT EXISTS etf_quote_summary_cache (
    symbol     TEXT    PRIMARY KEY,
    data       TEXT    NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- ETF autocomplete search results keyed by normalised query string.
  CREATE TABLE IF NOT EXISTS etf_search_cache (
    query      TEXT    PRIMARY KEY,
    results    TEXT    NOT NULL,
    fetched_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// ── Helper: extract compiled price + period refs from a raw Yahoo chart blob ──
// Mirrors extractQuoteFromRaw() in the frontend; runs server-side so the result
// can be stored in etf_quote_summary_cache and served in one DB read.
function extractSummaryFromRaw(raw) {
  const result = raw?.chart?.result?.[0];
  if (!result) return null;
  const meta  = result.meta;
  const price = meta.regularMarketPrice ?? meta.previousClose ?? null;
  if (!price) return null;

  const timestamps = result.timestamp ?? [];
  const closes     = result.indicators?.quote?.[0]?.close ?? [];

  // Binary-search for the closest non-null close at or before targetTs
  const findRef = (targetTs) => {
    let idx = -1;
    for (let i = 0; i < timestamps.length; i++) {
      if (timestamps[i] > targetTs) break;
      if (closes[i] != null) idx = i;
    }
    return idx >= 0 ? closes[idx] : null;
  };

  const refs = {};
  if (timestamps.length >= 2) {
    const nowTs    = timestamps[timestamps.length - 1];
    const ytdStart = Date.UTC(new Date().getUTCFullYear(), 0, 1) / 1000;
    const ytdRef   = findRef(ytdStart);
    if (ytdRef) refs['YTD'] = ytdRef;

    const PERIODS = { '1W':7, '1M':30, '3M':91, '6M':182, '1Y':365, '2Y':730 };
    for (const [key, days] of Object.entries(PERIODS)) {
      const targetTs = nowTs - days * 86400;
      if (timestamps[0] <= targetTs) {
        const ref = findRef(targetTs);
        if (ref) refs[key] = ref;
      }
    }
  }

  return {
    price,
    changePct:  meta.regularMarketChangePercent ?? null,
    shortName:  meta.shortName  ?? null,
    name:       meta.longName   ?? meta.shortName ?? null,
    currency:   meta.currency   ?? 'USD',
    refs:       Object.keys(refs).length > 0 ? refs : null,
  };
}

// ── Predefined ETF list ──────────────────────────────────────────────────────
const PREDEFINED_ETFS = [
  { ticker:"ARKK",    name:"ARK Innovation ETF",          provider:"ARK Invest",  source:"av"     },
  { ticker:"SCHD",    name:"Schwab US Dividend Equity",   provider:"Schwab",      source:"av"     },
  { ticker:"MLPA",    name:"Invesco US Energy MLP",       provider:"Invesco",     source:"av"     },
  { ticker:"VGT",     name:"Vanguard IT Sector",          provider:"Vanguard",    source:"av"     },
  { ticker:"SOXL",    name:"Direxion Semiconductors 3x",  provider:"Direxion",    source:"av"     },
  { ticker:"DIA",     name:"iShares DJIA ETF",            provider:"iShares",     source:"av"     },
  { ticker:"TQQQ",    name:"ProShares UltraPro QQQ",      provider:"ProShares",   source:"av"     },
  { ticker:"CHSLI",   name:"UBS SLI ETF",                 provider:"UBS",         source:"static" },
  { ticker:"EXS1.DE", name:"iShares Core DAX",            provider:"iShares",     source:"static" },
];

// ── Static holdings for European ETFs (no free API coverage) ─────────────────
const STATIC_HOLDINGS = {
  "CHSLI": [
    { symbol:"SLHN.SW",  name:"Swiss Life Holding",       weight:9.2  },
    { symbol:"SCMN.SW",  name:"Swisscom",                 weight:8.1  },
    { symbol:"SREN.SW",  name:"Swiss Re",                 weight:7.8  },
    { symbol:"UBSG.SW",  name:"UBS Group",                weight:7.4  },
    { symbol:"BAER.SW",  name:"Julius Baer Group",        weight:6.9  },
    { symbol:"ABBN.SW",  name:"ABB Ltd",                  weight:5.4  },
    { symbol:"GIVN.SW",  name:"Givaudan",                 weight:4.9  },
    { symbol:"KNIN.SW",  name:"Kuehne + Nagel",           weight:4.6  },
    { symbol:"SGSN.SW",  name:"SGS SA",                   weight:4.2  },
    { symbol:"GEBN.SW",  name:"Geberit",                  weight:3.5  },
    { symbol:"STMN.SW",  name:"Straumann Holding",        weight:3.2  },
    { symbol:"LONN.SW",  name:"Lonza Group",              weight:2.7  },
    { symbol:"BUCN.SW",  name:"Bucher Industries",        weight:2.1  },
    { symbol:"HELN.SW",  name:"Helvetia Holding",         weight:1.9  },
    { symbol:"PGHN.SW",  name:"Partners Group",           weight:1.8  },
    { symbol:"EMMN.SW",  name:"Emmi AG",                  weight:1.6  },
    { symbol:"SRAIL.SW", name:"SBB CFF FFS",              weight:1.4  },
    { symbol:"BALN.SW",  name:"Baloise Holding",          weight:1.2  },
    { symbol:"LISP.SW",  name:"Liechtensteinische LB",    weight:1.0  },
    { symbol:"HIAG.SW",  name:"HIAG Immobilien",          weight:0.9  },
  ],
  "EXS1.DE": [
    { symbol:"SAP",      name:"SAP SE",                   weight:14.2 },
    { symbol:"SIE.DE",   name:"Siemens AG",               weight:9.8  },
    { symbol:"ALV.DE",   name:"Allianz SE",               weight:8.6  },
    { symbol:"DTE.DE",   name:"Deutsche Telekom",         weight:7.4  },
    { symbol:"MBG.DE",   name:"Mercedes-Benz Group",      weight:5.9  },
    { symbol:"MUV2.DE",  name:"Munich Re",                weight:5.4  },
    { symbol:"BAYN.DE",  name:"Bayer AG",                 weight:4.8  },
    { symbol:"BMW.DE",   name:"Bayerische Motoren Werke", weight:4.3  },
    { symbol:"DBK.DE",   name:"Deutsche Bank",            weight:3.9  },
    { symbol:"EOAN.DE",  name:"E.ON SE",                  weight:3.4  },
    { symbol:"BAS.DE",   name:"BASF SE",                  weight:3.1  },
    { symbol:"RWE.DE",   name:"RWE AG",                   weight:2.8  },
    { symbol:"CON.DE",   name:"Continental AG",           weight:2.2  },
    { symbol:"HNR1.DE",  name:"Hannover Re",              weight:2.0  },
    { symbol:"ZAL.DE",   name:"Zalando SE",               weight:1.8  },
    { symbol:"HEI.DE",   name:"HeidelbergCement",         weight:1.6  },
    { symbol:"FRE.DE",   name:"Fresenius SE",             weight:1.4  },
    { symbol:"MRK.DE",   name:"Merck KGaA",               weight:1.3  },
    { symbol:"VNA.DE",   name:"Vonovia SE",               weight:1.1  },
    { symbol:"PUMA.DE",  name:"Puma SE",                  weight:1.0  },
    { symbol:"DPW.DE",   name:"Deutsche Post",            weight:0.9  },
    { symbol:"IFX.DE",   name:"Infineon Technologies",    weight:0.8  },
    { symbol:"ENR.DE",   name:"Siemens Energy",           weight:0.7  },
    { symbol:"BEI.DE",   name:"Beiersdorf AG",            weight:0.6  },
    { symbol:"ADS.DE",   name:"Adidas AG",                weight:0.5  },
  ],
};

// ── Yahoo Finance ETF holdings fetch (quoteSummary.topHoldings) ──────────────
// Free, no API key required. Returns up to ~10 top holdings for most ETFs.
async function fetchYahooEtfHoldings(ticker) {
  try {
    const data = await yahooFinance.quoteSummary(
      ticker,
      { modules: ['topHoldings'] },
      { validateResult: false }
    );
    const raw = data?.topHoldings?.holdings;
    if (!Array.isArray(raw) || raw.length < 2) return null;
    return raw
      .map(h => ({
        symbol: h.symbol,
        name:   h.holdingName || h.symbol,
        weight: Math.round((parseFloat(h.holdingPercent || 0) * 10000)) / 100, // 0.1095 → 10.95%
        source: 'yahoo',
      }))
      .filter(h => h.symbol && h.weight > 0)
      .sort((a, b) => b.weight - a.weight);
  } catch(e) {
    log.warn(`Yahoo topHoldings failed for ${ticker}:`, e.message);
    return null;
  }
}

// ── Alpha Vantage ETF holdings fetch ─────────────────────────────────────────
async function fetchAvEtfHoldings(ticker) {
  const AV_KEY = process.env.AV_API_KEY || process.env.ALPHAVANTAGE_API_KEY || '';
  if (!AV_KEY) {
    log.warn('No Alpha Vantage API key set (AV_API_KEY). Cannot fetch ETF holdings.');
    return null;
  }
  try {
    const url = `https://www.alphavantage.co/query?function=ETF_PROFILE&symbol=${encodeURIComponent(ticker)}&apikey=${AV_KEY}`;
    const res  = await fetch(url, { timeout: 12000 });
    if (!res.ok) throw new Error(`AV HTTP ${res.status}`);
    const data = await res.json();
    if (data['Information']) {
      log.warn(`AV rate limit hit for ${ticker}:`, data['Information']);
      return null;
    }
    const raw = data.holdings;
    if (!Array.isArray(raw) || !raw.length) return null;
    return raw
      .map(h => ({
        symbol: h.symbol,
        name:   h.description || h.symbol,
        weight: Math.round(parseFloat(h.weight || 0) * 10000) / 100, // convert 0.1105 → 11.05%
      }))
      .filter(h => h.symbol && h.weight > 0)
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 50);
  } catch(e) {
    log.warn(`AV ETF_PROFILE failed for ${ticker}:`, e.message);
    return null;
  }
}

// ── GET /api/etf/list ─────────────────────────────────────────────────────────
app.get('/api/etf/list', (_req, res) => {
  res.json({ etfs: PREDEFINED_ETFS });
});

// ── GET /api/etf/search?q= — live Yahoo + AV fallback, cached 60 min ─────────
app.get('/api/etf/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ results: PREDEFINED_ETFS });

  const qUpper    = q.toUpperCase();
  const cacheKey  = qUpper;
  const SEARCH_TTL_MIN = 60; // cache search results for 1 hour

  // 1) Always include matching presets first (local, no network)
  const presets = PREDEFINED_ETFS.filter(e =>
    e.ticker.toUpperCase().includes(qUpper) || e.name.toUpperCase().includes(qUpper)
  );
  const seen = new Set(presets.map(e => e.ticker.toUpperCase()));

  // 2) Check DB cache for live results
  const cachedSearch = db.prepare(
    `SELECT results FROM etf_search_cache
     WHERE query=? AND datetime(fetched_at) > datetime('now', '-${SEARCH_TTL_MIN} minutes')`
  ).get(cacheKey);

  if (cachedSearch) {
    const liveResults = JSON.parse(cachedSearch.results).filter(r => !seen.has(r.ticker.toUpperCase()));
    const presetsMarked = presets.map(p => ({ ...p, isPreset: true }));
    return res.json({ results: [...presetsMarked, ...liveResults], _cached: true });
  }

  // 3) Live Yahoo Finance autocomplete
  let liveResults = [];
  try {
    const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=15&newsCount=0&listsCount=0&enableFuzzyQuery=false&enableEnhancedTrivialQuery=true`;
    const r = await fetch(url, {
      timeout: 6000,
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
    });
    if (r.ok) {
      const data = await r.json();
      liveResults = (data.quotes || [])
        .filter(q => q.quoteType === 'ETF' && q.symbol)
        .map(q => ({
          ticker:   q.symbol,
          name:     q.shortname || q.longname || q.symbol,
          provider: q.exchDisp  || q.exchange  || '',
          source:   'yahoo_search',
          isPreset: false,
        }))
        .slice(0, 12);
    }
  } catch(e) {
    log.warn('Yahoo ETF search failed:', e.message);
  }

  // 4) AV fallback if Yahoo returned nothing
  if (!liveResults.length) {
    try {
      const AV_KEY = process.env.AV_API_KEY || process.env.ALPHAVANTAGE_API_KEY || '';
      if (AV_KEY) {
        const url = `https://www.alphavantage.co/query?function=SYMBOL_SEARCH&keywords=${encodeURIComponent(q)}&apikey=${AV_KEY}`;
        const r = await fetch(url, { timeout: 6000 });
        if (r.ok) {
          const data = await r.json();
          liveResults = (data.bestMatches || [])
            .filter(m => m['3. type'] === 'ETF')
            .map(m => ({
              ticker:   m['1. symbol'],
              name:     m['2. name'],
              provider: m['4. region'] || '',
              source:   'av_search',
              isPreset: false,
            }))
            .slice(0, 10);
        }
      }
    } catch(e) {
      log.warn('AV ETF search failed:', e.message);
    }
  }

  // 5) Persist live results to DB cache (excluding presets, those are local)
  if (liveResults.length > 0) {
    db.prepare(`INSERT OR REPLACE INTO etf_search_cache (query, results, fetched_at) VALUES (?, ?, CURRENT_TIMESTAMP)`)
      .run(cacheKey, JSON.stringify(liveResults));
  }

  const presetsMarked = presets.map(p => ({ ...p, isPreset: true }));
  const deduped = liveResults.filter(r => !seen.has(r.ticker.toUpperCase()));
  res.json({ results: [...presetsMarked, ...deduped] });
});


// ── GET /api/etf/:ticker/holdings ────────────────────────────────────────────
app.get('/api/etf/:ticker/holdings', async (req, res) => {
  const raw    = req.params.ticker.replace('_', '.');
  const ticker = raw.toUpperCase();
  const CACHE_TTL_HOURS = 24;

  // Check DB cache first
  const cached = db.prepare('SELECT holdings, fetched_at FROM etf_holdings_cache WHERE ticker = ?').get(ticker);
  if (cached) {
    const ageH = (Date.now() - new Date(cached.fetched_at).getTime()) / 3600000;
    if (ageH < CACHE_TTL_HOURS) {
      const cachedHoldings = JSON.parse(cached.holdings);
      return res.json({
        ticker, holdings: cachedHoldings,
        fetched_at: cached.fetched_at, from_cache: true,
        data_source: cachedHoldings[0]?.source || 'unknown',
      });
    }
  }

  let holdings = null;
  let dataSource = 'unknown';

  // 1) Yahoo Finance topHoldings — free, no key, works for most ETFs globally
  holdings = await fetchYahooEtfHoldings(ticker);
  if (holdings && holdings.length >= 2) {
    dataSource = 'yahoo';
  }

  // 2) Alpha Vantage ETF_PROFILE — needs AV_API_KEY, returns up to 50 holdings
  //    Use when Yahoo returns < 10 holdings AND AV key is available
  const AV_KEY_AVAILABLE = !!(process.env.AV_API_KEY || process.env.ALPHAVANTAGE_API_KEY);
  if ((!holdings || holdings.length < 10) && AV_KEY_AVAILABLE) {
    const avHoldings = await fetchAvEtfHoldings(ticker);
    avCountIncrement(1);
    if (avHoldings && avHoldings.length > (holdings?.length || 0)) {
      holdings = avHoldings;
      dataSource = 'alphavantage';
    }
  }

  // 3) Static data — European ETFs with hardcoded holdings (fallback)
  if (!holdings || holdings.length < 2) {
    const key = ticker.replace('.DE','').replace('.SW','');
    const staticH = STATIC_HOLDINGS[key] || STATIC_HOLDINGS[ticker] || null;
    if (staticH && staticH.length > 0) {
      holdings = staticH.map(h => ({ ...h, source: 'static' }));
      dataSource = 'static';
    }
  }

  if (!holdings || !holdings.length) {
    if (cached) {
      return res.json({
        ticker, holdings: JSON.parse(cached.holdings),
        fetched_at: cached.fetched_at, from_cache: true, stale: true,
        warning: 'Could not refresh, showing cached data',
      });
    }
    return res.status(404).json({
      error: 'Holdings not available for this ETF',
      hint:  AV_KEY_AVAILABLE ? 'No data source knows holdings for this ticker' : 'Set AV_API_KEY to query Alpha Vantage as well',
      ticker,
    });
  }

  // Save to cache
  const now = new Date().toISOString();
  db.prepare(`
    INSERT OR REPLACE INTO etf_holdings_cache (ticker, holdings, fetched_at)
    VALUES (?, ?, ?)
  `).run(ticker, JSON.stringify(holdings), now);

  res.json({ ticker, holdings, fetched_at: now, from_cache: false, data_source: dataSource });
});

// ── POST /api/etf/quotes/summary — compiled price + period refs for holding symbols ──
// Body: { symbols: ["AAPL","MSFT",...] }
// Returns: { results: { SYM: { price, changePct, refs, currency, name, shortName } } }
//
// Strategy (per symbol, fully parallel):
//   1. etf_quote_summary_cache — hit → return immediately (TTL = smart quote TTL)
//   2. quotes_cache             — hit → derive summary, store in etf_quote_summary_cache, return
//   3. Yahoo Finance            — fetch 2y/1d chart, store in both caches, return
//
// This replaces up to 50 individual /api/quotes/yahoo/:symbol calls from the ETF screener
// with a single HTTP round-trip and server-side parallelism.
app.post('/api/etf/quotes/summary', async (req, res) => {
  const { symbols = [] } = req.body ?? {};
  if (!Array.isArray(symbols) || !symbols.length) return res.json({ results: {} });

  const uniq    = [...new Set(symbols.map(s => s.toUpperCase()))].slice(0, 80);
  const ttl     = getQuoteTtlMin();   // 60 min market hours, 24h off-hours
  const results = {};

  await Promise.all(uniq.map(async sym => {
    try {
      // ── 1. etf_quote_summary_cache ────────────────────────────────────────
      const sumCached = db.prepare(
        `SELECT data FROM etf_quote_summary_cache
         WHERE symbol=? AND datetime(updated_at) > datetime('now', '-${ttl} minutes')`
      ).get(sym);
      if (sumCached) {
        cacheHits++;
        results[sym] = JSON.parse(sumCached.data);
        return;
      }

      // ── 2. quotes_cache (full chart blob already stored for this symbol) ──
      const rawCached = db.prepare(
        `SELECT data FROM quotes_cache
         WHERE symbol=? AND datetime(updated_at) > datetime('now', '-${ttl} minutes')`
      ).get(sym);

      let raw;
      if (rawCached) {
        cacheHits++;
        raw = JSON.parse(rawCached.data);
      } else {
        // ── 3. Fetch from Yahoo (2y daily — same as portfolio sparkline default) ─
        cacheMisses++;
        raw = await dedupFetch(`yahoo_${sym}`, () => fetchYahoo(sym, '2y', '1d'));
        if (raw.chart?.error) throw new Error(raw.chart.error.description ?? 'Yahoo error');
        db.prepare(`INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at)
                    VALUES (?, ?, 'yahoo', CURRENT_TIMESTAMP)`)
          .run(sym, JSON.stringify(raw));
      }

      // Derive and persist compact summary
      const summary = extractSummaryFromRaw(raw);
      if (summary) {
        db.prepare(`INSERT OR REPLACE INTO etf_quote_summary_cache (symbol, data, updated_at)
                    VALUES (?, ?, CURRENT_TIMESTAMP)`)
          .run(sym, JSON.stringify(summary));
      }
      results[sym] = summary ?? null;
    } catch(e) {
      log.warn(`etf/quotes/summary failed for ${sym}:`, e.message);
      results[sym] = null;
    }
  }));

  res.json({ results });
});

// ── GET /api/quotes/dividend/:symbol — annual dividend rate + next ex-date ────
app.get('/api/quotes/dividend/:symbol', async (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  const CACHE_KEY = `div_${symbol}`;
  const TTL_HOURS = 7 * 24;  // 7 days — dividends change rarely

  // Check cache
  const cached = db.prepare(
    `SELECT data, updated_at FROM quotes_cache WHERE symbol=?
     AND datetime(updated_at) > datetime('now', '-${TTL_HOURS*60} minutes')`
  ).get(CACHE_KEY);
  if (cached) {
    return res.json({ ...JSON.parse(cached.data), _cached: true });
  }

  try {
    // Fetch 2 years of monthly data with dividend events
    const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
                `?interval=1mo&range=2y&events=dividends&includePrePost=false`;
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json',
                 'Referer': 'https://finance.yahoo.com' },
    });
    if (!r.ok) throw new Error(`Yahoo HTTP ${r.status}`);
    const data = await r.json();

    const result   = data.chart?.result?.[0];
    const divEvents = result?.events?.dividends ?? {};
    const allDivs  = Object.values(divEvents).sort((a, b) => b.date - a.date);

    // Estimate annual dividend from last 4 payments
    const last4    = allDivs.slice(0, 4);
    const annualRate = last4.reduce((s, d) => s + d.amount, 0);

    // Latest ex-dividend date
    const latestDiv = allDivs[0] ?? null;
    const exDate    = latestDiv ? new Date(latestDiv.date * 1000).toISOString().slice(0, 10) : null;
    const lastAmt   = latestDiv?.amount ?? null;

    // Current price for yield calculation
    const meta  = result?.meta ?? {};
    const price = meta.regularMarketPrice ?? 0;
    const yieldPct = (price > 0 && annualRate > 0) ? (annualRate / price) * 100 : null;

    // Next ex-date: estimate based on frequency (approximate)
    let nextExDate = null;
    if (allDivs.length >= 2) {
      const gaps = [];
      for (let i = 0; i < Math.min(allDivs.length - 1, 4); i++) {
        gaps.push((allDivs[i].date - allDivs[i+1].date) / 86400); // days
      }
      const avgGap = gaps.reduce((a,b)=>a+b,0) / gaps.length;
      if (latestDiv && avgGap > 0) {
        const nextTs = (latestDiv.date + avgGap * 86400) * 1000;
        const nextD  = new Date(nextTs);
        if (nextD > new Date()) {
          nextExDate = nextD.toISOString().slice(0, 10);
        }
      }
    }

    const payload = { symbol, annualRate, yieldPct, exDate, lastAmt, nextExDate,
                      payments: last4.length };
    db.prepare(`INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'yahoo_div', CURRENT_TIMESTAMP)`)
      .run(CACHE_KEY, JSON.stringify(payload));

    res.json(payload);
  } catch(e) {
    // Return empty but valid object — dividend data is optional
    res.json({ symbol, annualRate: null, yieldPct: null, exDate: null, lastAmt: null, nextExDate: null, error: e.message });
  }
});


// ── POST /api/quotes/dividend/batch — fetch multiple symbols' dividend data ──
// Returns { results: {sym: {annualRate, yieldPct, exDate, ...}}, errors: {} }
// Uses same 7-day cache as individual /dividend/:symbol endpoint.
app.post('/api/quotes/dividend/batch', async (req, res) => {
  const { symbols } = req.body ?? {};
  if (!Array.isArray(symbols) || !symbols.length) return res.json({ results: {}, errors: {} });
  const TTL_HOURS = 7 * 24;
  const results = {}, errors = {};

  for (const rawSym of symbols.slice(0, 50)) { // max 50 per request
    const symbol   = rawSym.toUpperCase();
    const CACHE_KEY = `div_${symbol}`;
    try {
      // Check cache first
      const cached = db.prepare(
        `SELECT data FROM quotes_cache WHERE symbol=?
         AND datetime(updated_at) > datetime('now', '-${TTL_HOURS * 60} minutes')`
      ).get(CACHE_KEY);
      if (cached) { results[symbol] = { ...JSON.parse(cached.data), _cached: true }; continue; }

      // Fetch from Yahoo (with dedup)
      const data = await dedupFetch(`div_${symbol}`, async () => {
        const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
                    `?interval=1mo&range=2y&events=dividends&includePrePost=false`;
        const r = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json',
                     'Referer': 'https://finance.yahoo.com' },
        });
        if (!r.ok) throw new Error(`Yahoo HTTP ${r.status}`);
        return r.json();
      });

      const result    = data.chart?.result?.[0];
      const divEvents = result?.events?.dividends ?? {};
      const allDivs   = Object.values(divEvents).sort((a, b) => b.date - a.date);
      const last4     = allDivs.slice(0, 4);
      const annualRate = last4.reduce((s, d) => s + d.amount, 0);
      const latestDiv = allDivs[0] ?? null;
      const exDate    = latestDiv ? new Date(latestDiv.date * 1000).toISOString().slice(0, 10) : null;
      const lastAmt   = latestDiv?.amount ?? null;
      const price     = result?.meta?.regularMarketPrice ?? 0;
      const yieldPct  = (price > 0 && annualRate > 0) ? (annualRate / price) * 100 : null;

      let nextExDate = null;
      if (allDivs.length >= 2) {
        const gaps = [];
        for (let i = 0; i < Math.min(allDivs.length - 1, 4); i++)
          gaps.push((allDivs[i].date - allDivs[i+1].date) / 86400);
        const avgGap = gaps.reduce((a,b)=>a+b,0) / gaps.length;
        if (latestDiv && avgGap > 0) {
          const nextTs = (latestDiv.date + avgGap * 86400) * 1000;
          const nextD  = new Date(nextTs);
          if (nextD > new Date()) nextExDate = nextD.toISOString().slice(0, 10);
        }
      }

      const payload = { symbol, annualRate, yieldPct, exDate, lastAmt, nextExDate, payments: last4.length };
      db.prepare(`INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'yahoo_div', CURRENT_TIMESTAMP)`)
        .run(CACHE_KEY, JSON.stringify(payload));
      results[symbol] = payload;
    } catch(e) {
      errors[symbol] = e.message;
      results[symbol] = { symbol, annualRate: null, yieldPct: null, exDate: null, lastAmt: null, nextExDate: null };
    }
  }
  res.json({ results, errors });
});

// ════════════════════════════════════════════════════════════════════════════
// USER SAVED ETFs
// ════════════════════════════════════════════════════════════════════════════

// GET /api/user/etfs  — list saved ETFs for a user
app.get('/api/user/etfs', (req, res) => {
  const userId = getUserId(req);
  if (!userId) return err(res, 401, 'Not logged in');
  const rows = db.prepare(
    'SELECT ticker, name, provider, created_at FROM user_etfs WHERE user_id=? ORDER BY created_at ASC'
  ).all(userId);
  res.json({ etfs: rows });
});

// POST /api/user/etfs  — save an ETF for a user
app.post('/api/user/etfs', (req, res) => {
  const userId = getUserId(req);
  if (!userId) return err(res, 401, 'Not logged in');
  const body = req.body || {};
  const { ticker, name, provider } = body;
  log.debug?.('POST /user/etfs body:', body);
  if (!ticker) {
    log.warn('POST /user/etfs: missing ticker, body was:', body, 'content-type:', req.headers['content-type']);
    return err(res, 400, 'ticker required');
  }
  try {
    db.prepare(
      'INSERT OR IGNORE INTO user_etfs (user_id, ticker, name, provider) VALUES (?, ?, ?, ?)'
    ).run(userId, ticker.toUpperCase(), name||null, provider||null);
    const etfs = db.prepare(
      'SELECT ticker, name, provider, created_at FROM user_etfs WHERE user_id=? ORDER BY created_at ASC'
    ).all(userId);
    res.json({ ok: true, etfs });
  } catch(e) {
    err(res, 500, e.message);
  }
});

// DELETE /api/user/etfs/:ticker  — remove a saved ETF
app.delete('/api/user/etfs/:ticker', (req, res) => {
  const userId = getUserId(req);
  if (!userId) return err(res, 401, 'Not logged in');
  db.prepare('DELETE FROM user_etfs WHERE user_id=? AND ticker=?')
    .run(userId, req.params.ticker.toUpperCase());
  const etfs = db.prepare(
    'SELECT ticker, name, provider, created_at FROM user_etfs WHERE user_id=? ORDER BY created_at ASC'
  ).all(userId);
  res.json({ ok: true, etfs });
});

// ════════════════════════════════════════════════════════════════════════════
// EXCEL EXPORT / IMPORT / TEMPLATE  — auth required
// ════════════════════════════════════════════════════════════════════════════

// ── GET /api/portfolios/import/template  — download blank import template ─────
app.get('/api/portfolios/import/template', (req, res) => {
  const tplPath = path.join(__dirname, 'static', 'import_template.xlsx');
  if (!fs.existsSync(tplPath)) return err(res, 404, 'Template not found');
  res.setHeader('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition',
    'attachment; filename="portfolio_import_template.xlsx"');
  res.sendFile(tplPath);
});


// ── GET /api/portfolios/:id/export  — download transactions as CSV ───────────
app.get('/api/portfolios/:id/export', async (req, res) => {
  if (!getUserId(req)) return err(res, 401, 'Not logged in');
  const pid  = req.params.id;
  const port = db.prepare('SELECT * FROM portfolios WHERE id=? AND user_id=?')
                  .get(pid, getUserId(req));
  if (!port) return err(res, 404, 'Portfolio not found');

  const txs = db.prepare(`
    SELECT date, type, symbol, name, quantity, price, currency, price_usd, notes
    FROM transactions WHERE portfolio_id=? AND deleted_at IS NULL
    ORDER BY date ASC, id ASC
  `).all(pid);

  // Build CSV (RFC 4180)
  const COLS = ['date','type','symbol','name','quantity','price','currency','price_usd','notes','portfolio'];
  const esc  = v => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return s.includes(',') || s.includes('"') || s.includes('\n')
      ? '"' + s.replace(/"/g, '""') + '"'
      : s;
  };

  const lines = [COLS.join(',')];
  for (const t of txs) {
    lines.push([
      t.date, t.type, t.symbol,
      esc(t.name),
      t.quantity, t.price, t.currency,
      t.price_usd ?? '', esc(t.notes),
      esc(port.name),  // portfolio name for multi-portfolio import
    ].join(','));
  }
  const csv = lines.join('\r\n');

  const safe     = port.name.replace(/[^a-z0-9_-]/gi, '_');
  const dateStr  = new Date().toISOString().slice(0,10);
  const filename = `${safe}_${dateStr}.csv`;

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send('\uFEFF' + csv);  // BOM for Excel auto-detection of UTF-8
});

// ── POST /api/portfolios/:id/import  — import transactions from .xlsx ─────────
const multer = require('multer');
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter: (_req, file, cb) => {
    const ok = file.mimetype.includes('spreadsheet') ||
               file.mimetype.includes('excel') ||
               file.mimetype === 'text/csv' ||
               file.mimetype === 'application/csv' ||
               file.originalname.endsWith('.xlsx') ||
               file.originalname.endsWith('.csv');
    ok ? cb(null, true) : cb(new Error('Only .xlsx or .csv files are supported'));
  }
});

// Helper: look up historical close price + currency for a symbol on a given date
async function lookupPriceForImport(symbol, date) {
  try {
    const cacheKey = `${symbol.toUpperCase()}_hist10y_splits`;
    let data;
    const cached = db.prepare(
      `SELECT data FROM quotes_cache WHERE symbol=? AND datetime(updated_at) > datetime('now', '-60 minutes')`
    ).get(cacheKey);
    if (cached) {
      data = JSON.parse(cached.data);
    } else {
      // Request split events explicitly so we can un-adjust the close prices
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
                  `?range=15y&interval=1d&events=splits%7Cdividends`;
      const r = await fetch(url, { headers:{ 'User-Agent':'Mozilla/5.0' }, timeout:10000 });
      if (!r.ok) return null;
      data = await r.json();
      db.prepare("INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'yahoo', CURRENT_TIMESTAMP)")
        .run(cacheKey, JSON.stringify(data));
    }

    const result = data.chart?.result?.[0];
    if (!result) return null;

    const meta       = result.meta ?? {};
    const timestamps = result.timestamp ?? [];
    const closes     = result.indicators?.quote?.[0]?.close ?? [];
    const currency   = meta.currency ?? 'USD';
    const targetTs   = Math.floor(new Date(date + 'T18:00:00Z').getTime() / 1000);

    // Collect all splits that occurred AFTER the target date.
    // Yahoo always returns split-adjusted closes, so to get the real
    // historical price we multiply back by every split ratio that
    // happened after the transaction date.
    const splitEvents = Object.values(result.events?.splits ?? {});
    let splitMultiplier = 1;
    for (const s of splitEvents) {
      if (s.date > targetTs) {
        // e.g. 10:1 split → numerator=10, denominator=1 → multiply by 10
        splitMultiplier *= (s.numerator / s.denominator);
      }
    }

    // Find closest trading day on or before target date
    let bestIdx = -1, bestDiff = Infinity;
    for (let i = 0; i < timestamps.length; i++) {
      if (closes[i] == null) continue;
      if (timestamps[i] > targetTs + 86400 * 3) continue;
      const diff = targetTs - timestamps[i];
      if (diff >= 0 && diff < bestDiff) { bestDiff = diff; bestIdx = i; }
    }
    if (bestIdx === -1) return null;

    const adjustedClose   = closes[bestIdx];
    const unadjustedClose = adjustedClose * splitMultiplier;

    if (splitMultiplier !== 1) {
      log.info(`Split-adjust ${symbol} on ${date}: close=${adjustedClose.toFixed(4)} × ${splitMultiplier} = ${unadjustedClose.toFixed(4)} (${splitEvents.length} split event(s))`);
    }

    return { price: unadjustedClose, currency, splitMultiplier };
  } catch(e) {
    log.warn('lookupPriceForImport failed:', symbol, date, e.message);
    return null;
  }
}


// POST /api/portfolios/:id/import/preview  — parse file, detect conflicts, return preview
// Body: multipart form with 'file' field
app.post('/api/portfolios/:id/import/preview', upload.single('file'), async (req, res) => {
  if (!getUserId(req)) return err(res, 401, 'Not logged in');
  const pid = req.params.id;
  const port = db.prepare('SELECT * FROM portfolios WHERE id=? AND user_id=?')
                  .get(pid, getUserId(req));
  if (!port) return err(res, 404, 'Portfolio not found');
  if (!req.file) return err(res, 400, 'No file uploaded');

  const isCSV = req.file.originalname.toLowerCase().endsWith('.csv') ||
                req.file.mimetype === 'text/csv' ||
                req.file.mimetype === 'application/csv';

  // Reuse the same parsing logic (inlined helper)
  let col = {}, rawRows = [];
  if (isCSV) {
    let text = req.file.buffer.toString('utf-8').replace(/^\uFEFF/, '');
    const lines = text.split(/\r?\n/).filter(l => l.trim());
    if (!lines.length) return err(res, 400, 'CSV file is empty');
    const parseCSVLine = (line) => {
      const fields = []; let cur = '', inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQ) { if (ch === '"' && line[i+1] === '"') { cur += '"'; i++; } else if (ch === '"') inQ = false; else cur += ch; }
        else { if (ch === '"') inQ = true; else if (ch === ',') { fields.push(cur); cur = ''; } else cur += ch; }
      }
      fields.push(cur); return fields.map(f => f.trim());
    };
    let headerIdx = -1;
    for (let i = 0; i < Math.min(lines.length, 5); i++) {
      const f = parseCSVLine(lines[i]).map(v => v.toLowerCase());
      if (f.includes('date') && f.includes('symbol') && f.includes('type')) { headerIdx = i; f.forEach((h,idx) => { if (h) col[h]=idx; }); break; }
    }
    if (headerIdx === -1) return err(res, 400, 'Could not find header row');
    for (let i = headerIdx + 1; i < lines.length; i++) rawRows.push(parseCSVLine(lines[i]));
  } else {
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(req.file.buffer); } catch(e) { return err(res, 400, 'Could not read Excel: ' + e.message); }
    const ws = wb.getWorksheet('Transactions') || wb.worksheets[0];
    if (!ws) return err(res, 400, 'No worksheet found');
    let headerRowNum = 0, headerArr = null;
    ws.eachRow((row, rowNum) => {
      if (headerArr) return;
      const vals = row.values.map(v => String(v||'').toLowerCase().trim());
      if (vals.includes('date') && vals.includes('symbol') && vals.includes('type')) { headerArr = vals; headerRowNum = rowNum; }
    });
    if (!headerArr) return err(res, 400, 'Could not find header row');
    headerArr.forEach((h, i) => { if (h) col[h] = i; });
    ws.eachRow((row, rowNum) => {
      if (rowNum <= headerRowNum) return;
      const maxIdx = Math.max(...Object.values(col));
      const arr = [];
      for (let i = 0; i <= maxIdx + 1; i++) {
        const v = row.getCell(i+1).value;
        if (v instanceof Date) arr.push(v.toISOString().slice(0,10));
        else arr.push(v === null || v === undefined ? '' : String(v).trim());
      }
      rawRows.push(arr);
    });
  }

  const getField = (arr, field) => { const idx = col[field]; return (idx === undefined || idx >= arr.length) ? '' : (arr[idx] || '').trim(); };
  const REQUIRED = ['date','type','symbol','quantity'];
  const missing = REQUIRED.filter(f => col[f] === undefined);
  if (missing.length) return err(res, 400, `Missing columns: ${missing.join(', ')}`);

  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const EXAMPLE_DATES = new Set(['2024-01-15','2024-02-20','2024-03-10']);
  const EXAMPLE_SYMS  = new Set(['AAPL','SAP.DE']);

  // Get existing transactions for this portfolio
  const existing = db.prepare(
    'SELECT id, symbol, date, type, quantity, price, currency, name, notes FROM transactions WHERE portfolio_id=? ORDER BY date ASC'
  ).all(pid);

  // Build a lookup: symbol+date+type → [existing tx]
  const existMap = {};
  for (const tx of existing) {
    const k = `${tx.symbol}|${tx.date}|${tx.type}`;
    if (!existMap[k]) existMap[k] = [];
    existMap[k].push(tx);
  }

  const preview = [], skipped = [];
  rawRows.forEach((arr, idx) => {
    const rowNum = idx + 1;
    const date   = getField(arr, 'date');
    const type   = getField(arr, 'type').toUpperCase();
    const symbol = getField(arr, 'symbol').toUpperCase();
    const qty    = parseFloat(getField(arr, 'quantity'));
    const price  = parseFloat(getField(arr, 'price')) || null;
    const ccy    = getField(arr, 'currency').toUpperCase() || null;
    const name   = getField(arr, 'name') || null;
    const notes  = getField(arr, 'notes') || null;

    if (!date && !symbol) return;
    if (EXAMPLE_SYMS.has(symbol) && EXAMPLE_DATES.has(date)) { skipped.push({ row:rowNum, reason:'example row' }); return; }

    const errors = [];
    if (!DATE_RE.test(date))              errors.push('invalid date format');
    if (!['BUY','SELL'].includes(type))   errors.push('type must be BUY/SELL');
    if (!symbol)                          errors.push('symbol empty');
    if (isNaN(qty) || qty <= 0)           errors.push('quantity must be > 0');
    if (errors.length) { skipped.push({ row:rowNum, symbol, reason:errors.join('; ') }); return; }

    // Conflict detection: same symbol + date + type in existing portfolio
    const k = `${symbol}|${date}|${type}`;
    const conflicts = existMap[k] || [];
    const hasConflict = conflicts.length > 0;

    preview.push({
      row: rowNum,
      symbol, date, type, quantity: qty, price, currency: ccy, name, notes,
      // Conflict info
      conflict: hasConflict,
      conflictIds: conflicts.map(c => c.id),
      conflictRows: conflicts.map(c => ({
        id: c.id, symbol:c.symbol, date:c.date, type:c.type,
        quantity:c.quantity, price:c.price, currency:c.currency,
        name:c.name, notes:c.notes,
      })),
      // Default resolution for conflicting rows
      resolution: hasConflict ? 'keep_existing' : 'import', // import|keep_existing|overwrite|add_new
    });
  });

  res.json({
    preview,
    skipped,
    existingCount: existing.length,
    conflictCount: preview.filter(r => r.conflict).length,
    newCount: preview.filter(r => !r.conflict).length,
    portfolio: { id: port.id, name: port.name },
  });
});


// POST /api/portfolios/:id/import/selective  — import with conflict resolutions
// Body JSON: { rows: [{ symbol, date, type, quantity, price, currency, name, notes, resolution, conflictIds }] }
app.post('/api/portfolios/:id/import/selective', async (req, res) => {
  if (!getUserId(req)) return err(res, 401, 'Not logged in');
  const pid = req.params.id;
  const port = db.prepare('SELECT * FROM portfolios WHERE id=? AND user_id=?')
                  .get(pid, getUserId(req));
  if (!port) return err(res, 404, 'Portfolio not found');

  const { rows } = req.body;
  if (!Array.isArray(rows) || !rows.length) return err(res, 400, 'rows array required');

  const insertTx = db.prepare(`
    INSERT INTO transactions (portfolio_id, symbol, name, quantity, price, price_usd, date, type, currency, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const deleteTx = db.prepare('DELETE FROM transactions WHERE id=? AND portfolio_id=?');
  const fxCache = {};

  const getUSD = async (price, currency, date) => {
    if (!price || currency === 'USD') return price;
    const cacheKey = `hist_${date}_${currency}_USD`;
    if (fxCache[cacheKey]) return price * fxCache[cacheKey];
    const cached = db.prepare('SELECT rate FROM fx_cache WHERE pair=?').get(cacheKey);
    if (cached) { fxCache[cacheKey] = cached.rate; return price * cached.rate; }
    try {
      const fxRes = await fetch(`https://api.frankfurter.app/${date}?from=${currency}&to=USD`);
      if (fxRes.ok) {
        const fxData = await fxRes.json();
        const rate = fxData.rates?.USD;
        if (rate) {
          db.prepare('INSERT OR REPLACE INTO fx_cache (pair, rate, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(cacheKey, rate);
          fxCache[cacheKey] = rate;
          return price * rate;
        }
      }
    } catch(e) {}
    return price; // fallback
  };

  let imported = 0, overwritten = 0, skipped = 0;
  const errors = [];

  for (const r of rows) {
    const { symbol, date, type, quantity, price, currency, name, notes, resolution, conflictIds } = r;
    try {
      if (resolution === 'keep_existing' || resolution === 'skip') {
        skipped++; continue;
      }
      const priceUSD = price ? await getUSD(price, currency || 'USD', date) : null;
      const ccy = currency || 'USD';

      if (resolution === 'overwrite') {
        // Delete existing conflicting rows first
        if (conflictIds && conflictIds.length) {
          db.transaction(() => {
            for (const id of conflictIds) deleteTx.run(id, pid);
          })();
          overwritten += conflictIds.length;
        }
        // Insert new
        insertTx.run(pid, symbol, name||null, quantity, price||0, priceUSD||price||0, date, type, ccy, notes||null);
        imported++;
      } else if (resolution === 'add_new' || resolution === 'import') {
        // Insert without touching existing
        insertTx.run(pid, symbol, name||null, quantity, price||0, priceUSD||price||0, date, type, ccy, notes||null);
        imported++;
      }
    } catch(e) {
      errors.push({ symbol, date, reason: e.message });
    }
  }

  log.info(`Selective import into portfolio ${pid}: ${imported} imported, ${overwritten} overwritten, ${skipped} skipped`);
  res.json({ imported, overwritten, skipped, errors, portfolio: { id: port.id, name: port.name } });
});

app.post('/api/portfolios/:id/import', upload.single('file'), async (req, res) => {
  if (!getUserId(req)) return err(res, 401, 'Not logged in');
  const pid = req.params.id;
  const port = db.prepare('SELECT * FROM portfolios WHERE id=? AND user_id=?')
                  .get(pid, getUserId(req));
  if (!port) return err(res, 404, 'Portfolio not found');
  if (!req.file) return err(res, 400, 'No file uploaded');

  const isCSV = req.file.originalname.toLowerCase().endsWith('.csv') ||
                req.file.mimetype === 'text/csv' ||
                req.file.mimetype === 'application/csv';

  // ── Parse input into uniform { col, rows_raw } structure ─────────────────
  let col = {};      // column name → 0-based index
  let rawRows = [];  // array of string arrays (one per data row)

  if (isCSV) {
    // Parse CSV (RFC 4180, UTF-8 with optional BOM)
    let text = req.file.buffer.toString('utf-8').replace(/^\uFEFF/, ''); // strip BOM
    const lines = text.split(/\r?\n/).filter(l => l.trim());
    if (!lines.length) return err(res, 400, 'CSV file is empty');

    // Parse one CSV line handling quoted fields
    const parseCSVLine = (line) => {
      const fields = [];
      let cur = '', inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQ) {
          if (ch === '"' && line[i+1] === '"') { cur += '"'; i++; }
          else if (ch === '"') inQ = false;
          else cur += ch;
        } else {
          if (ch === '"') inQ = true;
          else if (ch === ',') { fields.push(cur); cur = ''; }
          else cur += ch;
        }
      }
      fields.push(cur);
      return fields.map(f => f.trim());
    };

    // Find header row
    let headerIdx = -1;
    for (let i = 0; i < Math.min(lines.length, 5); i++) {
      const f = parseCSVLine(lines[i]).map(v => v.toLowerCase());
      if (f.includes('date') && f.includes('symbol') && f.includes('type')) {
        headerIdx = i;
        f.forEach((h, idx) => { if (h) col[h] = idx; });
        break;
      }
    }
    if (headerIdx === -1) return err(res, 400, 'Could not find header row in CSV (needs: date, symbol, type, quantity)');

    for (let i = headerIdx + 1; i < lines.length; i++) {
      rawRows.push(parseCSVLine(lines[i]));
    }
  } else {
    // Parse XLSX
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(req.file.buffer);
    } catch(e) {
      return err(res, 400, 'Could not read Excel file: ' + e.message);
    }

    const ws = wb.getWorksheet('Transactions') || wb.worksheets[0];
    if (!ws) return err(res, 400, 'No worksheet found in file');

    let headerRowNum = 0;
    let headerArr = null;
    ws.eachRow((row, rowNum) => {
      if (headerArr) return;
      const vals = row.values.map(v => String(v||'').toLowerCase().trim());
      if (vals.includes('date') && vals.includes('symbol') && vals.includes('type')) {
        headerArr = vals; headerRowNum = rowNum;
      }
    });
    if (!headerArr) return err(res, 400, 'Could not find header row (needs: date, symbol, type, quantity)');
    headerArr.forEach((h, i) => { if (h) col[h] = i; });

    ws.eachRow((row, rowNum) => {
      if (rowNum <= headerRowNum) return;
      // Convert XLSX row to string array (1-based to 0-based)
      const maxIdx = Math.max(...Object.values(col));
      const arr = [];
      for (let i = 0; i <= maxIdx + 1; i++) {
        const v = row.getCell(i+1).value;
        if (v instanceof Date) arr.push(v.toISOString().slice(0,10));
        else arr.push(v === null || v === undefined ? '' : String(v).trim());
      }
      rawRows.push(arr);
    });
  }

  // ── Unified row processing ────────────────────────────────────────────────
  const getField = (arr, field) => {
    const idx = col[field];
    if (idx === undefined || idx >= arr.length) return '';
    return (arr[idx] || '').trim();
  };

  // price and currency are now OPTIONAL — looked up from Yahoo if missing
  const REQUIRED = ['date','type','symbol','quantity'];
  const missing = REQUIRED.filter(f => col[f] === undefined);
  if (missing.length) return err(res, 400, `Missing required columns: ${missing.join(', ')}`);

  const VALID_TYPES = new Set(['BUY','SELL']);
  const VALID_CCY   = new Set(['USD','EUR','CHF','GBP']);
  const DATE_RE     = /^\d{4}-\d{2}-\d{2}$/;
  const EXAMPLE_DATES = new Set(['2024-01-15','2024-02-20','2024-03-10']);
  const EXAMPLE_SYMS  = new Set(['AAPL','SAP.DE']);

  const rows = [], skipped = [];

  rawRows.forEach((arr, idx) => {
    const rowNum = idx + 1;
    const date     = getField(arr, 'date');
    const type     = getField(arr, 'type').toUpperCase();
    const symbol   = getField(arr, 'symbol').toUpperCase();
    const quantity = parseFloat(getField(arr, 'quantity'));
    const priceRaw = getField(arr, 'price');
    const ccy      = getField(arr, 'currency').toUpperCase();
    const name     = getField(arr, 'name') || null;
    const priceUsd = parseFloat(getField(arr, 'price_usd')) || 0;
    const notes    = getField(arr, 'notes') || null;

    if (!date && !symbol) return; // blank row

    // Skip example rows
    if (EXAMPLE_SYMS.has(symbol) && EXAMPLE_DATES.has(date)) {
      skipped.push({ row:rowNum, reason:'example row skipped' }); return;
    }

    const errors = [];
    if (!DATE_RE.test(date))              errors.push(`invalid date "${date}" — use YYYY-MM-DD`);
    if (!VALID_TYPES.has(type))           errors.push(`type must be BUY or SELL`);
    if (!symbol)                          errors.push('symbol is empty');
    if (isNaN(quantity) || quantity <= 0) errors.push(`quantity must be > 0`);
    if (ccy && !VALID_CCY.has(ccy))       errors.push(`currency must be USD/EUR/CHF/GBP, got "${ccy}"`);

    if (errors.length) { skipped.push({ row:rowNum, symbol, reason: errors.join('; ') }); return; }

    const price = priceRaw ? parseFloat(priceRaw) : null;
    rows.push({
      date, type, symbol, name, quantity,
      price:    (price > 0) ? price : null,    // null = needs Yahoo lookup
      currency: ccy || null,                    // null = needs Yahoo lookup
      price_usd: priceUsd,
      notes,
      _row: rowNum,
    });
  });

  if (!rows.length) {
    return res.status(400).json({
      error: 'No valid rows found',
      skipped,
      hint: skipped.length ? 'Check the skipped rows for validation errors' : 'File appears empty',
    });
  }
  if (rows.length > 500) return err(res, 400, `Too many rows (${rows.length}). Maximum is 500.`);

  // ── Phase 1: Yahoo price lookup for rows missing price or currency ────────
  const needLookup = rows.filter(r => !r.price || !r.currency);
  const lookupCache = {}; // "SYMBOL|date" → { price, currency }
  const lookupFailed = [];

  for (const r of needLookup) {
    const k = `${r.symbol}|${r.date}`;
    if (!lookupCache[k]) {
      const result = await lookupPriceForImport(r.symbol, r.date);
      lookupCache[k] = result; // may be null
    }
    const lu = lookupCache[k];
    if (lu) {
      if (!r.price)    r.price    = lu.price;
      if (!r.currency) r.currency = lu.currency;
      if (lu.splitMultiplier && lu.splitMultiplier !== 1) {
        r._splitMultiplier = lu.splitMultiplier;
      }
    } else {
      lookupFailed.push({ row: r._row, symbol: r.symbol,
        reason: `Could not look up price for ${r.symbol} on ${r.date}` });
    }
  }

  // Remove rows where lookup failed
  const validRows = rows.filter(r => r.price > 0 && r.currency);
  lookupFailed.forEach(f => skipped.push(f));

  if (!validRows.length) {
    return res.status(400).json({
      error: 'No rows could be imported — price lookup failed for all rows',
      skipped: [...skipped, ...lookupFailed],
    });
  }

  // ── Phase 2: FX conversion to USD for non-USD rows ───────────────────────
  const fxCache = {};
  for (const r of validRows) {
    if (r.currency === 'USD') { if (!r.price_usd) r.price_usd = r.price; continue; }
    if (r.price_usd > 0) continue;
    const cacheKey = `hist_${r.date}_${r.currency}_USD`;
    const tryCache = fxCache[cacheKey] ?? db.prepare('SELECT rate FROM fx_cache WHERE pair=?').get(cacheKey)?.rate;
    if (tryCache) { r.price_usd = r.price * tryCache; fxCache[cacheKey] = tryCache; continue; }
    try {
      const fxRes = await fetch(`https://api.frankfurter.app/${r.date}?from=${r.currency}&to=USD`);
      if (fxRes.ok) {
        const fxData = await fxRes.json();
        const rate = fxData.rates?.USD;
        if (rate) {
          r.price_usd = r.price * rate;
          fxCache[cacheKey] = rate;
          db.prepare('INSERT OR REPLACE INTO fx_cache (pair, rate, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)')
            .run(cacheKey, rate);
        }
      }
    } catch(e) { log.warn('FX lookup failed during import:', r.date, r.currency); }
    if (!r.price_usd) r.price_usd = r.price; // fallback: use local price
  }

  // ── Phase 3: Insert ───────────────────────────────────────────────────────
  const inserted = [];
  const insertTx = db.prepare(`
    INSERT INTO transactions (portfolio_id, symbol, name, quantity, price, price_usd, date, type, currency, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMany = db.transaction((rows) => {
    for (const r of rows) {
      const result = insertTx.run(pid, r.symbol, r.name, r.quantity, r.price,
        r.price_usd || r.price, r.date, r.type, r.currency, r.notes);
      inserted.push({ id: result.lastInsertRowid, symbol: r.symbol, date: r.date });
    }
  });

  try {
    insertMany(validRows);
  } catch(e) {
    return err(res, 500, 'Database error during import: ' + e.message);
  }

  const priceLookedUp  = needLookup.filter(r => validRows.includes(r)).length;
  const splitAdjusted  = validRows.filter(r => r._splitMultiplier && r._splitMultiplier !== 1).length;
  log.info(`Import: ${inserted.length} rows into portfolio ${pid} (${port.name}), ${priceLookedUp} prices from Yahoo, ${splitAdjusted} split-adjusted`);
  res.json({
    imported: inserted.length,
    skipped:  skipped.length,
    skippedRows: skipped,
    priceLookedUp,
    splitAdjusted,
    portfolio: { id: port.id, name: port.name },
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// ANALYTICS ENDPOINTS
// ══════════════════════════════════════════════════════════════════════════════

// POST /api/quotes/history-multi  — fetch daily close series for correlation / monte carlo
// Body: { symbols: ["AAPL","MSFT",...], range: "2y"|"1y" }
// Returns: { results: { SYM: [[date, close], …] }, currencies: { SYM: "USD" } }
app.post('/api/quotes/history-multi', async (req, res) => {
  const { symbols = [], range = '2y' } = req.body;
  if (!Array.isArray(symbols) || !symbols.length) return err(res, 400, 'symbols required');
  const uniq = [...new Set(symbols.map(s => s.toUpperCase()))].slice(0, 40);
  const CACHE_TTL = 240; // 4 hours
  const results = {}, currencies = {};
  const put = (sym, { series, currency }) => { results[sym] = series; if (currency) currencies[sym] = currency; };

  await Promise.all(uniq.map(async sym => {
    const cacheKey = `histc_${range}_${sym}`;
    try {
      const cached = db.prepare(
        `SELECT data, updated_at FROM quotes_cache WHERE symbol=?
         AND datetime(updated_at) > datetime('now', '-${CACHE_TTL} minutes')`
      ).get(cacheKey);
      if (cached) { put(sym, JSON.parse(cached.data)); return; }

      const data = await fetchYahoo(sym, range, '1d');
      const r    = data.chart?.result?.[0];
      if (!r) { results[sym] = null; return; }
      const ts     = r.timestamp ?? [];
      const closes = r.indicators?.quote?.[0]?.close ?? [];
      // Build compact [date, close] array
      const series = ts.map((t, i) => [
        new Date(t * 1000).toISOString().slice(0, 10),
        closes[i]
      ]).filter(([, v]) => v != null);

      db.prepare(`INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'hist', CURRENT_TIMESTAMP)`)
        .run(cacheKey, JSON.stringify({ series, currency: r.meta?.currency ?? null }));
      put(sym, { series, currency: r.meta?.currency });
    } catch(e) {
      results[sym] = null;
    }
  }));

  res.json({ results, currencies });
});

// POST /api/quotes/history-multi-intraday  — minute-level prices for today
// Body: { symbols: ["AAPL",...] }
// Returns: { results: { SYM: [["YYYY-MM-DDTHH:MM", price], ...] } }
app.post('/api/quotes/history-multi-intraday', async (req, res) => {
  const { symbols = [] } = req.body;
  if (!Array.isArray(symbols) || !symbols.length) return err(res, 400, 'symbols required');
  const uniq = [...new Set(symbols.map(s => s.toUpperCase()))].slice(0, 40);
  const CACHE_TTL = 5; // 5 minutes
  const results = {};

  await Promise.all(uniq.map(async sym => {
    const cacheKey = `intraday1m_${sym}`;
    try {
      const cached = db.prepare(
        `SELECT data, updated_at FROM quotes_cache WHERE symbol=?
         AND datetime(updated_at) > datetime('now', '-${CACHE_TTL} minutes')`
      ).get(cacheKey);
      if (cached) { results[sym] = JSON.parse(cached.data); return; }

      const data = await fetchYahoo(sym, '1d', '1m');
      const r    = data.chart?.result?.[0];
      if (!r) { results[sym] = null; return; }
      const ts     = r.timestamp ?? [];
      const closes = r.indicators?.quote?.[0]?.close ?? [];
      const tz     = r.meta?.exchangeTimezoneName ?? 'America/New_York';
      const series = ts.map((t, i) => {
        if (closes[i] == null) return null;
        const dtStr = new Date(t * 1000)
          .toLocaleString('sv-SE', { timeZone: tz })
          .replace(' ', 'T').slice(0, 16); // "YYYY-MM-DDTHH:MM"
        return [dtStr, closes[i]];
      }).filter(Boolean);

      db.prepare(`INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'intraday1m', CURRENT_TIMESTAMP)`)
        .run(cacheKey, JSON.stringify(series));
      results[sym] = series;
    } catch(e) {
      results[sym] = null;
    }
  }));

  res.json({ results });
});

// POST /api/quotes/dividends-multi  — historical dividend events per symbol
// Body: { symbols: ["AAPL","VT",...], range: "2y"|"1y"|... }
// Returns: { results: { SYM: [{date, amount}, ...], ... } }
app.post('/api/quotes/dividends-multi', async (req, res) => {
  const { symbols = [], range = '2y' } = req.body;
  if (!Array.isArray(symbols) || !symbols.length) return err(res, 400, 'symbols required');
  const uniq = [...new Set(symbols.map(s => s.toUpperCase()))].slice(0, 40);
  const CACHE_TTL_H = 24; // 24 hours — dividends change rarely
  const results = {};

  await Promise.allSettled(uniq.map(async sym => {
    const cacheKey = `divhist_${range}_${sym}`;
    try {
      const cached = db.prepare(
        `SELECT data, updated_at FROM quotes_cache WHERE symbol=?
         AND datetime(updated_at) > datetime('now', '-${CACHE_TTL_H * 60} minutes')`
      ).get(cacheKey);
      if (cached) { results[sym] = JSON.parse(cached.data); return; }

      const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}` +
                  `?interval=1d&range=${range}&events=dividends&includePrePost=false`;
      const r = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
                   'Accept': 'application/json', 'Referer': 'https://finance.yahoo.com' },
      });
      if (!r.ok) { results[sym] = []; return; }
      const data       = await r.json();
      const result     = data.chart?.result?.[0];
      const divEvents  = result?.events?.dividends ?? {};
      const divs = Object.values(divEvents)
        .map(d => ({
          date:   new Date(d.date * 1000).toISOString().slice(0, 10),
          amount: d.amount,
        }))
        .sort((a, b) => a.date.localeCompare(b.date));

      db.prepare("INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'divhist', CURRENT_TIMESTAMP)")
        .run(cacheKey, JSON.stringify(divs));
      results[sym] = divs;
    } catch(e) {
      results[sym] = [];
    }
  }));

  res.json({ results });
});

// ── Helper: resolve ISIN for a ticker ────────────────────────────────────────
// Returns the ISIN string if a user has previously stored one, otherwise null.
// No network auto-resolve: no free public API reliably maps ticker → ISIN.
// Users enter ISINs manually via the AddTxModal; they are cached in symbol_isin
// with source='user' and propagated here on subsequent lookups.
function resolveIsin(symbol) {
  const sym = symbol.toUpperCase();
  const cached = db.prepare('SELECT isin FROM symbol_isin WHERE symbol=?').get(sym);
  return cached?.isin ?? null;
}

// GET /api/quotes/isin/:symbol — look up stored ISIN for a ticker (cache-only)
app.get('/api/quotes/isin/:symbol', (req, res) => {
  const sym = req.params.symbol.toUpperCase().trim();
  if (!sym) return err(res, 400, 'symbol required');
  const isin = resolveIsin(sym);
  res.json({ symbol: sym, isin });
});

// GET /api/quotes/symbols-for-isin/:isin — return all Yahoo symbols for an ISIN with live prices
app.get('/api/quotes/symbols-for-isin/:isin', async (req, res) => {
  const isin = req.params.isin.toUpperCase().trim();
  if (!/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin)) return err(res, 400, 'Invalid ISIN format');
  try {
    const url = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(isin)}&quotesCount=15&newsCount=0&listsCount=0`;
    const resp = await fetch(url, { headers: { 'User-Agent': nextUA(), 'Accept': 'application/json' }, timeout: 8000 });
    if (!resp.ok) throw new Error(`Yahoo search HTTP ${resp.status}`);
    const json = await resp.json();

    const raw = (json.quotes || []).filter(q => q.symbol && !['OPTION', 'FUTURE'].includes(q.quoteType));

    // Fetch live prices in parallel (best-effort — missing price is ok)
    const candidates = (await Promise.all(
      raw.slice(0, 10).map(async q => {
        try {
          const quote = await yahooFinance.quote(q.symbol, {}, { validateResult: false });
          return {
            symbol:   q.symbol,
            name:     q.shortname || q.longname || q.symbol,
            exchange: q.exchange  || '',
            exchDisp: q.exchDisp  || q.exchange || '',
            price:    quote.regularMarketPrice ?? null,
            currency: quote.currency ?? '',
          };
        } catch {
          return {
            symbol:   q.symbol,
            name:     q.shortname || q.longname || q.symbol,
            exchange: q.exchange  || '',
            exchDisp: q.exchDisp  || q.exchange || '',
            price:    null,
            currency: '',
          };
        }
      })
    )).filter(Boolean);

    res.json({ isin, candidates });
  } catch(e) {
    err(res, 502, `ISIN symbol lookup failed: ${e.message}`);
  }
});

// ── Helper: Frankfurter FX time-series ──────────────────────────────────────
// Returns { "YYYY-MM-DD": rate, ... } for the full range from startDate to today.
// Stored in quotes_cache (needs a JSON blob, not just a single rate).
async function fetchFxSeries(fromCcy, toCcy, startDate) {
  if (fromCcy === toCcy) return {};
  const cacheKey = `fxseries_${fromCcy}_${toCcy}_${startDate}`;
  const cached = db.prepare('SELECT data FROM quotes_cache WHERE symbol=?').get(cacheKey);
  if (cached) return JSON.parse(cached.data);

  const url = `https://api.frankfurter.app/${startDate}..?from=${fromCcy}&to=${toCcy}`;
  const resp = await fetch(url, { headers: { 'User-Agent': nextUA(), 'Accept': 'application/json' } });
  if (!resp.ok) throw new Error(`Frankfurter series HTTP ${resp.status}`);
  const json = await resp.json();
  const result = {};
  for (const [d, pairs] of Object.entries(json.rates ?? {})) {
    result[d] = pairs[toCcy] ?? null;
  }
  db.prepare(`INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at)
              VALUES (?, ?, 'fxseries', CURRENT_TIMESTAMP)`)
    .run(cacheKey, JSON.stringify(result));
  return result;
}

// POST /api/quotes/historic-course
// Find the earliest date a stock traded at (or near) a given target price.
// Body: { symbol, targetPrice, currency }
// Returns: { found, date, matchedPrice, tolerancePct, splits, history, ... }
app.post('/api/quotes/historic-course', async (req, res) => {
  const { symbol: rawSym, targetPrice: rawPrice, currency = 'USD' } = req.body;
  if (!rawSym) return err(res, 400, 'symbol required');
  const symbol      = rawSym.toUpperCase().trim();
  const targetPrice = parseFloat(rawPrice);
  if (!targetPrice || targetPrice <= 0) return err(res, 400, 'targetPrice must be a positive number');
  const ccy = (currency || 'USD').toUpperCase();

  try {
    // 1. Fetch max history with splits (cached with smart TTL)
    const cacheKey = `historic_max_${symbol}`;
    const ttl = getQuoteTtlMin();
    let rawData;
    const cached = db.prepare(
      `SELECT data FROM quotes_cache WHERE symbol=?
       AND datetime(updated_at) > datetime('now', '-${ttl} minutes')`
    ).get(cacheKey);
    if (cached) {
      rawData = JSON.parse(cached.data);
    } else {
      rawData = await dedupFetch(`hc_max_${symbol}`, () => fetchYahoo(symbol, 'max', '1d', 'splits'));
      db.prepare(`INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at)
                  VALUES (?, ?, 'yahoo', CURRENT_TIMESTAMP)`)
        .run(cacheKey, JSON.stringify(rawData));
    }

    const result = rawData?.chart?.result?.[0];
    if (!result) return err(res, 404, `No data found for "${symbol}"`);

    const { meta, timestamp = [], events = {} } = result;
    const adjcloseArr = result.indicators?.adjclose?.[0]?.adjclose ?? [];
    const stockCurrency = (meta?.currency || 'USD').toUpperCase();

    if (!timestamp.length) return err(res, 404, `No price history for "${symbol}"`);

    // 2. Build date array
    const dates     = timestamp.map(ts => new Date(ts * 1000).toISOString().slice(0, 10));
    const startDate = dates[0];

    // 3. FX series: one Frankfurter call covers the entire history window
    let fxSeries = {};
    if (ccy !== stockCurrency) {
      try {
        fxSeries = await fetchFxSeries(stockCurrency, ccy, startDate);
      } catch(fxErr) {
        log.warn(`FX series ${stockCurrency}→${ccy} failed: ${fxErr.message}. Falling back to current rate.`);
        // Fallback: apply current live rate uniformly (rough approximation)
        const liveRate = db.prepare('SELECT rate FROM fx_cache WHERE pair=?').get(ccy)?.rate;
        if (liveRate) for (const d of dates) fxSeries[d] = liveRate;
      }
    }

    // Get nearest available FX rate for a date (Frankfurter omits weekends / holidays)
    const getFxRate = (date) => {
      if (ccy === stockCurrency) return 1;
      if (fxSeries[date]) return fxSeries[date];
      const d = new Date(date);
      for (let i = 1; i <= 5; i++) {
        d.setDate(d.getDate() - 1);
        const ds = d.toISOString().slice(0, 10);
        if (fxSeries[ds]) return fxSeries[ds];
      }
      return 1;
    };

    // 4. Build price array with optional FX conversion
    const priceArray = [];
    for (let i = 0; i < timestamp.length; i++) {
      const adj = adjcloseArr[i];
      if (adj == null || adj === 0) continue;
      priceArray.push({ date: dates[i], price: adj * getFxRate(dates[i]) });
    }
    if (!priceArray.length) return err(res, 404, `No valid price data for "${symbol}"`);

    // 5. Search forward for earliest date within tolerance (2% → 5% → 10%)
    const TOLERANCES = [0.02, 0.05, 0.10];
    let foundIdx = -1;
    let usedTol  = 0;
    for (const tol of TOLERANCES) {
      for (let i = 0; i < priceArray.length; i++) {
        if (Math.abs(priceArray[i].price - targetPrice) / targetPrice <= tol) {
          foundIdx = i;
          usedTol  = tol;
          break;
        }
      }
      if (foundIdx >= 0) break;
    }

    // 6. No match → return closest
    if (foundIdx < 0) {
      let bestDelta = Infinity, bestIdx = 0;
      for (let i = 0; i < priceArray.length; i++) {
        const d = Math.abs(priceArray[i].price - targetPrice) / targetPrice;
        if (d < bestDelta) { bestDelta = d; bestIdx = i; }
      }
      return res.json({
        found: false,
        symbol, stockCurrency, targetCurrency: ccy, targetPrice,
        closest: {
          date:  priceArray[bestIdx].date,
          price: Math.round(priceArray[bestIdx].price * 100) / 100,
          delta: Math.round(bestDelta * 1000) / 10,
        },
      });
    }

    // 7. Collect splits from found date onwards
    const foundDate = priceArray[foundIdx].date;
    const splits = Object.values(events.splits ?? {})
      .map(s => ({
        date:        new Date(s.date * 1000).toISOString().slice(0, 10),
        numerator:   s.numerator,
        denominator: s.denominator,
        ratio:       `${s.numerator}:${s.denominator}`,
      }))
      .filter(s => s.date >= foundDate)
      .sort((a, b) => a.date.localeCompare(b.date));

    // 8. History from found date → today
    const history = priceArray.slice(foundIdx).map(p => [p.date, Math.round(p.price * 100) / 100]);

    res.json({
      found:         true,
      symbol,
      companyName:   meta.longName ?? meta.shortName ?? symbol,
      date:          foundDate,
      matchedPrice:  Math.round(priceArray[foundIdx].price * 100) / 100,
      targetPrice,
      tolerancePct:  Math.round(usedTol * 100),
      stockCurrency,
      targetCurrency: ccy,
      fxRateOnDate:  Math.round(getFxRate(foundDate) * 100000) / 100000,
      splits,
      history,
    });
  } catch(e) {
    log.error('historic-course error:', e.message);
    err(res, 502, e.message || 'Historic course lookup failed');
  }
});

// ── GET /api/instrument/:symbol — everything the instrument detail page shows ──
// Profile, key stats, short interest, analyst view, dividend calendar + 5y
// dividend history (quoteSummary + chart events), cached 6 h; news cached 30 min.
// Public like the other quote routes (the ETF Screener works without login).
const INSTRUMENT_TTL_MIN = 6 * 60;
const NEWS_TTL_MIN       = 30;
const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : null;
const isoDay = v => {
  const d = v instanceof Date ? v : (v ? new Date(v) : null);
  return d && !isNaN(d) && d.getFullYear() > 1990 ? d.toISOString().slice(0, 10) : null;
};

async function fetchInstrumentProfile(symbol) {
  const d = await yahooFinance.quoteSummary(symbol, { modules: [
    'price', 'summaryDetail', 'defaultKeyStatistics', 'calendarEvents',
    'assetProfile', 'financialData', 'recommendationTrend',
  ] }, { validateResult: false });
  const pr = d.price ?? {}, sd = d.summaryDetail ?? {}, ks = d.defaultKeyStatistics ?? {};
  const ce = d.calendarEvents ?? {}, ap = d.assetProfile ?? {}, fd = d.financialData ?? {};
  const trend = (d.recommendationTrend?.trend ?? []).find(t => t.period === '0m') ?? null;

  // Paid dividends: monthly chart with dividend events, 5 years
  let dividends = [];
  try {
    const raw = await fetchYahoo(symbol, '5y', '1mo', 'div');
    const ev  = raw.chart?.result?.[0]?.events?.dividends ?? {};
    dividends = Object.values(ev)
      .map(x => ({ date: isoDay(new Date(x.date * 1000)), amount: num(x.amount) }))
      .filter(x => x.date && x.amount != null)
      .sort((a, b) => b.date.localeCompare(a.date));
  } catch (e) { log.debug('instrument dividends:', symbol, e.message); }

  const sharesShort = num(ks.sharesShort), prior = num(ks.sharesShortPriorMonth);
  return {
    symbol,
    name:      pr.longName || pr.shortName || symbol,
    exchange:  pr.exchangeName ?? null,
    currency:  pr.currency ?? null,
    quoteType: pr.quoteType ?? null,
    profile: {
      sector: ap.sector ?? null, industry: ap.industry ?? null, country: ap.country ?? null,
      employees: num(ap.fullTimeEmployees), website: ap.website ?? null,
      summary: ap.longBusinessSummary ?? null,
    },
    stats: {
      marketCap: num(sd.marketCap ?? pr.marketCap), trailingPE: num(sd.trailingPE), forwardPE: num(sd.forwardPE),
      beta: num(sd.beta), low52: num(sd.fiftyTwoWeekLow), high52: num(sd.fiftyTwoWeekHigh),
      avgVolume: num(sd.averageVolume), priceToBook: num(ks.priceToBook),
      profitMargin: num(fd.profitMargins), revenueGrowth: num(fd.revenueGrowth),
    },
    short: {
      sharesShort, priorMonth: prior,
      changePct: sharesShort != null && prior ? (sharesShort - prior) / prior * 100 : null,
      pctFloat: num(ks.shortPercentOfFloat), daysToCover: num(ks.shortRatio),
      date: isoDay(ks.dateShortInterest),
    },
    analysts: {
      targetMean: num(fd.targetMeanPrice), targetLow: num(fd.targetLowPrice), targetHigh: num(fd.targetHighPrice),
      recommendation: fd.recommendationKey ?? null, count: num(fd.numberOfAnalystOpinions),
      trend: trend && { strongBuy: trend.strongBuy, buy: trend.buy, hold: trend.hold, sell: trend.sell, strongSell: trend.strongSell },
    },
    calendar: {
      earningsDate: isoDay(ce.earnings?.earningsDate?.[0]), epsEstimate: num(ce.earnings?.earningsAverage),
      exDividendDate: isoDay(ce.exDividendDate ?? sd.exDividendDate), dividendDate: isoDay(ce.dividendDate),
      dividendRate: num(sd.dividendRate), dividendYield: num(sd.dividendYield),
    },
    dividends,
  };
}

async function fetchInstrumentNews(symbol) {
  const r = await yahooFinance.search(symbol, { quotesCount: 0, newsCount: 12 }, { validateResult: false });
  return (r.news ?? [])
    .filter(n => /^https?:\/\//.test(n.link ?? ''))
    .map(n => ({ title: n.title, publisher: n.publisher ?? null, link: n.link,
                 time: isoDay(n.providerPublishTime) ? new Date(n.providerPublishTime).toISOString() : null }));
}

// Reads a JSON blob from quotes_cache if younger than ttlMin, otherwise refetches.
async function cachedJson(key, ttlMin, fetcher) {
  const row = db.prepare(`SELECT data FROM quotes_cache WHERE symbol=?
    AND datetime(updated_at) > datetime('now', '-${ttlMin} minutes')`).get(key);
  if (row) { cacheHits++; return JSON.parse(row.data); }
  cacheMisses++;
  const data = await dedupFetch(key, fetcher);
  db.prepare("INSERT OR REPLACE INTO quotes_cache (symbol, data, source, updated_at) VALUES (?, ?, 'yahoo_instrument', CURRENT_TIMESTAMP)")
    .run(key, JSON.stringify(data));
  return data;
}

app.get('/api/instrument/:symbol', async (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  if (!/^[A-Z0-9.^=\-]{1,20}$/.test(symbol)) return err(res, 400, 'invalid symbol');
  try {
    const [info, news] = await Promise.all([
      cachedJson(`inst_${symbol}`, INSTRUMENT_TTL_MIN, () => fetchInstrumentProfile(symbol)),
      cachedJson(`news_${symbol}`, NEWS_TTL_MIN, () => fetchInstrumentNews(symbol)).catch(() => []),
    ]);
    res.json({ ...info, news });
  } catch (e) {
    log.warn('instrument error:', symbol, e.message);
    err(res, 502, e.message || 'Instrument lookup failed');
  }
});

// POST /api/instruments/summary — what the overview needs to know about all positions at once
// Body: { symbols: [...] }
// Returns: { results: { SYM: { name, quoteType, currency, sector, country, target, earningsDate,
//   exDividendDate, dividends, news, sectors, holdings } | null }, pending: [SYM, …] }
// `sectors` and `holdings` (weights in %) are filled for funds only. Uses the caches of the detail
// page. After SUMMARY_WAIT_MS it answers with what is there; the rest keeps loading into the
// cache, is listed in `pending`, and the client asks again.
const FUND_TTL_MIN    = 24 * 60;
const SUMMARY_WAIT_MS = 15000;     // nginx cuts /api/ off after 30 s
const SUMMARY_WORKERS = 5;         // a burst of 40 symbols makes Yahoo answer with 429

async function fetchFundContents(symbol) {
  const d = await yahooFinance.quoteSummary(symbol, { modules: ['topHoldings'] }, { validateResult: false });
  const pct = v => { const n = num(v?.raw ?? v); return n == null ? null : Math.round(n * 10000) / 100; };
  const top = d.topHoldings ?? {};
  return {
    sectors:  (top.sectorWeightings ?? []).flatMap(o => Object.entries(o)).map(([sector, v]) => ({ sector, weight: pct(v) })).filter(x => x.weight > 0),
    holdings: (top.holdings ?? []).map(h => ({ symbol: h.symbol, name: h.holdingName ?? null, weight: pct(h.holdingPercent) }))
      .filter(h => h.symbol && h.weight > 0),
  };
}

async function instrumentSummary(symbol) {
  const [info, news] = await Promise.all([
    cachedJson(`inst_${symbol}`, INSTRUMENT_TTL_MIN, () => fetchInstrumentProfile(symbol)),
    cachedJson(`news_${symbol}`, NEWS_TTL_MIN, () => fetchInstrumentNews(symbol)).catch(() => []),
  ]);
  const fund = ['ETF', 'MUTUALFUND'].includes(info.quoteType)
    ? await cachedJson(`fund_${symbol}`, FUND_TTL_MIN, () => fetchFundContents(symbol)).catch(() => null) : null;
  return {
    name: info.name, quoteType: info.quoteType, currency: info.currency,
    sector: info.profile?.sector ?? null, country: info.profile?.country ?? null,
    target: info.analysts?.targetMean ?? null, targetCount: info.analysts?.count ?? null,
    earningsDate: info.calendar?.earningsDate ?? null, exDividendDate: info.calendar?.exDividendDate ?? null,
    dividends: info.dividends ?? [], news: news.slice(0, 5),
    sectors: fund?.sectors ?? [], holdings: fund?.holdings ?? [],
  };
}

app.post('/api/instruments/summary', async (req, res) => {
  const { symbols } = req.body ?? {};
  if (!Array.isArray(symbols) || !symbols.length) return err(res, 400, 'symbols required');
  const wanted = [...new Set(symbols.map(s => String(s).toUpperCase()))].filter(s => /^[A-Z0-9.^=\-]{1,20}$/.test(s)).slice(0, 60);
  const results = {}, queue = [...wanted];
  const work = async () => {
    for (let s; (s = queue.shift());) {
      results[s] = await instrumentSummary(s).catch(e => { log.debug('summary:', s, e.message); return null; });
    }
  };
  let timer;
  await Promise.race([
    Promise.all(Array.from({ length: SUMMARY_WORKERS }, work)),
    new Promise(done => { timer = setTimeout(done, SUMMARY_WAIT_MS); }),
  ]);
  clearTimeout(timer);
  res.json({ results: { ...results }, pending: wanted.filter(s => !(s in results)) });
});

// GET/PUT /api/users/:id/detail-views   — saved layouts of the instrument detail page (one set for
//   all instruments). Shape: { views: { name: layout[] }, active, current }
// GET/PUT /api/users/:id/overview-views — saved arrangements of the start page, shape see useOverviewViews()
for (const [route, key] of [['detail-views', 'detail_views'], ['overview-views', 'overview_views']]) {
  app.get(`/api/users/:id/${route}`, requireSelf, (req, res) => {
    const row = db.prepare('SELECT value FROM user_kv WHERE user_id=? AND key=?').get(req.params.id, key);
    res.json(row ? JSON.parse(row.value) : {});
  });

  app.put(`/api/users/:id/${route}`, requireSelf, (req, res) => {
    const body = JSON.stringify(req.body ?? {});
    if (body.length > 50000) return err(res, 413, 'too large');
    db.prepare(`
      INSERT INTO user_kv (user_id, key, value, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    `).run(req.params.id, key, body);
    res.json({ ok: true });
  });
}

// GET/PUT /api/users/:id/rebalance-targets  — store per-user rebalance targets
app.get('/api/users/:id/rebalance-targets', requireSelf, (req, res) => {
  const userId = parseInt(req.params.id);
  if (!userId) return err(res, 400, 'invalid id');
  const row = db.prepare('SELECT value FROM user_kv WHERE user_id=? AND key=?').get(userId, 'rebalance_targets');
  res.json({ targets: row ? JSON.parse(row.value) : {} });
});

app.put('/api/users/:id/rebalance-targets', requireSelf, (req, res) => {
  const userId = parseInt(req.params.id);
  if (!userId) return err(res, 400, 'invalid id');
  const { targets } = req.body;
  if (!targets || typeof targets !== 'object') return err(res, 400, 'targets required');
  db.prepare(`
    INSERT INTO user_kv (user_id, key, value, updated_at) VALUES (?, 'rebalance_targets', ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
  `).run(userId, JSON.stringify(targets));
  res.json({ ok: true });
});

// Last in line: whatever a route throws ends as JSON instead of a stack trace or a dead process
app.use((e, req, res, next) => {
  log.error(`${req.method} ${req.path}:`, e.stack || e.message);
  if (res.headersSent) return next(e);
  const status = e.status >= 400 && e.status < 500 ? e.status : 500;
  err(res, status, status === 500 ? 'Internal server error' : e.message);
});
