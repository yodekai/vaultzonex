// server/db.js — PostgreSQL-backed store for accounts + squads
'use strict';
const { Pool } = require('pg');

// ── Connection pool ───────────────────────────────────────────
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

pool.on('error', (err) => {
  console.error('[db] idle client error', err);
});

// ── Schema init ───────────────────────────────────────────────
async function initSchema() {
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
  console.log('[db] schema ready');
}

// Run schema init immediately; the server will be ready before any
// socket events arrive because Node's event loop won't process them
// until the current tick (and the listen callback) completes.
initSchema().catch(err => {
  console.error('[db] FATAL: schema init failed', err);
  process.exit(1);
});

// ── Helpers ───────────────────────────────────────────────────
function _validEmail(e) {
  return typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length < 100;
}

/** Map a DB row to the account shape the rest of the code expects. */
function _rowToAccount(row) {
  if (!row) return null;
  return {
    email:        row.email,
    name:         row.name,
    profile:      row.profile,
    equipped:     row.equipped,
    owned:        row.owned,
    coins:        row.coins,
    wins:         row.wins,
    losses:       row.losses,
    pkKills:      row.pk_kills,
    pkDeaths:     row.pk_deaths,
    vaultKills:   row.vault_kills,
    squadId:      row.squad_id,
    createdAt:    Number(row.created_at),
    lastSeen:     Number(row.last_seen),
    totalPlaySec: row.total_play_sec,
  };
}

/** Map a DB row to the squad shape the rest of the code expects. */
function _rowToSquad(row) {
  if (!row) return null;
  return {
    id:              row.id,
    name:            row.name,
    owner:           row.owner,
    members:         row.members,
    vaultHoldSec:    row.vault_hold_sec,
    vaultOwnedSince: row.vault_owned_since ? Number(row.vault_owned_since) : null,
    hatUnlocked:     row.hat_unlocked,
    createdAt:       Number(row.created_at),
  };
}

// ── Account functions ─────────────────────────────────────────
function getOrCreateAccount(email, defaults) {
  if (!_validEmail(email)) return null;
  email = email.toLowerCase().trim();
  const profile = {
    bodyColor:   defaults.bodyColor   || '#4a6090',
    accentColor: defaults.accentColor || '#5aafff',
    headColor:   defaults.headColor   || '#e8c8a0',
    hairColor:   defaults.hairColor   || '#3a2a1a',
    bio:         defaults.bio         || '',
  };
  const equipped = { gunSkin: null, head: null, body: null, cloak: null };
  const now = Date.now();
  // INSERT … ON CONFLICT DO NOTHING, then SELECT to get the final row.
  return pool.query(
    `INSERT INTO accounts
       (email, name, profile, equipped, owned, coins, wins, losses,
        pk_kills, pk_deaths, vault_kills, squad_id, created_at, last_seen, total_play_sec)
     VALUES ($1,$2,$3,$4,$5,500,0,0,0,0,0,NULL,$6,$7,0)
     ON CONFLICT (email) DO NOTHING`,
    [email, String(defaults.name || 'Player').slice(0,16).replace(/[<>]/g,''),
     JSON.stringify(profile), JSON.stringify(equipped), '[]', now, now]
  ).then(() =>
    pool.query('SELECT * FROM accounts WHERE email=$1', [email])
  ).then(r => _rowToAccount(r.rows[0]));
}

function getAccount(email) {
  if (!_validEmail(email)) return null;
  email = email.toLowerCase().trim();
  return pool.query('SELECT * FROM accounts WHERE email=$1', [email])
    .then(r => _rowToAccount(r.rows[0] || null));
}

function saveAccount(email) {
  return pool.query(
    'UPDATE accounts SET last_seen=$1 WHERE email=$2',
    [Date.now(), email]
  ).catch(err => console.error('[db] saveAccount error', err));
}

function adjustCoins(email, delta) {
  return pool.query(
    `UPDATE accounts
     SET coins = GREATEST(0, coins + $1)
     WHERE email=$2
     RETURNING coins`,
    [delta, email]
  ).then(r => r.rows[0] ? r.rows[0].coins : false)
   .catch(err => { console.error('[db] adjustCoins error', err); return false; });
}

function updateProfile(email, patch) {
  // Build a safe patch object then merge into the JSONB column.
  const namePart    = patch.name !== undefined
    ? String(patch.name).slice(0,16).replace(/[<>]/g,'') : null;
  const bioPart     = patch.bio !== undefined
    ? String(patch.bio).slice(0,120).replace(/[<>]/g,'') : null;
  const colorFields = ['bodyColor','accentColor','headColor','hairColor'];
  const profilePatch = {};
  for (const f of colorFields) {
    if (patch[f] && /^#[0-9a-fA-F]{6}$/.test(patch[f])) profilePatch[f] = patch[f];
  }
  if (bioPart !== null) profilePatch.bio = bioPart;

  const updates = [];
  const vals    = [];
  let   idx     = 1;

  if (namePart) { updates.push(`name=${idx++}`); vals.push(namePart); }
  if (Object.keys(profilePatch).length) {
    updates.push(`profile = profile || ${idx++}::jsonb`);
    vals.push(JSON.stringify(profilePatch));
  }
  if (!updates.length) return Promise.resolve(false);
  vals.push(email);
  return pool.query(
    `UPDATE accounts SET ${updates.join(', ')} WHERE email=${idx} RETURNING email`,
    vals
  ).then(r => r.rowCount > 0)
   .catch(err => { console.error('[db] updateProfile error', err); return false; });
}

function purchaseItem(email, itemId, item) {
  if (item.unlockOnly) return Promise.resolve({ok:false, msg:'not for sale'});
  return pool.query('SELECT coins, owned FROM accounts WHERE email=$1', [email])
    .then(r => {
      if (!r.rows[0]) return {ok:false, msg:'no account'};
      const { coins, owned } = r.rows[0];
      if (owned.includes(itemId)) return {ok:false, msg:'already owned'};
      if (coins < item.price)     return {ok:false, msg:'not enough coins'};
      const newOwned = [...owned, itemId];
      return pool.query(
        `UPDATE accounts
         SET coins=coins-$1, owned=$2::jsonb
         WHERE email=$3 AND coins>=$1
         RETURNING coins, owned`,
        [item.price, JSON.stringify(newOwned), email]
      ).then(u => {
        if (!u.rows[0]) return {ok:false, msg:'not enough coins'};
        return {ok:true, coins:u.rows[0].coins, owned:u.rows[0].owned};
      });
    })
    .catch(err => { console.error('[db] purchaseItem error', err); return {ok:false, msg:'db error'}; });
}

function equipItem(email, itemId, slot) {
  if (!['gunSkin','head','body','cloak'].includes(slot)) return Promise.resolve(false);
  return pool.query('SELECT owned, equipped FROM accounts WHERE email=$1', [email])
    .then(r => {
      if (!r.rows[0]) return false;
      const { owned, equipped } = r.rows[0];
      if (itemId && !owned.includes(itemId)) return false;
      const newEquipped = { ...equipped, [slot]: itemId || null };
      return pool.query(
        'UPDATE accounts SET equipped=$1::jsonb WHERE email=$2 RETURNING email',
        [JSON.stringify(newEquipped), email]
      ).then(u => u.rowCount > 0);
    })
    .catch(err => { console.error('[db] equipItem error', err); return false; });
}

function unlockItem(email, itemId) {
  return pool.query(
    `UPDATE accounts
     SET owned = CASE WHEN owned @> $1::jsonb THEN owned
                      ELSE owned || $1::jsonb END
     WHERE email=$2
     RETURNING email`,
    [JSON.stringify([itemId]), email]
  ).then(r => r.rowCount > 0)
   .catch(err => { console.error('[db] unlockItem error', err); return false; });
}

const STAT_COLUMN_MAP = {
  wins: 'wins', losses: 'losses',
  pkKills: 'pk_kills', pkDeaths: 'pk_deaths',
  vaultKills: 'vault_kills', totalPlaySec: 'total_play_sec',
};

function incrementStat(email, key, n) {
  const col = STAT_COLUMN_MAP[key];
  if (!col) { console.warn('[db] incrementStat: unknown key', key); return Promise.resolve(); }
  return pool.query(
    `UPDATE accounts SET ${col}=${col}+$1 WHERE email=$2`,
    [n, email]
  ).catch(err => console.error('[db] incrementStat error', err));
}

// ── Squad functions ───────────────────────────────────────────
function createSquad(ownerEmail, name) {
  const safe = String(name||'').slice(0,16).replace(/[<>]/g,'').trim();
  if (!safe) return Promise.resolve({ok:false, msg:'name required'});
  return pool.query('SELECT squad_id FROM accounts WHERE email=$1', [ownerEmail])
    .then(r => {
      if (!r.rows[0])       return {ok:false, msg:'no account'};
      if (r.rows[0].squad_id) return {ok:false, msg:'already in a squad'};
      const id  = 'sq_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2,6);
      const now = Date.now();
      return pool.query(
        `INSERT INTO squads (id, name, owner, members, vault_hold_sec, vault_owned_since, hat_unlocked, created_at)
         VALUES ($1,$2,$3,$4,0,NULL,FALSE,$5)`,
        [id, safe, ownerEmail, JSON.stringify([ownerEmail]), now]
      ).then(() =>
        pool.query('UPDATE accounts SET squad_id=$1 WHERE email=$2', [id, ownerEmail])
      ).then(() =>
        pool.query('SELECT * FROM squads WHERE id=$1', [id])
      ).then(s => ({ok:true, squad: _rowToSquad(s.rows[0])}));
    })
    .catch(err => { console.error('[db] createSquad error', err); return {ok:false, msg:'db error'}; });
}

function joinSquad(email, squadId) {
  return pool.query('SELECT squad_id FROM accounts WHERE email=$1', [email])
    .then(r => {
      if (!r.rows[0])         return {ok:false, msg:'no account'};
      if (r.rows[0].squad_id) return {ok:false, msg:'already in a squad'};
      return pool.query('SELECT * FROM squads WHERE id=$1', [squadId]);
    })
    .then(r => {
      // If we already returned an error object, pass it through.
      if (r && r.ok === false) return r;
      if (!r.rows || !r.rows[0]) return {ok:false, msg:'squad not found'};
      const squad = _rowToSquad(r.rows[0]);
      if (squad.members.length >= 10) return {ok:false, msg:'squad full'};
      const newMembers = [...squad.members, email];
      return pool.query(
        `UPDATE squads SET members=$1::jsonb WHERE id=$2`,
        [JSON.stringify(newMembers), squadId]
      ).then(() =>
        pool.query('UPDATE accounts SET squad_id=$1 WHERE email=$2', [squadId, email])
      ).then(() => {
        squad.members = newMembers;
        return {ok:true, squad};
      });
    })
    .catch(err => { console.error('[db] joinSquad error', err); return {ok:false, msg:'db error'}; });
}

function leaveSquad(email) {
  return pool.query('SELECT squad_id FROM accounts WHERE email=$1', [email])
    .then(r => {
      if (!r.rows[0] || !r.rows[0].squad_id) return false;
      const squadId = r.rows[0].squad_id;
      return pool.query('SELECT * FROM squads WHERE id=$1', [squadId])
        .then(s => {
          const squad = _rowToSquad(s.rows[0]);
          const newMembers = squad ? squad.members.filter(m => m !== email) : [];
          const ops = [pool.query('UPDATE accounts SET squad_id=NULL WHERE email=$1', [email])];
          if (!squad) {
            // Squad already gone — nothing more to do.
          } else if (newMembers.length === 0) {
            ops.push(pool.query('DELETE FROM squads WHERE id=$1', [squadId]));
          } else {
            const newOwner = squad.owner === email ? newMembers[0] : squad.owner;
            ops.push(pool.query(
              'UPDATE squads SET members=$1::jsonb, owner=$2 WHERE id=$3',
              [JSON.stringify(newMembers), newOwner, squadId]
            ));
          }
          return Promise.all(ops).then(() => true);
        });
    })
    .catch(err => { console.error('[db] leaveSquad error', err); return false; });
}

function getSquad(squadId) {
  return pool.query('SELECT * FROM squads WHERE id=$1', [squadId])
    .then(r => _rowToSquad(r.rows[0] || null))
    .catch(err => { console.error('[db] getSquad error', err); return null; });
}

function getAllSquads() {
  return pool.query('SELECT * FROM squads')
    .then(r => r.rows.map(_rowToSquad))
    .catch(err => { console.error('[db] getAllSquads error', err); return []; });
}

// ── Vault hold-time tracking ──────────────────────────────────
/**
 * addVaultHoldTime — adds `seconds` to a squad's vault_hold_sec.
 * If the threshold is crossed, unlocks the hat for all members.
 * Returns a Promise.
 */
function addVaultHoldTime(squadId, seconds) {
  return pool.query(
    `UPDATE squads
     SET vault_hold_sec = vault_hold_sec + $1
     WHERE id=$2
     RETURNING vault_hold_sec, hat_unlocked, members`,
    [seconds, squadId]
  ).then(r => {
    if (!r.rows[0]) return;
    const { vault_hold_sec, hat_unlocked, members } = r.rows[0];
    if (!hat_unlocked && vault_hold_sec >= 300 * 3600) {
      return pool.query(
        'UPDATE squads SET hat_unlocked=TRUE WHERE id=$1', [squadId]
      ).then(() =>
        Promise.all(members.map(m => unlockItem(m, 'hat_vault')))
      );
    }
  }).catch(err => console.error('[db] addVaultHoldTime error', err));
}

/**
 * setVaultOwner — atomically flushes hold time for the current owner
 * and marks the new owner's vaultOwnedSince. Pass null to clear.
 */
function setVaultOwner(squadId) {
  // Fetch all squads that currently hold the vault.
  return pool.query('SELECT * FROM squads WHERE vault_owned_since IS NOT NULL')
    .then(r => {
      const flushOps = r.rows.map(row => {
        const sec = (Date.now() - Number(row.vault_owned_since)) / 1000;
        return pool.query(
          `UPDATE squads
           SET vault_hold_sec = vault_hold_sec + $1,
               vault_owned_since = NULL
           WHERE id=$2`,
          [sec, row.id]
        ).then(() => {
          // Check hat unlock threshold after flushing.
          const newHoldSec = row.vault_hold_sec + sec;
          if (!row.hat_unlocked && newHoldSec >= 300 * 3600) {
            return pool.query(
              'UPDATE squads SET hat_unlocked=TRUE WHERE id=$1', [row.id]
            ).then(() =>
              Promise.all(row.members.map(m => unlockItem(m, 'hat_vault')))
            );
          }
        });
      });
      return Promise.all(flushOps);
    })
    .then(() => {
      if (squadId) {
        return pool.query(
          'UPDATE squads SET vault_owned_since=$1 WHERE id=$2',
          [Date.now(), squadId]
        );
      }
    })
    .catch(err => console.error('[db] setVaultOwner error', err));
}

function getCurrentVaultOwner() {
  return pool.query('SELECT * FROM squads WHERE vault_owned_since IS NOT NULL LIMIT 1')
    .then(r => _rowToSquad(r.rows[0] || null))
    .catch(err => { console.error('[db] getCurrentVaultOwner error', err); return null; });
}

/**
 * flushVaultHoldTime — called periodically (and on shutdown) to
 * persist in-progress vault hold time so it survives a crash.
 */
function flushVaultHoldTime() {
  return pool.query('SELECT * FROM squads WHERE vault_owned_since IS NOT NULL')
    .then(r => {
      const ops = r.rows
        .filter(row => (Date.now() - Number(row.vault_owned_since)) / 1000 >= 30)
        .map(row => {
          const sec = (Date.now() - Number(row.vault_owned_since)) / 1000;
          return pool.query(
            `UPDATE squads
             SET vault_hold_sec = vault_hold_sec + $1,
                 vault_owned_since = $2
             WHERE id=$3`,
            [sec, Date.now(), row.id]
          ).then(() => {
            const newHoldSec = row.vault_hold_sec + sec;
            if (!row.hat_unlocked && newHoldSec >= 300 * 3600) {
              return pool.query(
                'UPDATE squads SET hat_unlocked=TRUE WHERE id=$1', [row.id]
              ).then(() =>
                Promise.all(row.members.map(m => unlockItem(m, 'hat_vault')))
              );
            }
          });
        });
      return Promise.all(ops);
    })
    .catch(err => console.error('[db] flushVaultHoldTime error', err));
}

module.exports = {
  getOrCreateAccount, getAccount, saveAccount,
  adjustCoins, updateProfile,
  purchaseItem, equipItem, unlockItem, incrementStat,
  createSquad, joinSquad, leaveSquad, getSquad, getAllSquads,
  setVaultOwner, getCurrentVaultOwner, addVaultHoldTime, flushVaultHoldTime,
};
