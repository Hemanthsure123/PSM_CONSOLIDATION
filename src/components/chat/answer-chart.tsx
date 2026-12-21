"use client";

import * as React from "react";
import type { ChartSpec } from "@/lib/chat/chart";
import s from "./chat.module.css";

const num = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 1 });

/** A chart of one table behind the answer. Its numbers come from the database, never from the model. */
export function AnswerChart({ c }: { c: ChartSpec }) {
  return (
    <figure className="my-6 max-w-[640px]">
      <figcaption className="mb-3 text-[15px] leading-6">
        <span className="font-semibold">{c.title}</span>
        {c.unit ? <span className="text-[var(--soft)]"> ({c.unit})</span> : null}
      </figcaption>
      {c.kind === "line" ? <Line c={c} /> : <Bars c={c} />}
      {c.note ? <p className="mt-3 text-[13px] leading-5 text-[var(--soft)]">{c.note}</p> : null}
    </figure>
  );
}

function Bars({ c }: { c: ChartSpec }) {
  const max = Math.max(...c.points.map((p) => p.value), 1);
  const sum = c.whole ?? 0;
  return (
    <ul className={s.bars}>
      {c.points.map((p) => (
        <li key={p.label} title={sum ? `${p.label}: ${num(p.value)} of ${num(sum)}` : undefined}>
          <span className={s.barLabel}>{p.label}</span>
          <span className={s.barTrack}>
            <span className={s.bar} style={{ width: `${(p.value / max) * 84}%` }} />
            <span className="pl-2 tabular-nums">{num(p.value)}</span>
            {sum ? <span className={s.barShare}>{Math.round((p.value / sum) * 100)}%</span> : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Round tick values from 0 up (0 / 50 / 100 …). */
function ticks(max: number): number[] {
  const raw = Math.max(max, 1) / 3;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(1, [1, 2, 5, 10].map((k) => k * pow).find((k) => k >= raw) ?? raw);
  const out = [0];
  while (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
  return out;
}

function Line({ c }: { c: ChartSpec }) {
  const box = React.useRef<HTMLDivElement>(null);
  const [w, setW] = React.useState(600);
  const [at, setAt] = React.useState<number | null>(null);
  React.useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setW(Math.max(240, el.clientWidth));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const pts = c.points;
  const last = pts.length - 1;
  const h = 200;
  const pad = { l: 40, r: 40, t: 14, b: 26 };
  const ys = ticks(Math.max(...pts.map((p) => p.value)));
  const top = ys[ys.length - 1];
  const x = (i: number) => pad.l + (i / Math.max(1, last)) * (w - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - v / top) * (h - pad.t - pad.b);
  // as many dates as fit side by side, the last one always
  const every = Math.max(1, Math.ceil(pts.length / Math.max(2, Math.floor((w - pad.l - pad.r) / 72))));
  const pick = (clientX: number) => {
    const r = box.current?.getBoundingClientRect();
    if (r) setAt(Math.min(last, Math.max(0, Math.round(((clientX - r.left - pad.l) / (w - pad.l - pad.r)) * last))));
  };
  const on = at === null ? null : pts[Math.min(at, last)];
  return (
    <div
      ref={box}
      className="relative"
      tabIndex={0}
      role="img"
      aria-label={`${c.title}: ${pts.map((p) => `${p.label} ${p.value}`).join(", ")}`}
      onPointerMove={(e) => pick(e.clientX)}
      onPointerLeave={() => setAt(null)}
      onBlur={() => setAt(null)}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        setAt((i) => Math.min(last, Math.max(0, (i ?? (e.key === "ArrowRight" ? -1 : last + 1)) + (e.key === "ArrowRight" ? 1 : -1))));
      }}
    >
      <svg width={w} height={h} className="block" aria-hidden>
        {ys.map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={w - pad.r} y1={y(v)} y2={y(v)} stroke="var(--line)" />
            <text x={pad.l - 8} y={y(v) + 4} textAnchor="end" fontSize="12" fill="var(--soft)">{num(v)}</text>
          </g>
        ))}
        {pts.map((p, i) => ((last - i) % every === 0 ? <text key={i} x={x(i)} y={h - 6} textAnchor="middle" fontSize="12" fill="var(--soft)">{p.label}</text> : null))}
        {at !== null ? <line x1={x(at)} x2={x(at)} y1={pad.t} y2={h - pad.b} stroke="var(--faint)" /> : null}
        <polyline points={pts.map((p, i) => `${x(i)},${y(p.value)}`).join(" ")} fill="none" stroke="var(--chart)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        <circle cx={x(at ?? last)} cy={y((on ?? pts[last]).value)} r="5" fill="var(--chart)" stroke="var(--bg)" strokeWidth="2" />
        {at === null ? <text x={x(last) + 10} y={y(pts[last].value) + 4} fontSize="13" fill="var(--text)">{num(pts[last].value)}</text> : null}
      </svg>
      {on && at !== null ? (
        <div className="pointer-events-none absolute top-0 whitespace-nowrap rounded-lg bg-[var(--raised)] px-2.5 py-1 text-[13px] leading-5" style={x(at) > w / 2 ? { right: w - x(at) + 10 } : { left: x(at) + 10 }}>
          <strong className="font-semibold text-white">{num(on.value)}</strong> <span className="text-[var(--soft)]">{on.label}</span>
        </div>
      ) : null}
    </div>
  );
}
