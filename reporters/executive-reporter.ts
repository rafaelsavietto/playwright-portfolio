import * as fs from 'fs';
import * as path from 'path';
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
} from '@playwright/test/reporter';

/**
 * Executive dashboard reporter.
 *
 * Writes a one-page, self-contained HTML summary aimed at non-engineers:
 * overall pass rate, results per feature, a feature x browser grid and the
 * list of what failed. It also writes `summary.json` (for trend tracking
 * later) and, on GitHub Actions, a short table in the job summary.
 *
 * A test's "feature" is its top-level `test.describe()` title, so the
 * dashboard follows the way the suite is already organized. Tests outside a
 * describe block fall back to their file name.
 */

type Status = 'passed' | 'failed' | 'flaky' | 'skipped';

export interface Counts {
  total: number;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
}

export interface TestRow {
  feature: string;
  title: string;
  project: string;
  status: Status;
  durationMs: number;
  attempts: number;
  error?: string;
  file: string;
  line: number;
}

export interface FeatureSummary {
  name: string;
  scenarios: number;
  counts: Counts;
  byProject: Record<string, Counts>;
}

export interface RunSummary {
  title: string;
  generatedAt: string;
  runStatus: FullResult['status'];
  durationMs: number;
  projects: string[];
  scenarios: number;
  counts: Counts;
  features: FeatureSummary[];
  problems: TestRow[];
  tests: TestRow[];
  run: {
    branch?: string;
    sha?: string;
    runNumber?: string;
    runUrl?: string;
    event?: string;
  };
}

export interface ExecutiveReporterOptions {
  /** Folder the dashboard is written to. Default: `executive-report`. */
  outputFolder?: string;
  /** Link to the full Playwright HTML report, relative to the dashboard. */
  detailsUrl?: string;
  /** Heading shown on the dashboard. */
  title?: string;
}

const emptyCounts = (): Counts => ({ total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0 });

function toStatus(test: TestCase): Status {
  switch (test.outcome()) {
    case 'expected':
      return 'passed';
    case 'flaky':
      return 'flaky';
    case 'skipped':
      return 'skipped';
    default:
      return 'failed';
  }
}

function featureOf(test: TestCase): string {
  // Walk up to the describe block that sits directly inside the file.
  let suite: Suite | undefined = test.parent;
  let topDescribe: Suite | undefined;
  while (suite && suite.type === 'describe') {
    topDescribe = suite;
    suite = suite.parent;
  }
  if (topDescribe?.title) return topDescribe.title;
  return path.basename(test.location.file).replace(/\.(spec|test)\.[cm]?[jt]sx?$/, '');
}

const ANSI = /\u001b\[[0-9;]*m/g;

function firstError(results: TestResult[]): string | undefined {
  const failed = results.find((r) => r.status !== 'passed' && r.status !== 'skipped' && r.error);
  const message = failed?.error?.message ?? failed?.error?.value;
  if (!message) return undefined;
  // Executives need the gist, not the stack: the headline plus the
  // Expected/Received pair when the assertion provides one.
  const lines = message
    .replace(ANSI, '')
    .split('\n')
    .map((l) => l.trim().replace(/\s{2,}/g, ' '));
  const end = lines.findIndex((l) => /^Call log:/.test(l));
  const body = (end === -1 ? lines : lines.slice(0, end)).filter(Boolean);
  const headline = (body[0] ?? '').replace(/^Error:\s*/, '');
  // Keep the values themselves ("Expected: 73.58", "Received string: ...") and
  // drop matcher detail such as "Expected precision" or "Received difference".
  const diff = body.filter((l) => /^(Expected|Received)( (string|substring|pattern|value))?:/.test(l));
  const gist = [headline, ...diff].join(' · ');
  return gist.length > 240 ? `${gist.slice(0, 237)}…` : gist;
}

function add(counts: Counts, status: Status): void {
  counts.total += 1;
  counts[status] += 1;
}

/** Share of executed tests that passed; flaky counts as passed, skipped is left out. */
export function passRate(c: Counts): number | undefined {
  const executed = c.total - c.skipped;
  return executed === 0 ? undefined : (c.passed + c.flaky) / executed;
}

export function buildSummary(
  rootSuite: Suite,
  config: FullConfig,
  result: FullResult,
  title: string,
  baseDir: string = config.rootDir,
): RunSummary {
  const configured = config.projects.map((p) => p.name);
  const tests: TestRow[] = [];

  for (const test of rootSuite.allTests()) {
    const project = test.parent.project()?.name || 'default';
    const status = toStatus(test);
    tests.push({
      feature: featureOf(test),
      title: test.title,
      project,
      status,
      durationMs: test.results.reduce((sum, r) => sum + r.duration, 0),
      attempts: test.results.length,
      error: status === 'failed' || status === 'flaky' ? firstError(test.results) : undefined,
      file: path.relative(baseDir, test.location.file).split(path.sep).join('/'),
      line: test.location.line,
    });
  }

  // Keep projects in config order, and only those that actually ran.
  const ran = new Set(tests.map((t) => t.project));
  const projects = [
    ...configured.filter((p) => ran.has(p)),
    ...[...ran].filter((p) => !configured.includes(p)),
  ];

  const counts = emptyCounts();
  const features = new Map<string, FeatureSummary & { titles: Set<string> }>();
  for (const t of tests) {
    add(counts, t.status);
    let f = features.get(t.feature);
    if (!f) {
      f = { name: t.feature, scenarios: 0, counts: emptyCounts(), byProject: {}, titles: new Set() };
      features.set(t.feature, f);
    }
    add(f.counts, t.status);
    f.byProject[t.project] ??= emptyCounts();
    add(f.byProject[t.project], t.status);
    f.titles.add(t.title);
  }

  const featureList: FeatureSummary[] = [...features.values()].map(({ titles, ...f }) => ({
    ...f,
    scenarios: titles.size,
  }));

  const order: Record<Status, number> = { failed: 0, flaky: 1, skipped: 2, passed: 3 };
  const problems = tests
    .filter((t) => t.status === 'failed' || t.status === 'flaky')
    .sort((a, b) => order[a.status] - order[b.status] || a.feature.localeCompare(b.feature));

  const env = process.env;
  return {
    title,
    generatedAt: new Date().toISOString(),
    runStatus: result.status,
    durationMs: result.duration,
    projects,
    scenarios: featureList.reduce((sum, f) => sum + f.scenarios, 0),
    counts,
    features: featureList,
    problems,
    tests,
    run: {
      branch: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME,
      sha: env.GITHUB_SHA?.slice(0, 7),
      runNumber: env.GITHUB_RUN_NUMBER,
      runUrl:
        env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
          ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
          : undefined,
      event: env.GITHUB_EVENT_NAME,
    },
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const pct = (rate: number | undefined): string =>
  rate === undefined ? '—' : `${Math.floor(rate * 1000) / 10}%`.replace('.0%', '%');

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

const STATUS_LABEL: Record<Status, string> = {
  passed: 'Passed',
  failed: 'Failed',
  flaky: 'Flaky',
  skipped: 'Skipped',
};

// Small inline icons so status never relies on color alone.
const ICON: Record<Status, string> = {
  passed:
    '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  failed:
    '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  flaky:
    '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v5.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="8" cy="12.25" r="1.25" fill="currentColor"/></svg>',
  skipped:
    '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8h8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
};

const SEGMENTS: Status[] = ['passed', 'flaky', 'failed', 'skipped'];

/** One whole split into parts. `tall` prints shares inside the blocks. */
function segmentedBar(c: Counts, tall: boolean, label: string): string {
  if (c.total === 0) return '';
  const parts = SEGMENTS.filter((s) => c[s] > 0)
    .map((s) => {
      const share = c[s] / c.total;
      const shareText = pct(share);
      const tip = `${c[s]} of ${c.total} · ${shareText}`;
      // Only print inside a tall block when it is wide enough to hold the text.
      const inner = tall && share >= 0.08 ? `<span>${c[s]}</span>` : '';
      return `<div class="seg seg-${s}" style="flex-grow:${c[s]}" tabindex="0" data-tip-value="${esc(tip)}" data-tip-label="${esc(
        `${label} · ${STATUS_LABEL[s]}`,
      )}" aria-label="${esc(`${STATUS_LABEL[s]}: ${tip}`)}">${inner}</div>`;
    })
    .join('');
  return `<div class="bar ${tall ? 'bar-tall' : 'bar-thin'}" role="img" aria-label="${esc(
    `${label}: ${SEGMENTS.map((s) => `${c[s]} ${s}`).join(', ')}`,
  )}">${parts}</div>`;
}

function cellStatus(c: Counts | undefined): Status | undefined {
  if (!c || c.total === 0) return undefined;
  if (c.failed > 0) return 'failed';
  if (c.flaky > 0) return 'flaky';
  if (c.passed > 0) return 'passed';
  return 'skipped';
}

function headline(s: RunSummary): { status: Status; text: string } {
  const { counts } = s;
  const executed = counts.total - counts.skipped;
  if (counts.total === 0) return { status: 'skipped', text: 'No tests ran.' };
  if (counts.failed > 0) {
    const features = s.features.filter((f) => f.counts.failed > 0).map((f) => f.name);
    const where =
      features.length === 1 ? features[0] : `${features.slice(0, -1).join(', ')} and ${features[features.length - 1]}`;
    return { status: 'failed', text: `${counts.failed} of ${executed} checks failed, in ${where}.` };
  }
  if (counts.flaky > 0)
    return {
      status: 'flaky',
      text: `All checks passed, but ${counts.flaky} only passed on retry and may be unstable.`,
    };
  return { status: 'passed', text: `All ${executed} checks passed across ${s.projects.length} browsers.` };
}

export function renderDashboard(s: RunSummary, detailsUrl: string): string {
  const head = headline(s);
  const rate = passRate(s.counts);
  const meta = [
    s.run.runNumber && (s.run.runUrl ? `<a href="${esc(s.run.runUrl)}">Run #${esc(s.run.runNumber)}</a>` : `Run #${esc(s.run.runNumber)}`),
    s.run.branch && `Branch <b>${esc(s.run.branch)}</b>`,
    s.run.sha && `Commit <code>${esc(s.run.sha)}</code>`,
    `<time datetime="${esc(s.generatedAt)}">${esc(s.generatedAt.replace('T', ' ').slice(0, 16))} UTC</time>`,
    `Took ${formatDuration(s.durationMs)}`,
  ]
    .filter(Boolean)
    .join('<span class="dot-sep" aria-hidden="true">·</span>');

  const tile = (label: string, value: string, sub: string, status?: Status) => `
      <div class="tile">
        <div class="tile-label">${status ? `<span class="chip chip-${status}">${ICON[status]}</span>` : ''}${esc(label)}</div>
        <div class="tile-value">${value}</div>
        <div class="tile-sub">${sub}</div>
      </div>`;

  const legend = SEGMENTS.map(
    (st) =>
      `<li><span class="swatch seg-${st}" aria-hidden="true"></span>${STATUS_LABEL[st]}</li>`,
  ).join('');

  const featureRows = s.features
    .map((f) => {
      const st = cellStatus(f.counts) ?? 'skipped';
      return `
        <tr>
          <th scope="row"><span class="chip chip-${st}" title="${STATUS_LABEL[st]}">${ICON[st]}</span>${esc(f.name)}
            <div class="row-sub">${f.scenarios} scenario${f.scenarios === 1 ? '' : 's'} × ${Object.keys(f.byProject).length} browsers</div></th>
          <td class="num rate">${pct(passRate(f.counts))}</td>
          <td class="bar-cell">${segmentedBar(f.counts, false, f.name)}</td>
          <td class="num">${f.counts.passed}</td>
          <td class="num">${f.counts.failed}</td>
          <td class="num">${f.counts.flaky}</td>
          <td class="num">${f.counts.skipped}</td>
        </tr>`;
    })
    .join('');

  const gridHead = s.projects.map((p) => `<th scope="col">${esc(p)}</th>`).join('');
  const gridRows = s.features
    .map((f) => {
      const cells = s.projects
        .map((p) => {
          const c = f.byProject[p];
          const st = cellStatus(c);
          if (!c || !st) return '<td class="cell cell-empty">—</td>';
          const executed = c.total - c.skipped;
          const label = executed === 0 ? 'skipped' : `${c.passed + c.flaky}/${executed}`;
          const broken = s.tests
            .filter((t) => t.feature === f.name && t.project === p && (t.status === 'failed' || t.status === 'flaky'))
            .map((t) => `${STATUS_LABEL[t.status]}: ${t.title}`);
          const tipLabel = `${f.name} · ${p}${broken.length ? ` — ${broken.join('; ')}` : ''}`;
          return `<td class="cell cell-${st}" tabindex="0" data-tip-value="${esc(
            `${label} passed`,
          )}" data-tip-label="${esc(tipLabel)}"><span class="cell-in"><span class="chip chip-${st}">${ICON[st]}</span>${label}</span><span class="sr">${
            STATUS_LABEL[st]
          }</span></td>`;
        })
        .join('');
      return `<tr><th scope="row">${esc(f.name)}</th>${cells}</tr>`;
    })
    .join('');

  const problemItems = s.problems.length
    ? `<ul class="problems">${s.problems
        .map(
          (t) => `
          <li>
            <span class="pill pill-${t.status}">${ICON[t.status]}${STATUS_LABEL[t.status]}</span>
            <div class="problem-body">
              <div class="problem-title"><span class="muted">${esc(t.feature)} ›</span> ${esc(t.title)}</div>
              <div class="problem-meta">${esc(t.project)} · ${
                t.status === 'flaky' ? `passed on attempt ${t.attempts}` : `failed after ${t.attempts} attempt${t.attempts === 1 ? '' : 's'}`
              } · <code>${esc(t.file)}:${t.line}</code></div>
              ${t.error ? `<div class="problem-error">${esc(t.error)}</div>` : ''}
            </div>
          </li>`,
        )
        .join('')}</ul>`
    : `<p class="empty"><span class="chip chip-passed">${ICON.passed}</span>Nothing failed in this run.</p>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(s.title)}</title>
<style>
:root {
  color-scheme: light;
  --page: #f9f9f9; --surface: #ffffff;
  --ink: #191919; --ink-2: #666666; --grid: #e7e7e7; --axis: #c2c2c2;
  --ring: rgba(11,11,11,0.10);
  --good: #0aac23; --warn: #fbb315; --crit: #dc3c3d; --skip: #c2c2c2;
  --good-ink: #006c10; --crit-ink: #b42526; --warn-ink: #8a5a00;
  --good-wash: rgba(10,172,35,0.10); --warn-wash: rgba(251,179,21,0.16); --crit-wash: rgba(220,60,61,0.10);
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --page: #0b0b0b; --surface: #191919;
    --ink: #efefef; --ink-2: #9c9c9c; --grid: #303030; --axis: #474747;
    --ring: rgba(255,255,255,0.10);
    --skip: #5c5c5c;
    --good-ink: #53c556; --crit-ink: #f07a7b; --warn-ink: #fbb315;
    --good-wash: rgba(10,172,35,0.16); --warn-wash: rgba(251,179,21,0.14); --crit-wash: rgba(220,60,61,0.18);
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink);
  font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1040px; margin: 0 auto; padding: 32px 20px 48px; }
a { color: inherit; }
code { font: 12.5px ui-monospace, SFMono-Regular, Menlo, monospace; }
header { display: flex; flex-wrap: wrap; gap: 12px 24px; align-items: flex-end; justify-content: space-between; margin-bottom: 20px; }
h1 { font-size: 24px; font-weight: 600; margin: 0 0 4px; letter-spacing: -0.01em; }
h2 { font-size: 16px; font-weight: 600; margin: 0 0 4px; }
.meta { color: var(--ink-2); font-size: 13px; }
.meta b { color: var(--ink); font-weight: 600; }
.dot-sep { margin: 0 8px; }
.btn { display: inline-flex; align-items: center; gap: 6px; padding: 8px 14px; border-radius: 8px;
  background: var(--surface); box-shadow: 0 0 0 1px var(--ring); text-decoration: none; font-weight: 500; font-size: 14px; }
.btn:hover { box-shadow: 0 0 0 1px var(--axis); }
.card { background: var(--surface); border-radius: 12px; box-shadow: 0 0 0 1px var(--ring); padding: 20px 24px; margin-bottom: 16px; }
.card-sub { color: var(--ink-2); font-size: 13px; margin: 0 0 16px; }

.banner { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-radius: 10px; margin-bottom: 16px; font-weight: 500; }
.banner-passed { background: var(--good-wash); }
.banner-failed { background: var(--crit-wash); }
.banner-flaky  { background: var(--warn-wash); }
.banner-skipped { background: var(--surface); box-shadow: 0 0 0 1px var(--ring); }

.ico { width: 14px; height: 14px; display: block; }
.chip { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 50%;
  flex: none; margin-right: 8px; vertical-align: -5px; color: #fff; }
.chip-passed { background: var(--good); } .chip-failed { background: var(--crit); }
.chip-flaky { background: var(--warn); color: #0b0b0b; } .chip-skipped { background: var(--skip); color: #0b0b0b; }

.overview { display: grid; grid-template-columns: minmax(220px, 1fr) 2fr; gap: 24px; align-items: center; }
.hero-label { color: var(--ink-2); font-size: 13px; }
.hero { font-size: 56px; font-weight: 600; line-height: 1.05; letter-spacing: -0.02em; margin: 2px 0 4px; }
.hero-sub { color: var(--ink-2); font-size: 13px; }
.tiles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 16px; }
.tile { padding: 12px 14px; border-radius: 10px; box-shadow: 0 0 0 1px var(--ring); }
.tile-label { display: flex; align-items: center; color: var(--ink-2); font-size: 13px; }
.tile-label .chip { width: 16px; height: 16px; margin-right: 6px; }
.tile-label .ico { width: 11px; height: 11px; }
.tile-value { font-size: 26px; font-weight: 600; margin-top: 2px; }
.tile-sub { color: var(--ink-2); font-size: 12px; }

.bar { display: flex; gap: 2px; width: 100%; }
.bar-tall { height: 28px; }
.bar-thin { height: 8px; min-width: 120px; }
.seg { min-width: 4px; outline: none; transition: filter .12s; }
.bar-tall .seg { border-radius: 4px; display: flex; align-items: center; padding-left: 8px;
  color: #fff; font-size: 13px; font-weight: 600; }
.bar-thin .seg { border-radius: 4px; }
.seg:hover, .seg:focus-visible { filter: brightness(1.12) saturate(1.1); }
.seg:focus-visible { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--ink); }
.seg-passed { background: var(--good); } .seg-failed { background: var(--crit); }
.seg-flaky { background: var(--warn); color: #0b0b0b !important; } .seg-skipped { background: var(--skip); color: #0b0b0b !important; }
.legend { display: flex; flex-wrap: wrap; gap: 4px 16px; list-style: none; padding: 0; margin: 10px 0 0; color: var(--ink-2); font-size: 13px; }
.legend li { display: flex; align-items: center; gap: 6px; }
.swatch { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }

table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--grid); font-weight: 400; }
thead th { color: var(--ink-2); font-size: 12px; font-weight: 500; border-bottom-color: var(--axis); white-space: nowrap; }
tbody tr:last-child > * { border-bottom: none; }
tbody th { font-weight: 600; }
.row-sub { color: var(--ink-2); font-size: 12px; font-weight: 400; margin-left: 28px; white-space: nowrap; }
.table-wrap { overflow-x: auto; }
.num { text-align: right; font-variant-numeric: tabular-nums; width: 64px; }
.rate { font-weight: 600; }
.bar-cell { width: 34%; }

.grid td.cell { text-align: center; outline: none; }
.grid thead th:not(:first-child) { text-align: center; }
.cell { white-space: nowrap; font-variant-numeric: tabular-nums; }
.cell-in { display: inline-flex; align-items: center; }
.cell .chip { width: 18px; height: 18px; margin-right: 6px; vertical-align: 0; }
.cell .ico { width: 12px; height: 12px; }
.cell-passed { } .cell-failed { background: var(--crit-wash); } .cell-flaky { background: var(--warn-wash); }
.cell:hover, .cell:focus-visible { box-shadow: inset 0 0 0 2px var(--axis); }
.cell-empty { color: var(--ink-2); text-align: center; }

.problems { list-style: none; margin: 0; padding: 0; }
.problems li { display: flex; gap: 14px; padding: 12px 0; border-bottom: 1px solid var(--grid); }
.problems li:last-child { border-bottom: none; }
.pill { flex: none; display: inline-flex; align-items: center; gap: 4px; height: 24px; min-width: 70px; padding: 0 10px 0 6px; border-radius: 12px;
  font-size: 12px; font-weight: 600; }
.pill .ico { width: 13px; height: 13px; }
.pill-failed { background: var(--crit-wash); color: var(--crit-ink); }
.pill-flaky { background: var(--warn-wash); color: var(--warn-ink); }
.problem-title { font-weight: 500; }
.problem-meta, .muted { color: var(--ink-2); }
.problem-meta { font-size: 13px; }
.problem-error { margin-top: 6px; font: 12.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--ink-2);
  background: var(--page); border-radius: 6px; padding: 8px 10px; overflow-wrap: anywhere; }
.empty { margin: 0; display: flex; align-items: center; }
footer { color: var(--ink-2); font-size: 12px; margin-top: 24px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

#tip { position: fixed; pointer-events: none; z-index: 10; max-width: 320px; padding: 8px 10px; border-radius: 8px;
  background: var(--surface); box-shadow: 0 0 0 1px var(--ring), 0 6px 20px rgba(0,0,0,.14); font-size: 13px; opacity: 0; transition: opacity .08s; }
#tip strong { display: block; font-size: 14px; }
#tip span { color: var(--ink-2); }

@media (max-width: 760px) {
  .overview { grid-template-columns: 1fr; }
  .tiles { grid-template-columns: repeat(2, 1fr); }
  main { padding: 20px 12px 32px; }
  .card { padding: 16px; }
  th, td { padding: 8px 6px; }
  .bar-cell { display: none; }
  .row-sub { margin-left: 0; }
  .problems li { flex-direction: column; gap: 6px; }
  .pill { align-self: flex-start; }
}
@media print { #tip, .btn { display: none; } body { background: #fff; } .card { box-shadow: 0 0 0 1px #ddd; break-inside: avoid; } }
</style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>${esc(s.title)}</h1>
      <div class="meta">${meta}</div>
    </div>
    <a class="btn" href="${esc(detailsUrl)}">Open detailed report <span aria-hidden="true">→</span></a>
  </header>

  <div class="banner banner-${head.status}" role="status"><span class="chip chip-${head.status}">${ICON[head.status]}</span>${esc(head.text)}</div>

  <section class="card" aria-labelledby="overview-h">
    <h2 id="overview-h" class="sr">Overview</h2>
    <div class="overview">
      <div>
        <div class="hero-label">Pass rate</div>
        <div class="hero">${pct(rate)}</div>
        <div class="hero-sub">${s.counts.passed + s.counts.flaky} of ${s.counts.total - s.counts.skipped} checks · ${s.scenarios} scenarios × ${s.projects.length} browsers</div>
      </div>
      <div>
        ${segmentedBar(s.counts, true, 'All checks')}
        <ul class="legend">${legend}</ul>
      </div>
    </div>
  </section>

  <div class="tiles">
    ${tile('Passed', String(s.counts.passed), 'first time', 'passed')}
    ${tile('Failed', String(s.counts.failed), 'after all retries', 'failed')}
    ${tile('Flaky', String(s.counts.flaky), 'passed on retry', 'flaky')}
    ${tile('Skipped', String(s.counts.skipped), 'not run', 'skipped')}
  </div>

  <section class="card" aria-labelledby="features-h">
    <h2 id="features-h">Results by feature</h2>
    <p class="card-sub">Each scenario runs once per browser, so a feature with 4 scenarios has 16 checks.</p>
    <div class="table-wrap">
    <table>
      <thead><tr><th scope="col">Feature</th><th scope="col" class="num">Pass rate</th><th scope="col" class="bar-cell">Breakdown</th>
        <th scope="col" class="num">Passed</th><th scope="col" class="num">Failed</th><th scope="col" class="num">Flaky</th><th scope="col" class="num">Skipped</th></tr></thead>
      <tbody>${featureRows}</tbody>
    </table>
    </div>
  </section>

  <section class="card" aria-labelledby="grid-h">
    <h2 id="grid-h">Feature × browser</h2>
    <p class="card-sub">Checks passed in each browser. Hover a cell to see what broke.</p>
    <div class="table-wrap">
      <table class="grid">
        <thead><tr><th scope="col">Feature</th>${gridHead}</tr></thead>
        <tbody>${gridRows}</tbody>
      </table>
    </div>
  </section>

  <section class="card" aria-labelledby="problems-h">
    <h2 id="problems-h">What needs attention</h2>
    <p class="card-sub">Failed checks first, then flaky ones. The detailed report has traces, screenshots and video for each.</p>
    ${problemItems}
  </section>

  <footer>
    Pass rate counts flaky checks (passed on retry) as passed and leaves skipped checks out.
    Generated by the executive reporter in this repository.
  </footer>
</main>
<div id="tip" role="tooltip"><strong></strong><span></span></div>
<script>
(function () {
  var t = document.querySelector('time[datetime]');
  if (t) { try { t.textContent = new Date(t.getAttribute('datetime')).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); } catch (e) {} }
  var tip = document.getElementById('tip'), v = tip.firstChild, l = tip.lastChild;
  function show(el, x, y) {
    v.textContent = el.getAttribute('data-tip-value'); l.textContent = el.getAttribute('data-tip-label');
    var w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.min(x + 14, window.innerWidth - w - 8) + 'px';
    tip.style.top = (y - h - 12 < 8 ? y + 18 : y - h - 12) + 'px';
    tip.style.opacity = 1;
  }
  function hide() { tip.style.opacity = 0; }
  document.querySelectorAll('[data-tip-value]').forEach(function (el) {
    el.addEventListener('pointermove', function (e) { show(el, e.clientX, e.clientY); });
    el.addEventListener('pointerleave', hide);
    el.addEventListener('focus', function () { var r = el.getBoundingClientRect(); show(el, r.left + r.width / 2, r.top); });
    el.addEventListener('blur', hide);
  });
})();
</script>
</body>
</html>
`;
}

function jobSummary(s: RunSummary): string {
  const icon: Record<Status, string> = { passed: '✅', failed: '❌', flaky: '⚠️', skipped: '⏭️' };
  const head = headline(s);
  const lines = [
    `## ${icon[head.status]} ${s.title}: ${pct(passRate(s.counts))} pass rate`,
    '',
    head.text,
    '',
    '| Feature | Pass rate | Passed | Failed | Flaky | Skipped |',
    '|---|---:|---:|---:|---:|---:|',
    ...s.features.map(
      (f) =>
        `| ${icon[cellStatus(f.counts) ?? 'skipped']} ${f.name} | ${pct(passRate(f.counts))} | ${f.counts.passed} | ${f.counts.failed} | ${f.counts.flaky} | ${f.counts.skipped} |`,
    ),
  ];
  if (s.problems.length) {
    lines.push('', '**Needs attention**', '');
    for (const t of s.problems.slice(0, 15)) {
      lines.push(`- ${icon[t.status]} **${t.feature} › ${t.title}** (${t.project})${t.error ? ` — ${t.error.replace(/\|/g, '\\|')}` : ''}`);
    }
    if (s.problems.length > 15) lines.push(`- …and ${s.problems.length - 15} more`);
  }
  return `${lines.join('\n')}\n`;
}

export default class ExecutiveReporter implements Reporter {
  private config!: FullConfig;
  private suite!: Suite;
  private readonly outputFolder: string;
  private readonly detailsUrl: string;
  private readonly title: string;

  constructor(options: ExecutiveReporterOptions = {}) {
    this.outputFolder = options.outputFolder ?? 'executive-report';
    this.detailsUrl = options.detailsUrl ?? '../playwright-report/index.html';
    this.title = options.title ?? 'End-to-end test results';
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(config: FullConfig, suite: Suite): void {
    this.config = config;
    this.suite = suite;
  }

  onEnd(result: FullResult): void {
    const summary = buildSummary(this.suite, this.config, result, this.title, this.configDir());
    const outDir = path.resolve(this.configDir(), this.outputFolder);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'index.html'), renderDashboard(summary, this.detailsUrl));
    fs.writeFileSync(path.join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);

    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, jobSummary(summary));
    }
  }

  /** Resolve relative output paths against the folder holding playwright.config.ts. */
  private configDir(): string {
    return this.config.configFile ? path.dirname(this.config.configFile) : process.cwd();
  }
}
