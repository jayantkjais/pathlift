// Paths in a build are exact filenames relative to its root, without a leading slash.
// Use Map: filenames need not be safe JavaScript object keys.
export interface SiteFile {
  path: string;
  size: number;
  /** Text is retained only for HTML, CSS, JavaScript and recognized host configuration. */
  text?: string;
  readError?: string;
  /** Local content fingerprint, when available. */
  digest?: string;
}
export interface Site {
  name: string;
  files: Map<string, SiteFile>;
  /** Informational notes about selection or exclusions. */
  notes: string[];
}
export interface Config {
  /** Absolute HTTP(S) address with a trailing slash for the deployment directory. */
  url: string;
  clean: boolean;
  cloudflare: boolean;
  /** False when only a prefix was entered. */
  knownOrigin: boolean;
}
export interface Reference {
  source: string;
  line: number;
  attr: string;
  raw: string;
  /** Resource purpose when the URL alone does not identify its type. */
  kind?: 'style';
  /** Resolved encoded site pathname including prefix (without query/hash). */
  pathname: string;
  hash: string;
  target?: string;
  /** e.g. "Filename case" or "Anchor not found" */
  reason?: string;
  fix?: string;
  /** A rule matching this request. */
  via?: string;
}
export interface Page {
  anchors: Set<string>;
  title: string;
  canonical?: string;
  siteName?: string;
  /** HTML lang or empty. */
  lang: string;
  /** First primary heading if available, trimmed. */
  heading: string;
  noindex: boolean;
}
export interface Scan {
  pages: Map<string, Page>;
  refs: Reference[];
  skipped: number;
  notes: string[];
}
export type Progress = (done: number, total: number) => void;
