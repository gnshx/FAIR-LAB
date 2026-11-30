/**
 * FairLab synchronous PostgreSQL driver.
 *
 * Implements the better-sqlite3 API subset the FairLab application uses
 * (prepare().get/all/run, transaction(fn) returning a callable, exec, pragma)
 * on top of PostgreSQL, so the existing synchronous booking / fairness / QR
 * code runs unchanged with PostgreSQL as the live database.
 *
 * Why synchronous (rather than converting ~350 call sites to async):
 *   better-sqlite3 executes a transaction with no interleaving. The booking,
 *   allocation and gate logic depend on that: they read state, decide, then
 *   write. An async pool would let concurrent requests interleave inside those
 *   read-decide-write sequences. Here every query blocks the caller exactly as
 *   SQLite does, so within a process nothing interleaves, and across replicas
 *   every write transaction takes one global advisory lock — the same
 *   single-writer guarantee SQLite's file lock gave, now enforced by PostgreSQL.
 *
 * Mechanics: a worker thread owns ONE dedicated pg connection; the caller posts
 * an operation and blocks on Atomics.wait until the worker replies. All
 * statements of a transaction therefore share one connection by construction.
 */
const path = require('path');
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');

// Transaction-scoped advisory lock key serialising writers across all replicas.
const WRITER_LOCK_KEY = 0x46414952; // 'FAIR'

const STATEMENT_TIMEOUT_MS = Number(process.env.PG_STATEMENT_TIMEOUT_MS) || 30000;
const LOCK_TIMEOUT_MS = Number(process.env.PG_LOCK_TIMEOUT_MS) || 15000;
// Must exceed connect + lock wait + statement time so a slow-but-valid op is not abandoned.
const BRIDGE_TIMEOUT_MS = STATEMENT_TIMEOUT_MS + LOCK_TIMEOUT_MS + 15000;

// Rolling window for writer-lock observability (lock wait + transaction time).
const METRIC_WINDOW = 2000;
function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
function summarise(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { samples: sorted.length, p50: +percentile(sorted, 50).toFixed(3), p95: +percentile(sorted, 95).toFixed(3),
    p99: +percentile(sorted, 99).toFixed(3), max: +(sorted[sorted.length - 1] || 0).toFixed(3) };
}

const WRITE_SQL = /^\s*(?:WITH\b[\s\S]*?\b)?(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COMMENT)\b/i;

// User-visible parity with the SQLite overlap triggers the app/tests rely on.
const CONSTRAINT_MESSAGES = {
  exclude_overlapping_machine_bookings: 'OVERLAP_CONFLICT: Workstation already booked for an overlapping time interval',
  exclude_overlapping_user_bookings: 'USER_OVERLAP_CONFLICT: Student already holds an overlapping booking on this date',
  idx_unique_active_workstation: 'OVERLAP_CONFLICT: Workstation already booked for this slot',
  idx_unique_active_user_slot: 'USER_OVERLAP_CONFLICT: Student already holds a booking for this slot'
};

/** Translate SQLite-flavoured SQL to PostgreSQL: '?' -> $n (outside literals). */
function translateSql(sql) {
  let out = '';
  let n = 0;
  let quote = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) { out += sql[++i]; } // escaped '' or ""
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    if (ch === '-' && sql[i + 1] === '-') { // line comment
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end;
      out += sql.slice(i, stop); i = stop - 1; continue;
    }
    if (ch === '?') { out += `$${++n}`; continue; }
    out += ch;
  }
  // SQLite-only spellings kept working as a safety net (sources use portable SQL).
  out = out.replace(/datetime\('now'\)/gi, 'CURRENT_TIMESTAMP');
  if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i.test(out)) {
    out = out.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i, 'INSERT INTO').replace(/;?\s*$/, ' ON CONFLICT DO NOTHING');
  }
  return out;
}

function normalizeParams(args) {
  const list = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
  return list.map(v => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0; // better-sqlite3 binds booleans as 1/0
    if (v instanceof Date) return v.toISOString();
    if (typeof v === 'bigint') return v.toString();
    return v;
  });
}

function rebuildError(e) {
  const mapped = e.constraint && CONSTRAINT_MESSAGES[e.constraint];
  const err = new Error(mapped || e.message);
  err.code = e.code;
  err.constraint = e.constraint;
  err.detail = e.detail;
  err.pgMessage = e.message;
  err.connectionLost = e.connectionLost;
  // Portable classification for callers that used to test SQLite codes.
  err.isConstraintViolation = /^23/.test(e.code || '');
  return err;
}

class PgSyncDatabase {
  constructor({ connectionString }) {
    this.dialect = 'postgres';
    this.connectionString = connectionString;
    this.txDepth = 0;
    this.txGen = null;
    this.spSeq = 0;
    this.stmtCache = new Map();
    this.metricsState = { since: new Date().toISOString(), transactions: 0, rolledBack: 0, autocommitWrites: 0, lockWaitMs: [], txMs: [] };
    this._spawn();
  }

  _spawn() {
    this.signal = new SharedArrayBuffer(4);
    this.sig = new Int32Array(this.signal);
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.worker = new Worker(path.join(__dirname, 'worker.js'), {
      workerData: {
        port: port2,
        signal: this.signal,
        connectionString: this.connectionString,
        statementTimeoutMs: STATEMENT_TIMEOUT_MS,
        lockTimeoutMs: LOCK_TIMEOUT_MS
      },
      transferList: [port2]
    });
    // Never keep a CLI / test process alive just because the bridge exists.
    this.worker.unref();
    this.port.unref();
  }

  _call(op) {
    Atomics.store(this.sig, 0, 0);
    this.port.postMessage(op);
    const status = Atomics.wait(this.sig, 0, 0, BRIDGE_TIMEOUT_MS);
    if (status === 'timed-out') {
      // The worker is wedged; replace it so later calls are not desynchronised.
      try { this.worker.terminate(); } catch { /* ignore */ }
      this._spawn();
      this.txDepth = 0; this.txGen = null;
      const err = new Error(`PostgreSQL bridge timed out after ${BRIDGE_TIMEOUT_MS}ms`);
      err.code = '57014';
      throw err;
    }
    const msg = receiveMessageOnPort(this.port);
    if (!msg) throw new Error('PostgreSQL bridge returned no reply');
    const reply = msg.message;
    if (!reply.ok) throw rebuildError(reply.error);
    return reply;
  }

  _execute(sql, args) {
    let text = this.stmtCache.get(sql);
    if (text === undefined) { text = translateSql(sql); this.stmtCache.set(sql, text); }
    const params = normalizeParams(args);
    if (this.txDepth > 0) {
      return this._call({ type: 'stmt_in_tx', sql: text, params, savepoint: `fl_sp_${++this.spSeq}`, expectGen: this.txGen }).value;
    }
    if (WRITE_SQL.test(text)) {
      this.metricsState.autocommitWrites++;
      return this._call({ type: 'autocommit_write', sql: text, params, lockKey: WRITER_LOCK_KEY }).value;
    }
    return this._call({ type: 'query', sql: text, params }).value;
  }

  prepare(sql) {
    return {
      get: (...args) => this._execute(sql, args).rows[0],
      all: (...args) => this._execute(sql, args).rows,
      run: (...args) => {
        const r = this._execute(sql, args);
        return { changes: r.rowCount, lastInsertRowid: undefined };
      }
    };
  }

  /** Run raw (possibly multi-statement, parameterless) SQL, e.g. migrations. */
  exec(sql) {
    if (this.txDepth > 0) {
      this._call({ type: 'query', sql, params: [], expectGen: this.txGen });
    } else {
      this._call({ type: 'query', sql, params: [] });
    }
    return this;
  }

  pragma() { return []; }

  ping() { return this._call({ type: 'ping' }).value.rows[0]; }

  /**
   * better-sqlite3 semantics: returns a function; calling it runs fn inside a
   * transaction (nested calls become savepoints). Commits on return, rolls back
   * on throw. Async callbacks are rejected exactly as better-sqlite3 does.
   */
  transaction(fn) {
    const self = this;
    const runInTransaction = function runInTransaction(...args) {
      if (self.txDepth > 0) {
        const sp = `fl_nest_${++self.spSeq}`;
        self._call({ type: 'query', sql: `SAVEPOINT ${sp}`, expectGen: self.txGen });
        self.txDepth++;
        try {
          const result = fn(...args);
          if (result && typeof result.then === 'function') throw new TypeError('Transaction function cannot return a promise');
          self._call({ type: 'query', sql: `RELEASE SAVEPOINT ${sp}`, expectGen: self.txGen });
          return result;
        } catch (err) {
          try { self._call({ type: 'query', sql: `ROLLBACK TO SAVEPOINT ${sp}`, expectGen: self.txGen }); } catch { /* outer handles */ }
          throw err;
        } finally {
          self.txDepth--;
        }
      }

      const txStart = process.hrtime.bigint();
      const begin = self._call({ type: 'query', sql: 'BEGIN' });
      self.txGen = begin.generation;
      self.txDepth = 1;
      const m = self.metricsState;
      let committed = false;
      try {
        const lockStart = process.hrtime.bigint();
        self._call({ type: 'query', sql: 'SELECT pg_advisory_xact_lock($1)', params: [WRITER_LOCK_KEY], expectGen: self.txGen });
        m.lockWaitMs.push(Number(process.hrtime.bigint() - lockStart) / 1e6);
        if (m.lockWaitMs.length > METRIC_WINDOW) m.lockWaitMs.shift();
        const result = fn(...args);
        if (result && typeof result.then === 'function') throw new TypeError('Transaction function cannot return a promise');
        self._call({ type: 'query', sql: 'COMMIT', expectGen: self.txGen });
        committed = true;
        return result;
      } catch (err) {
        try { self._call({ type: 'query', sql: 'ROLLBACK' }); } catch { /* connection may be gone; PG already rolled back */ }
        throw err;
      } finally {
        self.txDepth = 0;
        self.txGen = null;
        m.transactions++;
        if (!committed) m.rolledBack++;
        m.txMs.push(Number(process.hrtime.bigint() - txStart) / 1e6);
        if (m.txMs.length > METRIC_WINDOW) m.txMs.shift();
      }
    };
    // better-sqlite3 exposes .deferred/.immediate/.exclusive variants. Every
    // PostgreSQL transaction here takes the global writer lock at BEGIN, which is
    // the IMMEDIATE guarantee, so all three map to the same behaviour.
    runInTransaction.deferred = runInTransaction;
    runInTransaction.immediate = runInTransaction;
    runInTransaction.exclusive = runInTransaction;
    return runInTransaction;
  }

  /** Writer-lock observability: is the global lock becoming a bottleneck? */
  metrics() {
    const m = this.metricsState;
    return { since: m.since, transactions: m.transactions, rolledBack: m.rolledBack, autocommitWrites: m.autocommitWrites,
      writerLockWaitMs: summarise(m.lockWaitMs), transactionMs: summarise(m.txMs), window: METRIC_WINDOW };
  }

  close() {
    try { this._call({ type: 'close' }); } catch { /* ignore */ }
    try { this.worker.terminate(); } catch { /* ignore */ }
  }
}

module.exports = { PgSyncDatabase, translateSql, WRITER_LOCK_KEY };
