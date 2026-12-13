// Witness registry: one input per rule, and the rule must actually fire on it.
//
// A rule table is a promise. `npm run sync` checks two things that are easy to
// fake and hard to fake together:
//
//   1. every code appears at least once in src/ (a static scan), and
//   2. every code appears in the *findings of a real run* of its witness here.
//
// Without (2) a rule can sit in the table forever with a typo'd code and nobody
// notices, because nothing ever asked it to fire. `mutation:` witnesses are the
// declared exception: they guard against this tool's own bugs, so the only way
// to see them is to break the implementation, and `npm run mutate` proves that.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizeWorkload } from '../src/spec.mjs';
import { explore } from '../src/explore.mjs';
import { serialReachability } from '../src/serial.mjs';
import { decide } from '../src/verdict.mjs';
import { ladder } from '../src/ladder.mjs';
import { loadWorkload } from '../src/cli.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));

export function fixture(name) {
  return JSON.parse(readFileSync(`${here}fixtures/${name}.json`, 'utf8'));
}

export function fixturePath(name) {
  return `${here}fixtures/${name}.json`;
}

// Workloads that exist only to make one branch fire. They are deliberately
// small and deliberately weird: a witness that reads like a tutorial is usually
// a witness that never reaches the edge it was written for.
const SYNTH = {
  // Two transactions both touch a row before deciding, so neither read-then-write
  // on the shared row: the cycle is real, and it is neither lost update nor
  // write skew. This is the only way IS003 can fire.
  'synth:mixed-touch': {
    name: 'mixed-touch',
    tables: { slots: { rows: [{ id: 1, v: 1 }, { id: 2, v: 1 }] } },
    invariant: { kind: 'count', table: 'slots', where: { column: 'v', equals: 1 }, op: '>=', value: 1 },
    transactions: [
      {
        id: 'T1',
        steps: [
          { sql: 'UPDATE slots SET v = v + 0 WHERE id = 2' },
          { sql: 'SELECT v FROM slots WHERE id = 2', as: 'peer' },
          { sql: 'UPDATE slots SET v = 0 WHERE id = 1', when: { ref: 'peer', op: '==', value: 1 } },
        ],
      },
      {
        id: 'T2',
        steps: [
          { sql: 'SELECT v FROM slots WHERE id = 1', as: 'peer' },
          { sql: 'UPDATE slots SET v = 0 WHERE id = 2', when: { ref: 'peer', op: '==', value: 1 } },
        ],
      },
    ],
  },

  // Reads the same row twice, then writes from the *first* read. If the other
  // transaction commits in between, the two reads disagree (IS012) and the write
  // resurrects a stale balance.
  'synth:double-read-stale': {
    name: 'double-read-stale',
    tables: { accounts: { rows: [{ id: 1, balance: 100 }, { id: 2, balance: 50 }] } },
    invariant: { kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 150 },
    transactions: [
      {
        id: 'T1',
        steps: [
          { sql: 'SELECT balance FROM accounts WHERE id = 1', as: 'b1' },
          { sql: 'SELECT balance FROM accounts WHERE id = 1', as: 'b2' },
          { sql: 'UPDATE accounts SET balance = @b1 - 40 WHERE id = 1' },
          { sql: 'UPDATE accounts SET balance = balance + 40 WHERE id = 2' },
        ],
      },
      {
        id: 'T2',
        steps: [
          { sql: 'SELECT balance FROM accounts WHERE id = 1', as: 'c1' },
          { sql: 'UPDATE accounts SET balance = @c1 - 40 WHERE id = 1' },
          { sql: 'UPDATE accounts SET balance = balance + 40 WHERE id = 2' },
        ],
      },
    ],
  },

  // Same predicate read twice around an INSERT by the other transaction: the
  // set of matching rows changes, which is the textbook phantom (IS013).
  'synth:phantom-reread': {
    name: 'phantom-reread',
    tables: { orders: { rows: [{ id: 1, customer: 7, status: 'closed' }] } },
    invariant: { kind: 'count', table: 'orders', where: { column: 'status', equals: 'open' }, op: '<=', value: 1 },
    transactions: [
      {
        id: 'T1',
        steps: [
          { sql: "SELECT COUNT(*) FROM orders WHERE status = 'open'", as: 'c1' },
          { sql: "SELECT COUNT(*) FROM orders WHERE status = 'open'", as: 'c2' },
          { sql: "INSERT INTO orders (id, customer, status) VALUES (2, 7, 'open')", when: { ref: 'c1', op: '==', value: 0 } },
        ],
      },
      {
        id: 'T2',
        steps: [
          { sql: "SELECT COUNT(*) FROM orders WHERE status = 'open'", as: 'd1' },
          { sql: "INSERT INTO orders (id, customer, status) VALUES (3, 7, 'open')", when: { ref: 'd1', op: '==', value: 0 } },
        ],
      },
    ],
  },

  // Write skew plus a third transaction that fights for one of the same rows:
  // under snapshot isolation some schedules abort on the write conflict (IS020)
  // while others still commit both skew writes.
  'synth:skew-plus-conflict': {
    name: 'skew-plus-conflict',
    tables: { doctors: { rows: [{ id: 1, on_call: 1 }, { id: 2, on_call: 1 }] } },
    invariant: { kind: 'count', table: 'doctors', where: { column: 'on_call', equals: 1 }, op: '>=', value: 1 },
    transactions: [
      {
        id: 'T1',
        steps: [
          { sql: 'SELECT on_call FROM doctors WHERE id = 2', as: 'peer' },
          { sql: 'UPDATE doctors SET on_call = 0 WHERE id = 1', when: { ref: 'peer', op: '==', value: 1 } },
        ],
      },
      {
        id: 'T2',
        steps: [
          { sql: 'SELECT on_call FROM doctors WHERE id = 1', as: 'peer' },
          { sql: 'UPDATE doctors SET on_call = 0 WHERE id = 2', when: { ref: 'peer', op: '==', value: 1 } },
        ],
      },
      {
        id: 'T3',
        steps: [{ sql: 'UPDATE doctors SET on_call = 1 WHERE id = 1' }],
      },
    ],
  },

  // Six transactions: exhaustive serial orders stop at 5!, so the reachability
  // check has to say out loud that it degraded (IS044).
  'synth:six-txns': {
    name: 'six-txns',
    tables: {
      counters: {
        rows: [{ id: 1, value: 0 }, { id: 2, value: 0 }, { id: 3, value: 0 }, { id: 4, value: 0 }, { id: 5, value: 0 }, { id: 6, value: 0 }],
      },
    },
    invariant: { kind: 'sum', table: 'counters', column: 'value', op: '>=', value: 0 },
    transactions: [1, 2, 3, 4, 5, 6].map((i) => ({
      id: `T${i}`,
      steps: [{ sql: `UPDATE counters SET value = value + 1 WHERE id = ${i}` }],
    })),
  },

  // A row arrives without the column the invariant is computed over. "No value"
  // is not "holds" — the run has to abstain rather than call it protected.
  'synth:non-numeric-column': {
    name: 'non-numeric-column',
    tables: { accounts: { rows: [{ id: 1, balance: 100, status: 'open' }, { id: 2, balance: 50, status: 'open' }] } },
    invariant: { kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 150 },
    transactions: [
      { id: 'T1', steps: [{ sql: "INSERT INTO accounts (id, status) VALUES (3, 'open')" }] },
    ],
  },
};

export const WITNESSES = [
  { id: 'fixture:broken-serially', kind: 'check', file: 'broken-serially', level: 'read-committed', codes: ['IS001'] },
  { id: 'fixture:transfer-lost-update', kind: 'check', file: 'transfer-lost-update', level: 'read-committed', codes: ['IS002', 'IS010'] },
  { id: 'synth:mixed-touch', kind: 'check', synth: 'synth:mixed-touch', level: 'read-committed', codes: ['IS003'] },
  { id: 'fixture:oncall-write-skew', kind: 'check', file: 'oncall-write-skew', level: 'read-committed', codes: ['IS011'] },
  { id: 'synth:double-read-stale', kind: 'check', synth: 'synth:double-read-stale', level: 'read-committed', codes: ['IS012'], opts: { maxCounterexamples: 16 } },
  { id: 'synth:phantom-reread', kind: 'check', synth: 'synth:phantom-reread', level: 'read-committed', codes: ['IS013'], opts: { maxCounterexamples: 16 } },
  { id: 'synth:skew-plus-conflict', kind: 'check', synth: 'synth:skew-plus-conflict', level: 'repeatable-read', codes: ['IS020'] },
  { id: 'fixture:oncall-write-skew@serializable', kind: 'check', file: 'oncall-write-skew', level: 'serializable', codes: ['IS021'] },
  { id: 'fixture:transfer-atomic@read-committed', kind: 'check', file: 'transfer-atomic', level: 'read-committed', codes: ['IS022'] },
  { id: 'fixture:transfer-lost-update@repeatable-read', kind: 'check', file: 'transfer-lost-update', level: 'repeatable-read', codes: ['IS030'] },
  { id: 'ladder:transfer-atomic@serializable', kind: 'ladder', file: 'transfer-atomic', level: 'serializable', codes: ['IS031'] },
  { id: 'fixture:too-large', kind: 'check', file: 'too-large', level: 'read-committed', codes: ['IS040'] },
  { id: 'fixture:unsupported-statement', kind: 'check', file: 'unsupported-delete', level: 'read-committed', codes: ['IS041'] },
  { id: 'fixture:empty', kind: 'check', file: 'empty', level: 'read-committed', codes: ['IS042'] },
  { id: 'mutation:graph-without-cycle', kind: 'mutation', codes: ['IS043'] },
  { id: 'synth:six-txns', kind: 'check', synth: 'synth:six-txns', level: 'read-committed', codes: ['IS044'] },
  { id: 'synth:non-numeric-column', kind: 'check', synth: 'synth:non-numeric-column', level: 'read-committed', codes: ['IS045'] },
];

export function witnessById(id) {
  const w = WITNESSES.find((x) => x.id === id);
  if (!w) throw new Error(`no witness registered for ${id}`);
  return w;
}

// Returns { id, kind, codes, verdict, exitCode, codesSeen } — `codes` is what the
// witness promised, `codesSeen` is what the run actually emitted. The difference
// is the whole point of the file.
export function runWitness(w) {
  if (w.kind === 'mutation') {
    return { id: w.id, kind: 'mutation', codes: w.codes, codesSeen: [], verdict: null, exitCode: null };
  }
  // Fixture witnesses go through the same loader the CLI uses, so a witness can
  // never pass on a code path the user does not have.
  let spec;
  let abstention = null;
  if (w.synth) {
    spec = normalizeWorkload(SYNTH[w.synth], { level: w.level });
  } else {
    const loaded = loadWorkload(fixturePath(w.file), w.level);
    spec = loaded.spec;
    abstention = loaded.abstention;
  }
  if (abstention) {
    return {
      id: w.id, kind: w.kind, codes: w.codes, codesSeen: [abstention.code], verdict: 'unknown', exitCode: 3,
    };
  }
  if (w.kind === 'ladder') {
    const l = ladder(spec, w.opts || {});
    const seen = new Set();
    for (const s of l.steps) for (const f of s.result.findings) seen.add(f.code);
    if (l.comparison && l.comparison.code) seen.add(l.comparison.code);
    return {
      id: w.id,
      kind: 'ladder',
      codes: w.codes,
      codesSeen: [...seen].sort(),
      verdict: l.weakest,
      exitCode: l.weakest ? 0 : l.broken ? 1 : 3,
    };
  }
  const serial = serialReachability(spec);
  const exploration = explore(spec, w.opts || {});
  const result = decide(spec, exploration, serial);
  return {
    id: w.id,
    kind: 'check',
    codes: w.codes,
    codesSeen: result.findings.map((f) => f.code),
    verdict: result.verdict,
    exitCode: { protected: 0, vulnerable: 1, broken: 1, unknown: 3 }[result.verdict],
  };
}

export function runAllWitnesses() {
  return WITNESSES.map(runWitness);
}
