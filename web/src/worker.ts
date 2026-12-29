import { example, exampleFiles } from './example.ts';
import { configFor, parseWatchList } from './config.ts';
import { readFolder, readZip, zipFiles } from './files.ts';
import { livePage, readPage, publicURL } from './input.ts';
import type { Context, Report, Trial } from './model.ts';
import { emptyTrial } from './model.ts';
import type { Command, Job, Message, Selection } from './protocol.ts';
import { review } from './report.ts';
import { analyze } from './analyze.ts';
import type { Resolver } from './trace.ts';
import { patchZip } from './trial.ts';
import { parseVisit } from './visit.ts';

function reply(message: Message) {
  self.postMessage(message);
}
function update(phase: string, done?: number, total?: number) {
  reply({ event: 'progress', phase, done, total });
}
function unpack(selection: Selection) {
  const { files, paths } = selection;
  // Dragged directory paths are separate because a File clone can lose expando properties.
  if (paths?.length === files.length) {
    files.forEach((file, i) => {
      if (paths[i] && file.webkitRelativePath !== paths[i])
        Object.defineProperty(file, 'webkitRelativePath', { value: paths[i] });
    });
  }
  return files;
}
async function intake(input: Selection, description: string) {
  const files = unpack(input);
  update(description);
  try {
    const progress = (done: number, total: number) => {
      if (done === total || !(done % Math.ceil(total / 80))) update(description, done, total);
    };
    if (!files[0]) throw new Error('Choose a ZIP or the output folder containing index.html.');
    if (input.kind === 'zip') return await readZip(files[0], progress);
    if (input.kind === 'html') return await readPage(files[0]);
    return await readFolder(files, progress);
  } catch (error) {
    throw new Error(description + ' failed. ' + (error as Error).message);
  }
}
async function prepare(job: Job) {
  const settings = { ...job.settings };
  let config = configFor(settings.address, settings.host);
  if (job.task === 'live') publicURL(config);
  let visit;
  if (job.har) {
    update('Reading the recorded visit');
    if (job.har.size > 32 * 1024 * 1024)
      throw new Error('Record a shorter visit. The limit for a HAR is 32 MiB.');
    visit = parseVisit(await job.har.text(), config);
    if (!visit.requests.length)
      throw new Error(
        'The recording has no matching requests. Check the site address or choose another HAR.'
      );
    if (!config.knownOrigin) {
      settings.address = visit.origin + new URL(config.url).pathname;
      config = configFor(settings.address, settings.host);
    }
  }
  parseWatchList(settings.mustWork, config);
  const next = await intake(job.current, 'Reading the new build');
  let old;
  if (job.task === 'live') {
    update('Reading the live homepage');
    old = await livePage(config);
  } else if (job.task !== 'check') {
    if (!job.previous)
      throw new Error('Choose the previous files or switch to just checking the new build.');
    old = await intake(job.previous, 'Reading the previous version');
  }
  update('Checking routes, links and assets');
  const ctx: Context = {
    config,
    settings,
    task: job.task,
    demo: false,
    visit,
    old: old ? { site: old, scan: analyze(old, config) } : undefined,
    next: { site: next, scan: analyze(next, config) },
  };
  return { ctx, files: job.previous?.files ?? [] };
}
interface Session {
  ctx: Context;
  files: File[];
  resolver: Resolver;
  initial: Report;
  report: Report;
}
let session: Session | undefined;
function validateTrial(state: Session, trial: Trial) {
  // Only restore specific proven missing paths. No arbitrary path can be selected.
  const allowed = new Set(
    [...state.initial.findings, ...state.report.findings].flatMap((f) =>
      f.retain ? [f.retain.file] : []
    )
  );
  const previous = new Set(state.report.plan.trial.keep);
  if (trial.keep.some((file) => !allowed.has(file) && !previous.has(file)))
    throw new Error('Choose a missing asset from the report.');
  const from = new Set(
    state.initial.findings.flatMap((f) => (f.redirect ? [f.redirect.from] : []))
  );
  if (trial.redirects.some((pair) => !from.has(pair.from)))
    throw new Error('Choose an old address from the report.');
}

async function handle(action: Command) {
  if (action.cmd === 'samples') {
    const data = await exampleFiles();
    const bytes = await zipFiles(
      new Map([
        ['alder-v1.zip', data.previous],
        ['alder-v2.zip', data.candidate],
        ['alder.har', new TextEncoder().encode(data.recording)],
      ])
    );
    reply({ event: 'download', bytes, name: 'pathlift-example.zip' });
    return;
  }
  if (action.cmd === 'start' || action.cmd === 'example') {
    session = undefined;
    const { ctx, files } = action.cmd === 'start' ? await prepare(action.job) : await example();
    update('Replaying saved links and open tabs');
    const { report, resolver } = review(ctx);
    session = { ctx, files, initial: report, report, resolver };
    reply({ event: 'results', report });
    return;
  }
  if (!session) throw new Error('Start a new check first.');
  const { ctx, files, initial } = session;
  switch (action.cmd) {
    case 'inspect':
      reply({ event: 'checked', check: session.resolver.inspect(action.path) });
      break;
    case 'apply': {
      validateTrial(session, action.trial);
      const trial = action.trial;
      const editing = trial.keep.length || trial.redirects.length;
      const { report, resolver } = review(
        ctx,
        editing ? trial : emptyTrial(),
        editing ? initial.totals : undefined
      );
      if (editing && initial.timing) {
        const { failing, needsReview } = initial.timing;
        report.plan.originalTiming = { failing, needsReview };
      }
      Object.assign(session, { report, resolver });
      reply({ event: 'results', report });
      break;
    }
    case 'export': {
      const bytes = await patchZip(ctx, session.report.plan.trial, files);
      reply({ event: 'download', bytes, name: 'pathlift-patch.zip' });
      break;
    }
  }
}
let busy = false;
self.onmessage = async (event: MessageEvent<Command>) => {
  if (busy) return;
  busy = true;
  try {
    await handle(event.data);
  } catch (error) {
    reply({
      event: 'error',
      detail:
        error instanceof Error
          ? error.message
          : 'The check failed. Select the built website folder and try again.',
    });
  } finally {
    busy = false;
  }
};
