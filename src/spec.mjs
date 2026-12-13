// Workload normalisation and validation.
//
// Everything that reaches the explorer is already known to be in the modelled
// subset. A validation failure is a *usage* error (exit 2), not an abstention:
// the input is wrong, not the evidence.

import { parseStatement, UnsupportedStatement } from './sql.mjs';
import { resolveLevel } from './levels.mjs';

export class SpecError extends Error {
  constructor(message, path) {
    super(message);
    this.name = 'SpecError';
    this.path = path || null;
  }
}

const OPS = new Set(['==', '!=', '<', '<=', '>', '>=']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeTables(raw) {
  if (!isPlainObject(raw) || Object.keys(raw).length === 0) {
    throw new SpecError('tables must be a non-empty object', 'tables');
  }
  const tables = new Map();
  for (const [name, def] of Object.entries(raw)) {
    const rowsRaw = Array.isArray(def) ? def : isPlainObject(def) ? def.rows : undefined;
    if (!Array.isArray(rowsRaw)) throw new SpecError(`table ${name} needs a rows array`, `tables.${name}`);
    const rows = new Map();
    for (const [i, row] of rowsRaw.entries()) {
      if (!isPlainObject(row)) throw new SpecError(`row ${i} of ${name} is not an object`, `tables.${name}.rows[${i}]`);
      if (!Object.prototype.hasOwnProperty.call(row, 'id')) {
        throw new SpecError(`row ${i} of ${name} has no id`, `tables.${name}.rows[${i}]`);
      }
      const key = String(row.id);
      if (rows.has(key)) throw new SpecError(`duplicate id ${key} in table ${name}`, `tables.${name}`);
      rows.set(key, { ...row });
    }
    tables.set(name, { columns: inferColumns(rowsRaw), rows });
  }
  return tables;
}

function inferColumns(rows) {
  const cols = new Set();
  for (const row of rows) for (const k of Object.keys(row)) cols.add(k);
  cols.add('id');
  return [...cols].sort();
}

function normalizeInvariant(raw, tables) {
  if (!isPlainObject(raw)) throw new SpecError('invariant is required: a proof tool without a property proves nothing', 'invariant');
  const kind = raw.kind;
  if (!['sum', 'min', 'max', 'count'].includes(kind)) {
    throw new SpecError(`invariant.kind must be sum|min|max|count, got ${JSON.stringify(kind)}`, 'invariant.kind');
  }
  const table = raw.table;
  if (!tables.has(table)) throw new SpecError(`invariant.table ${JSON.stringify(table)} is not declared`, 'invariant.table');
  if (!OPS.has(raw.op)) throw new SpecError(`invariant.op must be one of ${[...OPS].join(' ')}`, 'invariant.op');
  if (!Number.isInteger(raw.value)) throw new SpecError('invariant.value must be an integer', 'invariant.value');
  const inv = { kind, table, op: raw.op, value: raw.value, column: null, where: null };
  if (kind !== 'count') {
    if (typeof raw.column !== 'string' || raw.column === '') {
      throw new SpecError(`invariant.column is required for kind=${kind}`, 'invariant.column');
    }
    if (!tables.get(table).columns.includes(raw.column)) {
      throw new SpecError(`invariant.column ${raw.column} does not exist in table ${table}`, 'invariant.column');
    }
    inv.column = raw.column;
  }
  if (raw.where != null) {
    if (kind !== 'count') throw new SpecError('invariant.where is only meaningful for kind=count', 'invariant.where');
    if (!isPlainObject(raw.where) || typeof raw.where.column !== 'string') {
      throw new SpecError('invariant.where must be {column, equals}', 'invariant.where');
    }
    if (!tables.get(table).columns.includes(raw.where.column)) {
      throw new SpecError(`invariant.where.column ${raw.where.column} does not exist in table ${table}`, 'invariant.where');
    }
    inv.where = { column: raw.where.column, equals: raw.where.equals };
  }
  return inv;
}

function normalizeTxns(raw, tables, forcedLevel) {
  // An empty array is *valid JSON describing nothing to run*. It is not a
  // malformed file, so it must not be a usage error: the honest answer is
  // "nothing to prove" (IS042 / exit 3). Rejecting it as exit 2 would tell the
  // user their file is broken when the file is fine and the claim is empty.
  if (!Array.isArray(raw)) throw new SpecError('transactions must be an array', 'transactions');
  if (raw.length > 6) throw new SpecError('at most 6 transactions are modelled (state space grows factorially)', 'transactions');
  const txns = [];
  const seenIds = new Set();
  for (const [i, t] of raw.entries()) {
    if (!isPlainObject(t)) throw new SpecError(`transaction ${i} is not an object`, `transactions[${i}]`);
    const id = t.id == null ? `T${i + 1}` : String(t.id);
    if (seenIds.has(id)) throw new SpecError(`duplicate transaction id ${id}`, `transactions[${i}].id`);
    seenIds.add(id);
    const levelName = t.isolation == null ? (forcedLevel ?? 'read-committed') : t.isolation;
    const level = resolveLevel(levelName);
    if (!level) throw new SpecError(`unknown isolation level ${JSON.stringify(levelName)}`, `transactions[${i}].isolation`);
    if (forcedLevel != null && t.isolation != null) {
      const forced = resolveLevel(forcedLevel);
      if (!forced || forced.id !== level.id) {
        throw new SpecError(`transaction ${id} declares ${level.id} but the run is pinned to ${forcedLevel}; mixed levels are not modelled`, `transactions[${i}].isolation`);
      }
    }
    if (!Array.isArray(t.steps) || t.steps.length === 0) throw new SpecError(`transaction ${id} has no steps`, `transactions[${i}].steps`);
    const steps = [];
    for (const [j, s] of t.steps.entries()) {
      if (!isPlainObject(s) || typeof s.sql !== 'string') {
        throw new SpecError(`step ${j} of ${id} needs a sql string`, `transactions[${i}].steps[${j}]`);
      }
      const op = parseStatement(s.sql);
      if (!tables.has(op.table)) {
        throw new SpecError(`step ${j} of ${id} uses undeclared table ${op.table}`, `transactions[${i}].steps[${j}]`);
      }
      if (s.as != null && (typeof s.as !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.as))) {
        throw new SpecError(`step ${j} of ${id} has an invalid binding name`, `transactions[${i}].steps[${j}].as`);
      }
      if (s.as != null && op.kind !== 'select') {
        throw new SpecError(`step ${j} of ${id} binds a value from a non-SELECT statement`, `transactions[${i}].steps[${j}].as`);
      }
      let when = null;
      if (s.when != null) {
        if (!isPlainObject(s.when) || typeof s.when.ref !== 'string' || !OPS.has(s.when.op)) {
          throw new SpecError(`step ${j} of ${id} has an invalid when guard: expected {ref, op, value}`, `transactions[${i}].steps[${j}].when`);
        }
        if (!['number', 'string'].includes(typeof s.when.value)) {
          throw new SpecError(`step ${j} of ${id} has a non-scalar when.value`, `transactions[${i}].steps[${j}].when.value`);
        }
        when = { ref: s.when.ref, op: s.when.op, value: s.when.value };
      }
      steps.push({ sql: s.sql, op, as: s.as == null ? null : s.as, when });
    }
    txns.push({ id, level, steps });
  }
  const levels = new Set(txns.map((t) => t.level.id));
  if (levels.size > 1) {
    throw new SpecError(`mixed isolation levels across transactions are not modelled: ${[...levels].join(', ')}`, 'transactions');
  }
  return txns;
}

export function normalizeWorkload(raw, opts = {}) {
  if (!isPlainObject(raw)) throw new SpecError('workload must be a JSON object');
  const tables = normalizeTables(raw.tables);
  const invariant = normalizeInvariant(raw.invariant, tables);
  const declared = opts.level != null || raw.isolation != null;
  const levelHint = opts.level ?? raw.isolation ?? null;
  if (levelHint != null && !resolveLevel(levelHint)) {
    throw new SpecError(`unknown isolation level ${JSON.stringify(levelHint)}`, 'isolation');
  }
  const txns = normalizeTxns(raw.transactions, tables, levelHint);
  const totalSteps = txns.reduce((n, t) => n + t.steps.length, 0);
  const level = txns.length > 0 ? txns[0].level : resolveLevel(levelHint ?? 'read-committed');
  return {
    name: typeof raw.name === 'string' ? raw.name : 'workload',
    tables,
    txns,
    invariant,
    level,
    declaredLevel: declared,
    totalSteps,
  };
}

export function invariantValue(inv, state) {
  const st = invariantState(inv, state);
  return st.computable ? st.value : null;
}

function compare(actual, op, value) {
  switch (op) {
    case '==': return actual === value;
    case '!=': return actual !== value;
    case '<': return actual < value;
    case '<=': return actual <= value;
    case '>': return actual > value;
    case '>=': return actual >= value;
    default: return false;
  }
}

// The three-valued question the explorer actually needs to ask.
//
// `invariantValue` returns null both for "the table is empty" and for "this row
// has no numeric column", and collapsing that into `false` would report
// "VULNERABLE" for a workload whose property is merely uncomputable — a false
// positive on a claim about someone else's code, which is the one error this
// family treats as worse than missing a bug. So: computable/not, and only then
// holds/not.
export function invariantState(inv, state) {
  const rows = state.get(inv.table);
  if (!rows) {
    return { computable: false, value: null, holds: false, reason: `table ${inv.table} is not in the snapshot` };
  }
  const entries = [...rows];
  if (inv.kind === 'count') {
    const value = entries.filter(([, r]) => (inv.where ? r[inv.where.column] === inv.where.equals : true)).length;
    return { computable: true, value, holds: compare(value, inv.op, inv.value), reason: null };
  }
  const bad = entries.find(([, r]) => typeof r[inv.column] !== 'number');
  if (bad) {
    return {
      computable: false,
      value: null,
      holds: false,
      reason: `${inv.table}#${bad[0]} has no numeric ${inv.column} (${JSON.stringify(bad[1][inv.column])}), so ${inv.kind} is undefined`,
    };
  }
  if (entries.length === 0) {
    return { computable: false, value: null, holds: false, reason: `${inv.table} is empty, so ${inv.kind}(${inv.column}) has no value` };
  }
  const vals = entries.map(([, r]) => r[inv.column]);
  const value = inv.kind === 'sum' ? vals.reduce((a, b) => a + b, 0)
    : inv.kind === 'min' ? Math.min(...vals)
      : inv.kind === 'max' ? Math.max(...vals)
        : null;
  if (value === null) {
    return { computable: false, value: null, holds: false, reason: `unknown invariant kind ${inv.kind}` };
  }
  return { computable: true, value, holds: compare(value, inv.op, inv.value), reason: null };
}

export function invariantHolds(inv, state) {
  return invariantState(inv, state).holds;
}

export function describeInvariant(inv) {
  const target = inv.kind === 'count'
    ? `count(${inv.table}${inv.where ? ` WHERE ${inv.where.column} = ${JSON.stringify(inv.where.equals)}` : ''})`
    : `${inv.kind}(${inv.table}.${inv.column})`;
  return inv.op == null ? target : `${target} ${inv.op} ${inv.value}`;
}

export { UnsupportedStatement };
