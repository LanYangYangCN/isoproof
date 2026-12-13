// CLI. Exit codes are a contract:
//   0  protected   — every interleaving was searched and none broke the invariant
//   1  vulnerable  — a counterexample exists (or the workload breaks without concurrency)
//   2  usage       — bad arguments or an invalid workload
//   3  unknown     — the evidence is not good enough to claim anything
//
// Every exit code must have a line on screen that says the same thing.

import { readFileSync } from 'node:fs';
import { normalizeWorkload, SpecError, UnsupportedStatement } from './spec.mjs';
import { EvalError } from './exec.mjs';
import { explore } from './explore.mjs';
import { serialReachability } from './serial.mjs';
import { decide, exitCodeFor, VERDICTS } from './verdict.mjs';
import { ladder } from './ladder.mjs';
import { renderCheck, renderLadder, renderLevels, renderRules, renderJson, renderAbstention, renderAbstentionJson } from './report.mjs';
import { VERSION } from './version.mjs';
import { LEVELS } from './levels.mjs';

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

const USAGE = `isoproof ${VERSION} — 证明你的负载需要哪一级隔离

用法：
  isoproof check <workload.json> [--level <rc|rr|ser>] [--json] [--max-states N]
  isoproof ladder <workload.json> [--json] [--max-states N]
  isoproof levels
  isoproof rules
  isoproof version

退出码：
  0  PROTECTED  所有交错都搜过，没有一条能破坏不变量
  1  VULNERABLE 存在反例（或负载本身不并发时就坏）
  2  用法错误 / 负载不合法
  3  UNKNOWN    证据不足，拒绝下结论

示例：
  isoproof check examples/fixtures/transfer-lost-update.json --level rc
  isoproof ladder examples/fixtures/oncall-write-skew.json
`;

function parseArgs(argv) {
  const flags = { json: false, level: null, maxStates: null, maxCounterexamples: null };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') flags.json = true;
    else if (a === '--help' || a === '-h') flags.help = true;
    else if (a === '--version' || a === '-v') flags.version = true;
    else if (a.startsWith('--level=')) flags.level = a.slice('--level='.length);
    else if (a === '--level') {
      const v = argv[i + 1];
      if (v == null || v.startsWith('-')) throw new UsageError('--level 需要一个值（rc / rr / ser）');
      flags.level = v;
      i += 1;
    } else if (a.startsWith('--max-states=')) {
      flags.maxStates = intArg(a.slice('--max-states='.length), '--max-states');
    } else if (a === '--max-states') {
      const v = argv[i + 1];
      if (v == null || v.startsWith('-')) throw new UsageError('--max-states 需要一个正整数');
      flags.maxStates = intArg(v, '--max-states');
      i += 1;
    } else if (a.startsWith('-')) {
      throw new UsageError(`未知选项 ${a}`);
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function intArg(raw, name) {
  if (!/^\d+$/.test(String(raw))) throw new UsageError(`${name} 需要一个正整数，收到 ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (n <= 0) throw new UsageError(`${name} 必须大于 0`);
  return n;
}

// Returns { spec } or { abstention }. A statement outside the modelled subset is
// *valid input the tool cannot reason about* — that is an abstention (exit 3),
// not a usage error (exit 2). Calling the user's file broken because our
// modeller is small would be a lie with a very specific shape.
export function loadWorkload(file, level) {
  if (!file) throw new UsageError('缺少 workload 文件路径');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    throw new UsageError(`读不到 ${file}：${e.code || e.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`${file} 不是合法 JSON：${e.message}`);
  }
  try {
    return { spec: normalizeWorkload(raw, { level }), abstention: null };
  } catch (e) {
    if (e instanceof UnsupportedStatement) {
      return {
        spec: null,
        abstention: {
          name: raw && typeof raw.name === 'string' ? raw.name : file,
          code: 'IS041',
          message: e.message,
          data: { sql: e.sql, why: e.why },
        },
      };
    }
    throw e;
  }
}

export function run(argv, io = {}) {
  const out = io.stdout || ((s) => process.stdout.write(s));
  const err = io.stderr || ((s) => process.stderr.write(s));
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    err(`错误：${e.message}\n\n${USAGE}`);
    return 2;
  }
  const { flags, positional } = parsed;
  const [command, ...rest] = positional;

  if (flags.version || command === 'version') {
    out(`isoproof ${VERSION}\n`);
    return 0;
  }
  if (flags.help || command == null || command === 'help') {
    out(USAGE);
    return 0;
  }

  if (command === 'levels') {
    out(renderLevels());
    return 0;
  }
  if (command === 'rules') {
    out(renderRules());
    return 0;
  }

  try {
    if (command === 'check') {
      const { spec, abstention } = loadWorkload(rest[0], flags.level);
      if (abstention) {
        out(flags.json ? renderAbstentionJson(abstention) : renderAbstention(abstention));
        return 3;
      }
      const serial = serialReachability(spec);
      const exploration = explore(spec, {
        maxStates: flags.maxStates ?? undefined,
        maxCounterexamples: flags.maxCounterexamples ?? undefined,
      });
      const result = decide(spec, exploration, serial);
      out(flags.json ? renderJson(result, spec) : renderCheck(result, spec));
      return exitCodeFor(result.verdict);
    }

    if (command === 'ladder') {
      const { spec, abstention } = loadWorkload(rest[0], flags.level);
      if (abstention) {
        out(flags.json ? renderAbstentionJson(abstention) : renderAbstention(abstention));
        return 3;
      }
      const l = ladder(spec, { maxStates: flags.maxStates ?? undefined });
      if (flags.json) {
        out(`${JSON.stringify({
          tool: 'isoproof',
          version: VERSION,
          workload: spec.name,
          invariant: l.invariant,
          steps: l.steps.map((s) => ({ level: s.level, verdict: s.verdict, summary: s.summary, findings: s.result.findings })),
          weakest: l.weakest,
          broken: l.broken,
          comparison: l.comparison,
        }, null, 2)}\n`);
        if (l.weakest) return 0;
        return l.broken ? 1 : 3;
      }
      out(renderLadder(l, spec));
      if (l.weakest) return 0;
      return l.broken ? 1 : 3;
    }

    throw new UsageError(`未知命令 ${JSON.stringify(command)}`);
  } catch (e) {
    // UnsupportedStatement is handled inside loadWorkload; this branch is a
    // belt-and-braces net so a future call path cannot silently downgrade an
    // abstention into a usage error.
    if (e instanceof UnsupportedStatement) {
      err(`错误：${e.message}\n`);
      return 3;
    }
    if (e instanceof UsageError || e instanceof SpecError || e instanceof EvalError) {
      err(`错误：${e.message}\n`);
      return 2;
    }
    throw e;
  }
}

export function main() {
  // 管道场景下 Node 可能抛 EPIPE；这不是错误，别让 `| head` 变成崩溃。
  process.stdout.on('error', (e) => {
    if (e.code === 'EPIPE') process.exit(0);
    throw e;
  });
  const code = run(process.argv.slice(2));
  process.exitCode = code;
}

export { LEVELS, VERDICTS };
