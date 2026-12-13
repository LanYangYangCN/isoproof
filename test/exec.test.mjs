import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWorkload } from '../src/spec.mjs';
import {
  createState, executeStep, blockingTxns, cloneState, EvalError,
} from '../src/exec.mjs';
import { visibleVersion } from '../src/store.mjs';

function specOf(transactions, extra = {}) {
  return normalizeWorkload({
    name: 'unit',
    tables: { t: { rows: [{ id: 1, v: 10 }, { id: 2, v: 5 }] } },
    invariant: { kind: 'sum', table: 't', column: 'v', op: '==', value: 15 },
    transactions,
    ...extra,
  });
}

function step(state, i) {
  return executeStep(state, state.txns[i]);
}

function lastRead(state) {
  return state.events.filter((e) => e.type === 'read').at(-1);
}

test('READ COMMITTED：语句级快照能看到别人刚提交的值', () => {
  const spec = specOf([
    { id: 'T1', isolation: 'rc', steps: [{ sql: 'UPDATE t SET v = 99 WHERE id = 1' }] },
    { id: 'T2', isolation: 'rc', steps: [{ sql: 'SELECT v FROM t WHERE id = 1' }, { sql: 'SELECT v FROM t WHERE id = 1' }] },
  ]);
  const s = createState(spec);
  step(s, 1);
  const first = lastRead(s).values[0].values.v;
  step(s, 0);
  step(s, 1);
  const second = lastRead(s).values[0].values.v;
  assert.equal(first, 10);
  assert.equal(second, 99);
});

test('REPEATABLE READ：事务级快照看不到之后提交的值', () => {
  const spec = specOf([
    { id: 'T1', isolation: 'rr', steps: [{ sql: 'UPDATE t SET v = 99 WHERE id = 1' }] },
    { id: 'T2', isolation: 'rr', steps: [{ sql: 'SELECT v FROM t WHERE id = 1' }, { sql: 'SELECT v FROM t WHERE id = 1' }] },
  ]);
  const s = createState(spec);
  step(s, 1);
  step(s, 0);
  step(s, 1);
  const second = lastRead(s).values[0].values.v;
  assert.equal(second, 10);
});

test('SNAPSHOT：写冲突让后写者回滚，而不是覆盖', () => {
  const spec = specOf([
    { id: 'T1', isolation: 'rr', steps: [{ sql: 'SELECT v FROM t WHERE id = 1' }, { sql: 'UPDATE t SET v = v + 1 WHERE id = 1' }] },
    { id: 'T2', isolation: 'rr', steps: [{ sql: 'SELECT v FROM t WHERE id = 1' }, { sql: 'UPDATE t SET v = v + 1 WHERE id = 1' }] },
  ]);
  const s = createState(spec);
  step(s, 1);
  step(s, 0);
  step(s, 0);
  const r = step(s, 1);
  assert.equal(r.kind, 'aborted');
  assert.equal(r.reason, 'write-conflict');
  assert.equal(s.txns[1].state, 'aborted');
  assert.equal(s.events.at(-1).type, 'abort');
});

test('READ COMMITTED：同样的交错不回滚（所以才会丢更新）', () => {
  const spec = specOf([
    { id: 'T1', isolation: 'rc', steps: [{ sql: 'SELECT v FROM t WHERE id = 1' }, { sql: 'UPDATE t SET v = v + 1 WHERE id = 1' }] },
    { id: 'T2', isolation: 'rc', steps: [{ sql: 'SELECT v FROM t WHERE id = 1' }, { sql: 'UPDATE t SET v = v + 1 WHERE id = 1' }] },
  ]);
  const s = createState(spec);
  step(s, 1);
  step(s, 0);
  step(s, 0);
  const r = step(s, 1);
  assert.equal(r.kind, 'update');
  assert.equal(s.txns[1].state, 'committed');
});

test('行写锁：未提交的写会让别人的写被挡住', () => {
  const spec = specOf([
    { id: 'T1', isolation: 'rc', steps: [{ sql: 'UPDATE t SET v = v + 1 WHERE id = 1' }, { sql: 'SELECT v FROM t WHERE id = 1' }] },
    { id: 'T2', isolation: 'rc', steps: [{ sql: 'UPDATE t SET v = v + 1 WHERE id = 1' }] },
  ]);
  const s = createState(spec);
  step(s, 0);
  const blockers = blockingTxns(s, s.txns[1], s.txns[1].steps[0].op);
  assert.deepEqual(blockers, [0]);
});

test('行写锁：提交后释放', () => {
  const spec = specOf([
    { id: 'T1', isolation: 'rc', steps: [{ sql: 'UPDATE t SET v = v + 1 WHERE id = 1' }] },
    { id: 'T2', isolation: 'rc', steps: [{ sql: 'UPDATE t SET v = v + 1 WHERE id = 1' }] },
  ]);
  const s = createState(spec);
  step(s, 0);
  assert.deepEqual(blockingTxns(s, s.txns[1], s.txns[1].steps[0].op), []);
});

test('读自己的写：缓冲区优先于已提交版本', () => {
  const spec = specOf([
    { id: 'T1', isolation: 'rc', steps: [{ sql: 'UPDATE t SET v = 42 WHERE id = 1' }, { sql: 'SELECT v FROM t WHERE id = 1' }] },
  ]);
  const s = createState(spec);
  step(s, 0);
  step(s, 0);
  assert.equal(lastRead(s).values[0].values.v, 42);
});

test('提交是原子的：多行共用一个 commitSeq', () => {
  const spec = specOf([
    { id: 'T1', isolation: 'rc', steps: [{ sql: 'UPDATE t SET v = 1 WHERE id = 1' }, { sql: 'UPDATE t SET v = 2 WHERE id = 2' }] },
  ]);
  const s = createState(spec);
  step(s, 0);
  step(s, 0);
  const a = visibleVersion(s.store, 't', '1', Infinity);
  const b = visibleVersion(s.store, 't', '2', Infinity);
  assert.equal(a.seq, b.seq);
  assert.equal(a.seq, 1);
});

test('INSERT 重复 id 是用法错误，不是静默覆盖', () => {
  const spec = specOf([
    { id: 'T1', isolation: 'rc', steps: [{ sql: "INSERT INTO t (id, v) VALUES (1, 0)" }] },
  ]);
  const s = createState(spec);
  assert.throws(() => step(s, 0), EvalError);
});

test('guard 为假时整步跳过，事务照常提交', () => {
  const spec = specOf([
    {
      id: 'T1',
      isolation: 'rc',
      steps: [
        { sql: 'SELECT v FROM t WHERE id = 1', as: 'v' },
        { sql: 'UPDATE t SET v = 0 WHERE id = 2', when: { ref: 'v', op: '==', value: 999 } },
      ],
    },
  ]);
  const s = createState(spec);
  step(s, 0);
  step(s, 0);
  assert.equal(s.txns[0].state, 'committed');
  assert.equal(s.events.filter((e) => e.type === 'skip').length, 1);
  assert.equal(s.events.filter((e) => e.type === 'write').length, 0);
});

test('guard 绑定为 null 时条件不成立（空结果不能授权写）', () => {
  const spec = specOf([
    {
      id: 'T1',
      isolation: 'rc',
      steps: [
        { sql: 'SELECT v FROM t WHERE id = 77', as: 'v' },
        { sql: 'UPDATE t SET v = 0 WHERE id = 1', when: { ref: 'v', op: '!=', value: 1 } },
      ],
    },
  ]);
  const s = createState(spec);
  step(s, 0);
  step(s, 0);
  assert.equal(s.events.filter((e) => e.type === 'write').length, 0);
});

test('guard 引用未设置的绑定是错误', () => {
  const spec = specOf([
    { id: 'T1', isolation: 'rc', steps: [{ sql: 'UPDATE t SET v = 0 WHERE id = 1', when: { ref: 'ghost', op: '==', value: 1 } }] },
  ]);
  const s = createState(spec);
  assert.throws(() => step(s, 0), EvalError);
});

test('cloneState 是深拷贝：分支互不影响', () => {
  const spec = specOf([
    { id: 'T1', isolation: 'rc', steps: [{ sql: 'UPDATE t SET v = 1 WHERE id = 1' }, { sql: 'SELECT v FROM t WHERE id = 1' }] },
  ]);
  const s = createState(spec);
  step(s, 0);
  const copy = cloneState(s);
  step(copy, 0);
  assert.equal(s.txns[0].pc, 1);
  assert.equal(copy.txns[0].pc, 2);
  assert.equal(s.txns[0].state, 'active');
  assert.equal(copy.txns[0].state, 'committed');
});

test('未声明的绑定类型（数组）不能进 SET', () => {
  const spec = specOf([
    {
      id: 'T1',
      isolation: 'rc',
      steps: [
        { sql: 'SELECT v FROM t', as: 'rows' },
        { sql: 'UPDATE t SET v = @rows WHERE id = 1' },
      ],
    },
  ]);
  const s = createState(spec);
  step(s, 0);
  assert.throws(() => step(s, 0), EvalError);
});
