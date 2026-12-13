// Step execution: the only place where an isolation level changes behaviour.
//
// A step mutates the state (locks, buffers, events). The explorer relies on
// cloneState() being a true deep copy, so branches never see each other.

import {
  createStore, cloneStore, visibleVersion, visibleRows, latestSeq, applyCommit, encodeKey, decodeKey,
} from './store.mjs';

export class EvalError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EvalError';
  }
}

export function createState(spec) {
  return {
    store: createStore(spec.tables),
    txns: spec.txns.map((t, index) => ({
      index,
      id: t.id,
      level: t.level,
      steps: t.steps,
      pc: 0,
      snapshot: null,
      state: 'active',
      buffer: new Map(),
      bindings: new Map(),
      locks: new Set(),
      predLocks: [],
      rowReads: new Map(),
      predReads: new Map(),
      repeatChanged: false,
      phantomSeen: false,
      commitSeq: null,
    })),
    locks: new Map(),
    readLocks: new Map(),
    predLocks: [],
    blockedCount: 0,
    events: [],
  };
}

export function cloneState(state) {
  return {
    store: cloneStore(state.store),
    txns: state.txns.map((t) => ({
      ...t,
      buffer: new Map(t.buffer),
      bindings: new Map(t.bindings),
      locks: new Set(t.locks),
      predLocks: t.predLocks.slice(),
      rowReads: new Map(t.rowReads),
      predReads: new Map(t.predReads),
    })),
    locks: new Map(state.locks),
    readLocks: new Map([...state.readLocks].map(([k, v]) => [k, new Set(v)])),
    predLocks: state.predLocks.slice(),
    blockedCount: state.blockedCount,
    events: state.events.slice(),
  };
}

export function snapForStep(state, txn) {
  if (txn.level.snapshot === 'latest') return Infinity;
  if (txn.level.snapshot === 'statement') return state.store.commitSeq;
  if (txn.snapshot == null) txn.snapshot = state.store.commitSeq;
  return txn.snapshot;
}

function readAt(state, txn, table, key, snap) {
  const enc = encodeKey(table, key);
  if (txn.buffer.has(enc)) {
    return { key, values: txn.buffer.get(enc), writer: txn.id, seq: Infinity, own: true };
  }
  const v = visibleVersion(state.store, table, key, snap);
  return v ? { key, values: v.values, writer: v.writer, seq: v.seq, own: false } : null;
}

function scan(state, txn, table, snap) {
  const map = new Map();
  for (const r of visibleRows(state.store, table, snap)) map.set(r.key, { ...r, own: false });
  for (const [enc, values] of txn.buffer) {
    const d = decodeKey(enc);
    if (d.table === table) map.set(d.key, { key: d.key, values, writer: txn.id, seq: Infinity, own: true });
  }
  return [...map.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function matchRows(state, txn, op, snap) {
  if (op.where) {
    // The id shortcut is only valid when the predicate IS the key. Using it for
    // any column turns `WHERE status = 'open'` into a lookup of row "open".
    if (op.where.column === 'id') {
      const r = readAt(state, txn, op.table, String(op.where.value), snap);
      if (!r) return [];
      return r.values[op.where.column] === op.where.value ? [r] : [];
    }
    return scan(state, txn, op.table, snap).filter((r) => r.values[op.where.column] === op.where.value);
  }
  return scan(state, txn, op.table, snap);
}

function targetKeys(state, txn, op) {
  if (op.kind === 'insert') {
    const i = op.columns.indexOf('id');
    return [String(op.values[i])];
  }
  return matchRows(state, txn, op, snapForStep(state, txn)).map((r) => r.key);
}

// Returns the transactions that would block this step; empty means it can run.
export function blockingTxns(state, txn, op) {
  const blockers = new Set();
  const keys = targetKeys(state, txn, op);

  for (const key of keys) {
    const enc = encodeKey(op.table, key);
    const owner = state.locks.get(enc);
    if (owner !== undefined && owner !== txn.index) blockers.add(owner);
    if (op.kind !== 'select') {
      const readers = state.readLocks.get(enc);
      if (readers) for (const r of readers) if (r !== txn.index) blockers.add(r);
    }
  }

  if (txn.level.predicateLocks && op.kind === 'select' && op.where) {
    for (const [enc, owner] of state.locks) {
      if (owner === txn.index) continue;
      const d = decodeKey(enc);
      if (d.table !== op.table) continue;
      const v = visibleVersion(state.store, op.table, d.key, Infinity);
      if (v && v.values[op.where.column] === op.where.value) blockers.add(owner);
    }
  }

  if (op.kind === 'insert' || op.kind === 'update') {
    for (const pl of state.predLocks) {
      if (pl.txn === txn.index || pl.table !== op.table) continue;
      for (const key of keys) {
        const before = visibleVersion(state.store, op.table, key, Infinity);
        const after = txn.buffer.get(encodeKey(op.table, key));
        const inserted = op.kind === 'insert'
          ? (op.columns.includes(pl.column) ? op.values[op.columns.indexOf(pl.column)] : undefined)
          : undefined;
        const hits = (before && before.values[pl.column] === pl.value)
          || (after && after[pl.column] === pl.value)
          || inserted === pl.value;
        if (hits) blockers.add(pl.txn);
      }
    }
  }
  return [...blockers].sort((a, b) => a - b);
}

function acquireLocks(state, txn, op) {
  const keys = targetKeys(state, txn, op);
  for (const key of keys) {
    const enc = encodeKey(op.table, key);
    if (op.kind === 'select') {
      if (!state.readLocks.has(enc)) state.readLocks.set(enc, new Set());
      state.readLocks.get(enc).add(txn.index);
      txn.locks.add(enc);
    } else {
      const readers = state.readLocks.get(enc);
      if (readers) readers.delete(txn.index);
      state.locks.set(enc, txn.index);
      txn.locks.add(enc);
    }
  }
  if (txn.level.predicateLocks && op.kind === 'select' && op.where) {
    const pl = { table: op.table, column: op.where.column, value: op.where.value, txn: txn.index };
    state.predLocks.push(pl);
    txn.predLocks.push(pl);
  }
}

function releaseAll(state, txn) {
  for (const enc of txn.locks) {
    if (state.locks.get(enc) === txn.index) state.locks.delete(enc);
    const readers = state.readLocks.get(enc);
    if (readers) {
      readers.delete(txn.index);
      if (readers.size === 0) state.readLocks.delete(enc);
    }
  }
  txn.locks.clear();
  state.predLocks = state.predLocks.filter((p) => p.txn !== txn.index);
  txn.predLocks = [];
}

function commitTxn(state, txn) {
  const seq = applyCommit(state.store, txn.buffer, txn.index);
  txn.commitSeq = seq;
  txn.state = 'committed';
  txn.buffer = new Map();
  releaseAll(state, txn);
  state.events.push({ type: 'commit', txn: txn.index, seq });
  return seq;
}

export function abortTxn(state, txn, reason) {
  txn.state = 'aborted';
  txn.buffer = new Map();
  releaseAll(state, txn);
  state.events.push({ type: 'abort', txn: txn.index, reason });
}

function projection(op, values) {
  if (op.columns === '*') return { ...values };
  if (op.columns.length === 1) return values[op.columns[0]];
  const out = {};
  for (const c of op.columns) out[c] = values[c];
  return out;
}

function bindValue(op, rows) {
  if (op.count) return rows.length;
  if (rows.length === 0) return null;
  if (rows.length === 1) return projection(op, rows[0].values);
  return rows.map((r) => projection(op, r.values));
}

export function executeStep(state, txn) {
  if (txn.state !== 'active') return { kind: 'skip' };
  const step = txn.steps[txn.pc];
  if (!step) return { kind: 'skip' };
  const op = step.op;
  const snap = snapForStep(state, txn);

  if (step.when && !guardPasses(txn, step.when)) {
    txn.pc += 1;
    state.events.push({ type: 'skip', txn: txn.index, sql: step.sql, reason: 'guard' });
    if (txn.pc >= txn.steps.length) commitTxn(state, txn);
    return { kind: 'guarded' };
  }

  if (op.kind === 'select') {
    const rows = matchRows(state, txn, op, snap);
    if (txn.level.readLocks) acquireLocks(state, txn, op);

    for (const r of rows) {
      const enc = encodeKey(op.table, r.key);
      const now = JSON.stringify(projection(op, r.values));
      const prev = txn.rowReads.get(enc);
      if (prev !== undefined && prev !== now) txn.repeatChanged = true;
      txn.rowReads.set(enc, now);
    }
    if (op.where) {
      const predKey = `${op.table}.${op.where.column}=${JSON.stringify(op.where.value)}`;
      const now = rows.map((r) => r.key).sort();
      const prev = txn.predReads.get(predKey);
      if (prev && (prev.length !== now.length || now.some((k) => !prev.includes(k)))) txn.phantomSeen = true;
      txn.predReads.set(predKey, now);
    } else {
      const predKey = `${op.table}.*`;
      const now = rows.map((r) => r.key).sort();
      const prev = txn.predReads.get(predKey);
      if (prev && (prev.length !== now.length || now.some((k) => !prev.includes(k)))) txn.phantomSeen = true;
      txn.predReads.set(predKey, now);
    }

    if (step.as) txn.bindings.set(step.as, bindValue(op, rows));
    state.events.push({
      type: 'read',
      txn: txn.index,
      sql: step.sql,
      table: op.table,
      keys: rows.map((r) => r.key),
      count: Boolean(op.count),
      values: rows.map((r) => ({ key: r.key, values: { ...r.values }, writer: r.writer, seq: r.seq })),
      predicate: op.where ? { column: op.where.column, value: op.where.value } : null,
    });
    txn.pc += 1;
    if (txn.pc >= txn.steps.length) commitTxn(state, txn);
    return { kind: 'select', rows: rows.length };
  }

  if (op.kind === 'update') {
    const rows = matchRows(state, txn, op, snap);
    if (txn.level.writeConflictCheck && txn.snapshot != null) {
      for (const r of rows) {
        if (latestSeq(state.store, op.table, r.key) > txn.snapshot) {
          abortTxn(state, txn, 'write-conflict');
          return { kind: 'aborted', reason: 'write-conflict' };
        }
      }
    }
    acquireLocks(state, txn, op);
    for (const r of rows) {
      const before = r.values[op.column];
      const after = computeAssign(txn, op, before);
      const enc = encodeKey(op.table, r.key);
      const next = { ...r.values, [op.column]: after };
      txn.buffer.set(enc, next);
      state.events.push({
        type: 'write',
        txn: txn.index,
        sql: step.sql,
        table: op.table,
        key: r.key,
        column: op.column,
        before,
        after,
        rowBefore: { ...r.values },
        rowAfter: { ...next },
        baseWriter: r.writer,
        baseSeq: r.seq,
      });
    }
    txn.pc += 1;
    if (txn.pc >= txn.steps.length) commitTxn(state, txn);
    return { kind: 'update', rows: rows.length };
  }

  if (op.kind === 'insert') {
    const idIndex = op.columns.indexOf('id');
    if (idIndex < 0) throw new EvalError('INSERT must include the id column');
    const key = String(op.values[idIndex]);
    if (readAt(state, txn, op.table, key, snap)) {
      throw new EvalError(`INSERT of duplicate id ${key} into ${op.table}`);
    }
    acquireLocks(state, txn, op);
    const values = {};
    for (let i = 0; i < op.columns.length; i += 1) values[op.columns[i]] = op.values[i];
    txn.buffer.set(encodeKey(op.table, key), values);
    state.events.push({
      type: 'write', txn: txn.index, sql: step.sql, table: op.table, key, column: 'id', before: undefined, after: values.id,
      rowBefore: undefined, rowAfter: { ...values }, insert: true,
    });
    txn.pc += 1;
    if (txn.pc >= txn.steps.length) commitTxn(state, txn);
    return { kind: 'insert', rows: 1 };
  }

  throw new EvalError(`unreachable op kind ${op.kind}`);
}

function guardPasses(txn, when) {
  const v = txn.bindings.get(when.ref);
  if (v === undefined) throw new EvalError(`guard references binding @${when.ref}, which was never set`);
  // A SELECT that matched nothing binds null. Treat that as "the condition does
  // not hold" for every operator — including !=. The alternative (null != 1 is
  // true) would make an empty result silently authorise a write.
  if (v === null) return false;
  if (Array.isArray(v) || typeof v === 'object') {
    throw new EvalError(`guard @${when.ref} is not a scalar; bind a single row or a single column`);
  }
  switch (when.op) {
    case '==': return v === when.value;
    case '!=': return v !== when.value;
    case '<': return v < when.value;
    case '<=': return v <= when.value;
    case '>': return v > when.value;
    case '>=': return v >= when.value;
    default: return false;
  }
}

function computeAssign(txn, op, before) {
  const a = op.assign;
  if (a.kind === 'literal') return a.value;
  if (a.kind === 'relative') {
    if (typeof before !== 'number') throw new EvalError(`SET ${op.column} = ${op.column} ± int needs a numeric column`);
    return before + a.delta;
  }
  const bound = txn.bindings.get(a.ref);
  if (typeof bound !== 'number') {
    throw new EvalError(`binding @${a.ref} is ${bound === null ? 'null' : typeof bound}; SET needs a numeric binding`);
  }
  return bound + a.delta;
}
