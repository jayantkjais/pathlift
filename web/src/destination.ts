import { label, sourcePath } from './config.ts';
import type { Build, Check, PageMatch } from './model.ts';
import type { Resolver } from './trace.ts';
import type { Config, Page } from './types.ts';

function description(page: Page) {
  if (!page.title || !page.heading || page.title.length + page.heading.length <= 8) return;
  // The HTML reader caps metadata. Equal prefixes of truncated text are weak evidence.
  if (page.title.length >= 2048 || page.heading.length >= 2048) return;
  return JSON.stringify([page.title, page.heading, page.lang]);
}
function record(map: Map<string, string | null>, key: string | undefined, name: string) {
  if (key) map.set(key, map.has(key) ? null : name);
}
function index(build: Build) {
  const contents = new Map<string, string | null>();
  const headings = new Map<string, string | null>();
  for (const [name, page] of build.scan.pages) {
    if (/(^|\/)404\.html?$/i.test(name)) continue;
    record(contents, build.site.files.get(name)?.digest, name);
    record(headings, description(page), name);
  }
  return { contents, headings };
}

// Only compare a previous document with a reachable, unique copy in B. This
// layer must not change the raw router, candidate link checks or asset replay.
export function pageDestinations(
  previous: Build | undefined,
  next: Build,
  now: Resolver,
  config: Config
) {
  const old = previous && index(previous);
  const fresh = previous && index(next);
  const matches = new Map<
    string,
    { file: string; path: string; evidence: PageMatch['evidence'] } | null
  >();

  function match(source: string) {
    if (!previous || !old || !fresh) return;
    if (matches.has(source)) return matches.get(source) ?? undefined;
    matches.set(source, null);
    const page = previous.scan.pages.get(source);
    if (!page) return;
    const digest = previous.site.files.get(source)?.digest;
    const heading = description(page);
    const same = digest && old.contents.get(digest) === source && fresh.contents.get(digest);
    const named = heading && old.headings.get(heading) === source && fresh.headings.get(heading);
    const file = same || named;
    if (!file) return;
    const path = sourcePath(file, config);
    const check = now.trace(path);
    if (check.status !== 'pass' || check.target !== file) return;
    const evidence: PageMatch['evidence'] = same ? 'bytes' : 'heading';
    const result = { file, path, evidence };
    matches.set(source, result);
    return result;
  }

  function assess(prior: Check | undefined, current: Check, hash = ''): Check {
    if (
      !previous ||
      prior?.status !== 'pass' ||
      !prior.target ||
      current.status !== 'pass' ||
      !current.target
    )
      return current;
    const candidate = match(prior.target);
    if (!candidate || candidate.file === current.target) return current;
    const oldPage = previous.scan.pages.get(prior.target);
    const landed = next.scan.pages.get(current.target);
    // A content snapshot can become an archive while the original URL
    // receives a normal update. An unchanged description takes precedence.
    if (
      !oldPage ||
      !landed ||
      ((oldPage.title || oldPage.heading) &&
        oldPage.title === landed.title &&
        oldPage.heading === landed.heading &&
        oldPage.lang === landed.lang)
    )
      return current;
    if (hash) {
      const section = now.trace(candidate.path, hash);
      if (section.status !== 'pass' || section.target !== candidate.file) return current;
    }
    return {
      ...current,
      status: 'review',
      reason: 'This link may open the wrong page',
      alternative: { path: label(candidate.path, hash), evidence: candidate.evidence },
    };
  }
  return { match, assess };
}
