// demo：把工具的四个结论各跑一遍，并断言结论本身。
//
// 断言的是"结论"，不是"输出非空"：`assert.ok(stdout)` 这种断言在工具算错
// 的时候照样会绿，等于没测。每一段都断言到 verdict / ruleId / 最弱级别。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { normalizeWorkload } from '../src/spec.mjs';
import { explore } from '../src/explore.mjs';
import { serialReachability } from '../src/serial.mjs';
import { decide, VERDICTS } from '../src/verdict.mjs';
import { ladder } from '../src/ladder.mjs';
import { renderCheck, renderLadder } from '../src/report.mjs';
import { RULES } from '../src/rules.mjs';
import { WITNESSES, runWitness, fixturePath } from './witnesses.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (name) => JSON.parse(readFileSync(`${root}examples/fixtures/${name}.json`, 'utf8'));

function judge(name, level) {
  const spec = normalizeWorkload(read(name), { level });
  const serial = serialReachability(spec);
  const exploration = explore(spec);
  const result = decide(spec, exploration, serial);
  return { spec, result, serial, exploration };
}

const codes = (r) => r.findings.map((f) => f.code);
let scene = 0;
function title(text) {
  scene += 1;
  console.log(`\n${'='.repeat(72)}\n场景 ${scene}：${text}\n${'='.repeat(72)}`);
}

console.log('isoproof demo —— 同一份负载，四个结论');
console.log('每一段都会断言结论；任何一段算错，这个脚本就以非零码退出。');

// ── 1 ────────────────────────────────────────────────────────────────────────
title('原子转账在 READ COMMITTED 下是安全的（两个方向都要过）');
{
  const { spec, result } = judge('transfer-atomic', 'read-committed');
  console.log(renderCheck(result, spec));
  assert.equal(result.verdict, VERDICTS.PROTECTED, '原子转账不该被判成脆弱');
  assert.equal(codes(result).includes('IS002'), false);
  assert.ok(result.states > 0, '状态数不该是 0');
}

// ── 2 ────────────────────────────────────────────────────────────────────────
title('读-改-写在同一级别下丢更新：给出反例，并证明它不是串行可达的');
{
  const { spec, result } = judge('transfer-lost-update', 'read-committed');
  console.log(renderCheck(result, spec));
  assert.equal(result.verdict, VERDICTS.VULNERABLE);
  assert.ok(codes(result).includes('IS002'), '要有 IS002');
  assert.ok(codes(result).includes('IS010'), '要归因到丢更新');
  assert.equal(result.seriallyReachable, false, '并发终态不该是串行可达的');
  assert.equal(result.analysis.cycle.length, 2, '冲突图应该有一个二元环');
}

// ── 3 ────────────────────────────────────────────────────────────────────────
title('阶梯：同一个负载在三个级别下的结论，以及最弱可用级别');
{
  const spec = normalizeWorkload(read('transfer-lost-update'), { level: 'read-committed' });
  const l = ladder(spec);
  console.log(renderLadder(l, spec));
  assert.equal(l.weakest, 'repeatable-read', '丢更新在 SI 下靠写冲突回滚挡住');
  const rc = l.steps.find((s) => s.level === 'read-committed');
  assert.equal(rc.verdict, VERDICTS.VULNERABLE);
  const rr = l.steps.find((s) => s.level === 'repeatable-read');
  assert.equal(rr.verdict, VERDICTS.PROTECTED);
  assert.ok(rr.result.aborts > 0, 'RR 的保护来自回滚，必须报出来');
  assert.equal(l.comparison.delta, 'weaker', '声明 rc 但需要 rr：不足，不是过强');
}

// ── 4 ────────────────────────────────────────────────────────────────────────
title('写偏斜：只有 SERIALIZABLE 挡得住，且靠死锁回滚挡');
{
  const spec = normalizeWorkload(read('oncall-write-skew'), { level: 'read-committed' });
  const l = ladder(spec);
  console.log(renderLadder(l, spec));
  assert.equal(l.weakest, 'serializable', '写偏斜在 SI 下依然存在');
  const rr = l.steps.find((s) => s.level === 'repeatable-read');
  assert.equal(rr.verdict, VERDICTS.VULNERABLE);
  assert.ok(codes(rr.result).includes('IS011'));
  const ser = l.steps.find((s) => s.level === 'serializable');
  assert.equal(ser.verdict, VERDICTS.PROTECTED);
  assert.ok(ser.result.deadlocks > 0, '2PL 下这对事务是死锁，不是干净通过');
}

// ── 5 ────────────────────────────────────────────────────────────────────────
title('幻读：谓词锁是唯一挡住它的机制');
{
  const rcSpec = normalizeWorkload(read('inventory-phantom'), { level: 'read-committed' });
  const rc = decide(rcSpec, explore(rcSpec), serialReachability(rcSpec));
  assert.equal(rc.verdict, VERDICTS.VULNERABLE);
  const serSpec = normalizeWorkload(read('inventory-phantom'), { level: 'serializable' });
  const ser = decide(serSpec, explore(serSpec), serialReachability(serSpec));
  assert.equal(ser.verdict, VERDICTS.PROTECTED);
  console.log(`  READ COMMITTED → ${rc.verdict.toUpperCase()}（${codes(rc).join(', ')}）`);
  console.log(`  SERIALIZABLE   → ${ser.verdict.toUpperCase()}（${codes(ser).join(', ')}）`);
  console.log('  两个事务都读了 COUNT(*)=0 再各自插入，行锁看不见"还不存在的行"。');
}

// ── 6 ────────────────────────────────────────────────────────────────────────
title('负载本身坏了：任何级别都救不了，阶梯必须说"没有级别能救"');
{
  const spec = normalizeWorkload(read('broken-serially'), { level: 'read-committed' });
  const l = ladder(spec);
  console.log(renderLadder(l, spec));
  assert.equal(l.weakest, null);
  assert.equal(l.broken, true);
  for (const s of l.steps) assert.equal(s.verdict, VERDICTS.BROKEN);
}

// ── 7 ────────────────────────────────────────────────────────────────────────
title('证据不足：语句数超限，弃权而不是给绿灯');
{
  const { spec, result } = judge('too-large', 'read-committed');
  console.log(renderCheck(result, spec));
  assert.equal(result.verdict, VERDICTS.UNKNOWN);
  assert.deepEqual(codes(result), ['IS040']);
  assert.equal(result.states, 0, '弃权时不该假装搜过');
}

// ── 8 ────────────────────────────────────────────────────────────────────────
title('超纲语句：拒绝建模，退出码 3（不是"你的文件坏了"）');
{
  const r = runWitness(WITNESSES.find((w) => w.id === 'fixture:unsupported-statement'));
  assert.equal(r.verdict, 'unknown');
  assert.equal(r.exitCode, 3);
  assert.deepEqual(r.codesSeen, ['IS041']);
  console.log('  DELETE FROM … → IS041 / UNKNOWN / 3');
}

// ── 9 ────────────────────────────────────────────────────────────────────────
title(`规则表自证：${RULES.length} 条规则，每条都有一个真实输入能让它触发`);
{
  const covered = new Set();
  for (const w of WITNESSES) {
    if (w.kind === 'mutation') continue;
    for (const c of runWitness(w).codesSeen) covered.add(c);
  }
  const missing = RULES.filter((r) => !covered.has(r.code) && !r.witness.startsWith('mutation:'));
  console.log(`  真实触发过的规则：${[...covered].sort().join(' ')}`);
  console.log(`  只靠变异触发的规则：${RULES.filter((r) => r.witness.startsWith('mutation:')).map((r) => r.code).join(' ')}`);
  console.log(`  从未触发：${missing.length === 0 ? '无' : missing.map((r) => r.code).join(' ')}`);
  assert.deepEqual(missing, [], '不允许存在从未触发过的规则');
  assert.equal(fixturePath('transfer-atomic').endsWith('transfer-atomic.json'), true);
}

console.log(`\n全部 ${scene} 个场景通过。`);
