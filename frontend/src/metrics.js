/**
 * Portfolio metrics: the ONE place that turns transactions + prices into
 * quantity, cost basis, realised / unrealised gain, period return and volatility.
 * Header, holdings table, chart, detail page and Monte Carlo all use it, so they
 * cannot disagree. Pure functions, no React. Tests: `npm test`.
 *
 * Conventions
 * - Amounts are USD. `price_usd` carries the FX rate of the trade date.
 * - rates[ccy] = units of ccy per 1 USD.
 * - Cost basis uses the average-cost method, per portfolio AND symbol.
 * - A sell without enough shares (purchase missing in the data) only closes what
 *   is there. The rest is reported as `uncoveredQty` and yields no realised gain;
 *   later buys count in full.
 * - On the same day buys are booked before sells, because dates carry no time.
 */

const EPS = 1e-6;
const DAY_MS = 86400000;

const pidOf  = tx => tx.portfolioId ?? tx.portfolio_id ?? "";
const keyOf  = tx => `${pidOf(tx)}|${tx.symbol}`;
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);

/** Transaction amount in USD */
export const txAmountUSD = tx => tx.quantity * (tx.price_usd || tx.price);

/** Price in `ccy` → USD. null when the currency is unknown: never guess a rate of 1. */
export function priceToUSD(price, ccy, rates) {
  if (price == null) return null;
  if (!ccy || ccy === "USD") return price;
  const r = rates?.[ccy];
  return r > 0 ? price / r : null;
}

export function sortTransactions(txs) {
  const order = tx => (tx.type === "SELL" ? 1 : 0);
  return [...txs].sort((a, b) => a.date.localeCompare(b.date) || order(a) - order(b));
}

// ── Ledger ───────────────────────────────────────────────────────────────────

/** Books one transaction into `lots` (Map key → lot) and returns what happened. */
function book(lots, tx) {
  const key = keyOf(tx);
  let lot = lots.get(key);
  if (!lot) {
    lot = { key, symbol: tx.symbol, portfolioId: pidOf(tx), name: tx.name, isin: tx.isin || null,
            qty: 0, costUSD: 0, realizedUSD: 0, uncoveredQty: 0 };
    lots.set(key, lot);
  }
  if (tx.type !== "SELL") {
    lot.qty     += tx.quantity;
    lot.costUSD += txAmountUSD(tx);
    return { lot, covered: tx.quantity };
  }
  const covered   = Math.min(tx.quantity, lot.qty);
  const costUSD   = lot.qty > 0 ? lot.costUSD * covered / lot.qty : 0;
  const realizedUSD = covered * (tx.price_usd || tx.price) - costUSD;
  lot.qty         -= covered;
  lot.costUSD     -= costUSD;
  lot.realizedUSD += realizedUSD;
  if (tx.quantity - covered > EPS) lot.uncoveredQty += tx.quantity - covered;
  if (lot.qty < EPS) { lot.qty = 0; lot.costUSD = 0; }
  return { lot, covered, costUSD, realizedUSD };
}

/**
 * @returns {{ lots: object[], sales: Map }} one lot per portfolio × symbol (closed ones
 *   have qty 0); `sales` maps a sell's id → { covered, costUSD, realizedUSD }
 */
export function buildLedger(txs) {
  const lots = new Map(), sales = new Map();
  for (const tx of sortTransactions(txs)) {
    const r = book(lots, tx);
    if (tx.type === "SELL") sales.set(tx.id, { covered: r.covered, costUSD: r.costUSD, realizedUSD: r.realizedUSD });
  }
  return { lots: [...lots.values()], sales };
}

/** Sums lots of several portfolios per symbol → { [symbol]: { qty, costUSD, realizedUSD, uncoveredQty } } */
export function sumBySymbol(lots) {
  const out = {};
  for (const l of lots) {
    const s = out[l.symbol] ??= { qty: 0, costUSD: 0, realizedUSD: 0, uncoveredQty: 0 };
    s.qty += l.qty; s.costUSD += l.costUSD; s.realizedUSD += l.realizedUSD; s.uncoveredQty += l.uncoveredQty;
  }
  return out;
}

/** Current value of a lot. Without a usable price it is carried at cost (`priced: false`). */
export function valueLot({ qty, costUSD }, quote, rates) {
  const live     = quote?.price > 0 ? priceToUSD(quote.price, quote.currency, rates) : null;
  const priceUSD = live ?? (qty > 0 ? costUSD / qty : 0);
  const valueUSD = priceUSD * qty;
  return { priceUSD, valueUSD, gainUSD: valueUSD - costUSD, priced: live != null };
}

// ── Time series and time-weighted return ─────────────────────────────────────

/** Price of a trade at today's FX rate, so it is comparable with the price series.
 *  Falls back to the day's close when the trade was in another currency or is far off
 *  the close (split-adjusted history, wrong unit). */
function tradePrice(tx, ccy, rates, close) {
  if ((tx.currency || "USD") !== (ccy || "USD")) return close;
  const p = priceToUSD(tx.price, ccy, rates);
  return p > 0 && Math.abs(p / close - 1) <= 0.25 ? p : close;
}

/**
 * Walks through `dates` and values the portfolio on each of them.
 *
 * gain = change in value minus deposits plus withdrawals, accumulated since dates[0].
 * ret  = time-weighted return in % since dates[0]. Daily returns are chained; buys count
 *        as invested from the start of the day and sells until its end, so new money
 *        never shows up as performance.
 * Prices of all days use today's FX rate, i.e. currency moves are not part of either.
 *
 * @param history    { [symbol]: [[date, nativePrice], …] } sorted by date
 * @param currencyOf symbol → currency of its price series
 */
export function computeSeries({ txs, history, dates, currencyOf, rates }) {
  const empty = { points: [], bySymbol: {}, gain: null, ret: null, unpriced: [] };
  if (!dates?.length || !txs.length) return empty;
  const sorted = sortTransactions(txs);
  const lots = new Map(), feeds = {}, bySymbol = {}, unpriced = new Set();

  for (const sym of new Set(txs.map(tx => tx.symbol))) {
    const ccy    = currencyOf(sym);
    const series = (history[sym] ?? []).filter(([, p]) => p > 0);
    const usable = series.length > 0 && priceToUSD(1, ccy, rates) != null;
    // Before the first known price the first one is used: a holding is never worth 0
    feeds[sym] = usable ? { ccy, series, i: 0, price: priceToUSD(series[0][1], ccy, rates) } : null;
    bySymbol[sym] = { gain: 0, growth: 1 };
  }

  const points = [];
  let cursor = 0, gain = 0, growth = 1;

  dates.forEach((date, di) => {
    const day = {}; // sym → { base, gain }
    const at  = sym => day[sym] ??= { base: 0, gain: 0 };

    for (const [sym, f] of Object.entries(feeds)) {
      if (!f) continue;
      f.prev = f.price;
      while (f.i < f.series.length && f.series[f.i][0] <= date) f.price = priceToUSD(f.series[f.i++][1], f.ccy, rates);
    }
    if (di > 0) for (const l of lots.values()) {
      const f = feeds[l.symbol];
      if (!f || l.qty <= 0) continue;
      at(l.symbol).base += l.qty * f.prev;
      at(l.symbol).gain += l.qty * (f.price - f.prev);
    }

    // The last date also takes trades newer than the last price
    while (cursor < sorted.length && (sorted[cursor].date <= date || di === dates.length - 1)) {
      const tx = sorted[cursor++];
      const { covered } = book(lots, tx);
      const f = feeds[tx.symbol];
      if (!f || di === 0) continue;
      const p = tradePrice(tx, f.ccy, rates, f.price);
      if (tx.type === "SELL") at(tx.symbol).gain += covered * (p - f.price);
      else { at(tx.symbol).base += covered * p; at(tx.symbol).gain += covered * (f.price - p); }
    }

    let base = 0, dayGain = 0;
    for (const [sym, d] of Object.entries(day)) {
      base += d.base; dayGain += d.gain;
      bySymbol[sym].gain += d.gain;
      if (d.base > 0) bySymbol[sym].growth *= 1 + d.gain / d.base;
    }
    gain += dayGain;
    if (base > 0) growth *= 1 + dayGain / base;

    let value = 0, cost = 0, invested = false;
    for (const l of lots.values()) {
      if (l.qty <= 0) continue;
      const f = feeds[l.symbol];
      if (!f) unpriced.add(l.symbol);
      value += f ? l.qty * f.price : l.costUSD;
      cost  += l.costUSD;
      invested = true;
    }
    if (!invested && !points.length) return;
    points.push({ date, value, cost, gain, ret: (growth - 1) * 100,
                  dayRet: base > 0 ? dayGain / base * 100 : null });
  });

  for (const s of Object.values(bySymbol)) { s.ret = (s.growth - 1) * 100; delete s.growth; }
  if (!points.length) return { ...empty, bySymbol };
  return { points, bySymbol, gain, ret: (growth - 1) * 100, unpriced: [...unpriced] };
}

/**
 * Line of a single instrument over the whole period, also while it is not owned
 * (`owned: false`, price scaled to the first owned value). ret is the pure price change.
 */
export function computeInstrumentSeries({ symbol, txs, history, dates, currencyOf, rates }) {
  const own = txs.filter(tx => tx.symbol === symbol);
  const { points } = computeSeries({ txs: own, history, dates, currencyOf, rates });
  const series = (history[symbol] ?? []).filter(([, p]) => p > 0);
  const ccy = currencyOf(symbol);
  if (!points.length || !series.length || priceToUSD(1, ccy, rates) == null) return [];
  const byDate = new Map(points.map(p => [p.date, p]));
  let i = 0, price = null;
  const prices = [];
  for (const date of dates) {
    while (i < series.length && series[i][0] <= date) price = priceToUSD(series[i++][1], ccy, rates);
    if (price != null) prices.push([date, price]);
  }
  const ref = prices.find(([d]) => byDate.get(d)?.value > 0);
  if (!ref) return [];
  const scale = byDate.get(ref[0]).value / ref[1];
  return prices.map(([date, p]) => {
    const pt = byDate.get(date), owned = pt?.value > 0;
    return { date, owned, value: owned ? pt.value : p * scale, cost: owned ? pt.cost : 0,
             gain: pt?.gain ?? 0, ret: (p / prices[0][1] - 1) * 100 };
  });
}

// ── Periods ──────────────────────────────────────────────────────────────────

const PERIOD_DAYS = { "1W": 7, "1M": 30, "6M": 180, "1Y": 365, "2Y": 730 };

/** History range to request: longer than the period, so its first day has a price */
export const PERIOD_HISTORY_RANGE = {
  "Intraday": "1mo", "1W": "1mo", "1M": "3mo", "6M": "1y", "YTD": "1y", "1Y": "2y", "2Y": "5y", "Max": "max",
};

/** Day whose close is the starting point of the period; null = from the beginning */
export function periodStart(period, now = Date.now()) {
  if (period === "YTD") return `${new Date(now).getFullYear() - 1}-12-31`;
  return PERIOD_DAYS[period] ? isoDay(now - PERIOD_DAYS[period] * DAY_MS) : null;
}

/** Puts the live quote at the end of the daily closes, so chart and header end on the same price */
export function withLiveQuotes(history, quotes) {
  const out = {};
  for (const [sym, series] of Object.entries(history ?? {})) {
    const q = quotes?.[sym], last = series?.[series.length - 1];
    if (!last || !(q?.price > 0)) { out[sym] = series ?? []; continue; }
    const date = q.marketDate ?? last[0];
    if (date < last[0]) out[sym] = series;
    else out[sym] = [...(date === last[0] ? series.slice(0, -1) : series), [date, q.price]];
  }
  return out;
}

/** All days with a price, starting at the last one on or before the period start */
export function periodDates(history, period, now = Date.now()) {
  const days = new Set();
  for (const series of Object.values(history)) for (const [d] of series ?? []) days.add(d);
  const all = [...days].sort(), start = periodStart(period, now);
  if (!start) return all;
  const from = all.filter(d => d <= start).pop();
  return from ? all.filter(d => d >= from) : all;
}

/** Yesterday's close → current quote, in the shape of a price history */
function dayHistory(quotes, symbols) {
  const today = symbols.map(s => quotes[s]?.marketDate).filter(Boolean).sort().pop() ?? isoDay(Date.now());
  const prev  = isoDay(Date.parse(today) - DAY_MS);
  const history = {};
  for (const s of symbols) {
    const q = quotes[s];
    if (q?.price > 0) history[s] = [[prev, q.prevClose > 0 ? q.prevClose : q.price], [today, q.price]];
  }
  return { history, dates: [prev, today] };
}

/**
 * Gain and time-weighted return of one period. "Intraday" needs quotes only,
 * everything else needs `history`; returns null while that is missing.
 */
export function periodSummary({ txs, period, history, quotes, currencyOf, rates, now }) {
  if (!txs.length) return null;
  const symbols = [...new Set(txs.map(tx => tx.symbol))];
  if (period === "Intraday") {
    if (!symbols.some(s => quotes[s]?.price > 0)) return null;
    return computeSeries({ txs, ...dayHistory(quotes, symbols), currencyOf, rates });
  }
  if (!history) return null;
  // Only the portfolio's own symbols decide which days exist, not a benchmark's
  const own  = Object.fromEntries(symbols.map(s => [s, history[s] ?? []]));
  const live = withLiveQuotes(own, quotes);
  const dates = periodDates(live, period, now);
  return dates.length ? computeSeries({ txs, history: live, dates, currencyOf, rates }) : null;
}

// ── Risk ─────────────────────────────────────────────────────────────────────

/**
 * Annualised volatility (0–1) of a portfolio with today's weights, from the daily returns
 * of the last `days` trading days. Working on the combined return keeps diversification in.
 * null when there is too little history.
 */
export function portfolioVolatility(weights, history, days = 252) {
  const held = Object.entries(weights).filter(([s, w]) => w > 0 && history?.[s]?.length > 1);
  if (!held.length) return null;
  const maps = held.map(([s, w]) => ({ w, prices: new Map(history[s]), last: null }));
  const dates = [...new Set(held.flatMap(([s]) => history[s].map(([d]) => d)))].sort().slice(-(days + 1));
  const returns = [];
  for (const d of dates) {
    let sum = 0, total = 0;
    for (const m of maps) {
      const p = m.prices.get(d);
      if (m.last > 0) { total += m.w; if (p > 0) sum += m.w * (p / m.last - 1); }
      if (p > 0) m.last = p;
    }
    if (total > 0) returns.push(sum / total);
  }
  if (returns.length < 20) return null;
  const mean = returns.reduce((a, r) => a + r, 0) / returns.length;
  return Math.sqrt(returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1) * 252);
}

/** Relative deviation from the target weight in %. 0 → 0 %, sold-out target → 100 %, never infinite. */
export function driftPercent(current, target) {
  if (target > 0) return (current - target) / target * 100;
  return current > 0 ? 100 : 0;
}

// ── Data checks ──────────────────────────────────────────────────────────────

/**
 * Things in the data that make the figures wrong. Each entry is a list of symbols:
 * duplicates (same trade booked again within a day), uncovered (sold more than bought),
 * noPrice (held, but no quote), noRate (held, currency without FX rate).
 */
export function checkData(txs, quotes, rates) {
  const dup = new Set(), seen = new Map();
  for (const tx of sortTransactions(txs)) {
    const k = [keyOf(tx), tx.type, tx.quantity, tx.price, tx.currency].join("|");
    const prev = seen.get(k);
    if (prev && Date.parse(tx.date) - Date.parse(prev) <= DAY_MS) dup.add(tx.symbol);
    seen.set(k, tx.date);
  }
  const { lots } = buildLedger(txs);
  const held = [...new Set(lots.filter(l => l.qty > 0).map(l => l.symbol))];
  const hasQuote = s => quotes[s]?.price > 0;
  return {
    duplicates: [...dup],
    uncovered:  [...new Set(lots.filter(l => l.uncoveredQty > 0).map(l => l.symbol))],
    noPrice:    held.filter(s => !hasQuote(s)),
    noRate:     held.filter(s => hasQuote(s) && priceToUSD(1, quotes[s].currency, rates) == null),
  };
}

// ── Overview ─────────────────────────────────────────────────────────────────

/** Price series → return in % since the first of `dates`, one point per date. [] without a price on that day. */
export function rebaseSeries(series, dates) {
  const own = (series ?? []).filter(([, p]) => p > 0);
  const out = [];
  let i = 0, price = null, base = null;
  for (const date of dates) {
    while (i < own.length && own[i][0] <= date) price = own[i++][1];
    if (price == null) return [];
    base ??= price;
    out.push({ date, ret: (price / base - 1) * 100 });
  }
  return out;
}

export const CONCENTRATION_LIMIT = 20;   // % of the portfolio in a single share
export const TARGET_TOLERANCE    = 5;    // percentage points away from the target weight
export const DIVIDEND_DAYS       = 45;   // how far the overview looks ahead
export const FUND_TYPES = ["ETF", "MUTUALFUND"];

/**
 * What the overview asks the user to look at. `nodes` are positions merged per symbol with
 * `weight` in %; `targets` = { symbol: { tickerPct } } from rebalancing.
 * Funds are left out of the concentration check, they are spread by themselves.
 */
export function findAttention({ nodes, targets, dividends, quotes, rates, now = Date.now(),
                                limit = CONCENTRATION_LIMIT, tolerance = TARGET_TOLERANCE }) {
  const byWeight = [...nodes].sort((a, b) => b.weight - a.weight);
  const concentrated = byWeight
    .filter(n => n.weight > limit && !FUND_TYPES.includes(quotes[n.symbol]?.instrumentType))
    .map(n => ({ symbol: n.symbol, weight: n.weight }));

  const wanted = Object.entries(targets ?? {}).filter(([, t]) => t?.tickerPct > 0);
  const weight = Object.fromEntries(nodes.map(n => [n.symbol, n.weight]));
  const offTarget = !wanted.length ? [] :
    [...new Set([...nodes.map(n => n.symbol), ...wanted.map(([s]) => s)])]
      .map(symbol => ({ symbol, diff: (weight[symbol] ?? 0) - (targets[symbol]?.tickerPct || 0) }))
      .filter(d => Math.abs(d.diff) >= tolerance)
      .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));

  const today = isoDay(now), until = isoDay(now + DIVIDEND_DAYS * DAY_MS);
  const nextDividend = nodes
    .map(n => ({ symbol: n.symbol, date: dividends?.[n.symbol]?.nextExDate,
                 amountUSD: priceToUSD(dividends?.[n.symbol]?.lastAmt * n.qty || null, quotes[n.symbol]?.currency, rates) }))
    .filter(d => d.date >= today && d.date <= until)
    .sort((a, b) => a.date.localeCompare(b.date))[0] ?? null;

  return { concentrated, offTarget, nextDividend };
}

// ── Own money, months, drawdown (overview widgets) ───────────────────────────

/** Whether anything was held at the close of `date` */
export const heldOn = (txs, date) => !!date && buildLedger(txs.filter(tx => tx.date <= date)).lots.some(l => l.qty > 0);

/**
 * Splits the change in value into own money and price result. `points` come from computeSeries.
 * The app knows trades only, no bank transfers: a buy is money in, a sell is money out,
 * and both on the same day cancel out.
 *
 * own[i] = value − gain, i.e. the starting value plus everything put in minus taken out.
 * start + buys − sells + gain = end, always.
 *
 * @param held true when the portfolio already existed at the start; otherwise its first
 *             day counts as a purchase and the start is 0
 */
export function moneyFlows(points, held) {
  if (!points?.length) return null;
  const own = points.map(p => p.value - p.gain);
  const start = held ? own[0] : 0;
  const events = [];
  let buys = 0, sells = 0, prev = start;
  own.forEach((v, i) => {
    const amount = v - prev;
    prev = v;
    if (Math.abs(amount) < 0.01) return;
    events.push({ i, date: points[i].date, amount });
    if (amount > 0) buys += amount; else sells -= amount;
  });
  const last = points[points.length - 1];
  return { start, own, events, buys, sells, gain: last.gain, end: last.value };
}

/** Money in and out, price result and return per calendar month. The first point is the reference, not a month of its own. */
export function monthlyStats(points, held) {
  const flows = moneyFlows(points, held);
  if (!flows) return [];
  const months = new Map();
  const at = date => {
    const month = date.slice(0, 7);
    if (!months.has(month)) months.set(month, { month, flow: 0, gain: 0, growth: 1, value: 0 });
    return months.get(month);
  };
  for (const e of flows.events) at(e.date).flow += e.amount;
  for (let i = 1; i < points.length; i++) {
    const p = points[i], q = points[i - 1], m = at(p.date);
    m.gain   += p.gain - q.gain;
    m.growth *= (100 + p.ret) / (100 + q.ret);
    m.value   = p.value;
  }
  return [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map(({ growth, ...m }) => ({ ...m, ret: (growth - 1) * 100 }));
}

/** Distance to the highest level so far in % (0 or negative), from the time-weighted return: buys do not hide a loss */
export function drawdown(points) {
  let peak = -Infinity;
  return points.map(({ date, ret }) => {
    peak = Math.max(peak, 100 + ret);
    return { date, dd: ((100 + ret) / peak - 1) * 100 };
  });
}

/**
 * Share of each position in the portfolio's fluctuation in % (sums to 100): weight × covariance
 * with the whole portfolio. Negative = the position dampens. null with too little history.
 */
export function riskShares(weights, history, days = 252) {
  const held = Object.entries(weights).filter(([s, w]) => w > 0 && history?.[s]?.length > 1);
  if (!held.length) return null;
  const maps  = held.map(([, w], k) => ({ w, prices: new Map(history[held[k][0]]), last: null }));
  const dates = [...new Set(held.flatMap(([s]) => history[s].map(([d]) => d)))].sort().slice(-(days + 1));
  const rows = [];
  for (const d of dates) {
    let any = false;
    const row = maps.map(m => {
      const p = m.prices.get(d);
      const r = m.last > 0 && p > 0 ? p / m.last - 1 : 0;
      if (m.last > 0) any = true;
      if (p > 0) m.last = p;
      return m.w * r;
    });
    if (any) rows.push(row);
  }
  if (rows.length < 20) return null;
  const total = rows.map(r => r.reduce((a, v) => a + v, 0));
  const mean  = a => a.reduce((s, v) => s + v, 0) / a.length;
  const tm = mean(total), variance = mean(total.map(v => (v - tm) ** 2));
  if (!(variance > 0)) return null;
  return Object.fromEntries(held.map(([s], k) => {
    const own = rows.map(r => r[k]), om = mean(own);
    return [s, mean(own.map((v, i) => (v - om) * (total[i] - tm))) / variance * 100];
  }));
}

/**
 * Dividends per month over 12 months in USD: `paid` by ex-date with the quantity held the day
 * before, `expected` repeats the payments of the last 12 months with today's quantity.
 *
 * @param events { [symbol]: [{ date, amount }] } per share, in the instrument's currency
 * @param window "year" = this calendar year, "next" = the 12 months from now on
 */
export function dividendMonths({ txs, events, currencyOf, rates, window = "year", now = Date.now() }) {
  const today = isoDay(now), y = +today.slice(0, 4), m0 = window === "next" ? +today.slice(5, 7) - 1 : 0;
  const months = Array.from({ length: 12 }, (_, i) => ({ month: new Date(Date.UTC(y, m0 + i, 1)).toISOString().slice(0, 7), paid: 0, expected: 0 }));
  const byMonth = new Map(months.map(m => [m.month, m]));
  const yearAgo = isoDay(now - 365 * DAY_MS);
  for (const [sym, list] of Object.entries(events ?? {})) {
    const own = txs.filter(tx => tx.symbol === sym);
    const qtyBefore = date => buildLedger(own.filter(tx => tx.date < date)).lots.reduce((s, l) => s + l.qty, 0);
    const qtyNow = buildLedger(own).lots.reduce((s, l) => s + l.qty, 0);
    for (const { date, amount } of list ?? []) {
      const usd = priceToUSD(amount, currencyOf(sym), rates);
      if (!(usd > 0)) continue;
      if (date <= today && byMonth.has(date.slice(0, 7))) byMonth.get(date.slice(0, 7)).paid += usd * qtyBefore(date);
      if (date > yearAgo && date <= today) {
        const next = `${+date.slice(0, 4) + 1}${date.slice(4)}`;
        if (next > today && byMonth.has(next.slice(0, 7))) byMonth.get(next.slice(0, 7)).expected += usd * qtyNow;
      }
    }
  }
  return months;
}
