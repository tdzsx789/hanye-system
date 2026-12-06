import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const file = new URL("../../mobile/pages/dispatch-form/index.js", import.meta.url);
const source = fs.readFileSync(file, "utf8");
const require = createRequire(file);
function context() {
  const ctx = vm.createContext({ require, Page: (page) => { ctx.page = page; } });
  vm.runInContext(source, ctx);
  return ctx;
}
const plain = (value) => JSON.parse(JSON.stringify(value));
const legacyFee = () => ({
  name: "香港派送费", clientKey: "legacy-fee-key", quantity: 1, unitPrice: 300,
  amount: 285, amountManual: true, unitPriceManual: true, currency: "人民币",
  cost: 160, costCurrency: "港币", costManual: true, costHKD: 160, costRMB: null,
  driverRole: "手动指定", driverName: "协骏", advanceAddress: "历史代垫地点",
  fxLinks: { amount: { sourceCurrency: "港币", targetCurrency: "人民币", sourceValue: 300 } },
  attachments: [{ id: 19, filename: "票据.png", displayName: "票据" }]
});

test("mobile round trips retain stored ownership, currency, manual amounts and attachment keys", () => {
  const ctx = context();
  const fee = legacyFee();
  const result = ctx.payloadOrderFeeRows(ctx.normalizeOrderFeeRows([fee]))[0];
  for (const key of ["clientKey", "driverRole", "driverName", "costCurrency", "costManual", "costHKD", "costRMB", "unitPriceManual", "amountManual", "advanceAddress"])
    assert.equal(result[key], fee[key], key);
  assert.equal(result.amount, 285);
  assert.deepEqual(plain(result.fxLinks), fee.fxLinks);
  assert.deepEqual(plain(result.attachments), [{ id: 19, filename: "票据.png" }]);
});

test("mobile preserves amount-only old fees and null costs", () => {
  const ctx = context();
  const result = ctx.payloadOrderFeeRows([{ name: "运费", quantity: 1, unitPrice: 0, amount: 850, amountManual: false, cost: null }])[0];
  assert.equal(result.amount, 850);
  assert.equal(result.amountManual, true);
  assert.equal(result.cost, null);
});

test("mobile opens total-only historical orders without losing either currency", () => {
  const ctx = context();
  const order = { fees: [], receivableRMB: 850, receivableHKD: 60 };
  const rows = ctx.payloadOrderFeeRows(ctx.orderFeesForEdit(order));
  assert.deepEqual(Array.from(rows, (fee) => [fee.currency, fee.amount]), [["人民币", 850], ["港币", 60]]);
  assert.ok(rows.every((fee) => fee.amountManual && fee.unitPriceManual));
  assert.deepEqual(order.fees, []);
});

test("editing mobile quantities or amounts resets their stale conversion and manual flags", () => {
  const ctx = context();
  const owner = { data: { orderFeeRows: [legacyFee()] }, setData(patch) { Object.assign(this.data, patch); } };
  ctx.page.onOrderFeeInput.call(owner, { currentTarget: { dataset: { index: 0, field: "quantity" } }, detail: { value: "2" } });
  let result = ctx.payloadOrderFeeRows(owner.data.orderFeeRows)[0];
  assert.equal(result.amount, 600);
  assert.equal(result.amountManual, false);
  assert.equal(result.fxLinks.amount, undefined);
  ctx.page.onOrderFeeInput.call(owner, { currentTarget: { dataset: { index: 0, field: "amount" } }, detail: { value: "580" } });
  result = ctx.payloadOrderFeeRows(owner.data.orderFeeRows)[0];
  assert.equal(result.amount, 580);
  assert.equal(result.amountManual, true);
});

test("editing a mobile cost replaces old split values while retaining its currency and supplier", () => {
  const ctx = context();
  const fee = { ...legacyFee(), costParts: [{ amount: 160, currency: "港币" }], costSplitManual: true };
  const owner = { data: { orderFeeRows: [fee] }, setData(patch) { Object.assign(this.data, patch); } };
  ctx.page.onOrderFeeInput.call(owner, { currentTarget: { dataset: { index: 0, field: "cost" } }, detail: { value: "180" } });
  const result = ctx.payloadOrderFeeRows(owner.data.orderFeeRows)[0];
  assert.equal(result.cost, 180);
  assert.equal(result.costCurrency, "港币");
  assert.equal(result.costManual, true);
  assert.equal(result.driverName, "协骏");
  assert.equal(result.costHKD, null);
  assert.equal(result.costRMB, null);
  assert.deepEqual(plain(result.costParts), []);
  assert.equal(result.costSplitManual, false);
});
