import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeWorkload } from '../src/spec.mjs';
import { explore } from '../src/explore.mjs';
import { serialReachability } from '../src/serial.mjs';
import { pinLevel } from '../src/ladder.mjs';
import { decide, exitCodeFor, VERDICTS } from '../src/verdict.mjs';

function judge(name, level) {
  const raw = JSON.parse(readFileSync(new URL(`../examples/fixtures/${name}.json`, import.meta.url), 'utf8'));
  const spec = pinLevel(normalizeWorkload(raw), level);
  const serial = serialReachability(spec);
  return decide(spec, explore(spec), serial);
}

const codes = (r) => r.findings.map((f) => f.code);

test('原子转账在 READ COMMITTED 下是 PROTECTED，退出码 0', () => {
  const r = judge('transfer-atomic', 'read-committed');
  assert.equal(r.verdict, VERDICTS.PROTECTED);
  assert.equal(exitCodeFor(r.verdict), 0);
  assert.equal(codes(r).includes('IS002'), false);
});

test('丢失更新在 READ COMMITTED 下是 VULNERABLE，退出码 1', () => {
  const r = judge('transfer-lost-update', 'read-committed');
  assert.equal(r.verdict, VERDICTS.VULNERABLE);
  assert.equal(exitCodeFor(r.verdict), 1);
  assert.ok(codes(r).includes('IS002'));
  assert.ok(codes(r).includes('IS010'));
  assert.equal(r.seriallyReachable, false);
});

test('写偏斜在 SNAPSHOT 下是 VULNERABLE，分类到 IS011', () => {
  const r = judge('oncall-write-skew', 'repeatable-read');
  assert.equal(r.verdict, VERDICTS.VULNERABLE);
  assert.ok(codes(r).includes('IS011'));
});

test('写偏斜在 2PL 下是 PROTECTED，且如实报告死锁代价', () => {
  const r = judge('oncall-write-skew', 'serializable');
  assert.equal(r.verdict, VERDICTS.PROTECTED);
  assert.ok(codes(r).includes('IS021'));
});

test('SNAPSHOT 靠回滚保护时要报 IS030（不是静默通过）', () => {
  const r = judge('transfer-lost-update', 'repeatable-read');
  assert.equal(r.verdict, VERDICTS.PROTECTED);
  assert.ok(codes(r).includes('IS030'));
});

test('负载本身坏了 → BROKEN，且优先于任何并发结论', () => {
  const r = judge('broken-serially', 'read-committed');
  assert.equal(r.verdict, VERDICTS.BROKEN);
  assert.deepEqual(codes(r), ['IS001']);
  assert.equal(exitCodeFor(r.verdict), 1);
});

test('BROKEN 在最强的级别下依然是 BROKEN（级别救不了坏负载）', () => {
  const r = judge('broken-serially', 'serializable');
  assert.equal(r.verdict, VERDICTS.BROKEN);
});

test('语句数超限 → UNKNOWN + IS040，退出码 3', () => {
  const r = judge('too-large', 'read-committed');
  assert.equal(r.verdict, VERDICTS.UNKNOWN);
  assert.equal(exitCodeFor(r.verdict), 3);
  assert.ok(codes(r).includes('IS040'));
});

test('退出码表覆盖四种结论', () => {
  assert.equal(exitCodeFor('protected'), 0);
  assert.equal(exitCodeFor('vulnerable'), 1);
  assert.equal(exitCodeFor('broken'), 1);
  assert.equal(exitCodeFor('unknown'), 3);
});

test('PROTECTED 时 findings 里不允许出现 error', () => {
  for (const [name, level] of [['transfer-atomic', 'read-committed'], ['oncall-write-skew', 'serializable'], ['inventory-phantom', 'serializable']]) {
    const r = judge(name, level);
    assert.equal(r.verdict, VERDICTS.PROTECTED, `${name}/${level}`);
    assert.equal(r.findings.some((f) => f.severity === 'error'), false, `${name}/${level} 不该有 error`);
  }
});
