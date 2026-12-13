// Exhaustive interleaving search.
//
// "Exhaustive" is a claim that has to be earned: every state is visited once
// (memoised by semantic signature), and the run is only allowed to call itself
// complete when it did not hit the state bound. Hitting the bound is an
// abstention, never a pass.

import { createState, cloneState, executeStep, blockingTxns, abortTxn } from './exec.mjs';
import { invariantState, describeInvariant } from './spec.mjs';
import { snapshotState } from './store.mjs';

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
}

export function stateSignature(state) {
  const rows = [];
  for (const [table, byKey] of [...state.store.tables].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const versions = [];
    for (const [key, list] of [...byKey].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      versions.push([key, list.map((v) => [v.seq, v.writer, v.values])]);
    }
    rows.push([table, versions]);
  }
  const txns = state.txns.map((t) => [
    t.pc, t.state, t.snapshot, t.repeatChanged, t.phantomSeen,
    [...t.buffer].sort(),
    [...t.bindings].sort(),
    [...t.locks].sort(),
    [...t.rowReads].sort(),
    [...t.predReads].sort(),
    t.predLocks.map((p) => `${p.table}.${p.column}=${String(p.value)}`),
  ]);
  return stable({
    seq: state.store.commitSeq,
    rows,
    txns,
    locks: [...state.locks].sort(),
    readLocks: [...state.readLocks].map(([k, v]) => [k, [...v].sort()]).sort(),
    predLocks: state.predLocks.map((p) => `${p.table}.${p.column}=${String(p.value)}@${p.txn}`).sort(),
  });
}

export function explore(spec, opts = {}) {
  const maxStates = opts.maxStates ?? 50000;
  const maxSteps = opts.maxSteps ?? 18;
  const maxCounterexamples = opts.maxCounterexamples ?? 3;

  const result = {
    level: spec.level.id,
    states: 0,
    schedules: 0,
    violations: 0,
    uncomputable: 0,
    uncomputableReason: null,
    counterexamples: [],
    truncated: false,
    truncationReason: null,
    aborts: 0,
    blockedAttempts: 0,
    deadlocks: 0,
    initialViolated: false,
    invariant: describeInvariant(spec.invariant),
    maxStates,
    maxSteps,
  };

  if (spec.totalSteps > maxSteps) {
    result.truncated = true;
    result.truncationReason = 'steps';
    return result;
  }

  const root = createState(spec);
  result.initialViolated = !invariantState(spec.invariant, snapshotState(root.store)).holds;

  const seen = new Set();

  const visit = (state) => {
    if (result.truncated) return;
    const sig = stateSignature(state);
    if (seen.has(sig)) return;
    seen.add(sig);
    result.states += 1;
    if (result.states > maxStates) {
      result.truncated = true;
      result.truncationReason = 'states';
      return;
    }

    const active = state.txns.filter((t) => t.state === 'active');
    if (active.length === 0) {
      result.schedules += 1;
      return;
    }

    let moved = false;
    for (const txn of active) {
      const step = txn.steps[txn.pc];
      if (!step) continue;
      const blockers = blockingTxns(state, txn, step.op);
      if (blockers.length > 0) {
        result.blockedAttempts += 1;
        continue;
      }
      moved = true;
      const next = cloneState(state);
      const nt = next.txns[txn.index];
      const outcome = executeStep(next, nt);
      if (outcome.kind === 'aborted') result.aborts += 1;
      if (nt.state === 'committed') {
        const st = invariantState(spec.invariant, snapshotState(next.store));
        if (!st.computable) {
          result.uncomputable += 1;
          if (result.uncomputableReason === null) result.uncomputableReason = st.reason;
        } else if (!st.holds) {
          result.violations += 1;
          if (result.counterexamples.length < maxCounterexamples) {
            result.counterexamples.push({
              events: next.events.slice(),
              finalState: snapshotState(next.store),
              commitSeq: nt.commitSeq,
              level: spec.level.id,
            });
          }
        }
      }
      visit(next);
      if (result.truncated) return;
    }

    if (!moved) {
      // Every remaining transaction is waiting on a lock held by another one.
      const victim = active[0];
      result.deadlocks += 1;
      const next = cloneState(state);
      abortTxn(next, next.txns[victim.index], 'deadlock');
      visit(next);
    }
  };

  visit(root);
  return result;
}
