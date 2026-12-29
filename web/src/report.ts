import { parseWatchList, plainPath, sourcePath } from './config.ts';
import { pageDestinations } from './destination.ts';
import { checkRollback } from './rollback.ts';
import { compareIdentity } from './identity.ts';
import type {
  Build,
  Category,
  Check,
  Context,
  Finding,
  Report,
  Stats,
  Totals,
  Trial,
} from './model.ts';
import { emptyTrial } from './model.ts';
import { explainCuts, sweep } from './boundary.ts';
import { advice, isNavigation, resource, routes } from './trace.ts';
import { couldKeep, isVersioned, proposedBuild, redirectPath } from './trial.ts';
import type { Reference } from './types.ts';

function stats(build: Build): Stats {
  let size = 0;
  for (const file of build.site.files.values()) size += file.size;
  return {
    size,
    files: build.site.files.size,
    pages: build.scan.pages.size,
    refs: build.scan.refs.length,
    skipped: build.scan.skipped,
  };
}
function changes(a: Build, b: Build) {
  let removed = 0,
    added = 0,
    modified = 0,
    unverified = 0;
  for (const name of a.site.files.keys()) if (!b.site.files.has(name)) removed++;
  for (const [name, current] of b.site.files) {
    const before = a.site.files.get(name);
    if (!before) {
      added++;
      continue;
    }
    if (before.size !== current.size) modified++;
    else if (before.digest && current.digest) {
      if (before.digest !== current.digest) modified++;
    } else if (before.text !== undefined && current.text !== undefined) {
      if (before.text !== current.text) modified++;
    } else unverified++;
  }
  return { removed, added, modified, unverified };
}

const level = { broken: 0, review: 1, fixed: 2 };
const group = { visit: 0, saved: 1, tab: 2, build: 3 };
function order(a: Finding, b: Finding) {
  return (
    level[a.status] - level[b.status] ||
    group[a.category] - group[b.category] ||
    Number(a.history === 'existing') - Number(b.history === 'existing') ||
    a.path.localeCompare(b.path)
  );
}
function witness(ref: Reference) {
  return { file: ref.source, attr: ref.attr, line: ref.line };
}
function sameRef(ref: Reference) {
  return JSON.stringify([
    ref.source,
    ref.attr,
    ref.pathname,
    ref.hash,
    ref.pathname ? '' : ref.reason,
  ]);
}
function changedURL(a: Build | undefined, b: Build, first?: string, second?: string) {
  if (!a || !first || !second || !/\.(?:[cm]?js|css)$/i.test(first)) return false;
  const x = a.site.files.get(first)?.digest,
    y = b.site.files.get(second)?.digest;
  return !!x && !!y && x !== y;
}

export function review(ctx: Context, trial: Trial = emptyTrial(), previous?: Totals) {
  const { config, old, visit, task } = ctx;
  const full = task === 'compare';
  const { build, bytes } = proposedBuild(ctx, trial);
  const now = routes(build, config);
  const then = old ? routes(old, config) : undefined;
  const destination = pageDestinations(full ? old : undefined, build, now, config);
  const statsNow = stats(build);
  const scope = { build: 0, saved: 0, tab: 0, visit: 0 };
  const report: Report = {
    task,
    demo: ctx.demo,
    settings: ctx.settings,
    name: ctx.next.site.name,
    older: old?.site.name,
    identity: compareIdentity(ctx),
    stats: statsNow,
    previous: old ? stats(old) : undefined,
    changes: old && full ? changes(old, build) : undefined,
    findings: [],
    totals: { broken: 0, review: 0, fixed: 0, passed: 0 },
    scope,
    more: 0,
    watches: [],
    replay: [],
    omitted: visit?.skipped ?? 0,
    notes: [
      ...build.site.notes,
      ...build.scan.notes,
      ...now.notes,
      ...(old
        ? [...old.site.notes, ...old.scan.notes, ...(then?.notes ?? [])].map(
            (n) => 'Previous build · ' + n
          )
        : []),
      ...(visit?.notes ?? []),
    ],
    pages: Array.from(build.scan.pages.keys())
      .filter((n) => !/(^|\/)404\.html?$/.test(n))
      .slice(0, 500)
      .map((n) => sourcePath(n, config))
      .sort(),
    plan: { trial, bytes, previous },
  };
  const groups: Record<string, Finding[]> = {};
  let data = 0;
  function add(f: Finding) {
    report.totals[f.status]++;
    const key = f.status + '/' + f.category;
    const bucket = (groups[key] ??= []);
    if (bucket.length >= 300 || data > 8 * 1024 * 1024) {
      report.more++;
      return;
    }
    data += JSON.stringify(f).length;
    bucket.push(f);
  }
  function pass() {
    report.totals.passed++;
  }
  function siteIssue(
    path: string,
    title: string,
    explanation: string,
    advice: string,
    status: 'broken' | 'review' = 'broken'
  ) {
    scope.build++;
    add({ category: 'build', title, status, history: 'current', path, explanation, advice });
  }
  const root = new URL(config.url).pathname,
    files = build.site.files;
  scope.build++;
  const home = now.trace(root);
  if (home.status !== 'pass' || !home.target || !build.scan.pages.has(home.target)) {
    const nested = Array.from(files.keys()).find((path) => path.endsWith('/index.html'));
    scope.build--;
    siteIssue(
      root,
      'No working homepage',
      home.reason && home.via
        ? home.reason
        : 'The deployment root needs a readable index.html or a working homepage rule.',
      nested
        ? 'Check the folder you chose. Found ' +
            nested +
            '. Select its containing folder if that is the site root.'
        : 'Choose the built output folder with index.html at the top level.',
      home.status === 'review' ? 'review' : 'broken'
    );
  } else pass();
  if (config.cloudflare) {
    const dashboard = ctx.settings.upload === 'dashboard';
    const max = dashboard ? 1000 : 20000;
    if (files.size > max)
      siteIssue(
        root,
        'Too many files for this upload',
        files.size + ' files exceed the ' + max.toLocaleString('en-US') + ' file limit.',
        'Switch to a suitable deployment method or exclude unused build files.'
      );
    if (
      files.has('_worker.js') ||
      files.has('_routes.json') ||
      [...files.keys()].some((p) => p.startsWith('functions/') || p.startsWith('_worker.js/'))
    )
      siteIssue(
        root,
        'Server logic needs a preview',
        'Pages Functions or Workers can change the result of a request.',
        'Test those routes on a Cloudflare preview. This check does not run server code.',
        'review'
      );
    if (now.notes.length)
      siteIssue(
        '_redirects',
        'Some rules need review',
        now.notes[0],
        'Check the rule notes under coverage. Verify matching URLs in a preview.',
        'review'
      );
  }
  if (
    ctx.settings.host === 'pages' &&
    !files.has('.nojekyll') &&
    Array.from(files.keys()).some((name) => name.startsWith('_'))
  ) {
    siteIssue(
      '.nojekyll',
      'Check underscore folders',
      'A branch-based GitHub Pages build can skip paths beginning with an underscore.',
      'If you publish prebuilt files from a branch, add .nojekyll at the root.',
      'review'
    );
  }
  for (const [filename, file] of files) {
    if (config.cloudflare && file.size > 25 * 1024 * 1024)
      siteIssue(
        filename,
        'Over the Pages file limit',
        'This asset is larger than 25 MiB.',
        'Compress the file or host it separately and update its references.'
      );
    if (file.readError && !/\.(css|html?)$/i.test(filename))
      siteIssue(
        filename,
        'Could not verify this file',
        file.readError,
        'Check the file in the original folder and export a fresh copy.'
      );
    const page = build.scan.pages.get(filename);
    if (!page) continue;
    if (
      page.noindex &&
      !/(?:^|\/)404\.html?$/.test(filename) &&
      (!old?.scan.pages.get(filename)?.noindex || filename === 'index.html')
    )
      siteIssue(
        filename,
        'Search indexing is disabled',
        'A robots meta tag asks search engines to skip this page.',
        'Remove noindex if the page should appear in search results.',
        'review'
      );
  }
  if (build.site.notes.some((n) => /private|sensitive|secret/i.test(n)))
    siteIssue(
      root,
      'Review excluded files',
      'The selected export includes filenames that may contain private data. Pathlift did not read their contents.',
      'Check and remove any private files from the actual upload. Nothing in your folder has been deleted.',
      'review'
    );
  if (config.knownOrigin === false && build.scan.skipped > 0)
    report.notes.push('Absolute URLs need a website address to be recognized as local.');
  if (!config.cloudflare && files.has('_redirects'))
    report.notes.push('The selected host rules do not interpret _redirects.');
  if (!config.knownOrigin && [...build.scan.pages.values()].some((p) => !!p.canonical))
    report.notes.push(
      'Enter a site address to compare canonical domains with the intended destination.'
    );

  function suggested(ref: Reference) {
    if (!ref.fix) return undefined;
    try {
      const url = new URL(ref.fix, config.url);
      if (url.origin !== new URL(config.url).origin) return undefined;
      const result = resource(
        now.trace(url.pathname, decodeURIComponent(url.hash.slice(1))),
        ref.kind ?? ref.attr
      );
      if (result.status === 'pass' && !result.via) return url.pathname + url.hash;
    } catch {}
  }
  const original = new Map<string, Check>();
  if (full && old && then) {
    for (const ref of old.scan.refs) {
      const result = then.reference(ref);
      if (result.status !== 'pass') original.set(sameRef(ref), result);
    }
  }
  const failures = new Set<string>(),
    recovered = new Set<string>();
  for (const ref of build.scan.refs) {
    scope.build++;
    const result = now.reference(ref);
    const key = sameRef(ref),
      before = original.get(key);
    if (result.status === 'pass') {
      if (before && !recovered.has(key)) {
        recovered.add(key);
        add({
          category: 'build',
          history: 'recovered',
          status: 'fixed',
          path: result.path,
          title: 'Reference now resolves',
          explanation: before.reason ?? 'This reference did not resolve in the earlier build.',
          advice: 'The new build serves this request.',
          before: before.reason,
          after: result.target,
          via: result.via,
          ...witness(ref),
        });
      } else pass();
      continue;
    }
    if (failures.has(key)) continue;
    failures.add(key);
    const reason = result.reason || 'Check this link';
    const detail = ref.reason?.startsWith('Unreadable')
      ? build.site.files.get(ref.source)?.readError
      : undefined;
    add({
      category: 'build',
      history: before ? 'existing' : full ? 'new' : 'current',
      status: result.status,
      path: result.path,
      title: reason,
      explanation:
        detail ??
        (ref.pathname
          ? 'The new ' + ref.attr + ' reference does not reach a verified target.'
          : 'This reference could not be read as a local address.'),
      advice: advice(reason, suggested(ref), result.via),
      before: before?.reason,
      after: result.target,
      via: result.via,
      ...witness(ref),
    });
  }

  // Carry requests forward even when the new navigation has stopped linking to them.
  const seen = new Set<string>();
  const visitAssets = new Map(
    visit?.requests.filter((r) => r.type !== 'document').map((r) => [r.pathname, r]) ?? []
  );
  const tabEvidence = new Map<string, Reference>();
  // When a recorded document corroborates a broken saved link, keep the
  // repair and both sources on a single finding. Preserve the raw replay.
  const savedPages = new Map<string, Finding>();
  function literalMatch(from: string, path: string | undefined) {
    if (!path || from === path || from.length + path.length + 5 > 1000) return '';
    try {
      return redirectPath(path, ctx);
    } catch {
      // The filename can be served as-is but may not fit a literal Pages rule.
      return '';
    }
  }
  function replay(
    category: Exclude<Category, 'build'>,
    pathname: string,
    hash: string,
    prior: Check | undefined,
    checked: Check,
    ref?: Reference,
    known = false
  ) {
    // HAR intake already deduplicates by path AND resource type. A successful
    // document request must not silence a failed script at the same path.
    if (category !== 'visit') {
      const key = JSON.stringify([category, checked.path, checked.status, checked.reason]);
      if (seen.has(key)) return;
      seen.add(key);
    }
    scope[category]++;
    const oldName = prior?.target;
    const changed =
      checked.status === 'pass' &&
      category !== 'saved' &&
      changedURL(old, build, oldName, checked.target);
    if (checked.status === 'pass' && !changed) {
      pass();
      return;
    }
    const reason = changed
      ? 'Asset changed at the same URL'
      : (checked.reason ?? 'Check this path');
    const uncertain = checked.status === 'review' || changed || !known;
    let title = reason;
    let explanation =
      category === 'visit'
        ? 'A successful request from the recorded visit would now get a different result.'
        : category === 'tab'
          ? 'A tab still running the previous release can request this file after deployment.'
          : known
            ? 'This address was reachable in the previous build. A bookmark or shared link may still use it.'
            : 'This address appears on the previous homepage. Its earlier status is unknown.';
    if (category === 'saved' && !ref && prior?.status !== 'pass')
      explanation = 'You marked this as a link that must keep working.';
    const nextStep = advice(reason);
    const issue: Finding = {
      category,
      path: checked.path,
      visitStep: category === 'visit' ? report.replay.length : undefined,
      history: prior?.status === 'broken' ? 'existing' : known ? 'new' : 'unverified',
      status: uncertain ? 'review' : 'broken',
      title,
      explanation,
      advice: nextStep,
      before: oldName ?? (category === 'visit' ? 'Recorded success' : prior?.reason),
      after: checked.target,
      via: checked.via,
      ...(ref ? witness(ref) : {}),
    };
    if (checked.alternative) {
      issue.alternative = checked.alternative;
      if (
        category === 'saved' &&
        !hash &&
        trial.redirects.some((rule) => rule.from === checked.path)
      ) {
        const to = literalMatch(pathname, checked.alternative.path);
        if (to) issue.retryRedirect = to;
      }
      issue.explanation =
        'The link still opens. Another address ' +
        (checked.alternative.evidence === 'bytes'
          ? 'serves an exact copy of the previous page.'
          : 'matches the previous title, main heading and language.');
      issue.advice =
        'Compare the destinations. If the change was intentional, keep the current route.';
    } else if (changed) {
      issue.title = isVersioned(pathname)
        ? 'Versioned asset was overwritten'
        : 'One URL serves two versions';
      issue.advice =
        'Use a new content-based filename for the changed asset. Retain the previous file while older tabs may still need it.';
    } else if (category === 'saved') {
      if (reason === 'Anchor not found') issue.title = 'Page opens, but the section is gone';
      if (!checked.target && config.cloudflare && old && oldName && old.scan.pages.has(oldName)) {
        const candidate = destination.match(oldName);
        try {
          const from = redirectPath(pathname, ctx);
          const to = literalMatch(from, candidate?.path);
          if (!trial.redirects.some((pair) => pair.from === from)) issue.redirect = { from, to };
          if (to)
            issue.advice =
              'An exact content or title and heading match points to ' +
              to +
              '. Test the redirect and confirm it is the right page.';
        } catch {
          /* A path with placeholders or a different base cannot be copied into a literal rule. */
        }
      }
    } else if (!checked.target && !checked.via && oldName && couldKeep(ctx, oldName, pathname)) {
      issue.retain = { file: oldName, size: old!.site.files.get(oldName)!.size };
      issue.title = 'Previous asset is missing';
      issue.advice =
        'Keep this exact file for older tabs. Check that the previous code is safe to continue serving.';
    }
    if (category === 'saved' && !hash && known && !changed) savedPages.set(pathname, issue);
    add(issue);
  }
  for (const { pathname, hash } of parseWatchList(ctx.settings.mustWork, config)) {
    const prior = full ? then?.trace(pathname, hash) : undefined;
    const result = destination.assess(prior, now.trace(pathname, hash), hash);
    report.watches.push(result);
    replay('saved', pathname, hash, prior, result, undefined, true);
  }
  if (old && then) {
    if (full)
      for (const [file] of old.scan.pages) {
        if (/(^|\/)404\.html?$/.test(file)) continue;
        const path = sourcePath(file, config),
          prior = then.trace(path);
        if (prior.status === 'pass')
          replay(
            'saved',
            path,
            '',
            prior,
            destination.assess(prior, now.trace(path)),
            undefined,
            true
          );
      }
    for (const ref of old.scan.refs) {
      if (!ref.pathname) continue;
      const prior = full ? then.reference(ref) : undefined;
      if (prior && prior.status !== 'pass') continue;
      const result = now.reference({
        ...ref,
        target: undefined,
        reason: undefined,
        fix: undefined,
      });
      const navigation = isNavigation(ref) || !!(prior?.target && old.scan.pages.has(prior.target));
      // A proven missing hashed file hit by both a real visit and a static edge
      // needs one repair. Retain the source evidence with the captured request.
      if (
        !navigation &&
        !ref.hash &&
        visitAssets.has(ref.pathname) &&
        !result.target &&
        result.status === 'broken' &&
        prior?.target &&
        couldKeep(ctx, prior.target, ref.pathname)
      ) {
        if (!tabEvidence.has(ref.pathname)) {
          tabEvidence.set(ref.pathname, ref);
          scope.tab++;
        }
        continue;
      }
      replay(
        navigation ? 'saved' : 'tab',
        ref.pathname,
        ref.hash,
        prior,
        navigation ? destination.assess(prior, result, ref.hash) : result,
        ref,
        full
      );
    }
  }
  for (const item of visit?.requests ?? []) {
    const { pathname, type, order } = item;
    const prior = full ? then?.trace(pathname) : undefined;
    const raw = resource(now.trace(pathname), type);
    const result = type === 'document' ? destination.assess(prior, raw) : raw;
    const changed =
      result.status === 'pass' && changedURL(old, build, prior?.target, result.target);
    report.replay.push({
      ...result,
      order,
      type,
      prior: prior?.target,
      preserved: result.target ? trial.keep.includes(result.target) : false,
      ...(changed && result.status === 'pass'
        ? { status: 'review', reason: 'Asset changed at the same URL' }
        : {}),
    });
    const saved = type === 'document' && savedPages.get(pathname);
    if (saved && saved.status === result.status && !changed) {
      saved.alsoInVisit = true;
      saved.visitStep = report.replay.length;
      scope.visit++;
    } else replay('visit', pathname, '', prior, result, tabEvidence.get(pathname), true);
  }
  if (old && full && report.replay.length) explainCuts(report.replay, old, build, now);
  if (report.replay.length) report.timing = sweep(report.replay);
  if (old && full && then) report.rollback = checkRollback(old, build, then, now, report.replay);
  report.findings = Object.values(groups).flat().sort(order);
  for (const f of report.findings) {
    if (f.category === 'visit' && tabEvidence.has(f.path)) f.alsoInTab = true;
    if (ctx.demo && f.retain && f.category === 'visit') {
      f.title = 'Seat selection stops working';
      f.explanation =
        'The old booking page requests this script when the customer chooses a seat. Only the replacement script is in the new build.';
    }
    if (ctx.demo && f.alternative && f.path === '/tickets/' && f.after === 'index.html') {
      f.explanation =
        'Passengers following the ticket link reach the homepage. The new site still has an exact copy of the fares page at /fares/.';
      f.advice =
        'The recorded visit skipped this link. Try the fares page to repair the bookmark as well.';
    }
    if (ctx.demo && !f.alternative && f.path === '/tickets/' && f.category === 'saved') {
      f.title = 'The old ticket link stops working';
      f.explanation = 'A customer following a link in an old email will miss the new fares page.';
    }
  }
  report.notes = [...new Set(report.notes)];
  const resolver = {
    ...now,
    inspect(input: string) {
      const { pathname, hash } = plainPath(input.trim(), config);
      const prior = full ? then?.trace(pathname, hash) : undefined;
      return destination.assess(prior, now.trace(pathname, hash), hash);
    },
  };
  return { report, resolver };
}
