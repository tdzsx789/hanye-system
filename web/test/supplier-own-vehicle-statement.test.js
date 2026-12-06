import assert from "node:assert/strict";
import test from "node:test";
import { createSupplierStatementContext, ownVehicleSupplierOrder } from "./helpers/supplier-statement.js";

const plain = (value) => JSON.parse(JSON.stringify(value));

test("HY20261128007 exports HKD 160 without driver or company costs", () => {
  const context = createSupplierStatementContext();
  const order = ownVehicleSupplierOrder();
  const payable = context.supplierOrderPayableBreakdown(order, "协骏物流有限公司");
  assert.equal(payable.payableHKD, 160);
  assert.equal(payable.payableRMB, 0);
  assert.deepEqual(Array.from(payable.feeRows, (fee) => fee.name), ["香港派送费"]);
  assert.equal(context.supplierOrderPayableBreakdown(order).payableHKD, 160);
  assert.deepEqual(plain(context.supplierOrderFeeSupplierNames(order)), ["协骏"]);
  assert.equal(context.feeCostAssigneeBelongsToDriver(order, order.fees[3], { name: "翁乾峰" }), false);
  assert.equal(context.feeCostAssigneeBelongsToDriver(order, order.fees[0], { name: "翁乾峰" }), true);
  const snapshot = context.supplierStatementTemplateOrder(order, "协骏");
  assert.equal(snapshot.receivableHKD, 160);
  assert.equal(snapshot.receivableRMB, 0);
  assert.equal(snapshot.fees.length, 1);
  assert.equal(snapshot.fees[0].currency, "港币");
  assert.equal(snapshot.fees[0].amount, 160);
  assert.equal(order.fees[3].amount, 300, "customer charge remains separate from supplier cost");
});

test("supplier list, partner detail and export select the own-vehicle subcontracted fee", () => {
  const ctx = createSupplierStatementContext();
  const order = ownVehicleSupplierOrder();
  ctx.orderRows.value = [
    ownVehicleSupplierOrder({ no: "DRAFT", status: "待审核" }),
    ownVehicleSupplierOrder({ no: "OCT", date: "2026-10-28" }),
    order
  ];
  assert.deepEqual(Array.from(ctx.selectedStatementOrders(), (row) => row.no), [order.no]);
  const rows = ctx.buildStatementSupplierRows([order]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].supplier, "协骏");
  assert.equal(rows[0].hkd, 160);
  assert.equal(rows[0].rmb, 0);
  assert.equal(rows[0].count, 1);
  assert.equal(ctx.orderBelongsToPartner(order, ctx.selectedCustomer.value), true);
  assert.equal(ctx.statementSupplierOrderMatchesEntity(order, "雄丰仓库"), false);
});

test("driver, company, free text and stale order supplier do not create supplier payables", () => {
  const ctx = createSupplierStatementContext();
  const order = ownVehicleSupplierOrder({
    supplier: "鸿博达",
    fees: [
      { name: "中港运费", cost: 230 },
      { name: "停车费", driverName: "翁乾峰", cost: 15 },
      { name: "杂费", driverName: "公司承担", cost: 50 },
      { name: "卸货费", driverName: "未登记仓库", cost: 80 },
      { name: "派送费", driverRole: "手动指定", driverName: "", cost: 160 }
    ]
  });
  assert.equal(ctx.supplierOrderCostFeeRows(order).length, 0);
  assert.equal(ctx.statementSupplierOrderMatchesEntity(order, "鸿博达"), false);
  assert.deepEqual(plain(ctx.buildStatementSupplierRows([order])), []);
});

test("separate fees on one order reach their suppliers without duplicating any cost", () => {
  const ctx = createSupplierStatementContext();
  const order = ownVehicleSupplierOrder();
  order.fees.push({ name: "卸货费", driver_name: "雄丰仓库", cost: 50, costCurrency: "人民币" });
  const rows = ctx.buildStatementSupplierRows([order]);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.supplier === "协骏").hkd, 160);
  assert.equal(rows.find((row) => row.supplier === "雄丰仓库").rmb, 50);
  assert.equal(rows.reduce((sum, row) => sum + row.hkd, 0), 160);
  assert.equal(rows.reduce((sum, row) => sum + row.rmb, 0), 50);
});

test("short name, full name and ID count the same supplier's order once", () => {
  const ctx = createSupplierStatementContext();
  const order = ownVehicleSupplierOrder();
  order.fees.push(
    { name: "等候费", driverName: "协骏物流有限公司", cost: 40, costCurrency: "港币" },
    { name: "杂费", driverName: "XJ", cost: 20, costCurrency: "港币" }
  );
  assert.deepEqual(plain(ctx.supplierOrderFeeSupplierNames(order)), ["协骏"]);
  const rows = ctx.buildStatementSupplierRows([order]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 1);
  assert.equal(rows[0].hkd, 220);
});

test("an outsourced order without a main supplier still pays a manually assigned supplier", () => {
  const ctx = createSupplierStatementContext();
  const order = ownVehicleSupplierOrder({ vehicleSource: "外派车辆" });
  assert.equal(ctx.supplierOrderPayableBreakdown(order, "协骏").payableHKD, 160);
  assert.equal(ctx.supplierOrderCostFeeRows(order).length, 1);
});

test("a saved automatic HKD cost is retained when no current cost rule matches", () => {
  const ctx = createSupplierStatementContext();
  const order = ownVehicleSupplierOrder();
  order.fees[3].costManual = false;
  const payable = ctx.supplierOrderPayableBreakdown(order, "协骏");
  assert.equal(payable.payableHKD, 160);
  assert.equal(payable.payableRMB, 0);
  assert.equal(payable.missingCostCount, 0);
});

test("double-driver fees do not become suppliers when a separate fee is subcontracted", () => {
  const ctx = createSupplierStatementContext();
  const order = ownVehicleSupplierOrder({
    transportMode: "双司机", driver: "翁乾峰 / 骑师乙", mainlandDriver: "骑师乙"
  });
  assert.deepEqual(Array.from(ctx.supplierOrderFeeSupplierNames(order)), ["协骏"]);
  assert.equal(ctx.supplierOrderPayableBreakdown(order).payableHKD, 160);
});

test("partner-page CSV exports only the selected supplier's costs", () => {
  const ctx = createSupplierStatementContext();
  ctx.orderRows.value = [ownVehicleSupplierOrder({ vehicleSource: "外派车辆", supplier: "鸿博达" })];
  ctx.exportSupplierCustomerOrdersCsv();
  const [, headers, rows] = ctx.csv;
  assert.equal(rows.length, 1);
  assert.equal(rows[0][headers.indexOf("应付港币")], 160);
  assert.equal(rows[0][headers.indexOf("应付人民币")], 0);
  assert.equal(rows[0][headers.indexOf("成本明细")], "香港派送费 HKD 160");
});

test("finance summary includes own-vehicle supplier costs and supplier-owned advances", () => {
  const ctx = createSupplierStatementContext();
  const order = ownVehicleSupplierOrder();
  order.fees.push(
    { name: "司机代垫", category: "代垫", amount: 25, currency: "港币" },
    { name: "供应商代垫", category: "代垫", amount: 50, currency: "人民币", driverName: "协骏" }
  );
  const result = ctx.buildFinanceSummary([order], []);
  assert.equal(result.supplierPayableHKD, 160);
  assert.equal(result.supplierPayableRMB, 50);
  assert.equal(result.supplierAdvanceHKD, 0);
  assert.equal(result.supplierAdvanceRMB, 50);
  assert.equal(result.supplierOrderCount, 1);
});

test("company cost totals include subcontracting on own vehicles alongside driver wages", () => {
  const ctx = createSupplierStatementContext();
  const order = ownVehicleSupplierOrder();
  Object.assign(ctx, {
    buildFinanceWageRows: () => [{ total: 230, totalRMB: 15 }],
    driverAdjustmentRows: { value: [] },
    companyCoveredOrderCostBreakdown: () => ({ hkd: 0, rmb: 0, missingCostCount: 0 }),
    vehicleRows: { value: [] },
    bossVehicleExpenseForMonth: () => ({ hkd: 0, rmb: 0 }),
    inputMonthKey: (value) => value.slice(0, 7),
    bossPeriodFilter: { value: "2026-11" },
    sumMoneyBreakdowns: (...amounts) => amounts.reduce((sum, amount) => ({
      hkd: sum.hkd + amount.hkd, rmb: sum.rmb + amount.rmb
    }), { hkd: 0, rmb: 0 })
  });
  const result = ctx.bossVehicleCostForOrders([order], "2026-11");
  assert.equal(result.supplierPay.hkd, 160);
  assert.equal(result.hkd, 390);
  assert.equal(result.rmb, 15);
});
