import type { Build, Replay } from './model.ts';
import type { Reference } from './types.ts';
import type { Resolver } from './trace.ts';

// Link a recorded request to a source that actually appeared earlier in the visit.
// A URL or a hash-shaped filename alone is not enough to invent a replacement.
// This is a path-level model, not proof of which browser event initiated a fetch.
function record(map: Map<string, Reference | null>, key: string, ref: Reference) {
  const value = map.get(key);
  if (value === undefined) map.set(key, ref);
  else if (
    value &&
    (value.pathname !== ref.pathname || value.source !== ref.source || value.attr !== ref.attr)
  )
    map.set(key, null);
}
function key(source: string, attr: string) {
  return source + '\u0000' + attr;
}
function dependency(ref: Reference) {
  return (
    ['import', 'import()', 'export from', 'script[src]', 'CSS @import'].includes(ref.attr) ||
    ref.kind === 'style'
  );
}
export function explainCuts(steps: Replay[], before: Build, next: Build, now: Resolver) {
  const oldAt = new Map<string, number>();
  const requested = new Set(steps.map((s) => s.path));
  const from = new Map<string, Reference | null>();
  const oldSlot = new Map<string, Reference | null>();
  const newSlot = new Map<string, Reference | null>();
  for (const ref of before.scan.refs) {
    if (!ref.pathname || !dependency(ref)) continue;
    record(oldSlot, key(ref.source, ref.attr), ref);
    if (requested.has(ref.pathname)) record(from, ref.pathname, ref);
  }
  if (!from.size) return;
  for (const ref of next.scan.refs)
    if (ref.pathname && dependency(ref)) record(newSlot, key(ref.source, ref.attr), ref);
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    const ref = from.get(step.path);
    if (ref && ref.target === step.prior && ['script', 'style'].includes(step.type)) {
      const i = oldAt.get(ref.source);
      if (i !== undefined && i < index) {
        const source = steps[i];
        const dep: NonNullable<Replay['dependency']> = {
          index: i,
          source: ref.source,
          line: ref.line,
        };
        // A document can change the entry module, which in turn chooses a lazy chunk.
        // Follow only proven, unambiguous edges. If the old document was already
        // loaded, the new module is not the one this tab will ask for.
        const parent = source.dependency;
        const replacement = parent?.successor;
        const freshTarget = replacement?.target ?? source.target;
        const match = freshTarget && newSlot.get(key(freshTarget, ref.attr));
        if (
          oldSlot.get(key(ref.source, ref.attr)) &&
          (replacement ||
            source.status === 'pass' ||
            source.reason === 'Asset changed at the same URL') &&
          match &&
          match.pathname !== ref.pathname
        ) {
          const check = now.reference(match);
          if (check.status === 'pass' && check.target && check.target !== ref.target) {
            const beforeExt = ref.target?.split('.').at(-1)?.toLowerCase();
            const nextExt = check.target.split('.').at(-1)?.toLowerCase();
            if (beforeExt === nextExt) {
              dep.successor = check;
              if (parent && replacement) dep.until = parent.until ?? parent.index;
            }
          }
        }
        step.dependency = dep;
      }
    }
    if (step.prior && !oldAt.has(step.prior)) oldAt.set(step.prior, index);
  }
}

export function atCut(step: Replay, cut: number) {
  const dep = step.dependency;
  if (!dep?.successor || (dep.until ?? dep.index) < cut) return step;
  // The only reference at that source now names the new file. Never silently
  // alter the raw recording in the report or the set of repair findings.
  return {
    ...step,
    ...dep.successor,
    reason: undefined,
    via: dep.successor.via,
    preserved: false,
    substituted: true,
  };
}

export function afterDeploy(steps: Replay[], cut: number) {
  const current = steps.map((s) => atCut(s, cut));
  const remaining = current.slice(cut);
  const broken = remaining.filter((step) => step.status === 'broken');
  const reviews = remaining.filter((step) => step.status === 'review');
  return {
    current,
    remaining,
    broken,
    reviews,
    first: remaining.find((step) => step.status !== 'pass'),
  };
}
// Positions count retained requests completed before deployment. The first
// affected position follows the last possible handoff to a working successor.
export function exposure(step: Replay, index: number) {
  if (step.status === 'pass') return;
  const dep = step.dependency;
  const from = dep?.successor ? (dep.until ?? dep.index) + 1 : 0;
  return { from, through: index };
}

export function affectedSteps(steps: Replay[], cut: number) {
  const affected = new Set<number>();
  steps.forEach((step, index) => {
    const span = exposure(step, index);
    if (span && span.from <= cut && cut <= span.through) affected.add(index + 1);
  });
  return affected;
}

// One visit with n observed requests has n + 1 possible release positions.
// A resource is already in memory after its own request. A unique successor
// may also protect the beginning of the visit. Add the intervening interval
// once, then accumulate counts to cover all positions in linear time.
export function sweep(steps: Replay[]) {
  const total = steps.length + 1;
  const failures = new Int32Array(total + 1);
  const uncertain = new Int32Array(total + 1);
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const span = exposure(step, i);
    if (!span) continue;
    const diff = step.status === 'broken' ? failures : uncertain;
    diff[span.from]++;
    diff[span.through + 1]--;
  }
  const ranges: { from: number; through: number; broken: number; review: number }[] = [];
  let broken = 0,
    review = 0,
    failing = 0,
    needsReview = 0,
    worst = 0,
    peakFailures = 0,
    peakReview = 0;
  for (let cut = 0; cut < total; cut++) {
    broken += failures[cut];
    review += uncertain[cut];
    if (broken) failing++;
    else if (review) needsReview++;
    if (broken > peakFailures || (broken === peakFailures && review > peakReview)) {
      worst = cut;
      peakFailures = broken;
      peakReview = review;
    }
    const prev = ranges.at(-1);
    if (prev && prev.broken === broken && prev.review === review) prev.through = cut;
    else ranges.push({ from: cut, through: cut, broken, review });
  }
  return { total, failing, needsReview, clear: total - failing - needsReview, worst, ranges };
}

export function criticalCut(steps: Replay[]) {
  return sweep(steps).worst;
}
