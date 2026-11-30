/**
 * FairLab PostgreSQL bridge worker.
 *
 * Owns ONE dedicated pg connection. The main thread sends one operation at a
 * time and blocks (Atomics.wait) until this worker writes the result and
 * notifies. Because there is exactly one connection and one in-flight op, every
 * statement of a transaction runs on the same connection by construction.
 */
const { workerData } = require('worker_threads');
const { Client, types } = require('pg');

const { port, signal, connectionString, statementTimeoutMs, lockTimeoutMs } = workerData;
const sig = new Int32Array(signal);

// --- Present PostgreSQL values the way the shared (SQLite-shaped) app expects ---
const toIsoTz = v => {
  if (v === null || /infinity/i.test(v)) return v;
  const d = new Date(v.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
  return Number.isNaN(d.getTime()) ? v : d.toISOString();
};
types.setTypeParser(20, v => (v === null ? null : Number(v)));        // int8 (COUNT/SUM) -> number
types.setTypeParser(1700, v => (v === null ? null : parseFloat(v)));  // numeric -> number
types.setTypeParser(700, v => (v === null ? null : parseFloat(v)));   // float4
types.setTypeParser(701, v => (v === null ? null : parseFloat(v)));   // float8
types.setTypeParser(1082, v => v);                                    // date -> 'YYYY-MM-DD'
types.setTypeParser(1083, v => (v === null ? null : v.slice(0, 5)));  // time -> 'HH:MM'
types.setTypeParser(1114, v => toIsoTz(`${v}+00`));                   // timestamp -> ISO (UTC)
types.setTypeParser(1184, toIsoTz);                                   // timestamptz -> ISO
types.setTypeParser(114, v => v);                                     // json -> raw text
types.setTypeParser(3802, v => v);                                    // jsonb -> raw text
types.setTypeParser(16, v => (v === 't' ? 1 : 0));                    // bool -> 1/0 (SQLite shape)

let client = null;
let clientHealthy = false;
let generation = 0; // bumps on every (re)connect; transactions pin the generation they began on

const CONNECTION_ERROR = /ECONNREFUSED|ECONNRESET|EPIPE|Connection terminated|terminating connection|server closed the connection|not queryable|Client has encountered a connection error/i;

async function ensureClient() {
  if (client && clientHealthy) return client;
  if (client) { try { await client.end(); } catch { /* already dead */ } }
  client = new Client({ connectionString, connectionTimeoutMillis: 5000 });
  client.on('error', () => { clientHealthy = false; });
  await client.connect();
  clientHealthy = true;
  generation++;
  await client.query(`SET TIME ZONE 'UTC'`);
  await client.query(`SET statement_timeout = ${Number(statementTimeoutMs) || 30000}`);
  await client.query(`SET lock_timeout = ${Number(lockTimeoutMs) || 15000}`);
  return client;
}

function serializeError(err) {
  return {
    message: err && err.message ? err.message : String(err),
    code: err && err.code,
    constraint: err && err.constraint,
    detail: err && err.detail,
    table: err && err.table,
    connectionLost: Boolean(err && (CONNECTION_ERROR.test(err.message || '') || /^(08|57P)/.test(err.code || '')))
  };
}

async function exec(c, sql, params) {
  const res = await c.query(params && params.length ? { text: sql, values: params } : sql);
  // Multi-statement simple queries return an array of results.
  const last = Array.isArray(res) ? res[res.length - 1] : res;
  return { rows: (last && last.rows) || [], rowCount: (last && last.rowCount) || 0 };
}

async function handle(op) {
  // A statement belonging to a transaction must never run on a different
  // connection than the one its BEGIN ran on (that connection's transaction is gone).
  if (op.expectGen !== undefined && (op.expectGen !== generation || !clientHealthy)) {
    const err = new Error('Connection terminated: transaction connection was lost; transaction rolled back');
    err.code = '08006';
    throw err;
  }
  const c = await ensureClient();
  switch (op.type) {
    case 'query':
      return exec(c, op.sql, op.params);

    // A statement inside an open transaction: wrap in a savepoint so a failing
    // statement does not poison the whole transaction (SQLite semantics).
    case 'stmt_in_tx': {
      await c.query(`SAVEPOINT ${op.savepoint}`);
      try {
        const r = await exec(c, op.sql, op.params);
        await c.query(`RELEASE SAVEPOINT ${op.savepoint}`);
        return r;
      } catch (err) {
        if (!(err && CONNECTION_ERROR.test(err.message || ''))) {
          await c.query(`ROLLBACK TO SAVEPOINT ${op.savepoint}`);
          await c.query(`RELEASE SAVEPOINT ${op.savepoint}`);
        }
        throw err;
      }
    }

    // A write outside any transaction: run it in its own transaction that holds
    // the global writer lock, so it is ordered with every other write.
    case 'autocommit_write': {
      await c.query('BEGIN');
      try {
        await c.query('SELECT pg_advisory_xact_lock($1)', [op.lockKey]);
        const r = await exec(c, op.sql, op.params);
        await c.query('COMMIT');
        return r;
      } catch (err) {
        try { await c.query('ROLLBACK'); } catch { /* connection may be gone */ }
        throw err;
      }
    }

    case 'ping':
      return exec(c, 'SELECT 1 AS ok');

    case 'close':
      if (client) { try { await client.end(); } catch { /* ignore */ } }
      client = null; clientHealthy = false;
      return { rows: [], rowCount: 0 };

    default:
      throw new Error(`Unknown pgSync op: ${op.type}`);
  }
}

port.on('message', async op => {
  let reply;
  try {
    const value = await handle(op);
    reply = { ok: true, value, generation };
  } catch (err) {
    const e = serializeError(err);
    if (e.connectionLost) clientHealthy = false;
    reply = { ok: false, error: e, generation };
  }
  port.postMessage(reply);
  Atomics.store(sig, 0, 1);
  Atomics.notify(sig, 0);
});

// If anything escapes, still wake the blocked caller instead of leaving it to time out.
process.on('uncaughtException', err => {
  try { port.postMessage({ ok: false, error: serializeError(err), generation }); } catch { /* ignore */ }
  Atomics.store(sig, 0, 1);
  Atomics.notify(sig, 0);
});
