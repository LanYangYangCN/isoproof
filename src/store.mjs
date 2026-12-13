// Versioned store: committed data only.
//
// Uncommitted writes live in each transaction's private buffer, never here.
// That single decision is what makes the visibility rules of every level
// expressible as "which commitSeq am I allowed to see" — and it keeps
// dirty reads structurally impossible, which matches every engine that
// implements READ COMMITTED or stronger.

export const INIT_WRITER = 'INIT';

export function createStore(tables) {
  const store = { tables: new Map(), commitSeq: 0 };
  for (const [name, def] of tables) {
    const rows = new Map();
    for (const [key, values] of def.rows) {
      rows.set(key, [{ values: { ...values }, writer: INIT_WRITER, seq: 0 }]);
    }
    store.tables.set(name, rows);
  }
  return store;
}

export function cloneStore(store) {
  const tables = new Map();
  for (const [name, rows] of store.tables) {
    const copy = new Map();
    for (const [key, versions] of rows) copy.set(key, versions.slice());
    tables.set(name, copy);
  }
  return { tables, commitSeq: store.commitSeq };
}

// snap === Infinity means "latest committed".
export function visibleVersion(store, table, key, snap) {
  const rows = store.tables.get(table);
  if (!rows) return undefined;
  const versions = rows.get(key);
  if (!versions) return undefined;
  for (let i = versions.length - 1; i >= 0; i -= 1) {
    if (versions[i].seq <= snap) return versions[i];
  }
  return undefined;
}

export function visibleRows(store, table, snap) {
  const rows = store.tables.get(table);
  const out = [];
  if (!rows) return out;
  for (const [key, versions] of rows) {
    for (let i = versions.length - 1; i >= 0; i -= 1) {
      if (versions[i].seq <= snap) {
        out.push({ key, values: versions[i].values, writer: versions[i].writer, seq: versions[i].seq });
        break;
      }
    }
  }
  out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return out;
}

export function latestSeq(store, table, key) {
  const rows = store.tables.get(table);
  if (!rows) return -1;
  const versions = rows.get(key);
  if (!versions || versions.length === 0) return -1;
  return versions[versions.length - 1].seq;
}

// Applies a transaction buffer atomically: one commitSeq for all rows, so no
// reader can observe half a transaction. This is not a convenience — a
// per-row seq would let READ COMMITTED see a torn commit, which no engine does.
export function applyCommit(store, buffer, writer) {
  if (buffer.size === 0) {
    store.commitSeq += 1;
    return store.commitSeq;
  }
  const seq = store.commitSeq + 1;
  for (const [encoded, values] of buffer) {
    const sep = encoded.indexOf('\u0000');
    const table = encoded.slice(0, sep);
    const key = encoded.slice(sep + 1);
    const rows = store.tables.get(table);
    if (!rows) throw new Error(`commit references unknown table ${table}`);
    const versions = rows.get(key) || [];
    versions.push({ values: { ...values }, writer, seq });
    rows.set(key, versions);
  }
  store.commitSeq = seq;
  return seq;
}

export function snapshotState(store) {
  const out = new Map();
  for (const [name, rows] of store.tables) {
    const flat = new Map();
    for (const [key, versions] of rows) {
      const v = versions[versions.length - 1];
      flat.set(key, v.values);
    }
    out.set(name, flat);
  }
  return out;
}

export function encodeKey(table, key) {
  return `${table}\u0000${key}`;
}

export function decodeKey(encoded) {
  const sep = encoded.indexOf('\u0000');
  return { table: encoded.slice(0, sep), key: encoded.slice(sep + 1) };
}
