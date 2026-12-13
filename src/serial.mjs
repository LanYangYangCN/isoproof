// Serial execution — the independent half of the cross-check.
//
// This module deliberately shares no execution code with exec.mjs: it keeps
// its own table map, its own key encoding, and its own read/write path. If the
// two implementations agreed because they shared code, the agreement would be
// worthless (family rule 92).

import { invariantState } from './spec.mjs';

function cloneTables(spec) {
  const tables = new Map();
  for (const [name, def] of spec.tables) {
    const rows = new Map();
    for (const [key, values] of def.rows) rows.set(key, { ...values });
    tables.set(name, rows);
  }
  return tables;
}

function runOrder(spec, order) {
  const tables = cloneTables(spec);
  for (const index of order) {
    const txn = spec.txns[index];
    const bindings = new Map();
    const buffer = new Map();

    for (const step of txn.steps) {
      const op = step.op;
      if (step.when && !guardPasses(bindings, step.when)) continue;
      if (op.kind === 'select') {
        let matched;
        if (op.where) {
          const rows = tables.get(op.table);
          if (op.where.column === 'id') {
            const row = rows.get(String(op.where.value));
            matched = row && row[op.where.column] === op.where.value ? [[String(op.where.value), row]] : [];
          } else {
            matched = [...rows].filter(([, values]) => values[op.where.column] === op.where.value);
          }
        } else {
          matched = [...tables.get(op.table)].sort((a, b) => (a[0] < b[0] ? -1 : 1));
        }
        const projected = matched.map(([key, values]) => {
          if (op.columns === '*') return { key, value: { ...values } };
          if (op.columns.length === 1) return { key, value: values[op.columns[0]] };
          const out = {};
          for (const c of op.columns) out[c] = values[c];
          return { key, value: out };
        });
        if (step.as) {
          if (op.count) bindings.set(step.as, projected.length);
          else if (projected.length === 0) bindings.set(step.as, null);
          else if (projected.length === 1) bindings.set(step.as, projected[0].value);
          else bindings.set(step.as, projected.map((p) => p.value));
        }
        continue;
      }

      if (op.kind === 'update') {
        const rows = tables.get(op.table);
        for (const [key, values] of rows) {
          if (values[op.where.column] !== op.where.value) continue;
          const before = values[op.column];
          let after;
          if (op.assign.kind === 'literal') after = op.assign.value;
          else if (op.assign.kind === 'relative') after = before + op.assign.delta;
          else {
            const bound = bindings.get(op.assign.ref);
            if (typeof bound !== 'number') throw new Error(`binding @${op.assign.ref} is not numeric in serial execution`);
            after = bound + op.assign.delta;
          }
          buffer.set(`${op.table}|${key}`, { ...values, [op.column]: after });
        }
        continue;
      }

      if (op.kind === 'insert') {
        const idIndex = op.columns.indexOf('id');
        const key = String(op.values[idIndex]);
        const values = {};
        for (let i = 0; i < op.columns.length; i += 1) values[op.columns[i]] = op.values[i];
        buffer.set(`${op.table}|${key}`, values);
      }
    }

    for (const [encoded, values] of buffer) {
      const sep = encoded.indexOf('|');
      const table = encoded.slice(0, sep);
      const key = encoded.slice(sep + 1);
      tables.get(table).set(key, values);
    }
  }
  return tables;
}

export function signatureOf(tables) {
  const parts = [];
  for (const [name, rows] of [...tables].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const rowParts = [];
    for (const [key, values] of [...rows].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const cols = Object.keys(values).sort().map((c) => `${c}=${JSON.stringify(values[c])}`);
      rowParts.push(`${key}{${cols.join(',')}}`);
    }
    parts.push(`${name}[${rowParts.join(';')}]`);
  }
  return parts.join('|');
}

function guardPasses(bindings, when) {
  const v = bindings.get(when.ref);
  if (v === undefined) throw new Error(`guard references unset binding @${when.ref} in serial execution`);
  if (v === null) return false;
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

function permutations(n) {
  const out = [];
  const used = new Array(n).fill(false);
  const cur = [];
  const walk = () => {
    if (cur.length === n) {
      out.push(cur.slice());
      return;
    }
    for (let i = 0; i < n; i += 1) {
      if (used[i]) continue;
      used[i] = true;
      cur.push(i);
      walk();
      cur.pop();
      used[i] = false;
    }
  };
  walk();
  return out;
}

export const MAX_EXHAUSTIVE_TXNS = 5;

export function serialReachability(spec) {
  const n = spec.txns.length;
  const capped = n > MAX_EXHAUSTIVE_TXNS;
  const orders = capped ? [spec.txns.map((_, i) => i)] : permutations(n);
  const runs = orders.map((order) => {
    const tables = runOrder(spec, order);
    const st = invariantState(spec.invariant, tables);
    return {
      order,
      labels: order.map((i) => spec.txns[i].id),
      computable: st.computable,
      violated: st.computable && !st.holds,
      uncomputableReason: st.computable ? null : st.reason,
      signature: signatureOf(tables),
      finalState: tables,
    };
  });
  return {
    runs,
    capped,
    orderCount: orders.length,
    anyViolated: runs.some((r) => r.violated),
    anyUncomputable: runs.some((r) => !r.computable),
    signatures: new Set(runs.map((r) => r.signature)),
  };
}

export function isSeriallyReachable(serial, tables) {
  return serial.signatures.has(signatureOf(tables));
}
