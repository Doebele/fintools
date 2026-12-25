// ════════════════════════════════════════════════════════════════════════════
// OVERVIEW — start page: what is it worth, how does it do against the world
// index, and is there anything to act on. Figures come from metrics.js only.
// ════════════════════════════════════════════════════════════════════════════
import { useState, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, CalendarDays, CheckSquare, Plus, FileUp } from "./icons.jsx";
import { periodSummary, portfolioVolatility, rebaseSeries, findAttention, CONCENTRATION_LIMIT } from "./metrics.js";

const T = {
  surface:"var(--surface)", border:"var(--border)", border2:"var(--border-2)",
  text1:"var(--fg-1)", text2:"var(--fg-2)", text3:"var(--fg-3)",
  green:"var(--green)", red:"var(--red)", yellow:"var(--yellow)", mono:"var(--font-mono)",
};
const WORLD = "URTH";                              // iShares MSCI World
const PERIODS = ["1M", "6M", "YTD", "1Y"];
const RANGE = "2y";                                // covers every period above, so switching needs no request
const HISTORY_TTL = 10 * 60_000;
const signColor = v => v == null ? T.text3 : v >= 0 ? T.green : T.red;

// Survives tab switches, so coming back to the overview is instant
let historyMem = null;   // { key, at, res }

function useYearHistory(symbolKey, fetchHistory) {
  const fresh = () => historyMem?.key === symbolKey && Date.now() - historyMem.at < HISTORY_TTL ? historyMem.res : null;
  const [state, setState] = useState(() => ({ res: fresh(), failed: false }));
  useEffect(() => {
    const known = fresh();
    setState({ res: known, failed: false });
    if (known || !symbolKey) return;
    let stale = false;
    fetchHistory([...new Set([...symbolKey.split(","), WORLD])], RANGE)
      .then(res => { historyMem = { key: symbolKey, at: Date.now(), res }; if (!stale) setState({ res, failed: false }); })
      .catch(() => { if (!stale) setState({ res: null, failed: true }); });
    return () => { stale = true; };
  }, [symbolKey]); // eslint-disable-line
  return state;
}

function useTargets(user) {
  const [targets, setTargets] = useState({});
  useEffect(() => {
    if (!user?.token) return;
    let stale = false;
    fetch(`/api/users/${user.id}/rebalance-targets`, { headers:{ Authorization:`Bearer ${user.token}` } })
      .then(r => r.ok ? r.json() : null)
      .then(d => { if (d?.targets && !stale) setTargets(d.targets); })
      .catch(() => {});
    return () => { stale = true; };
  }, [user?.id, user?.token]);
  return targets;
}

// ── Chart: portfolio against the world index, both in % since the period start ──
const PAD = { top:16, bottom:24, left:4, right:52 };

function ticksFor(lo, hi) {
  const raw = (hi - lo) / 4 || 1, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(6));
  return out;
}

function CompareChart({ points, world, fmtPct, fmtDate, names }) {
  const box = useRef(null);
  const [size, setSize] = useState({ w:0, h:0 });
  const [hover, setHover] = useState(null);
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.floor(e.contentRect.width), h: Math.floor(e.contentRect.height) }));
    ro.observe(box.current);
    return () => ro.disconnect();
  }, []);

  const { w, h } = size, n = points.length;
  const values = [...points, ...world].map(p => p.ret);
  const lo = Math.min(0, ...values), hi = Math.max(0, ...values), room = (hi - lo || 1) * 0.06;
  const x = i => PAD.left + (n > 1 ? i / (n - 1) : 0) * (w - PAD.left - PAD.right);
  const y = v => PAD.top + (hi + room - v) / (hi - lo + 2 * room) * (h - PAD.top - PAD.bottom);
  const path = s => s.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.ret).toFixed(1)}`).join("");
  const idx = hover != null && hover < n ? hover : n - 1;
  const onMove = e => {
    const r = box.current.getBoundingClientRect();
    const f = (e.clientX - r.left - PAD.left) / (w - PAD.left - PAD.right);
    setHover(Math.max(0, Math.min(n - 1, Math.round(f * (n - 1)))));
  };
  const onKey = e => {
    const d = { ArrowLeft:-1, ArrowRight:1 }[e.key];
    if (d) { e.preventDefault(); setHover(Math.max(0, Math.min(n - 1, idx + d))); }
  };
  const series = [
    { key:"portfolio", pts:points, color:T.text1, dash:undefined },
    ...(world.length ? [{ key:"world", pts:world, color:T.text3, dash:"5 4" }] : []),
  ];

  return (
    <div style={{ display:"flex", flexDirection:"column", flex:1, minHeight:0 }}>
      {/* The legend doubles as the readout for the day under the pointer */}
      <div style={{ display:"flex", flexWrap:"wrap", gap:"4px 20px", alignItems:"center", fontSize:12, color:T.text2 }}>
        {series.map(s => (
          <span key={s.key} style={{ display:"flex", alignItems:"center", gap:7 }}>
            <svg width="20" height="8" aria-hidden="true"><line x1="0" x2="20" y1="4" y2="4" stroke={s.color} strokeWidth="2" strokeDasharray={s.dash}/></svg>
            {names[s.key]} <span className="num" style={{ color:T.text1 }}>{fmtPct(s.pts[idx].ret)}</span>
          </span>
        ))}
        <span className="num" style={{ marginLeft:"auto", fontSize:11, color:T.text3 }}>{fmtDate(points[idx].date)}</span>
      </div>
      <div ref={box} tabIndex={0} role="img" onKeyDown={onKey} onBlur={() => setHover(null)}
        aria-label={series.map(s => `${names[s.key]} ${fmtPct(s.pts[n - 1].ret)}`).join(", ")}
        onPointerMove={onMove} onPointerLeave={() => setHover(null)}
        style={{ flex:1, minHeight:200, position:"relative", touchAction:"pan-y", marginTop:8 }}>
        {w > 0 && (
          <svg width={w} height={h} style={{ position:"absolute", inset:0, display:"block" }}>
            {ticksFor(lo - room, hi + room).map(v => (
              <g key={v}>
                <line x1={PAD.left} x2={w - PAD.right} y1={y(v)} y2={y(v)} stroke={v === 0 ? T.border : T.border2}/>
                <text x={w - PAD.right + 8} y={y(v) + 3} fontSize="10" fill={T.text3} fontFamily={T.mono}>{+v.toFixed(2)}%</text>
              </g>
            ))}
            {(w > 420 ? [0, 1/3, 2/3, 1] : [0, 1]).map(f => {
              const i = Math.round(f * (n - 1));
              return <text key={f} x={x(i)} y={h - 6} fontSize="10" fill={T.text3} fontFamily={T.mono}
                textAnchor={f === 0 ? "start" : f === 1 ? "end" : "middle"}>{fmtDate(points[i].date)}</text>;
            })}
            {[...series].reverse().map(s => (
              <path key={s.key} d={path(s.pts)} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" strokeDasharray={s.dash}/>
            ))}
            {hover != null && <line x1={x(idx)} x2={x(idx)} y1={PAD.top} y2={h - PAD.bottom} stroke={T.text3} strokeWidth="1"/>}
            {series.map(s => (
              <circle key={s.key} cx={x(idx)} cy={y(s.pts[idx].ret)} r="4" fill={s.color} stroke={T.surface} strokeWidth="2"/>
            ))}
          </svg>
        )}
      </div>
    </div>
  );
}

// ── Page ─────────────────────────────────────────────────────────────────────
export default function Overview({ user, nodes, activeTxs, quotes, rates, currency, dividends, dataCheck,
                                   totalValueUSD, totalCostUSD, realizedUSD, fetchHistory, currencyOf, fmtVal, fmtPct,
                                   onNavigate, onOpenSymbol, onAddTx, onImport, filtered }) {
  const { t, i18n } = useTranslation();
  const [period, setPeriod] = useState("YTD");
  const symbolKey = useMemo(() => [...new Set(activeTxs.map(tx => tx.symbol))].sort().join(","), [activeTxs]);
  const { res, failed } = useYearHistory(symbolKey, fetchHistory);
  const targets = useTargets(user);

  const locale = i18n.language?.startsWith("de") ? "de-CH" : "en-GB";
  const fmtDate = d => new Date(`${d}T00:00:00Z`).toLocaleDateString(locale, { day:"2-digit", month:"2-digit", year:"2-digit", timeZone:"UTC" });
  const money  = v => fmtVal(v, currency, rates);
  const signed = v => `${v >= 0 ? "+" : "−"}${money(Math.abs(v))}`;

  const args = { txs:activeTxs, quotes, rates, history:res?.results, currencyOf:currencyOf(res?.currencies) };
  const deps = [activeTxs, quotes, rates, res];
  const today   = useMemo(() => periodSummary({ ...args, period:"Intraday" }), deps); // eslint-disable-line
  const ytd     = useMemo(() => periodSummary({ ...args, period:"YTD" }), deps);      // eslint-disable-line
  const summary = useMemo(() => periodSummary({ ...args, period }), [...deps, period]); // eslint-disable-line
  const points  = summary?.points ?? [];
  const world   = useMemo(() => rebaseSeries(res?.results?.[WORLD], points.map(p => p.date)), [res, summary]); // eslint-disable-line
  const volatility = useMemo(() => res ? portfolioVolatility(Object.fromEntries(nodes.map(n => [n.symbol, n.valueUSD])), res.results) : null,
    [nodes, res]);
  const found = useMemo(() => findAttention({ nodes, targets, dividends, quotes, rates }), [nodes, targets, dividends, quotes, rates]);

  // Portfolios are unticked in the rail: nothing is missing, it is only hidden
  if (!activeTxs.length && filtered) return (
    <div style={{ height:"100%", display:"grid", placeItems:"center", fontSize:13, color:T.text2 }}>{t("empty.noTransactionsSelected")}</div>
  );
  if (!activeTxs.length) return (
    <div style={{ height:"100%", display:"grid", placeItems:"center", padding:24 }}>
      <div style={{ textAlign:"center", maxWidth:380 }}>
        <div style={{ fontSize:20, color:T.text1, marginBottom:8 }}>{t("overview.emptyTitle")}</div>
        <div style={{ fontSize:13, lineHeight:1.5, color:T.text2, marginBottom:20 }}>{t("overview.emptyText")}</div>
        <div className="btn-row" style={{ justifyContent:"center" }}>
          <button className="btn primary" onClick={onAddTx}><Plus size={14}/> {t("rail.addTransaction")}</button>
          <button className="btn" onClick={onImport}><FileUp size={14}/> {t("rail.importExport")}</button>
        </div>
      </div>
    </div>
  );

  // Data problems first: they make every other figure on the page wrong
  const items = [
    ...["duplicates", "uncovered", "noPrice", "noRate"].filter(k => dataCheck?.[k]?.length).map(k => ({
      key:k, warn:true, title:t(`overview.${k}`), text:dataCheck[k].join(", "), onClick:() => onNavigate("transactions") })),
    ...found.concentrated.map(c => ({ key:`c-${c.symbol}`, warn:true,
      title:t("overview.concentrated", { symbol:c.symbol, weight:Math.round(c.weight) }),
      text:t("overview.concentratedText", { limit:CONCENTRATION_LIMIT }), onClick:() => onOpenSymbol(c.symbol) })),
    ...(found.offTarget.length ? [{ key:"targets", warn:true, title:t("overview.offTarget", { count:found.offTarget.length }),
      text:found.offTarget.slice(0, 3).map(d => t(d.diff > 0 ? "overview.over" : "overview.under",
        { symbol:d.symbol, points:Math.abs(d.diff).toFixed(0) })).join(", "), onClick:() => onNavigate("rebalance") }] : []),
    ...(found.nextDividend ? [{ key:"div", title:t("overview.nextDividend", { symbol:found.nextDividend.symbol }),
      text:t(found.nextDividend.amountUSD != null ? "overview.nextDividendText" : "overview.nextDividendDate",
        { date:fmtDate(found.nextDividend.date), amount:money(found.nextDividend.amountUSD ?? 0) }), onClick:() => onNavigate("calendar") }] : []),
  ];
  const nothingToDo = dataCheck && !items.some(i => i.warn);

  const openGain = totalValueUSD - totalCostUSD;
  const kpis = [
    [t("overview.returnYear", { year:new Date().getFullYear() }), fmtPct(ytd?.ret), signColor(ytd?.ret), t("overview.returnNote")],
    [t("summary.netGl"), signed(openGain), signColor(openGain), totalCostUSD > 0 ? fmtPct(openGain / totalCostUSD * 100) : ""],
    [t("summary.realized"), signed(realizedUSD), signColor(realizedUSD), t("overview.realizedNote")],
    [t("overview.volatility"), volatility != null ? `${(volatility * 100).toFixed(1)}%` : "—", T.text1, t("overview.volatilityNote")],
  ];

  return (
    <div className="overview">
      <section className="overview-main">
        <div style={{ display:"flex", flexWrap:"wrap", gap:"12px 24px", alignItems:"flex-end", marginBottom:20 }}>
          <div>
            <div className="label" style={{ marginBottom:6 }}>{t("summary.totalValue")}</div>
            <div className="num" style={{ fontSize:"clamp(26px, 4vw, 40px)", lineHeight:1.1, color:T.text1 }}>{money(totalValueUSD)}</div>
            <div className="num" style={{ marginTop:6, fontSize:13, color:signColor(today?.gain) }}>
              {today ? `${signed(today.gain)} (${fmtPct(today.ret)})` : "—"} <span style={{ color:T.text3, fontFamily:"var(--font-sans)" }}>{t("overview.lastDay")}</span>
            </div>
          </div>
          <div className="rail-density-row" style={{ marginLeft:"auto" }}>
            {PERIODS.map(p => (
              <button key={p} aria-pressed={period === p} onClick={() => setPeriod(p)}
                className={"rail-density-btn" + (period === p ? " active" : "")} style={{ padding:"5px 12px" }}>
                {t(`overview.period${p}`)}
              </button>
            ))}
          </div>
        </div>
        {points.length > 1
          ? <CompareChart points={points} world={world} fmtPct={fmtPct} fmtDate={fmtDate}
              names={{ portfolio:t("overview.yourPortfolio"), world:t("overview.world") }}/>
          : <div style={{ flex:1, minHeight:200, display:"grid", placeItems:"center", fontSize:12, color:T.text3 }}>
              {failed ? t("overview.historyFailed") : res ? t("perf.noData") : t("perf.loading")}
            </div>}
      </section>

      <section className="overview-side">
        <div className="label" style={{ padding:"20px 20px 10px" }}>{t("overview.attention")}</div>
        {nothingToDo && (
          <div style={{ display:"flex", gap:10, padding:"10px 20px 14px", fontSize:13, color:T.text2 }}>
            <CheckSquare size={16} color={T.green} style={{ flexShrink:0 }}/> {t("overview.allGood")}
          </div>
        )}
        {items.map(i => (
          <button key={i.key} className="overview-item" onClick={i.onClick}>
            {i.warn ? <AlertTriangle size={16} color={T.yellow} style={{ flexShrink:0, marginTop:1 }}/>
                    : <CalendarDays size={16} color={T.text3} style={{ flexShrink:0, marginTop:1 }}/>}
            <span style={{ minWidth:0 }}>
              <span style={{ display:"block", fontSize:13, color:T.text1 }}>{i.title}</span>
              <span style={{ display:"block", marginTop:3, fontSize:12, lineHeight:1.4, color:T.text2, overflowWrap:"anywhere" }}>{i.text}</span>
            </span>
          </button>
        ))}
      </section>

      <section className="overview-kpis">
        {kpis.map(([label, value, color, note]) => (
          <div key={label}>
            <div className="label" style={{ marginBottom:8 }}>{label}</div>
            <div className="num" style={{ fontSize:20, color }}>{value}</div>
            <div style={{ marginTop:5, fontSize:11, color:T.text3 }}>{note}</div>
          </div>
        ))}
      </section>
    </div>
  );
}
