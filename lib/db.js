// Native Postgres data layer for the homelab deployment.
//
// PassLink is a tenant on the shared dbplatform Postgres (one database + role
// per app), so it talks SQL directly instead of going through Supabase's
// PostgREST. Enabled by setting DATABASE_URL; when unset every helper here is
// inert and the callers fall back to their Supabase/KV/file adapters.
//
// Reads and writes mirror the Supabase adapters exactly, including their
// best-effort contract: analytics and cache failures are swallowed so a
// logging problem can never break an actual bypass.

import pg from "pg";

const CONNECTION_STRING = process.env.DATABASE_URL || "";

export function pgEnabled() {
  return Boolean(CONNECTION_STRING);
}

let pool = null;

function getPool() {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: CONNECTION_STRING,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    // A pool-level error (server restart, network blip) must not take the
    // process down; pg re-establishes connections on the next query.
    pool.on("error", (err) => console.warn("[passlink-db] idle client error:", err.message));
  }
  return pool;
}

export async function query(text, params) {
  const res = await getPool().query(text, params);
  return res.rows;
}

export async function closePool() {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end().catch(() => {});
  }
}

// --- Key/value collections (passlink_kv) -------------------------------------
// Mirrors the Supabase single-table layout: (coll, id) primary key, jsonb data.

export async function kvList(coll) {
  const rows = await query(`SELECT data FROM passlink_kv WHERE coll = $1`, [coll]);
  return rows.map((r) => r.data).filter(Boolean);
}

export async function kvGet(coll, id) {
  const rows = await query(
    `SELECT data FROM passlink_kv WHERE coll = $1 AND id = $2 LIMIT 1`,
    [coll, String(id)],
  );
  return rows[0]?.data ?? null;
}

export async function kvHas(coll, id) {
  const rows = await query(
    `SELECT 1 FROM passlink_kv WHERE coll = $1 AND id = $2 LIMIT 1`,
    [coll, String(id)],
  );
  return rows.length > 0;
}

export async function kvPut(coll, id, data) {
  await query(
    `INSERT INTO passlink_kv (coll, id, data, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (coll, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
    [coll, String(id), JSON.stringify(data)],
  );
}

export async function kvDel(coll, id) {
  const rows = await query(
    `DELETE FROM passlink_kv WHERE coll = $1 AND id = $2 RETURNING id`,
    [coll, String(id)],
  );
  return rows.length > 0;
}

// --- Resolved-link cache (passlink_cache) ------------------------------------

// Returns a still-fresh row or null. Expiry is filtered in SQL so a stale row
// can never be served, and the hit counter is bumped in the same statement —
// unlike the PostgREST path, which needed a second round trip.
export async function cacheLookup(sourceUrl) {
  const rows = await query(
    `UPDATE passlink_cache
        SET hits = COALESCE(hits, 0) + 1
      WHERE source_url = $1 AND expires_at > now()
      RETURNING final_url, hops, elapsed_ms, handlers, hits, expires_at`,
    [sourceUrl],
  );
  return rows[0] ?? null;
}

export async function cacheStore({ sourceUrl, finalUrl, hops, elapsedMs, handlers, ttlDays }) {
  await query(
    `INSERT INTO passlink_cache
       (source_url, final_url, hops, elapsed_ms, handlers, hits, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, 1, now(), now() + ($6 || ' days')::interval)
     ON CONFLICT (source_url) DO UPDATE SET
       final_url  = EXCLUDED.final_url,
       hops       = EXCLUDED.hops,
       elapsed_ms = EXCLUDED.elapsed_ms,
       handlers   = EXCLUDED.handlers,
       expires_at = EXCLUDED.expires_at`,
    [sourceUrl, finalUrl, hops ?? 0, elapsedMs ?? 0, handlers || null, String(ttlDays)],
  );
}

// Drop expired rows. Supabase ran this as a pg_cron job; in the lab the app
// calls it on a timer instead, so the table cannot grow without bound.
export async function cachePurge() {
  const rows = await query(`DELETE FROM passlink_cache WHERE expires_at <= now() RETURNING source_url`);
  return rows.length;
}

// --- Analytics + moderation audit log ----------------------------------------

export async function eventInsert(e) {
  await query(
    `INSERT INTO passlink_events
       (source_url, source_host, final_url, final_host, hops, elapsed_ms, ok,
        handler, error, actor_type, actor_id, chat_id, cached)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      e.source_url, e.source_host, e.final_url, e.final_host, e.hops, e.elapsed_ms,
      e.ok, e.handler, e.error, e.actor_type, e.actor_id, e.chat_id, e.cached,
    ],
  );
}

export async function modInsert(m) {
  await query(
    `INSERT INTO passlink_mod_log
       (group_id, actor_id, target_id, action, reason, duration_s, ok)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [m.group_id, m.actor_id, m.target_id, m.action, m.reason, m.duration_s, m.ok],
  );
}
