import assert from "node:assert/strict";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import vm from "node:vm";
import express from "express";
import pg from "pg";

const source = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
const dbSource = fs.readFileSync(new URL("../db.js", import.meta.url), "utf8");
function section(text, start, end) {
  const offset = text.indexOf(start);
  const finish = text.indexOf(end, offset + start.length);
  assert.ok(offset >= 0 && finish > offset, start);
  return text.slice(offset, finish);
}

test("order fees survive partial edits, reject stale writes and roll back failed replacements", {
  skip: process.env.ORDER_FEE_TEST_DATABASE !== "1"
}, async () => {
  const schema = "codex_order_fee_test_" + crypto.randomBytes(8).toString("hex");
  const admin = new pg.Pool();
  let pool;
  let server;
  try {
    await admin.query("CREATE SCHEMA " + schema);
    pool = new pg.Pool({ options: "-c search_path=" + schema });
    await pool.query("CREATE TABLE customers (id TEXT PRIMARY KEY)");
    await pool.query(section(dbSource, "CREATE TABLE IF NOT EXISTS orders (", "CREATE TABLE IF NOT EXISTS dispatch_plans ("));
    await pool.query("INSERT INTO orders (no, customer, currency) VALUES ('O1', '测试客户', '人民币')");
    const app = express();
    app.use(express.json());
    const transactionClient = new AsyncLocalStorage();
    let failAudit = false;
    const context = vm.createContext({
      app, pool, Buffer, crypto, transactionClient,
      transactionStoreClient: (store) => store?.client || store,
      runAfterCommitCallbacks() {},
      userTextValue: (value) => String(value ?? "").trim(),
      canonicalExportFeeName: (value) => value,
      booleanFlag: (value, fallback = false) => value === undefined ? fallback : Boolean(value),
      parseJsonObjectText: (value) => JSON.parse(value || "{}"),
      normalizeOrderFeeCategory: (value) => value || "正常",
      ensureOrderFeeCostCurrencyColumn: async () => {},
      orderFeeInsertColumnSupport: async () => {
        const columns = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'order_fees'")).rows;
        const names = new Set(columns.map((row) => row.column_name));
        return Object.fromEntries(Object.entries({ clientKey: "client_key", costCurrency: "cost_currency", costHKD: "cost_hkd", costRMB: "cost_rmb", costPartsJson: "cost_parts_json", fxLinksJson: "fx_links_json", advanceAddress: "advance_address" }).map(([key, column]) => [key, names.has(column)]));
      },
      mapOrder: (row) => ({ ...row, currency: row.currency, status: row.status }),
      loadSpecialCustomerOrderLookup: async () => null,
      assertOrderVisibleForAccount: async (_row, req) => req.get("X-Test-Hidden") !== "1",
      orderDispatchLoadInfoLookup: async () => null,
      orderDispatchCandidateForOrder: () => null,
      mergeUnchangedOrderAssignmentFields: (body) => body,
      readOrderPayload: async (body, row) => ({ ...row, ...body, fees: Array.isArray(body.fees) ? body.fees : null }),
      resolveOrderCustomer: async () => true,
      ORDER_STATUS_TO_DISPATCH_STATUS: {},
      syncDispatchPlanRowsAssignmentFromOrder: async () => {},
      syncDispatchPlanRowsRemarkFromOrder: async () => {},
      auditChangeSummary: () => "修改订单",
      writeAudit: async (action, type, id, detail) => {
        if (failAudit && action === "update_fees") throw new Error("audit storage failure");
        await context.db.prepare("INSERT INTO audit_logs (action, entity_type, entity_id, detail) VALUES (?, ?, ?, ?)").run(action, type, id, detail);
      },
      lockOrderDispatchSync: async () => {
        await context.db.prepare("SELECT pg_advisory_xact_lock(?)").get(991126007);
      },
      updateOrderRow: async (no, item) => {
        await context.db.prepare("UPDATE orders SET receivable_hkd = ?, receivable_rmb = ?, remark = ? WHERE no = ?").run(item.receivableHKD, item.receivableRMB, item.remark || "", no);
      }
    });
    vm.runInContext([
      section(dbSource, "function isNamedParamObject", "export const db ="),
      section(dbSource, "export const db =", "export function afterCommit").replace("export const db", "globalThis.db"),
      section(source, "function normalizeOrderFeeAssigneeFields", "function mapAddressBook"),
      section(source, "function normalizeCostCenterCurrency", "function normalizeCostCenterValue"),
      section(source, "function parseJsonArrayText", "function mapDriverRouteAdjustRule"),
      section(source, "async function hydrateOrderFees", "async function attachTransportCustomerFeatureFlagsToOrders"),
      section(source, "function normalizeOrderFee(fee,", 'app.get("/api/orders/:no",'),
      "async function hydrateOrderRowsForApi(rows) { return hydrateOrderFees(rows); }",
      'globalThis.saveFees = db.transaction(async (fees) => saveOrderFees("O1", fees, "人民币"));',
      section(source, 'app.get("/api/orders/:no",', 'app.patch("/api/orders/:no/status",')
    ].join("\n"), context);
    app.use((error, _req, res, _next) => res.status(500).json({ message: error.message }));
    server = http.createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + server.address().port + "/api/orders/O1";
    async function request(method = "GET", body, headers = {}) {
      const response = await fetch(url, {
        method, headers: { "Content-Type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    }
    const initialFees = [
      { name: "中港运费", unitPrice: 850, currency: "人民币", cost: 450, costManual: true, clientKey: "freight" },
      { name: "香港过磅费", unitPrice: 60, currency: "港币", clientKey: "weighing" }
    ];
    await context.saveFees(initialFees);
    const opened = await request();
    assert.equal(opened.status, 200);
    assert.equal(opened.body.feesLoaded, true);
    assert.equal(opened.body.fees.length, 2);
    assert.ok(opened.body.feesVersion);
    assert.equal((await request("GET", undefined, { "X-Test-Hidden": "1" })).status, 403);
    const originalIds = opened.body.fees.map((fee) => fee.id);
    const partial = await request("PATCH", { remark: "只改排车备注" });
    assert.equal(partial.status, 200);
    assert.deepEqual(partial.body.fees.map((fee) => fee.id), originalIds);
    assert.equal(partial.body.feesVersion, opened.body.feesVersion);

    // Older fees may have an amount without a matching unit price/manual flag.
    // Dispatch and customs-link edits must not recalculate their saved totals.
    await pool.query("UPDATE order_fees SET unit_price = 0, amount = 875 WHERE name = '中港运费'");
    await pool.query("UPDATE orders SET receivable_rmb = 875, receivable_hkd = 60 WHERE no = 'O1'");
    const legacyPartial = await request("PATCH", { remark: "历史订单只改备注", receivableRMB: 0, receivableHKD: 0 });
    assert.equal(legacyPartial.status, 200);
    let storedTotals = (await pool.query("SELECT receivable_hkd, receivable_rmb FROM orders WHERE no = 'O1'")).rows[0];
    assert.equal(storedTotals.receivable_rmb, 875);
    assert.equal(storedTotals.receivable_hkd, 60);
    assert.deepEqual(legacyPartial.body.fees.map((fee) => fee.id), originalIds);
    assert.equal(legacyPartial.body.fees[0].amount, 875);
    assert.equal(legacyPartial.body.fees[0].unitPrice, 0);
    await context.saveFees(initialFees);
    const refreshed = await request();
    const blank = { fees: [{ name: "中港运费", unitPrice: 0 }] };
    assert.equal((await request("PATCH", blank)).status, 409);
    assert.equal((await request()).body.fees.length, 2);

    const saved = await request("PATCH", { fees: [...initialFees, { name: "停车费", unitPrice: 180, currency: "港币" }], feesVersion: refreshed.body.feesVersion });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.fees.length, 3);
    const conflict = await request("PATCH", { ...blank, feesVersion: opened.body.feesVersion });
    assert.equal(conflict.status, 409);
    assert.match(conflict.body.message, /已被其他操作更新/);
    assert.equal((await request()).body.fees.length, 3);
    const audit = await pool.query("SELECT detail FROM audit_logs WHERE action = 'update_fees'");
    assert.equal(audit.rowCount, 1);
    assert.equal(JSON.parse(audit.rows[0].detail).before.length, 2);
    assert.equal(JSON.parse(audit.rows[0].detail).after.length, 3);

    const concurrent = await Promise.all([900, 950].map((unitPrice) => request("PATCH", {
      fees: [{ ...initialFees[0], unitPrice }], feesVersion: saved.body.feesVersion
    })));
    assert.deepEqual(concurrent.map((result) => result.status).sort(), [200, 409]);
    const current = (await request()).body;
    failAudit = true;
    const failed = await request("PATCH", { fees: [], feesVersion: current.feesVersion });
    assert.equal(failed.status, 500);
    assert.equal((await request()).body.feesVersion, current.feesVersion, "fees and their audit must roll back together");
    failAudit = false;
    const cleared = await request("PATCH", { fees: [], feesVersion: current.feesVersion });
    assert.equal(cleared.status, 200, "intentional removal remains supported");
    assert.equal(cleared.body.fees.length, 0);
    const totals = (await pool.query("SELECT receivable_hkd, receivable_rmb FROM orders WHERE no = 'O1'")).rows[0];
    assert.equal(totals.receivable_hkd, 0);
    assert.equal(totals.receivable_rmb, 0);

    await pool.query("UPDATE orders SET receivable_hkd = 100, receivable_rmb = 200 WHERE no = 'O1'");
    const legacyNoFees = await request("PATCH", { remark: "无费用明细的历史订单", receivableHKD: 0, receivableRMB: 0 });
    assert.equal(legacyNoFees.status, 200);
    storedTotals = (await pool.query("SELECT receivable_hkd, receivable_rmb FROM orders WHERE no = 'O1'")).rows[0];
    assert.equal(storedTotals.receivable_hkd, 100);
    assert.equal(storedTotals.receivable_rmb, 200);

    // Simulate an old schema locally; no maintenance or ALTER is needed by API.
    await pool.query("ALTER TABLE order_fees DROP COLUMN client_key, DROP COLUMN cost_currency, DROP COLUMN cost_hkd, DROP COLUMN cost_rmb, DROP COLUMN cost_parts_json, DROP COLUMN fx_links_json, DROP COLUMN advance_address");
    const oldSchema = await request();
    assert.equal(oldSchema.body.feesLoaded, true);
    const legacySaved = await request("PATCH", { fees: initialFees, feesVersion: oldSchema.body.feesVersion });
    assert.equal(legacySaved.status, 200);
    assert.equal(legacySaved.body.fees.length, 2);
    assert.equal(legacySaved.body.fees[0].amount, 850);
    assert.equal(legacySaved.body.fees[0].currency, "人民币");
    assert.ok(legacySaved.body.feesVersion);
  } finally {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (pool) await pool.end();
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
  }
});
