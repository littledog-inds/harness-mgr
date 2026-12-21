import { metrics, toolsText } from './display.js';
import { renderAnsiToSvg } from '../remote/ansi-render.js';

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** SVG frame with translucent bars over the differing rows (geometry mirrors `renderAnsiToSvg`). */
export function highlightedSvg(ansi, viewport, rows = []) {
  const svg = renderAnsiToSvg(ansi, viewport);
  const bars = rows
    .map((r) => `<rect x="0" y="${12 + r * 18}" width="100%" height="18" fill="#f5a623" opacity="0.22"/>`)
    .join('');
  return bars ? svg.replace(/<\/svg>\s*$/, `${bars}</svg>\n`) : svg;
}

const diffList = (entries) =>
  entries.length
    ? `<ul>${entries.flatMap((e) => e.diffs.map((d) => `<li><b>${esc(d.kind)}</b> ${esc(d.detail)}</li>`)).join('')}</ul>`
    : '';

/** One self-contained page: no scripts, no external requests. */
export function renderContactSheet(bundle, report, baseline = null) {
  const sections = bundle.journey.map((step) => {
    const figures = bundle.targets.map((target) => {
      const screen = target.screens[step.id];
      const cross = report.crossTarget.filter((d) => d.step === step.id && d.target === target.label);
      const regress = report.baseline.filter((d) => d.step === step.id && d.target === target.label);
      const before = baseline?.targets.find((t) => t.label === target.label)?.screens[step.id];
      const current = screen
        ? `${highlightedSvg(screen.ansi, bundle.viewport, cross[0]?.rows)}${
            screen.settled === false ? '<p class="warn">Captured before the screen went idle.</p>' : ''
          }${cross.length ? `<p class="warn">Differs from ${esc(cross[0].reference)}:</p>${diffList(cross)}` : ''}`
        : `<p class="fail">No capture: ${esc(target.unreached?.[step.id] || target.error || 'target failed')}</p>`;
      const past = !baseline
        ? ''
        : before
          ? `<h4>Baseline v${esc(baseline.targets.find((t) => t.label === target.label)?.appVersion || baseline.appVersion)}</h4>${highlightedSvg(before.ansi, bundle.viewport, regress[0]?.rows)}${
              regress.length ? `<p class="warn">Changed since baseline:</p>${diffList(regress)}` : screen ? '<p class="ok">Unchanged since baseline.</p>' : ''
            }`
          : '<h4>Baseline</h4><p class="warn">No baseline capture for this target and step.</p>';
      return `<figure><figcaption>${esc(target.label)} · ${esc(target.os || target.kind)}</figcaption>${current}${past}</figure>`;
    });
    return `<section id="${esc(step.id)}"><h2>${esc(step.title)} <small>keys: ${esc(step.keys.join(' '))}</small></h2><div class="row">${figures.join('')}</div></section>`;
  });
  const summary = bundle.targets
    .map(
      (t) =>
        `<li><b>${esc(t.label)}</b> ${esc(t.kind)} · ${esc(t.os || 'unknown OS')} · v${esc(t.appVersion || '?')} · ${
          t.error ? `<span class="fail">failed: ${esc(t.error)}</span>` : '<span class="ok">captured</span>'
        }</li>`
    )
    .join('');
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    '<title>hm fleet contact sheet</title>',
    '<style>body{background:#0b0d10;color:#d8dee9;font:14px system-ui,sans-serif;margin:24px}.row{display:flex;gap:16px;overflow-x:auto;align-items:flex-start}figure{margin:0;flex:0 0 min(640px,90vw)}figure svg{width:100%;height:auto;display:block}figcaption{font-weight:700;margin-bottom:6px}.warn{color:#f5a623}.fail{color:#ff6b6b}.ok{color:#7bd88f}li{overflow-wrap:anywhere}</style>',
    '</head><body>',
    `<h1>hm fleet contact sheet</h1><p>v${esc(bundle.appVersion)} · ${bundle.viewport.cols}x${bundle.viewport.rows} · ${esc(bundle.createdAt)} · ${report.crossTarget.length} cross-target diff(s) · ${
      baseline ? `${report.baseline.length} baseline diff(s)` : 'no baseline'
    }</p><ul>${summary}</ul>`,
    ...sections,
    '</body></html>',
    '',
  ].join('\n');
}

export function fleetHtml(report) {
  const targets = report.rows.map(row => {
    const values = metrics(row);
    const lines = ['hm', 'Doctor', 'Drift', 'Backup', 'Agents', 'Outdated'].map((label, i) => label.padEnd(12) + values[i]);
    const tools = toolsText(row).split(' ');
    lines.push('', ...tools.slice(0, 112));
    if (tools.length > 112) lines.push('More harnesses in --json');
    return { label: row.name, kind: row.kind, os: row.status, appVersion: row.appVersion,
      error: row.status === 'offline' ? 'offline' : null, screens: { status: { ansi: lines.join('\n') } } };
  });
  return renderContactSheet({
    targets, createdAt: report.generatedAt, appVersion: report.rows[0].appVersion || '?',
    viewport: { cols: 132, rows: 8 + Math.max(...report.rows.map(row => row.harnesses?.length || 0)) },
    journey: [{ id: 'status', title: 'Fleet status | Gold: ' + report.gold, keys: [] }],
  }, { crossTarget: [], baseline: [] });
}
