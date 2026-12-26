import { test } from "node:test";
import assert from "node:assert/strict";
import { sectorWeights, regionWeights, currencyWeights, overlaps, companyKey } from "../src/composition.js";

const near = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} ≠ ${b}`);
const nodes = [{ symbol: "ETF", weight: 50 }, { symbol: "NVDA", weight: 30 }, { symbol: "SAP.DE", weight: 15 }, { symbol: "XX", weight: 5 }];
const quotes = { ETF: { instrumentType: "ETF" } };
const info = {
  ETF: { quoteType: "ETF", sectors: [{ sector: "technology", weight: 40 }, { sector: "realestate", weight: 10 }],
    holdings: [{ symbol: "NVDA", name: "NVIDIA Corp", weight: 6 }, { symbol: "SAP", name: "SAP SE ADR", weight: 2 }, { symbol: "MSFT", name: "Microsoft Corp", weight: 5 }] },
  NVDA: { name: "NVIDIA Corporation", sector: "Technology", country: "United States" },
  "SAP.DE": { name: "SAP SE", sector: "Technology", country: "Germany" },
};
const of = list => Object.fromEntries(list.map(x => [x.key, x.weight]));

test("sectors look through funds, the unexplained part stays a fund", () => {
  const s = of(sectorWeights(nodes, quotes, info));
  near(s.technology, 65); near(s.realestate, 5); near(s.fund, 25); near(s.unknown, 5);
  near(of(sectorWeights(nodes, quotes, info, false)).fund, 50);
});

test("regions count the head office, funds and unknown apart", () => {
  const r = regionWeights(nodes, quotes, info);
  assert.deepEqual(r.regions.map(x => [x.region, x.weight]), [["northAmerica", 30], ["europe", 15]]);
  near(r.funds, 50); near(r.unknown, 5);
});

test("the same company is found under another symbol", () => {
  const r = overlaps(nodes, quotes, info);
  assert.deepEqual(r.map(x => x.symbol), ["NVDA", "SAP.DE"]);
  near(r[0].weight, 33); near(r[1].viaFunds, 1);
  assert.equal(companyKey("Nestlé S.A."), "nestle");
  assert.notEqual(companyKey("Deutsche Bank AG"), companyKey("Deutsche Telekom AG"));
});

test("currencies by weight", () => {
  assert.deepEqual(currencyWeights(nodes, s => s === "SAP.DE" ? "EUR" : "USD"), [{ key: "USD", weight: 85 }, { key: "EUR", weight: 15 }]);
});
