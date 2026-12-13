import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWorkload, SpecError, invariantHolds, invariantValue, describeInvariant } from '../src/spec.mjs';

const base = () => ({
  name: 'x',
  tables: { t: { rows: [{ id: 1, v: 10 }, { id: 2, v: 5 }] } },
  invariant: { kind: 'sum', table: 't', column: 'v', op: '==', value: 15 },
  transactions: [{ id: 'T1', steps: [{ sql: 'SELECT v FROM t WHERE id = 1' }] }],
});

test('正常负载归一化', () => {
  const spec = normalizeWorkload(base());
  assert.equal(spec.txns.length, 1);
  assert.equal(spec.level.id, 'read-committed');
  assert.equal(spec.declaredLevel, false);
  assert.equal(spec.totalSteps, 1);
});

test('声明级别会被记录', () => {
  const raw = base();
  raw.isolation = 'rr';
  const spec = normalizeWorkload(raw);
  assert.equal(spec.level.id, 'repeatable-read');
  assert.equal(spec.declaredLevel, true);
});

test('未知级别报错', () => {
  const raw = base();
  raw.isolation = 'read-uncommitted';
  assert.throws(() => normalizeWorkload(raw), SpecError);
});

test('混合级别报错', () => {
  const raw = base();
  raw.transactions = [
    { id: 'T1', isolation: 'rc', steps: [{ sql: 'SELECT v FROM t WHERE id = 1' }] },
    { id: 'T2', isolation: 'rr', steps: [{ sql: 'SELECT v FROM t WHERE id = 2' }] },
  ];
  assert.throws(() => normalizeWorkload(raw), /mixed isolation levels/);
});

test('缺少不变量报错（没有属性就没有证明）', () => {
  const raw = base();
  delete raw.invariant;
  assert.throws(() => normalizeWorkload(raw), /invariant is required/);
});

test('不变量列不存在报错', () => {
  const raw = base();
  raw.invariant.column = 'nope';
  assert.throws(() => normalizeWorkload(raw), SpecError);
});

test('重复 id 报错', () => {
  const raw = base();
  raw.tables.t.rows.push({ id: 1, v: 0 });
  assert.throws(() => normalizeWorkload(raw), /duplicate id/);
});

test('事务数上限', () => {
  const raw = base();
  raw.transactions = Array.from({ length: 7 }, (_, i) => ({ id: `T${i}`, steps: [{ sql: 'SELECT v FROM t WHERE id = 1' }] }));
  assert.throws(() => normalizeWorkload(raw), SpecError);
});

test('未声明表报错', () => {
  const raw = base();
  raw.transactions[0].steps[0].sql = 'SELECT v FROM nope WHERE id = 1';
  assert.throws(() => normalizeWorkload(raw), /undeclared table/);
});

test('guard 形状校验', () => {
  const raw = base();
  raw.transactions[0].steps[0].when = { ref: 'x', op: '~=', value: 1 };
  assert.throws(() => normalizeWorkload(raw), /invalid when guard/);
});

test('guard 引用未绑定的名字运行时才报错', () => {
  const raw = base();
  raw.transactions[0].steps[0].when = { ref: 'ghost', op: '==', value: 1 };
  const spec = normalizeWorkload(raw);
  assert.equal(spec.txns[0].steps[0].when.ref, 'ghost');
});

test('不变量求值：sum / count / min / max', () => {
  const state = new Map([['t', new Map([['1', { id: 1, v: 10 }], ['2', { id: 2, v: 5 }]])]]);
  assert.equal(invariantValue({ kind: 'sum', table: 't', column: 'v' }, state), 15);
  assert.equal(invariantValue({ kind: 'min', table: 't', column: 'v' }, state), 5);
  assert.equal(invariantValue({ kind: 'max', table: 't', column: 'v' }, state), 10);
  assert.equal(invariantValue({ kind: 'count', table: 't', where: null }, state), 2);
  assert.equal(invariantValue({ kind: 'count', table: 't', where: { column: 'v', equals: 5 } }, state), 1);
});

test('不变量：空表的 sum 是"无法计算"而不是 0', () => {
  const state = new Map([['t', new Map()]]);
  assert.equal(invariantValue({ kind: 'sum', table: 't', column: 'v' }, state), null);
  assert.equal(invariantHolds({ kind: 'sum', table: 't', column: 'v', op: '==', value: 0 }, state), false);
});

test('不变量：非数值列无法求 sum', () => {
  const state = new Map([['t', new Map([['1', { id: 1, v: 'a' }]])]]);
  assert.equal(invariantValue({ kind: 'sum', table: 't', column: 'v' }, state), null);
});

test('describeInvariant 覆盖 count 与聚合', () => {
  assert.equal(describeInvariant({ kind: 'count', table: 't', where: { column: 's', equals: 'open' } }), 'count(t WHERE s = "open")');
  assert.equal(describeInvariant({ kind: 'sum', table: 't', column: 'v', op: '==', value: 3 }), 'sum(t.v) == 3');
});
