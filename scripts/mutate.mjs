// 变异测试：把实现改坏，看测试会不会红。
//
// 三条纪律（都是踩过的坑）：
//   1. 先跑基线，基线不绿就不许开始 —— 否则预存的失败会让每个变异都被算"抓住"。
//   2. 抓住 = 红的那个用例是预期的那一个。只断言"有失败"分不清"抓住了我造的
//      变异"和"因为别的原因红了"。
//   3. 变异存活时补断言，不删变异。存活说明测试的形状没覆盖公式的形状。
//
// 另外：`mutation:graph-without-cycle` 这条变异同时是 IS043 的见证 ——
// IS043 是"图和可达性互相矛盾"的自检分支，正常代码永远不会走到，
// 唯一的触发方式就是把图算法改坏，所以它必须在这里被真的跑一次。

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));

const MUTATIONS = [
  {
    id: 'graph-without-cycle',
    file: 'src/anomaly.mjs',
    find: 'const cycle = findCycle(nodes, adj);',
    replace: 'const cycle = null; // MUTANT',
    expectTest: '丢失更新：冲突图有环，分类为 lost-update',
    note: '冲突图永远无环 → 只能弃权（IS043），不能给结论',
    probe: `
      import { readFileSync } from 'node:fs';
      const { normalizeWorkload } = await import('./src/spec.mjs');
      const { explore } = await import('./src/explore.mjs');
      const { serialReachability } = await import('./src/serial.mjs');
      const { decide } = await import('./src/verdict.mjs');
      const raw = JSON.parse(readFileSync('examples/fixtures/transfer-lost-update.json', 'utf8'));
      const spec = normalizeWorkload(raw, { level: 'read-committed' });
      const r = decide(spec, explore(spec), serialReachability(spec));
      const codes = r.findings.map((f) => f.code);
      if (r.verdict !== 'unknown' || !codes.includes('IS043')) {
        console.error('probe: expected IS043/unknown, got', r.verdict, codes.join(','));
        process.exit(1);
      }
    `,
  },
  {
    id: 'where-shortcut-for-every-column',
    file: 'src/exec.mjs',
    find: "    if (op.where.column === 'id') {",
    replace: '    if (true) { // MUTANT',
    expectTest: '幻读：2PL 的谓词锁挡住两个 INSERT',
    note: '把 WHERE status = ... 当主键查找（这是本项目真实踩过的 bug）',
  },
  {
    id: 'truncation-is-a-pass',
    file: 'src/verdict.mjs',
    find: '  if (exploration.truncated) {',
    replace: '  if (false) { // MUTANT',
    expectTest: '语句数超限 → UNKNOWN + IS040，退出码 3',
    note: '搜索截断被当成通过 → 弃权语义失效',
  },
  {
    id: 'empty-table-sum-is-zero',
    file: 'src/spec.mjs',
    find: '  if (entries.length === 0) {',
    replace: '  if (entries.length === 0 && false) { // MUTANT',
    expectTest: '不变量：空表的 sum 是"无法计算"而不是 0',
    note: '空表 sum 当成可算 → 不可计算冒充成立',
  },
  {
    id: 'non-numeric-column-ignored',
    file: 'src/spec.mjs',
    find: '  const bad = entries.find(([, r]) => typeof r[inv.column] !== \'number\');',
    replace: '  const bad = null; // MUTANT',
    expectTest: '不变量：非数值列无法求 sum',
    note: '缺列的行被忽略 → sum 变成 NaN 比较，悄悄给出结论',
  },
  {
    id: 'snapshot-conflict-disabled',
    file: 'src/exec.mjs',
    find: '    if (txn.level.writeConflictCheck && txn.snapshot != null) {',
    replace: '    if (false) { // MUTANT',
    expectTest: 'SNAPSHOT：写冲突让后写者回滚，而不是覆盖',
    note: '快照隔离失去 first-updater-wins → 丢更新照样发生',
  },
  {
    id: 'transaction-snapshot-is-latest',
    file: 'src/exec.mjs',
    find: "  if (txn.level.snapshot === 'statement') return state.store.commitSeq;",
    replace: '  if (true) return state.store.commitSeq; // MUTANT',
    expectTest: 'REPEATABLE READ：事务级快照看不到之后提交的值',
    note: '三个级别退化成同一个级别 → 阶梯失去意义',
  },
  {
    id: 'serial-orders-declaration-only',
    file: 'src/serial.mjs',
    find: '  const orders = capped ? [spec.txns.map((_, i) => i)] : permutations(n);',
    replace: '  const orders = [spec.txns.map((_, i) => i)]; // MUTANT',
    expectTest: '两个事务 → 两个串行顺序',
    note: '串行可达性只试声明顺序 → 双实现互证变成自证',
  },
  {
    id: 'ladder-comparison-always-stronger',
    file: 'src/ladder.mjs',
    find: "    const delta = wi < di ? 'stronger' : wi > di ? 'weaker' : 'exact';",
    replace: "    const delta = 'stronger'; // MUTANT",
    expectTest: '阶梯：声明级别不足时报 weaker/IS002（不是 stronger）',
    note: '把"级别不够"说成"级别过强" → 建议方向反了',
  },
  {
    id: 'renderer-swaps-stronger-weaker',
    file: 'src/report.mjs',
    find: "      if (c.delta === 'stronger') lines.push(`当前声明：${c.declared}（IS031：比这份负载需要的更强，白付保证成本）`);",
    replace: "      if (c.delta === 'stronger') lines.push(`当前声明：${c.declared}（IS002：不足以保护该不变量）`); // MUTANT",
    expectTest: '渲染：stronger 行必须出现 IS031（键名/文案契约）',
    note: '结论对但屏幕上说反了（家族铁律 84）',
  },
  {
    id: 'null-guard-authorises-write',
    file: 'src/exec.mjs',
    find: '  if (v === null) return false;',
    replace: '  if (v === null) return true; // MUTANT',
    expectTest: 'guard 绑定为 null 时条件不成立（空结果不能授权写）',
    note: '空结果授权写 → 幻读负载会"通过"',
  },
];

function runSuite() {
  const r = spawnSync(process.execPath, ['--test'], { cwd: root, encoding: 'utf8' });
  const out = `${r.stdout}\n${r.stderr}`;
  const failing = [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1].trim());
  const total = (out.match(/^# tests (\d+)$/m) || [])[1];
  const pass = (out.match(/^# pass (\d+)$/m) || [])[1];
  const fail = (out.match(/^# fail (\d+)$/m) || [])[1];
  return { status: r.status, failing, total, pass, fail, out };
}

function runProbe(code) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}`.trim() };
}

// ── 基线 ────────────────────────────────────────────────────────────────────
console.log('变异测试 · 先验基线');
const baseline = runSuite();
if (baseline.status !== 0 || baseline.fail !== '0') {
  console.error(`基线不绿（exit=${baseline.status} fail=${baseline.fail}），拒绝开始。`);
  console.error('预存的失败会让每个变异都被算作"抓住"，这份报告就没有意义。');
  for (const f of baseline.failing.slice(0, 10)) console.error(`  not ok - ${f}`);
  process.exit(1);
}
console.log(`基线全绿：${baseline.total} 条用例。\n`);

// ── 逐个变异 ────────────────────────────────────────────────────────────────
const results = [];
let survived = 0;
let wrongReason = 0;
let probeFailed = 0;

for (const m of MUTATIONS) {
  const path = `${root}${m.file}`;
  const original = readFileSync(path, 'utf8');
  const hits = original.split(m.find).length - 1;
  if (hits !== 1) {
    console.error(`[配置错] ${m.id}：在 ${m.file} 里命中 ${hits} 次，必须恰好 1 次。`);
    process.exit(1);
  }
  writeFileSync(path, original.replace(m.find, m.replace));
  let probe = null;
  let suite = null;
  try {
    if (m.probe) probe = runProbe(m.probe);
    suite = runSuite();
  } finally {
    writeFileSync(path, original);
  }

  const caught = suite.failing.length > 0;
  const rightReason = suite.failing.some((name) => name === m.expectTest);
  if (m.probe && probe.status !== 0) {
    probeFailed += 1;
    console.error(`[见证失败] ${m.id} 的 probe 没有触发预期分支：\n${probe.out}`);
  }
  if (!caught) {
    survived += 1;
    console.error(`[存活] ${m.id} —— 测试全绿，说明没有任何断言在检查 ${m.note}`);
  } else if (!rightReason) {
    wrongReason += 1;
    console.error(`[红错地方] ${m.id} —— 预期「${m.expectTest}」失败，实际失败的是：`);
    for (const f of suite.failing.slice(0, 5)) console.error(`    ${f}`);
  }
  results.push({ id: m.id, caught, rightReason, count: suite.failing.length, first: suite.failing[0] || null, note: m.note });
}

// ── 收尾：必须回到全绿 ──────────────────────────────────────────────────────
const after = runSuite();
const restored = after.status === 0 && after.fail === '0';

console.log('');
for (const r of results) {
  const tag = r.caught && r.rightReason ? '抓住' : r.caught ? '红错' : '存活';
  console.log(`  ${tag}  ${r.id.padEnd(36)} 失败用例 ${String(r.count).padStart(2)} 条`);
}
console.log('');
console.log(`变异 ${MUTATIONS.length} 个：抓住 ${results.filter((r) => r.caught && r.rightReason).length}，存活 ${survived}，红错地方 ${wrongReason}，见证失败 ${probeFailed}`);
console.log(`还原后：${restored ? `全绿（${after.total} 条）` : '仍然红 —— 有文件没还原干净'}`);

if (survived > 0) {
  console.error('\n变异存活不是"变异写错了"，是测试的形状没覆盖公式的形状。补断言，不要删变异。');
  process.exit(1);
}
if (wrongReason > 0 || probeFailed > 0) {
  console.error('\n红在了别的地方：说明测试红了，但不是因为我造的那个变异。');
  process.exit(1);
}
if (!restored) process.exit(1);
console.log('\n全部变异都被抓住，且都红在预期的那一行。');
