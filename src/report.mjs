// 渲染器。只排版，不生成文案。
//
// 纪律：渲染器读的每个 detail 键名都必须在生成侧真的写出来了。
// 键名不匹配不改结论、不改退出码，只让屏幕少一行 —— 单元测试看不出来，
// 必须靠渲染级断言锁住（家族铁律 84）。
//
// 另一个纪律：不做列对齐。CJK 宽度会让 padEnd 全部错位，而错位的表格
// 比不对齐更难读。用固定分隔符。

import { VERSION } from './version.mjs';
import { describeInvariant, invariantValue } from './spec.mjs';
import { RULES } from './rules.mjs';
import { LEVELS } from './levels.mjs';
import { VERDICTS, exitCodeFor } from './verdict.mjs';

const SEV = { error: '[error]', warn: '[warn ]', info: '[info ]', abstain: '[abstn]' };

function valueOf(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  return String(v);
}

export function renderRow(key, values) {
  const cols = Object.keys(values).sort().map((c) => `${c}: ${valueOf(values[c])}`);
  return `${key}  { ${cols.join(', ')} }`;
}

export function renderSchedule(cx, spec) {
  const lines = [];
  cx.events.forEach((e, i) => {
    const label = String(i + 1).padStart(3, ' ');
    const who = spec.txns[e.txn].id;
    if (e.type === 'read') {
      const hit = e.count ? `count=${e.keys.length}`
        : e.keys.length === 0 ? '(no rows)'
          : e.keys.map((k) => `#${k}`).join(', ');
      lines.push(`${label}  ${who}  ${e.sql}  →  ${hit}`);
    } else if (e.type === 'write') {
      const arrow = e.before === undefined ? 'insert' : `${valueOf(e.before)} → ${valueOf(e.after)}`;
      lines.push(`${label}  ${who}  ${e.sql}  →  ${arrow}`);
    } else if (e.type === 'abort') {
      lines.push(`${label}  ${who}  ABORT（${e.reason}）`);
    } else if (e.type === 'skip') {
      lines.push(`${label}  ${who}  ${e.sql}  →  跳过（guard 为假）`);
    } else if (e.type === 'commit') {
      lines.push(`${label}  ${who}  COMMIT（seq ${e.seq}）`);
    }
  });
  return lines;
}

export function renderFinalState(cx) {
  const lines = [];
  for (const [table, rows] of [...cx.finalState].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    for (const [key, values] of [...rows].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      lines.push(`  ${table}#${key}  ${renderRow('', values).trim()}`);
    }
  }
  return lines;
}

export function renderCheck(result, spec) {
  const level = LEVELS.find((l) => l.id === result.level);
  const lines = [];
  lines.push(`isoproof ${VERSION} · ${spec.name} · ${level.title}`);
  lines.push(`模型：${level.mechanism}`);
  lines.push('');
  lines.push(`结论：${result.verdict.toUpperCase()}（退出码 ${exitCodeFor(result.verdict)}）`);
  lines.push(`不变量：${result.invariant}`);
  lines.push('');

  if (result.findings.length === 0) {
    lines.push('发现：无');
  } else {
    lines.push('发现：');
    for (const f of result.findings) {
      lines.push(`  ${SEV[f.severity]} ${f.code}  ${f.message}`);
    }
  }

  if (result.counterexample) {
    const cx = result.counterexample;
    lines.push('');
    lines.push(`反例（第 1 个，共保留 ${Math.min(result.violations, 3)} 个 / 实际 ${result.violations} 次提交破坏不变量）：`);
    for (const l of renderSchedule(cx, spec)) lines.push(`  ${l}`);
    lines.push('');
    lines.push('终态：');
    for (const l of renderFinalState(cx)) lines.push(l);
    const actual = invariantValue(spec.invariant, cx.finalState);
    lines.push(`不变量实际值：${describeInvariant(spec.invariant)} → ${actual === null ? '无法计算' : actual}`);
    lines.push(`串行可达性：${result.seriallyReachable ? '该终态可由某个串行顺序产生' : `该终态不被 ${result.serialOrders} 个串行顺序中的任何一个产生 → 并发导致`}`);
  }

  lines.push('');
  lines.push(`搜索规模：${result.states} 个状态 / ${result.schedules} 个完整调度 / ${result.violations} 次不变量破坏`);
  if (result.serialCapped) lines.push('串行顺序：事务数超过 5，只用声明顺序做了可达性检查（IS044）');
  if (result.aborts > 0) lines.push(`写冲突回滚：${result.aborts} 次`);
  if (result.deadlocks > 0) lines.push(`死锁：${result.deadlocks} 次（已中止编号最小的事务）`);
  return `${lines.join('\n')}\n`;
}

export function renderLadder(ladder, spec) {
  const lines = [];
  lines.push(`isoproof ${VERSION} · ${spec.name} · 隔离级别阶梯`);
  lines.push(`不变量：${ladder.invariant}`);
  lines.push('');
  for (const step of ladder.steps) {
    const tag = step.verdict.toUpperCase().padEnd(11, ' ');
    const why = step.summary || '';
    lines.push(`  ${step.level.padEnd(16, ' ')} ${tag} ${why}`);
  }
  lines.push('');
  if (ladder.weakest) {
    lines.push(`最弱可用级别：${ladder.weakest}`);
    const c = ladder.comparison;
    if (c) {
      if (c.delta === 'stronger') lines.push(`当前声明：${c.declared}（IS031：比这份负载需要的更强，白付保证成本）`);
      else if (c.delta === 'weaker') lines.push(`当前声明：${c.declared}（IS002：不足以保护该不变量）`);
      else lines.push(`当前声明：${c.declared}（正好）`);
    }
  } else if (ladder.broken) {
    lines.push('没有任何级别能救：负载本身在不并发时就会破坏不变量（IS001）');
  } else {
    lines.push('没有任何级别能证明不变量成立（见各行的证据不足原因）');
  }
  return `${lines.join('\n')}\n`;
}

// An abstention produced before a workload could be normalised. It has no
// spec, so it cannot use renderCheck — but it must still put the exit code and
// the reason on screen, in the same shape as every other conclusion.
export function renderAbstention(a) {
  const r = RULES.find((x) => x.code === a.code);
  const lines = [];
  lines.push(`isoproof ${VERSION} · ${a.name} · 无法建模`);
  lines.push('');
  lines.push('结论：UNKNOWN（退出码 3）');
  lines.push('发现：');
  lines.push(`  ${SEV[r.severity]} ${r.code}  ${a.message}`);
  lines.push('');
  lines.push('已建模的语句形状：');
  lines.push('  SELECT <cols|*|COUNT(*)> FROM t [WHERE col = <int|string>]');
  lines.push('  UPDATE t SET col = <col ± int | @bind ± int | literal> WHERE col = <int|string>');
  lines.push('  INSERT INTO t (cols) VALUES (literals)');
  lines.push('其余语句一律弃权：猜一个语义比拒绝更危险。');
  return `${lines.join('\n')}\n`;
}

export function renderAbstentionJson(a) {
  const r = RULES.find((x) => x.code === a.code);
  return `${JSON.stringify({
    tool: 'isoproof',
    version: VERSION,
    workload: a.name,
    level: null,
    verdict: 'unknown',
    exitCode: 3,
    invariant: null,
    findings: [{ code: a.code, severity: r.severity, title: r.title, message: a.message, data: a.data || null }],
    stats: null,
    counterexample: null,
  }, null, 2)}\n`;
}

export function renderLevels() {  const lines = [`isoproof ${VERSION} · 已建模的隔离级别`, ''];
  for (const l of LEVELS) {
    lines.push(`  ${l.id}  (${l.short})`);
    lines.push(`    机制：${l.mechanism}`);
    lines.push(`    保证：${l.guarantee}`);
    lines.push(`    仍暴露：${l.exposes}`);
    lines.push('');
  }
  lines.push('未建模：READ UNCOMMITTED（几乎没有生产引擎实现它）、混合级别（同一负载里不同事务用不同级别）。');
  return `${lines.join('\n')}\n`;
}

export function renderRules() {
  const lines = [`isoproof ${VERSION} · 规则表（${RULES.length} 条）`, ''];
  for (const r of RULES) {
    lines.push(`  ${r.code}  ${SEV[r.severity]}  ${r.title}`);
    lines.push(`        ${r.detail}`);
  }
  return `${lines.join('\n')}\n`;
}

export function renderJson(result, spec) {
  const payload = {
    tool: 'isoproof',
    version: VERSION,
    workload: spec.name,
    level: result.level,
    verdict: result.verdict,
    exitCode: exitCodeFor(result.verdict),
    invariant: result.invariant,
    findings: result.findings,
    stats: {
      states: result.states,
      schedules: result.schedules,
      violations: result.violations,
      aborts: result.aborts,
      deadlocks: result.deadlocks,
      blockedAttempts: result.blockedAttempts,
      truncated: result.truncated,
      truncationReason: result.truncationReason,
      serialOrders: result.serialOrders,
      serialCapped: result.serialCapped,
      seriallyReachable: result.seriallyReachable,
    },
    counterexample: result.counterexample
      ? {
        events: result.counterexample.events.map((e) => ({ ...e })),
        finalState: Object.fromEntries([...result.counterexample.finalState].map(([t, rows]) => [t, Object.fromEntries(rows)])),
        conflictGraph: result.analysis
          ? { edges: result.analysis.edges, cycle: result.analysis.cycle, serializable: result.analysis.serializable, kind: result.analysis.kind }
          : null,
      }
      : null,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export { VERDICTS };
