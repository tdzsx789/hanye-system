import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../src/App.vue", import.meta.url), "utf8");
function extract(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, name);
  const end = source.indexOf("\n}", start);
  return (source.slice(start - 6, start) === "async " ? "async " : "") + source.slice(start, end + 2);
}

function context(getOrder) {
  const ctx = vm.createContext({
    ordersApi: { getOrder },
    orderModalLoadSerial: 0,
    orderForm: {},
    OWN_VEHICLE_SOURCE: "汉业物流",
    orderModalOpen: { value: false },
    orderRows: { value: [{ no: "HY20261203001", fees: [], feesLoaded: false }] },
    orderFees: { value: [{ name: "未保存草稿", amount: 12 }] },
    ensureReferenceDataLoaded: async () => {},
    closeOrderDetail() {},
    clearOrderAttachmentUploadStatus() {},
    canEditOrder: () => true,
    orderDisplaySource: (value) => value,
    normalizeVehicleSource: (value) => value,
    displayPortText: (value) => value,
    booleanFlag: (value) => Boolean(value),
    normalizeTransportMode: (value) => value,
    cloneDispatchLocationEntries: (value) => value,
    recordDispatchLocationEntries: () => [],
    orderLinkedCustomsBusinessIdValue: () => "",
    orderLinkedCustomsBusinessIdsValue: () => [],
    normalizeOrderNewOld: (value) => value,
    normalizeOrderCustomsDeclarationNos: () => [],
    ensureOrderFreightCurrency() {},
    normalizedOrderAssignmentBase: (value) => ({ ...value }),
    loadCustomsFieldsFromRemark() {},
    applyOrderRequiredFieldDefaults() {},
    syncOrderCustomerFeatureFields() {},
    normalizeFeeCost: (fee) => fee.cost,
    isFreightFeeRow: (fee) => fee.name === "中港运费",
    normalizeOrderFeeRow: (fee) => ({ ...fee }),
    currencyCodeDisplay: (value) => value,
    loadOrderFiles() {},
    transportCustomerLabelByReference: (value) => value,
    supplierDisplayLabel: (value) => value,
    scheduleOrderFeeFxSync() {},
    scheduleAutoFreightSync() {},
    scheduleOrderFeeCostSync() {},
    notify: (message) => { ctx.lastNotice = message; }
  });
  for (const name of [
    "orderFeesVersion", "orderCustomsStatementSelectedId", "orderCustomsStatementSelectedIds",
    "orderCustomsDeclarationNoDraft", "orderAuditMode", "orderViewMode", "editingOrderNo",
    "pendingDispatchBindId", "activeOrderDetailTab", "orderAttachmentRows", "orderAttachmentUploading",
    "orderUsesRelayDrivers", "orderAssignmentBase", "orderCustomerKeyword", "orderCustomerPickerOpen",
    "orderSupplierKeyword", "orderSupplierPickerOpen"
  ]) ctx[name] = { value: "" };
  vm.runInContext([extract("loadOrderForEdit"), extract("orderFeesForEdit"), extract("openOrderModal")].join("\n"), ctx);
  return ctx;
}

const detail = (no = "HY20261203001") => ({
  no, customer: "恒泰通", currency: "人民币", status: "通关中",
  feesLoaded: true, feesVersion: "database-fee-version-" + no,
  fees: [
    { name: "中港运费", unitPrice: 850, amount: 850, unitPriceManual: true, currency: "人民币", cost: 450 },
    { name: "香港过磅费", unitPrice: 60, amount: 60, unitPriceManual: true, currency: "港币", cost: 30 }
  ]
});

test("opening an order from a dispatch summary fetches saved fees instead of showing zero freight", async () => {
  let requested;
  const ctx = context(async (no) => { requested = no; return detail(no); });
  await ctx.openOrderModal(null, { no: "HY20261203001", fees: [], feesLoaded: false });
  assert.equal(requested, "HY20261203001");
  assert.equal(ctx.orderModalOpen.value, true);
  assert.equal(ctx.orderFees.value.length, 2);
  assert.equal(ctx.orderFees.value[0].unitPrice, 850);
  assert.equal(ctx.orderFees.value[0]._manualUnitPrice, true);
  assert.equal(ctx.orderFees.value[1].cost, 30);
  assert.equal(ctx.orderFeesVersion.value, detail().feesVersion);
});

test("failed or incomplete detail requests keep drafts and cannot open a blank editor", async () => {
  for (const getOrder of [
    async () => { throw new Error("网络错误"); },
    async () => ({ no: "HY20261203001", fees: [] }),
    async () => ({ ...detail(), no: "another-order" })
  ]) {
    const ctx = context(getOrder);
    await ctx.openOrderModal(null, { no: "HY20261203001", fees: [] });
    assert.equal(ctx.orderModalOpen.value, false);
    assert.equal(ctx.orderFees.value[0].name, "未保存草稿");
    assert.ok(ctx.lastNotice);
  }
});

test("amount-only legacy fees retain their saved amount even with an old false manual flag", async () => {
  const order = detail();
  order.fees = [{ name: "香港过磅费", quantity: 1, unitPrice: 0, amount: 60, amountManual: false, currency: "港币" }];
  const ctx = context(async () => order);
  ctx.normalizeOrderFeeRow = (fee) => ({
    ...fee, amount: fee._manualAmount ? fee.amount : Number(fee.quantity || 1) * Number(fee.unitPrice || 0)
  });
  await ctx.openOrderModal(null, { no: order.no });
  assert.equal(ctx.orderFees.value[0].amount, 60);
  assert.equal(ctx.orderFees.value[0]._manualAmount, true);
});

test("legacy orders without fee rows open with their stored RMB and HKD totals", async () => {
  const order = { ...detail(), fees: [], receivableRMB: 850, receivableHKD: 60 };
  const ctx = context(async () => order);
  await ctx.openOrderModal(null, { no: order.no });
  assert.equal(ctx.orderFees.value.length, 2);
  assert.deepEqual(Array.from(ctx.orderFees.value, (fee) => [fee.currency, fee.amount]), [["人民币", 850], ["港币", 60]]);
  assert.ok(ctx.orderFees.value.every((fee) => fee._manualAmount && fee._manualUnitPrice));
  assert.deepEqual(order.fees, [], "opening an old order does not write fee rows");
});

test("a slow earlier order request cannot replace a more recently opened order", async () => {
  const pending = new Map();
  const ctx = context((no) => new Promise((resolve) => pending.set(no, resolve)));
  const first = ctx.openOrderModal(null, { no: "O1" });
  await new Promise(setImmediate);
  const second = ctx.openOrderModal(null, { no: "O2" });
  await new Promise(setImmediate);
  pending.get("O2")(detail("O2"));
  await second;
  pending.get("O1")(detail("O1"));
  await first;
  assert.equal(ctx.editingOrderNo.value, "O2");
  assert.equal(ctx.orderFeesVersion.value, detail("O2").feesVersion);
});
