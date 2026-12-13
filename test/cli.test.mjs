import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/isoproof.mjs', import.meta.url));
const FIX = (name) => fileURLToPath(new URL(`../examples/fixtures/${name}.json`, import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
}

test('CLI：原子转账退出 0 并打印 PROTECTED', () => {
  const r = run(['check', FIX('transfer-atomic'), '--level', 'rc']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /结论：PROTECTED/);
  assert.match(r.stdout, /退出码 0/);
});

test('CLI：丢失更新退出 1 并给出 IS010', () => {
  const r = run(['check', FIX('transfer-lost-update'), '--level', 'rc']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /结论：VULNERABLE/);
  assert.match(r.stdout, /IS010/);
  assert.match(r.stdout, /串行可达性：该终态不被/);
});

test('CLI：写偏斜在 2PL 下退出 0', () => {
  const r = run(['check', FIX('oncall-write-skew'), '--level', 'ser']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /IS021/);
});

test('CLI：超限退出 3 且屏幕上能找到原因', () => {
  const r = run(['check', FIX('too-large')]);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /IS040/);
  assert.match(r.stdout, /above the bound of 18/);
});

test('CLI：负载本身坏了退出 1 并给出 IS001', () => {
  const r = run(['check', FIX('broken-serially')]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /BROKEN/);
  assert.match(r.stdout, /IS001/);
});

test('CLI：--json 输出可被机器解析，且退出码不变', () => {
  const r = run(['check', FIX('transfer-lost-update'), '--level', 'rc', '--json']);
  assert.equal(r.status, 1);
  const payload = JSON.parse(r.stdout);
  assert.equal(payload.verdict, 'vulnerable');
  assert.equal(payload.exitCode, 1);
  assert.ok(payload.findings.some((f) => f.code === 'IS002'));
  assert.ok(payload.counterexample.events.length > 0);
  assert.equal(payload.counterexample.conflictGraph.serializable, false);
});

test('CLI：ladder 给出最弱可用级别', () => {
  const a = run(['ladder', FIX('oncall-write-skew')]);
  assert.equal(a.status, 0);
  assert.match(a.stdout, /最弱可用级别：serializable/);
  const b = run(['ladder', FIX('transfer-lost-update')]);
  assert.equal(b.status, 0);
  assert.match(b.stdout, /最弱可用级别：repeatable-read/);
});

test('CLI：ladder 的 JSON 形状', () => {
  const r = run(['ladder', FIX('oncall-write-skew'), '--json']);
  const payload = JSON.parse(r.stdout);
  assert.deepEqual(payload.steps.map((s) => s.level), ['read-committed', 'repeatable-read', 'serializable']);
  assert.equal(payload.weakest, 'serializable');
  assert.equal(payload.broken, false);
});

test('CLI：levels 列出三种级别', () => {
  const r = run(['levels']);
  assert.equal(r.status, 0);
  for (const id of ['read-committed', 'repeatable-read', 'serializable']) assert.match(r.stdout, new RegExp(id));
});

test('CLI：rules 列出全部规则码', () => {
  const r = run(['rules']);
  assert.equal(r.status, 0);
  for (const code of ['IS001', 'IS002', 'IS010', 'IS011', 'IS040', 'IS044']) assert.match(r.stdout, new RegExp(code));
});

test('CLI：--version 退出 0', () => {
  const r = run(['--version']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^isoproof 0\.1\.0/);
});

test('CLI：未知选项退出 2 且屏幕上有一行解释', () => {
  const r = run(['check', FIX('transfer-atomic'), '--nope']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /未知选项 --nope/);
});

test('CLI：缺少文件路径退出 2', () => {
  const r = run(['check']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /缺少 workload 文件路径/);
});

test('CLI：文件不存在退出 2', () => {
  const r = run(['check', '/nonexistent/x.json']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /读不到/);
});

test('CLI：非法 JSON 退出 2', () => {
  const r = run(['check', fileURLToPath(new URL('./fixtures-bad.json', import.meta.url))]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /不是合法 JSON/);
});

test('CLI：未知命令退出 2', () => {
  const r = run(['frobnicate']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /未知命令/);
});

test('CLI：非法级别退出 2', () => {
  const r = run(['check', FIX('transfer-atomic'), '--level', 'serial']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown isolation level/);
});

test('CLI：--max-states 非法值退出 2', () => {
  const r = run(['check', FIX('transfer-atomic'), '--max-states', '0']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--max-states/);
});

test('CLI：--max-states 生效后变成 UNKNOWN', () => {
  const r = run(['check', FIX('oncall-write-skew'), '--level', 'ser', '--max-states', '2']);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /IS040/);
});

test('CLI：帮助信息退出 0', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /用法/);
});
