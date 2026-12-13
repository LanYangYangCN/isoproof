// 弃权语义：证据不足的四种形状，以及"不可计算"不能算"成立"。
//
// 这一组测试存在的理由：IS041/IS042/IS045 都是"拒绝下结论"的分支，而拒绝
// 下结论最容易写成"其实还是下了结论"（比如把空表 sum 当成 0、把不可计算
// 当成违反）。所以每条都要断言到 code + verdict + 退出码三件事。

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { normalizeWorkload, invariantState } from '../src/spec.mjs';
import { explore } from '../src/explore.mjs';
import { serialReachability } from '../src/serial.mjs';
import { decide, VERDICTS, exitCodeFor } from '../src/verdict.mjs';
import { ladder } from '../src/ladder.mjs';
import { renderLadder } from '../src/report.mjs';
import { RULES } from '../src/rules.mjs';
import { WITNESSES, runWitness } from '../examples/witnesses.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = `${root}bin/isoproof.mjs`;
const fixture = (name) => `${root}examples/fixtures/${name}.json`;

function judge(raw, level = 'read-committed', opts = {}) {
  const spec = normalizeWorkload(raw, { level });
  const serial = serialReachability(spec);
  const exploration = explore(spec, opts);
  return decide(spec, exploration, serial);
}

const base = {
  tables: { accounts: { rows: [{ id: 1, balance: 100 }, { id: 2, balance: 50 }] } },
  invariant: { kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 150 },
};

test('空 transactions → IS042 / UNKNOWN / 退出码 3（不是用法错误）', () => {
  const r = judge({ ...base, transactions: [] });
  assert.equal(r.verdict, VERDICTS.UNKNOWN);
  assert.deepEqual(r.findings.map((f) => f.code), ['IS042']);
  assert.equal(exitCodeFor(r.verdict), 3);
});

test('空负载走 CLI 是退出码 3，不是 2', () => {
  const r = spawnSync(process.execPath, [cli, 'check', fixture('empty')], { encoding: 'utf8' });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /IS042/);
  assert.match(r.stdout, /UNKNOWN/);
});

test('不支持的语句 → IS041 / UNKNOWN / 退出码 3，且点出是哪条语句', () => {
  const r = spawnSync(process.execPath, [cli, 'check', fixture('unsupported-delete')], { encoding: 'utf8' });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /IS041/);
  assert.match(r.stdout, /DELETE FROM accounts WHERE id = 1/);
  assert.match(r.stdout, /UNKNOWN（退出码 3）/);
});

test('不支持的语句不会退回成用法错误（退出码 2 只能给真坏文件）', () => {
  const r = spawnSync(process.execPath, [cli, 'check', fixture('unsupported-delete')], { encoding: 'utf8' });
  assert.notEqual(r.status, 2);
});

test('invariantState 三值：可算/不可算分开，不可算不冒充 false', () => {
  const rows = new Map([['1', { id: 1, balance: 100 }]]);
  const ok = invariantState({ kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 100 }, new Map([['accounts', rows]]));
  assert.equal(ok.computable, true);
  assert.equal(ok.value, 100);
  assert.equal(ok.holds, true);

  const empty = invariantState({ kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 0 }, new Map([['accounts', new Map()]]));
  assert.equal(empty.computable, false);
  assert.equal(empty.value, null);
  assert.match(empty.reason, /empty/);

  const bad = invariantState(
    { kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 0 },
    new Map([['accounts', new Map([['1', { id: 1, status: 'open' }]])]]),
  );
  assert.equal(bad.computable, false);
  assert.match(bad.reason, /no numeric balance/);
});

test('count 在空表上是可算的（0），不能跟 sum 一样弃权', () => {
  const st = invariantState(
    { kind: 'count', table: 'orders', where: { column: 'status', equals: 'open' }, op: '<=', value: 1 },
    new Map([['orders', new Map()]]),
  );
  assert.equal(st.computable, true);
  assert.equal(st.value, 0);
  assert.equal(st.holds, true);
});

test('不变量在某次提交时不可算 → IS045 / UNKNOWN，绝不报 PROTECTED', () => {
  const r = judge({
    tables: { accounts: { rows: [{ id: 1, balance: 100, status: 'open' }] } },
    invariant: { kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 100 },
    transactions: [{ id: 'T1', steps: [{ sql: "INSERT INTO accounts (id, status) VALUES (2, 'open')" }] }],
  });
  assert.equal(r.verdict, VERDICTS.UNKNOWN);
  assert.deepEqual(r.findings.map((f) => f.code), ['IS045']);
  assert.match(r.findings[0].message, /no numeric balance/);
});

test('不可算 + 真违反同时存在时，真违反优先（反例是硬证据）', () => {
  const r = judge({
    tables: { accounts: { rows: [{ id: 1, balance: 100 }, { id: 2, balance: 50 }] } },
    invariant: { kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 150 },
    transactions: [
      {
        id: 'T1',
        steps: [
          { sql: 'SELECT balance FROM accounts WHERE id = 1', as: 'b' },
          { sql: 'UPDATE accounts SET balance = @b - 100 WHERE id = 1' },
          { sql: 'UPDATE accounts SET balance = balance + 100 WHERE id = 2' },
        ],
      },
      {
        id: 'T2',
        steps: [
          { sql: 'SELECT balance FROM accounts WHERE id = 1', as: 'b' },
          { sql: 'UPDATE accounts SET balance = @b - 50 WHERE id = 1' },
          { sql: 'UPDATE accounts SET balance = balance + 50 WHERE id = 2' },
        ],
      },
    ],
  });
  assert.equal(r.verdict, VERDICTS.VULNERABLE);
  assert.ok(!r.findings.some((f) => f.code === 'IS045'));
});

test('阶梯的"声明 vs 需要"是结构化字段，不是渲染器里的模板字符串', () => {
  const spec = normalizeWorkload(
    {
      tables: { accounts: { rows: [{ id: 1, balance: 100 }, { id: 2, balance: 50 }] } },
      invariant: { kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 150 },
      transactions: [
        {
          id: 'T1',
          steps: [
            { sql: 'UPDATE accounts SET balance = balance - 10 WHERE id = 1' },
            { sql: 'UPDATE accounts SET balance = balance + 10 WHERE id = 2' },
          ],
        },
      ],
    },
    { level: 'serializable' },
  );
  const l = ladder(spec);
  assert.equal(l.comparison.delta, 'stronger');
  assert.equal(l.comparison.code, 'IS031');
  assert.equal(l.comparison.declared, 'serializable');
  assert.equal(l.comparison.weakest, 'read-committed');
});

test('没声明级别时 comparison 为 null（不猜用户想要什么）', () => {
  const spec = normalizeWorkload(
    {
      tables: { accounts: { rows: [{ id: 1, balance: 100 }] } },
      invariant: { kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 100 },
      transactions: [{ id: 'T1', steps: [{ sql: 'UPDATE accounts SET balance = balance + 0 WHERE id = 1' }] }],
    },
  );
  const l = ladder(spec);
  assert.equal(l.comparison, null);
});

test('阶梯：声明级别不足时报 weaker/IS002（不是 stronger）', () => {
  const spec = normalizeWorkload(
    {
      tables: { accounts: { rows: [{ id: 1, balance: 100 }, { id: 2, balance: 50 }] } },
      invariant: { kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 150 },
      transactions: [
        {
          id: 'T1',
          steps: [
            { sql: 'SELECT balance FROM accounts WHERE id = 1', as: 'b' },
            { sql: 'UPDATE accounts SET balance = @b - 100 WHERE id = 1' },
            { sql: 'UPDATE accounts SET balance = balance + 100 WHERE id = 2' },
          ],
        },
        {
          id: 'T2',
          steps: [
            { sql: 'SELECT balance FROM accounts WHERE id = 1', as: 'b' },
            { sql: 'UPDATE accounts SET balance = @b - 50 WHERE id = 1' },
            { sql: 'UPDATE accounts SET balance = balance + 50 WHERE id = 2' },
          ],
        },
      ],
    },
    { level: 'read-committed' },
  );
  const l = ladder(spec);
  assert.equal(l.weakest, 'repeatable-read');
  assert.equal(l.comparison.delta, 'weaker');
  assert.equal(l.comparison.code, 'IS002');
});

test('渲染：stronger 行必须出现 IS031（键名/文案契约）', () => {
  const spec = normalizeWorkload(
    {
      tables: { accounts: { rows: [{ id: 1, balance: 100 }, { id: 2, balance: 50 }] } },
      invariant: { kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 150 },
      transactions: [
        {
          id: 'T1',
          steps: [
            { sql: 'UPDATE accounts SET balance = balance - 10 WHERE id = 1' },
            { sql: 'UPDATE accounts SET balance = balance + 10 WHERE id = 2' },
          ],
        },
      ],
    },
    { level: 'serializable' },
  );
  const text = renderLadder(ladder(spec), spec);
  assert.match(text, /最弱可用级别：read-committed/);
  assert.match(text, /当前声明：serializable（IS031/);
  assert.doesNotMatch(text, /IS002/);
});

test('渲染：weaker 行必须出现 IS002，且不出现 IS031', () => {
  const spec = normalizeWorkload(
    {
      tables: { accounts: { rows: [{ id: 1, balance: 100 }, { id: 2, balance: 50 }] } },
      invariant: { kind: 'sum', table: 'accounts', column: 'balance', op: '==', value: 150 },
      transactions: [
        {
          id: 'T1',
          steps: [
            { sql: 'SELECT balance FROM accounts WHERE id = 1', as: 'b' },
            { sql: 'UPDATE accounts SET balance = @b - 100 WHERE id = 1' },
            { sql: 'UPDATE accounts SET balance = balance + 100 WHERE id = 2' },
          ],
        },
        {
          id: 'T2',
          steps: [
            { sql: 'SELECT balance FROM accounts WHERE id = 1', as: 'b' },
            { sql: 'UPDATE accounts SET balance = @b - 50 WHERE id = 1' },
            { sql: 'UPDATE accounts SET balance = balance + 50 WHERE id = 2' },
          ],
        },
      ],
    },
    { level: 'read-committed' },
  );
  const text = renderLadder(ladder(spec), spec);
  assert.match(text, /当前声明：read-committed（IS002/);
  assert.doesNotMatch(text, /IS031/);
});

test('规则表里每个 witness 都真的注册过（拼错就红）', () => {
  const ids = new Set(WITNESSES.map((w) => w.id));
  for (const r of RULES) {
    assert.ok(r.witness, `${r.code} 没有 witness`);
    assert.ok(ids.has(r.witness), `${r.code} 的 witness ${r.witness} 不在见证表里`);
  }
});

test('每条规则都有见证，且非变异见证真的会触发它', () => {
  const byId = new Map(WITNESSES.map((w) => [w.id, w]));
  for (const r of RULES) {
    const w = byId.get(r.witness);
    const out = runWitness(w);
    if (w.kind === 'mutation') continue;
    assert.ok(out.codesSeen.includes(r.code), `${r.code} 在见证 ${w.id} 里没有出现：${out.codesSeen.join(',')}`);
  }
});
