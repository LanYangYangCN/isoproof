import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeWorkload } from '../src/spec.mjs';
import { serialReachability, isSeriallyReachable, signatureOf, MAX_EXHAUSTIVE_TXNS } from '../src/serial.mjs';
import { pinLevel } from '../src/ladder.mjs';
import { explore } from '../src/explore.mjs';

function load(name) {
  const raw = JSON.parse(readFileSync(new URL(`../examples/fixtures/${name}.json`, import.meta.url), 'utf8'));
  return normalizeWorkload(raw);
}

test('两个事务 → 两个串行顺序', () => {
  const r = serialReachability(load('transfer-atomic'));
  assert.equal(r.orderCount, 2);
  assert.equal(r.capped, false);
  assert.deepEqual(r.runs.map((x) => x.labels.join('>')), ['T1>T2', 'T2>T1']);
});

test('原子转账的串行终态是 sum=150', () => {
  const r = serialReachability(load('transfer-atomic'));
  for (const run of r.runs) {
    assert.equal(run.violated, false);
    assert.equal(run.finalState.get('accounts').get('1').balance + run.finalState.get('accounts').get('2').balance, 150);
  }
});

test('丢失更新的并发终态不被任何串行顺序产生', () => {
  const spec = pinLevel(load('transfer-lost-update'), 'read-committed');
  const serial = serialReachability(spec);
  const r = explore(spec);
  assert.equal(isSeriallyReachable(serial, r.counterexamples[0].finalState), false);
});

test('串行终态自己一定可达，且原子转账并发下没有反例', () => {
  const spec = pinLevel(load('transfer-atomic'), 'read-committed');
  const serial = serialReachability(spec);
  assert.equal(isSeriallyReachable(serial, serial.runs[0].finalState), true);
  assert.equal(explore(spec).violations, 0);
});

test('串行执行也会应用 guard：幻读负载在 T1→T2 下不破坏不变量', () => {
  const r = serialReachability(load('inventory-phantom'));
  assert.equal(r.anyViolated, false);
});

test('串行顺序超过 5 个事务时封顶并显式标记', () => {
  const raw = JSON.parse(readFileSync(new URL('../examples/fixtures/transfer-atomic.json', import.meta.url), 'utf8'));
  raw.transactions = Array.from({ length: 6 }, (_, i) => ({
    id: `T${i + 1}`,
    steps: [{ sql: 'UPDATE accounts SET balance = balance + 1 WHERE id = 1' }],
  }));
  const spec = normalizeWorkload(raw);
  const r = serialReachability(spec);
  assert.equal(r.capped, true);
  assert.equal(r.orderCount, 1);
  assert.equal(spec.txns.length, 6);
  assert.equal(MAX_EXHAUSTIVE_TXNS, 5);
});

test('signatureOf 与插入顺序无关', () => {
  const a = new Map([['t', new Map([['1', { id: 1, v: 2 }], ['2', { id: 2, v: 3 }]])]]);
  const b = new Map([['t', new Map([['2', { id: 2, v: 3 }], ['1', { id: 1, v: 2 }]])]]);
  assert.equal(signatureOf(a), signatureOf(b));
});
