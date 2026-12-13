// Rule table. Every code below must have at least one emission point in src/;
// `npm run sync` scans for them and fails if a rule can never appear.
//
// `witness` names the input that actually makes the rule fire. A rule with an
// emission point but no witness is the same lie as a rule with no emission
// point: the reader sees a check that was never once executed (family rule 83).
// Witness ids starting with `mutation:` are the deliberate exception: those
// branches exist to catch *this tool's own* bugs, so the only way to make them
// fire is to break the implementation, and `npm run mutate` is what proves it.

export const RULES = [
  {
    code: 'IS001',
    severity: 'error',
    title: 'invariant broken without concurrency',
    detail: 'some serial order of the same transactions already violates the invariant: this is a workload bug, no isolation level can fix it',
    witness: 'fixture:broken-serially',
  },
  {
    code: 'IS002',
    severity: 'error',
    title: 'level vulnerable',
    detail: 'a concurrent schedule reaches a state that no serial order can reach, and that state violates the invariant',
    witness: 'fixture:transfer-lost-update',
  },
  {
    code: 'IS003',
    severity: 'warn',
    title: 'anomaly unclassified',
    detail: 'the counterexample is real but matches neither lost-update nor write-skew; the schedule is printed for manual reading',
    witness: 'synth:mixed-touch',
  },
  {
    code: 'IS010',
    severity: 'warn',
    title: 'lost update',
    detail: 'two committed transactions wrote the same row, and at least one of them read that row before writing it',
    witness: 'fixture:transfer-lost-update',
  },
  {
    code: 'IS011',
    severity: 'warn',
    title: 'write skew',
    detail: 'two committed transactions read rows the other one wrote (an rw cycle) while writing disjoint rows',
    witness: 'fixture:oncall-write-skew',
  },
  {
    code: 'IS012',
    severity: 'info',
    title: 'non-repeatable read',
    detail: 'the same row was read twice inside one transaction and returned different values',
    witness: 'synth:double-read-stale',
  },
  {
    code: 'IS013',
    severity: 'info',
    title: 'phantom read',
    detail: 'the same predicate was read twice inside one transaction and matched a different set of rows',
    witness: 'synth:phantom-reread',
  },
  {
    code: 'IS020',
    severity: 'info',
    title: 'write conflict abort',
    detail: 'a snapshot-isolation transaction was aborted because the row it wanted to write changed after its snapshot',
    witness: 'synth:skew-plus-conflict',
  },
  {
    code: 'IS021',
    severity: 'warn',
    title: 'deadlock abort',
    detail: 'every remaining transaction was blocked on a lock; the lowest-numbered one was aborted to make progress',
    witness: 'fixture:oncall-write-skew@serializable',
  },
  {
    code: 'IS022',
    severity: 'info',
    title: 'statement blocked',
    detail: 'a two-phase-locking statement could not run until another transaction released its lock',
    witness: 'fixture:transfer-atomic@read-committed',
  },
  {
    code: 'IS030',
    severity: 'info',
    title: 'protected only by aborts',
    detail: 'the level keeps the invariant, but every interleaving that would break it ends in an abort: the application must handle serialization failures',
    witness: 'fixture:transfer-lost-update@repeatable-read',
  },
  {
    code: 'IS031',
    severity: 'info',
    title: 'level stronger than needed',
    detail: 'a weaker level already protects the invariant, so the current level pays for guarantees this workload does not use',
    witness: 'ladder:transfer-atomic@serializable',
  },
  {
    code: 'IS040',
    severity: 'abstain',
    title: 'enumeration truncated',
    detail: 'the state space exceeded the bound, so "no counterexample" is not a proof; raise --max-states or shrink the workload',
    witness: 'fixture:too-large',
  },
  {
    code: 'IS041',
    severity: 'abstain',
    title: 'unsupported statement',
    detail: 'the statement is outside the modelled SQL subset, so the run cannot claim anything',
    witness: 'fixture:unsupported-statement',
  },
  {
    code: 'IS042',
    severity: 'abstain',
    title: 'empty workload',
    detail: 'no transactions or no steps: nothing to prove, and an empty run must not report success',
    witness: 'fixture:empty',
  },
  {
    code: 'IS043',
    severity: 'abstain',
    title: 'evidence conflict',
    detail: 'the dependency graph and the serial-reachability check disagree about the same counterexample; the tool refuses to pick a winner',
    witness: 'mutation:graph-without-cycle',
  },
  {
    code: 'IS044',
    severity: 'info',
    title: 'serial orders capped',
    detail: 'there are more transactions than the exhaustive serial-order bound, so serial reachability used declaration order only',
    witness: 'synth:six-txns',
  },
  {
    code: 'IS045',
    severity: 'abstain',
    title: 'invariant uncomputable',
    detail: 'the invariant has no value at some commit boundary (empty table, missing or non-numeric column); an uncomputable invariant is not a passing one',
    witness: 'synth:non-numeric-column',
  },
];

export const RULE_BY_CODE = new Map(RULES.map((r) => [r.code, r]));

export function rule(code) {
  const r = RULE_BY_CODE.get(code);
  if (!r) throw new Error(`unknown rule code: ${code}`);
  return r;
}

export const SEVERITIES = ['error', 'warn', 'info', 'abstain'];
