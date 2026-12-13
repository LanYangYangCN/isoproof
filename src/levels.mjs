// Isolation levels, modelled — not measured.
//
// Every level here is a *model* with an explicit mechanism. The model decides
// what the tool can prove; anything outside the model is reported as an
// abstention, never as "safe". See ARCHITECTURE.md §2 for why each mechanism
// was chosen and what it deliberately leaves out.

export const LEVELS = [
  {
    id: 'read-committed',
    short: 'rc',
    title: 'READ COMMITTED',
    aliases: ['rc', 'read-committed', 'readcommitted'],
    snapshot: 'statement',
    writeConflictCheck: false,
    readLocks: false,
    predicateLocks: false,
    mechanism: 'statement-level snapshot + row write locks',
    guarantee: 'no dirty reads; no lost update inside a single UPDATE statement',
    exposes: 'non-repeatable reads, phantoms, application-level lost updates, write skew',
  },
  {
    id: 'repeatable-read',
    short: 'rr',
    title: 'REPEATABLE READ / SNAPSHOT ISOLATION',
    aliases: ['rr', 'repeatable-read', 'repeatableread', 'snapshot', 'si', 'snapshot-isolation'],
    snapshot: 'transaction',
    writeConflictCheck: true,
    readLocks: false,
    predicateLocks: false,
    mechanism: 'transaction snapshot + first-updater-wins abort',
    guarantee: 'stable reads for the whole transaction; concurrent writes to the same row abort',
    exposes: 'write skew, read-only anomalies, phantoms',
  },
  {
    id: 'serializable',
    short: 'ser',
    title: 'SERIALIZABLE (strict 2PL)',
    aliases: ['ser', 'serializable', '2pl', 'strict-2pl'],
    snapshot: 'latest',
    writeConflictCheck: false,
    readLocks: true,
    predicateLocks: true,
    mechanism: 'strict two-phase locking with row + predicate locks (blocking)',
    guarantee: 'conflict-serializable: no interleaving can produce a non-serial state',
    exposes: 'nothing by construction; pays in blocking and deadlock aborts',
  },
];

const BY_ALIAS = new Map();
for (const level of LEVELS) {
  for (const a of level.aliases) BY_ALIAS.set(a, level);
}

export function resolveLevel(name) {
  if (name == null) return null;
  const key = String(name).trim().toLowerCase();
  return BY_ALIAS.get(key) || null;
}

export function levelById(id) {
  return LEVELS.find((l) => l.id === id) || null;
}

// Weakest first. The ladder relies on this order being the real strength order,
// not the declaration order of the array above.
export const STRENGTH_ORDER = ['read-committed', 'repeatable-read', 'serializable'];
