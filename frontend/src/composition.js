/**
 * What the portfolio is made of, looking through funds where Yahoo tells what is inside.
 * Pure functions. Inputs: `nodes` (positions merged per symbol, `weight` in %) and
 * `info` = { [symbol]: summary from POST /api/instruments/summary }.
 */
import { FUND_TYPES } from "./metrics.js";

export const isFund = (symbol, quotes, info) =>
  FUND_TYPES.includes(quotes?.[symbol]?.instrumentType) || FUND_TYPES.includes(info?.[symbol]?.quoteType);

const add = (map, key, w) => map.set(key, (map.get(key) ?? 0) + w);
const sorted = map => [...map].map(([key, weight]) => ({ key, weight })).sort((a, b) => b.weight - a.weight);

// Yahoo writes "Financial Services" for shares and "financial_services" inside funds, "Real Estate" and "realestate"
export const sectorKey = name => {
  const k = String(name).trim().toLowerCase().replace(/[^a-z]+/g, "_");
  return k === "real_estate" ? "realestate" : k;
};

/** Weight per sector in %. Without `split`, or without data, a fund counts as "fund"; unknown shares as "unknown". */
export function sectorWeights(nodes, quotes, info, split = true) {
  const out = new Map();
  for (const n of nodes) {
    if (!isFund(n.symbol, quotes, info)) {
      add(out, info?.[n.symbol]?.sector ? sectorKey(info[n.symbol].sector) : "unknown", n.weight);
      continue;
    }
    const parts = split ? info?.[n.symbol]?.sectors ?? [] : [];
    let rest = n.weight;
    for (const p of parts) {
      const w = Math.min(rest, n.weight * p.weight / 100);
      if (w > 0) { add(out, sectorKey(p.sector), w); rest -= w; }
    }
    if (rest > 0.005) add(out, "fund", rest);
  }
  return sorted(out);
}

/** Weight per trading currency in % */
export function currencyWeights(nodes, currencyOf) {
  const out = new Map();
  for (const n of nodes) add(out, currencyOf(n.symbol), n.weight);
  return sorted(out);
}

const REGION = {
  northAmerica: ["United States", "Canada", "Bermuda"],
  latinAmerica: ["Mexico", "Brazil", "Argentina", "Chile", "Colombia", "Peru", "Uruguay", "Panama", "Cayman Islands", "Puerto Rico"],
  europe: ["Germany", "Switzerland", "Austria", "France", "Netherlands", "Belgium", "Luxembourg", "United Kingdom", "Ireland", "Denmark",
    "Sweden", "Norway", "Finland", "Iceland", "Italy", "Spain", "Portugal", "Greece", "Poland", "Czech Republic", "Hungary", "Romania",
    "Jersey", "Guernsey", "Isle of Man", "Monaco", "Liechtenstein", "Malta", "Cyprus", "Turkey", "Russia", "Ukraine"],
  asia: ["China", "Hong Kong", "Macau", "Taiwan", "Japan", "South Korea", "India", "Singapore", "Indonesia", "Malaysia", "Thailand",
    "Vietnam", "Philippines", "Kazakhstan"],
  africaMiddleEast: ["Israel", "Saudi Arabia", "United Arab Emirates", "Qatar", "Kuwait", "Egypt", "South Africa", "Nigeria", "Morocco", "Kenya"],
  oceania: ["Australia", "New Zealand"],
};
const REGION_OF = Object.fromEntries(Object.entries(REGION).flatMap(([r, list]) => list.map(c => [c, r])));

/** Head office per region in %. Funds have none and are reported apart, as are shares without a known country. */
export function regionWeights(nodes, quotes, info) {
  const regions = new Map();
  let funds = 0, unknown = 0;
  for (const n of nodes) {
    if (isFund(n.symbol, quotes, info)) { funds += n.weight; continue; }
    const country = info?.[n.symbol]?.country, region = REGION_OF[country];
    if (!region) { unknown += n.weight; continue; }
    if (!regions.has(region)) regions.set(region, { region, weight: 0, countries: new Map() });
    const r = regions.get(region);
    r.weight += n.weight;
    add(r.countries, country, n.weight);
  }
  return { funds, unknown, regions: [...regions.values()].map(r => ({ ...r, countries: sorted(r.countries) })).sort((a, b) => b.weight - a.weight) };
}

// "NVIDIA Corp" = "NVIDIA Corporation", "SAP SE" = "SAP SE ADR": the same company trades under several symbols
const NOISE = /\b(inc|incorporated|corp|corporation|co|company|plc|ltd|limited|ag|se|sa|nv|n v|s a|spa|ab|asa|oyj|holdings?|group|the|class [a-c]|cl [a-c]|adr|ads|sponsored|registered|common stock|ordinary shares?)\b/g;
export const companyKey = name => String(name ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, " ").replace(NOISE, " ").replace(/\s+/g, " ").trim();

/**
 * Companies that are in the portfolio more than once: directly and inside funds, or in several funds.
 * Only the largest holdings of a fund are known, so the shares are a lower bound.
 */
export function overlaps(nodes, quotes, info) {
  const rows = new Map(), bySymbol = new Map();
  const rowFor = (symbol, name) => {
    const key = bySymbol.get(symbol) ?? (companyKey(name) || symbol);
    if (!rows.has(key)) rows.set(key, { symbol, name: name || symbol, direct: 0, viaFunds: 0, sources: [] });
    bySymbol.set(symbol, key);
    return rows.get(key);
  };
  const funds = nodes.filter(n => isFund(n.symbol, quotes, info));
  for (const n of nodes) {
    if (funds.includes(n)) continue;
    const r = rowFor(n.symbol, info?.[n.symbol]?.name ?? n.name);
    r.direct += n.weight;
    if (!r.held) { r.held = true; r.symbol = n.symbol; r.sources.push({ symbol: n.symbol, weight: n.weight }); }
  }
  for (const f of funds) for (const h of info?.[f.symbol]?.holdings ?? []) {
    const w = f.weight * h.weight / 100, r = rowFor(h.symbol, h.name);
    r.viaFunds += w;
    r.sources.push({ symbol: f.symbol, weight: w });
  }
  return [...rows.values()].filter(r => r.sources.length > 1)
    .map(({ held, ...r }) => ({ ...r, weight: r.direct + r.viaFunds })).sort((a, b) => b.weight - a.weight);
}
