import { scan } from './scan.ts';
import { moduleEdges } from './modules.ts';
import type { Config, Scan, Site } from './types.ts';

export function analyze(site: Site, config: Config): Scan {
  const html = scan(site, config);
  const modules = moduleEdges(site, html, config);
  return {
    pages: html.pages,
    refs: html.refs.concat(modules.refs),
    notes: html.notes.concat(modules.notes),
    skipped: html.skipped + modules.skipped,
  };
}
