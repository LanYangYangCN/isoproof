// 规则表 ↔ 实现 的对账。
//
// 这份脚本存在的理由：规则表是可以"写得很漂亮但一条都不会触发"的。静态扫描
// 只能证明代码里出现过这个字符串，证明不了它曾经真的被发射过。所以这里做两件事
// ——静态发射点 + 见证实跑——并且把"数出来的数字"一律问权威来源：
// 用例数问测试运行器，导出数问模块本身，规则数问规则表。
//
// 任何一项不过 → 退出码 1，并在最后一行说清楚是哪一项。

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { RULES, SEVERITIES } from '../src/rules.mjs';
import * as api from '../src/index.mjs';
import { WITNESSES, runWitness } from '../examples/witnesses.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const checks = [];
const fail = [];

function check(name, ok, detail) {
  checks.push({ name, ok, detail });
  if (!ok) fail.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

// ── 1. 每条规则在 src/ 里至少有一个发射点 ────────────────────────────────────
const srcFiles = readdirSync(`${root}src`).filter((f) => f.endsWith('.mjs') && f !== 'rules.mjs');
const srcText = srcFiles.map((f) => readFileSync(`${root}src/${f}`, 'utf8')).join('\n');
const emitted = new Set([...srcText.matchAll(/\bIS\d{3}\b/g)].map((m) => m[0]));
const noEmitter = RULES.filter((r) => !emitted.has(r.code));
check('每条规则在 src/ 有发射点', noEmitter.length === 0, noEmitter.map((r) => r.code).join(' '));

// ── 2. src/ 里不许出现规则表之外的编号（拼错会变成幽灵规则） ─────────────────
const known = new Set(RULES.map((r) => r.code));
const ghosts = [...emitted].filter((c) => !known.has(c)).sort();
check('src/ 里没有规则表之外的编号', ghosts.length === 0, ghosts.join(' '));

// ── 3. 每条规则都有见证，且见证真的让它触发 ──────────────────────────────────
const witnessIds = new Set(WITNESSES.map((w) => w.id));
const missingWitness = RULES.filter((r) => !r.witness || !witnessIds.has(r.witness));
check('每条规则都有已注册的见证', missingWitness.length === 0, missingWitness.map((r) => `${r.code}→${r.witness}`).join(' '));

const unfired = [];
const fired = new Set();
for (const r of RULES) {
  const w = WITNESSES.find((x) => x.id === r.witness);
  if (!w) continue;
  const out = runWitness(w);
  if (w.kind === 'mutation') continue;
  for (const c of out.codesSeen) fired.add(c);
  if (!out.codesSeen.includes(r.code)) unfired.push(`${r.code}@${w.id}`);
}
check('非变异规则的见证都真的触发过', unfired.length === 0, unfired.join(' '));

// ── 4. 变异见证必须在变异脚本里存在（否则那条规则永远不会被检查到） ──────────
const mutateText = readFileSync(`${root}scripts/mutate.mjs`, 'utf8');
const mutationWitnesses = RULES.filter((r) => r.witness.startsWith('mutation:'));
const absentMutations = mutationWitnesses.filter((r) => !mutateText.includes(r.witness.slice('mutation:'.length)));
check(
  `变异见证（${mutationWitnesses.length} 条）在 mutate.mjs 里都有对应项`,
  absentMutations.length === 0,
  absentMutations.map((r) => r.code).join(' '),
);

// ── 5. 见证表里不许有没人引用的条目（孤儿见证 = 没人看的测试） ────────────────
const referenced = new Set(RULES.map((r) => r.witness));
const orphans = WITNESSES.filter((w) => !referenced.has(w.id)).map((w) => w.id);
check('见证表没有孤儿条目', orphans.length === 0, orphans.join(' '));

// ── 6. 严重度必须都用上，且只有这四种 ────────────────────────────────────────
const usedSev = new Set(RULES.map((r) => r.severity));
const unusedSev = SEVERITIES.filter((s) => !usedSev.has(s));
check('四种严重度都被使用', unusedSev.length === 0, unusedSev.join(' '));

// ── 7. 规则编号唯一、标题与说明非空 ──────────────────────────────────────────
const dupCodes = [...new Set(RULES.map((r) => r.code))].length !== RULES.length;
const emptyText = RULES.filter((r) => !r.title || !r.detail);
check('规则编号唯一且文案非空', !dupCodes && emptyText.length === 0, emptyText.map((r) => r.code).join(' '));

// ── 8. 用例数问运行器，不问正则 ──────────────────────────────────────────────
const testRun = spawnSync(process.execPath, ['--test'], { cwd: root, encoding: 'utf8' });
const testLine = (testRun.stdout.match(/^# tests (\d+)$/m) || [])[1];
const failLine = (testRun.stdout.match(/^# fail (\d+)$/m) || [])[1];
check(
  '测试运行器报告全绿',
  testRun.status === 0 && failLine === '0',
  `status=${testRun.status} fail=${failLine ?? '?'}`,
);

// ── 9. 公共 API 的契约面：断言到具体名字，不assert"非空" ─────────────────────
// "导出了 59 个东西" 这种断言在删掉一个关键导出后照样绿。
const REQUIRED_EXPORTS = [
  'VERSION', 'LEVELS', 'STRENGTH_ORDER', 'resolveLevel', 'levelById',
  'RULES', 'RULE_BY_CODE', 'SEVERITIES', 'rule',
  'parseStatement', 'describeOp', 'UnsupportedStatement',
  'normalizeWorkload', 'invariantHolds', 'invariantValue', 'invariantState', 'describeInvariant', 'SpecError',
  'createStore', 'visibleRows', 'applyCommit', 'snapshotState',
  'createState', 'cloneState', 'executeStep', 'blockingTxns', 'abortTxn',
  'explore', 'stateSignature', 'serialReachability', 'isSeriallyReachable', 'analyzeHistory',
  'decide', 'exitCodeFor', 'VERDICTS', 'EXIT_CODES', 'ladder', 'pinLevel',
  'renderCheck', 'renderLadder', 'renderLevels', 'renderRules', 'renderJson', 'renderAbstention',
  'run', 'main', 'loadWorkload', 'UsageError',
];
const exportCount = Object.keys(api).length;
const missingExports = REQUIRED_EXPORTS.filter((n) => !(n in api));
check('公共 API 的关键导出都在', missingExports.length === 0, missingExports.join(' '));

// ── 输出 ────────────────────────────────────────────────────────────────────
console.log(`isoproof sync · 规则 ${RULES.length} 条 · 见证 ${WITNESSES.length} 个 · 导出 ${exportCount} 个 · 用例 ${testLine ?? '?'} 条`);
console.log('');
for (const c of checks) {
  console.log(`  ${c.ok ? '[ ok ]' : '[FAIL]'}  ${c.name}${c.detail ? `  ${c.detail}` : ''}`);
}
console.log('');
console.log(`真实触发过的规则：${[...fired].sort().join(' ')}`);
console.log(`只靠变异触发的规则：${mutationWitnesses.map((r) => r.code).join(' ')}`);

if (fail.length > 0) {
  console.error(`\n${fail.length} 项对账失败：`);
  for (const f of fail) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\n${checks.length} 项对账全部通过。`);
