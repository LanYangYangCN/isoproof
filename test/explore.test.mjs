import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeWorkload } from '../src/spec.mjs';
import { explore } from '../src/explore.mjs';
import { pinLevel } from '../src/ladder.mjs';

function load(name, level) {
  const raw = JSON.parse(readFileSync(new URL(`../examples/fixtures/${name}.json`, import.meta.url), 'utf8'));
  return pinLevel(normalizeWorkload(raw), level);
}

test('原子转账：READ COMMITTED 下 0 次破坏', () => {
  const r = explore(load('transfer-atomic', 'read-committed'));
  assert.equal(r.violations, 0);
  assert.equal(r.truncated, false);
  assert.ok(r.states > 0);
});

test('丢失更新：READ COMMITTED 下找到反例', () => {
  const r = explore(load('transfer-lost-update', 'read-committed'));
  assert.ok(r.violations >= 1);
  assert.equal(r.counterexamples.length >= 1, true);
  const cx = r.counterexamples[0];
  assert.ok(cx.events.some((e) => e.type === 'commit'));
  assert.equal(cx.level, 'read-committed');
});

test('同一负载在 SNAPSHOT 下由写冲突回滚挡住', () => {
  const r = explore(load('transfer-lost-update', 'repeatable-read'));
  assert.equal(r.violations, 0);
  assert.ok(r.aborts >= 1);
});

test('写偏斜：SNAPSHOT 下仍被击穿', () => {
  const r = explore(load('oncall-write-skew', 'repeatable-read'));
  assert.ok(r.violations >= 1);
});

test('写偏斜：2PL 下靠死锁回滚挡住', () => {
  const r = explore(load('oncall-write-skew', 'serializable'));
  assert.equal(r.violations, 0);
  assert.ok(r.deadlocks >= 1);
});

test('幻读：2PL 的谓词锁挡住两个 INSERT', () => {
  const r = explore(load('inventory-phantom', 'serializable'));
  assert.equal(r.violations, 0);
  assert.ok(r.blockedAttempts >= 1 || r.deadlocks >= 1);
});

test('搜索是确定性的：两次运行状态数与反例完全一致', () => {
  const a = explore(load('transfer-lost-update', 'read-committed'));
  const b = explore(load('transfer-lost-update', 'read-committed'));
  assert.equal(a.states, b.states);
  assert.equal(a.schedules, b.schedules);
  assert.equal(a.violations, b.violations);
  assert.deepEqual(
    a.counterexamples[0].events.map((e) => `${e.type}:${e.txn}:${e.key ?? ''}`),
    b.counterexamples[0].events.map((e) => `${e.type}:${e.txn}:${e.key ?? ''}`),
  );
});

test('语句数超过上限：弃权而不是硬跑', () => {
  const r = explore(load('too-large', 'read-committed'));
  assert.equal(r.truncated, true);
  assert.equal(r.truncationReason, 'steps');
  assert.equal(r.states, 0);
});

test('状态数超过上限：弃权而不是声称通过', () => {
  const r = explore(load('oncall-write-skew', 'serializable'), { maxStates: 2 });
  assert.equal(r.truncated, true);
  assert.equal(r.truncationReason, 'states');
});

test('状态数不会少于完整调度数（记忆化只去重，不吞解）', () => {
  const r = explore(load('inventory-phantom', 'read-committed'));
  assert.ok(r.states >= r.schedules);
});

test('反例保留数量受 maxCounterexamples 限制，但计数不受影响', () => {
  const a = explore(load('transfer-lost-update', 'read-committed'), { maxCounterexamples: 1 });
  const b = explore(load('transfer-lost-update', 'read-committed'), { maxCounterexamples: 3 });
  assert.equal(a.violations, b.violations);
  assert.equal(a.counterexamples.length, 1);
  assert.ok(b.counterexamples.length > 1);
});
