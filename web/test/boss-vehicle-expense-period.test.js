import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const appSource = fs.readFileSync(new URL("../src/App.vue", import.meta.url), "utf8");

function extractFunction(name) {
  const match = appSource.match(new RegExp(`^function ${name}\\b[\\s\\S]*?^}`, "m"));
  assert.ok(match, `Expected to find ${name} in App.vue`);
  return match[0];
}

const context = vm.createContext({
  VEHICLE_EXPENSE_CONFIGS: [{ type: "annual" }],
  vehicleExpenseRows: { value: [] }
});

const helperSource = [
  'function inputDateUtcValue(value) { const [year, month, day] = String(value || "").slice(0, 10).split("-").map(Number); if (!year || !month || !day) return null; return Date.UTC(year, month - 1, day); }',
  'function inputMonthKey(value) { const match = String(value || "").slice(0, 10).match(/^(\\d{4})-(\\d{2})/); return match ? match[1] + "-" + match[2] : ""; }',
  "function vehicleExpenseAnnualStartDate(expense) { return expense.startDate; }",
  'function parseInputDate(value) { return /^\\d{4}-\\d{2}-\\d{2}$/.test(String(value || "")) ? true : null; }',
  'function vehicleExpenseAnnualIsMonthBased() { return false; }',
  'function vehicleAnnualExpenseValidityYears(name) { return name === "香港禁区纸" ? 5 : name === "香港车辆牌费" ? 1 : 1; }',
  'function addInputYears(value, years) { const [year, month, day] = String(value).slice(0, 10).split("-").map(Number); const date = new Date(Date.UTC(year + Number(years || 1), month - 1, day)); if (date.getUTCMonth() !== month - 1) date.setUTCDate(0); return date.getUTCFullYear() + "-" + String(date.getUTCMonth() + 1).padStart(2, "0") + "-" + String(date.getUTCDate()).padStart(2, "0"); }',
  'function dateInputFromDate(date) { return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0"); }',
  'function periodFilterParts(filterKey) { return { mode: "month", year: String(filterKey).slice(0, 4) }; }',
  'function periodFilterBounds(filterKey) { const [year, month] = String(filterKey).split("-").map(Number); const start = year + "-" + String(month).padStart(2, "0") + "-01"; const endDate = new Date(year, month, 0); return { start, end: dateInputFromDate(endDate) }; }',
  'function dateMatchesPeriodFilter(date, filterKey) { return inputMonthKey(date) === String(filterKey); }',
  "function periodMonthCoverageRatio() { return 1; }",
  'function amountBreakdownByCurrency(amount, currency) { return currency === "港币" ? { hkd: amount, rmb: 0 } : { hkd: 0, rmb: amount }; }',
  'function sumMoneyBreakdowns(left, right) { return { hkd: left.hkd + right.hkd, rmb: left.rmb + right.rmb }; }',
  "function bossVehicleHkdEquivalent(hkd, rmb) { return hkd + rmb * 0.88; }"
].join("\n");

const testedFunctions = [
  "inputDateRangeDays",
  "inputDateRangeOverlapDays",
  "vehicleExpenseAnnualEndDate",
  "vehicleExpenseAmountBreakdown",
  "vehicleExpenseBreakdownByTypeForPlate",
  "vehicleExpenseAmountForMonth",
  "bossVehicleExpenseForMonth",
  "vehicleExpenseAffectedMonthKeys",
  "bossVehicleExpenseHkdEquivalentByTypeForPlate"
].map(extractFunction).join("\n");

vm.runInContext(`${helperSource}\n${testedFunctions}\nthis.calculateAnnualExpenseByType = (expense, filterKey) => { vehicleExpenseRows.value = [expense]; return bossVehicleExpenseHkdEquivalentByTypeForPlate(expense.plate, filterKey); };\nthis.calculateMonthlyExpense = (expense, filterKey) => { vehicleExpenseRows.value = [expense]; return bossVehicleExpenseForMonth(filterKey, filterKey); };\nthis.calculateNativeExpenseByType = (expense, filterKey) => { vehicleExpenseRows.value = [expense]; return vehicleExpenseBreakdownByTypeForPlate(expense.plate, filterKey); };\nthis.calculateAnnualEndDate = vehicleExpenseAnnualEndDate;`, context);

test("annual vehicle expense detail only includes the selected month", () => {
  const expense = {
    plate: "粤A12345",
    type: "annual",
    name: "大陆保险",
    currency: "港币",
    amount: 36500,
    startDate: "2026-01-01",
    endDate: "2026-12-31"
  };

  const result = context.calculateAnnualExpenseByType(expense, "2026-12");
  const monthlySummary = context.calculateMonthlyExpense(expense, "2026-12");
  const nativeBreakdown = context.calculateNativeExpenseByType(expense, "2026-12");

  assert.equal(result.annual, 3100);
  assert.equal(result.insurance, 3100);
  assert.equal(monthlySummary.hkd, 3100);
  assert.equal(monthlySummary.rmb, 0);
  assert.equal(nativeBreakdown.insurance.hkd, 3100);
});

test("annual vehicle expense detail excludes months outside the selected month across years", () => {
  const expense = {
    plate: "粤A12345",
    type: "annual",
    name: "大陆保险",
    currency: "港币",
    amount: 9200,
    startDate: "2026-10-15",
    endDate: "2027-01-14"
  };

  const result = context.calculateAnnualExpenseByType(expense, "2026-12");

  assert.equal(result.annual, 3100);
});

test("Hong Kong vehicle license fee is spread across its one-year validity", () => {
  const expense = {
    plate: "粤A12345",
    type: "annual",
    name: "香港车辆牌费",
    currency: "港币",
    amount: 365,
    startDate: "2026-01-01",
    endDate: "2026-12-31"
  };

  const january = context.calculateMonthlyExpense(expense, "2026-01");
  const december = context.calculateMonthlyExpense(expense, "2026-12");
  const afterExpiry = context.calculateMonthlyExpense(expense, "2027-01");
  assert.equal(january.hkd, 31);
  assert.equal(december.hkd, 31);
  assert.equal(afterExpiry.hkd, 0);
});

test("Hong Kong restricted zone permit is spread across its five-year validity", () => {
  const expense = {
    plate: "粤A12345",
    type: "annual",
    name: "香港禁区纸",
    currency: "人民币",
    amount: 1826,
    startDate: "2026-01-01",
    endDate: "2030-12-31"
  };

  const leapFebruary = context.calculateMonthlyExpense(expense, "2028-02");
  const afterExpiry = context.calculateMonthlyExpense(expense, "2031-01");
  assert.equal(leapFebruary.rmb, 29);
  assert.equal(afterExpiry.rmb, 0);
  assert.ok(Math.abs(context.calculateAnnualExpenseByType(expense, "2028-02").plateHead - 25.52) < 0.000001);
});

test("a restricted zone permit without a stored end date still uses five years", () => {
  const expense = {
    type: "annual",
    name: "香港禁区纸",
    startDate: "2026-03-15"
  };

  assert.equal(context.calculateAnnualEndDate(expense), "2031-03-15");
});
