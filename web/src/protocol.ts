import type { Preferences, Task } from './config.ts';
import type { Trial, Report, Check } from './model.ts';
export interface Selection {
  kind: 'zip' | 'folder' | 'html';
  files: File[];
  paths?: string[];
}
export interface Job {
  current: Selection;
  previous?: Selection;
  task: Task;
  settings: Preferences;
  har?: File;
}
export type Command =
  | { cmd: 'start'; job: Job }
  | { cmd: 'example' }
  | { cmd: 'samples' }
  | { cmd: 'apply'; trial: Trial }
  | { cmd: 'inspect'; path: string }
  | { cmd: 'export' };
export type Message =
  | { event: 'progress'; phase: string; done?: number; total?: number }
  | { event: 'results'; report: Report }
  | { event: 'error'; detail: string }
  | { event: 'checked'; check: Check }
  | { event: 'download'; bytes: Uint8Array; name: string };
