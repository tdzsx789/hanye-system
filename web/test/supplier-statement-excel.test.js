import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createSupplierStatementContext, ownVehicleSupplierOrder } from "./helpers/supplier-statement.js";

const ExcelJS = createRequire(new URL("../../server/package.json", import.meta.url))("exceljs");
const source = fs.readFileSync(new URL("../../server/index.js", import.meta.url), "utf8");
function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
}

function createRenderer() {
  const dependencies = {
    ExcelJS, Buffer,
    booleanFlag: (value, fallback = false) => value === undefined ? fallback : Boolean(value),
    normalizeOrderNewOld: (value) => value || "",
    orderChargeNoteText: () => "",
    orderIsCharged: () => false,
    exportFeeUserRemark: (fee) => fee.remark || "",
    todayInputValue: () => "2026-12-07",
    db: { prepare() { throw new Error("supplier snapshot export must not access the database"); } },
    normalizeCustomerVatRate: (value) => Number(value || 0),
    normalizeOrderCustomsDeclarationNos: () => []
  };
  // Use the same realm as ExcelJS because its row writer uses instanceof Array.
  return new Function(...Object.keys(dependencies), [
    section("const ORDER_EXPORT_COLUMNS", "const KENFA_LOGO_FILE_URL"),
    section("function templateContentType", "function isProtectedTemplateName"),
    "attachLinkedCustomsBusinessesToOrders = async (orders) => orders;",
    "return renderOrdersXlsxBuffer;"
  ].join("\n"))(...Object.values(dependencies));
}

test("supplier Excel includes the own-vehicle HKD 160 and totals HKD 2640 exactly once", async () => {
  const ctx = createSupplierStatementContext();
  ctx.orderRows.value = [
    ownVehicleSupplierOrder(),
    ownVehicleSupplierOrder({
      no: "HY20261127008", date: "2026-11-27", vehicleSource: "外派车辆", supplier: "协骏物流有限公司",
      fees: [
        { name: "卸货等候费", amount: 450, currency: "港币", cost: 400, costCurrency: "港币", costManual: true },
        { name: "香港派送费", amount: 1800, currency: "港币", cost: 1680, costCurrency: "港币", costManual: true }
      ]
    }),
    ownVehicleSupplierOrder({
      no: "HY20261128008", vehicleSource: "外派车辆", supplier: "协骏物流有限公司",
      fees: [{ name: "香港派送费", amount: 500, currency: "港币", cost: 400, costCurrency: "港币", costManual: true }]
    })
  ];
  const orders = ctx.selectedStatementOrders();
  assert.deepEqual(Array.from(orders, (order) => order.no), ["HY20261127008", "HY20261128007", "HY20261128008"]);
  const summary = ctx.buildStatementSupplierRows(orders);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].count, 3);
  assert.equal(summary[0].hkd, 2640);
  const snapshots = JSON.parse(JSON.stringify(ctx.supplierStatementTemplateOrders(orders, "协骏物流有限公司")));
  const render = createRenderer();
  const buffer = await render(snapshots, "供应商对账单-协骏", {
    type: "visual-export-template", headerHeight: 80,
    columns: [
      { key: "no", label: "订单号", visible: true },
      { key: "date", label: "日期", visible: true },
      { key: "delivery", label: "香港派送费", feeName: "香港派送费", feeCurrency: "港币", visible: true },
      { key: "waiting", label: "卸货等候费", feeName: "卸货等候费", feeCurrency: "港币", visible: true }
    ]
  });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];
  const header = sheet.getRow(6).values;
  const delivery = header.findIndex((value) => String(value).includes("香港派送费"));
  const hkdTotal = header.findIndex((value) => String(value).includes("HKD合计"));
  const rmbTotal = header.findIndex((value) => String(value).includes("RMB合计"));
  assert.ok(delivery > 0 && hkdTotal > 0 && rmbTotal > 0);
  const target = sheet.getRow(8);
  assert.ok(target.values.includes("HY20261128007"));
  assert.equal(target.getCell(delivery).value, 160);
  assert.equal(target.getCell(hkdTotal).value.result, 160);
  assert.equal(Number(target.getCell(rmbTotal).value.result || 0), 0);
  assert.equal(sheet.getCell(10, delivery).value.result, 2240);
  assert.equal(sheet.getCell(10, hkdTotal).value.result, 2640);
  assert.ok(!header.some((value) => /中港运费|大陆停车费|香港无缝/.test(String(value))));
});
