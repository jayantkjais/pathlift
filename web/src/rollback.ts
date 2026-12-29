import { atCut } from './boundary.ts';
import type { Build, Replay } from './model.ts';
import type { Resolver } from './trace.ts';
import { isNavigation } from './trace.ts';
import type { Reference } from './types.ts';

/** Both positions count completed requests. At least one request must see B. */
export interface Window {
  latestDeploy: number;
  sourceStep: number;
  requestStep: number;
}
type Status = 'broken' | 'review';
export interface RollbackFinding {
  status: Status;
  path: string;
  reason: string;
  source: string;
  line: number;
  sources: number;
  candidate: string;
  restored?: string;
  via?: string;
  window?: Window;
}
type Edge = { status: Status; window: Window };

export function atRollback(w: Window, deploy: number, restore: number) {
  return deploy <= w.latestDeploy && w.sourceStep <= restore && restore < w.requestStep;
}

// At a fixed restore point, each exposed dependency covers a prefix of
// possible deployment positions. Their union is just the longest prefix.
// Paint the smaller widths first. With a bounded recording we use two short
// rows and never allocate the triangular matrix of all release pairs.
export function pairTotals(length: number, edges: Edge[]) {
  const failures = new Uint32Array(length + 1);
  const reviews = new Uint32Array(length + 1);
  for (const { status, window: w } of [...edges].sort(
    (a, b) => a.window.latestDeploy - b.window.latestDeploy
  )) {
    const row = status === 'broken' ? failures : reviews;
    row.fill(w.latestDeploy + 1, w.sourceStep, w.requestStep);
  }
  let exposed = 0,
    uncertain = 0;
  for (let r = 1; r <= length; r++) {
    exposed += failures[r];
    uncertain += Math.max(0, reviews[r] - failures[r]);
  }
  return { pairs: (length * (length + 1)) / 2, exposed, uncertain };
}

function asset(ref: Reference) {
  if (!ref.pathname || ref.attr === 'new URL()' || isNavigation(ref)) return false;
  return (
    ref.kind === 'style' ||
    /^(?:import$|import\(\)$|export from$|script\[|CSS |style |video\[|audio\[|track\[|source\[|img\[|image\[|use\[|input\[|link\[imagesrcset\])/.test(
      ref.attr
    ) ||
    (ref.attr === 'link[href]' &&
      /\.(?:css|[cm]?js|png|ico|svg|woff2?|webp|avif|jpe?g)$/i.test(ref.pathname))
  );
}

interface Linked {
  source: string;
  target: string;
  window: Window;
}
function replacementWindows(steps: Replay[]) {
  const result = new Map<string, Linked | null>();
  for (let i = 0; i < steps.length; i++) {
    const dep = steps[i].dependency;
    if (!dep?.successor?.target) continue;
    const { path, target } = dep.successor;
    const parent = atCut(steps[dep.index], 0);
    if (!parent.target || dep.index >= i) continue;
    // A path with multiple possible initiating requests has no single timing.
    result.set(
      path,
      result.has(path)
        ? null
        : {
            source: parent.target,
            target,
            window: {
              latestDeploy: dep.until ?? dep.index,
              sourceStep: dep.index + 1,
              requestStep: i + 1,
            },
          }
    );
  }
  return result;
}

function problem(ref: Reference, current: string, old: Build, next: Build, prior: Resolver) {
  // Resolve this URL afresh against A. In particular, never inherit a filename
  // hint, hash match or redirect from the candidate's scan.
  const restored = prior.reference({
    ...ref,
    target: undefined,
    reason: undefined,
    fix: undefined,
    via: undefined,
  });
  if (restored.status !== 'pass' || !restored.target) {
    return {
      status: restored.status === 'broken' ? ('broken' as const) : ('review' as const),
      reason: restored.reason ?? 'The previous build could not verify this file',
      restored: restored.target,
      via: restored.via,
    };
  }
  const a = old.site.files.get(restored.target),
    b = next.site.files.get(current);
  if (a?.digest && b?.digest && a.digest === b.digest) return;
  const different = a?.size !== b?.size || !!(a?.digest && b?.digest);
  return {
    status: 'review' as const,
    reason: different
      ? 'The previous build serves different bytes'
      : 'The two files could not be verified',
    restored: restored.target,
    via: restored.via,
  };
}

// Forward repairs belong to B. A rollback restores A with its own files and
// routing rules. This check must never offer a B patch for the restored site.
export function checkRollback(
  old: Build,
  next: Build,
  prior: Resolver,
  now: Resolver,
  steps: Replay[]
) {
  const links = replacementWindows(steps);
  const checked = new Map<string, RollbackFinding | undefined>();
  const sources = new Map<string, Set<string>>();
  const events: Edge[] = [];
  let matched = 0;
  for (const ref of next.scan.refs) {
    if (!asset(ref)) continue;
    const current = now.reference(ref);
    if (current.status !== 'pass' || !current.target || next.scan.pages.has(current.target))
      continue;
    const path = ref.pathname;
    const previous = checked.get(path);
    const linked = links.get(path);
    const timed =
      linked && linked.source === ref.source && linked.target === current.target
        ? linked.window
        : undefined;
    if (timed) {
      links.delete(path);
      matched++;
    }
    // Count distinct URLs, including all their source files. Prefer the source
    // with a defensible visit window over a second reference to the same file.
    if (!checked.has(path)) {
      const issue = problem(ref, current.target, old, next, prior);
      checked.set(
        path,
        issue
          ? {
              ...issue,
              path,
              source: ref.source,
              line: ref.line,
              sources: 1,
              candidate: current.target,
            }
          : undefined
      );
    }
    const item = previous ?? checked.get(path);
    if (!item) continue;
    if (item.source !== ref.source) {
      let names = sources.get(path);
      if (!names) {
        names = new Set([item.source]);
        sources.set(path, names);
      }
      names.add(ref.source);
      item.sources = names.size;
    }
    if (timed) {
      item.source = ref.source;
      item.line = ref.line;
      item.window = timed;
      events.push({ status: item.status, window: timed });
    }
  }
  const all: RollbackFinding[] = [];
  let broken = 0;
  for (const item of checked.values()) {
    if (!item) continue;
    if (item.status === 'broken') broken++;
    all.push(item);
  }
  all.sort(
    (a, b) =>
      Number(!!b.window) - Number(!!a.window) ||
      Number(a.status === 'review') - Number(b.status === 'review') ||
      (a.window?.requestStep ?? 0) - (b.window?.requestStep ?? 0) ||
      a.path.localeCompare(b.path)
  );
  const findings: RollbackFinding[] = [];
  let chars = 0;
  for (const item of all) {
    chars +=
      item.path.length +
      item.source.length +
      item.candidate.length +
      (item.restored?.length ?? 0) +
      (item.via?.length ?? 0);
    if (chars > 2 * 1024 * 1024 || findings.length >= 300) break;
    findings.push(item);
  }
  return {
    checked: checked.size,
    broken,
    review: all.length - broken,
    findings,
    omitted: all.length - findings.length,
    timing: matched
      ? { matched, atRisk: events.length, ...pairTotals(steps.length, events) }
      : undefined,
  };
}
export type RollbackReport = ReturnType<typeof checkRollback>;
