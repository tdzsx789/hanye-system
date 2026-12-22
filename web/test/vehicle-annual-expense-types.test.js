import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {
  VEHICLE_ANNUAL_EXPENSE_NAMES,
  VEHICLE_ANNUAL_EXPENSE_MONTH_BASED_NAMES,
  VEHICLE_ANNUAL_EXPENSE_VALIDITY_YEARS
} from "../src/constants/appConstants.js";

const source = fs.readFileSync(new URL("../src/App.vue", import.meta.url), "utf8");
const start = source.indexOf("const VEHICLE_ANNUAL_EXPENSE_NAME_ALIASES");
const end = source.indexOf("function compareVehicleAnnualExpenseRows", start);
assert.ok(start >= 0 && end > start);

const tabsStart = source.indexOf("const VEHICLE_ANNUAL_EXPENSE_TABS = [");
const tabsEnd = source.indexOf("\n];", tabsStart) + 3;
assert.ok(tabsStart >= 0 && tabsEnd > tabsStart);

const context = vm.createContext({
  String,
  Number,
  Map,
  VEHICLE_ANNUAL_EXPENSE_NAMES,
  VEHICLE_ANNUAL_EXPENSE_VALIDITY_YEARS
});
vm.runInContext(`${source.slice(start, end)}\nthis.normalizeVehicleAnnualExpenseName = normalizeVehicleAnnualExpenseName;\nthis.vehicleAnnualExpenseValidityYears = vehicleAnnualExpenseValidityYears;`, context);
vm.runInContext(`${source.slice(tabsStart, tabsEnd)}\nthis.annualTabs = VEHICLE_ANNUAL_EXPENSE_TABS;`, context);

test("Hong Kong vehicle fee types are annual records with the requested validity", () => {
  assert.ok(VEHICLE_ANNUAL_EXPENSE_NAMES.includes("香港车辆牌费"));
  assert.ok(VEHICLE_ANNUAL_EXPENSE_NAMES.includes("香港禁区纸"));
  assert.equal(VEHICLE_ANNUAL_EXPENSE_MONTH_BASED_NAMES.includes("香港车辆牌费"), false);
  assert.equal(VEHICLE_ANNUAL_EXPENSE_MONTH_BASED_NAMES.includes("香港禁区纸"), false);
  assert.equal(VEHICLE_ANNUAL_EXPENSE_VALIDITY_YEARS["香港车辆牌费"], 1);
  assert.equal(VEHICLE_ANNUAL_EXPENSE_VALIDITY_YEARS["香港禁区纸"], 5);
});

test("new fee names remain canonical and use their validity defaults", () => {
  assert.equal(context.normalizeVehicleAnnualExpenseName("香港车辆牌费"), "香港车辆牌费");
  assert.equal(context.normalizeVehicleAnnualExpenseName("香港禁区纸"), "香港禁区纸");
  assert.equal(context.vehicleAnnualExpenseValidityYears("香港车辆牌费"), 1);
  assert.equal(context.vehicleAnnualExpenseValidityYears("香港禁区纸"), 5);
});

test("Hong Kong vehicle fees have separate tabs after the existing annual expense tabs", () => {
  assert.deepEqual(
    Array.from(context.annualTabs, (tab) => tab.key),
    ["insurance", "review", "plateHead", "hongKongVehicleLicense", "hongKongRestrictedZonePermit"]
  );
  assert.deepEqual(Array.from(context.annualTabs[3].names), ["香港车辆牌费"]);
  assert.deepEqual(Array.from(context.annualTabs[4].names), ["香港禁区纸"]);
  assert.match(context.annualTabs[3].label, /1年有效期/);
  assert.match(context.annualTabs[4].label, /5年有效期/);
});

test("adding an annual expense resets the form and opens the modal", () => {
  const openStart = source.indexOf("function openNewVehicleExpenseModal() {");
  const openEnd = source.indexOf("\n}", openStart) + 2;
  assert.ok(openStart >= 0 && openEnd > openStart);
  const calls = [];
  const openContext = vm.createContext({
    activeVehicleExpenseConfig: { value: { type: "annual" } },
    resetVehicleExpenseForm: (config) => calls.push(config),
    editingVehicleExpenseId: { value: "old-id" },
    vehicleExpenseModalOpen: { value: false }
  });
  vm.runInContext(`${source.slice(openStart, openEnd)}\nthis.openNewVehicleExpenseModal = openNewVehicleExpenseModal;`, openContext);
  openContext.openNewVehicleExpenseModal();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, "annual");
  assert.equal(openContext.editingVehicleExpenseId.value, null);
  assert.equal(openContext.vehicleExpenseModalOpen.value, true);
});
