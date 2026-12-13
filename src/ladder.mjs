// The ladder: run the same workload under every modelled level and name the
// weakest one that still holds the invariant.
//
// This is the answer people actually need. "Is READ COMMITTED enough?" is a
// yes/no question only in theory; in practice the useful answer is "no, and
// REPEATABLE READ is, but it will abort 3 of your 12 interleavings".

import { STRENGTH_ORDER, levelById } from './levels.mjs';
import { explore } from './explore.mjs';
import { serialReachability } from './serial.mjs';
import { decide, VERDICTS } from './verdict.mjs';
import { describeInvariant } from './spec.mjs';

export function pinLevel(spec, levelId) {
  const level = levelById(levelId);
  return {
    ...spec,
    level,
    txns: spec.txns.map((t) => ({ ...t, level })),
  };
}

function summaryOf(result) {
  if (result.verdict === VERDICTS.VULNERABLE) return `${result.violations} 次提交破坏不变量（IS002）`;
  if (result.verdict === VERDICTS.PROTECTED) {
    if (result.aborts > 0) return `依赖 ${result.aborts} 次写冲突回滚（IS030）`;
    if (result.deadlocks > 0) return `依赖 ${result.deadlocks} 次死锁回滚（IS021）`;
    return `${result.states} 个状态全部通过`;
  }
  if (result.verdict === VERDICTS.BROKEN) return '串行执行已破坏不变量（IS001）';
  return '证据不足（IS040 / IS043）';
}

export function ladder(spec, opts = {}) {
  const serial = serialReachability(spec);
  const steps = [];
  for (const id of STRENGTH_ORDER) {
    const pinned = pinLevel(spec, id);
    const exploration = explore(pinned, opts);
    const result = decide(pinned, exploration, serial);
    steps.push({
      level: id,
      verdict: result.verdict,
      summary: summaryOf(result),
      result,
    });
  }
  const firstProtected = steps.find((s) => s.verdict === VERDICTS.PROTECTED);
  const weakest = firstProtected ? firstProtected.level : null;
  const broken = steps.every((s) => s.verdict === VERDICTS.BROKEN);

  // The declared-vs-needed comparison is data, not a sentence. The renderer used
  // to derive it from STRENGTH_ORDER itself, which meant the IS031/IS002 claim
  // existed only inside a template string — no structured field, nothing a test
  // or a witness could assert against (family rule 84).
  let comparison = null;
  if (weakest && spec.declaredLevel) {
    const declared = spec.level.id;
    const di = STRENGTH_ORDER.indexOf(declared);
    const wi = STRENGTH_ORDER.indexOf(weakest);
    const delta = wi < di ? 'stronger' : wi > di ? 'weaker' : 'exact';
    comparison = {
      declared,
      weakest,
      delta,
      code: delta === 'stronger' ? 'IS031' : delta === 'weaker' ? 'IS002' : null,
    };
  }

  return {
    invariant: describeInvariant(spec.invariant),
    declared: spec.declaredLevel ? spec.level.id : null,
    steps,
    weakest,
    broken,
    comparison,
  };
}
