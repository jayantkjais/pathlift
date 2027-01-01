import { hostName } from './config.ts';
import type { Host, Upload } from './config.ts';
import { announce, button, by, download, focus, icon, openHelp, ui } from './dom.ts';
import type { Message, Command, Job } from './protocol.ts';
import type { Report } from './model.ts';
import { picker, selectionName } from './pick.ts';
import { bindExample } from './replay.ts';
import { Workspace, type StartView } from './workspace.ts';

declare const __WORKER__: string;
type Screen = 'working' | 'start' | 'mismatch' | 'workspace';
let state: Screen = 'start';
let worker: Worker | undefined;
let demo: Report | undefined;
let running: Command['cmd'] | undefined;
const examples = new Map<string, StartView | 'redirect'>([
  ['#booking', 'replay'],
  ['#rollback', 'rollback'],
  ['#redirect', 'redirect'],
]);
let demoView: StartView | 'redirect' | undefined;
let timeout: number | undefined;
let mode = 'files';
const input = (id: string) => by<HTMLInputElement>(id);
const submit = by<HTMLButtonElement>('check');
const theme = by<HTMLButtonElement>('theme');
const automatic = matchMedia('(prefers-color-scheme: dark)');
function showTheme(dark: boolean) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  theme.title = dark ? 'Use light mode' : 'Use dark mode';
  theme.setAttribute('aria-label', theme.title);
  theme.replaceChildren(icon(dark ? 'sun' : 'moon'));
}
showTheme(automatic.matches);
automatic.onchange = () => showTheme(automatic.matches);
theme.onclick = () => showTheme(document.documentElement.dataset.theme !== 'dark');

by('jump-example').onclick = () => {
  by('specimen').scrollIntoView({ block: 'start' });
  focus(input('position'));
};

function display(next: Screen) {
  for (const view of ['start', 'working', 'mismatch', 'workspace']) by(view).hidden = next !== view;
  state = next;
  if (next === 'start' && (examples.has(location.hash) || location.hash === '#specimen')) {
    // Returning home should make a refresh open the checker again.
    history.replaceState(null, '', location.href.split('#')[0]);
  }
  by('notice').hidden = true;
  if (next !== 'working') window.scrollTo(0, 0);
  document.title =
    next === 'workspace'
      ? 'Pathlift · Deployment report'
      : 'Pathlift · Test a static site before deployment';
}
function fail(detail: string) {
  if (state === 'working') display('start');
  const guide = by<HTMLDialogElement>('guide');
  if (guide.open) guide.close();
  const alert = by('notice');
  alert.replaceChildren(icon('circle-alert'), ui('span', '', detail));
  alert.hidden = false;
  focus(alert);
}
function refresh() {
  by('notice').hidden = true;
  const live = mode === 'live';
  const prior = previous.get();
  const visit = recorded.get();
  by('old-picker').hidden = live;
  by('previous-url').hidden = !live;
  by('address-wrap').hidden = live;
  by('host-hint').textContent = live
    ? 'The live homepage supplies the site address.'
    : 'This identifies same-site links. It won’t request a page.';
  const host = input('host').value as Host;
  by('host-choice').textContent = hostName[host];
  by('upload-method').hidden = host !== 'cloudflare';
  const priorText = live ? 'Live URL' : prior ? selectionName(prior) : 'For open tabs';
  by('prior-choice').textContent = priorText;
  by('prior-choice').classList.toggle('added', !!prior || live);
  by('visit-choice').textContent = visit ? selectionName(visit) : 'Optional HAR';
  by('visit-choice').classList.toggle('added', !!visit);
  submit.firstElementChild!.textContent = live
    ? 'Read homepage and check'
    : prior
      ? 'Compare releases'
      : visit
        ? 'Replay visit'
        : 'Check build';
}
const current = picker('new-picker', 'site', refresh, fail);
const previous = picker('old-picker', 'site', refresh, fail);
const recorded = picker('har-picker', 'har', refresh, fail);
function priorMode(value: string) {
  mode = value;
  const choice = document.querySelector<HTMLInputElement>('input[name=prior][value=' + mode + ']')!;
  choice.checked = true;
  previous.select(mode === 'html' ? 'html' : 'site');
  refresh();
}
by('previous-mode').onchange = (e) => priorMode((e.target as HTMLInputElement).value);
by('no-url').onclick = () => {
  input('published').value = '';
  priorMode('files');
  focus(by('previous-mode').querySelector('input')!);
};
by('host').onchange = refresh;
refresh();
function stop() {
  clearStatus();
  demoView = undefined;
  worker?.terminate();
  worker = undefined;
  running = undefined;
  demo = undefined;
}
function clearStatus() {
  clearTimeout(timeout);
  running = undefined;
  by('workspace').removeAttribute('aria-busy');
  by('samples').removeAttribute('aria-busy');
  by('specimen').removeAttribute('aria-busy');
}
function reset() {
  stop();
  by<HTMLFormElement>('setup').reset();
  current.reset();
  previous.reset();
  recorded.reset();
  priorMode('files');
  by('setup')
    .querySelectorAll('details')
    .forEach((el) => (el.open = false));
  by('workspace').replaceChildren();
  by('mismatch').replaceChildren();
  desk = workspace();
  display('start');
  focus(by('intro-title'));
  startExample();
}
function back() {
  if (running) stop();
  display('start');
  if (!demo) startExample();
  focus(by('intro-title'));
}
function workspace() {
  return new Workspace({
    send,
    back,
    reset,
    recheck: () => {
      current.reset();
      back();
      focus(by('new-picker').querySelector('button')!);
    },
  });
}
let desk = workspace();
by('home').onclick = (e) => {
  e.preventDefault();
  if (state === 'working') stop();
  back();
};
by('cancel').onclick = () => {
  stop();
  back();
  announce('Check cancelled. Your selection is still here.');
};
document
  .querySelectorAll<HTMLButtonElement>('[data-help]')
  .forEach((b) => (b.onclick = () => openHelp(b.dataset.help!)));
document
  .querySelectorAll<HTMLButtonElement>('[data-close]')
  .forEach((b) => (b.onclick = () => by<HTMLDialogElement>(b.dataset.close!).close()));
for (const event of ['drop', 'dragover'])
  document.addEventListener(event, (e) => e.preventDefault());

function makeJob(): Job {
  if (document.querySelector('.picker[aria-busy="true"]'))
    throw new Error('The folder is still opening. Wait for the file count and try again.');
  const file = current.get();
  if (!file)
    throw new Error(
      'Choose your new site folder or ZIP first. Use the output folder that contains index.html.'
    );
  const live = mode === 'live';
  if (live && !input('published').value.trim()) {
    by<HTMLDetailsElement>('prior-option').open = true;
    throw new Error('Enter the live homepage address or remove the live comparison.');
  }
  const old = live ? undefined : previous.get();
  const task = live ? 'live' : old?.kind === 'html' ? 'page' : old ? 'compare' : 'check';
  const settings = {
    address: input(live ? 'published' : 'address').value.trim(),
    host: input('host').value as Host,
    upload: input('upload').value as Upload,
    mustWork: input('watch').value,
  };
  return { current: file, previous: old, task, settings, har: recorded.get()?.files[0] };
}
by('setup').onsubmit = (e) => {
  e.preventDefault();
  try {
    const job = makeJob();
    stop();
    display('working');
    by('phase').textContent = 'Opening files';
    by('progress').removeAttribute('value');
    by('file-number').textContent = '';
    focus(by('phase'));
    send({ cmd: 'start', job });
  } catch (error) {
    fail((error as Error).message);
  }
};
function showReport(r: Report, first: boolean, view: StartView = 'deployment') {
  if (state !== 'workspace') display('workspace');
  if (first) desk.begin(r, r.demo ? Number(input('position').value) : undefined, view);
  else {
    desk.update(r);
    announce('Trial checked. ' + r.totals.broken + ' broken. ' + r.totals.review + ' to review.');
  }
}
function mismatch(r: Report) {
  display('mismatch');
  const title = ui('h1', '', 'Is this the right website?');
  title.id = 'mismatch-title';
  const info = ui(
    'div',
    'mismatch-body',
    icon('circle-alert'),
    title,
    ui('p', 'lead', 'Please check the ZIP or folder before comparing releases.')
  );
  const list = ui('ul', 'notes');
  for (const reason of r.identity.reasons) list.append(ui('li', '', reason));
  info.append(list);
  if (r.identity.matches.length)
    info.append(ui('p', 'note', 'Also found · ' + r.identity.matches.join(' · ')));
  const controls = ui(
    'div',
    'row',
    button('Review files', back, 'primary', 'arrow-left'),
    button('Compare anyway', () => showReport(r, true), 'secondary')
  );
  info.append(controls);
  by('mismatch').replaceChildren(info);
  focus(title);
}
function receive(message: Message) {
  const cmd = running;
  if (message.event === 'progress') {
    const p = by<HTMLProgressElement>('progress');
    by('phase').textContent = message.phase;
    if (message.total) {
      p.value = (message.done ?? 0) / message.total;
    } else p.removeAttribute('value');
    by('file-number').textContent = message.total
      ? message.done + ' of ' + message.total + ' files'
      : '';
    return;
  }
  clearStatus();
  if (message.event === 'error') {
    fail(message.detail);
    return;
  }
  if (message.event === 'checked') {
    desk.checked(message.check);
    return;
  }
  if (message.event === 'download') {
    download(new Blob([new Uint8Array(message.bytes)], { type: 'application/zip' }), message.name);
    announce('Prepared ' + message.name);
    return;
  }
  const r = message.report;
  if (cmd === 'example') {
    demo = r;
    bindExample(r.replay);
    if (demoView === 'redirect') {
      // Rehearse a deliberately wrong destination with the example worker.
      // The fragment never supplies a visitor's filenames, URLs or rules.
      const previous = r.findings.find((item) => item.retain)?.retain;
      const address = r.findings.find((item) => item.redirect)?.redirect;
      if (previous && address) {
        send({
          cmd: 'apply',
          trial: { keep: [previous.file], redirects: [{ from: address.from, to: '/' }] },
        });
        return;
      }
      demoView = 'deployment';
    }
    if (demoView) showReport(r, true, demoView);
  } else if (cmd === 'apply' && r.demo && demoView === 'redirect') {
    demoView = 'deployment';
    showReport(r, true);
  } else if (cmd === 'start' && r.identity.hold) mismatch(r);
  else showReport(r, cmd === 'start');
}
function brokenWorker() {
  clearStatus();
  stop();
  fail(
    'This browser could not run the local checker. Try a recent version of Chrome, Edge, Firefox or Safari with workers enabled.'
  );
}
function send(command: Command) {
  if (running) return;
  if (!worker) {
    const url = URL.createObjectURL(new Blob([__WORKER__], { type: 'text/javascript' }));
    try {
      worker = new Worker(url);
    } catch {
      brokenWorker();
      return;
    } finally {
      URL.revokeObjectURL(url);
    }
    worker.onmessage = (e: MessageEvent<Message>) => receive(e.data);
    worker.onerror = brokenWorker;
    worker.onmessageerror = brokenWorker;
  }
  running = command.cmd;
  by('notice').hidden = true;
  if (command.cmd === 'apply' || command.cmd === 'export')
    by('workspace').setAttribute('aria-busy', 'true');
  if (command.cmd === 'samples') by('samples').setAttribute('aria-busy', 'true');
  timeout = window.setTimeout(() => {
    clearStatus();
    stop();
    display('start');
    fail('The check took longer than two minutes. Select a smaller build and try again.');
  }, 120000);
  try {
    worker.postMessage(command);
  } catch {
    brokenWorker();
  }
}
function startExample() {
  demoView = undefined;
  by('specimen').setAttribute('aria-busy', 'true');
  send({ cmd: 'example' });
}
by('samples').onclick = () => send({ cmd: 'samples' });
by('example').onclick = () => {
  if (demo) {
    if (desk.hasTrial) {
      stop();
      startExample();
      demoView = 'deployment';
    } else {
      demoView = 'deployment';
      showReport(demo, true);
    }
  } else {
    if (!running) startExample();
    demoView = 'deployment';
  }
};
startExample();
// A shared example only opens on a fresh load, never over a visitor's report.
demoView = examples.get(location.hash);
