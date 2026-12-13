// README 里的每条命令都必须真跑，每段输出都必须逐字节对得上。
//
// 两种失败模式，第二种更危险：
//   1. 命令跑不起来（读者复制粘贴就报错）；
//   2. 命令能跑，但文档里的输出是手抄的 —— 看起来完全正常，其实不是程序打印的。
//
// 所以这里只有一种合法姿势：`--write` 机械生成，普通运行逐行比对。
// 手改 README 里的输出块，这个脚本会红。
//
// 另外核对：package.json 里的每个 script 都在 README 出现过（文档不落后于脚本）。

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
const readmePath = `${root}README.md`;
const write = process.argv.includes('--write');

const lines = readFileSync(readmePath, 'utf8').split('\n');

// 只认 ```console 围栏：一个围栏 = 一条命令 + 它的完整输出。
const blocks = [];
let open = null;
for (let i = 0; i < lines.length; i += 1) {
  const line = lines[i];
  if (open === null) {
    const m = /^```console\s*$/.exec(line);
    if (m) open = { start: i, bodyStart: i + 1, bodyEnd: -1 };
    continue;
  }
  if (/^```\s*$/.test(line)) {
    open.bodyEnd = i;
    blocks.push(open);
    open = null;
  }
}
if (open !== null) {
  console.error('README.md 里有一个没闭合的 ```console 围栏。');
  process.exit(1);
}

function run(cmd) {
  // 只跑仓库内的 node 命令，不执行任意 shell。
  const m = /^node (bin\/isoproof\.mjs|--test|examples\/demo\.mjs|scripts\/[\w-]+\.mjs)(.*)$/.exec(cmd);
  if (!m) throw new Error(`README 里出现了不受支持的命令形式：${cmd}`);
  const args = [m[1], ...(m[2].trim() === '' ? [] : m[2].trim().split(/\s+/) )];
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

const problems = [];
const seen = [];
const exitCodes = new Set();
const rewrites = [];

for (const b of blocks) {
  const body = lines.slice(b.bodyStart, b.bodyEnd);
  const cmdLine = body.find((l) => l.startsWith('$ '));
  if (!cmdLine) {
    problems.push(`第 ${b.bodyStart + 1} 行的 console 围栏里没有 "$ 命令" 行`);
    continue;
  }
  const cmd = cmdLine.slice(2).trim();
  let out;
  try {
    out = run(cmd);
  } catch (e) {
    problems.push(e.message);
    continue;
  }
  seen.push({ cmd, status: out.status });
  exitCodes.add(out.status);
  const actual = `${out.stdout}${out.stderr}`.replace(/\n$/, '').split('\n');
  if (actual.length === 1 && actual[0] === '') actual.length = 0;

  const expected = body.slice(body.indexOf(cmdLine) + 1);
  const same = expected.length === actual.length && expected.every((l, i) => l === actual[i]);
  if (!same) {
    const firstDiff = expected.findIndex((l, i) => l !== actual[i]);
    problems.push(
      `命令输出不符：${cmd}\n`
      + `    第 ${(firstDiff === -1 ? Math.min(expected.length, actual.length) : firstDiff) + 1} 行开始不同\n`
      + `    文档：${JSON.stringify(expected[firstDiff === -1 ? 0 : firstDiff] ?? '<无>')}\n`
      + `    实际：${JSON.stringify(actual[firstDiff === -1 ? 0 : firstDiff] ?? '<无>')}\n`
      + `    （文档 ${expected.length} 行，实际 ${actual.length} 行）`,
    );
  }
  if (write) {
    rewrites.push({ start: b.bodyStart, end: b.bodyEnd, body: [cmdLine, ...actual] });
  }
}

if (write && rewrites.length > 0) {
  const out = [];
  let cursor = 0;
  for (const r of rewrites.sort((a, b) => a.start - b.start)) {
    out.push(...lines.slice(cursor, r.start), ...r.body);
    cursor = r.end;
  }
  out.push(...lines.slice(cursor));
  writeFileSync(readmePath, out.join('\n'));
  console.log(`已用真实输出重写 ${rewrites.length} 个输出块。`);
  for (const s of seen) console.log(`  $ ${s.cmd}  (exit ${s.status})`);
  process.exit(0);
}

// ── 附加对账：package.json 的 script 都在 README 里出现过 ────────────────────
const pkg = JSON.parse(readFileSync(`${root}package.json`, 'utf8'));
const readmeText = lines.join('\n');
const undocumented = Object.keys(pkg.scripts).filter((s) => !readmeText.includes(`npm run ${s}`) && !readmeText.includes(`npm ${s === 'test' ? 'test' : `run ${s}`}`));
if (undocumented.length > 0) {
  problems.push(`package.json 的 script 没在 README 出现：${undocumented.join(' ')}`);
}

// ── 附加对账：退出码表的每一行都得有真实命令撑腰 ────────────────────────────
const requiredCodes = [0, 1, 2, 3];
const missingCodes = requiredCodes.filter((c) => !exitCodes.has(c));
if (missingCodes.length > 0) {
  problems.push(`README 没有演示到这些退出码：${missingCodes.join(' ')}（退出码表就成了纯手写）`);
}

console.log(`README 命令对账：${blocks.length} 个 console 块，退出码覆盖 ${[...exitCodes].sort().join('/')}`);
for (const s of seen) console.log(`  $ ${s.cmd}  → exit ${s.status}`);

if (problems.length > 0) {
  console.error(`\n${problems.length} 处不符：`);
  for (const p of problems) console.error(`  - ${p}`);
  console.error('\n修法：node scripts/check-readme-commands.mjs --write（让程序自己写输出）');
  process.exit(1);
}
console.log('\n全部命令真跑过，全部输出逐行一致。');
