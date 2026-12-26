// ════════════════════════════════════════════════════════════════════════════
// OVERVIEW — start page: widgets on a grid that the user switches on and off, moves,
// resizes and sets up. Arrangements are saved as views. The widgets themselves and
// their options are in overviewWidgets.jsx, figures come from metrics.js only.
// ════════════════════════════════════════════════════════════════════════════
import { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import ReactGridLayout, { verticalCompactor } from "react-grid-layout";
import { createScaledStrategy, transformStrategy } from "react-grid-layout/core";
import "react-grid-layout/css/styles.css";
import { Plus, FileUp, X, Settings, RefreshCw, Pencil } from "./icons.jsx";
import { periodSummary, periodStart, moneyFlows, monthlyStats, heldOn } from "./metrics.js";
import { WIDGETS, defaultsOf } from "./overviewWidgets.jsx";

const WORLD = "URTH";                              // iShares MSCI World
const PERIODS = ["1M", "6M", "YTD", "1Y"];
const RANGE = "2y";                                // covers every period, so switching needs no request
const HISTORY_TTL = 10 * 60_000;
const COLS = 12, ROW_H = 66;

// ── Data ─────────────────────────────────────────────────────────────────────
// Both survive tab switches, so coming back to the overview is instant
let historyMem = null;   // { key, at, res }
let infoMem    = null;   // { key, at, res }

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

/** Sector, country, dates, news, … of the held positions. Slow symbols arrive with a later round. */
function useInstruments(symbolKey) {
  const fresh = () => infoMem?.key === symbolKey && Date.now() - infoMem.at < HISTORY_TTL ? infoMem.res : null;
  const [state, setState] = useState(() => ({ info: fresh(), loading: !fresh() }));
  useEffect(() => {
    const known = fresh();
    setState({ info: known, loading: !known && !!symbolKey });
    if (known || !symbolKey) return;
    let stale = false;
    (async () => {
      let open = symbolKey.split(","), info = {};
      for (let round = 0; open.length && round < 6 && !stale; round++) {
        const r = await fetch("/api/instruments/summary", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({ symbols:open }) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        info = { ...info, ...d.results };
        open = d.pending ?? [];
        if (!stale) setState({ info, loading: open.length > 0 });
      }
      if (!open.length) infoMem = { key: symbolKey, at: Date.now(), res: info };
    })().catch(() => {}).finally(() => { if (!stale) setState(s => ({ ...s, loading: false })); });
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

// ── Views ────────────────────────────────────────────────────────────────────
const at = (i, x, y, w, h) => ({ i, x, y, w, h });
const TOP = [at("total", 0, 0, 3, 2), at("steps", 3, 0, 6, 6), at("attention", 9, 0, 3, 3), at("waterfall", 0, 2, 3, 4), at("events", 9, 3, 3, 3),
  at("heatmap", 0, 6, 6, 4), at("sectors", 6, 6, 3, 4), at("contribution", 9, 6, 3, 4), at("news", 0, 10, 12, 3)];
const PRESETS = {
  full: { layout: [...TOP,
    at("ring", 0, 13, 4, 4), at("overlaps", 4, 13, 4, 4), at("currencies", 8, 13, 4, 4),
    at("map", 0, 17, 6, 4), at("movers", 6, 17, 4, 4),
    at("scatter", 0, 21, 4, 4), at("monthReturns", 4, 21, 4, 4), at("drawdown", 8, 21, 4, 4),
    at("calendar", 0, 25, 6, 4), at("risk", 6, 25, 4, 4),
    at("yearRange", 0, 29, 4, 4), at("dividends", 4, 29, 4, 4), at("targets", 8, 29, 4, 4),
    at("analysts", 0, 33, 4, 4), at("buyDots", 4, 33, 4, 4), at("moneyRiver", 8, 33, 4, 4),
    at("valueReturn", 0, 37, 4, 4), at("monthFlow", 4, 37, 4, 4)] },
  brief: { layout: TOP },
};
const DEFAULT_KEY = "preset:full";

/** Only known widgets and options, whatever an older or newer version has saved */
function cleanView(v) {
  const seen = new Set();
  const layout = (v?.layout ?? []).filter(it => WIDGETS[it.i] && !seen.has(it.i) && seen.add(it.i)).map(({ i, x, y, w, h }) => ({ i, x, y, w, h }));
  const opts = {};
  for (const { i } of layout) {
    const own = v?.opts?.[i] ?? {}, kept = {};
    if (own.title) kept.title = String(own.title).slice(0, 60);
    for (const [k, def, choices] of WIDGETS[i].options)
      if (k in own && own[k] !== def && (choices ? choices.includes(own[k]) : typeof own[k] === "boolean")) kept[k] = own[k];
    if (Object.keys(kept).length) opts[i] = kept;
  }
  return { layout, opts, period: PERIODS.includes(v?.period) ? v.period : "YTD" };
}
const signature = v => {
  const c = cleanView(v), byName = (a, b) => a[0].localeCompare(b[0]);
  return JSON.stringify([c.period, c.layout.map(l => [l.i, l.x, l.y, l.w, l.h]).sort(byName),
    Object.entries(c.opts).map(([i, o]) => [i, Object.entries(o).sort(byName)]).sort(byName)]);
};

// Saved per user on the server, with a copy in the browser for a quick start.
// Shape { views: { name: view }, presets: { full | brief: view }, active: "preset:x" | name, current: view }
// view = { layout: [{ i, x, y, w, h }], opts: { widgetId: { title, … } }, period }. `presets` holds edits of the built-in views.
function useOverviewViews(user) {
  const key = `pp-overview-${user?.id ?? "local"}`, url = `/api/users/${user?.id}/overview-views`;
  const read = () => { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; } };
  const [state, setState] = useState(read);
  const synced = useRef(null);      // what the server holds; null = not read yet, so nothing may be written
  const touched = useRef(false);    // changed before the server copy arrived: the change wins
  useEffect(() => {
    synced.current = null; touched.current = false;
    if (!user?.token) return;
    let stale = false;
    fetch(url, { headers:{ Authorization:`Bearer ${user.token}` } })
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(d => {
        if (stale) return;
        synced.current = JSON.stringify(d);
        if (touched.current) setState(s => ({ ...d, ...s, views:{ ...d.views, ...s.views } }));
        else if (Object.keys(d).length) setState(d);
      }).catch(() => {});
    return () => { stale = true; };
  }, [user?.id, user?.token]); // eslint-disable-line
  useEffect(() => {
    const body = JSON.stringify(state);
    try { localStorage.setItem(key, body); } catch {}
    if (synced.current == null || synced.current === body || !user?.token) return;
    const id = setTimeout(() => {
      fetch(url, { method:"PUT", keepalive:true, headers:{ "Content-Type":"application/json", Authorization:`Bearer ${user.token}` }, body })
        .then(r => { if (r.ok) synced.current = body; }).catch(() => {});
    }, 600);
    return () => clearTimeout(id);
  }, [state]); // eslint-disable-line
  return [state, f => { touched.current = true; setState(f); }];
}

/** 12 columns on the desktop. Narrower screens get the same widgets in the same order, packed into 6 or 1. */
function fitLayout(layout, cols) {
  if (cols === COLS) return layout;
  let x = 0, y = 0, rowH = 0;
  return [...layout].sort((a, b) => a.y - b.y || a.x - b.x).map(it => {
    const w = cols === 1 ? 1 : it.w > 4 ? 6 : 3;
    if (x + w > cols) { x = 0; y += rowH; rowH = 0; }
    const placed = { ...it, x, y, w };
    x += w; rowH = Math.max(rowH, it.h);
    return placed;
  });
}

// ── Menus ────────────────────────────────────────────────────────────────────
function WidgetSettings({ id, own, right, onChange, onReset, onClose }) {
  const { t } = useTranslation();
  const o = { ...defaultsOf(id), ...own };
  return (
    <div className="overlay-card ov-settings detail-nodrag" role="dialog" aria-label={t("widgets.settingsOf", { name:t(`widgets.w_${id}`) })}
      style={{ [right ? "right" : "left"]:6 }} onClick={e => e.stopPropagation()}
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <p>{t(`widgets.d_${id}`)}</p>
      <label><span>{t("widgets.o_title")}</span>
        <input className="field" autoFocus value={own?.title ?? ""} maxLength={60} placeholder={t(`widgets.w_${id}`)} onChange={e => onChange({ title:e.target.value })}/></label>
      {WIDGETS[id].options.map(([k, , choices]) => choices ? (
        <label key={k}><span>{t(`widgets.o_${k}`)}</span>
          <select className="field" value={o[k]} onChange={e => onChange({ [k]:e.target.value })}>
            {choices.map(v => <option key={v} value={v}>{t(`widgets.c_${v || "toolbar"}`, { defaultValue:v })}{["shock", "limit"].includes(k) ? " %" : ""}</option>)}
          </select></label>
      ) : (
        <label key={k} className="check"><input type="checkbox" checked={o[k]} onChange={e => onChange({ [k]:e.target.checked })}/><span>{t(`widgets.o_${k}`)}</span></label>
      ))}
      <div className="btn-row" style={{ justifyContent:"flex-end" }}>
        <button className="btn" disabled={!own || !Object.keys(own).length} onClick={onReset}>{t("widgets.reset")}</button>
        <button className="btn primary" onClick={onClose}>{t("widgets.done")}</button>
      </div>
    </div>
  );
}

function ViewsMenu({ state, active, onSelect, onSave, onRename, onDelete, onResetPreset, label, close }) {
  const { t } = useTranslation();
  const [name, setName] = useState(""), [renaming, setRenaming] = useState(null);
  const views = Object.keys(state.views ?? {});
  const save = () => { if (name.trim()) { onSave(name.trim()); close(); } };
  return (
    <div className="overlay-card ov-menu" style={{ width:270 }}>
      <div className="label" style={{ padding:"6px 12px 4px" }}>{t("detail.presets")}</div>
      {Object.keys(PRESETS).map(k => (
        <div key={k} style={{ display:"flex" }}>
          <button className="menu-row" onClick={() => { onSelect(`preset:${k}`); close(); }} style={{ fontWeight: active === `preset:${k}` ? 600 : 400 }}>
            {label(`preset:${k}`)}{state.presets?.[k] && <span style={{ fontSize:10, color:"var(--fg-3)" }}>{t("detail.edited")}</span>}</button>
          {state.presets?.[k] && <button className="menu-row icon" title={t("detail.resetPreset")} aria-label={t("detail.resetPreset")} onClick={() => onResetPreset(k)}><RefreshCw size={12}/></button>}
        </div>
      ))}
      {views.length > 0 && <div className="label" style={{ padding:"10px 12px 4px" }}>{t("detail.ownViews")}</div>}
      {views.map(n => renaming === n ? (
        <input key={n} className="field" autoFocus defaultValue={n} maxLength={40} aria-label={t("detail.rename")} style={{ margin:"2px 12px", width:"calc(100% - 24px)" }}
          onKeyDown={e => { if (e.key === "Enter") e.target.blur(); if (e.key === "Escape") { e.target.value = n; e.target.blur(); } }}
          onBlur={e => { onRename(n, e.target.value.trim()); setRenaming(null); }}/>
      ) : (
        <div key={n} style={{ display:"flex" }}>
          <button className="menu-row" onClick={() => { onSelect(n); close(); }} style={{ fontWeight: active === n ? 600 : 400, overflowWrap:"anywhere" }}>{n}</button>
          <button className="menu-row icon" title={t("detail.rename")} aria-label={`${t("detail.rename")}: ${n}`} onClick={() => setRenaming(n)}><Pencil size={12}/></button>
          <button className="menu-row icon danger" title={t("detail.delete")} aria-label={`${t("detail.delete")}: ${n}`} onClick={() => onDelete(n)}><X size={12}/></button>
        </div>
      ))}
      <div style={{ display:"flex", padding:"8px 12px 6px", borderTop:"1px solid var(--border-2)", marginTop:6 }}>
        <input className="field" placeholder={t("detail.saveAsPh")} aria-label={t("detail.saveAsPh")} value={name} maxLength={40} style={{ flex:1, minWidth:0 }}
          onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === "Enter") save(); }}/>
        <button className="btn primary" onClick={save} disabled={!name.trim()} style={{ marginLeft:-1 }}>{t("detail.save")}</button>
      </div>
    </div>
  );
}

// ── Page ─────────────────────────────────────────────────────────────────────
export default function Overview({ user, nodes, activeTxs, quotes, rates, currency, dividends, dataCheck,
                                   totalValueUSD, totalCostUSD, realizedUSD, fetchHistory, currencyOf, fmtVal, fmtPct,
                                   onNavigate, onOpenSymbol, onAddTx, onImport, filtered }) {
  const { t, i18n } = useTranslation();
  const symbolKey = useMemo(() => [...new Set(activeTxs.map(tx => tx.symbol))].sort().join(","), [activeTxs]);
  const heldKey   = useMemo(() => [...new Set(nodes.map(n => n.symbol))].sort().join(","), [nodes]);
  const { res, failed } = useYearHistory(symbolKey, fetchHistory);
  const { info, loading: infoLoading } = useInstruments(heldKey);
  const targets = useTargets(user);

  // ── Views ──
  const [vs, setVs] = useOverviewViews(user);
  const stored  = key => key?.startsWith("preset:") ? vs.presets?.[key.slice(7)] ?? PRESETS[key.slice(7)] : vs.views?.[key];
  const active  = stored(vs.active) ? vs.active : DEFAULT_KEY;
  const view    = useMemo(() => cleanView(vs.current ?? stored(active)), [vs, active]); // eslint-disable-line
  const changed = signature(view) !== signature(stored(active));
  const setView = f => setVs(s => ({ ...s, active, current: cleanView(f(cleanView(s.current ?? stored(active)))) }));
  const select  = key => setVs(s => ({ ...s, active: key, current: cleanView(stored(key)) }));
  const saveAs  = name => setVs(s => ({ ...s, views:{ ...s.views, [name]: view }, active: name, current: view }));
  const saveActive = () => setVs(s => active.startsWith("preset:")
    ? { ...s, presets:{ ...s.presets, [active.slice(7)]: view } } : { ...s, views:{ ...s.views, [active]: view } });
  const resetPreset = k => setVs(s => {
    const { [k]: _, ...presets } = s.presets ?? {};
    return { ...s, presets, ...(active === `preset:${k}` ? { current: cleanView(PRESETS[k]) } : {}) };
  });
  const deleteView = name => setVs(s => {
    const { [name]: _, ...views } = s.views ?? {};
    return { ...s, views, ...(active === name ? { active: DEFAULT_KEY, current: cleanView(s.presets?.full ?? PRESETS.full) } : {}) };
  });
  const renameView = (from, to) => {
    if (!to || to === from || to.startsWith("preset:") || vs.views?.[to]) return;
    setVs(s => ({ ...s, active: s.active === from ? to : s.active, views: Object.fromEntries(Object.entries(s.views ?? {}).map(([k, v]) => [k === from ? to : k, v])) }));
  };
  const viewLabel = key => key.startsWith("preset:") ? t(`widgets.view_${key.slice(7)}`) : key;
  const setLayout = f => setView(v => ({ ...v, layout: f(v.layout) }));
  const toggle = id => setLayout(l => l.some(it => it.i === id) ? l.filter(it => it.i !== id)
    : [...l, at(id, 0, l.reduce((m, it) => Math.max(m, it.y + it.h), 0), ...WIDGETS[id].size)]);
  const setOpts = (id, patch) => setView(v => ({ ...v, opts:{ ...v.opts, [id]: patch ? { ...v.opts[id], ...patch } : {} } }));

  // ── Menus close on a click elsewhere and on Esc ──
  const [menu, setMenu] = useState(null);     // "views" | "widgets" | widget id
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null), onKey = e => { if (e.key === "Escape") close(); };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("click", close); window.removeEventListener("keydown", onKey); };
  }, [menu]);
  const flip = id => e => { e.stopPropagation(); setMenu(m => m === id ? null : id); };

  // ── Grid ──
  const [gridEl, setGridEl] = useState(null);
  const [gridW, setGridW] = useState(0);
  useEffect(() => {
    if (!gridEl) return;
    const ro = new ResizeObserver(([e]) => setGridW(Math.floor(e.contentRect.width)));
    ro.observe(gridEl);
    return () => ro.disconnect();
  }, [gridEl]);
  const cols = gridW < 560 ? 1 : gridW < 900 ? 6 : COLS, wide = cols === COLS;
  const zoom = document.body.getAttribute("data-mode") === "comfort" ? 1.18 : 1;
  const strategy = useMemo(() => zoom !== 1 ? createScaledStrategy(zoom) : transformStrategy, [zoom]);
  const layout = useMemo(() => fitLayout(view.layout, cols), [view.layout, cols]);

  // ── Tooltip: one for all widgets, moved without a render ──
  const tipEl = useRef(null);
  const tip = useMemo(() => ({
    show(e, text) {
      const el = tipEl.current;
      if (!el) return;
      const z = parseFloat(getComputedStyle(document.body).zoom) || 1, vw = window.innerWidth / z, px = e.clientX / z, py = e.clientY / z;
      el.textContent = text; el.style.display = "block";
      el.style.left = `${Math.max(8, Math.min(vw - el.offsetWidth - 8, px + 14))}px`;
      el.style.top  = `${py - el.offsetHeight - 12 > 8 ? py - el.offsetHeight - 12 : py + 18}px`;
    },
    hide() { if (tipEl.current) tipEl.current.style.display = "none"; },
  }), []);
  const onPointer = e => { const hit = e.target.closest?.("[data-tip]"); hit ? tip.show(e, hit.getAttribute("data-tip")) : tip.hide(); };

  // ── Everything the widgets need ──
  const c = useMemo(() => {
    const locale = i18n.language?.startsWith("de") ? "de-CH" : "en-GB", rate = rates[currency] ?? 1;
    const sym = fmtVal(0, currency, { [currency]: 1 }).replace(/[\d.,\s]+$/, "");
    const plain = v => `${sym}${Math.abs(Math.round(v * rate)).toLocaleString("en-US")}`;
    const day = (iso, f) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(locale, { ...f, timeZone:"UTC" });
    const money = v => fmtVal(v, currency, rates);
    const args = { txs:activeTxs, quotes, rates, history:res?.results, currencyOf:currencyOf(res?.currencies) };
    const memo = f => { const m = new Map(); return k => { if (!m.has(k)) m.set(k, f(k)); return m.get(k); }; };
    const series = memo(p => periodSummary({ ...args, period:p }));
    const held   = memo(p => heldOn(activeTxs, periodStart(p)));
    const months = memo(() => monthlyStats(series("2Y")?.points ?? [], held("2Y")));
    const names  = Object.fromEntries(activeTxs.map(tx => [tx.symbol, tx.name]));
    return {
      t, locale, tip, WORLD, nodes, txs:activeTxs, quotes, rates, rate, currency, dividends, targets, dataCheck, info, infoLoading, failed,
      totalValueUSD, totalCostUSD, realizedUSD, history:res?.results, period:view.period, currencyOf:args.currencyOf, series,
      flows: memo(p => moneyFlows(series(p)?.points, held(p))),
      months: n => months("all").slice(-n),
      monthsAgo: n => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 10); },
      nameOf: s => quotes[s]?.shortName ?? info?.[s]?.name ?? names[s] ?? s,
      money, signed: v => `${v >= 0 ? "+" : "−"}${money(Math.abs(v))}`,
      money0: v => `${Math.round(v * rate) < 0 ? "−" : ""}${plain(v)}`, signed0: v => `${v >= 0 ? "+" : "−"}${plain(v)}`,
      pct: (v, dec) => fmtPct(v, dec),
      compact: v => { const a = Math.abs(v * rate), s = v < 0 ? "−" : ""; return `${s}${sym}${a >= 1e6 ? `${+(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `${+(a / 1e3).toFixed(1)}K` : +a.toFixed(0)}`; },
      fmtDate: iso => day(iso, { day:"2-digit", month:"2-digit", year:"2-digit" }),
      fmtMonth: (m, brief) => day(`${m}-01`, brief ? { month:"short" } : { month:"long", year:"numeric" }).replace(/\.$/, ""),
      ago: iso => {
        if (!iso) return "";
        const h = (Date.now() - Date.parse(iso)) / 36e5, f = new Intl.RelativeTimeFormat(i18n.language, { numeric:"auto", style:"short" });
        return h < 1 ? f.format(-Math.max(1, Math.round(h * 60)), "minute") : h < 24 ? f.format(-Math.round(h), "hour") : f.format(-Math.round(h / 24), "day");
      },
      onOpen:onOpenSymbol, onNavigate,
    };
  }, [nodes, activeTxs, quotes, rates, currency, dividends, targets, dataCheck, info, infoLoading, res, failed, view.period, i18n.language,
      totalValueUSD, totalCostUSD, realizedUSD]); // eslint-disable-line
  // Portfolios are unticked in the rail: nothing is missing, it is only hidden
  if (!activeTxs.length && filtered) return (
    <div style={{ height:"100%", display:"grid", placeItems:"center", fontSize:13, color:"var(--fg-2)" }}>{t("empty.noTransactionsSelected")}</div>
  );
  if (!activeTxs.length) return (
    <div style={{ height:"100%", display:"grid", placeItems:"center", padding:24 }}>
      <div style={{ textAlign:"center", maxWidth:380 }}>
        <div style={{ fontSize:20, color:"var(--fg-1)", marginBottom:8 }}>{t("overview.emptyTitle")}</div>
        <div style={{ fontSize:13, lineHeight:1.5, color:"var(--fg-2)", marginBottom:20 }}>{t("overview.emptyText")}</div>
        <div className="btn-row" style={{ justifyContent:"center" }}>
          <button className="btn primary" onClick={onAddTx}><Plus size={14}/> {t("rail.addTransaction")}</button>
          <button className="btn" onClick={onImport}><FileUp size={14}/> {t("rail.importExport")}</button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="overview">
      <div className="ov-bar">
        <div className="ov-anchor" onClick={e => e.stopPropagation()}>
          <button className="btn" aria-expanded={menu === "views"} onClick={flip("views")}>{viewLabel(active)}{changed ? " •" : ""} <span style={{ color:"var(--fg-3)" }}>▾</span></button>
          {menu === "views" && <ViewsMenu state={vs} active={active} label={viewLabel} close={() => setMenu(null)}
            onSelect={select} onSave={saveAs} onRename={renameView} onDelete={deleteView} onResetPreset={resetPreset}/>}
        </div>
        {changed && (
          <div className="btn-row">
            <button className="btn primary" onClick={saveActive} title={t("detail.saveActiveTitle", { name:viewLabel(active) })}>{t("detail.save")}</button>
            <button className="btn" onClick={() => select(active)} title={t("detail.resetTitle")} aria-label={t("detail.resetTitle")}><RefreshCw size={12}/></button>
          </div>
        )}
        <div className="ov-anchor" onClick={e => e.stopPropagation()}>
          <button className="btn" aria-expanded={menu === "widgets"} onClick={flip("widgets")}><Plus size={12}/>{t("widgets.widgets")} <span className="num" style={{ color:"var(--fg-3)" }}>{view.layout.length}/{Object.keys(WIDGETS).length}</span></button>
          {menu === "widgets" && (
            <div className="overlay-card ov-menu" style={{ width:270 }}>
              {Object.keys(WIDGETS).map(id => (
                <label key={id} className="menu-row" title={t(`widgets.d_${id}`)}>
                  <input type="checkbox" checked={view.layout.some(it => it.i === id)} onChange={() => toggle(id)}/>{t(`widgets.w_${id}`)}</label>
              ))}
            </div>
          )}
        </div>
        <div className="rail-density-row" style={{ marginLeft:"auto" }}>
          {PERIODS.map(p => (
            <button key={p} aria-pressed={view.period === p} onClick={() => setView(v => ({ ...v, period:p }))}
              className={"rail-density-btn" + (view.period === p ? " active" : "")} style={{ padding:"5px 12px" }}>{t(`overview.period${p}`)}</button>
          ))}
        </div>
      </div>

      <div ref={setGridEl} className="ov-scroll" onPointerMove={onPointer} onPointerLeave={tip.hide} onScroll={tip.hide}>
        {gridW > 0 && (
          <ReactGridLayout width={gridW} className="detail-grid ov-grid"
            layout={layout.map(it => ({ ...it, minW: wide ? 2 : 1, minH:2 }))}
            gridConfig={{ cols, rowHeight:ROW_H, margin:[1,1], containerPadding:[0,0] }}
            dragConfig={{ enabled:wide, handle:".ov-head", cancel:".detail-nodrag" }}
            resizeConfig={{ enabled:wide, handles:["se", "e", "s"] }}
            compactor={verticalCompactor} positionStrategy={strategy}
            onLayoutChange={l => {
              if (!wide || l.length !== view.layout.length) return;
              const next = { ...view, layout:l };
              if (signature(next) !== signature(view)) setLayout(() => l);
            }}>
            {layout.map(({ i: id, x, w }) => {
              const Widget = WIDGETS[id].view, own = view.opts[id], name = own?.title || t(`widgets.w_${id}`);
              const o = { ...defaultsOf(id), ...own };
              const span = WIDGETS[id].options.some(([k]) => k === "period") ? t(`widgets.c_${o.period || view.period}`) : null;
              return (
                <div key={id} style={{ zIndex: menu === id ? 30 : undefined }}>
                  <section className="ov-tile" aria-label={name}>
                    <header className="ov-head" style={{ cursor: wide ? "move" : "default" }}>
                      <h3 title={t(`widgets.d_${id}`)}>{name}</h3>
                      {span && <span className="sub">{span}</span>}
                      <button className="detail-nodrag" onClick={flip(id)} aria-expanded={menu === id} title={t("widgets.settings")} aria-label={t("widgets.settingsOf", { name })}><Settings size={14}/></button>
                      <button className="detail-nodrag" onClick={() => toggle(id)} title={t("widgets.hide")} aria-label={t("widgets.hideOf", { name })}><X size={14}/></button>
                    </header>
                    <div className="ov-body"><Widget c={c} o={o}/></div>
                  </section>
                  {menu === id && <WidgetSettings id={id} own={own} right={x > 0 || w * gridW / cols > 270}
                    onChange={patch => setOpts(id, patch)} onReset={() => setOpts(id, null)} onClose={() => setMenu(null)}/>}
                </div>
              );
            })}
          </ReactGridLayout>
        )}
        {!layout.length && <div className="ov-hint" style={{ height:200 }}>{t("widgets.empty")}</div>}
      </div>
      {createPortal(<div ref={tipEl} className="ov-tip" role="tooltip"/>, document.body)}
    </div>
  );
}
