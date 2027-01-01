import { by, button, count, focus, icon, ui } from './dom.ts';
import type { Replay } from './model.ts';

import { afterDeploy, exposure, sweep } from './boundary.ts';
type Timing = ReturnType<typeof sweep>;
const number = (n: number) => n.toLocaleString('en-US');
export function positionLabel(cut: number, length: number) {
  return cut === 0
    ? 'Deploy before the visit'
    : 'Deploy after ' + number(cut) + ' of ' + count(length, 'request');
}

export function affectedAfter(step: Replay, index: number) {
  const span = exposure(step, index);
  if (!span) return;
  const { from, through } = span;
  if (!through) return 'Before the visit';
  if (!from) return 'From the start through request ' + number(through);
  if (from === through) return 'Only after request ' + number(from);
  return 'After ' + number(from) + '–' + number(through) + ' requests';
}

export function timingSummary(timing: Timing) {
  const { total, failing, needsReview } = timing;
  if (failing)
    return (
      number(failing) +
      ' of ' +
      number(total) +
      ' deploy points ' +
      (failing === 1 ? 'fails' : 'fail')
    );
  if (needsReview)
    return (
      number(needsReview) +
      ' of ' +
      number(total) +
      ' deploy points ' +
      (needsReview === 1 ? 'needs' : 'need') +
      ' review'
    );
  return 'Visit replay · ' + number(total) + ' of ' + number(total) + ' clear';
}

// Keep the same scale as the native slider. A stop covers half a step on
// either side. Grouped ranges cost at most one stop per recorded path.
function timingTrack(timing: Timing) {
  const { total, ranges } = timing;
  const position = (point: number) =>
    Math.min(100, Math.max(0, (100 * point) / (total - 1))).toFixed(4) + '%';
  return (
    'linear-gradient(90deg, ' +
    ranges
      .map((r) => {
        const color = r.broken ? 'var(--red)' : r.review ? 'var(--amber)' : 'var(--green)';
        return color + ' ' + position(r.from - 0.5) + ' ' + position(r.through + 0.5);
      })
      .join(',') +
    ')'
  );
}

function status(step: Replay, prior: boolean) {
  if (prior) return { copy: 'Loaded', style: 'before', mark: 'check' };
  if (step.status === 'broken') return { copy: 'Missing', style: 'broken', mark: 'x' };
  if (step.status === 'review') return { copy: 'Review', style: 'review', mark: 'circle-alert' };
  return { copy: step.preserved ? 'Kept' : 'Found', style: 'pass', mark: 'check' };
}
export const sampleStages = ['Home', 'Styles', 'Booking', 'Seats', 'Receipt'];
export function bindExample(list: Replay[]) {
  const range = by<HTMLInputElement>('position');
  const route = by('route');
  const result = by('sample-result');
  const rows = by('trip');
  const titles = sampleStages;
  route.replaceChildren();
  rows.replaceChildren();
  list.forEach((step, i) => {
    const stop = button(
      '',
      () => {
        range.value = String(i);
        update();
      },
      'stop'
    );
    stop.append(ui('span', 'dot'), ui('span', 'stop-label', titles[i]));
    stop.title = 'Deploy before ' + titles[i].toLowerCase();
    stop.setAttribute('aria-label', stop.title);
    route.append(stop);
    const file = step.path.replace('/assets/', '');
    rows.append(
      ui(
        'li',
        '',
        ui('span', 'order', '0' + (i + 1)),
        ui('code', '', file),
        ui('span', 'step-result')
      )
    );
  });
  function update() {
    const cut = Number(range.value);
    range.style.setProperty('--crossing', (100 * cut) / list.length + '%');
    const { first, current } = afterDeploy(list, cut);
    range.setAttribute(
      'aria-valuetext',
      cut === list.length ? 'After the complete visit' : 'Before ' + titles[cut].toLowerCase()
    );
    list.forEach((step, i) => {
      const item = rows.children[i] as HTMLElement,
        stop = route.children[i] as HTMLButtonElement;
      const { copy, mark, style } =
        first && current.indexOf(first) < i
          ? { copy: 'Available', mark: 'file', style: 'later' }
          : status(current[i], i < cut);
      item.querySelector('code')!.textContent = current[i].path.replace('/assets/', '');
      item.className = style + (i === cut ? ' transition-row' : '');
      stop.className = 'stop ' + style;
      stop.setAttribute('aria-pressed', String(i === cut));
      item.lastElementChild!.replaceChildren(icon(mark), copy);
    });
    result.className = 'result ' + (first ? 'broken' : 'pass');
    result.replaceChildren(
      icon(first ? 'circle-alert' : 'circle-check'),
      ui(
        'div',
        '',
        ui(
          'strong',
          '',
          first
            ? 'Seat selection breaks'
            : cut === list.length
              ? 'The booking finishes first'
              : 'Seat selection works'
        ),
        ui(
          'p',
          '',
          first
            ? 'The old tab asks for a script the new build no longer has.'
            : cut === list.length
              ? 'No remaining requests cross the deployment.'
              : cut < 3
                ? 'The updated booking page asks for the new script.'
                : 'The seat selector loaded before the deployment.'
        )
      )
    );
  }
  range.oninput = update;
  by('reload-sample').onclick = () => {
    range.value = '3';
    update();
  };
  update();
}
export function visitPanel(
  steps: Replay[],
  selected: number,
  save: (i: number) => void,
  go: () => void,
  example = false
) {
  const view = ui('div', 'visit-panel');
  const timing = sweep(steps);
  view.append(
    ui('h2', '', example ? 'Alder Ferry booking' : 'Replay a recorded visit'),
    ui(
      'p',
      'note',
      'Test a release before, between or after the recorded requests. Drag the slider or use the arrow keys.'
    )
  );
  const range = ui('input');
  range.type = 'range';
  range.style.setProperty('--timeline', timingTrack(timing));
  range.min = '0';
  range.max = String(steps.length);
  range.value = String(Math.min(selected, steps.length));
  const text = ui('span', 'mono');
  const countLine = ui('span', 'timing-legend');
  for (const [cls, n, copy, mark] of [
    ['pass', timing.clear, 'clear', 'check'],
    ['broken', timing.failing, 'failed', 'x'],
    ['review', timing.needsReview, 'to review', 'circle-alert'],
  ] as const) {
    if (n > 0) countLine.append(ui('span', cls, icon(mark), number(n) + ' ' + copy));
  }
  countLine.setAttribute('aria-hidden', 'true');
  const caption = ui('label', 'range-field', text, range, countLine);
  range.setAttribute('aria-label', 'Deploy after this many recorded requests');
  const output = ui('div', 'visit-out');
  output.setAttribute('role', 'status');
  const list = ui('ol', 'request-list');
  let page = 0;
  const nav = ui('div', 'table-pager');
  function update(jump = true) {
    const cut = Number(range.value);
    save(cut);
    if (jump) page = Math.floor(Math.min(steps.length - 1, cut) / 25);
    const { current, first, remaining, broken, reviews } = afterDeploy(steps, cut);
    text.textContent = positionLabel(cut, steps.length);
    range.setAttribute('aria-valuetext', text.textContent);
    output.className = 'visit-out ' + (broken.length ? 'broken' : (first?.status ?? 'pass'));
    output.replaceChildren(
      ui(
        'strong',
        '',
        !remaining.length
          ? 'Visit finished before deployment'
          : first
            ? [
                broken.length
                  ? 'At this point, ' +
                    count(broken.length, 'request') +
                    (broken.length === 1 ? ' fails' : ' fail')
                  : '',
                reviews.length
                  ? count(reviews.length, 'request') +
                    (reviews.length === 1 ? ' needs' : ' need') +
                    ' review'
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')
            : 'All remaining paths resolve'
      )
    );
    if (first)
      output.append(
        ui(
          'div',
          '',
          ui('p', 'path', 'First affected · ' + first.path),
          ui('p', 'note', first.reason ?? '')
        ),
        button('View affected files', go, 'textlink')
      );
    if (first?.dependency && first.dependency.index < cut) {
      const { source, line } = first.dependency;
      output.append(
        ui('p', 'note', 'The previous ' + source + ' (line ' + line + ') still requests this file.')
      );
    }
    if (!first && current.some((s, i) => s.path !== steps[i].path))
      output.append(
        ui(
          'p',
          'note',
          'A source loaded after deployment now points to its new asset. The recording itself is unchanged.'
        )
      );
    list.replaceChildren();
    const chunk = current.slice(page * 25, page * 25 + 25);
    chunk.forEach((step, n) => {
      const i = n + page * 25;
      const { mark, style, copy } =
        example && first && current.indexOf(first) < i
          ? { copy: 'Available', mark: 'file', style: 'later' }
          : status(step, i < cut);
      const line = ui('li', style + (i === cut ? ' boundary' : ''));
      line.title = i < cut ? 'Previously loaded' : (step.reason ?? step.target ?? '');
      line.append(
        ui('span', 'index', String(i + 1)),
        ui(
          'div',
          '',
          ui('code', '', step.path),
          ui(
            'small',
            '',
            (example ? sampleStages[i] : step.type) +
              (step.order === i + 1 ? '' : ' · HAR entry ' + number(step.order)) +
              (i < cut
                ? ' · before deploy'
                : step.path !== steps[i].path
                  ? ' · new reference from ' + (step.dependency?.source ?? 'the new build')
                  : ' · ' + (step.reason ?? step.target ?? 'new build'))
          )
        ),
        ui('span', 'step-result', icon(mark), copy)
      );
      if (i === cut) line.append(ui('span', 'deploy-label', 'Deploy'));
      list.append(line);
    });
    nav.replaceChildren();
    if (steps.length > 25) {
      const prev = button(
        'Previous',
        () => {
          page--;
          update(false);
          focus(list);
        },
        'secondary'
      );
      const next = button(
        'Next',
        () => {
          page++;
          update(false);
          focus(list);
        },
        'secondary'
      );
      prev.disabled = page === 0;
      next.disabled = (page + 1) * 25 >= steps.length;
      const pageLabel = 'Page ' + (page + 1) + ' of ' + Math.ceil(steps.length / 25);
      list.setAttribute('aria-label', 'Recorded requests · ' + pageLabel);
      nav.append(prev, pageLabel, next);
    }
  }
  range.oninput = () => update();
  const shortcuts = ui('div', 'jump');
  const issue = timing.worst;
  const cutButton = (label: string, n: number) =>
    button(
      label,
      () => {
        range.value = String(n);
        update();
      },
      'textlink'
    );
  shortcuts.append(cutButton('Before the visit', 0));
  if (steps.some((s) => s.status !== 'pass')) shortcuts.append(cutButton('Most affected', issue));
  shortcuts.append(cutButton('After the visit', steps.length));
  view.append(
    caption,
    shortcuts,
    output,
    list,
    nav,
    ui(
      'p',
      'note',
      'Each point is one possible deployment moment in this recording. Pathlift uses the first successful request for each path and type. The counts describe this visit alone. Pathlift follows a new reference only when a matching source has one unambiguous replacement. It reuses the recorded path in other cases. Requests can overlap or come from cache in a real browser.'
    )
  );
  update();
  return view;
}
