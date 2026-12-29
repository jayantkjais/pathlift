import type { Config, Site, Scan } from './types.ts';
import type { Preferences, Task } from './config.ts';
import type { Visit } from './visit.ts';

export interface Build {
  site: Site;
  scan: Scan;
}
export type Category = 'build' | 'saved' | 'tab' | 'visit';
export type Severity = 'broken' | 'review' | 'fixed';
export type Result = 'pass' | 'broken' | 'review';
export interface PageMatch {
  path: string;
  evidence: 'bytes' | 'heading';
}
export interface Finding {
  alternative?: PageMatch;
  category: Category;
  status: Severity;
  history: 'new' | 'existing' | 'recovered' | 'unverified' | 'current';
  title: string;
  path: string;
  explanation: string;
  advice: string;
  file?: string;
  line?: number;
  attr?: string;
  alsoInTab?: boolean;
  alsoInVisit?: boolean;
  /** One-based position in the retained visit, independent of skipped HAR entries. */
  visitStep?: number;
  via?: string;
  before?: string;
  after?: string;
  redirect?: { from: string; to: string };
  retryRedirect?: string;
  retain?: { file: string; size: number };
}
export interface Match {
  reasons: string[];
  matches: string[];
  hold: boolean;
}
export interface Trial {
  redirects: { from: string; to: string }[];
  keep: string[];
}
export const emptyTrial = (): Trial => ({ redirects: [], keep: [] });
export interface Check {
  alternative?: PageMatch;
  path: string;
  end: string;
  target?: string;
  via?: string;
  status: Result;
  reason?: string;
}
export interface Replay extends Check {
  order: number;
  type: string;
  prior?: string;
  preserved?: boolean;
  /** A previous file observed before this asset and the corresponding new reference. */
  dependency?: {
    index: number;
    source: string;
    line: number;
    successor?: Check;
    /** Last release position that uses this successor, inclusive. */ until?: number;
  };
}
export interface Stats {
  files: number;
  pages: number;
  refs: number;
  skipped: number;
  size: number;
}
export interface Totals {
  broken: number;
  review: number;
  fixed: number;
  passed: number;
}
export interface Plan {
  trial: Trial;
  bytes: number;
  previous?: Totals;
  originalTiming?: { failing: number; needsReview: number };
}
export interface Report {
  demo: boolean;
  task: Task;
  settings: Preferences;
  name: string;
  older?: string;
  identity: Match;
  stats: Stats;
  previous?: Stats;
  changes?: { added: number; removed: number; modified: number; unverified: number };
  totals: Totals;
  scope: Record<Category, number>;
  findings: Finding[];
  more: number;
  watches: Check[];
  replay: Replay[];
  rollback?: import('./rollback.ts').RollbackReport;
  timing?: ReturnType<typeof import('./boundary.ts').sweep>;
  omitted: number;
  pages: string[];
  notes: string[];
  plan: Plan;
}
export interface Context {
  config: Config;
  settings: Preferences;
  task: Task;
  old?: Build;
  next: Build;
  demo: boolean;
  visit?: Visit;
}
