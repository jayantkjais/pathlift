import { atRollback } from './rollback.ts';
import { atCut } from './boundary.ts';
import type { RollbackFinding, RollbackReport } from './rollback.ts';
import type { Report } from './model.ts';
import { button, count, focus, icon, ui } from './dom.ts';
import { sampleStages } from './replay.ts';
import { hostName } from './config.ts';

const number = (n: number) => n.toLocaleString('en-US');
function slot(position: number) {
  return !position ? 'Before the visit' : 'After request ' + number(position);
}

// Every setting has A before the release, B for at least one request, then A.
// Keep both thumbs on a common scale. Moving either past its partner advances
// the other just enough to preserve the ordering.
function rehearsal(r: Report, rb: RollbackReport, example: RollbackFinding) {
  const length = r.replay.length;
  const section = ui('div', 'rehearsal');
  const track = ui('ol', 'release-rail');
  track.setAttribute('aria-label', 'Which build serves each request');
  function control(name: string, start: number) {
    const caption = ui('span', '');
    const input = ui('input');
    input.type = 'range';
    input.min = String(start);
    input.max = String(length - 1 + start);
    input.setAttribute('aria-label', name + ' after this many requests');
    const row = ui(
      'label',
      'release-control',
      ui('span', '', ui('strong', '', name), caption),
      input
    );
    return { row, input, caption };
  }
  const deploy = control('Deploy', 0);
  const restore = control('Roll back', 1);
  const message = ui('div', 'visit-out');
  message.setAttribute('role', 'status');
  const reset = button(
    '',
    () => {
      const w = selected.window!;
      if (atRollback(w, +deploy.input.value, +restore.input.value)) {
        restore.input.value = String(w.requestStep);
        update('restore');
      } else {
        choose(selected);
      }
    },
    'textlink'
  );
  const affected = rb.findings.filter((item) => item.window);
  const total = rb.timing!;
  const evidence = ui('details', 'pair-count');
  const prompt = ui(
    'summary',
    '',
    icon('activity'),
    number(total.exposed) + ' of ' + number(total.pairs) + ' timing pairs expose a broken path',
    icon('chevron-down')
  );
  if (!total.exposed)
    prompt.replaceChildren(
      icon('activity'),
      number(total.uncertain) + ' of ' + number(total.pairs) + ' timing pairs need review',
      icon('chevron-down')
    );
  evidence.append(
    prompt,
    ui(
      'p',
      'note',
      'One pair is a deployment followed by a rollback, with at least one request in between. ' +
        'Pathlift could match ' +
        count(total.matched, 'replacement') +
        ' to the recording. ' +
        (total.exposed && total.uncertain
          ? number(total.uncertain) + ' other pairs need review. '
          : '') +
        'Overlapping risks count once per pair. This model looks only at files requested after rollback. Actual visits can load files in parallel or from cache.'
    )
  );
  let selected = example;
  function update(moved: 'deploy' | 'restore' | 'both') {
    if (+deploy.input.value >= +restore.input.value) {
      if (moved === 'deploy') restore.input.value = String(+deploy.input.value + 1);
      else deploy.input.value = String(+restore.input.value - 1);
    }
    const from = +deploy.input.value,
      back = +restore.input.value;
    for (const item of [deploy, restore]) {
      const point = +item.input.value;
      const label = r.demo && point ? 'After ' + sampleStages[point - 1] : slot(point);
      item.caption.textContent = label;
      item.input.setAttribute('aria-valuetext', label);
    }
    track.replaceChildren();
    if (length <= 6) {
      for (let i = 0; i < length; i++) {
        const candidate = i >= from && i < back;
        const part = ui(
          'li',
          candidate ? 'during' : '',
          ui('span', '', r.demo ? sampleStages[i] : String(i + 1)),
          ui('strong', '', candidate ? 'New' : 'Old')
        );
        // A restored server can receive the new path if the referring page
        // loaded during B. The origin serving a request does not choose its URL.
        const step = r.replay[i];
        const path =
          step.dependency && step.dependency.index < back ? atCut(step, from).path : step.path;
        part.title = 'Request ' + (i + 1) + ' · ' + path;
        track.append(part);
      }
    } else {
      for (const [lo, hi, name] of [
        [0, from, 'Old'],
        [from, back, 'New'],
        [back, length, 'Restored'],
      ] as const) {
        if (lo === hi) continue;
        track.append(
          ui(
            'li',
            name === 'New' ? 'during' : '',
            ui('span', '', name),
            ui('strong', '', lo + 1 === hi ? number(hi) : number(lo + 1) + '–' + number(hi))
          )
        );
      }
    }
    const w = selected.window!;
    const risk = atRollback(w, from, back);
    const broken = selected.status === 'broken';
    const triggered = affected.filter((item) => atRollback(item.window!, from, back));
    const extra = triggered.length - Number(risk);
    const what = r.demo ? 'The booking page' : 'Request ' + number(w.sourceStep);
    const headline = risk
      ? broken
        ? r.demo
          ? 'Seat selection breaks after rollback'
          : 'The restored site can’t serve this file'
        : 'Check the restored file'
      : back >= w.requestStep && from <= w.latestDeploy
        ? r.demo
          ? 'The seats script loads in time'
          : 'The file loads before rollback'
        : 'This file is outside the rollback window';
    let note: string;
    if (risk && r.demo)
      note =
        'The passenger opened the new booking page. They choose a seat after the old site returns, but it has no copy of this script.';
    else if (risk)
      note =
        what +
        ' loads from the new build. Request ' +
        number(w.requestStep) +
        ' reaches the previous build. ' +
        selected.reason +
        '.';
    else if (from > w.latestDeploy)
      note =
        'The earlier page or script still uses the original reference. Check Deployment for risks before rollback.';
    else if (back <= w.sourceStep)
      note = 'The previous release is back before the new reference can load.';
    else
      note = r.demo
        ? 'The passenger already has the script when the old site returns.'
        : 'The tab has already requested this file from the new build.';
    message.className = 'visit-out ' + (risk ? selected.status : extra ? 'review' : 'pass');
    message.replaceChildren(
      ui('strong', '', headline),
      ui('code', 'path', selected.path),
      ui('p', 'note', note)
    );
    if (extra)
      message.append(ui('p', 'note', count(extra, 'other asset') + ' at risk at this timing.'));
    reset.replaceChildren(
      icon(risk ? 'arrow-right' : 'rotate-ccw'),
      risk
        ? r.demo
          ? 'Roll back after Seats'
          : 'Roll back after request ' + number(w.requestStep)
        : broken
          ? 'Replay this failure'
          : 'Replay this risk'
    );
  }
  function choose(item: RollbackFinding) {
    selected = item;
    const w = item.window!;
    deploy.input.value = String(w.latestDeploy);
    restore.input.value = String(w.sourceStep);
    update('both');
    focus(deploy.input);
  }
  deploy.input.oninput = () => update('deploy');
  restore.input.oninput = () => update('restore');
  deploy.input.value = String(example.window!.latestDeploy);
  restore.input.value = String(example.window!.sourceStep);
  update('both');
  section.style.setProperty('--request-width', 100 / length + '%');
  section.append(
    ui('h2', '', 'Rehearse a rollback'),
    ui(
      'p',
      'note',
      'Drag a slider or use the arrow keys to change which build serves each request.'
    ),
    ui('div', 'release-controls', track, deploy.row, restore.row),
    message,
    ui('div', 'rehearsal-actions', reset, evidence)
  );
  return { section, choose };
}

function card(item: RollbackFinding, choose?: (item: RollbackFinding) => void) {
  const el = ui('details', 'case');
  const broken = item.status === 'broken';
  const meta = ui(
    'div',
    'case-meta',
    ui('span', item.status, broken ? 'Broken' : 'Review'),
    count(item.sources, 'source file')
  );
  const summary = ui(
    'summary',
    '',
    ui('span', 'signal ' + item.status, icon(broken ? 'circle-x' : 'circle-alert')),
    ui('div', '', meta, ui('strong', '', item.reason), ui('code', '', item.path)),
    icon('chevron-down')
  );
  const detail = ui(
    'div',
    'case-body',
    ui('p', 'source', icon('file-code'), ui('code', '', item.source + ':' + item.line))
  );
  const locations = ui('dl', 'paths');
  for (const [label, value] of [
    ['New', item.candidate],
    ['Rule', item.via],
    ['Restored', item.restored ?? 'No verified file'],
  ] as const)
    if (value) locations.append(ui('dt', '', label), ui('dd', '', ui('code', '', value)));
  detail.append(locations);
  if (item.window && choose) {
    detail.append(
      button(
        'Replay request ' + number(item.window.requestStep),
        () => choose(item),
        'secondary accent',
        'activity'
      )
    );
  }
  el.append(summary, detail);
  return el;
}

function listOfAssets(rb: RollbackReport, choose?: (item: RollbackFinding) => void) {
  const box = ui('section', 'rollback-files');
  const records = ui('div', '');
  box.append(ui('h2', '', 'Assets after rollback'));
  if (!rb.findings.length) {
    box.append(
      ui(
        'p',
        'note',
        rb.checked
          ? 'The previous build returned matching files for every asset URL checked.'
          : 'No working local assets were available for comparison.'
      )
    );
    return box;
  }
  const term = ui('input');
  term.type = 'search';
  term.placeholder = 'Filter by path or source file';
  term.setAttribute('aria-label', term.placeholder);
  const pager = ui('div', 'table-pager');
  let page = 0;
  function render() {
    records.replaceChildren();
    pager.replaceChildren();
    const query = term.value.trim().toLowerCase();
    const items = rb.findings.filter(
      (item) => !query || [item.path, item.source].some((x) => x.toLowerCase().includes(query))
    );
    const start = page * 12;
    for (const item of items.slice(start, start + 12)) {
      const detail = card(item, choose);
      detail.open = items.length === 1;
      records.append(detail);
    }
    if (!items.length)
      records.append(ui('p', 'hint', 'No matching files. Clear the filter to see every asset.'));
    if (items.length > 12) {
      const flip = (amount: number) => {
        page += amount;
        render();
        focus(records);
      };
      const prev = button('Previous', () => flip(-1));
      const next = button('Next', () => flip(1));
      prev.disabled = page === 0;
      next.disabled = start + 12 >= items.length;
      pager.append(
        prev,
        number(start + 1) +
          '–' +
          number(Math.min(items.length, start + 12)) +
          ' of ' +
          number(items.length),
        next
      );
    }
  }
  term.oninput = () => {
    page = 0;
    render();
  };
  if (rb.findings.length > 4) box.append(term);
  box.append(records, pager);
  if (rb.omitted)
    box.append(
      ui(
        'p',
        'note',
        count(rb.omitted, 'more URL') +
          ' counted but omitted. Resolve repeated causes and run the comparison again.'
      )
    );
  render();
  return box;
}

export function rollbackPanel(r: Report, rb: RollbackReport, goBack: () => void) {
  const issueCount = rb.broken + rb.review;
  const title = ui(
    'h1',
    '',
    issueCount
      ? count(issueCount, 'asset') + ' at risk'
      : rb.checked
        ? 'Checked assets match'
        : 'No assets to compare'
  );
  title.id = 'rollback-title';
  const heading = ui(
    'div',
    'report-headline',
    ui(
      'div',
      'report-eyebrow',
      (r.demo ? 'Alder Ferry · Example' : hostName[r.settings.host]) + ' · Rollback'
    ),
    title,
    ui(
      'p',
      'pair',
      ui('span', 'name', r.name),
      icon('arrow-right'),
      ui('span', 'name', r.older ?? 'Previous build')
    )
  );
  const counts = ui(
    'p',
    'report-counts',
    ui('span', '', count(rb.checked, 'asset URL') + ' checked')
  );
  if (rb.broken)
    counts.append(ui('span', 'broken', icon('circle-x'), number(rb.broken) + ' broken'));
  if (rb.review)
    counts.append(ui('span', 'review', icon('circle-alert'), number(rb.review) + ' to review'));
  const intro = ui(
    'p',
    'rollback-intro',
    'If you restore the old site, can a tab opened on the new one still load its files?'
  );
  const story = ui('div', 'report-main');
  const example = rb.findings.find((f) => f.window);
  const replay = example ? rehearsal(r, rb, example) : undefined;
  if (replay) story.append(replay.section);
  else if (issueCount)
    story.append(
      ui(
        'p',
        'hint',
        r.replay.length
          ? 'No at-risk file could be tied to one unambiguous replacement in this visit. Check the source paths below.'
          : 'Add a recording from the earlier release to model timing where a reference has one clear replacement.'
      )
    );
  story.append(listOfAssets(rb, replay?.choose));
  const side = ui(
    'aside',
    'plan rollback-note',
    ui('h2', '', icon('history'), 'Before you revert'),
    ui(
      'p',
      '',
      issueCount
        ? 'In a preview, leave the new page open. Restore the old site and trigger the action that needs the file.'
        : 'Try a new tab across the switch on a preview, especially actions that load scripts on demand.'
    ),
    ui(
      'p',
      'note',
      issueCount
        ? 'Keep trusted, versioned assets available across both releases, or pin each tab to its original release. A forward patch only changes the new build.'
        : 'A deployment patch only changes your new build. The previous release stays untouched.'
    ),
    ui(
      'p',
      'note',
      'This check covers local assets referenced by the new build. Navigation, live cache behavior, API calls and runtime code need separate tests.'
    ),
    button('Back to deployment', goBack, 'textlink', 'arrow-left')
  );
  const panel = ui('div', 'rollback-panel', ui('div', 'report-hero', heading, counts));
  if (r.identity.hold)
    panel.append(
      ui('p', 'inline-warning', 'Comparing despite a site mismatch. Check the deployment coverage.')
    );
  if (r.plan.trial.keep.length || r.plan.trial.redirects.length)
    panel.append(
      ui(
        'p',
        'inline-warning',
        icon('info'),
        'Trial active. The new build includes your proposed changes. The previous build is unchanged.'
      )
    );
  panel.append(intro, ui('div', 'report-grid', story, side));
  return { panel, title };
}
