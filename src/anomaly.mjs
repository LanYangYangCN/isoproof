// Conflict-graph analysis of one counterexample.
//
// This is the second opinion. The explorer found a state; this module asks the
// classic question instead: is the *history* conflict-serializable? A cycle in
// the ww/wr/rw graph means no serial order could have produced it. When the
// two disagree the caller abstains (IS043) rather than picking a favourite.

export function analyzeHistory(events) {
  const committed = new Set();
  const aborted = new Set();
  for (const e of events) {
    if (e.type === 'commit') committed.add(e.txn);
    if (e.type === 'abort') aborted.add(e.txn);
  }

  const edges = [];
  const seen = new Set();
  const add = (from, to, type, info = {}) => {
    if (from == null || to == null || from === to) return;
    if (!committed.has(from) || !committed.has(to)) return;
    const k = `${from}>${to}:${type}:${info.table || ''}:${info.key || ''}`;
    if (seen.has(k)) return;
    seen.add(k);
    edges.push({ from, to, type, ...info });
  };

  const writes = new Map();
  events.forEach((e, i) => {
    if (e.type !== 'write') return;
    const k = `${e.table}\u0000${e.key}`;
    if (!writes.has(k)) writes.set(k, []);
    writes.get(k).push({ ...e, at: i });
  });

  for (const list of writes.values()) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        add(list[i].txn, list[j].txn, 'ww', { table: list[i].table, key: list[i].key });
      }
    }
  }

  events.forEach((e) => {
    if (e.type !== 'read') return;
    for (const v of e.values) {
      if (typeof v.writer === 'number') add(v.writer, e.txn, 'wr', { table: e.table, key: v.key });
    }
  });

  events.forEach((e, i) => {
    if (e.type !== 'read') return;
    for (const v of e.values) {
      for (let j = i + 1; j < events.length; j += 1) {
        const w = events[j];
        if (w.type === 'write' && w.table === e.table && w.key === v.key) {
          add(e.txn, w.txn, 'rw', { table: e.table, key: v.key });
        }
      }
    }
  });

  // Phantom edges: a write that changes whether a row belongs to a predicate
  // the reader already read. Key-based edges cannot see these, and adding them
  // only when membership actually flips keeps the graph from inventing cycles.
  events.forEach((e, i) => {
    if (e.type !== 'read' || !e.predicate) return;
    for (let j = i + 1; j < events.length; j += 1) {
      const w = events[j];
      if (w.type !== 'write' || w.table !== e.table) continue;
      const beforeIn = w.rowBefore ? w.rowBefore[e.predicate.column] === e.predicate.value : false;
      const afterIn = w.rowAfter ? w.rowAfter[e.predicate.column] === e.predicate.value : false;
      if (beforeIn !== afterIn) add(e.txn, w.txn, 'rw-pred', { table: e.table, key: w.key });
    }
  });

  const nodes = [...committed].sort((a, b) => a - b);
  const adj = new Map(nodes.map((n) => [n, []]));
  for (const e of edges) adj.get(e.from).push(e.to);
  const cycle = findCycle(nodes, adj);

  const lostUpdate = findLostUpdate(events, writes, committed);
  const writeSkew = Boolean(cycle) && writesAreDisjoint(writes, new Set(cycle));

  let kind = 'other';
  if (lostUpdate) kind = 'lost-update';
  else if (writeSkew) kind = 'write-skew';

  return {
    edges,
    cycle,
    serializable: cycle === null,
    lostUpdate,
    writeSkew,
    kind,
    committed: [...committed].sort((a, b) => a - b),
    aborted: [...aborted].sort((a, b) => a - b),
  };
}

function findCycle(nodes, adj) {
  const color = new Map(nodes.map((n) => [n, 0]));
  const stack = [];
  const walk = (n) => {
    color.set(n, 1);
    stack.push(n);
    for (const next of adj.get(n)) {
      if (color.get(next) === 1) {
        const at = stack.indexOf(next);
        return stack.slice(at);
      }
      if (color.get(next) === 0) {
        const found = walk(next);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(n, 2);
    return null;
  };
  for (const n of nodes) {
    if (color.get(n) !== 0) continue;
    const found = walk(n);
    if (found) return found;
  }
  return null;
}

function findLostUpdate(events, writes, committed) {
  for (const [k, list] of writes) {
    const writers = [...new Set(list.map((w) => w.txn))].filter((t) => committed.has(t));
    if (writers.length < 2) continue;
    const [table, key] = k.split('\u0000');
    for (const writer of writers) {
      const firstWrite = list.find((w) => w.txn === writer).at;
      const readBefore = events.some((e, i) => e.type === 'read' && i < firstWrite
        && e.txn === writer && e.table === table && e.keys.includes(key));
      if (readBefore) return { table, key, txns: writers.sort((a, b) => a - b) };
    }
  }
  return null;
}

function writesAreDisjoint(writes, cycleSet) {
  const byTxn = new Map([...cycleSet].map((t) => [t, new Set()]));
  for (const [k, list] of writes) {
    for (const w of list) {
      if (byTxn.has(w.txn)) byTxn.get(w.txn).add(k);
    }
  }
  const txns = [...byTxn.keys()];
  for (let i = 0; i < txns.length; i += 1) {
    for (let j = i + 1; j < txns.length; j += 1) {
      for (const k of byTxn.get(txns[i])) {
        if (byTxn.get(txns[j]).has(k)) return false;
      }
    }
  }
  return true;
}
