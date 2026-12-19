/**
 * The scorecard page, ported from `rsa.py render()` (Interview RSA): the same A4 landscape layout,
 * sections, colours and wording ("Weighted Rejection and Selection Analysis"). Sections that weren't
 * covered in the round are listed as "Not covered" with a one-line note on how their weight was shared.
 * Call check() first: it fills the times, the section ratings, the total and the verdict.
 */
import { type Evaluation, label, tone } from "./check";

const CSS = `
@page{size:A4 landscape;margin:10mm 13mm 12mm;@bottom-left{content:"%FOOT%";font:8pt 'Segoe UI',Arial,sans-serif;color:#64748b}
@bottom-right{content:"Page " counter(page) " of " counter(pages);font:8pt 'Segoe UI',Arial,sans-serif;color:#64748b}}
*{box-sizing:border-box;margin:0;padding:0}
body{font:9.6pt/1.42 'Segoe UI',Arial,'Liberation Sans',sans-serif;color:#1e293b;-webkit-print-color-adjust:exact;print-color-adjust:exact}
h1{font-size:20pt;line-height:1.2;color:#14315c}
.sub{font-size:11pt;color:#475569;margin-bottom:8px}
h2{font-size:13pt;color:#14315c;margin:10px 0 4px;break-after:avoid}
table{width:100%;border-collapse:collapse}
th{background:#14315c;color:#fff;text-align:left;font-weight:600;font-size:9pt;padding:6px 9px}
td{border:1px solid #d5dce6;padding:6px 9px;vertical-align:top}
tr{break-inside:avoid}
thead{display:table-header-group}
.meta td{border:1px solid #d5dce6;padding:6px 10px}
.meta b{display:block;font-size:8pt;color:#64748b;font-weight:600}
.links{margin:8px 0 0;border:1px solid #bcd0ea;background:#f2f7fd;padding:7px 11px}
.links div{margin:1px 0}.links b{display:inline-block;width:78px;color:#14315c}
a{color:#1656a8;word-break:break-all}
.top{display:grid;grid-template-columns:190px 1fr;gap:14px;margin-top:10px;break-inside:avoid}
.score{color:#fff;padding:12px 14px;display:flex;flex-direction:column;justify-content:center}
.score.g{background:#1d7044}.score.a{background:#9a5b06}.score.r{background:#a32a2a}
.score .n{font-size:27pt;font-weight:700;line-height:1.1}.score .n small{font-size:12pt;font-weight:400}
.score .v{font-size:11pt;font-weight:700;margin-top:4px;line-height:1.3}
.sum{border:1px solid #d5dce6;padding:10px 13px;font-size:10.4pt;line-height:1.5}
mark{background:#ffe98a;color:inherit;font-weight:600;padding:1px 3px;-webkit-box-decoration-break:clone;box-decoration-break:clone}
.num{white-space:nowrap;text-align:right}
td.g{background:#e3f3e9;color:#14532d}td.a{background:#fdf0d8;color:#7a4403}td.r{background:#fbe3e3;color:#8a1f1f}
td.rate{text-align:center;font-weight:700;white-space:nowrap}
td.rate small{display:block;font-weight:600}
td.nc{text-align:center;color:#64748b;font-style:italic}
.tot td{background:#eef2f7;font-weight:700}
.sc th,.sc td{padding:4px 9px}
.note{margin-top:4px;font-size:8.6pt;color:#64748b}
.two{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.box{border:1px solid #d5dce6}.box h3{font-size:10.5pt;padding:4px 11px}
.box.g h3{background:#e3f3e9;color:#14532d}.box.a h3{background:#fdf0d8;color:#7a4403}
.box ul{padding:5px 12px 6px 26px}li{margin:2px 0}li b{color:#14315c}
.sec th.name{font-size:10.5pt}.sec th.r{text-align:right;font-weight:400}
.sec tr.cols td{background:#eef2f7;font-weight:600;font-size:8.6pt;color:#475569;padding:4px 9px}
.topic{font-weight:700;color:#14315c}.w{font-size:8.4pt;color:#64748b}
.t{font-size:8.4pt;color:#64748b;white-space:nowrap}
.q{margin-top:4px;color:#475569;font-style:italic}
.k{font-weight:600}.k.g{color:#1d7044}.k.a{color:#9a5b06}
.imp{margin-top:4px}.sec{margin-top:9px}
.final{border:2px solid #14315c;padding:7px 13px;break-inside:avoid}
.final .h{font-size:13pt;font-weight:700;color:#14315c}.final p{margin-top:4px;font-size:10.4pt}
.keep{break-inside:avoid}
`;

const e = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
const n1 = (x: number) => x.toFixed(1);
const n2 = (x: number) => x.toFixed(2);
const n3 = (x: number) => (x + 1e-9).toFixed(3);
/** A weight as a percent: whole numbers stay whole ("35%"), a shared weight shows one decimal ("35.3%"). */
const pct = (x: number) => (Math.abs(x - Math.round(x)) < 1e-6 ? `${Math.round(x)}%` : `${x.toFixed(1)}%`);

export function reportTitle(ev: Pick<Evaluation, "company" | "round" | "candidate">): string {
  return `${ev.company} ${ev.round} - ${ev.candidate} - Rejection and Selection Analysis`;
}

export function render(ev: Evaluation): { title: string; html: string } {
  const name = ev.candidate;
  const first = name.split(/\s+/)[0] ?? name;
  const meta: [string, string | undefined][] = [
    ["Candidate", name],
    ["Company", ev.company],
    ["Round", ev.round],
    ["Role", ev.role],
    ["Interview date", ev.date],
    ["Interviewer", ev.interviewer],
  ];
  const o: string[] = [`<h1>${e(ev.company)} ${e(ev.round)} \u2013 ${e(name)}</h1><div class=sub>Weighted Rejection and Selection Analysis</div>`];
  o.push(`<table class=meta><tr>${meta.filter(([, v]) => v).map(([k, v]) => `<td><b>${k}</b>${e(v)}</td>`).join("")}</tr></table>`);
  const L = ev.links ?? { transcript: "", recording: "" };
  let summary = e(ev.summary);
  if (ev.highlight) summary = summary.replace(e(ev.highlight), `<mark>${e(ev.highlight)}</mark>`);
  const note = ev.transcript_note ? ` <span class=t>(${e(ev.transcript_note)})</span>` : "";
  const link = (u: string) => (u ? `<a href="${e(u)}">${e(u)}</a>` : "<span class=t>Not available</span>");
  o.push(`<div class=links><div><b>Transcript</b>${link(L.transcript)}${note}</div><div><b>Recording</b>${link(L.recording)}</div></div>`);
  const final = ev.final ?? 0;
  o.push(
    `<div class=top><div class='score ${tone(final)}'><div>Final rating</div><div class=n>${n1(final)} <small>/ 10</small></div>` +
      `<div class=v>${e(ev.verdict)}</div></div><div class=sum>${summary}</div></div>`,
  );
  let num = 0;
  const next = () => ++num;
  if (ev.meeting_points?.length) {
    const hl = ev.meeting_points
      .map(
        (x) =>
          `<tr><td class=topic>${e(x.topic)}</td><td>${e(x.text)}</td><td><div class=q style='margin:0'>\u201c${e(x.quote)}\u201d</div><span class=t>[${e(x.time ?? "")}] ${e(x.by ?? "")}</span></td></tr>`,
      )
      .join("");
    o.push(
      `<h2>${next()}. Highlights from the meeting</h2><table class=sc><colgroup><col style='width:15%'><col style='width:50%'><col style='width:35%'></colgroup>` +
        `<thead><tr><th>Point</th><th>What was said</th><th>In the meeting</th></tr></thead>${hl}</table>`,
    );
  }
  const uncovered = ev.groups.filter((g) => g.covered === false);
  const rows = ev.groups
    .map((g) =>
      g.covered === false
        ? `<tr><td>${e(g.name)}</td><td class=num>${pct(g.weight)}</td><td class=nc colspan=2>Not covered in this round</td></tr>`
        : `<tr><td>${e(g.name)}</td><td class=num>${pct(g.effWeight ?? g.weight)}</td><td class='rate ${tone(Math.round((g.rating ?? 0) * 10) / 10)}'>${n2(g.rating ?? 0)} / 10</td>` +
          `<td class=num>${n3(g.points ?? 0)}</td></tr>`,
    )
    .join("");
  const sumPoints = ev.groups.reduce((s, g) => s + (g.points ?? 0), 0);
  const shared = uncovered.length
    ? `<div class=note>${e(uncovered.map((g) => g.name).join(" and "))} ${uncovered.length > 1 ? "were" : "was"} not asked in this round, so ${uncovered.length > 1 ? "their" : "its"} weight is shared across the other sections in proportion. Nothing is marked down for a topic that was not asked.</div>`
    : "";
  o.push(
    `<div class=keep><h2>${next()}. Section-wise scorecard</h2><table class=sc><thead><tr><th>Section</th><th class=num>Weight</th><th style='text-align:center'>Rating</th>` +
      `<th class=num>Points towards final rating</th></tr></thead>${rows}<tr class=tot><td>Overall</td><td class=num>100%</td>` +
      `<td class=rate>${n2(ev.total ?? 0)} / 10</td><td class=num>${n3(sumPoints)}</td></tr></table>${shared}</div>`,
  );
  const li = (k: "select" | "concerns") => ev[k].map((x) => `<li><b>${e(x.topic)}:</b> ${e(x.text)}</li>`).join("");
  o.push(
    `<div class=keep><h2>${next()}. Selection and rejection points</h2><div class=two>` +
      `<div class='box g'><h3>Points for selection</h3><ul>${li("select")}</ul></div>` +
      `<div class='box a'><h3>Points against selection</h3><ul>${li("concerns")}</ul></div></div></div>`,
  );
  o.push(`<h2>${next()}. Section-wise evaluation</h2>`);
  for (const g of ev.groups) {
    if (g.covered === false) continue;
    let body = "";
    for (const it of g.items) {
      const at = it.asked_time ? ` <span class=t>[${e(it.asked_time)}]</span>` : "";
      const well = it.well ? `<div><span class='k g'>Went well:</span> ${e(it.well)}</div>` : "";
      const imp = it.improve ? `<div class=imp><span class='k a'>To improve:</span> ${e(it.improve)}</div>` : "";
      body +=
        `<tr><td><div class=topic>${e(it.topic)}</div><div class=w>${it.weight}% of this section</div></td>` +
        `<td>${e(it.asked)}${at}</td><td>${e(it.answered)}<div class=q>\u201c${e(it.quote)}\u201d <span class=t>[${e(it.quote_time ?? "")}]</span></div></td>` +
        `<td>${well}${imp}</td><td class='rate ${tone(it.rating)}'>${n1(it.rating)}<small>${label(it.rating)}</small></td></tr>`;
    }
    o.push(
      "<table class=sec><colgroup><col style='width:14%'><col style='width:19%'><col style='width:34%'><col style='width:24%'><col style='width:9%'></colgroup>" +
        `<thead><tr><th class=name colspan=3>${e(g.name)}</th><th class=r colspan=2>Weight ${pct(g.effWeight ?? g.weight)} &nbsp;|&nbsp; Rating ${n2(g.rating ?? 0)} / 10</th></tr>` +
        `<tr class=cols><td>Topic</td><td>What was asked</td><td>How ${e(first)} answered</td><td>Assessment</td><td style='text-align:center'>Rating</td></tr></thead>${body}</table>`,
    );
  }
  o.push(`<div class=keep><h2>${next()}. What to work on next</h2><div class=box><ul>${ev.focus.map((x) => `<li>${e(x)}</li>`).join("")}</ul></div></div>`);
  o.push(
    `<div class=keep><h2>${next()}. Final verdict</h2><div class=final><div class=h>${n1(final)} / 10 \u2013 ${e(ev.verdict)}</div><p>${e(ev.verdict_text)}</p></div></div>`,
  );
  const title = reportTitle(ev);
  const foot = `${ev.company} ${ev.round}  |  ${name}  |  Rejection and Selection Analysis`.replace(/["\\]/g, "");
  const css = CSS.replace("%FOOT%", foot);
  return {
    title,
    html: `<!doctype html><html lang=en><head><meta charset=utf-8><title>${e(title)}</title><style>${css}</style></head><body>${o.join("")}</body></html>`,
  };
}
