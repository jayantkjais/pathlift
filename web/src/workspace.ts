import type { Category, Check, Finding, Report, Trial } from './model.ts';
import { emptyTrial } from './model.ts';
import type { Command } from './protocol.ts';
import {
  button,
  by,
  bytes,
  count,
  download,
  field,
  focus,
  icon,
  iconButton,
  openHelp,
  ui,
} from './dom.ts';
import { rollbackPanel } from './rollback-view.ts';
import { hostName } from './config.ts';
import { affectedSteps, criticalCut } from './boundary.ts';
import { affectedAfter, positionLabel, timingSummary, visitPanel } from './replay.ts';

const groupNames: Record<Category, string> = {
  build: 'New build',
  tab: 'Open tabs',
  saved: 'Saved links',
  visit: 'Recorded visit',
};
const statusNames = { broken: 'Broken', review: 'Review', fixed: 'Fixed' };
const marks = {
  pass: 'circle-check',
  fixed: 'circle-check',
  broken: 'circle-x',
  review: 'circle-alert',
};
const historyNames = {
  existing: 'Also in previous build',
  new: 'New',
  recovered: 'Fixed',
  current: '',
  unverified: 'Earlier status unknown',
};
const size = 20;
function editTrial(r: Report) {
  return structuredClone(r.plan.trial);
}
function changes(trial: Trial) {
  return trial.keep.length + trial.redirects.length;
}
function matchesSource(f: Finding, category: string) {
  return (
    category === 'all' ||
    category === f.category ||
    (category === 'tab' && f.alsoInTab) ||
    (category === 'visit' && f.alsoInVisit)
  );
}
function jsonReport(r: Report) {
  const { settings, ...report } = r;
  const safe = { schema: 1, host: settings.host, upload: settings.upload, ...report };
  download(
    new Blob([JSON.stringify(safe, null, 2) + '\n'], { type: 'application/json' }),
    'pathlift-report.json'
  );
}
function names(r: Report) {
  const row = ui('p', 'pair');
  if (r.older) row.append(ui('span', 'name', r.older), icon('arrow-right'));
  row.append(ui('span', 'name', r.name));
  return row;
}
function summary(r: Report) {
  const a = r.totals;
  if (a.broken) return count(a.broken, 'failure') + ' to fix';
  if (a.review) return count(a.review, 'item') + ' to review';
  return changes(r.plan.trial) ? 'No failures in this trial' : 'No failures found';
}
function planCopy(r: Report) {
  const now = r.totals,
    was = r.plan.previous;
  if (!was) return 'Try a suggested change to check its effect on the whole build.';
  const better = was.broken - now.broken;
  const fewer = was.review - now.review;
  const status =
    better === 0
      ? 'Same number of failures'
      : count(Math.abs(better), 'failure') + (better > 0 ? ' cleared' : ' added');
  return (
    status +
    (fewer === 0
      ? ''
      : fewer > 0
        ? ' · ' + fewer + ' fewer to review'
        : ' · ' + -fewer + ' more to review')
  );
}

type Tab = 'findings' | 'replay' | 'trace' | 'details';
type Actions = {
  send: (cmd: Command) => void;
  back: () => void;
  reset: () => void;
  recheck: () => void;
};
export type StartView = 'deployment' | 'rollback' | 'replay';

export class Workspace {
  private send: Actions['send'];
  private back: Actions['back'];
  private reset: Actions['reset'];
  private recheck: Actions['recheck'];
  private tab: Tab = 'findings';
  private category = 'all';
  private severity = 'all';
  private term = '';
  private page = 0;
  private cut = 0;
  private atPoint = false;
  private address = '';
  private result?: Check;
  private r!: Report;
  private section = by('workspace');
  private body = ui('div');
  private nav = ui('nav');
  private lastFocus = '';
  private openCases = new Set<string>();
  private trialTargets = new Map<string, string>();
  constructor(actions: Actions) {
    this.send = actions.send;
    this.back = actions.back;
    this.reset = actions.reset;
    this.recheck = actions.recheck;
  }
  begin(r: Report, cut?: number, view: StartView = 'deployment') {
    this.tab = view === 'replay' && r.replay.length ? 'replay' : 'findings';
    this.clearFilters();
    this.openCases.clear();
    this.trialTargets.clear();
    this.cut = cut ?? criticalCut(r.replay);
    this.address = r.watches[0]?.path ?? '';
    this.lastFocus = '';
    this.update(r, view);
  }
  get hasTrial() {
    return !!this.r && changes(this.r.plan.trial) > 0;
  }
  private clearFilters() {
    this.atPoint = false;
    this.category = 'all';
    this.severity = 'all';
    this.term = '';
    this.page = 0;
  }
  private commit(trial: Trial) {
    this.lastFocus = 'plan-title';
    this.send({ cmd: 'apply', trial });
  }
  private labels() {
    return [
      ['findings', 'Findings'],
      ...(this.r.replay.length ? [['replay', 'Visit replay']] : []),
      ['trace', 'Test a URL'],
      ['details', 'Coverage'],
    ] as [Tab, string][];
  }
  private jumpTo(cut: number) {
    this.cut = cut;
    this.change('replay');
    const range = this.body.querySelector<HTMLInputElement>('input[type=range]');
    if (range) focus(range);
  }
  private change(tab: Tab) {
    if (tab !== 'findings' && this.atPoint) this.clearFilters();
    this.tab = tab;
    for (const node of this.nav.querySelectorAll('button')) {
      const current = node.dataset.tab === tab;
      node.setAttribute('aria-current', current ? 'page' : 'false');
    }
    this.body.replaceChildren();
    switch (tab) {
      case 'findings':
        this.findings();
        break;
      case 'replay':
        this.body.append(
          visitPanel(
            this.r.replay,
            this.cut,
            (i) => (this.cut = i),
            () => {
              this.clearFilters();
              this.atPoint = true;
              this.change('findings');
              focus(this.nav.querySelector('[aria-current="page"]')!);
            },
            this.r.demo
          )
        );
        break;
      case 'trace':
        this.trace();
        break;
      case 'details':
        this.details();
        break;
    }
  }
  update(r: Report, initial?: StartView) {
    this.r = r;
    // A repair can clear this point but leave failures elsewhere in the visit.
    if (this.atPoint) this.clearFilters();
    this.result = undefined;
    const trial = changes(r.plan.trial) > 0;
    const head = ui('div', 'report-top');
    const back = button(
      r.demo ? 'Check your site' : 'Edit inputs',
      this.back,
      'plain',
      'arrow-left'
    );
    head.append(
      back,
      ui(
        'div',
        'row',
        button('Save JSON', () => jsonReport(r), 'plain', 'download'),
        button('Start over', this.reset, 'plain', 'rotate-ccw')
      )
    );
    const title = ui('h1', '', summary(r));
    title.id = 'report-title';
    const text = ui('div', 'report-headline');
    const caption = ui(
      'div',
      'report-eyebrow',
      r.demo ? 'Alder Ferry · Example' : hostName[r.settings.host]
    );
    if (trial) caption.append(ui('strong', 'trial-tag', 'Trial only'));
    text.append(caption, title, names(r));
    const summaryLine = ui('p', 'report-counts');
    const { broken, review, fixed } = r.totals;
    if (broken && review > 0)
      summaryLine.append(ui('span', 'review', icon('circle-alert'), review + ' to review'));
    if (fixed > 0) summaryLine.append(ui('span', 'pass', icon('circle-check'), fixed + ' fixed'));

    if (r.stats.pages > 0)
      summaryLine.append(
        ui('span', '', count(r.stats.pages, 'page') + ' · ' + count(r.stats.files, 'file'))
      );
    if (r.timing) {
      const { timing } = r;
      const row = button(
        timingSummary(timing),
        () => this.jumpTo(timing.worst),
        'timing-jump textlink',
        'activity'
      );
      row.append(icon('arrow-right'));
      row.title = 'See the recorded visit';
      summaryLine.append(row);
    }
    const hero = ui('div', 'report-hero', text, summaryLine);
    this.section.replaceChildren(head, hero);
    if (r.identity.hold)
      this.section.append(
        ui(
          'p',
          'inline-warning',
          icon('circle-alert'),
          'Comparing despite a site mismatch. Check the evidence under Coverage.'
        )
      );
    if (r.task === 'live' || r.task === 'page')
      this.section.append(
        ui(
          'p',
          'inline-warning',
          icon('info'),
          'Partial comparison. Only the previous homepage was available.'
        )
      );
    if (!r.replay.length)
      this.section.append(
        ui(
          'p',
          'hint',
          'No visit recording. Requests made by running JavaScript are outside this check. ',
          button('Record a visit', () => openHelp('har'), 'textlink')
        )
      );
    this.nav = ui('nav', 'tabs');
    this.nav.setAttribute('aria-label', 'Report views');
    for (const [key, label] of this.labels()) {
      const b = button(label, () => this.change(key), 'tab');
      b.dataset.tab = key;
      this.nav.append(b);
    }
    this.body = ui('div', 'panel');
    const left = ui('div', 'report-main', this.nav, this.body);
    this.section.append(ui('div', 'report-grid', left, this.sidebar()));
    const pages = ui('datalist');
    pages.id = 'page-options';
    for (const p of r.pages) pages.append(new Option(p, p));
    this.section.append(pages);
    this.change(this.tab);
    const heading = r.rollback ? this.directions(head, title, initial === 'rollback') : title;
    if (initial) {
      window.scrollTo(0, 0);
      const slider = this.body.querySelector<HTMLInputElement>('input[type=range]');
      if (initial === 'replay' && slider) {
        slider.scrollIntoView({ block: 'center' });
        focus(slider);
      } else focus(heading);
    } else if (this.lastFocus) {
      const target = by(this.lastFocus);
      if (matchMedia('(max-width: 850px)').matches) {
        focus(title);
      } else focus(target);
    }
  }
  private directions(head: HTMLElement, title: HTMLElement, openRollback: boolean) {
    const r = this.r;
    const rb = r.rollback!;
    const deployView = ui('div', 'deployment-panel');
    while (head.nextSibling) deployView.append(head.nextSibling);
    const deploy = button('Deployment', () => select(false), '', 'upload');
    const rollback = button('Rollback', () => select(true), '', 'history');
    const issues = rb.broken + rb.review;
    if (issues) {
      const countEl = ui('span', 'issue-count', issues.toLocaleString('en-US'));
      countEl.setAttribute('aria-hidden', 'true');
      rollback.append(countEl);
      rollback.title = count(issues, 'asset') + ' at risk after rollback';
    }
    const choices = ui('div', 'direction', deploy, rollback);
    choices.setAttribute('role', 'group');
    choices.setAttribute('aria-label', 'Release direction');
    const content = ui('div', 'direction-content');
    let reverse: ReturnType<typeof rollbackPanel> | undefined;
    function select(restore: boolean, announce = true) {
      deploy.setAttribute('aria-pressed', String(!restore));
      rollback.setAttribute('aria-pressed', String(restore));
      if (restore) {
        reverse ??= rollbackPanel(r, rb, () => select(false));
        content.replaceChildren(reverse.panel);
        if (announce) focus(reverse.title);
        return reverse.title;
      }
      content.replaceChildren(deployView);
      if (announce) focus(title);
      return title;
    }
    head.insertBefore(choices, head.lastChild);
    this.section.append(content);
    return select(openRollback, false);
  }
  private sidebar() {
    const r = this.r;
    const plan = r.plan;
    const n = changes(plan.trial);
    const aside = ui('aside', 'plan');
    const h = ui('h2', '', icon('package'), 'Repair preview');
    h.id = 'plan-title';
    aside.append(h);
    if (n) {
      aside.append(ui('p', 'balance', planCopy(r)));
      if (plan.originalTiming && r.timing) {
        const then = plan.originalTiming.failing,
          now = r.timing.failing;
        if (then !== now)
          aside.append(
            ui(
              'p',
              'note',
              'Deploy points with failures went from ' +
                then +
                ' to ' +
                now +
                ' out of ' +
                r.timing.total +
                '.'
            )
          );
      }
      const list = ui('ul', 'edits');
      plan.trial.redirects.forEach(({ from, to }, index) => {
        const label = ui('code', '', from + ' → ' + to);
        const remove = iconButton('Undo redirect from ' + from, 'undo-2', () => {
          const t = editTrial(r);
          t.redirects.splice(index, 1);
          this.commit(t);
        });
        list.append(ui('li', '', ui('div', '', ui('span', 'note', '301 redirect'), label), remove));
      });
      plan.trial.keep.forEach((file, index) => {
        const remove = iconButton('Stop keeping ' + file, 'undo-2', () => {
          const t = editTrial(r);
          t.keep.splice(index, 1);
          this.commit(t);
        });
        list.append(
          ui(
            'li',
            '',
            ui('div', '', ui('span', 'note', 'Keep previous file'), ui('code', '', file)),
            remove
          )
        );
      });
      const dl = button('Review patch', () => this.confirm(), 'primary', 'download');
      aside.append(
        list,
        ui('p', 'note', count(n, 'change') + ' · ' + bytes(plan.bytes) + ' before packaging'),
        dl,
        button('Undo all changes', () => this.commit(emptyTrial()), 'textlink')
      );
    } else {
      const suggestions = r.findings.filter((f) => f.redirect || f.retain);
      if (suggestions.length) {
        aside.append(
          ui('p', '', planCopy(r)),
          ui(
            'p',
            'note',
            'Your files stay unchanged. You choose which repairs to include in a patch ZIP.'
          )
        );
      } else {
        aside.append(
          ui(
            'p',
            '',
            r.totals.broken || r.totals.review
              ? 'These results need a manual check. Edit the source, rebuild, then check the new output.'
              : 'Test the preview on your host before publishing. Pathlift only checks the files it can read.'
          )
        );
        if (!r.demo)
          aside.append(button('Check another build', this.recheck, 'secondary', 'folder-open'));
      }
    }
    aside.append(button('How repairs work', () => openHelp('repair'), 'textlink', 'circle-help'));
    if (r.demo)
      aside.append(
        ui(
          'p',
          'demo-note',
          'You’re using the included ferry example. ',
          button('Use your own files', this.back, 'textlink')
        )
      );
    return aside;
  }
  private confirm() {
    const r = this.r,
      t = r.plan.trial;
    const modal = by<HTMLDialogElement>('confirm');
    const content = by('confirm-content');
    content.replaceChildren(
      ui(
        'p',
        '',
        'This ZIP contains only your chosen changes. Keep a copy of the new build and inspect the patch before merging it.'
      )
    );
    if (t.keep.length) {
      content.append(
        ui('h3', '', 'Files from the previous release'),
        ui(
          'p',
          'note',
          'Only serve old code you still trust. Keep related assets if the script or stylesheet needs them.'
        ),
        ui('pre', 'recipe', t.keep.join('\n'))
      );
    }
    if (t.redirects.length) {
      content.append(
        ui('h3', '', 'Replacement _redirects'),
        ui(
          'p',
          'note',
          'These rules come first. The existing rules from the new build follow them.'
        ),
        ui('pre', 'recipe', t.redirects.map((p) => p.from + ' ' + p.to + ' 301').join('\n'))
      );
    }
    if (r.totals.broken || r.totals.review)
      content.append(
        ui(
          'p',
          'inline-warning',
          icon('circle-alert'),
          'This trial still has ' +
            r.totals.broken +
            ' broken and ' +
            r.totals.review +
            ' unverified findings.'
        )
      );
    content.append(
      ui(
        'p',
        'note',
        'Merge the patch into a copy of your new build. Run the check again on that folder. Never upload the patch by itself.'
      )
    );
    const save = button(
      'Download patch ZIP',
      () => {
        modal.close();
        this.send({ cmd: 'export' });
      },
      'primary',
      'download'
    );
    content.append(save);
    modal.showModal();
  }
  private findings() {
    const r = this.r;
    if (!r.findings.length) {
      this.body.append(
        ui(
          'div',
          'empty',
          icon('circle-check'),
          ui(
            'h2',
            '',
            changes(r.plan.trial)
              ? 'The trial clears the reported issues'
              : 'No broken references found'
          ),
          ui(
            'p',
            '',
            changes(r.plan.trial)
              ? 'Review the patch and check a fresh copy of the site with the repairs applied.'
              : 'Use Test a URL to try an old address, or review exactly what was checked.'
          )
        )
      );
      if (changes(r.plan.trial))
        this.body.append(button('Review patch', () => this.confirm(), 'primary', 'download'));
      return;
    }
    const affected = this.atPoint ? affectedSteps(r.replay, this.cut) : undefined;
    const findings = affected
      ? r.findings.filter((f) => f.visitStep !== undefined && affected.has(f.visitStep))
      : r.findings;
    if (affected) {
      const all = button(
        'Show all findings',
        () => {
          this.clearFilters();
          this.change('findings');
          focus(this.nav.querySelector('[aria-current="page"]')!);
        },
        'textlink'
      );
      this.body.append(
        ui('div', 'point-filter', ui('strong', '', positionLabel(this.cut, r.replay.length)), all)
      );
      if (findings.length < affected.size)
        this.body.append(
          ui(
            'p',
            'hint',
            'Some affected requests have no detailed finding. See Visit replay for every request at this point.'
          )
        );
      if (!findings.length) return;
    }
    const controls = ui('div', 'filters');
    const category = ui('select');
    category.setAttribute('aria-label', 'Source of finding');
    category.append(new Option('All sources', 'all'));
    for (const [key, value] of Object.entries(groupNames))
      if (findings.some((f) => matchesSource(f, key)) || key === this.category)
        category.append(new Option(value, key));
    category.value = this.category;
    const severity = ui('select');
    severity.setAttribute('aria-label', 'Status');
    severity.append(new Option('All statuses', 'all'));
    for (const [key, value] of Object.entries(statusNames)) severity.append(new Option(value, key));
    severity.value = this.severity;
    const search = ui('input');
    search.type = 'search';
    search.value = this.term;
    search.placeholder = 'Filter by path';
    search.setAttribute('aria-label', 'Filter by path');
    controls.append(ui('div', 'search', icon('search'), search), category, severity);
    const table = ui('div', 'cases');
    const list = ui('div', 'case-list'),
      pager = ui('div', 'table-pager');
    table.append(list, pager);
    const render = () => {
      const all = findings.filter(
        (f) =>
          matchesSource(f, this.category) &&
          (this.severity === 'all' || this.severity === f.status) &&
          [f.file, f.path, f.title, f.after].some((x) =>
            x?.toLowerCase().includes(this.term.trim().toLowerCase())
          )
      );
      this.page = Math.max(0, Math.min(Math.ceil(all.length / size) - 1, this.page));
      list.replaceChildren();
      pager.replaceChildren();
      if (!all.length)
        list.append(
          ui(
            'p',
            'hint',
            'No results for this filter. ',
            button(
              'Reset filters',
              () => {
                this.clearFilters();
                this.change('findings');
              },
              'textlink'
            )
          )
        );
      const start = this.page * size;
      all
        .slice(start, start + size)
        .forEach((finding, index) => list.append(this.case(finding, index < 2 && all.length <= 3)));
      if (all.length > size) {
        const prev = button(
          'Previous',
          () => {
            this.page--;
            render();
            focus(controls);
          },
          'secondary'
        );
        const next = button(
          'Next',
          () => {
            this.page++;
            render();
            focus(controls);
          },
          'secondary'
        );
        prev.disabled = this.page === 0;
        next.disabled = start + size >= all.length;
        pager.append(
          prev,
          start + 1 + '–' + Math.min(all.length, start + size) + ' of ' + all.length,
          next
        );
      }
    };
    search.oninput = () => {
      this.term = search.value;
      this.page = 0;
      render();
    };
    severity.onchange = () => {
      this.severity = severity.value;
      this.page = 0;
      render();
    };
    category.onchange = () => {
      this.category = category.value;
      this.page = 0;
      render();
    };
    if (findings.length > 3 || this.category !== 'all' || this.severity !== 'all' || this.term)
      this.body.append(controls);
    this.body.append(table);
    render();
    if (r.more)
      this.body.append(
        ui(
          'p',
          'note',
          count(r.more, 'additional finding') +
            ' counted but omitted from the detailed list and export. Fix repeated causes and check again.'
        )
      );
  }
  private case(f: Finding, first: boolean) {
    const key = JSON.stringify([f.path, f.file, f.category, f.line, f.status, f.visitStep]);
    const el = ui('details', 'case');
    const over = ui(
      'div',
      'case-meta',
      ui('span', f.status, statusNames[f.status]),
      f.alsoInTab
        ? 'Recorded visit + open tab'
        : f.alsoInVisit
          ? 'Saved link + recorded visit'
          : groupNames[f.category]
    );
    const history = historyNames[f.history];
    if (history && f.status !== 'fixed' && f.history !== 'new')
      over.append(ui('span', '', history));
    const heading = ui('div', '', over, ui('strong', '', f.title), ui('code', '', f.path));
    const head = ui(
      'summary',
      '',
      ui('span', 'signal ' + f.status, icon(marks[f.status])),
      heading,
      icon('chevron-down')
    );
    const detail = ui('div', 'case-body');
    detail.append(ui('p', '', f.explanation));
    if (f.file)
      detail.append(
        ui(
          'p',
          'source',
          icon('file-code'),
          ui('code', '', f.file + (f.line ? ':' + f.line : '') + (f.attr ? ' · ' + f.attr : ''))
        )
      );
    if (f.before || f.after || f.via || f.visitStep) {
      const dl = ui('dl', 'paths');
      for (const [name, value] of [
        ['Before', f.before],
        ['Rule', f.via],
        ['Now', f.after],
        ['Match', f.alternative?.path],
      ])
        if (value) dl.append(ui('dt', '', name!), ui('dd', '', ui('code', '', value)));
      if (f.visitStep) {
        const index = f.visitStep - 1;
        const step = this.r.replay[index];
        const when = affectedAfter(step, index);
        if (when) {
          const jump = button(
            'Replay request ' + f.visitStep.toLocaleString('en-US'),
            () => this.jumpTo(index),
            'textlink',
            'activity'
          );
          dl.append(
            ui('dt', '', 'At risk'),
            ui('dd', '', when),
            ui('dt', '', 'Visit'),
            ui('dd', 'step-link', jump, ui('span', 'note', step.type))
          );
        }
      }
      detail.append(dl);
    }
    detail.append(ui('p', 'advice', f.advice));
    if (f.retain) {
      const file = f.retain.file;
      detail.append(
        button(
          'Keep previous file · ' + bytes(f.retain.size),
          () => {
            const t = editTrial(this.r);
            t.keep.push(file);
            this.commit(t);
          },
          'secondary accent',
          'archive-restore'
        )
      );
    }
    // Only replace a redirect the user added to this trial. A matched page
    // never gives permission to override an existing rule or a live path.
    const alternative = f.retryRedirect;
    if (alternative) {
      detail.append(
        button(
          'Try matching page',
          () => {
            const t = editTrial(this.r);
            const rule = t.redirects.find((item) => item.from === f.path)!;
            rule.to = alternative;
            this.trialTargets.set(rule.from, rule.to);
            this.commit(t);
          },
          'secondary accent',
          'arrow-right'
        )
      );
    }
    if (f.redirect) {
      const { from, to } = f.redirect;
      const form = ui('form', 'redirect');
      const input = ui('input');
      input.value = this.trialTargets.get(from) ?? to;
      input.required = true;
      input.setAttribute('list', 'page-options');
      input.placeholder = '/new-path/';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.oninput = () => this.trialTargets.set(from, input.value);
      const run = ui('button', 'secondary accent', 'Try redirect');
      form.append(field('Redirect ' + from + ' to', input), run);
      form.onsubmit = (e) => {
        e.preventDefault();
        const t = editTrial(this.r);
        t.redirects.push({ from, to: input.value.trim() });
        this.commit(t);
      };
      detail.append(form);
    }
    el.open = this.openCases.has(key) || first;
    el.ontoggle = () => {
      if (!el.isConnected) return;
      if (el.open) this.openCases.add(key);
      else this.openCases.delete(key);
    };
    el.append(head, detail);
    return el;
  }
  private trace() {
    const form = ui('form', 'trace-form');
    const input = ui('input');
    input.value = this.address;
    input.placeholder = '/help#delivery';
    input.required = true;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.maxLength = 4096;
    input.oninput = () => {
      this.address = input.value;
      this.result = undefined;
      out.replaceChildren();
    };
    const run = ui('button', 'primary', 'Test path', icon('arrow-right'));
    const out = ui('div', 'trace-output');
    out.id = 'trace-result';
    out.setAttribute('aria-live', 'polite');
    form.append(field('Saved link or path', input), run);
    form.onsubmit = (e) => {
      e.preventDefault();
      this.address = input.value.trim();
      this.send({ cmd: 'inspect', path: this.address });
    };
    this.body.append(
      ui('h2', '', 'Where does this link go?'),
      ui(
        'p',
        'note',
        'Try a bookmark or an address from an email. The result includes any repairs in your current trial.'
      ),
      form,
      out
    );
    if (this.r.watches.length) {
      const links = ui('div', 'picks');
      for (const item of this.r.watches)
        links.append(
          button(
            item.path,
            () => {
              input.value = this.address = item.path;
              this.checked(item);
            },
            'plain ' + item.status,
            marks[item.status]
          )
        );
      this.body.append(ui('h3', '', 'Your saved links'), links);
    }
    if (this.result) this.checked(this.result);
  }
  checked(check: Check) {
    this.result = check;
    const out = by('trace-result');
    if (!out) return;
    out.replaceChildren(
      ui(
        'p',
        'trace-verdict ' + check.status,
        icon(marks[check.status]),
        check.reason || 'Path resolves'
      )
    );
    const dl = ui('dl', 'paths');
    for (const [name, value] of [
      ['Request', check.path],
      ['Rule', check.via],
      ['Destination', check.end === check.path ? '' : check.end],
      ['Served file', check.target],
      ['Match', check.alternative?.path],
    ])
      if (value) dl.append(ui('dt', '', name!), ui('dd', '', ui('code', '', value)));
    out.append(dl);
    if (check.alternative) {
      out.append(
        ui(
          'p',
          'note',
          check.alternative.evidence === 'bytes'
            ? 'The matching address serves an exact copy of the previous page. Check which page visitors should reach.'
            : 'The matching address has the old title, main heading and language. Confirm that the current destination is intentional.'
        )
      );
    }
  }
  private details() {
    const r = this.r;
    const dl = ui('dl', 'paths');
    const l = (name: string, value: string) => dl.append(ui('dt', '', name), ui('dd', '', value));
    l('Host', hostName[r.settings.host]);
    l('Location', r.settings.address || '/');
    l(
      'New build',
      r.stats.files + ' files · ' + bytes(r.stats.size) + ' · ' + r.stats.pages + ' HTML pages'
    );
    if (r.previous)
      l(
        'Previous',
        r.previous.files +
          ' files · ' +
          bytes(r.previous.size) +
          ' · ' +
          r.previous.pages +
          ' HTML pages'
      );
    if (r.changes)
      l(
        'File changes',
        r.changes.added +
          ' added · ' +
          r.changes.removed +
          ' removed · ' +
          r.changes.modified +
          ' edited · ' +
          r.changes.unverified +
          ' without a full comparison'
      );
    l(
      'References',
      r.stats.refs + ' checked in HTML, CSS and scripts · ' + r.stats.skipped + ' skipped'
    );
    l('Saved links', String(r.scope.saved));
    l('Old tab requests', String(r.scope.tab));
    if (r.replay.length)
      l('Recorded visit', r.replay.length + ' requests · ' + r.omitted + ' entries omitted');
    this.body.append(ui('h2', '', 'What Pathlift checked'), dl);
    const messages = [...r.identity.reasons, ...r.identity.matches];
    if (messages.length)
      this.body.append(
        ui('h3', '', 'Site identity'),
        ui('ul', 'notes', ...messages.map((t) => ui('li', '', t)))
      );
    if (r.notes.length)
      this.body.append(
        ui('h3', '', 'Check notes'),
        ui('ul', 'notes', ...r.notes.map((t) => ui('li', '', t)))
      );
    this.body.append(
      ui(
        'p',
        'note',
        'Local file checks cannot confirm client-side routing, backend behavior or CDN responses. Validate a preview before switching traffic.'
      ),
      button('View limits', () => openHelp('limits'), 'textlink')
    );
  }
}
