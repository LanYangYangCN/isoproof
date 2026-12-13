// Turning evidence into one of four conclusions.
//
// The order of the checks is the whole design: a workload that breaks without
// concurrency must never be reported as "your isolation level is too weak",
// and a truncated search must never be reported as "protected".

import { rule } from './rules.mjs';
import { analyzeHistory } from './anomaly.mjs';
import { isSeriallyReachable } from './serial.mjs';

export const VERDICTS = {
  PROTECTED: 'protected',
  VULNERABLE: 'vulnerable',
  BROKEN: 'broken',
  UNKNOWN: 'unknown',
};

export const EXIT_CODES = {
  protected: 0,
  vulnerable: 1,
  broken: 1,
  unknown: 3,
};

function finding(code, message, data) {
  const r = rule(code);
  return { code, severity: r.severity, title: r.title, message, data: data || null };
}

// Read-side anomalies are supporting evidence, not the verdict: the verdict
// comes from counterexample #1, but a re-read that changed is a *mechanism*
// observation and may show up in any retained counterexample. Looking only at
// #1 made IS012/IS013 depend on search order — a rule that fires or not
// depending on which counterexample was found first is not a rule.
function repeatedReads(counterexamples) {
  const out = { nonRepeatable: null, phantom: null };
  for (const cx of counterexamples) {
    const seen = new Map();
    const preds = new Map();
    for (const e of cx.events) {
      if (e.type !== 'read') continue;
      for (const v of e.values) {
        const k = `${e.txn}:${e.table}:${v.key}`;
        const now = JSON.stringify(v.values);
        if (seen.has(k) && seen.get(k) !== now && !out.nonRepeatable) {
          out.nonRepeatable = { txn: e.txn, table: e.table, key: v.key, before: seen.get(k), after: now };
        }
        if (!seen.has(k)) seen.set(k, now);
      }
      if (e.predicate) {
        const pk = `${e.txn}:${e.table}.${e.predicate.column}=${JSON.stringify(e.predicate.value)}`;
        const now = e.keys.slice().sort().join(',');
        if (preds.has(pk) && preds.get(pk) !== now && !out.phantom) {
          out.phantom = { txn: e.txn, predicate: e.predicate, before: preds.get(pk), after: now };
        }
        if (!preds.has(pk)) preds.set(pk, now);
      }
    }
    if (out.nonRepeatable && out.phantom) break;
  }
  return out;
}

export function decide(spec, exploration, serial) {
  const findings = [];
  const base = {
    level: spec.level.id,
    invariant: exploration.invariant,
    states: exploration.states,
    schedules: exploration.schedules,
    violations: exploration.violations,
    aborts: exploration.aborts,
    deadlocks: exploration.deadlocks,
    blockedAttempts: exploration.blockedAttempts,
    truncated: exploration.truncated,
    truncationReason: exploration.truncationReason,
    uncomputable: exploration.uncomputable,
    uncomputableReason: exploration.uncomputableReason,
    serialOrders: serial.orderCount,
    serialCapped: serial.capped,
    serialAnyViolated: serial.anyViolated,
    initialViolated: exploration.initialViolated,
    counterexample: null,
    analysis: null,
    seriallyReachable: null,
    findings,
  };

  // Nothing to run is not the same as nothing wrong. An empty run that reports
  // "protected" is vacuously true and completely useless.
  if (spec.txns.length === 0 || spec.totalSteps === 0) {
    findings.push(finding('IS042', 'the workload has no transactions or no statements, so there is nothing to prove'));
    return { ...base, verdict: VERDICTS.UNKNOWN };
  }

  if (exploration.truncated) {
    findings.push(finding('IS040', exploration.truncationReason === 'steps'
      ? `workload has ${spec.totalSteps} statements, above the bound of ${exploration.maxSteps}`
      : `state space exceeded ${exploration.maxStates} states before the search finished`));
    return { ...base, verdict: VERDICTS.UNKNOWN };
  }

  if (serial.capped) {
    findings.push(finding('IS044', `more than 5 transactions: serial reachability used declaration order only`));
  }

  if (serial.anyViolated) {
    const orders = serial.runs.filter((r) => r.violated).map((r) => r.labels.join(' → '));
    findings.push(finding('IS001', `serial execution already violates ${exploration.invariant} (order ${orders[0]})`, { orders }));
    return { ...base, verdict: VERDICTS.BROKEN };
  }

  if (exploration.violations === 0) {
    // A commit boundary where the invariant had no value is not a passing
    // boundary. Claiming PROTECTED here would be the exact overclaim this tool
    // exists to prevent.
    if (exploration.uncomputable > 0 || serial.anyUncomputable) {
      const why = exploration.uncomputableReason
        || (serial.runs.find((r) => !r.computable) || {}).uncomputableReason
        || 'the invariant has no value in some reachable state';
      findings.push(finding('IS045', `no counterexample was found, but ${why}; an uncomputable invariant cannot be reported as holding`));
      return { ...base, verdict: VERDICTS.UNKNOWN };
    }
    if (exploration.aborts > 0) {
      findings.push(finding('IS030', `${exploration.aborts} interleavings were stopped by a write-conflict abort; the invariant holds only because the application retries`));
    }
    if (exploration.deadlocks > 0) {
      findings.push(finding('IS021', `${exploration.deadlocks} deadlocks were resolved by aborting the lowest-numbered transaction`));
    }
    if (exploration.blockedAttempts > 0) {
      findings.push(finding('IS022', `${exploration.blockedAttempts} statements had to wait for a lock held by another transaction`));
    }
    return { ...base, verdict: VERDICTS.PROTECTED };
  }

  const cx = exploration.counterexamples[0];
  const analysis = analyzeHistory(cx.events);
  const reachable = isSeriallyReachable(serial, cx.finalState);
  const repeated = repeatedReads(exploration.counterexamples);
  base.counterexample = cx;
  base.analysis = analysis;
  base.seriallyReachable = reachable;

  if (analysis.serializable) {
    findings.push(finding('IS043', `the conflict graph has no cycle but the final state is ${reachable ? 'serially reachable' : 'not serially reachable'}; refusing to pick a verdict`));
    return { ...base, verdict: VERDICTS.UNKNOWN };
  }

  findings.push(finding('IS002', `${exploration.violations} commit(s) left ${exploration.invariant} false; the conflict graph has a cycle (${analysis.cycle.map((t) => spec.txns[t].id).join(' → ')} → ${spec.txns[analysis.cycle[0]].id})`, {
    cycle: analysis.cycle.map((t) => spec.txns[t].id),
  }));

  if (analysis.kind === 'lost-update') {
    findings.push(finding('IS010', `${analysis.lostUpdate.txns.map((t) => spec.txns[t].id).join(' and ')} both wrote ${analysis.lostUpdate.table}#${analysis.lostUpdate.key}, and one of them read it before writing`, analysis.lostUpdate));
  } else if (analysis.kind === 'write-skew') {
    findings.push(finding('IS011', `${analysis.cycle.map((t) => spec.txns[t].id).join(' and ')} read rows the other wrote, then wrote disjoint rows`, { cycle: analysis.cycle.map((t) => spec.txns[t].id) }));
  } else {
    findings.push(finding('IS003', 'the counterexample is real but matches neither lost-update nor write-skew; read the schedule'));
  }

  if (repeated.nonRepeatable) {
    findings.push(finding('IS012', `${spec.txns[repeated.nonRepeatable.txn].id} read ${repeated.nonRepeatable.table}#${repeated.nonRepeatable.key} twice and got ${repeated.nonRepeatable.before} then ${repeated.nonRepeatable.after}`, repeated.nonRepeatable));
  }
  if (repeated.phantom) {
    findings.push(finding('IS013', `${spec.txns[repeated.phantom.txn].id} re-read ${repeated.phantom.predicate.column}=${JSON.stringify(repeated.phantom.predicate.value)} and got a different set`, repeated.phantom));
  }
  if (exploration.aborts > 0) {
    findings.push(finding('IS020', `${exploration.aborts} write-conflict abort(s) happened elsewhere in the search`));
  }

  return { ...base, verdict: VERDICTS.VULNERABLE };
}

export function exitCodeFor(verdict) {
  return EXIT_CODES[verdict] ?? 3;
}
