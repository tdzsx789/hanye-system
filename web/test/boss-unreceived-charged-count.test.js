import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../src/App.vue", import.meta.url), "utf8");
const start = source.indexOf("function isChargedOrder");
const end = source.indexOf("function customerStatementOrderIncludedInTotals", start);
assert.ok(start >= 0 && end > start);

const context = vm.createContext({ String, Boolean, Array });
vm.runInContext(`${source.slice(start, end)}\nthis.chargedOrderCount = chargedOrderCount;`, context);

test("unreceived charged count matches the orders excluded by chargedAt", () => {
  assert.equal(context.chargedOrderCount([
    { no: "unpaid-1" },
    { no: "unpaid-2", chargedAt: "" },
    { no: "unpaid-3", chargedAt: "not-a-date" },
    { no: "charged-1", chargedAt: "2026-11-02" }
  ]), 2);
});

test("snapshot/order-count differences do not affect charged count", () => {
  const currentOrders = Array.from({ length: 32 }, (_, index) => ({ no: `order-${index + 1}` }));
  assert.equal(context.chargedOrderCount(currentOrders), 0);
  currentOrders.push({ no: "charged-1", chargedAt: "2026-11-03" });
  assert.equal(context.chargedOrderCount(currentOrders), 1);
});

const searchStart = source.indexOf("function normalizedBossUnreceivedSearchText");
const searchEnd = source.indexOf("function bossUnreceivedRowsByCategory", searchStart);
assert.ok(searchStart >= 0 && searchEnd > searchStart);
const searchContext = vm.createContext({ String, Object, Array });
vm.runInContext(`
  function bossUnreceivedRowNoteValue(row = {}) { return row.note || ""; }
  ${source.slice(searchStart, searchEnd)}
  this.bossUnreceivedRowMatchesSearch = bossUnreceivedRowMatchesSearch;
`, searchContext);

test("unreceived search accepts Chinese month input and legacy row labels", () => {
  assert.equal(searchContext.bossUnreceivedRowMatchesSearch({
    name: "老客户",
    fullName: "杭州老客户有限公司",
    periodLabel: "2026-12",
    periodMonth: "2026-12",
    note: "按月对账单实时汇总"
  }, "12月"), true);
  assert.equal(searchContext.bossUnreceivedRowMatchesSearch({
    name: "供应商甲",
    fullName: "供应商甲",
    periodLabel: "2026-11",
    periodMonth: "2026-11",
    note: "按月供应商对账单快照汇总"
  }, "旧备注"), false);
});
