// server/migrate.js — one-time migration from JSON files to PostgreSQL
//
// Usage:
//   DATABASE_URL=postgres://... node server/migrate.js
//
// The script is idempotent: accounts/squads that already exist in the
// database (matched by primary key) are skipped, not overwritten.
'use strict';

const fs   = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DATA_DIR      = path.join(__dirname, '..', 'data');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const SQUADS_FILE   = path.join(DATA_DIR, 'squads.json');

if (!process.env.DATABASE_URL) {
  console.error('[migrate] ERROR: DATABASE_URL environment variable is not set.');
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// ── Schema (same as db.js — safe to run again) ────────────────
async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      email          TEXT PRIMARY KEY,
      name           TEXT NOT NULL DEFAULT 'Player',
      profile        JSONB NOT NULL DEFAULT '{}',
      equipped       JSONB NOT NULL DEFAULT '{}',
      owned          JSONB NOT NULL DEFAULT '[]',
      coins          INTEGER NOT NULL DEFAULT 500,
      wins           INTEGER NOT NULL DEFAULT 0,
      losses         INTEGER NOT NULL DEFAULT 0,
      pk_kills       INTEGER NOT NULL DEFAULT 0,
      pk_deaths      INTEGER NOT NULL DEFAULT 0,
      vault_kills    INTEGER NOT NULL DEFAULT 0,
      squad_id       TEXT,
      created_at     BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT * 1000,
      last_seen      BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT * 1000,
      total_play_sec DOUBLE PRECISION NOT NULL DEFAULT 0
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS squads (
      id               TEXT PRIMARY KEY,
      name             TEXT NOT NULL,
      owner            TEXT NOT NULL,
      members          JSONB NOT NULL DEFAULT '[]',
      vault_hold_sec   DOUBLE PRECISION NOT NULL DEFAULT 0,
      vault_owned_since BIGINT,
      hat_unlocked     BOOLEAN NOT NULL DEFAULT FALSE,
      created_at       BIGINT NOT NULL DEFAULT EXTRACT(EPOCH FROM NOW())::BIGINT * 1000
    )
  `);
  console.log('[migrate] schema verified');
}

// ── Load JSON files ───────────────────────────────────────────
function loadJson(file, label) {
  if (!fs.existsSync(file)) {
    console.log(`[migrate] ${label} file not found — skipping (${file})`);
    return null;
  }
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) { console.log(`[migrate] ${label} file is empty — skipping`); return null; }
    const data = JSON.parse(raw);
    console.log(`[migrate] loaded ${label} from ${file}`);
    return data;
  } catch (err) {
    console.error(`[migrate] ERROR reading ${label}:`, err.message);
    return null;
  }
}

// ── Migrate accounts ──────────────────────────────────────────
async function migrateAccounts(accounts) {
  if (!accounts) return;
  const emails = Object.keys(accounts);
  console.log(`[migrate] migrating ${emails.length} account(s)…`);
  let inserted = 0, skipped = 0, errors = 0;

  for (const email of emails) {
    const a = accounts[email];
    try {
      const result = await pool.query(
        `INSERT INTO accounts
           (email, name, profile, equipped, owned, coins, wins, losses,
            pk_kills, pk_deaths, vault_kills, squad_id,
            created_at, last_seen, total_play_sec)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (email) DO NOTHING`,
        [
          email,
          a.name        || 'Player',
          JSON.stringify(a.profile  || {}),
          JSON.stringify(a.equipped || { gunSkin: null, head: null, body: null, cloak: null }),
          JSON.stringify(a.owned    || []),
          a.coins       ?? 500,
          a.wins        ?? 0,
          a.losses      ?? 0,
          a.pkKills     ?? 0,
          a.pkDeaths    ?? 0,
          a.vaultKills  ?? 0,
          a.squadId     || null,
          a.createdAt   || Date.now(),
          a.lastSeen    || Date.now(),
          a.totalPlaySec ?? 0,
        ]
      );
      if (result.rowCount > 0) { inserted++; }
      else                     { skipped++;  console.log(`  [skip] account already exists: ${email}`); }
    } catch (err) {
      errors++;
      console.error(`  [error] account ${email}:`, err.message);
    }
  }

  console.log(`[migrate] accounts — inserted: ${inserted}, skipped: ${skipped}, errors: ${errors}`);
}

// ── Migrate squads ────────────────────────────────────────────
async function migrateSquads(squads) {
  if (!squads) return;
  const ids = Object.keys(squads);
  console.log(`[migrate] migrating ${ids.length} squad(s)…`);
  let inserted = 0, skipped = 0, errors = 0;

  for (const id of ids) {
    const s = squads[id];
    try {
      const result = await pool.query(
        `INSERT INTO squads
           (id, name, owner, members, vault_hold_sec, vault_owned_since, hat_unlocked, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (id) DO NOTHING`,
        [
          id,
          s.name            || 'Squad',
          s.owner           || '',
          JSON.stringify(s.members || []),
          s.vaultHoldSec    ?? 0,
          s.vaultOwnedSince || null,
          s.hatUnlocked     ?? false,
          s.createdAt       || Date.now(),
        ]
      );
      if (result.rowCount > 0) { inserted++; }
      else                     { skipped++;  console.log(`  [skip] squad already exists: ${id} (${s.name})`); }
    } catch (err) {
      errors++;
      console.error(`  [error] squad ${id}:`, err.message);
    }
  }

  console.log(`[migrate] squads — inserted: ${inserted}, skipped: ${skipped}, errors: ${errors}`);
}

// ── Main ──────────────────────────────────────────────────────
async function main() {
  console.log('[migrate] starting migration…');
  console.log(`[migrate] database: ${process.env.DATABASE_URL.replace(/:\/\/.*@/, '://<credentials>@')}`);

  try {
    await ensureSchema();

    const accounts = loadJson(ACCOUNTS_FILE, 'accounts');
    const squads   = loadJson(SQUADS_FILE,   'squads');

    // Migrate squads first so that squad_id FK references are valid
    // (no FK constraint is enforced, but logical ordering is cleaner).
    await migrateSquads(squads);
    await migrateAccounts(accounts);

    console.log('[migrate] ✓ migration complete');
  } catch (err) {
    console.error('[migrate] FATAL:', err);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

main();
