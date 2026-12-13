import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeWorkload } from '../src/spec.mjs';
import { explore } from '../src/explore.mjs';
import { pinLevel } from '../src/ladder.mjs';
import { analyzeHistory } from '../src/anomaly.mjs';

function counterexample(name, level) {
  const raw = JSON.parse(readFileSync(new URL(`../examples/fixtures/${name}.json`, import.meta.url), 'utf8'));
  const spec = pinLevel(normalizeWorkload(raw), level);
  const r = explore(spec);
  assert.ok(r.counterexamples.length >= 1, `${name}/${level} 应该有反例`);
  return analyzeHistory(r.counterexamples[0].events);
}

test('丢失更新：冲突图有环，分类为 lost-update', () => {
  const a = counterexample('transfer-lost-update', 'read-committed');
  assert.equal(a.serializable, false);
  assert.deepEqual(a.cycle, [0, 1]);
  assert.equal(a.kind, 'lost-update');
  assert.equal(a.lostUpdate.table, 'accounts');
  assert.deepEqual(a.lostUpdate.txns, [0, 1]);
});

test('丢失更新的图里既有 ww 也有 rw 边', () => {
  const a = counterexample('transfer-lost-update', 'read-committed');
  const types = new Set(a.edges.map((e) => e.type));
  assert.ok(types.has('ww'));
  assert.ok(types.has('rw'));
});

test('写偏斜：环存在、写集不相交，分类为 write-skew', () => {
  const a = counterexample('oncall-write-skew', 'repeatable-read');
  assert.equal(a.serializable, false);
  assert.equal(a.kind, 'write-skew');
  assert.equal(a.lostUpdate, null);
  assert.deepEqual(a.cycle.slice().sort(), [0, 1]);
});

test('幻读：谓词边（rw-pred）把两个 INSERT 连成环', () => {
  const a = counterexample('inventory-phantom', 'read-committed');
  const preds = a.edges.filter((e) => e.type === 'rw-pred');
  assert.equal(preds.length, 2);
  assert.equal(a.serializable, false);
  assert.equal(a.kind, 'write-skew');
});

test('单事务历史是可串行化的', () => {
  const a = analyzeHistory([
    { type: 'read', txn: 0, table: 't', keys: ['1'], values: [{ key: '1', values: { id: 1, v: 1 }, writer: 'INIT', seq: 0 }], predicate: null },
    { type: 'write', txn: 0, table: 't', key: '1', column: 'v', before: 1, after: 2, rowBefore: { id: 1, v: 1 }, rowAfter: { id: 1, v: 2 } },
    { type: 'commit', txn: 0, seq: 1 },
  ]);
  assert.equal(a.serializable, true);
  assert.equal(a.cycle, null);
  assert.equal(a.kind, 'other');
});

test('只有 ww 边的两事务是可串行化的（先后写同一行）', () => {
  const a = analyzeHistory([
    { type: 'write', txn: 0, table: 't', key: '1', column: 'v', before: 1, after: 2, rowBefore: { id: 1, v: 1 }, rowAfter: { id: 1, v: 2 } },
    { type: 'commit', txn: 0, seq: 1 },
    { type: 'write', txn: 1, table: 't', key: '1', column: 'v', before: 2, after: 3, rowBefore: { id: 1, v: 2 }, rowAfter: { id: 1, v: 3 } },
    { type: 'commit', txn: 1, seq: 2 },
  ]);
  assert.equal(a.serializable, true);
  assert.equal(a.edges.filter((e) => e.type === 'ww').length, 1);
});

test('被中止的事务不参与冲突图', () => {
  const a = analyzeHistory([
    { type: 'write', txn: 0, table: 't', key: '1', column: 'v', before: 1, after: 2, rowBefore: { id: 1, v: 1 }, rowAfter: { id: 1, v: 2 } },
    { type: 'abort', txn: 0, reason: 'write-conflict' },
    { type: 'write', txn: 1, table: 't', key: '1', column: 'v', before: 1, after: 3, rowBefore: { id: 1, v: 1 }, rowAfter: { id: 1, v: 3 } },
    { type: 'commit', txn: 1, seq: 1 },
  ]);
  assert.equal(a.edges.length, 0);
  assert.deepEqual(a.aborted, [0]);
  assert.deepEqual(a.committed, [1]);
});
