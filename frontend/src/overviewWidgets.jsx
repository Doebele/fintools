// ════════════════════════════════════════════════════════════════════════════
// OVERVIEW WIDGETS — every tile of the start page and its options.
// A widget gets `c` (data and formatters from Overview.jsx) and `o` (its options).
// Figures come from metrics.js and composition.js, nothing is added up here.
//
// Colours mean the same everywhere: --fg-1 = value of the portfolio, --money = own
// money, green / red = price result only.
// ════════════════════════════════════════════════════════════════════════════
import { useState, useEffect, useRef, useMemo } from "react";
import { hierarchy, treemap } from "d3";
import { AlertTriangle, CalendarDays, CheckSquare } from "./icons.jsx";
import { findAttention, drawdown, riskShares, dividendMonths, rebaseSeries, portfolioVolatility } from "./metrics.js";
import { sectorWeights, currencyWeights, regionWeights, overlaps } from "./composition.js";
import { LAND } from "./worldLand.js";

const gainColor = v => v == null ? "var(--fg-3)" : v >= 0 ? "var(--green)" : "var(--red)";
const shade = (v, max) => `color-mix(in srgb, ${gainColor(v)} ${Math.round(16 + Math.min(1, Math.abs(v) / max) * 62)}%, var(--surface))`;
const pathOf = (list, x, y) => list.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
const short = (s, n) => s.length > n ? `${s.slice(0, n - 1)}…` : s;

function ticksFor(lo, hi, n = 4) {
  const raw = (hi - lo) / n || 1, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(6));
  return out;
}

/** Ticks that are round in the display currency, as USD values */
const moneyTicks = (c, lo, hi) => ticksFor(lo * c.rate, hi * c.rate).map(v => v / c.rate);

// ── Drawing surface ──────────────────────────────────────────────────────────
// Without `h` the drawing takes the size of the tile. With `h` it has that natural height and is
// scaled up or down with the tile, down to a size that is still readable. After that it scrolls.
function Plot({ h, minW = 280, minH = 120, label, children }) {
  const box = useRef(null);
  const [size, setSize] = useState(null);
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setSize([e.contentRect.width, e.contentRect.height]));
    ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  let body = null;
  if (size && size[0] > 0 && size[1] > 0) {
    const scale = h ? Math.max(0.85, Math.min(1.2, size[1] / h)) : Math.min(1, size[0] / minW, size[1] / minH);
    const W = Math.max(minW, size[0] / scale), H = h ?? Math.max(minH, size[1] / scale);
    body = <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={h ? Math.max(size[1], h * scale) : "100%"} preserveAspectRatio="xMidYMin meet" role="img" aria-label={label} style={{ display:"block" }}>{children(W, H)}</svg>;
  }
  return <div ref={box} className="ov-plot">{body}</div>;
}

const Txt = ({ x, y, end, mid, num, strong, children, ...rest }) => (
  <text x={x} y={y} textAnchor={end ? "end" : mid ? "middle" : "start"} className={`${num ? "n" : ""}${strong ? " i" : ""}`} {...rest}>{children}</text>
);
const Hint = ({ children }) => <div className="ov-hint">{children}</div>;
const Key = ({ x, y, color, children }) => (
  <g><rect x={x} y={y - 6} width="14" height="4" fill={color}/><Txt x={x + 20} y={y}>{children}</Txt></g>
);
/** Data still on its way, or not to be had */
const wait = (c, failed) => <Hint>{c.t(failed ? "overview.historyFailed" : "perf.loading")}</Hint>;
const waitInfo = c => <Hint>{c.t(c.infoLoading ? "perf.loading" : "widgets.noInfo")}</Hint>;
const linkTo = (c, symbol) => ({ onClick: () => c.onOpen(symbol), style: { cursor: "pointer" } });

/** Rows of a name and a bar */
function Bars({ rows, fmt, max, label, nameW = 96 }) {
  const top = max ?? Math.max(...rows.map(r => r.value), 0.01);
  return (
    <Plot h={rows.length * 26 + 4} label={label}>{w => {
      const s = (w - nameW - 58) / top;
      return rows.map((r, i) => (
        <g key={r.key} data-tip={r.tip ?? `${r.name}: ${fmt(r.value)}`} {...r.props}>
          <Txt x={0} y={i * 26 + 18} strong>{short(r.name, 15)}</Txt>
          <rect x={nameW} y={i * 26 + 7} width={Math.max(1, r.value * s)} height="14" fill={r.color ?? "var(--cat-1)"}/>
          <Txt x={nameW + r.value * s + 7} y={i * 26 + 18} num>{fmt(r.value)}</Txt>
        </g>
      ));
    }}</Plot>
  );
}

/** Rows of a name and a bar to the left or right of zero */
function Diverging({ rows, fmt, label, c }) {
  const max = Math.max(...rows.map(r => Math.abs(r.value)), 1e-9);
  return (
    <Plot h={rows.length * 25 + 2} label={label}>{w => {
      const side = (w - 84 - 2 * 68) / 2, zero = 84 + 68 + side;
      return <>
        <line x1={zero} x2={zero} y1="0" y2={rows.length * 25} stroke="var(--border)"/>
        {rows.map((r, i) => {
          const len = Math.abs(r.value) / max * side, neg = r.value < 0;
          return (
            <g key={r.key} data-tip={`${r.name}: ${fmt(r.value)}`} {...linkTo(c, r.key)}>
              <Txt x={0} y={i * 25 + 17} strong>{short(r.name, 11)}</Txt>
              <rect x={neg ? zero - len : zero} y={i * 25 + 6} width={Math.max(1, len)} height="14" fill={gainColor(r.value)}/>
              <Txt x={neg ? zero - len - 6 : zero + len + 6} y={i * 25 + 17} end={neg} num>{fmt(r.value)}</Txt>
            </g>
          );
        })}
      </>;
    }}</Plot>
  );
}

/** Time axis with crosshair. `draw(x, w, h)` paints, `tip(i)` describes one day. */
function TimePlot({ c, n, dates, padR = 56, padB = 22, draw, tip, label }) {
  const [at, setAt] = useState(null);
  return (
    <Plot minW={300} minH={150} label={label}>{(w, h) => {
      const right = w - padR, x = i => n > 1 ? i / (n - 1) * right : 0;
      const move = e => {
        const r = e.currentTarget.getBoundingClientRect();
        const i = Math.max(0, Math.min(n - 1, Math.round((e.clientX - r.left) / r.width * (n - 1))));
        setAt(i); c.tip.show(e, tip(i)); e.stopPropagation();
      };
      return <>
        {[0, 1/3, 2/3, 1].filter((_, k) => w > 380 || k % 3 === 0).map(f => {
          const i = Math.round(f * (n - 1));
          return <Txt key={f} x={x(i)} y={h - 4} end={f === 1} mid={f > 0 && f < 1} num>{c.fmtDate(dates[i])}</Txt>;
        })}
        {draw(x, right, h - padB)}
        {at != null && at < n && <line x1={x(at)} x2={x(at)} y1="0" y2={h - padB} stroke="var(--fg-3)" pointerEvents="none"/>}
        <rect x="0" y="0" width={Math.max(1, right)} height={h - padB} fill="transparent" style={{ touchAction:"pan-y" }}
          onPointerMove={move} onPointerLeave={() => { setAt(null); c.tip.hide(); }}/>
      </>;
    }}</Plot>
  );
}

function Axis({ ticks, y, right, fmt }) {
  return ticks.map(v => (
    <g key={v}><line x1="0" x2={right} y1={y(v)} y2={y(v)} stroke="var(--border-2)"/><Txt x={right + 6} y={y(v) + 4} num>{fmt(v)}</Txt></g>
  ));
}

// ── Money in and out ─────────────────────────────────────────────────────────
/** Points and flows of the widget's period, or a hint in their place */
function withFlows(c, o, render) {
  const p = o.period || c.period, points = c.series(p)?.points ?? [], flows = c.flows(p);
  if (points.length < 2) return c.history ? <Hint>{c.t("perf.noData")}</Hint> : wait(c, c.failed);
  return render(points, flows);
}

/** Up to `max` amounts written next to the largest purchases and sales, none on top of another */
function flowLabels(events, x, max, minX = 74) {
  const out = [];
  for (const e of [...events].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))) {
    if (out.length >= max) break;
    if (x(e.i) >= minX && out.every(q => Math.abs(x(q.i) - x(e.i)) > 74)) out.push(e);
  }
  return out;
}

const Steps = ({ c, o }) => withFlows(c, o, (points, f) => (
  <TimePlot c={c} n={points.length} dates={points.map(p => p.date)} label={c.t("widgets.w_steps")}
    tip={i => [c.fmtDate(points[i].date), `${c.t("widgets.value")}: ${c.money0(points[i].value)}`, `${c.t("widgets.own")}: ${c.money0(f.own[i])}`,
      `${c.t("widgets.prices")}: ${c.signed0(points[i].gain)}`].join("\n")}
    draw={(x, right, h) => {
      const all = [...f.own, ...points.map(p => p.value)], lo = Math.min(...all), hi = Math.max(...all), room = (hi - lo || hi || 1) * 0.08;
      const y = v => 24 + (hi + room - v) / (hi - lo + 2 * room) * (h - 24);
      const area = up => points.slice(1).map((p, k) => {
        const i = k + 1;
        return (p.value >= f.own[i]) !== up ? "" : `M${x(i-1).toFixed(1)},${y(f.own[i-1]).toFixed(1)}L${x(i).toFixed(1)},${y(f.own[i]).toFixed(1)}L${x(i).toFixed(1)},${y(p.value).toFixed(1)}L${x(i-1).toFixed(1)},${y(points[i-1].value).toFixed(1)}Z`;
      }).join("");
      const last = points.length - 1, low = Math.max(y(f.own[last]), y(points[last].value));
      return <>
        <Axis ticks={moneyTicks(c, lo - room, hi + room)} y={y} right={right} fmt={c.compact}/>
        <Key x={0} y={12} color="var(--fg-1)">{c.t("widgets.value")}</Key>
        <Key x={110} y={12} color="var(--money)">{c.t("widgets.own")}</Key>
        <path d={area(true)} fill="var(--green)" opacity=".26"/>
        <path d={area(false)} fill="var(--red)" opacity=".22"/>
        <path d={pathOf(f.own, x, y)} fill="none" stroke="var(--money)" strokeWidth="2" strokeLinejoin="round"/>
        <path d={pathOf(points.map(p => p.value), x, y)} fill="none" stroke="var(--fg-1)" strokeWidth="2" strokeLinejoin="round"/>
        <line x1={x(last)} x2={x(last)} y1={y(f.own[last])} y2={y(points[last].value)} stroke={gainColor(f.gain)} strokeWidth="3"/>
        <Txt x={x(last)} y={Math.min(h - 6, low + 18)} end num strong className="n i halo">{c.signed0(f.gain)}</Txt>
        {o.labels && right > 420 && flowLabels(f.events.filter(e => x(e.i) < right - 150), x, 4, 0).map(e => (
          <Txt key={e.i} x={x(e.i) + 5} y={Math.min(h - 6, y(f.own[e.i]) + 15)} num className="n halo" style={{ fill:"var(--money)" }}>{c.signed0(e.amount)}</Txt>
        ))}
      </>;
    }}/>
));

const Waterfall = ({ c, o }) => withFlows(c, o, (points, f) => {
  const up = f.start + f.buys, after = up - f.sells;
  const bars = [
    { key:"start", from:0, to:f.start, color:"var(--fg-1)", text:c.money0(f.start) },
    { key:"buys", from:f.start, to:up, color:"var(--money)", text:c.signed0(f.buys) },
    ...(f.sells > 0 ? [{ key:"sells", from:up, to:after, color:"var(--money)", text:c.signed0(-f.sells) }] : []),
    { key:"prices", from:after, to:f.end, color:gainColor(f.gain), text:c.signed0(f.gain) },
    { key:"now", from:0, to:f.end, color:"var(--fg-1)", text:c.money0(f.end) },
  ];
  const max = Math.max(...bars.flatMap(b => [b.from, b.to]), 1);
  return (
    <Plot minW={bars.length * 72} minH={150} label={c.t("widgets.w_waterfall")}>{(w, h) => {
      const s = w / bars.length, y = v => h - 22 - v / max * (h - 44);
      return <>
        <line x1="0" x2={w} y1={y(0)} y2={y(0)} stroke="var(--border)"/>
        {bars.map((b, i) => {
          const top = Math.min(y(b.from), y(b.to));
          return (
            <g key={b.key} data-tip={`${c.t(`widgets.${b.key}`)}: ${b.text}`}>
              <rect x={i * s + s * .14} y={top} width={s * .72} height={Math.max(1, Math.abs(y(b.from) - y(b.to)))} fill={b.color}/>
              <Txt x={i * s + s / 2} y={top - 6} mid num strong>{b.text}</Txt>
              <Txt x={i * s + s / 2} y={h - 5} mid>{c.t(`widgets.${b.key}`)}</Txt>
              {i < bars.length - 1 && <line x1={i * s + s * .86} x2={(i + 1) * s + s * .14} y1={y(b.to)} y2={y(b.to)} stroke="var(--fg-3)"/>}
            </g>
          );
        })}
      </>;
    }}</Plot>
  );
});

const ValueReturn = ({ c, o }) => withFlows(c, o, points => (
  <TimePlot c={c} n={points.length} dates={points.map(p => p.date)} padR={2} label={c.t("widgets.w_valueReturn")}
    tip={i => `${c.fmtDate(points[i].date)}\n${c.t("widgets.value")}: ${c.money0(points[i].value)}\n${c.t("summary.return")}: ${c.pct(points[i].ret)}`}
    draw={(x, right, h) => {
      const v = points.map(p => p.value), r = points.map(p => p.ret), half = h / 2;
      const lo = Math.min(...v), hi = Math.max(...v), y = q => 20 + (hi - q) / (hi - lo || 1) * (half - 30);
      const a = Math.min(0, ...r), b = Math.max(0, ...r), z = q => half + 22 + (b - q) / (b - a || 1) * (half - 28);
      const band = f => `${pathOf(r.map(f), x, z)}L${right},${z(0)}L0,${z(0)}Z`;
      return <>
        <Txt x={0} y={12} strong>{c.t("widgets.value")}</Txt>
        <Txt x={right} y={12} end num>{c.money0(v[0])} → {c.money0(v[v.length - 1])}</Txt>
        <path d={pathOf(v, x, y)} fill="none" stroke="var(--fg-1)" strokeWidth="2"/>
        <Txt x={0} y={half + 12} strong>{c.t("widgets.returnNoBuys")}</Txt>
        <Txt x={right} y={half + 12} end num strong>{c.pct(r[r.length - 1])}</Txt>
        <path d={band(q => Math.max(0, q))} fill="var(--green)" opacity=".25"/>
        <path d={band(q => Math.min(0, q))} fill="var(--red)" opacity=".22"/>
        <line x1="0" x2={right} y1={z(0)} y2={z(0)} stroke="var(--fg-3)"/>
        <path d={pathOf(r, x, z)} fill="none" stroke="var(--fg-1)" strokeWidth="1.5"/>
      </>;
    }}/>
));

function MonthFlow({ c, o }) {
  const months = c.months(+o.months);
  if (!months.length) return c.history ? <Hint>{c.t("perf.noData")}</Hint> : wait(c, c.failed);
  const hi = Math.max(0, ...months.flatMap(m => [m.flow, m.gain])), lo = Math.min(0, ...months.flatMap(m => [m.flow, m.gain]));
  return (
    <Plot minW={Math.max(280, months.length * 22)} minH={150} label={c.t("widgets.w_monthFlow")}>{(w, h) => {
      const s = w / months.length, b = Math.min(14, s * .36), y = v => 24 + (hi - v) / (hi - lo || 1) * (h - 50);
      const bar = (v, x, color, tip) => Math.abs(v) < 1 ? null
        : <rect x={x} y={Math.min(y(0), y(v))} width={b} height={Math.max(1, Math.abs(y(v) - y(0)))} fill={color} data-tip={tip}/>;
      return <>
        <Key x={0} y={12} color="var(--money)">{c.t("widgets.ownMoney")}</Key>
        <Key x={120} y={12} color="var(--green)">{c.t("widgets.gain")}</Key>
        <Key x={200} y={12} color="var(--red)">{c.t("widgets.loss")}</Key>
        <line x1="0" x2={w} y1={y(0)} y2={y(0)} stroke="var(--fg-3)"/>
        {months.map((m, i) => {
          const mid = i * s + s / 2, name = c.fmtMonth(m.month);
          return (
            <g key={m.month}>
              {bar(m.flow, mid - b - 1, "var(--money)", `${name}\n${c.t(m.flow > 0 ? "widgets.buys" : "widgets.sells")}: ${c.signed0(m.flow)}`)}
              {bar(m.gain, mid + 1, gainColor(m.gain), `${name}\n${c.t("widgets.prices")}: ${c.signed0(m.gain)}`)}
              {(s > 34 || i % Math.ceil(34 / s) === 0) && <Txt x={mid} y={h - 5} mid>{c.fmtMonth(m.month, true)}</Txt>}
            </g>
          );
        })}
      </>;
    }}</Plot>
  );
}

const BuyDots = ({ c, o }) => withFlows(c, o, (points, f) => {
  const byDay = new Map(f.events.map(e => [e.i, e])), max = Math.max(...f.events.map(e => Math.abs(e.amount)), 1);
  return (
    <TimePlot c={c} n={points.length} dates={points.map(p => p.date)} label={c.t("widgets.w_buyDots")}
      tip={i => {
        const near = [0, -1, 1, -2, 2].map(d => byDay.get(i + d)).find(Boolean);
        return `${c.fmtDate(points[i].date)}\n${c.t("widgets.value")}: ${c.money0(points[i].value)}`
          + (near ? `\n${c.fmtDate(near.date)} ${c.t(near.amount > 0 ? "widgets.buys" : "widgets.sells")}: ${c.signed0(near.amount)}` : "");
      }}
      draw={(x, right, h) => {
        const v = points.map(p => p.value), lo = Math.min(...v), hi = Math.max(...v), room = (hi - lo || hi || 1) * .12;
        const y = q => 6 + (hi + room - q) / (hi - lo + 2 * room) * (h - 6);
        return <>
          <Axis ticks={moneyTicks(c, lo - room, hi + room)} y={y} right={right} fmt={c.compact}/>
          <path d={pathOf(v, x, y)} fill="none" stroke="var(--fg-1)" strokeWidth="2" strokeLinejoin="round"/>
          {f.events.map(e => (
            <circle key={e.i} cx={x(e.i)} cy={y(v[e.i])} r={4 + Math.sqrt(Math.abs(e.amount) / max) * 7} strokeWidth="2"
              fill={e.amount > 0 ? "var(--money)" : "var(--surface)"} stroke={e.amount > 0 ? "var(--surface)" : "var(--money)"}/>
          ))}
          {o.labels && right > 300 && flowLabels(f.events, x, 4).map(e => (
            <Txt key={e.i} x={x(e.i) - 8} y={y(v[e.i]) - 14} end num className="n i halo">{c.signed0(e.amount)}</Txt>
          ))}
        </>;
      }}/>
  );
});

const MoneyRiver = ({ c, o }) => withFlows(c, o, (points, f) => {
  const from = [["start", f.start, "var(--money)"], ["buys", f.buys, "var(--money)"], ["gain", Math.max(0, f.gain), "var(--green)"]].filter(r => r[1] > 0.5);
  const to = [["now", f.end, "var(--fg-1)"], ["sells", f.sells, "var(--money)"], ["loss", Math.max(0, -f.gain), "var(--red)"]].filter(r => r[1] > 0.5);
  const sum = from.reduce((a, r) => a + r[1], 0);
  if (!(sum > 0)) return <Hint>{c.t("perf.noData")}</Hint>;
  return (
    <Plot minW={330} minH={170} label={c.t("widgets.w_moneyRiver")}>{(w, h) => {
      const gap = 14, k = (h - 8 - 2 * gap) / sum, mid = w / 2 - 6, midTop = 4 + gap;
      const side = (rows, x0, x1, left) => {
        let y = 4, m = midTop;
        return rows.map(([key, v, color]) => {
          const t = Math.max(1, v * k), a = y, b = m, cx = (x0 + x1) / 2;
          y += t + gap; m += t;
          const [ya, yb] = left ? [a, b] : [b, a], text = `${c.t(`widgets.${key}`)} `;
          return (
            <g key={key} data-tip={`${text}${c.money0(v)}`}>
              <path d={`M${x0},${ya}C${cx},${ya} ${cx},${yb} ${x1},${yb}v${t}C${cx},${yb + t} ${cx},${ya + t} ${x0},${ya + t}Z`} fill={color} opacity=".22"/>
              <rect x={left ? 0 : w - 10} y={a} width="10" height={t} fill={color}/>
              <text x={left ? 18 : w - 18} y={a + Math.max(t / 2, 5) + 4} textAnchor={left ? "start" : "end"} className="i">
                {text}<tspan className="n">{c.money0(v)}</tspan></text>
            </g>
          );
        });
      };
      return <>{side(from, 10, mid, true)}{side(to, mid + 12, w - 10, false)}
        <rect x={mid} y={midTop} width="12" height={sum * k} fill="var(--fg-3)" data-tip={c.money0(sum)}/></>;
    }}</Plot>
  );
});

// ── What the portfolio consists of ───────────────────────────────────────────
const biggest = c => c.byWeight ??= [...c.nodes].filter(n => n.valueUSD > 0).sort((a, b) => b.weight - a.weight);
const pct1 = v => `${v < 10 ? v.toFixed(1) : v.toFixed(0)}%`;
/** The first n rows, the others folded into one */
const topRows = (rows, n, restName) => {
  if (n === "all" || rows.length <= +n) return rows;
  const rest = rows.slice(+n).reduce((s, r) => s + r.value, 0);
  return [...rows.slice(0, +n), { key:"_rest", name:restName, value:rest, color:"var(--cat-rest)" }];
};

function Heatmap({ c, o }) {
  const nodes = biggest(c).slice(0, o.count === "all" ? undefined : +o.count);
  const change = useMemo(() => {
    const by = o.color === "total" ? null : c.series(o.color === "day" ? "Intraday" : c.period)?.bySymbol;
    return Object.fromEntries(nodes.map(n => [n.symbol, o.color === "total" ? (n.costUSD > 0 ? n.gainLossUSD / n.costUSD * 100 : null) : by?.[n.symbol]?.ret ?? null]));
  }, [c, o.color, nodes.length]); // eslint-disable-line
  if (!nodes.length) return <Hint>{c.t("perf.noData")}</Hint>;
  const max = o.color === "day" ? 3 : 30;
  return (
    <Plot minW={260} label={c.t("widgets.w_heatmap")}>{(w, h) => {
      const root = treemap().size([w, h]).paddingInner(2)(hierarchy({ children:nodes }).sum(n => n.valueUSD ?? 0));
      return root.leaves().map(({ data:n, x0, y0, x1, y1 }) => {
        const v = change[n.symbol], bw = x1 - x0, bh = y1 - y0;
        return (
          <g key={n.symbol} data-tip={`${c.nameOf(n.symbol)}\n${pct1(n.weight)} · ${c.money0(n.valueUSD)}\n${c.t(`widgets.c_${o.color}`)}: ${c.pct(v)}`} {...linkTo(c, n.symbol)}>
            <rect x={x0} y={y0} width={bw} height={bh} fill={v == null ? "var(--surface-2)" : shade(v, max)}/>
            {bw > n.symbol.length * 8 + 10 && bh > 20 && <Txt x={x0 + 7} y={y0 + 16} strong fontWeight="500">{n.symbol}</Txt>}
            {bw > 58 && bh > 38 && <Txt x={x0 + 7} y={y0 + 32} num strong>{c.pct(v, 1)}</Txt>}
          </g>
        );
      });
    }}</Plot>
  );
}

function Ring({ c, o }) {
  const rows = topRows(biggest(c).map(n => ({ key:n.symbol, name:n.symbol, value:n.weight })), o.count, c.t("widgets.rest"))
    .map((r, i) => ({ ...r, color:r.color ?? `var(--cat-${i + 1})` }));
  const R = 62, len = 2 * Math.PI * R, h = Math.max(168, rows.length * 26 + 8);
  let from = 0;
  return (
    <Plot h={h} label={c.t("widgets.w_ring")}>{w => <>
      {rows.map((r, i) => {
        const start = from; from += r.value;
        return (
          <g key={r.key} data-tip={`${r.key === "_rest" ? r.name : c.nameOf(r.key)}: ${pct1(r.value)}`}>
            <circle cx="80" cy={h / 2} r={R} fill="none" stroke={r.color} strokeWidth="26" transform={`rotate(-90 80 ${h / 2})`}
              strokeDasharray={`${Math.max(.5, len * r.value / 100 - 2)} ${len}`} strokeDashoffset={-len * start / 100}/>
            <rect x="176" y={(h - rows.length * 26) / 2 + i * 26 + 7} width="12" height="12" fill={r.color}/>
            <Txt x={196} y={(h - rows.length * 26) / 2 + i * 26 + 18} strong>{short(r.name, 10)}</Txt>
            <Txt x={Math.min(w, 330)} y={(h - rows.length * 26) / 2 + i * 26 + 18} end num>{pct1(r.value)}</Txt>
          </g>
        );
      })}
      <Txt x={80} y={h / 2 + 1} mid num strong>{c.compact(c.totalValueUSD)}</Txt>
      <Txt x={80} y={h / 2 + 17} mid>{c.t("widgets.positions", { count:biggest(c).length })}</Txt>
    </>}</Plot>
  );
}

function Sectors({ c, o }) {
  if (!c.info) return waitInfo(c);
  const rows = sectorWeights(biggest(c), c.quotes, c.info, o.funds).map(r => ({ key:r.key, value:r.weight,
    name:c.t(`widgets.s_${r.key}`, { defaultValue:r.key }), color:["fund", "unknown"].includes(r.key) ? "var(--cat-rest)" : undefined }));
  return <Bars rows={topRows(rows, o.count, c.t("widgets.rest"))} fmt={pct1} label={c.t("widgets.w_sectors")} nameW={112}/>;
}

const SPOT = { northAmerica:[154, 77], latinAmerica:[208, 172], europe:[317, 59], asia:[460, 89], africaMiddleEast:[335, 139], oceania:[508, 196] };
function WorldMap({ c, o }) {
  if (!c.info) return waitInfo(c);
  const { regions, funds, unknown } = regionWeights(biggest(c), c.quotes, c.info);
  const lines = [funds > 0 && c.t("widgets.fundsWorld", { weight:pct1(funds) }), unknown > 0.05 && c.t("widgets.noCountry", { weight:pct1(unknown) })].filter(Boolean);
  const country = k => c.t(`widgets.country_${k.replace(/ /g, "_")}`, { defaultValue:k });
  return (
    <Plot minW={300} minH={170} label={c.t("widgets.w_map")}>{(w, h) => {
      const list = regions.flatMap(r => r.countries).sort((a, b) => b.weight - a.weight);
      const notes = [lines.join(" · "), o.countries && list.slice(0, 5).map(k => `${country(k.key)} ${pct1(k.weight)}`).join(" · ")].filter(Boolean);
      const room = h - notes.length * 18, scale = Math.min(w / 560, room / 268), dx = (w - 560 * scale) / 2 - 20 * scale;
      return <>
        <path d={LAND} fill="var(--border)" transform={`translate(${dx},0) scale(${scale})`}/>
        {regions.map(r => {
          const [x, y] = SPOT[r.region].map((v, i) => v * scale + (i ? 0 : dx)), size = (6 + Math.sqrt(r.weight) * 3.4) * Math.min(1.2, scale);
          return (
            <g key={r.region} data-tip={r.countries.map(k => `${country(k.key)}: ${pct1(k.weight)}`).join("\n")}>
              <circle cx={x} cy={y} r={size} fill="var(--cat-1)" fillOpacity=".82" stroke="var(--surface)" strokeWidth="2"/>
              <Txt x={x} y={y + size + 13} mid strong className="i halo">{c.t(`widgets.r_${r.region}`)} {pct1(r.weight)}</Txt>
            </g>
          );
        })}
        {notes.map((n, i) => <Txt key={i} x={0} y={h - (notes.length - 1 - i) * 18 - 4}>{short(n, Math.floor(w / 6.2))}</Txt>)}
      </>;
    }}</Plot>
  );
}

function Currencies({ c, o }) {
  const all = currencyWeights(biggest(c), c.currencyOf);
  const rows = topRows(all.map(r => ({ key:r.key, name:r.key, value:r.weight })), 4, c.t("widgets.rest"))
    .map((r, i) => ({ ...r, color:r.color ?? `var(--cat-${i + 1})` }));
  // In the display currency's own terms only the others can fall
  const foreign = all.find(r => r.key !== c.currency);
  return (
    <Plot h={150} label={c.t("widgets.w_currencies")}>{w => {
      let x = 0;
      return <>
        {rows.map(r => {
          const len = w * r.value / 100, at = x, fits = len > 44; x += len;
          return (
            <g key={r.key} data-tip={`${r.name}: ${pct1(r.value)}`}>
              <rect x={at} y="26" width={Math.max(1, len - 2)} height="28" fill={r.color}/>
              {fits && <><Txt x={at} y={17} strong>{r.name}</Txt><Txt x={at} y={72} num>{pct1(r.value)}</Txt></>}
            </g>
          );
        })}
        <line x1="0" x2={w} y1="96" y2="96" stroke="var(--border-2)"/>
        <Txt x={0} y={120} strong>{foreign ? c.t("widgets.falls", { currency:foreign.key, percent:o.shock }) : c.t("widgets.noForeign", { currency:c.currency })}</Txt>
        {foreign && <Txt x={w} y={120} end num strong>{c.signed0(-c.totalValueUSD * foreign.weight / 100 * o.shock / 100)}</Txt>}
        {foreign && <Txt x={0} y={140}>{c.t("widgets.sharePart", { weight:pct1(foreign.weight) })}</Txt>}
      </>;
    }}</Plot>
  );
}

function Overlaps({ c, o }) {
  if (!c.info) return waitInfo(c);
  const rows = overlaps(biggest(c), c.quotes, c.info).slice(0, +o.count);
  if (!rows.length) return <Hint>{c.t("widgets.noOverlap")}</Hint>;
  const max = Math.max(...rows.map(r => r.weight));
  return (
    <Plot h={rows.length * 30 + 28} label={c.t("widgets.w_overlaps")}>{w => {
      const s = (w - 72 - 56) / max;
      return <>
        {rows.map((r, i) => (
          <g key={r.symbol} data-tip={`${r.name}\n${r.sources.map(q => `${q.symbol === r.symbol ? c.t("widgets.direct") : q.symbol}: ${pct1(q.weight)}`).join("\n")}`}>
            <Txt x={0} y={i * 30 + 19} strong>{short(r.symbol, 9)}</Txt>
            <rect x="72" y={i * 30 + 5} width={r.direct * s} height="18" fill="var(--cat-1)"/>
            <rect x={72 + r.direct * s + (r.direct ? 2 : 0)} y={i * 30 + 5} width={Math.max(3, r.viaFunds * s - 2)} height="18" fill="var(--cat-2)"/>
            <Txt x={72 + r.weight * s + 9} y={i * 30 + 19} num>{pct1(r.weight)}</Txt>
          </g>
        ))}
        <Key x={0} y={rows.length * 30 + 20} color="var(--cat-1)">{c.t("widgets.direct")}</Key>
        <Key x={110} y={rows.length * 30 + 20} color="var(--cat-2)">{c.t("widgets.viaFunds")}</Key>
      </>;
    }}</Plot>
  );
}

// ── What goes well, what does not ────────────────────────────────────────────
function results(c, p) {
  const s = c.series(p);
  if (!s) return null;
  return Object.entries(s.bySymbol).map(([symbol, r]) => ({ symbol, gain:r.gain, ret:r.ret }))
    .filter(r => Math.abs(r.gain) > 0.005 || biggest(c).some(n => n.symbol === r.symbol));
}
/** Best and worst n, in order, nothing twice */
const ends = (rows, n) => rows.length <= 2 * n ? rows : [...rows.slice(0, n), ...rows.slice(-n)];

function Movers({ c, o }) {
  const rows = results(c, o.span === "day" ? "Intraday" : o.span);
  if (!rows) return wait(c, c.failed);
  const key = o.unit === "money" ? "gain" : "ret";
  const list = ends(rows.map(r => ({ key:r.symbol, name:r.symbol, value:r[key] })).sort((a, b) => b.value - a.value), +o.count);
  return list.length ? <Diverging c={c} rows={list} fmt={o.unit === "money" ? c.signed0 : v => c.pct(v, 1)} label={c.t("widgets.w_movers")}/> : <Hint>{c.t("perf.noData")}</Hint>;
}

function Contribution({ c, o }) {
  const rows = results(c, o.period || c.period);
  if (!rows) return wait(c, c.failed);
  const list = [...rows].sort((a, b) => Math.abs(b.gain) - Math.abs(a.gain)).slice(0, +o.count)
    .map(r => ({ key:r.symbol, name:r.symbol, value:r.gain })).sort((a, b) => b.value - a.value);
  return list.length ? <Diverging c={c} rows={list} fmt={c.signed0} label={c.t("widgets.w_contribution")}/> : <Hint>{c.t("perf.noData")}</Hint>;
}

function Scatter({ c, o }) {
  const by = c.series(o.period || c.period)?.bySymbol;
  if (!by) return wait(c, c.failed);
  const dots = biggest(c).filter(n => by[n.symbol]).map(n => ({ symbol:n.symbol, weight:n.weight, ret:by[n.symbol].ret }));
  if (!dots.length) return <Hint>{c.t("perf.noData")}</Hint>;
  const hi = Math.max(5, ...dots.map(d => d.ret)), lo = Math.min(-5, ...dots.map(d => d.ret)), wide = Math.max(...dots.map(d => d.weight)) * 1.1;
  return (
    <Plot minH={170} label={c.t("widgets.w_scatter")}>{(w, h) => {
      const x = v => 46 + v / wide * (w - 60), y = v => 12 + (hi - v) / (hi - lo) * (h - 44), named = [];
      return <>
        {ticksFor(lo, hi, 3).map(v => <g key={v}>
          <line x1="46" x2={w} y1={y(v)} y2={y(v)} stroke={v === 0 ? "var(--fg-3)" : "var(--border-2)"}/><Txt x={40} y={y(v) + 4} end num>{v}%</Txt></g>)}
        <Txt x={w} y={h - 5} end>{c.t("widgets.shareAxis")}</Txt>
        {dots.map(d => {
          const px = x(d.weight), py = y(d.ret), right = px > w - 80;
          const free = named.length < 8 && named.every(([a, b]) => Math.abs(a - px) > 64 || Math.abs(b - py) > 15);
          if (free) named.push([px, py]);
          return (
            <g key={d.symbol} data-tip={`${c.nameOf(d.symbol)}\n${c.t("widgets.share")}: ${pct1(d.weight)}\n${c.t("summary.return")}: ${c.pct(d.ret, 1)}`} {...linkTo(c, d.symbol)}>
              <circle cx={px} cy={py} r="7" fill={gainColor(d.ret)} stroke="var(--surface)" strokeWidth="2"/>
              {free && <Txt x={right ? px - 11 : px + 11} y={py + 4} end={right} strong className="i halo">{d.symbol}</Txt>}
            </g>
          );
        })}
      </>;
    }}</Plot>
  );
}

function DayCalendar({ c, o }) {
  const from = c.monthsAgo(+o.months), days = (c.series("2Y")?.points ?? []).filter(p => p.dayRet != null && p.date >= from);
  if (!days.length) return c.history ? <Hint>{c.t("perf.noData")}</Hint> : wait(c, c.failed);
  const DAY = 864e5, monday = d => { const t = Date.parse(d); return t - (new Date(t).getUTCDay() + 6) % 7 * DAY; };
  const first = monday(days[0].date), weeks = Math.round((monday(days[days.length - 1].date) - first) / (7 * DAY)) + 1;
  const max = Math.max(1, Math.min(5, Math.max(...days.map(d => Math.abs(d.dayRet)))));
  return (
    <Plot minW={weeks * 9} minH={120} label={c.t("widgets.w_calendar")}>{(w, h) => {
      const s = w / weeks, r = Math.min((h - 20) / 5, 34);
      let month = "";
      return days.map(d => {
        const col = Math.round((monday(d.date) - first) / (7 * DAY)), row = (new Date(Date.parse(d.date)).getUTCDay() + 6) % 7;
        const m = d.date.slice(0, 7), label = m !== month && +m.slice(5) % 2 === 1 && col < weeks - 2; month = m;
        return row > 4 ? null : (
          <g key={d.date}>
            {label && <Txt x={col * s} y={12}>{c.fmtMonth(m, true)}</Txt>}
            <rect x={col * s} y={20 + row * r} width={s - 1.5} height={r - 1.5} fill={shade(d.dayRet, max)} data-tip={`${c.fmtDate(d.date)}\n${c.pct(d.dayRet)}`}/>
          </g>
        );
      });
    }}</Plot>
  );
}

function MonthReturns({ c, o }) {
  const months = c.months(+o.months);
  if (!months.length) return c.history ? <Hint>{c.t("perf.noData")}</Hint> : wait(c, c.failed);
  return (
    <Plot minW={260} minH={130} label={c.t("widgets.w_monthReturns")}>{(w, h) => {
      const cols = w / h > 3 ? Math.min(12, months.length) : months.length > 12 ? 6 : w > 520 ? 6 : 4;
      const a = w / cols, b = h / Math.ceil(months.length / cols);
      return months.map((m, i) => {
        const x = i % cols * a, y = Math.floor(i / cols) * b;
        return (
          <g key={m.month} data-tip={`${c.fmtMonth(m.month)}\n${c.pct(m.ret)}\n${c.signed0(m.gain)}`}>
            <rect x={x + 1} y={y + 1} width={a - 2} height={b - 2} fill={shade(m.ret, 10)}/>
            <Txt x={x + a / 2} y={y + b / 2 - (b > 34 ? 3 : -4)} mid strong>{c.fmtMonth(m.month, true)}{b <= 34 ? ` ${c.pct(m.ret, 0)}` : ""}</Txt>
            {b > 34 && <Txt x={x + a / 2} y={y + b / 2 + 13} mid num strong>{c.pct(m.ret, 1)}</Txt>}
          </g>
        );
      });
    }}</Plot>
  );
}

const World = ({ c, o }) => withFlows(c, o, points => {
  const world = rebaseSeries(c.history?.[c.WORLD], points.map(p => p.date));
  return (
    <TimePlot c={c} n={points.length} dates={points.map(p => p.date)} label={c.t("widgets.w_world")}
      tip={i => [c.fmtDate(points[i].date), `${c.t("overview.yourPortfolio")}: ${c.pct(points[i].ret)}`, world.length && `${c.t("overview.world")}: ${c.pct(world[i].ret)}`].filter(Boolean).join("\n")}
      draw={(x, right, h) => {
        const all = [0, ...points.map(p => p.ret), ...world.map(p => p.ret)], lo = Math.min(...all), hi = Math.max(...all), room = (hi - lo || 1) * .06;
        const y = v => 24 + (hi + room - v) / (hi - lo + 2 * room) * (h - 24);
        return <>
          <Axis ticks={ticksFor(lo - room, hi + room)} y={y} right={right} fmt={v => `${+v.toFixed(2)}%`}/>
          <Key x={0} y={12} color="var(--fg-1)">{c.t("overview.yourPortfolio")} {c.pct(points[points.length - 1].ret, 1)}</Key>
          {world.length > 0 && <Key x={160} y={12} color="var(--fg-3)">{c.t("overview.world")} {c.pct(world[world.length - 1].ret, 1)}</Key>}
          <path d={pathOf(world.map(p => p.ret), x, y)} fill="none" stroke="var(--fg-3)" strokeWidth="2" strokeDasharray="5 4"/>
          <path d={pathOf(points.map(p => p.ret), x, y)} fill="none" stroke="var(--fg-1)" strokeWidth="2" strokeLinejoin="round"/>
        </>;
      }}/>
  );
});

// ── Risk ─────────────────────────────────────────────────────────────────────
const Drawdown = ({ c, o }) => withFlows(c, o, points => {
  const d = drawdown(points), v = d.map(p => p.dd), low = Math.min(...v, -1), at = v.indexOf(Math.min(...v)), last = v.length - 1;
  return (
    <TimePlot c={c} n={v.length} dates={d.map(p => p.date)} label={c.t("widgets.w_drawdown")} padR={46}
      tip={i => `${c.fmtDate(d[i].date)}\n${c.t("widgets.belowPeak")}: ${c.pct(v[i], 1)}`}
      draw={(x, right, h) => {
        const y = q => 22 + q / low * (h - 30);
        return <>
          <Axis ticks={ticksFor(low, 0, 3)} y={y} right={right} fmt={q => `${q}%`}/>
          <Txt x={0} y={12}>{c.t("widgets.now")} <tspan className="n i">{c.pct(v[last], 1)}</tspan></Txt>
          <Txt x={right} y={12} end>{c.t("widgets.lowest")} <tspan className="n i">{c.pct(v[at], 1)}</tspan></Txt>
          <path d={`${pathOf(v, x, y)}L${right},${y(0)}L0,${y(0)}Z`} fill="var(--red)" opacity=".14"/>
          <path d={pathOf(v, x, y)} fill="none" stroke="var(--red)" strokeWidth="2" strokeLinejoin="round"/>
          <circle cx={x(at)} cy={y(v[at])} r="5" fill="var(--red)" stroke="var(--surface)" strokeWidth="2"/>
        </>;
      }}/>
  );
});

function Risk({ c, o }) {
  const shares = useMemo(() => c.history ? riskShares(Object.fromEntries(biggest(c).map(n => [n.symbol, n.weight])), c.history) : null, [c]);
  if (!shares) return c.history ? <Hint>{c.t("perf.noData")}</Hint> : wait(c, c.failed);
  const rows = biggest(c).filter(n => n.symbol in shares).map(n => ({ symbol:n.symbol, weight:n.weight, risk:shares[n.symbol] }))
    .sort((a, b) => b.risk - a.risk).slice(0, +o.count);
  const max = Math.max(...rows.flatMap(r => [r.weight, r.risk])) * 1.04, min = Math.min(0, ...rows.map(r => r.risk));
  return (
    <Plot h={rows.length * 27 + 28} label={c.t("widgets.w_risk")}>{w => {
      const x = v => 82 + (v - min) / (max - min) * (w - 92);
      return <>
        {rows.map((r, i) => {
          const y = i * 27 + 14;
          return (
            <g key={r.symbol} data-tip={`${c.nameOf(r.symbol)}\n${c.t("widgets.ofMoney")}: ${pct1(r.weight)}\n${c.t("widgets.ofRisk")}: ${r.risk.toFixed(1)}%`} {...linkTo(c, r.symbol)}>
              <rect x="0" y={y - 13} width={w} height="26" fill="transparent"/>
              <Txt x={0} y={y + 4} strong>{short(r.symbol, 10)}</Txt>
              <line x1={x(r.weight)} x2={x(r.risk)} y1={y} y2={y} stroke="var(--cat-rest)" strokeWidth="2"/>
              <circle cx={x(r.weight)} cy={y} r="6" fill="var(--cat-rest)" stroke="var(--surface)" strokeWidth="2"/>
              <circle cx={x(r.risk)} cy={y} r="6" fill="var(--cat-2)" stroke="var(--surface)" strokeWidth="2"/>
            </g>
          );
        })}
        <Key x={0} y={rows.length * 27 + 20} color="var(--cat-rest)">{c.t("widgets.ofMoney")}</Key>
        <Key x={140} y={rows.length * 27 + 20} color="var(--cat-2)">{c.t("widgets.ofRisk")}</Key>
      </>;
    }}</Plot>
  );
}

function YearRange({ c, o }) {
  if (!c.history) return wait(c, c.failed);
  const from = c.monthsAgo(12);
  const rows = biggest(c).flatMap(n => {
    const now = c.quotes[n.symbol]?.price, closes = (c.history[n.symbol] ?? []).filter(([d, p]) => d >= from && p > 0).map(([, p]) => p);
    if (!(now > 0) || closes.length < 2) return [];
    const lo = Math.min(now, ...closes), hi = Math.max(now, ...closes);
    return hi > lo ? [{ symbol:n.symbol, lo, hi, now, at:(now - lo) / (hi - lo) }] : [];
  });
  if (o.sort !== "weight") rows.sort((a, b) => o.sort === "low" ? a.at - b.at : b.at - a.at);
  const list = rows.slice(0, +o.count);
  if (!list.length) return <Hint>{c.t("perf.noData")}</Hint>;
  return (
    <Plot h={list.length * 27 + 24} label={c.t("widgets.w_yearRange")}>{w => <>
      {list.map((r, i) => {
        const y = i * 27 + 14, num = v => v.toLocaleString(c.locale, { maximumFractionDigits:2 });
        return (
          <g key={r.symbol} data-tip={`${c.nameOf(r.symbol)}\n${c.t("widgets.yearLow")}: ${num(r.lo)}\n${c.t("widgets.yearHigh")}: ${num(r.hi)}\n${c.t("widgets.now")}: ${num(r.now)}`} {...linkTo(c, r.symbol)}>
            <rect x="0" y={y - 13} width={w} height="26" fill="transparent"/>
            <Txt x={0} y={y + 4} strong>{short(r.symbol, 10)}</Txt>
            <line x1="84" x2={w - 8} y1={y} y2={y} stroke="var(--border)" strokeWidth="6"/>
            <circle cx={84 + (w - 92) * r.at} cy={y} r="7" fill="var(--fg-1)" stroke="var(--surface)" strokeWidth="2"/>
          </g>
        );
      })}
      <Txt x={84} y={list.length * 27 + 16}>{c.t("widgets.yearLow")}</Txt>
      <Txt x={w} y={list.length * 27 + 16} end>{c.t("widgets.yearHigh")}</Txt>
    </>}</Plot>
  );
}

// ── What comes next ──────────────────────────────────────────────────────────
function Attention({ c, o }) {
  const { t, dataCheck } = c;
  const found = useMemo(() => findAttention({ ...c, limit:+o.limit, tolerance:+o.tolerance }), [c, o.limit, o.tolerance]);
  // Data problems first: they make every other figure on the page wrong
  const items = [
    ...["duplicates", "uncovered", "noPrice", "noRate"].filter(k => dataCheck?.[k]?.length).map(k => ({
      key:k, warn:true, title:t(`overview.${k}`), text:dataCheck[k].join(", "), onClick:() => c.onNavigate("transactions") })),
    ...found.concentrated.map(n => ({ key:`c-${n.symbol}`, warn:true,
      title:t("overview.concentrated", { symbol:n.symbol, weight:Math.round(n.weight) }),
      text:t("overview.concentratedText", { limit:o.limit }), onClick:() => c.onOpen(n.symbol) })),
    ...(found.offTarget.length ? [{ key:"targets", warn:true, title:t("overview.offTarget", { count:found.offTarget.length }),
      text:found.offTarget.slice(0, 3).map(d => t(d.diff > 0 ? "overview.over" : "overview.under",
        { symbol:d.symbol, points:Math.abs(d.diff).toFixed(0) })).join(", "), onClick:() => c.onNavigate("rebalance") }] : []),
    ...(o.dividend && found.nextDividend ? [{ key:"div", title:t("overview.nextDividend", { symbol:found.nextDividend.symbol }),
      text:t(found.nextDividend.amountUSD != null ? "overview.nextDividendText" : "overview.nextDividendDate",
        { date:c.fmtDate(found.nextDividend.date), amount:c.money(found.nextDividend.amountUSD ?? 0) }), onClick:() => c.onNavigate("calendar") }] : []),
  ];
  return (
    <div className="ov-list">
      {dataCheck && !items.some(i => i.warn) && (
        <div style={{ display:"flex", gap:10, padding:"8px 12px", fontSize:12, color:"var(--fg-2)" }}>
          <CheckSquare size={16} color="var(--green)" style={{ flexShrink:0 }}/> {t("overview.allGood")}
        </div>
      )}
      {items.map(i => (
        <button key={i.key} className="overview-item" onClick={i.onClick}>
          {i.warn ? <AlertTriangle size={16} color="var(--yellow)" style={{ flexShrink:0, marginTop:1 }}/>
                  : <CalendarDays size={16} color="var(--fg-3)" style={{ flexShrink:0, marginTop:1 }}/>}
          <span style={{ minWidth:0 }}>
            <span style={{ display:"block", fontSize:12.5, color:"var(--fg-1)" }}>{i.title}</span>
            <span style={{ display:"block", marginTop:2, fontSize:11.5, lineHeight:1.4, color:"var(--fg-2)", overflowWrap:"anywhere" }}>{i.text}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

function Events({ c, o }) {
  const until = new Date(Date.now() + o.days * 864e5).toISOString().slice(0, 10), today = new Date().toISOString().slice(0, 10);
  const rows = biggest(c).flatMap(n => {
    const i = c.info?.[n.symbol], ex = i?.exDividendDate >= today ? i.exDividendDate : null, guess = c.dividends?.[n.symbol]?.nextExDate;
    return [
      o.kind !== "dividends" && i?.earningsDate && { date:i.earningsDate, symbol:n.symbol, text:c.t("widgets.earnings") },
      o.kind !== "earnings" && (ex || guess) && { date:ex ?? guess, symbol:n.symbol, text:c.t(ex ? "widgets.exDate" : "widgets.exDateGuess") },
    ].filter(e => e && e.date >= today && e.date <= until);
  }).sort((a, b) => a.date.localeCompare(b.date));
  if (!rows.length) return c.infoLoading ? waitInfo(c) : <Hint>{c.t("widgets.noEvents", { count:+o.days })}</Hint>;
  return (
    <div className="ov-list">{rows.map((r, k) => (
      <button key={k} className="ov-row" onClick={() => c.onOpen(r.symbol)}>
        <span className="num" style={{ color:"var(--fg-2)", width:58, flexShrink:0 }}>{c.fmtDate(r.date)}</span>
        <span>{r.symbol}</span><span className="end">{r.text}</span>
      </button>
    ))}</div>
  );
}

function News({ c, o }) {
  if (!c.info) return waitInfo(c);
  const seen = new Set(), rows = [];
  // Newest item of every position first, largest position on top, then the second ones
  for (let k = 0; k < +o.perSymbol; k++) for (const n of biggest(c)) {
    const list = [...(c.info[n.symbol]?.news ?? [])].sort((a, b) => (b.time ?? "").localeCompare(a.time ?? ""));
    const item = list.filter(x => !seen.has(x.link))[0];
    if (!item) continue;
    seen.add(item.link);
    rows.push({ ...item, symbol:n.symbol });
  }
  if (!rows.length) return <Hint>{c.t("detail.noNews")}</Hint>;
  return (
    <div className="ov-list">{rows.slice(0, 30).map(r => (
      <a key={r.link} className="ov-row news" href={r.link} target="_blank" rel="noopener noreferrer">
        <span className="num" style={{ width:74, flexShrink:0, color:"var(--fg-2)" }}>{r.symbol}</span>
        <span style={{ minWidth:0 }}>{r.title}</span>
        <span className="end">{[r.publisher, c.ago(r.time)].filter(Boolean).join(" · ")}</span>
      </a>
    ))}</div>
  );
}

function Dividends({ c, o }) {
  const months = useMemo(() => c.info && dividendMonths({ txs:c.txs, rates:c.rates, currencyOf:c.currencyOf, window:o.window,
    events:Object.fromEntries(Object.entries(c.info).map(([s, i]) => [s, i?.dividends ?? []])) }), [c, o.window]);
  if (!months) return waitInfo(c);
  const paid = months.reduce((s, m) => s + m.paid, 0), expected = months.reduce((s, m) => s + m.expected, 0);
  const max = Math.max(...months.map(m => m.paid + m.expected));
  if (!(max > 0)) return <Hint>{c.t("detail.noDivs")}</Hint>;
  return (
    <Plot minH={150} label={c.t("widgets.w_dividends")}>{(w, h) => {
      const s = w / 12, b = Math.min(26, s * .64), y = v => v / max * (h - 50);
      return <>
        <Txt x={0} y={12} strong>{[paid > 0 && c.t("widgets.paid", { amount:c.money0(paid) }), expected > 0 && c.t("widgets.expected", { amount:c.money0(expected) })].filter(Boolean).join(" · ")}</Txt>
        <line x1="0" x2={w} y1={h - 20} y2={h - 20} stroke="var(--border)"/>
        {months.map((m, i) => (
          <g key={m.month} data-tip={[c.fmtMonth(m.month), m.paid > 0 && c.t("widgets.paid", { amount:c.money0(m.paid) }), m.expected > 0 && c.t("widgets.expected", { amount:c.money0(m.expected) })].filter(Boolean).join("\n")}>
            <rect x={i * s} y="20" width={s} height={h - 40} fill="transparent"/>
            <rect x={i * s + (s - b) / 2} y={h - 20 - y(m.paid)} width={b} height={y(m.paid)} fill="var(--cat-3)"/>
            <rect x={i * s + (s - b) / 2} y={h - 20 - y(m.paid + m.expected)} width={b} height={y(m.expected)} fill="var(--cat-3)" opacity=".4"/>
            {(s > 32 || i % 2 === 0) && <Txt x={i * s + s / 2} y={h - 5} mid>{c.fmtMonth(m.month, true)}</Txt>}
          </g>
        ))}
      </>;
    }}</Plot>
  );
}

function Targets({ c, o }) {
  const weight = Object.fromEntries(biggest(c).map(n => [n.symbol, n.weight]));
  const wanted = Object.entries(c.targets ?? {}).filter(([, v]) => v?.tickerPct > 0);
  if (!wanted.length) return <Hint>{c.t("widgets.noTargets")} <button className="btn" onClick={() => c.onNavigate("rebalance")}>{c.t("widgets.setTargets")}</button></Hint>;
  const rows = [...new Set([...Object.keys(weight), ...wanted.map(([s]) => s)])]
    .map(symbol => ({ symbol, is:weight[symbol] ?? 0, goal:c.targets[symbol]?.tickerPct || 0 }))
    .sort((a, b) => o.sort === "diff" ? Math.abs(b.is - b.goal) - Math.abs(a.is - a.goal) : b.is - a.is).slice(0, +o.count);
  const max = Math.max(...rows.flatMap(r => [r.is, r.goal]));
  return (
    <Plot h={rows.length * 27 + 26} label={c.t("widgets.w_targets")}>{w => {
      const x = v => 82 + v / max * (w - 92);
      return <>
        {rows.map((r, i) => (
          <g key={r.symbol} data-tip={`${c.nameOf(r.symbol)}\n${c.t("widgets.is")}: ${pct1(r.is)}\n${c.t("widgets.goal")}: ${pct1(r.goal)}`} {...linkTo(c, r.symbol)}>
            <rect x="0" y={i * 27} width={w} height="26" fill="transparent"/>
            <Txt x={0} y={i * 27 + 18} strong>{short(r.symbol, 10)}</Txt>
            <rect x="82" y={i * 27 + 7} width={Math.max(1, x(r.is) - 82)} height="14" fill="var(--cat-1)"/>
            <line x1={x(r.goal)} x2={x(r.goal)} y1={i * 27 + 3} y2={i * 27 + 25} stroke="var(--fg-1)" strokeWidth="2.5"/>
          </g>
        ))}
        <Key x={0} y={rows.length * 27 + 19} color="var(--cat-1)">{c.t("widgets.is")}</Key>
        <Key x={80} y={rows.length * 27 + 19} color="var(--fg-1)">{c.t("widgets.goal")}</Key>
      </>;
    }}</Plot>
  );
}

function Analysts({ c, o }) {
  if (!c.info) return waitInfo(c);
  const rows = biggest(c).flatMap(n => {
    const goal = c.info[n.symbol]?.target, now = c.quotes[n.symbol]?.price;
    return goal > 0 && now > 0 ? [{ symbol:n.symbol, up:(goal / now - 1) * 100, count:c.info[n.symbol].targetCount }] : [];
  });
  if (o.sort === "upside") rows.sort((a, b) => b.up - a.up);
  const list = rows.slice(0, +o.count);
  if (!list.length) return <Hint>{c.t("detail.noAnalysts")}</Hint>;
  const max = Math.max(10, ...list.map(r => Math.abs(r.up))) * 1.05;
  return (
    <Plot h={list.length * 27 + 24} label={c.t("widgets.w_analysts")}>{w => {
      const x = v => 84 + (v + max) / (2 * max) * (w - 84 - 60);
      return <>
        <line x1={x(0)} x2={x(0)} y1="0" y2={list.length * 27} stroke="var(--fg-1)" strokeWidth="1.5"/>
        {list.map((r, i) => {
          const y = i * 27 + 14;
          return (
            <g key={r.symbol} data-tip={`${c.nameOf(r.symbol)}\n${c.t("widgets.toTarget")}: ${c.pct(r.up, 1)}${r.count ? `\n${c.t("widgets.opinions", { count:r.count })}` : ""}`} {...linkTo(c, r.symbol)}>
              <rect x="0" y={y - 13} width={w} height="26" fill="transparent"/>
              <Txt x={0} y={y + 4} strong>{short(r.symbol, 10)}</Txt>
              <line x1={x(0)} x2={x(r.up)} y1={y} y2={y} stroke="var(--cat-1)" strokeWidth="2"/>
              <circle cx={x(r.up)} cy={y} r="6" fill="var(--cat-1)" stroke="var(--surface)" strokeWidth="2"/>
              <Txt x={w} y={y + 4} end num>{c.pct(r.up, 0)}</Txt>
            </g>
          );
        })}
        <Txt x={x(0)} y={list.length * 27 + 16} mid>{c.t("widgets.priceNow")}</Txt>
      </>;
    }}</Plot>
  );
}

// ── Figures ──────────────────────────────────────────────────────────────────
function Total({ c, o }) {
  const day = c.series("Intraday"), year = c.series("YTD");
  return (
    <div style={{ padding:"2px 14px 10px", containerType:"inline-size" }}>
      <div className="num" style={{ fontSize:"clamp(20px, 12cqw, 40px)", lineHeight:1.15, color:"var(--fg-1)", whiteSpace:"nowrap" }}>{c.money(c.totalValueUSD)}</div>
      {o.day && <div style={{ marginTop:4, fontSize:12, color:"var(--fg-2)" }}>
        <span className="num" style={{ color:gainColor(day?.gain) }}>{day ? `${c.signed(day.gain)} (${c.pct(day.ret)})` : "—"}</span> {c.t("overview.lastDay")}</div>}
      {o.year && <div style={{ marginTop:2, fontSize:12, color:"var(--fg-2)" }}>
        <span className="num" style={{ color:gainColor(year?.ret) }}>{c.pct(year?.ret)}</span> {c.t("widgets.thisYear")}</div>}
    </div>
  );
}

function Kpis({ c }) {
  const ytd = c.series("YTD"), open = c.totalValueUSD - c.totalCostUSD;
  const vol = useMemo(() => c.history ? portfolioVolatility(Object.fromEntries(biggest(c).map(n => [n.symbol, n.valueUSD])), c.history) : null, [c]);
  return (
    <div className="ov-kpis">{[
      [c.t("overview.returnYear", { year:new Date().getFullYear() }), c.pct(ytd?.ret), gainColor(ytd?.ret), c.t("overview.returnNote")],
      [c.t("summary.netGl"), c.signed(open), gainColor(open), c.totalCostUSD > 0 ? c.pct(open / c.totalCostUSD * 100) : ""],
      [c.t("summary.realized"), c.signed(c.realizedUSD), gainColor(c.realizedUSD), c.t("overview.realizedNote")],
      [c.t("overview.volatility"), vol != null ? `${(vol * 100).toFixed(1)}%` : "—", "var(--fg-1)", c.t("overview.volatilityNote")],
    ].map(([label, value, color, note]) => (
      <div key={label}><div className="label" style={{ marginBottom:6 }}>{label}</div>
        <div className="num" style={{ fontSize:18, color }}>{value}</div><div style={{ marginTop:4, fontSize:11, color:"var(--fg-3)" }}>{note}</div></div>
    ))}</div>
  );
}

// ── Registry ─────────────────────────────────────────────────────────────────
// options: [key, default, choices]. No choices = on / off. Labels: widgets.o_<key>, widgets.c_<choice>;
// a choice without a label is shown as it is.
const PERIOD = ["period", "", ["", "1M", "6M", "YTD", "1Y", "2Y"]];
const ROWS = (def = "5") => ["count", def, ["3", "5", "8", "12"]];
export const WIDGETS = {
  total:        { view:Total,        size:[3, 2], options:[["day", true], ["year", true]] },
  attention:    { view:Attention,    size:[3, 3], options:[["limit", "20", ["10", "15", "20", "30"]], ["tolerance", "5", ["2", "5", "10"]], ["dividend", true]] },
  steps:        { view:Steps,        size:[6, 6], options:[PERIOD, ["labels", true]] },
  waterfall:    { view:Waterfall,    size:[3, 4], options:[PERIOD] },
  valueReturn:  { view:ValueReturn,  size:[4, 4], options:[PERIOD] },
  monthFlow:    { view:MonthFlow,    size:[4, 4], options:[["months", "12", ["6", "12", "24"]]] },
  buyDots:      { view:BuyDots,      size:[4, 4], options:[PERIOD, ["labels", true]] },
  moneyRiver:   { view:MoneyRiver,   size:[4, 4], options:[PERIOD] },
  world:        { view:World,        size:[6, 5], options:[PERIOD] },
  kpis:         { view:Kpis,         size:[12, 2], options:[] },
  heatmap:      { view:Heatmap,      size:[6, 4], options:[["color", "day", ["day", "period", "total"]], ["count", "all", ["10", "20", "all"]]] },
  ring:         { view:Ring,         size:[4, 4], options:[["count", "5", ["3", "4", "5"]]] },
  sectors:      { view:Sectors,      size:[3, 4], options:[["funds", true], ["count", "6", ["4", "6", "8", "all"]]] },
  map:          { view:WorldMap,     size:[6, 4], options:[["countries", true]] },
  currencies:   { view:Currencies,   size:[4, 4], options:[["shock", "10", ["5", "10", "20"]]] },
  overlaps:     { view:Overlaps,     size:[4, 4], options:[ROWS()] },
  movers:       { view:Movers,       size:[4, 4], options:[["span", "day", ["day", "1M", "YTD", "1Y"]], ["unit", "percent", ["percent", "money"]], ["count", "3", ["3", "5", "8"]]] },
  contribution: { view:Contribution, size:[3, 4], options:[PERIOD, ["count", "7", ["5", "7", "10", "15"]]] },
  scatter:      { view:Scatter,      size:[4, 4], options:[PERIOD] },
  calendar:     { view:DayCalendar,  size:[6, 4], options:[["months", "12", ["6", "12", "24"]]] },
  monthReturns: { view:MonthReturns, size:[4, 4], options:[["months", "12", ["6", "12", "24"]]] },
  drawdown:     { view:Drawdown,     size:[4, 4], options:[PERIOD] },
  risk:         { view:Risk,         size:[4, 4], options:[ROWS()] },
  yearRange:    { view:YearRange,    size:[4, 4], options:[["sort", "low", ["low", "high", "weight"]], ROWS()] },
  events:       { view:Events,       size:[3, 3], options:[["kind", "all", ["all", "earnings", "dividends"]], ["days", "60", ["30", "60", "90"]]] },
  news:         { view:News,         size:[12, 3], options:[["perSymbol", "2", ["1", "2", "3"]]] },
  dividends:    { view:Dividends,    size:[4, 4], options:[["window", "year", ["year", "next"]]] },
  targets:      { view:Targets,      size:[4, 4], options:[["sort", "weight", ["weight", "diff"]], ROWS()] },
  analysts:     { view:Analysts,     size:[4, 4], options:[["sort", "weight", ["weight", "upside"]], ROWS()] },
};
export const defaultsOf = id => Object.fromEntries(WIDGETS[id].options.map(([k, def]) => [k, def]));
