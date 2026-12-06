import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

export const source = fs.readFileSync(new URL("../../src/App.vue", import.meta.url), "utf8");

function extract(name) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf("\n}", start);
  assert.ok(start >= 0 && end > start, name);
  return source.slice(start, end + 2);
}

export function createSupplierStatementContext() {
  const suppliers = [
    { id: "XJ", type: "供应商", name: "协骏物流有限公司", shortName: "协骏" },
    ...["鸿博达", "雄丰仓库", "蔡武查车", "惠雅居运输"].map((name) => ({ id: name, type: "供应商", name }))
  ];
  const partners = new Map(suppliers.flatMap((partner) =>
    [partner.id, partner.name, partner.shortName].filter(Boolean).map((name) => [`供应商::${name}`, partner])
  ));
  const context = vm.createContext({
    partnerRowsByTypedLabel: { value: partners },
    OWN_VEHICLE_SOURCE: "汉业物流",
    ORDER_DRIVER_ROLE_LABELS: new Set(["香港司机", "大陆骑师", "跟随订单司机"]),
    normalizeUserText: (value) => String(value ?? "").replace(/\s+/g, " ").trim(),
    normalizeVehicleSource: (value) => String(value || "").trim(),
    normalizeTransportMode: (value) => value || "单司机",
    normalizeCostCenterCurrency: (value) => ["RMB", "人民币"].includes(value) ? "人民币" : "港币",
    currencyCodeDisplay: (value) => ["RMB", "人民币"].includes(value) ? "RMB" : "HKD",
    normalizeFeeItemCostSources: (value) => Array.isArray(value) ? value : [],
    normalizeCostCenterSourceLabel: (value) => value,
    isAdvanceFee: (fee) => fee.category === "代垫",
    matchedOrderFeeCost: () => ({ matched: false }),
    feeItemForFee: () => null,
    isCompanyCoveredFeeItem: () => false,
    COMPANY_SELF_PAY_CATEGORY: "公司自费",
    OTHER_EXPENSE_COST_SOURCE: "其他支出",
    COMPANY_COVERED_DEFAULT_REMARKS: [],
    orderCustomerReceivableBreakdown: (order) => ({ hkd: order.receivableHKD || 0, rmb: order.receivableRMB || 0 }),
    statementExportType: { value: "supplier" },
    ensureStatementEntity: () => "协骏物流有限公司",
    statementDateRange: () => ({ start: "2026-11-01", end: "2026-11-30" }),
    orderRows: { value: [] },
    isFinanceStatVisibleOrder: (order) => order.status === "已审核" && !order.deletedAt,
    inputDateUtcValue: (value) => value ? Date.parse(value) : null,
    money: (value) => String(value),
    parseInputDate: (value) => value ? new Date(value) : null,
    selectedCustomer: { value: suppliers[0] },
    customerOrderExportScope: () => context.orderRows.value.filter((order) => context.orderBelongsToPartner(order, context.selectedCustomer.value)),
    displayPortText: (value) => value,
    monthlyStatementExportFilename: () => "协骏2026年11月供应商对账单.csv",
    exportCsv: (...args) => { context.csv = args; },
    notify() {}
  });
  for (const name of [
    "partnerLookupKey", "customerShortDisplay", "partnerDisplayLabel", "findPartnerByTypedLabel", "supplierDisplayLabel",
    "booleanFlag", "uniqueOrderCostNames", "orderIsDoubleDriverMode", "normalizeOrderDriverNamePart",
    "splitOrderDriverNames", "orderRelayDriverPair", "isCrossBorderFreightFee", "normalizeOrderFeeAssigneeText",
    "orderFeeLegacyAssigneeNames", "orderFeeHasManualAssignee", "orderFeeAutoDriverRole", "crossBorderFreightDriverRoles",
    "orderFeeCostSourceAssigneeNames", "orderFeeDefaultAssigneeNames", "orderFeeAssigneeNames",
    "feeHasCompanyCoveredAssignment", "isCompanyCoveredFee", "normalizeFeeCost", "feeAmountHKD", "feeAmountRMB",
    "supplierOrderFeeCostSnapshot", "supplierEntityAliases", "supplierEntityNamesMatch", "supplierOrderFeeAssigneeNames",
    "supplierOrderFeeBelongsToSupplier", "supplierOrderFeeSupplierNames", "supplierOrderCostFeeRows",
    "supplierOrderPayableBreakdown", "supplierOrderCostStatus", "supplierOrderPayableDetailText", "supplierStatementFeeRows",
    "supplierStatementTemplateOrder", "supplierStatementTemplateOrders", "statementSupplierOrderMatchesEntity",
    "buildStatementSupplierRows", "orderInDateRange", "compareStatementOrderDates", "sortStatementOrdersByDate",
    "selectedStatementOrders", "orderBelongsToPartner", "feeCostAssigneeBelongsToDriver", "buildFinanceSummary",
    "orderAdvanceFeeBelongsToSupplier", "exportSupplierCustomerOrdersCsv", "bossVehicleCostForOrders"
  ]) vm.runInContext(extract(name), context);
  return context;
}

export function ownVehicleSupplierOrder(overrides = {}) {
  return {
    no: "HY20261128007", dispatchNo: "PC20261128007", date: "2026-11-28", customer: "卓越通讯",
    vehicleSource: "汉业物流", supplier: "", driver: "翁乾峰", hkDriver: "翁乾峰", transportMode: "单司机",
    currency: "人民币", quantity: "2板", tonnage: "3T", plate: "粤ZEJ59港", status: "已审核",
    receivableRMB: 1295, receivableHKD: 0,
    fees: [
      { name: "中港运费", amount: 950, currency: "人民币", cost: 230, costCurrency: "港币", costManual: true },
      { name: "大陆停车费", amount: 15, currency: "人民币", cost: 15, costCurrency: "人民币", costManual: true },
      { name: "香港无缝", amount: 30, currency: "人民币", cost: 0, driverName: "公司承担", costManual: true },
      { name: "香港派送费", amount: 300, currency: "人民币", cost: 160, costCurrency: "港币", costManual: true,
        driverRole: "手动指定", driverName: "协骏" }
    ],
    ...overrides
  };
}
