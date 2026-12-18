// One async database API, two backends:
//   - Postgres (Supabase) when DATABASE_URL is set. This is the production path.
//   - SQLite (node:sqlite) when it is not set. Used for local runs and tests.
//
// Repositories write SQL with `?` placeholders and `RETURNING id` for inserts.
// The Postgres backend rewrites `?` to `$1, $2, ...`. Keep literal `?` out of SQL strings.
//
// Methods (all async):
//   all(sql, params)  -> rows[]
//   get(sql, params)  -> row | null
//   run(sql, params)  -> { changes }
//   exec(sql)         -> runs several statements with no parameters
//   transaction(fn)   -> fn receives a client with the same methods; commit on return, rollback on throw

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

function sqliteClient(conn) {
  const client = {
    dialect: 'sqlite',
    async all(sql, params = []) {
      return conn.prepare(sql).all(...params);
    },
    async get(sql, params = []) {
      return conn.prepare(sql).get(...params) ?? null;
    },
    async run(sql, params = []) {
      const r = conn.prepare(sql).run(...params);
      return { changes: Number(r.changes) };
    },
    async exec(sql) {
      conn.exec(sql);
    },
    async transaction(fn) {
      conn.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(client);
        conn.exec('COMMIT');
        return result;
      } catch (err) {
        conn.exec('ROLLBACK');
        throw err;
      }
    },
    async close() {
      conn.close();
    },
    /** Raw connection, for the SQLite-only backup step. */
    raw: conn,
  };
  return client;
}

/** Converts `?` placeholders to Postgres `$1, $2, ...`. */
export function toPgPlaceholders(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

async function postgresClient(url, { logger = null } = {}) {
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch {
    throw new Error('DATABASE_URL is set but the "pg" package is not installed. Run: npm install');
  }
  // bigint columns come back as strings by default. Our timestamps and IDs fit in a JS number.
  pg.types.setTypeParser(20, (v) => Number(v));

  // Our tables live in one schema. Setting search_path per connection keeps SQL unqualified.
  const schema = process.env.DATABASE_SCHEMA || 'welcome_thaka';
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('DATABASE_SCHEMA has invalid characters');

  // DATABASE_SSL_NO_VERIFY=true only if the server certificate cannot be verified
  // on this machine. The default verifies it.
  const verify = (process.env.DATABASE_SSL_NO_VERIFY ?? '').trim().toLowerCase() !== 'true';
  const pool = new pg.Pool({
    connectionString: url,
    max: 5,
    ssl: { rejectUnauthorized: verify },
    idleTimeoutMillis: 30000,
    // Without this, a connect attempt to an unreachable pooler can hang for
    // minutes (the OS TCP timeout) before node-postgres reports anything, which
    // looks to the rest of the app like a frozen process rather than a clear
    // error. Ten seconds is generous for Supabase's pooler on a healthy network.
    connectionTimeoutMillis: 10000,
    // TCP keepalives stop NATs/load balancers (Supabase's pooler included) from
    // silently dropping long-idle connections, which otherwise surfaces later as
    // an unexplained ECONNRESET on a query that had been working fine.
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
  });
  // Set the schema on every new connection. Startup options are not supported by all poolers.
  // If this fails (e.g. the schema does not exist yet), queries silently fall back to
  // Postgres's default search_path and every query then fails with a confusing
  // "relation does not exist" error with no clue why — so this is logged loudly instead
  // of swallowed, even though the connection itself is allowed to proceed.
  pool.on('connect', (c) => {
    c.query(`SET search_path TO ${schema}`).catch((err) => {
      const msg = `Could not set search_path to "${schema}": ${err.message}. `
        + 'Queries on this connection will likely fail with "relation does not exist". '
        + `Check that the "${schema}" schema exists in Supabase and DATABASE_SCHEMA is correct.`;
      if (logger) logger.error(msg);
      else console.error(msg);
    });
  });
  pool.on('error', (err) => {
    // Idle client errors are retried by the pool, not fatal to the process, but worth knowing about.
    const msg = `Postgres pool reported an idle client error: ${err.message}`;
    if (logger) logger.warn(msg);
    else console.error(msg);
  });

  function wrap(queryable) {
    const q = (sql, params) => queryable.query(toPgPlaceholders(sql), params);
    const client = {
      dialect: 'postgres',
      async all(sql, params = []) {
        return (await q(sql, params)).rows;
      },
      async get(sql, params = []) {
        return (await q(sql, params)).rows[0] ?? null;
      },
      async run(sql, params = []) {
        return { changes: (await q(sql, params)).rowCount ?? 0 };
      },
      async exec(sql) {
        await queryable.query(sql);
      },
      async transaction(fn) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const txClient = wrap(c);
          const result = await fn(txClient);
          await c.query('COMMIT');
          return result;
        } catch (err) {
          await c.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          c.release();
        }
      },
      async close() {
        await pool.end();
      },
    };
    return client;
  }

  return wrap(pool);
}

/**
 * Opens the database. Postgres when `databaseUrl` is set, otherwise a SQLite file.
 * @returns {Promise<object>} a client (see header comment)
 */
export async function openDb({ databaseUrl = null, databasePath = './data/bot.sqlite', logger = null } = {}) {
  if (databaseUrl) return postgresClient(databaseUrl, { logger });

  if (databasePath !== ':memory:') {
    mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }
  const conn = new DatabaseSync(databasePath);
  conn.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;
  `);
  return sqliteClient(conn);
}
