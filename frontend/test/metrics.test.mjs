import test from "node:test";
import assert from "node:assert/strict";
import {
  buildLedger, sumBySymbol, valueLot, computeSeries, computeInstrumentSeries, periodStart, periodDates,
  withLiveQuotes, periodSummary, portfolioVolatility, driftPercent, checkData, priceToUSD,
  rebaseSeries, findAttention,
  moneyFlows, monthlyStats, heldOn, drawdown, riskShares, dividendMonths,
} from "../src/metrics.js";

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);
let id = 0;
const tx = (type, symbol, quantity, price, date, extra = {}) =>
  ({ id: ++id, type, symbol, quantity, price, price_usd: price, currency: "USD", date, portfolio_id: 1, ...extra });
const usd = () => "USD";
const run = (txs, history, dates, extra = {}) =>
  computeSeries({ txs, history, dates, currencyOf: usd, rates: { USD: 1 }, ...extra });

test("partial sale lowers the cost basis and keeps the average price", () => {
  const { lots, sales } = buildLedger([
    tx("BUY", "NVDA", 50, 130, "2026-01-05"), { ...tx("SELL", "NVDA", 20, 185, "2026-06-01"), id: "s" }]);
  near(lots[0].qty, 30);
  near(lots[0].costUSD, 3900);
  near(lots[0].costUSD / lots[0].qty, 130);
  near(lots[0].realizedUSD, 1100);
  near(sales.get("s").realizedUSD, 1100);
});

test("closed position keeps its realised gain, a rebuy starts a fresh average", () => {
  const { lots } = buildLedger([tx("BUY", "A", 10, 10, "2026-01-01"), tx("SELL", "A", 10, 15, "2026-02-01"),
    tx("BUY", "A", 5, 20, "2026-03-01")]);
  near(lots[0].costUSD, 100); near(lots[0].realizedUSD, 50); near(lots[0].qty, 5);
});

test("order in the list does not matter, buys come first on the same day", () => {
  const { lots } = buildLedger([tx("SELL", "A", 10, 12, "2026-01-01"), tx("BUY", "A", 10, 10, "2026-01-01")]);
  near(lots[0].realizedUSD, 20); near(lots[0].uncoveredQty, 0);
});

test("sale without purchase: later buys count in full, no invented gain", () => {
  const { lots } = buildLedger([tx("SELL", "TSMN.MX", 60, 100, "2024-11-01"), tx("BUY", "TSMN.MX", 40, 300, "2025-11-01")]);
  near(lots[0].qty, 40); near(lots[0].uncoveredQty, 60); near(lots[0].realizedUSD, 0); near(lots[0].costUSD, 12000);
});

test("oversold in one portfolio does not eat the shares of another", () => {
  const { lots } = buildLedger([tx("SELL", "RIVN", 1200, 14, "2026-06-05"),
    tx("BUY", "RIVN", 500, 12, "2026-01-05", { portfolio_id: 2 })]);
  const s = sumBySymbol(lots).RIVN;
  near(s.qty, 500); near(s.uncoveredQty, 1200);
});

test("missing price or unknown currency is carried at cost, never at a rate of 1", () => {
  assert.equal(priceToUSD(7105, "MXN", { USD: 1 }), null);
  const lot = { qty: 0.5, costUSD: 100 };
  assert.deepEqual(valueLot(lot, { price: 7105, currency: "MXN" }, { USD: 1 }),
    { priceUSD: 200, valueUSD: 100, gainUSD: 0, priced: false });
  near(valueLot(lot, { price: 90, currency: "EUR" }, { EUR: 0.9 }).valueUSD, 50);
});

test("a deposit is no performance", () => {
  const r = run([tx("BUY", "A", 10, 100, "2026-01-01"), tx("BUY", "A", 90, 110, "2026-01-02")],
    { A: [["2026-01-01", 100], ["2026-01-02", 110], ["2026-01-03", 99]] }, ["2026-01-01", "2026-01-02", "2026-01-03"]);
  near(r.points[1].value, 11000);
  near(r.points[1].gain, 100);              // only the 10 old shares gained
  near(r.gain, 100 - 1100);
  // Day 2: 100 on a base of 1000 + 9900; day 3: −10 %
  near(r.ret, ((1 + 100 / 10900) * 0.9 - 1) * 100);
});

test("withdrawal is no loss, and the sale price counts", () => {
  const r = run([tx("BUY", "A", 10, 100, "2026-01-01"), tx("SELL", "A", 5, 104, "2026-01-02")],
    { A: [["2026-01-01", 100], ["2026-01-02", 102]] }, ["2026-01-01", "2026-01-02"]);
  near(r.gain, 5 * 2 + 5 * 4); near(r.ret, 3); near(r.points[1].value, 510);
});

test("gain over the whole time equals realised plus unrealised gain", () => {
  const txs = [tx("BUY", "A", 10, 98, "2026-01-02"), tx("BUY", "B", 4, 50, "2026-01-03"), tx("SELL", "A", 6, 111, "2026-01-04")];
  const history = { A: [["2026-01-01", 97], ["2026-01-02", 100], ["2026-01-04", 110], ["2026-01-05", 105]],
                    B: [["2026-01-03", 52], ["2026-01-05", 47]] };
  const r = run(txs, history, ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05"]);
  const { lots } = buildLedger(txs);
  const total = lots.reduce((s, l) => s + l.realizedUSD
    + valueLot(l, { price: { A: 105, B: 47 }[l.symbol], currency: "USD" }, {}).gainUSD, 0);
  near(r.gain, total);
  near(r.bySymbol.A.gain + r.bySymbol.B.gain, r.gain);
  assert.equal(r.points[0].date, "2026-01-02");  // nothing held on day 1
});

test("holding without a price on the first day is not worth 0", () => {
  const r = run([tx("BUY", "A", 1, 100, "2025-01-01"), tx("BUY", "B", 1, 100, "2025-01-01")],
    { A: [["2026-01-01", 100], ["2026-01-02", 100]], B: [["2026-01-02", 200]] }, ["2026-01-01", "2026-01-02"]);
  near(r.points[0].value, 300); near(r.gain, 0);
});

test("symbol without history is carried at cost and reported", () => {
  const r = run([tx("BUY", "A", 1, 100, "2026-01-01"), tx("BUY", "X", 1, 50, "2026-01-01")],
    { A: [["2026-01-01", 100], ["2026-01-02", 110]] }, ["2026-01-01", "2026-01-02"]);
  near(r.points[1].value, 160); near(r.ret, 10); assert.deepEqual(r.unpriced, ["X"]);
});

test("trade price far off a split-adjusted close causes no jump", () => {
  const r = run([tx("BUY", "A", 1, 10, "2026-01-01"), tx("BUY", "N", 1, 1200, "2026-01-02")],
    { A: [["2026-01-01", 10], ["2026-01-02", 10]], N: [["2026-01-01", 118], ["2026-01-02", 120]] }, ["2026-01-01", "2026-01-02"]);
  near(r.ret, 0);
});

test("trade newer than the last price is still in the final value", () => {
  const r = run([tx("BUY", "A", 1, 100, "2026-01-01"), tx("BUY", "A", 1, 100, "2026-01-04")],
    { A: [["2026-01-01", 100], ["2026-01-02", 100]] }, ["2026-01-01", "2026-01-02"]);
  near(r.points.at(-1).value, 200);
});

test("instrument line: price change regardless of trades, dashed while not owned", () => {
  const s = computeInstrumentSeries({ symbol: "A", currencyOf: usd, rates: {}, dates: ["2026-01-01", "2026-01-02", "2026-01-03"],
    txs: [tx("BUY", "A", 10, 110, "2026-01-02")], history: { A: [["2026-01-01", 100], ["2026-01-02", 110], ["2026-01-03", 120]] } });
  assert.deepEqual(s.map(p => p.owned), [false, true, true]);
  near(s[0].value, 1000); near(s[2].value, 1200); near(s[2].ret, 20); near(s[2].gain, 100);
});

test("year to date starts at last year's final close", () => {
  const now = Date.parse("2026-12-25T10:00:00Z");
  assert.equal(periodStart("YTD", now), "2025-12-31");
  assert.equal(periodStart("Max", now), null);
  assert.deepEqual(periodDates({ A: [["2025-12-29", 1], ["2025-12-30", 1], ["2026-01-02", 1]] }, "YTD", now), ["2025-12-30", "2026-01-02"]);
});

test("live quote replaces or extends the last close, an older one is ignored", () => {
  const h = { A: [["2026-01-01", 1], ["2026-01-02", 2]] };
  const last = marketDate => withLiveQuotes(h, { A: { price: 9, marketDate } }).A;
  assert.deepEqual(last("2026-01-02"), [["2026-01-01", 1], ["2026-01-02", 9]]);
  assert.equal(last("2026-01-03").length, 3);
  assert.equal(last("2025-12-31"), h.A);
});

test("period summary ends on the value of the header", () => {
  const txs = [tx("BUY", "A", 10, 90, "2025-06-01", { currency: "EUR", price_usd: 95 })];
  const quotes = { A: { price: 110, prevClose: 108, currency: "EUR", marketDate: "2026-12-24" } }, rates = { USD: 1, EUR: 0.8 };
  const args = { txs, quotes, rates, currencyOf: s => quotes[s].currency, now: Date.parse("2026-12-25T10:00:00Z") };
  const r = periodSummary({ ...args, period: "YTD", history: { A: [["2025-12-30", 100], ["2026-12-23", 108]] } });
  near(r.ret, 10); near(r.gain, 125);
  near(r.points.at(-1).value, valueLot(buildLedger(txs).lots[0], quotes.A, rates).valueUSD);
  near(periodSummary({ ...args, period: "Intraday" }).ret, (110 / 108 - 1) * 100);
  assert.equal(periodSummary({ ...args, period: "YTD", history: null }), null);
});

test("volatility comes from many days and keeps diversification", () => {
  const days = Array.from({ length: 61 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
  const path = up => { let p = 100; return days.map((d, i) => { if (i) p *= (i % 2 === 0) === up ? 1.01 : 0.99; return [d, p]; }); };
  const history = { A: path(true), B: path(false) };
  near(portfolioVolatility({ A: 1 }, history), 0.01 * Math.sqrt(252), 0.003);
  near(portfolioVolatility({ A: 1, B: 1 }, history), 0, 1e-6);
  assert.equal(portfolioVolatility({ A: 1 }, { A: history.A.slice(0, 5) }), null);
});

test("drift is finite without a target", () => {
  near(driftPercent(0.3, 0.2), 50); assert.equal(driftPercent(0.3, 0), 100); assert.equal(driftPercent(0, 0), 0);
});

test("data checks name the affected symbols", () => {
  const r = checkData([
    tx("BUY", "AMZN", 100, 200, "2026-01-02"), tx("SELL", "AMZN", 100, 219.05, "2026-06-02"), tx("SELL", "AMZN", 100, 219.05, "2026-06-03"),
    tx("BUY", "SAP", 1, 100, "2026-01-02"), tx("BUY", "SAP", 1, 100, "2026-02-02"),
    tx("BUY", "TSMN.MX", 1, 100, "2026-01-02")],
    { "TSMN.MX": { price: 7105, currency: "MXN" } }, { USD: 1 });
  assert.deepEqual(r, { duplicates: ["AMZN"], uncovered: ["AMZN"], noPrice: ["SAP"], noRate: ["TSMN.MX"] });
});

test("a benchmark starts at 0 on the first day of the portfolio line", () => {
  const r = rebaseSeries([["2026-01-01", 50], ["2026-01-05", 100], ["2026-01-07", 110]], ["2026-01-05", "2026-01-06", "2026-01-07"]);
  assert.deepEqual(r.map(p => Math.round(p.ret)), [0, 0, 10]);
  assert.deepEqual(rebaseSeries([["2026-01-06", 100]], ["2026-01-05", "2026-01-06"]), []);
});

test("attention: single shares over the limit, distance to targets, next dividend", () => {
  const nodes = [{ symbol: "ETF", weight: 60, qty: 1 }, { symbol: "NVDA", weight: 30, qty: 2 }, { symbol: "SAP", weight: 10, qty: 10 }];
  const args = { nodes, rates: { USD: 1, EUR: 0.5 }, now: Date.parse("2026-12-25T10:00:00Z"),
    quotes: { ETF: { instrumentType: "ETF" }, NVDA: { instrumentType: "EQUITY", currency: "USD" }, SAP: { currency: "EUR" } },
    dividends: { NVDA: { nextExDate: "2027-06-01", lastAmt: 1 }, SAP: { nextExDate: "2027-01-10", lastAmt: 2 }, ETF: { nextExDate: "2026-12-01", lastAmt: 1 } } };
  const r = findAttention(args);
  assert.deepEqual(r.concentrated, [{ symbol: "NVDA", weight: 30 }]);
  assert.deepEqual(r.offTarget, []);                                    // no targets set, nothing to miss
  assert.deepEqual(r.nextDividend, { symbol: "SAP", date: "2027-01-10", amountUSD: 40 });
  const t = findAttention({ ...args, targets: { ETF: { tickerPct: 62 }, NVDA: { tickerPct: 20 }, MSFT: { tickerPct: 18 } } });
  assert.deepEqual(t.offTarget, [{ symbol: "MSFT", diff: -18 }, { symbol: "NVDA", diff: 10 }, { symbol: "SAP", diff: 10 }]);
});

test("own money and price result add up: buys, sells, both on one day", () => {
  const dates = ["2026-01-01", "2026-01-02", "2026-01-05", "2026-02-02"];
  const history = { A: [["2026-01-01", 100], ["2026-01-02", 110], ["2026-01-05", 100], ["2026-02-02", 90]], B: dates.map(d => [d, 50]) };
  const txs = [tx("BUY", "A", 10, 100, "2025-12-01"), tx("BUY", "A", 10, 110, "2026-01-02"),
               tx("SELL", "A", 5, 100, "2026-01-05"), tx("BUY", "B", 10, 50, "2026-01-05")];
  const { points } = run(txs, history, dates);
  const f = moneyFlows(points, true);
  near(f.start, 1000); near(f.buys, 1100); near(f.sells, 0); near(f.gain, 100 - 200 - 150); near(f.end, 1850);
  near(f.start + f.buys - f.sells + f.gain, f.end);
  assert.deepEqual(f.events.map(e => e.date), ["2026-01-02"]);                 // sold for 500, bought for 500
  const m = monthlyStats(points, true);
  assert.deepEqual(m.map(x => x.month), ["2026-01", "2026-02"]);
  near(m[0].flow, 1100); near(m[0].gain, -100); near(m[1].gain, -150); near(m[1].flow, 0);
  near((1 + m[0].ret / 100) * (1 + m[1].ret / 100), 1 + points.at(-1).ret / 100);
  assert.equal(heldOn(txs, "2025-11-30"), false); assert.equal(heldOn(txs, "2026-01-01"), true);
});

test("months come in calendar order, also when nothing was bought in the first one", () => {
  const { points } = run([tx("BUY", "A", 10, 100, "2025-12-01"), tx("BUY", "A", 1, 100, "2026-02-02")],
    { A: [["2025-12-31", 100], ["2026-01-05", 100], ["2026-02-02", 100]] }, ["2025-12-31", "2026-01-05", "2026-02-02"]);
  assert.deepEqual(monthlyStats(points, true).map(m => m.month), ["2026-01", "2026-02"]);
});

test("a portfolio that starts within the period begins at 0, its first day is a purchase", () => {
  const { points } = run([tx("BUY", "A", 10, 100, "2026-01-02")], { A: [["2026-01-01", 90], ["2026-01-02", 100], ["2026-01-05", 120]] },
    ["2026-01-01", "2026-01-02", "2026-01-05"]);
  const f = moneyFlows(points, false);
  near(f.start, 0); near(f.buys, 1000); near(f.gain, 200); near(f.end, 1200);
});

test("drawdown measures from the highest level so far", () => {
  assert.deepEqual(drawdown([0, 25, 0, 50].map((ret, i) => ({ date: String(i), ret }))).map(p => Math.round(p.dd)), [0, 0, -20, 0]);
});

test("risk shares sum to 100 and follow the larger swings", () => {
  const days = Array.from({ length: 61 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
  const path = step => { let p = 100; return days.map((d, i) => { if (i) p *= i % 2 ? 1 + step : 1 - step; return [d, p]; }); };
  const r = riskShares({ A: 50, B: 50 }, { A: path(0.03), B: path(0.01) });
  near(r.A, 75, 0.01); near(r.B, 25, 0.01);
  assert.equal(riskShares({ A: 1 }, { A: path(0.01).slice(0, 5) }), null);
});

test("dividends: quantity before the ex-date, the rest of the year is an estimate", () => {
  const args = { txs: [tx("BUY", "A", 10, 1, "2025-01-01"), tx("BUY", "A", 10, 1, "2026-03-10")], rates: { USD: 1, EUR: 0.5 }, currencyOf: () => "EUR",
    events: { A: [{ date: "2025-09-10", amount: 1 }, { date: "2026-03-10", amount: 1 }] }, now: Date.parse("2026-06-15T00:00:00Z") };
  const y = dividendMonths(args);
  assert.equal(y.length, 12); assert.equal(y[0].month, "2026-01");
  near(y[2].paid, 20); near(y[2].expected, 0); near(y[8].paid, 0); near(y[8].expected, 40);   // bought on the ex-date: no dividend yet
  const n = dividendMonths({ ...args, window: "next" });
  assert.equal(n[0].month, "2026-06"); assert.equal(n[11].month, "2027-05");
  near(n[3].expected, 40); near(n[9].expected, 40);
});
