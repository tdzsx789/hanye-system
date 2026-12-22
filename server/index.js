import cors from "cors";
import ExcelJS from "exceljs";
import express from "express";
import OSS from "ali-oss";
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import {
  ACCOUNT_ROLES,
  accountPermissionsForAccount,
  accountPermissionsForRole,
  allowedModulesForAccount,
  allowedModulesForRole,
  canAccessModule,
  hashPassword,
  normalizeAccountRole,
  roleLevelFor,
  verifyPassword
} from "./auth.js";
import PDFDocument from "pdfkit";
import { afterCommit, db, databaseInfo, listenRealtimeEvents, publishRealtimeEvent, setAppSetting, startupDatabaseMaintenanceEnabled, withAdvisoryLock, writeAudit as writeAuditRecord } from "./db.js";
import { createRealtimeHub, realtimeEventFromAudit } from "./realtime.js";

const app = express();
const port = Number(process.env.PORT || 5174);
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const SHARED_DIRECTION = "进出口通用";
const extraCorsOrigins = new Set(
  String(process.env.CORS_ORIGINS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
);
const SAFE_FILE_TYPES = [
  { extensions: [".png"], mimes: ["image/png"] },
  { extensions: [".jpg", ".jpeg"], mimes: ["image/jpeg", "image/pjpeg"] },
  { extensions: [".webp"], mimes: ["image/webp"] },
  { extensions: [".gif"], mimes: ["image/gif"] },
  { extensions: [".bmp"], mimes: ["image/bmp", "image/x-ms-bmp"] },
  { extensions: [".tif", ".tiff"], mimes: ["image/tiff"] },
  { extensions: [".avif"], mimes: ["image/avif"] },
  { extensions: [".heic"], mimes: ["image/heic", "image/heif"] },
  { extensions: [".heif"], mimes: ["image/heif", "image/heic"] },
  { extensions: [".svg"], mimes: ["image/svg+xml"] },
  { extensions: [".pdf"], mimes: ["application/pdf"] },
  {
    extensions: [".xls"],
    mimes: ["application/vnd.ms-excel", "application/octet-stream", "application/xls", ""]
  },
  {
    extensions: [".xlsx"],
    mimes: [
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/octet-stream",
      "application/zip",
      ""
    ]
  },
  { extensions: [".csv"], mimes: ["text/csv", "application/csv", "application/octet-stream", ""] }
];
const PREVIEW_MIMES = new Set(SAFE_FILE_TYPES.flatMap((item) => item.mimes));
const AUTH_TOKEN_TTL_SECONDS = Number(process.env.AUTH_TOKEN_TTL_SECONDS || 7 * 24 * 60 * 60);
const VEHICLE_PROFIT_EXCHANGE_RATE_MODULES = ["bossVehicleProfit", "bossSupplierProfit", "bossDashboard", "bossCompanyProfit", "financeWages", "financeSupplierStatements", "financeCustomsStatements"];
const COMPANY_EXPENSE_MODULES = ["bossCompanyExpenses", "bossDashboard", "bossCompanyProfit"];
const BOSS_CENTER_READ_MODULES = ["bossDashboard", "bossUnreceived", "bossCompanyProfit", "bossVehicleProfit", "bossSupplierProfit", "bossCompanyExpenses"];
const ORDER_CREATE_LOCK_ID = 524460;
const ORDER_DISPATCH_SYNC_LOCK_ID = 524462;
const VEHICLE_EXPENSE_CREATE_LOCK_NAMESPACE = 524461;
const CUSTOMS_BUSINESS_CREATE_LOCK_NAMESPACE = 524463;
const CUSTOMS_BUSINESS_DUPLICATE_WINDOW_SECONDS = 60;
const AUTH_SECRET = process.env.HANYE_AUTH_SECRET || process.env.AUTH_SECRET || "hanye-system-local-dev-secret";
const VEHICLE_EXPENSE_TYPES = new Set(["fuel", "repair", "annual", "other"]);
const VEHICLE_ANNUAL_EXPENSE_NAMES = new Set([
  "大陆保险",
  "香港保险",
  "中检年审(行驶证)",
  "香港年审",
  "牌头费",
  "香港车辆牌费",
  "香港禁区纸"
]);
const VEHICLE_ANNUAL_EXPENSE_MONTH_BASED_NAMES = new Set(["牌头费"]);
const VEHICLE_ANNUAL_EXPENSE_VALIDITY_YEARS = new Map([
  ["香港车辆牌费", 1],
  ["香港禁区纸", 5]
]);
const VEHICLE_ANNUAL_EXPENSE_NAME_ALIASES = new Map([
  ["大陆保险费", "大陆保险"],
  ["香港保险费", "香港保险"],
  ["大陆年审", "中检年审(行驶证)"],
  ["大陆年审费", "中检年审(行驶证)"],
  ["香港年审费", "香港年审"],
  ["保险费", "大陆保险"],
  ["年审费", "中检年审(行驶证)"]
]);
const VEHICLE_ANNUAL_EXPENSE_REMINDER_FIELDS = new Map([
  ["大陆保险", "mainland_insurance_date"],
  ["香港保险", "hk_insurance_date"],
  ["中检年审(行驶证)", "mainland_review_date"],
  ["香港年审", "hk_review_date"]
]);
const VEHICLE_PROFIT_DEFAULT_EXCHANGE_RATE = 0.88;
const OWN_VEHICLE_SOURCE = "汉业物流";
const LEGACY_OWN_VEHICLE_SOURCE = "本公司车辆";
const OSS_ACCESS_KEY_ID = String(process.env.OSS_ACCESS_KEY_ID || process.env.ALIYUN_ACCESS_KEY_ID || process.env.ALIBABA_CLOUD_ACCESS_KEY_ID || "").trim();
const OSS_ACCESS_KEY_SECRET = String(process.env.OSS_ACCESS_KEY_SECRET || process.env.ALIYUN_ACCESS_KEY_SECRET || process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || "").trim();
const OSS_BUCKET = String(process.env.OSS_BUCKET || "").trim();
const OSS_REGION = String(process.env.OSS_REGION || "").trim();
const OSS_ENDPOINT = String(process.env.OSS_ENDPOINT || "").trim();
const OSS_KEY_PREFIX = String(process.env.OSS_KEY_PREFIX || "hanye-system/uploads").trim();
const OSS_SIGNED_URL_EXPIRES_SECONDS = Math.max(60, Number(process.env.OSS_SIGNED_URL_EXPIRES_SECONDS || 60 * 60));
const OSS_REQUEST_TIMEOUT_MS = Math.max(10_000, Number(process.env.OSS_REQUEST_TIMEOUT_MS || 60_000));
const OSS_READ_RETRY_MAX = Math.max(0, Math.min(5, Number(process.env.OSS_READ_RETRY_MAX || 2)));
const OSS_READ_RETRY_DELAY_MS = Math.max(100, Math.min(5_000, Number(process.env.OSS_READ_RETRY_DELAY_MS || 500)));
const ORDER_LIST_LOOKUP_CACHE_TTL_MS = Math.max(
  1_000,
  Math.min(30_000, Number(process.env.ORDER_LIST_LOOKUP_CACHE_TTL_MS || 8_000))
);
const STATEMENT_RECEIPT_READ_CONCURRENCY = Math.max(
  1,
  Math.min(8, Number(process.env.STATEMENT_RECEIPT_READ_CONCURRENCY || 6))
);
const OSS_CONFIG_REQUESTED = Boolean(OSS_BUCKET || OSS_REGION || OSS_ENDPOINT || OSS_ACCESS_KEY_ID || OSS_ACCESS_KEY_SECRET);
const OSS_ENABLED = Boolean(OSS_BUCKET && (OSS_REGION || OSS_ENDPOINT) && OSS_ACCESS_KEY_ID && OSS_ACCESS_KEY_SECRET);
const ossClient = OSS_ENABLED ? new OSS({
  accessKeyId: OSS_ACCESS_KEY_ID,
  accessKeySecret: OSS_ACCESS_KEY_SECRET,
  bucket: OSS_BUCKET,
  cname: truthyEnv(process.env.OSS_CNAME),
  endpoint: OSS_ENDPOINT || undefined,
  internal: truthyEnv(process.env.OSS_INTERNAL),
  region: OSS_REGION || undefined,
  secure: !falsyEnv(process.env.OSS_SECURE),
  timeout: OSS_REQUEST_TIMEOUT_MS
}) : null;
const fileStorageProvider = ossClient ? "oss" : "oss-unconfigured";
const auditActorContext = new AsyncLocalStorage();
let realtimeHub = null;
const orderListLookupCache = new Map();
let orderListLookupCacheVersion = 0;

function clearOrderListLookupCache() {
  orderListLookupCacheVersion += 1;
  orderListLookupCache.clear();
}

async function cachedOrderListLookup(key, loader) {
  const now = Date.now();
  const version = orderListLookupCacheVersion;
  const cached = orderListLookupCache.get(key);
  if (cached?.value && now - cached.createdAt < ORDER_LIST_LOOKUP_CACHE_TTL_MS) {
    return cached.value;
  }
  if (cached?.promise) return cached.promise;
  const promise = Promise.resolve()
    .then(loader)
    .then((value) => {
      if (version === orderListLookupCacheVersion) {
        orderListLookupCache.set(key, { value, createdAt: Date.now() });
      }
      return value;
    })
    .catch((error) => {
      if (version === orderListLookupCacheVersion && orderListLookupCache.get(key)?.promise === promise) {
        orderListLookupCache.delete(key);
      }
      throw error;
    });
  orderListLookupCache.set(key, { promise, createdAt: now });
  return promise;
}

function auditActorFromAccount(account = {}) {
  return String(account.name || account.displayName || account.username || "").trim() || "admin";
}

async function writeAudit(action, entityType, entityId, detail = "") {
  const actor = auditActorContext.getStore() || "admin";
  await writeAuditRecord(action, entityType, entityId, detail, actor);
  const event = realtimeEventFromAudit({ action, entityType, entityId, detail, actor });
  if (event) {
    afterCommit(async () => {
      realtimeHub?.broadcast(event);
      await publishRealtimeEvent(event);
    });
  }
}

if (OSS_CONFIG_REQUESTED && !OSS_ENABLED) {
  console.warn("OSS config is incomplete. File uploads are disabled until OSS is configured.");
} else if (!OSS_ENABLED) {
  console.warn("OSS is required for file storage. File uploads are disabled until OSS is configured.");
}

function truthyEnv(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").trim().toLowerCase());
}

function falsyEnv(value) {
  return ["0", "false", "no", "off"].includes(String(value || "").trim().toLowerCase());
}

function base64UrlEncode(value) {
  return Buffer.from(value).toString("base64url");
}

function base64UrlJson(value) {
  return base64UrlEncode(JSON.stringify(value));
}

function signTokenPayload(encodedHeader, encodedPayload) {
  return crypto
    .createHmac("sha256", AUTH_SECRET)
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest("base64url");
}

function createAuthToken(account) {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + AUTH_TOKEN_TTL_SECONDS;
  const header = base64UrlJson({ alg: "HS256", typ: "JWT" });
  const payload = base64UrlJson({
    sub: String(account.id),
    username: account.username,
    role: normalizeAccountRole(account.role),
    iat: now,
    exp: expiresAt
  });
  return {
    token: `${header}.${payload}.${signTokenPayload(header, payload)}`,
    expiresAt: new Date(expiresAt * 1000).toISOString()
  };
}

function verifyAuthToken(token = "") {
  const [header, payload, signature] = String(token || "").split(".");
  if (!header || !payload || !signature) return null;
  const expected = signTokenPayload(header, payload);
  const expectedBytes = Buffer.from(expected);
  const signatureBytes = Buffer.from(signature);
  if (expectedBytes.length !== signatureBytes.length || !crypto.timingSafeEqual(expectedBytes, signatureBytes)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed?.sub || !parsed?.username || Number(parsed.exp || 0) <= Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function bearerTokenFromRequest(req) {
  const header = String(req.headers.authorization || "");
  if (header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  return String(req.query.token || "").trim();
}

function normalizeTransportMode(value = "") {
  const text = String(value || "").trim();
  if (text === "香港司机直送") return "单司机";
  if (text === "香港司机 + 大陆骑师接驳") return "双司机";
  if (text === "口岸交货") return "口岸转国内车";
  return ["单司机", "双司机", "口岸转国内车"].includes(text) ? text : "";
}

function normalizePortText(value = "") {
  return String(value || "")
    .replace(/\s*(?:海关|海關)\s*$/u, "")
    .trim();
}

function booleanFlag(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const text = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on", "过磅"].includes(text)) return true;
  if (["0", "false", "no", "off", "不用过磅"].includes(text)) return false;
  return fallback;
}

const NON_ADMIN_DELETABLE_ORDER_STATUSES = new Set(["预排", "已派车"]);
const NON_ADMIN_DELETABLE_DISPATCH_STATUSES = new Set(["预排", "已派车"]);
const DISPATCH_PLAN_DEFAULT_STATUS = "预排";
const DISPATCH_STATUS_OPTIONS = ["预排", "已派车", "通关中", "已签收", "异常滞留"];
const DISPATCH_STATUS_TO_ORDER_STATUS = {
  "预排": "预排",
  "待预排": "预排",
  "已预排": "预排",
  "已派车": "预排",
  "通关中": "通关中",
  "已签收": "已签收",
  "异常滞留": "费用待确认"
};
const ORDER_STATUS_TO_DISPATCH_STATUS = {
  "预排": "预排",
  "正常": "预排",
  "通关中": "通关中",
  "已签收": "已签收",
  "费用待确认": "异常滞留"
};
const ORDER_STATUS_OPTIONS = ["待确认", "预排", "正常", "通关中", "已签收", "已审核", "缺票据", "费用待确认"];
const ORDER_STATUS_RANK = {
  "待确认": 10,
  "预排": 20,
  "正常": 25,
  "已派车": 30,
  "通关中": 40,
  "缺票据": 45,
  "费用待确认": 50,
  "已签收": 60,
  "已审核": 70
};
const ORDER_SIGN_BASE_REQUIRED_FIELDS = [
  { keys: ["dispatchNo", "dispatch_no"], label: "排车单号" },
  { keys: ["businessType", "business_type"], label: "业务类型" },
  { keys: ["tonnage"], label: "吨位" },
  { keys: ["quantity"], label: "件数/板数" },
  { keys: ["vehicleSource", "vehicle_source"], label: "车辆来源" },
  { keys: ["plate"], label: "车牌" },
  { keys: ["date", "order_date"], label: "订单日期" }
];

function isKenfaCustomer(customer = {}, fallbackName = "") {
  const shortName = String(customer?.shortName || customer?.short_name || "").trim();
  const name = String(customer?.name || fallbackName || "").trim();
  return shortName === "肯发" || (!shortName && name === "肯发");
}

function requestHasAdminOrderDeletePermission(req) {
  const username = String(req.account?.username || "").trim().toLowerCase();
  return normalizeAccountRole(req.account?.role) === "管理员" || username === "liaomufeng";
}

function requestCanManageOrderAudit(req) {
  return ["财务", "管理员"].includes(normalizeAccountRole(req.account?.role));
}

function requestCanViewSpecialCustomerOrders(req) {
  return ["财务", "管理员"].includes(normalizeAccountRole(req.account?.role));
}

function normalizeDispatchPlanStatus(status = "") {
  const text = String(status || "").trim();
  if (text === "待预排" || text === "已预排") return DISPATCH_PLAN_DEFAULT_STATUS;
  if (text === "完成结算") return "已签收";
  return DISPATCH_STATUS_OPTIONS.includes(text) ? text : DISPATCH_PLAN_DEFAULT_STATUS;
}

function normalizeOrderStatus(status = "", fallback = "待确认") {
  const text = String(status || "").trim();
  if (text === "已派车") return "预排";
  if (ORDER_STATUS_OPTIONS.includes(text)) return text;
  return fallback;
}

function orderSignRequirementForCustomer(customer = {}, fallbackName = "") {
  const tripNo = booleanFlag(customer?.tripNoRequired ?? customer?.trip_no_required, false);
  const sixSheetNo = booleanFlag(customer?.sixSheetNoRequired ?? customer?.six_sheet_no_required, false);
  return tripNo || sixSheetNo ? { tripNo, sixSheetNo } : null;
}

async function orderDispatchSignFallbackValues(order = {}) {
  const orderNo = String(order.no || order.order_no || "").trim();
  const dispatchNo = String(order.dispatchNo || order.dispatch_no || "").trim();
  const dispatchGroupId = String(order.dispatchGroupId || order.dispatch_group_id || "").trim();
  if (!orderNo && !dispatchNo && !dispatchGroupId) return {};

  let matched = null;
  const consider = (row = {}, planDate = "", priority = 0) => {
    if (!dispatchRowMatchesRefs(row, orderNo, dispatchNo, dispatchGroupId)) return;
    const candidate = {
      dispatchNo: String(row.dispatchNo || row.dispatch_no || "").trim(),
      businessType: userTextValue(row.businessType || row.business_type || ""),
      port: normalizePortText(row.port || ""),
      direction: userTextValue(row.direction),
      tonnage: userTextValue(row.tonnage),
      quantity: userTextValue(row.quantity),
      vehicleSource: normalizeVehicleSource(row.vehicleSource || row.vehicle_source || ""),
      plate: normalizePlateText(row.plate),
      date: dispatchRowBusinessDate(row, planDate),
      createdAt: dispatchRowCreatedAt(row, planDate),
      priority,
      statusRank: dispatchRowStatusRank(row)
    };
    if (isPreferredDispatchDateCandidate(candidate, matched)) matched = candidate;
  };

  const plans = await db.prepare("SELECT plan_date, rows_json FROM dispatch_plans").all();
  for (const plan of plans) {
    parseDispatchPlanRowsJson(plan.rows_json).forEach((row) => consider(row, plan.plan_date, 2));
  }
  const recycleRows = await db.prepare(`
    SELECT plan_date, row_json
    FROM dispatch_plan_recycle
    ORDER BY restored_at NULLS FIRST, deleted_at DESC, id DESC
  `).all();
  for (const recycle of recycleRows) {
    const row = normalizeDispatchRecycleRow(parseDispatchPlanRowJson(recycle.row_json), recycle.plan_date);
    consider(row, recycle.plan_date, 1);
  }

  if (!matched) return {};
  return {
    dispatchNo: matched.dispatchNo || "",
    dispatch_no: matched.dispatchNo || "",
    businessType: matched.businessType || "",
    business_type: matched.businessType || "",
    port: matched.port || "",
    direction: matched.direction || "",
    tonnage: matched.tonnage || "",
    quantity: matched.quantity || "",
    vehicleSource: matched.vehicleSource || "",
    vehicle_source: matched.vehicleSource || "",
    plate: matched.plate || "",
    date: matched.date || "",
    order_date: matched.date || ""
  };
}

async function missingOrderSignRequiredFieldLabels(order = {}, customer = {}) {
  const fallback = await orderDispatchSignFallbackValues(order);
  const labels = ORDER_SIGN_BASE_REQUIRED_FIELDS
    .filter((field) => {
      const sourceKey = field.keys[0];
      const values = order?._signRequiredValues && Object.prototype.hasOwnProperty.call(order._signRequiredValues, sourceKey)
        ? [order._signRequiredValues[sourceKey]]
        : field.keys.map((key) => {
            const currentValue = order?.[key];
            return String(currentValue ?? "").trim() ? currentValue : fallback?.[key];
          });
      return !values.some((value) => String(value ?? "").trim());
    })
    .map((field) => field.label);
  const requirement = orderSignRequirementForCustomer(customer, order.customer);
  if (isKenfaCustomer(customer, order.customer) && !String(order.weight || "").trim()) {
    labels.push("重量");
  }
  const operatingUnitRequired = booleanFlag(customer?.operatingUnitEnabled ?? customer?.operating_unit_enabled, false);
  if (operatingUnitRequired && !String(order.operatingUnit || order.operating_unit || "").trim()) {
    labels.push("经营单位");
  }
  const tripNoEnabled = booleanFlag(order.tripNoEnabled ?? order.trip_no_enabled, false);
  const sixSheetNoEnabled = booleanFlag(order.sixSheetEnabled ?? order.six_sheet_enabled, false);
  if (requirement?.tripNo && (!tripNoEnabled || !String(order.tripNo || order.trip_no || "").trim())) labels.push("车次号");
  if (requirement?.sixSheetNo && (!sixSheetNoEnabled || !String(order.sixSheetNo || order.six_sheet_no || "").trim())) labels.push("六联单号");
  return Array.from(new Set(labels));
}

function orderSignRequiredMessage(labels = []) {
  return labels.length ? `请先填写${labels.join(labels.length > 2 ? "、" : "和")}后再签收` : "";
}

function orderStatusRank(status = "") {
  return ORDER_STATUS_RANK[normalizeOrderStatus(status, "")] || 0;
}

function orderStatusRollbackAllowed(currentStatus = "", nextStatus = "") {
  const current = normalizeOrderStatus(currentStatus, "");
  const next = normalizeOrderStatus(nextStatus, "");
  if (current !== "已签收") return false;
  return ["通关中", "费用待确认"].includes(next);
}

function shouldPreventOrderStatusDowngrade(currentStatus = "", nextStatus = "") {
  const current = normalizeOrderStatus(currentStatus, "");
  const next = normalizeOrderStatus(nextStatus, "");
  if (!current || !next || current === next) return false;
  if (current === "已审核") return true;
  if (orderStatusRollbackAllowed(current, next)) return false;
  if (["通关中", "费用待确认", "缺票据", "已签收"].includes(current)) {
    return orderStatusRank(next) < orderStatusRank(current);
  }
  return false;
}

app.disable("x-powered-by");

app.use(cors({
  origin(origin, callback) {
    if (!origin) {
      callback(null, true);
      return;
    }

    const allowed =
      extraCorsOrigins.has("*") ||
      extraCorsOrigins.has(origin) ||
      origin === "http://127.0.0.1:5173" ||
      origin === "http://localhost:5173" ||
      origin === "http://127.0.0.1:8080" ||
      origin === "http://localhost:8080" ||
      origin === "https://oa.hanyeltd.com" ||
      origin === "http://oa.hanyeltd.com" ||
      origin === "https://524458.cn" ||
      origin === "https://www.524458.cn" ||
      origin === "http://524458.cn" ||
      origin === "http://www.524458.cn" ||
      /^http:\/\/192\.168\.\d{1,3}\.\d{1,3}:5173$/.test(origin) ||
      /^http:\/\/10\.\d{1,3}\.\d{1,3}\.\d{1,3}:5173$/.test(origin) ||
      /^http:\/\/172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}:5173$/.test(origin);

    callback(null, allowed);
  }
}));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cache-Control", "no-store");
  next();
});
app.use((req, res, next) => {
  next();
});
app.use(express.json({ limit: "12mb" }));

function todayInputValue() {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function normalizeVehicleSource(value = "") {
  const text = String(value || "").trim();
  if (text === LEGACY_OWN_VEHICLE_SOURCE) return OWN_VEHICLE_SOURCE;
  return text;
}

function normalizeEffectiveDate(value = "", fallback = todayInputValue()) {
  const text = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : fallback;
}

function customsBusinessCustomFieldName(field = {}) {
  return userTextValue(field?.name ?? field?.label ?? field?.key ?? "");
}

const TRANSPORT_CUSTOMS_DECLARATION_NO_FLAG_FIELD = "__transport_customs_declaration_no_enabled__";
// 旧生产库可能还没有 customers.vat_rate。将税点放入已有 JSON 字段，避免保存后丢失。
const TRANSPORT_CUSTOMER_VAT_RATE_FIELD = "__transport_customer_vat_rate__";
const ORDER_CUSTOMS_DECLARATION_NOS_REMARK_PATTERN = "运输(客户)?报关单号[：:]";

function normalizeOrderCustomsDeclarationNos(value = []) {
  const source = Array.isArray(value) ? value : String(value || "").split(/[\r\n,，;；、]+/);
  return [...new Set(source.map((item) => userTextValue(item)).filter(Boolean))].slice(0, 100);
}

function orderCustomsDeclarationNosFromColumn(value = "") {
  if (Array.isArray(value)) return normalizeOrderCustomsDeclarationNos(value);
  const text = String(value || "").trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return normalizeOrderCustomsDeclarationNos(parsed);
  } catch {}
  return normalizeOrderCustomsDeclarationNos(text);
}

function orderCustomsDeclarationRemarkEntries(remark = "") {
  const text = String(remark || "");
  const entries = [];
  const markers = [...text.matchAll(new RegExp(`${ORDER_CUSTOMS_DECLARATION_NOS_REMARK_PATTERN}[ \\t]*`, "g"))];
  let searchFrom = 0;
  for (let markerIndex = 0; markerIndex < markers.length; markerIndex += 1) {
    const marker = markers[markerIndex];
    const start = marker.index;
    if (start < searchFrom) continue;
    const valueStart = start + marker[0].length;
    let end = valueStart;
    let values = [];

    if (text[valueStart] === "[") {
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let index = valueStart; index < text.length && text[index] !== "\n"; index += 1) {
        const character = text[index];
        if (inString) {
          if (escaped) escaped = false;
          else if (character === "\\") escaped = true;
          else if (character === '"') inString = false;
          continue;
        }
        if (character === '"') inString = true;
        else if (character === "[") depth += 1;
        else if (character === "]") {
          depth -= 1;
          if (depth === 0) {
            end = index + 1;
            try {
              const parsed = JSON.parse(text.slice(valueStart, end));
              if (Array.isArray(parsed)) values = normalizeOrderCustomsDeclarationNos(parsed);
            } catch {}
            break;
          }
        }
      }
    }

    if (end === valueStart) {
      const nextPrefix = markers[markerIndex + 1]?.index ?? -1;
      const nextLine = text.indexOf("\n", valueStart);
      end = [nextPrefix, nextLine]
        .filter((position) => position >= 0)
        .reduce((earliest, position) => Math.min(earliest, position), text.length);
      values = normalizeOrderCustomsDeclarationNos(text.slice(valueStart, end).replace(/\r$/, "").trim());
    }
    entries.push({ start, end, values });
    searchFrom = Math.max(valueStart, end);
  }
  return entries;
}

function orderCustomsDeclarationNosFromRemark(remark = "") {
  return normalizeOrderCustomsDeclarationNos(
    orderCustomsDeclarationRemarkEntries(remark).flatMap((entry) => entry.values)
  );
}

function orderCustomsDeclarationNosFromRecord(record = {}) {
  const storedValues = orderCustomsDeclarationNosFromColumn(
    record.customs_declaration_nos ?? record.customsDeclarationNos
  );
  return storedValues.length ? storedValues : orderCustomsDeclarationNosFromRemark(record.remark || "");
}

function stripOrderCustomsDeclarationNosRemark(remark = "") {
  const text = String(remark || "");
  const entries = orderCustomsDeclarationRemarkEntries(text);
  const lines = text.split(/\r?\n/);
  const result = [];
  let lineStart = 0;
  lines.forEach((line) => {
    const lineEnd = lineStart + line.length;
    const lineEntries = entries
      .filter((entry) => entry.start >= lineStart && entry.start < lineEnd)
      .sort((left, right) => right.start - left.start);
    let cleanLine = line;
    lineEntries.forEach(({ start, end }) => {
      cleanLine = `${cleanLine.slice(0, start - lineStart)}${cleanLine.slice(end - lineStart)}`;
    });
    if (!lineEntries.length || cleanLine.trim()) result.push(cleanLine);
    lineStart = lineEnd + (text.startsWith("\r\n", lineEnd) ? 2 : (text[lineEnd] === "\n" ? 1 : 0));
  });
  return result.join("\n").trim();
}

function orderRemarkForStorage(remark = "", declarationNos = [], hasStructuredColumn = false) {
  const cleanRemark = stripOrderCustomsDeclarationNosRemark(remark);
  if (hasStructuredColumn) return cleanRemark;
  const values = normalizeOrderCustomsDeclarationNos(declarationNos);
  if (!values.length) return cleanRemark;
  const legacyValue = `运输客户报关单号：${JSON.stringify(values)}`;
  return [cleanRemark, legacyValue].filter(Boolean).join("\n");
}

function transportCustomsDeclarationNoEnabled(customFields = []) {
  return normalizeCustomsBusinessCustomFields(customFields)
    .some((field) => customsBusinessCustomFieldName(field) === TRANSPORT_CUSTOMS_DECLARATION_NO_FLAG_FIELD
      && integerField(field.value) > 0);
}

function transportCustomerVatRateFromCustomFields(customFields = []) {
  const source = Array.isArray(customFields) ? customFields : parseJsonArrayText(customFields);
  const field = source.find((item) => customsBusinessCustomFieldName(item) === TRANSPORT_CUSTOMER_VAT_RATE_FIELD);
  return normalizeCustomerVatRate(field?.value ?? field?.amount ?? field?.fee);
}

function withTransportCustomerVatRateFallback(customFields = [], vatRate = 0) {
  const source = Array.isArray(customFields) ? customFields : [];
  const fields = source.filter((field) => customsBusinessCustomFieldName(field) !== TRANSPORT_CUSTOMER_VAT_RATE_FIELD);
  const normalizedRate = normalizeCustomerVatRate(vatRate);
  if (normalizedRate > 0) fields.push({ name: TRANSPORT_CUSTOMER_VAT_RATE_FIELD, value: normalizedRate });
  return fields;
}

function mapCustomer(row) {
  const customerCategory = row.type === "客户" && row.customer_category === "报关客户" ? "报关客户" : row.type === "客户" ? "运输客户" : "";
  const customsDefaults = {
    customsHomeItemCount: 6,
    customsPageItemCount: 14,
    customsImportHomeFee: 100,
    customsExportHomeFee: 150,
    customsImportPageFee: 30,
    customsExportPageFee: 30,
    customsProductionCertificateFee: 150,
    customsInspectionFee: 0,
    customsManifestFee: 0,
    customsVerificationFee: 0
  };
  const rawCustomsCustomFields = Array.isArray(row.customs_custom_fields)
    ? row.customs_custom_fields
    : parseJsonArrayText(row.customs_custom_fields);
  const customsCustomFields = normalizeCustomsBusinessCustomFields(rawCustomsCustomFields);
  const customsCustomFieldMap = new Map(
    customsCustomFields.map((field) => [customsBusinessCustomFieldName(field), integerField(field.value)])
  );
  const storedVatRate = normalizeCustomerVatRate(row.vat_rate);
  const fallbackVatRate = customerCategory === "运输客户"
    ? transportCustomerVatRateFromCustomFields(rawCustomsCustomFields)
    : 0;
  return {
    id: row.id,
    type: row.type,
    customerCategory,
    name: row.name,
    shortName: row.short_name || "",
    customsCustomerType: row.customs_customer_type || "",
    province: row.province || "广东省",
    city: row.city,
    address: row.address || "",
    term: row.term,
    settlementCurrency: row.settlement_currency || (row.type === "客户" ? "人民币结算" : ""),
    taxNo: row.tax_no || "",
    contact: row.contact || "",
    mobile: row.mobile || "",
    driverWageAdjustHKD: row.driver_wage_adjust_hkd || 0,
    defaultTemplateId: row.default_template_id || "",
    receivableRMB: row.receivable_rmb,
    receivableHKD: row.receivable_hkd,
    recentOrder: row.recent_order,
    customsHomeItemCount: Number(row.customs_home_item_count ?? customsDefaults.customsHomeItemCount),
    customsPageItemCount: Number(row.customs_page_item_count ?? customsDefaults.customsPageItemCount),
    customsImportHomeFee: Number(row.customs_import_home_fee ?? customsDefaults.customsImportHomeFee),
    customsExportHomeFee: Number(row.customs_export_home_fee ?? customsDefaults.customsExportHomeFee),
    customsImportPageFee: Number(row.customs_import_page_fee ?? customsDefaults.customsImportPageFee),
    customsExportPageFee: Number(row.customs_export_page_fee ?? customsDefaults.customsExportPageFee),
    customsProductionCertificateFee: Number(customsCustomFieldMap.get("产证地") ?? row.customs_production_certificate_fee ?? customsDefaults.customsProductionCertificateFee),
    customsInspectionFee: Number(customsCustomFieldMap.get("报检费") ?? customsCustomFieldMap.get("商检费") ?? row.customs_inspection_fee ?? customsDefaults.customsInspectionFee),
    customsManifestFee: Number(row.customs_manifest_fee ?? customsDefaults.customsManifestFee ?? 0),
    customsVerificationFee: Number(row.customs_verification_fee ?? customsDefaults.customsVerificationFee),
    tripNoRequired: booleanFlag(row.trip_no_required, false),
    sixSheetNoRequired: booleanFlag(row.six_sheet_no_required, false),
    specialCustomer: booleanFlag(row.special_customer, false),
    operatingUnitEnabled: booleanFlag(row.operating_unit_enabled, false),
    newOldEnabled: booleanFlag(row.new_old_enabled, false),
    specialCarEnabled: booleanFlag(row.special_car_enabled, false),
    customsDeclarationNoEnabled: transportCustomsDeclarationNoEnabled(customsCustomFields),
    vatRate: storedVatRate || fallbackVatRate,
    customsCustomFields: customsCustomFields.filter((field) =>
      !["产证地", "报检费", "商检费", TRANSPORT_CUSTOMS_DECLARATION_NO_FLAG_FIELD, TRANSPORT_CUSTOMER_VAT_RATE_FIELD].includes(customsBusinessCustomFieldName(field))
    ),
    createdAt: row.created_at,
    invoice: {
      title: row.invoice_title || row.name || "",
      taxNo: row.invoice_tax_no || row.tax_no || "",
      bank: row.invoice_bank || "",
      account: row.invoice_account || "",
      address: row.address || "",
      addressPhone: row.invoice_address_phone || row.address || ""
    }
  };
}

function customerPayloadForUpdate(body = {}, existing = {}) {
  const payload = body && typeof body === "object" && !Array.isArray(body) ? { ...body } : {};
  const existingCustomer = mapCustomer(existing);
  if (!Object.prototype.hasOwnProperty.call(payload, "vatRate")
    && !Object.prototype.hasOwnProperty.call(payload, "vat_rate")) {
    payload.vatRate = existingCustomer.vatRate;
  }
  if (!Object.prototype.hasOwnProperty.call(payload, "customsCustomFields")
    && !Object.prototype.hasOwnProperty.call(payload, "customs_custom_fields")) {
    payload.customsCustomFields = existingCustomer.customsCustomFields;
  }
  return payload;
}

async function loadCustomerSpecialCustomerMap(options = {}) {
  const category = String(options.category || "").trim();
  return cachedOrderListLookup(`customer-special:${category || "all"}`, async () => {
    if (!(await customerColumnExists("special_customer"))) {
      return new Map();
    }
    const rows = category
      ? await db.prepare(`
        SELECT id, name, short_name
        FROM customers
        WHERE deleted_at IS NULL
          AND type = '客户'
          AND (
            customer_category = ?
            OR (? = '运输客户' AND COALESCE(customer_category, '运输客户') <> '报关客户')
          )
          AND COALESCE(special_customer, false) = true
        ORDER BY created_at DESC, id DESC
      `).all(category, category)
      : await db.prepare(`
        SELECT id, name, short_name
        FROM customers
        WHERE deleted_at IS NULL AND type = '客户' AND COALESCE(special_customer, false) = true
        ORDER BY created_at DESC, id DESC
      `).all();
    const map = new Map();
    rows.forEach((row) => {
      const id = String(row.id || "").trim();
      const name = String(row.name || "").trim();
      const shortName = String(row.short_name || "").trim();
      if (id) map.set(id, true);
      if (name) map.set(name, true);
      if (shortName) map.set(shortName, true);
    });
    return map;
  });
}

async function loadTransportCustomerFeatureMap() {
  return cachedOrderListLookup("customer-features", async () => {
    const support = await customerRequirementColumnSupport();
    const rows = await db.prepare(`
      SELECT
        id,
        name,
        short_name,
        ${support.operatingUnitEnabled ? "operating_unit_enabled" : "false AS operating_unit_enabled"},
        ${support.newOldEnabled ? "new_old_enabled" : "false AS new_old_enabled"},
        ${support.specialCarEnabled ? "special_car_enabled" : "false AS special_car_enabled"},
        ${support.customsCustomFields ? "customs_custom_fields" : "'[]' AS customs_custom_fields"},
        ${support.vatRate ? "vat_rate" : "0 AS vat_rate"}
      FROM customers
      WHERE deleted_at IS NULL
        AND type = '客户'
        AND COALESCE(customer_category, '运输客户') <> '报关客户'
    `).all();
    const map = new Map();
    rows.forEach((row) => {
      const flags = {
        operatingUnitEnabled: booleanFlag(row.operating_unit_enabled, false),
        newOldEnabled: booleanFlag(row.new_old_enabled, false),
        specialCarEnabled: booleanFlag(row.special_car_enabled, false),
        customsDeclarationNoEnabled: transportCustomsDeclarationNoEnabled(row.customs_custom_fields),
        vatRate: normalizeCustomerVatRate(row.vat_rate) || transportCustomerVatRateFromCustomFields(row.customs_custom_fields)
      };
      [row.id, row.name, row.short_name]
        .map((value) => String(value || "").trim())
        .filter(Boolean)
        .forEach((key) => map.set(key, flags));
    });
    return map;
  });
}

const customerColumnAvailability = new Map();

async function tableColumnExists(table, column) {
  const tableName = String(table || "").trim();
  const columnName = String(column || "").trim();
  if (!tableName || !columnName) return false;
  const key = `${tableName}.${columnName}`;
  if (!customerColumnAvailability.has(key)) {
    const row = await db.prepare(`
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ?
        AND column_name = ?
      LIMIT 1
    `).get(tableName, columnName);
    customerColumnAvailability.set(key, Boolean(row));
  }
  return customerColumnAvailability.get(key);
}

async function customerColumnExists(column) {
  return tableColumnExists("customers", column);
}

let customerRequirementColumnSupportCache = null;

// 增值税税点：百分数，0 表示不含税；范围 0~100，最多两位小数。
function normalizeCustomerVatRate(value) {
  const rate = Number(String(value ?? "").replace(/%/g, "").trim());
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return Math.min(100, Number(rate.toFixed(2)));
}

async function customerRequirementColumnSupport() {
  if (customerRequirementColumnSupportCache) return customerRequirementColumnSupportCache;
  customerRequirementColumnSupportCache = {
    tripNoRequired: await customerColumnExists("trip_no_required"),
    sixSheetNoRequired: await customerColumnExists("six_sheet_no_required"),
    operatingUnitEnabled: await customerColumnExists("operating_unit_enabled"),
    newOldEnabled: await customerColumnExists("new_old_enabled"),
    specialCarEnabled: await customerColumnExists("special_car_enabled"),
    customsCustomFields: await customerColumnExists("customs_custom_fields"),
    vatRate: await customerColumnExists("vat_rate")
  };
  return customerRequirementColumnSupportCache;
}

async function customsBusinessColumnExists(column) {
  return tableColumnExists("customs_businesses", column);
}

async function orderColumnExists(column) {
  return tableColumnExists("orders", column);
}

async function dispatchPlanColumnExists(column) {
  return tableColumnExists("dispatch_plans", column);
}

let orderWriteColumnSupportCache = null;
let dispatchPlanWriteColumnSupportCache = null;

async function orderWriteColumnSupport() {
  if (orderWriteColumnSupportCache) return orderWriteColumnSupportCache;
  const support = {
    dispatchNo: await orderColumnExists("dispatch_no"),
    dispatchGroupId: await orderColumnExists("dispatch_group_id"),
    linkedCustomsBusinessId: await orderColumnExists("linked_customs_business_id"),
    linkedCustomsBusinessIds: await orderColumnExists("linked_customs_business_ids"),
    customsDeclarationNos: await orderColumnExists("customs_declaration_nos"),
    loadingLocations: await orderColumnExists("loading_locations"),
    unloadingLocations: await orderColumnExists("unloading_locations"),
    operatingUnit: await orderColumnExists("operating_unit"),
    createdByAccountId: await orderColumnExists("created_by_account_id"),
    createdByUsername: await orderColumnExists("created_by_username"),
    createdByName: await orderColumnExists("created_by_display_name"),
    tripNoEnabled: await orderColumnExists("trip_no_enabled"),
    tripNo: await orderColumnExists("trip_no"),
    sixSheetEnabled: await orderColumnExists("six_sheet_enabled"),
    sixSheetNo: await orderColumnExists("six_sheet_no"),
    chargedAt: await orderColumnExists("charged_at"),
    newOld: await orderColumnExists("new_old"),
    specialCar: await orderColumnExists("special_car")
  };
  orderWriteColumnSupportCache = support;
  return support;
}

async function dispatchPlanWriteColumnSupport() {
  if (dispatchPlanWriteColumnSupportCache) return dispatchPlanWriteColumnSupportCache;
  const support = {
    createdByAccountId: await dispatchPlanColumnExists("created_by_account_id"),
    createdByUsername: await dispatchPlanColumnExists("created_by_username"),
    createdByName: await dispatchPlanColumnExists("created_by_display_name"),
    updatedAt: await dispatchPlanColumnExists("updated_at")
  };
  dispatchPlanWriteColumnSupportCache = support;
  return support;
}

let companyExpenseWriteColumnSupportCache = null;

async function companyExpenseWriteColumnSupport() {
  if (companyExpenseWriteColumnSupportCache) return companyExpenseWriteColumnSupportCache;
  companyExpenseWriteColumnSupportCache = {
    salaryStatus: await tableColumnExists("company_expenses", "salary_status"),
    settledAt: await tableColumnExists("company_expenses", "settled_at"),
    updatedAt: await tableColumnExists("company_expenses", "updated_at")
  };
  return companyExpenseWriteColumnSupportCache;
}

let driverAdjustmentWriteColumnSupportCache = null;

async function driverAdjustmentWriteColumnSupport() {
  if (driverAdjustmentWriteColumnSupportCache) return driverAdjustmentWriteColumnSupportCache;
  driverAdjustmentWriteColumnSupportCache = {
    settledAt: await tableColumnExists("driver_adjustments", "settled_at"),
    updatedAt: await tableColumnExists("driver_adjustments", "updated_at")
  };
  return driverAdjustmentWriteColumnSupportCache;
}

let driverWageSettlementWriteColumnSupportCache = null;

async function driverWageSettlementWriteColumnSupport() {
  if (driverWageSettlementWriteColumnSupportCache) return driverWageSettlementWriteColumnSupportCache;
  driverWageSettlementWriteColumnSupportCache = {
    adjustmentsHKD: await tableColumnExists("driver_wage_settlements", "adjustments_hkd"),
    adjustmentsRMB: await tableColumnExists("driver_wage_settlements", "adjustments_rmb"),
    adjustmentsUnit: await tableColumnExists("driver_wage_settlements", "adjustments_unit"),
    adjustmentsCurrency: await tableColumnExists("driver_wage_settlements", "adjustments_currency"),
    plateFeeHKD: await tableColumnExists("driver_wage_settlements", "plate_fee_hkd"),
    plateFeeUnit: await tableColumnExists("driver_wage_settlements", "plate_fee_unit"),
    plateFeeCurrency: await tableColumnExists("driver_wage_settlements", "plate_fee_currency"),
    socialSecurityFeeHKD: await tableColumnExists("driver_wage_settlements", "social_security_fee_hkd"),
    socialSecurityFeeUnit: await tableColumnExists("driver_wage_settlements", "social_security_fee_unit"),
    socialSecurityFeeCurrency: await tableColumnExists("driver_wage_settlements", "social_security_fee_currency"),
    parkingFeeHKD: await tableColumnExists("driver_wage_settlements", "parking_fee_hkd"),
    parkingFeeUnit: await tableColumnExists("driver_wage_settlements", "parking_fee_unit"),
    parkingFeeCurrency: await tableColumnExists("driver_wage_settlements", "parking_fee_currency"),
    advanceAt: await tableColumnExists("driver_wage_settlements", "advance_at"),
    note: await tableColumnExists("driver_wage_settlements", "note"),
    updatedAt: await tableColumnExists("driver_wage_settlements", "updated_at")
  };
  return driverWageSettlementWriteColumnSupportCache;
}

let vehicleMaintenanceReminderWriteColumnSupportCache = null;

async function vehicleMaintenanceReminderWriteColumnSupport() {
  if (vehicleMaintenanceReminderWriteColumnSupportCache) return vehicleMaintenanceReminderWriteColumnSupportCache;
  vehicleMaintenanceReminderWriteColumnSupportCache = {
    maintenanceDueDate: await tableColumnExists("vehicles", "maintenance_due_date"),
    maintenanceDueKm: await tableColumnExists("vehicles", "maintenance_due_km")
  };
  return vehicleMaintenanceReminderWriteColumnSupportCache;
}

let driverWageSettlementTableAvailableCache = null;

async function driverWageSettlementTableAvailable() {
  if (driverWageSettlementTableAvailableCache !== null) return driverWageSettlementTableAvailableCache;
  try {
    const row = await db.prepare(`
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name = ?
      LIMIT 1
    `).get("driver_wage_settlements");
    driverWageSettlementTableAvailableCache = Boolean(row);
  } catch (error) {
    console.warn("Failed to inspect driver_wage_settlements schema", error);
    driverWageSettlementTableAvailableCache = false;
  }
  return driverWageSettlementTableAvailableCache;
}

function buildNamedColumns(entries = []) {
  const filtered = entries.filter(Boolean);
  return {
    columnSql: filtered.map(([column]) => column).join(", "),
    valueSql: filtered.map(([, key]) => `@${key}`).join(", "),
    updateSql: filtered.map(([column, key]) => `${column} = @${key}`).join(",\n      ")
  };
}

let orderFeeCostCurrencyColumnReady = false;
let orderFeeInsertColumnSupportCache = null;

async function ensureOrderFeeCostCurrencyColumn() {
  if (orderFeeCostCurrencyColumnReady) return;
  await Promise.all([
    tableColumnExists("order_fees", "client_key"),
    tableColumnExists("order_fees", "cost_currency"),
    tableColumnExists("order_fees", "cost_hkd"),
    tableColumnExists("order_fees", "cost_rmb"),
    tableColumnExists("order_fees", "cost_parts_json"),
    tableColumnExists("order_fees", "advance_address"),
    tableColumnExists("order_fees", "fx_links_json")
  ]);
  orderFeeCostCurrencyColumnReady = true;
}

async function orderFeeInsertColumnSupport() {
  if (orderFeeInsertColumnSupportCache) return orderFeeInsertColumnSupportCache;
  const support = {
    clientKey: await tableColumnExists("order_fees", "client_key"),
    costCurrency: await tableColumnExists("order_fees", "cost_currency"),
    costHKD: await tableColumnExists("order_fees", "cost_hkd"),
    costRMB: await tableColumnExists("order_fees", "cost_rmb"),
    costPartsJson: await tableColumnExists("order_fees", "cost_parts_json"),
    advanceAddress: await tableColumnExists("order_fees", "advance_address"),
    fxLinksJson: await tableColumnExists("order_fees", "fx_links_json")
  };
  orderFeeInsertColumnSupportCache = support;
  return support;
}

function normalizeCustomerPayload(body, id = "") {
  const invoice = body.invoice || {};
  const numericOrDefault = (value, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  };
  const name = userTextValue(body.name);
  const shortName = userTextValue(body.shortName || body.short_name);
  const customsCustomerType = userTextValue(body.customsCustomerType || body.customs_customer_type);
  const address = userMultilineTextValue(body.address || invoice.address);
  const taxNo = userTextValue(body.taxNo || invoice.taxNo);
  const type = body.type === "供应商" ? "供应商" : "客户";
  const customerCategory = type === "客户" && (body.customerCategory || body.customer_category) === "报关客户" ? "报关客户" : type === "客户" ? "运输客户" : "";
  const isTransportCustomer = type === "客户" && customerCategory === "运输客户";
  const customsCustomFields = normalizeCustomsBusinessCustomFields(body.customsCustomFields ?? body.customs_custom_fields);
  const customsDeclarationNoEnabled = isTransportCustomer
    ? (Object.prototype.hasOwnProperty.call(body, "customsDeclarationNoEnabled")
      ? booleanFlag(body.customsDeclarationNoEnabled, false)
      : transportCustomsDeclarationNoEnabled(customsCustomFields))
    : false;
  const persistedCustomsCustomFields = customsCustomFields
    .filter((field) => ![
      TRANSPORT_CUSTOMS_DECLARATION_NO_FLAG_FIELD,
      TRANSPORT_CUSTOMER_VAT_RATE_FIELD
    ].includes(customsBusinessCustomFieldName(field)));
  if (customsDeclarationNoEnabled) {
    persistedCustomsCustomFields.unshift({ name: TRANSPORT_CUSTOMS_DECLARATION_NO_FLAG_FIELD, value: 1 });
  }
  const settlementCurrency = userTextValue(body.settlementCurrency);
  return {
    id,
    type,
    customerCategory,
    name,
    shortName,
    customsCustomerType: type === "客户" && customerCategory === "报关客户" ? customsCustomerType : "",
    province: userTextValue(body.province || "广东省"),
    city: userTextValue(body.city || "深圳市"),
    address,
    term: userTextValue(body.term || "月结30天"),
    settlementCurrency: type === "客户" ? (settlementCurrency || "人民币结算") : "",
    taxNo,
    contact: userTextValue(body.contact),
    mobile: userTextValue(body.mobile),
    driverWageAdjustHKD: Number(body.driverWageAdjustHKD || 0),
    defaultTemplateId: String(body.defaultTemplateId || "").trim(),
    receivableRMB: Number(body.receivableRMB || 0),
    receivableHKD: Number(body.receivableHKD || 0),
    recentOrder: userTextValue(body.recentOrder || "-"),
    customsHomeItemCount: numericOrDefault(body.customsHomeItemCount ?? body.customs_home_item_count, 6),
    customsPageItemCount: numericOrDefault(body.customsPageItemCount ?? body.customs_page_item_count, 14),
    customsImportHomeFee: numericOrDefault(body.customsImportHomeFee ?? body.customs_import_home_fee, 100),
    customsExportHomeFee: numericOrDefault(body.customsExportHomeFee ?? body.customs_export_home_fee, 150),
    customsImportPageFee: numericOrDefault(body.customsImportPageFee ?? body.customs_import_page_fee, 30),
    customsExportPageFee: numericOrDefault(body.customsExportPageFee ?? body.customs_export_page_fee, 30),
    customsProductionCertificateFee: numericOrDefault(body.customsProductionCertificateFee ?? body.customs_production_certificate_fee, 150),
    customsInspectionFee: numericOrDefault(body.customsInspectionFee ?? body.customs_inspection_fee, 0),
    customsManifestFee: numericOrDefault(body.customsManifestFee ?? body.customs_manifest_fee, 0),
    customsVerificationFee: numericOrDefault(body.customsVerificationFee ?? body.customs_verification_fee, 0),
    tripNoRequired: type === "客户" ? booleanFlag(body.tripNoRequired ?? body.trip_no_required, false) : false,
    sixSheetNoRequired: type === "客户" ? booleanFlag(body.sixSheetNoRequired ?? body.six_sheet_no_required, false) : false,
    specialCustomer: type === "客户" ? booleanFlag(body.specialCustomer ?? body.special_customer, false) : false,
    operatingUnitEnabled: isTransportCustomer ? booleanFlag(body.operatingUnitEnabled ?? body.operating_unit_enabled, false) : false,
    newOldEnabled: isTransportCustomer ? booleanFlag(body.newOldEnabled ?? body.new_old_enabled, false) : false,
    specialCarEnabled: isTransportCustomer ? booleanFlag(body.specialCarEnabled ?? body.special_car_enabled, false) : false,
    customsDeclarationNoEnabled,
    vatRate: isTransportCustomer ? normalizeCustomerVatRate(body.vatRate ?? body.vat_rate) : 0,
    customsCustomFields: persistedCustomsCustomFields,
    customsCustomFieldsJson: JSON.stringify(persistedCustomsCustomFields),
    createdAt: body.createdAt || todayInputValue(),
    invoiceTitle: userTextValue(body.invoiceTitle || invoice.title || name),
    invoiceTaxNo: userTextValue(body.invoiceTax || invoice.taxNo || taxNo),
    invoiceBank: userTextValue(body.invoiceBank || invoice.bank),
    invoiceAccount: userTextValue(body.invoiceAccount || invoice.account),
    invoiceAddressPhone: userMultilineTextValue(body.invoiceAddressPhone || invoice.addressPhone || address)
  };
}

function normalizeOrderNewOld(value = "") {
  const text = userTextValue(value);
  return text === "新货" || text === "旧货" ? text : "";
}

function mapOrder(row) {
  const createdByName = row.created_by_display_name || row.created_by_username || "";
  const loadingLocations = normalizeLocationEntries(row.loading_locations, row.loading);
  const unloadingLocations = normalizeLocationEntries(row.unloading_locations, row.unloading);
  return {
    no: row.no,
    dispatchNo: row.dispatch_no || "",
    dispatchGroupId: row.dispatch_group_id || "",
    linkedCustomsBusinessId: row.linked_customs_business_id || null,
    linkedCustomsBusinessIds: (() => {
      const ids = parseLinkedCustomsBusinessIds(row.linked_customs_business_ids);
      if (ids.length) return ids;
      const single = String(row.linked_customs_business_id || "").trim();
      return single ? [single] : [];
    })(),
    customsDeclarationNos: orderCustomsDeclarationNosFromRecord(row),
    customerId: row.customer_id,
    customer: userTextValue(row.customer),
    businessType: userTextValue(row.business_type),
    port: normalizePortText(row.port),
    needsWeighing: Boolean(row.needs_weighing),
    direction: userTextValue(row.direction),
    tonnage: userTextValue(row.tonnage),
    currency: userTextValue(row.currency),
    quantity: userTextValue(row.quantity),
    weight: userTextValue(row.weight),
    vehicleSource: normalizeVehicleSource(row.vehicle_source),
    supplier: userTextValue(row.supplier),
    plate: normalizePlateText(row.plate),
    driver: userTextValue(row.driver),
    hkDriver: userTextValue(row.hk_driver),
    mainlandDriver: userTextValue(row.mainland_driver),
    customerSpecialCustomer: booleanFlag(row.customer_special_customer, false),
    transportMode: normalizeTransportMode(row.transport_mode || ""),
    loading: composeLocationEntriesText(loadingLocations) || userRawMultilineTextValue(row.loading),
    loadingLocations,
    unloading: composeLocationEntriesText(unloadingLocations) || userRawMultilineTextValue(row.unloading),
    unloadingLocations,
    date: row.order_date,
    receivableHKD: row.receivable_hkd,
    receivableRMB: row.receivable_rmb,
    status: userTextValue(row.status),
    operatingUnit: userTextValue(row.operating_unit),
    newOld: normalizeOrderNewOld(row.new_old),
    specialCar: booleanFlag(row.special_car, false),
    createdByAccountId: row.created_by_account_id || null,
    createdByUsername: row.created_by_username || "",
    createdByName,
    remark: stripOrderCustomsDeclarationNosRemark(userMultilineTextValue(row.remark)),
    tripNoEnabled: Boolean(row.trip_no_enabled),
    tripNo: userTextValue(row.trip_no),
    sixSheetEnabled: Boolean(row.six_sheet_enabled),
    sixSheetNo: userTextValue(row.six_sheet_no),
    chargedAt: userTextValue(row.charged_at),
    fees: [],
    feesLoaded: false
  };
}

function normalizeOrderChargedAt(value = "") {
  const text = userTextValue(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

const ORDER_CUSTOMS_REMARK_PREFIX = "报关信息：";

function stripOrderCustomsRemarkText(remark = "") {
  return stripOrderCustomsDeclarationNosRemark(remark)
    .split("\n")
    .filter((line) => !line.startsWith(ORDER_CUSTOMS_REMARK_PREFIX))
    .join("\n")
    .trim();
}

function orderIsCharged(order = {}) {
  return Boolean(normalizeOrderChargedAt(order.chargedAt || order.charged_at));
}

function orderChargeDateCn(value = "") {
  const chargedAt = normalizeOrderChargedAt(value);
  if (!chargedAt) return "";
  const [year, month, day] = chargedAt.split("-");
  return `${year}年${month}月${day}日`;
}

// 系统自动写入的默认备注（公司自费/其他支出），对账单中不展示。
const EXPORT_DEFAULT_FEE_REMARK_PATTERNS = [
  /其他支出由公司承担成本/,
  /公司自费成本由公司承担/,
  /公司自费项目会计入客户对账单/,
  /其他支出会计入客户对账单/,
  /客户对账单按本项目报价正常展示/,
  /不计入供应商或司机对账/,
  /用于公司内部成本和利润核算/,
  /不计入客户对账单/,
  /仅参与内部成本与利润核算/,
  /公司自费：不向客户收费/
];
const EXPORT_DEFAULT_FEE_REMARK_EXACT = new Set(["公司自费", "其他支出"]);

function exportFeeUserRemark(fee = {}) {
  const remark = String(fee?.remark ?? "").trim();
  if (!remark) return "";
  if (EXPORT_DEFAULT_FEE_REMARK_EXACT.has(remark)) return "";
  return EXPORT_DEFAULT_FEE_REMARK_PATTERNS.some((pattern) => pattern.test(remark)) ? "" : remark;
}

// 所有收费项目的备注，按项目顺序用分号连接；默认备注和重复内容不展示。
function orderFeeRemarksText(order = {}) {
  const fees = Array.isArray(order?.fees) ? order.fees : [];
  const remarks = fees.map((fee) => exportFeeUserRemark(fee)).filter(Boolean);
  return Array.from(new Set(remarks)).join("；");
}

function orderFeeRemarkPartsForExport(order = {}, columns = null) {
  const fees = Array.isArray(order?.fees) ? order.fees : [];
  const parts = [];
  const consumedLocationColumns = new Set();
  const columnList = Array.isArray(columns) ? columns : [];

  fees.forEach((fee) => {
    const userRemark = exportFeeUserRemark(fee);
    const matchedLocationColumn = columnList.find((column) => {
      if (!exportLocationFeeType(column)) return false;
      const key = textValue(column?.key) || exportFeeColumnComparableName(column);
      if (consumedLocationColumns.has(key)) return false;
      return feeRowsForColumn(order, column).includes(fee)
        || exportFeeNameVariants(exportFeeColumnComparableName(column)).has(textValue(fee?.name).trim());
    });
    if (matchedLocationColumn) {
      const key = textValue(matchedLocationColumn?.key) || exportFeeColumnComparableName(matchedLocationColumn);
      consumedLocationColumns.add(key);
      const locationDetail = locationFeeDetailForColumn(order, matchedLocationColumn);
      if (locationDetail) {
        // 例：司机卸货 + 卸货费：香港葵涌 1*100=100 => 司机卸货卸货费：香港葵涌 1*100=100
        parts.push(`${userRemark || ""}${locationDetail}`);
        return;
      }
    }
    if (userRemark) parts.push(userRemark);
  });

  // 若装货费/卸货费没有对应 fee.remark，也要把地点明细补进备注。
  columnList.forEach((column) => {
    if (!exportLocationFeeType(column)) return;
    const key = textValue(column?.key) || exportFeeColumnComparableName(column);
    if (consumedLocationColumns.has(key)) return;
    const locationDetail = locationFeeDetailForColumn(order, column);
    if (locationDetail) parts.push(locationDetail);
  });

  return Array.from(new Set(parts.filter(Boolean)));
}

function orderChargeNoteText(order = {}, columns = null) {
  const remark = stripOrderCustomsRemarkText(order.remark || "");
  const feeRemarkParts = orderFeeRemarkPartsForExport(order, columns);
  const feeDetails = Array.isArray(columns) ? orderDuplicateFeeDetailsText(order, columns) : "";
  const dateText = orderChargeDateCn(order.chargedAt || order.charged_at);
  return [remark, ...feeRemarkParts, feeDetails, dateText ? `于${dateText}已收费` : ""].filter(Boolean).join("；");
}

function creatorFieldsFromAccount(account = {}) {
  const username = String(account.username || "").trim();
  const displayName = String(account.displayName || account.display_name || username).trim();
  const accountId = Number(account.id);
  return {
    createdByAccountId: Number.isFinite(accountId) && accountId > 0 ? accountId : null,
    createdByUsername: username,
    createdByName: displayName || username
  };
}

function creatorFieldsFromRecord(record = {}) {
  const accountId = Number(record.createdByAccountId ?? record.created_by_account_id ?? 0);
  const username = String(record.createdByUsername || record.created_by_username || "").trim();
  const name = String(
    record.createdByName ||
    record.createdByDisplayName ||
    record.created_by_display_name ||
    username ||
    ""
  ).trim();
  return {
    createdByAccountId: Number.isFinite(accountId) && accountId > 0 ? accountId : null,
    createdByUsername: username,
    createdByName: name
  };
}

function creatorFieldsHaveValue(fields = {}) {
  return Boolean(fields.createdByAccountId || fields.createdByUsername || fields.createdByName);
}

const ORDER_EXPORT_COLUMNS = [
  ["排车单号", "dispatchNo", 82],
  ["订单号", "no", 82],
  ["客户", "customer", 118],
  ["业务", "businessType", 46],
  ["口岸", "port", 70],
  ["进出口", "direction", 44],
  ["吨位", "tonnage", 42],
  ["币种", "currency", 42],
  ["件数", "quantity", 42],
  ["重量", "weight", 56],
  ["装货地", "loading", 140],
  ["卸货地", "unloading", 140],
  ["日期", "date", 64],
  ["港币", "receivableHKD", 50],
  ["人民币", "receivableRMB", 54],
  ["状态", "status", 50]
];
const STATEMENT_REQUIRED_COLUMNS = [
  { label: "订单号", key: "no", width: 82 },
  { label: "日期", key: "date", width: 64 },
  { label: "客户", key: "customer", width: 118 },
  { label: "件/板数", key: "quantity", width: 58 },
  { label: "吨位", key: "tonnage", width: 52 },
  { label: "车牌", key: "plate", width: 82 }
];
const ORDER_EXPORT_REMOVED_COLUMN_KEYS = new Set(["createdByName"]);
const ORDER_EXPORT_SYSTEM_TOTAL_COLUMNS = [
  { key: "__rmbTotal", label: "RMB合计", width: 64, fontSize: 8, system: true },
  { key: "__hkdTotal", label: "HKD合计", width: 64, fontSize: 8, system: true }
];
const ORDER_EXPORT_SYSTEM_TOTAL_COLUMN_KEYS = new Set(ORDER_EXPORT_SYSTEM_TOTAL_COLUMNS.map((column) => column.key));
const ORDER_EXPORT_SYSTEM_SEQUENCE_COLUMN = { key: "__sequence", label: "序号", width: 42, fontSize: 8, system: true };
const ORDER_EXPORT_CHARGE_NOTE_COLUMN = { key: "__chargeNote", label: "备注", width: 152, fontSize: 8, system: true };
const ORDER_EXPORT_OPERATING_UNIT_COLUMN = { key: "operatingUnit", label: "经营单位", width: 96, fontSize: 8, system: true };
const ORDER_EXPORT_NEW_OLD_COLUMN = { key: "newOld", label: "新/旧", width: 52, fontSize: 8, system: true };
const ORDER_EXPORT_SPECIAL_CAR_COLUMN = { key: "specialCar", label: "专车", width: 52, fontSize: 8, system: true };
const ORDER_EXPORT_TRIP_NO_COLUMN = { key: "tripNo", label: "车次号", width: 72, fontSize: 8, system: true };
const ORDER_EXPORT_SIX_SHEET_NO_COLUMN = { key: "sixSheetNo", label: "六联单号", width: 148, fontSize: 8, system: true };
const EXPORT_FEE_NAME_ALIASES = new Map([
  ["代垫香港政府税金", "香港政府税金"]
]);

function canonicalExportFeeName(value = "") {
  const name = textValue(value).trim();
  return EXPORT_FEE_NAME_ALIASES.get(name) || name;
}

function exportFeeNameVariants(value = "") {
  const name = textValue(value).trim();
  const canonical = canonicalExportFeeName(name);
  const variants = new Set([name, canonical].filter(Boolean));
  EXPORT_FEE_NAME_ALIASES.forEach((currentName, legacyName) => {
    if (currentName === canonical) variants.add(legacyName);
  });
  return variants;
}

function normalizeExportTemplateColumn(column = {}) {
  const key = textValue(column?.key);
  const isFeeColumn = Boolean(column?.feeItemId)
    || key.startsWith("fee-item-")
    || Boolean(textValue(column?.feeName).trim());
  if (!isFeeColumn) return column;
  const rawName = textValue(column?.feeName || column?.label).trim();
  const canonicalName = canonicalExportFeeName(rawName);
  if (!canonicalName) return column;
  return {
    ...column,
    label: canonicalName,
    feeName: canonicalName
  };
}

function exportTemplateColumnOrder(column = {}, fallbackIndex = 0) {
  const rawOrder = column?.order
    ?? column?.sortOrder
    ?? column?.displayOrder
    ?? column?.position
    ?? column?.sequence;
  const parsedOrder = Number(rawOrder);
  return Number.isFinite(parsedOrder) && parsedOrder > 0
    ? parsedOrder
    : fallbackIndex + 1;
}

function exportTemplateColumnHasSavedOrder(column = {}) {
  return [
    column?.order,
    column?.sortOrder,
    column?.displayOrder,
    column?.position,
    column?.sequence
  ].some((rawOrder) => {
    const parsedOrder = Number(rawOrder);
    return Number.isFinite(parsedOrder) && parsedOrder > 0;
  });
}

function sortExportTemplateColumns(columns = []) {
  return (Array.isArray(columns) ? columns : [])
    .map((column, index) => ({
      column,
      index,
      order: exportTemplateColumnOrder(column, index)
    }))
    .sort((left, right) => left.order - right.order || left.index - right.index)
    .map(({ column }) => column);
}

function normalizeExportTemplate(template = null) {
  if (!template || template.type !== "visual-export-template") return null;
  const fallbackColumns = ORDER_EXPORT_COLUMNS.map(([label, key, width]) => ({ label, key, width }));
  const sourceColumns = Array.isArray(template.columns) && template.columns.length
    ? template.columns
    : fallbackColumns;
  // The template editor displays columns by their saved order, while legacy
  // templates may retain a different JSON array order. Normalize both paths
  // here so every export format follows the same column order as the editor.
  const columns = sortExportTemplateColumns(sourceColumns.map(normalizeExportTemplateColumn));
  const headerTextColor = validHexColor(template.headerTextColor, "#17233c");
  const footerTextColor = validHexColor(template.footerTextColor, "#64748b");
  const headerTextItems = Array.isArray(template.headerTextItems) ? template.headerTextItems : [];
  const footerTextItems = exportTemplateFooterItems(template, footerTextColor);
  return {
    orientation: ["portrait", "landscape", "fluid"].includes(template.orientation) ? template.orientation : "landscape",
    headerTextItems: headerTextItems.map((item) => ({
      ...item,
      color: validHexColor(item.color, headerTextColor),
      width: Math.max(80, Math.min(520, Number(item.width || 260))),
      height: Math.max(24, Math.min(480, Number(item.height || 44))),
      free: item.free === true,
      align: ["left", "center", "right"].includes(item.align) ? item.align : "left"
    })),
    footerTextItems: footerTextItems.map((item) => ({
      ...item,
      color: validHexColor(item.color, footerTextColor),
      width: Math.max(80, Math.min(520, Number(item.width || 280))),
      height: Math.max(24, Math.min(480, Number(item.height || 44))),
      free: item.free === true,
      align: ["left", "center", "right"].includes(item.align) ? item.align : "left"
    })),
    header: String(template.header || ""),
    footer: String(template.footer || ""),
    logo: String(template.logo || ""),
    logoWidth: Number(template.logoWidth || 92),
    logoHeight: Number(template.logoHeight || 56),
    logoFit: template.logoFit === "cover" ? "cover" : "contain",
    logoX: Number(template.logoX ?? 18),
    logoY: Number(template.logoY ?? 12),
    headerHeight: Math.max(48, Math.min(180, Number(template.headerHeight || 92))),
    footerHeight: Math.max(28, Math.min(140, Number(template.footerHeight || 70))),
    headerFontSize: Number(template.headerFontSize || 14),
    headerTextColor,
    tableFontSize: Math.max(5, Math.min(22, Number(template.tableFontSize || 8))),
    tableTextColor: validHexColor(template.tableTextColor, "#17233c"),
    tableHeaderTextColor: validHexColor(template.tableHeaderTextColor, "#1f2a44"),
    tableHeaderBgColor: validHexColor(template.tableHeaderBgColor, "#f1f5f9"),
    tableBorderColor: validHexColor(template.tableBorderColor, "#d9e3f2"),
    tableBorderWidth: Math.max(0, Math.min(6, Number(template.tableBorderWidth ?? 1))),
    tableHeaderBold: template.tableHeaderBold !== false,
    tableBold: Boolean(template.tableBold),
    tableAlign: ["left", "center", "right"].includes(template.tableAlign) ? template.tableAlign : "left",
    footerFontSize: Number(template.footerFontSize || 9),
    footerTextColor,
    columns: columns
      .filter((column) => column?.visible !== false && !ORDER_EXPORT_REMOVED_COLUMN_KEYS.has(String(column.key || "")))
      .map((column) => ({
        label: String(column.label || column.key || ""),
        key: String(column.key || ""),
        feeItemId: String(column.feeItemId || ""),
        feeName: String(column.feeName || ""),
        feeCurrency: String(column.feeCurrency || ""),
        fontSize: Math.max(5, Math.min(22, Number(column.fontSize || template.tableFontSize || 8))),
        width: Number(column.width || fallbackColumns.find((item) => item.key === column.key)?.width || 76),
        order: Number(column.order || column.sortOrder || 0) || 0,
        headerBold: typeof column.headerBold === "boolean" ? column.headerBold : ""
      }))
      .filter((column) => column.key)
  };
}

function isOffscreenTemplateTextItem(item = {}, template = null) {
  const y = Number(item?.y);
  if (!Number.isFinite(y)) return false;
  // 编辑器里拖飞到超大 Y 的历史页脚文本（例如 y=17820）对用户不可见，导出也不应展示。
  const footerHeight = Math.max(28, Math.min(400, Number(template?.footerHeight || 70)));
  const headerHeight = Math.max(48, Math.min(400, Number(template?.headerHeight || 92)));
  const visibleBottom = Math.max(1200, headerHeight + footerHeight + 900);
  return y > visibleBottom;
}

function exportTemplateFooterItems(template = null, fallbackColor = "#64748b") {
  const footerTextItems = Array.isArray(template?.footerTextItems) ? template.footerTextItems : [];
  const explicitItems = footerTextItems
    .map((item) => ({
      ...item,
      // 保留原始换行，避免收款账号被压成一行灰色长文本。
      text: String(item?.text || "").replace(/\r\n/g, "\n").trim()
    }))
    .filter((item) => item.text && !isSystemGeneratedExportFooterText(item.text))
    .filter((item) => !isOffscreenTemplateTextItem(item, template));
  if (explicitItems.length) return explicitItems;
  if (footerTextItems.length) return [];

  const footerText = String(template?.footer || "").replace(/\r\n/g, "\n").trim();
  if (!footerText || isLegacyGeneratedExportFooterText(footerText)) return [];
  return [{
    text: footerText,
    x: 0,
    y: 0,
    fontSize: template?.footerFontSize || 9,
    color: fallbackColor,
    bold: false
  }];
}

// 客户对账单固定追加的收款信息（所有客户对账单模板，肯发专用在总表 sheet）。
// 人民币结算用国内账户；港币结算（总计港币合计）用香港账户。
const STATEMENT_PAYEE_LINES_RMB = [
  "收款账号:",
  "户名:深圳市汉业国际货运代理有限公司",
  "账号:760164710106",
  "开户行:中国银行股份有限公司深圳皇岗支行"
];
const STATEMENT_PAYEE_LINES_HKD = [
  "香港账户信息：",
  "Bank name: HSBC Hong Kong",
  "Bank Address: 1 Queen's Road Central, Hong Kong",
  "Bank Code: 004",
  "SWIFT: HSBCHKHHHKH",
  "公司名: HANYE INTERNATIONAL LOGISTICS (HONG KONG) CO., LIMITED",
  "香港汇丰银行账号:040266918838"
];
const STATEMENT_PAYEE_LINES = STATEMENT_PAYEE_LINES_RMB;

function statementPayeeLinesForCurrency(currency = "") {
  const text = String(currency || "").trim();
  if (text === "港币" || /^HKD$/i.test(text) || text.includes("港币")) {
    return STATEMENT_PAYEE_LINES_HKD;
  }
  return STATEMENT_PAYEE_LINES_RMB;
}

function statementPayeeLinesForExport(orders = [], exchange = null) {
  const summary = exportSettlementTotalSummary(orders, exchange);
  if (summary?.currency) return statementPayeeLinesForCurrency(summary.currency);
  for (const order of orders) {
    const settlement = String(order?.settlementCurrency || order?.settlement_currency || "").trim();
    if (settlement) return statementPayeeLinesForCurrency(settlement);
  }
  return STATEMENT_PAYEE_LINES_RMB;
}

function isSystemGeneratedExportFooterText(value = "") {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return true;
  const pageSuffix = "第 {{page}} 页 / 共 {{pages}} 页";
  const stripped = text.endsWith(pageSuffix)
    ? text.slice(0, -pageSuffix.length).trim()
    : text;
  // 收款账号已改为模板配置，不再当作系统生成页脚过滤掉。
  return stripped === "制表人：{{user}}" || stripped === "制表人:{{user}}";
}

function isLegacyGeneratedExportFooterText(value = "") {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  const pageSuffix = "第 {{page}} 页 / 共 {{pages}} 页";
  const stripped = text.endsWith(pageSuffix)
    ? text.slice(0, -pageSuffix.length).trim()
    : text;
  const compact = stripped.replace(/\s+/g, "");
  const looksLikeGeneratedPayee = (
    compact.includes("收款账号")
    && /户名[:：]/.test(compact)
    && /账号[:：]/.test(compact)
    && /开户行[:：]/.test(compact)
  ) || (
    compact.includes("香港账户信息")
    && /HSBCHongKong/i.test(compact)
    && /HSBCHKHHHKH/i.test(compact)
  );
  return stripped === "制表人：{{user}}"
    || stripped === "制表人:{{user}}"
    || looksLikeGeneratedPayee;
}

function validHexColor(value, fallback) {
  const color = String(value || "").trim();
  return /^#[0-9a-f]{6}$/i.test(color) ? color : fallback;
}

function templateText(text, context) {
  return String(text || "")
    .replaceAll("{{title}}", context.title)
    .replaceAll("{{date}}", context.date)
    .replaceAll("{{user}}", context.user)
    .replaceAll("{{page}}", String(context.page || ""))
    .replaceAll("{{pages}}", String(context.pages || ""));
}

function dataUrlBuffer(value) {
  const match = String(value || "").match(/^data:image\/(?:png|jpe?g);base64,(.+)$/i);
  if (!match) return null;
  return Buffer.from(match[1], "base64");
}

function dataUrlImage(value) {
  const match = String(value || "").match(/^data:image\/(png|jpe?g);base64,(.+)$/i);
  if (!match) return null;
  return {
    buffer: Buffer.from(match[2], "base64"),
    extension: match[1].toLowerCase().startsWith("jp") ? "jpeg" : "png"
  };
}

function sanitizeFilename(value) {
  const fallback = `file-${Date.now()}`;
  const filename = textValue(value)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  const safe = filename.split(/[\\/]/).pop() || fallback;
  return safe.slice(0, 120) || fallback;
}

function fileExtension(filename) {
  const name = textValue(filename).toLowerCase();
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index) : "";
}

function normalizeMime(value) {
  return textValue(value || "application/octet-stream").split(";")[0].trim().toLowerCase() || "application/octet-stream";
}

function fileTypeRule(filename, mime) {
  const extension = fileExtension(filename);
  const normalizedMime = normalizeMime(mime);
  return SAFE_FILE_TYPES.find((rule) =>
    rule.extensions.includes(extension)
    && (rule.mimes.includes(normalizedMime) || normalizedMime === "application/octet-stream" || normalizedMime === "")
  ) || null;
}

function bufferMatchesMime(buffer, mime) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  if (mime === "image/png") return buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === "image/jpeg") return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mime === "image/pjpeg") return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mime === "image/gif") return buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a";
  if (mime === "image/webp") return buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP";
  if (mime === "image/bmp" || mime === "image/x-ms-bmp") return buffer.subarray(0, 2).toString("ascii") === "BM";
  if (mime === "image/tiff") {
    const littleEndian = buffer.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00]));
    const bigEndian = buffer.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]));
    return littleEndian || bigEndian;
  }
  if (mime === "image/avif") return buffer.subarray(4, 12).toString("ascii").startsWith("ftypavif");
  if (mime === "image/heic" || mime === "image/heif") return /^ftyphei[cfmsx]|^ftypmif1/.test(buffer.subarray(4, 12).toString("ascii"));
  if (mime === "image/svg+xml") return /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(buffer.toString("utf8", 0, Math.min(buffer.length, 2048)));
  if (mime === "application/pdf") return buffer.subarray(0, 5).toString("ascii") === "%PDF-";
  return true;
}

function validateStoredFilePayload(item) {
  const filename = sanitizeFilename(item.filename);
  const mime = normalizeMime(item.mime);
  const rule = fileTypeRule(filename, mime);
  if (!rule) return { error: "不支持的文件类型，请上传图片、PDF 或 Excel 文件" };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(item.contentBase64) || item.contentBase64.length % 4 !== 0) {
    return { error: "文件内容格式不正确" };
  }
  const buffer = Buffer.from(item.contentBase64, "base64");
  if (!buffer.length) return { error: "文件内容不能为空" };
  if (buffer.length > MAX_UPLOAD_BYTES) return { error: `文件不能超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB` };
  if (Number(item.size || 0) > 0 && Math.abs(Number(item.size) - buffer.length) > 8) {
    return { error: "文件大小校验失败，请重新上传" };
  }
  if (!bufferMatchesMime(buffer, mime)) return { error: "文件类型与内容不匹配，已拒绝上传" };
  return { filename, mime, size: buffer.length, contentBase64: buffer.toString("base64") };
}

function cleanOssPrefix(value) {
  return String(value || "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/{2,}/g, "/");
}

function ossHashSegment(value) {
  return crypto.createHash("sha1").update(String(value || "")).digest("hex").slice(0, 16);
}

function ossObjectKeyForFile(item, file) {
  const dateParts = todayInputValue().split("-");
  const extension = fileExtension(file.filename) || ".bin";
  const entityType = String(item.entityType || "file").replace(/[^A-Za-z0-9_-]/g, "") || "file";
  const entityHash = ossHashSegment(`${item.entityType}:${item.entityId}`);
  const prefix = cleanOssPrefix(OSS_KEY_PREFIX);
  return [
    prefix,
    entityType,
    entityHash,
    dateParts[0],
    dateParts[1],
    `${crypto.randomUUID()}${extension}`
  ].filter(Boolean).join("/");
}

function contentDispositionHeader(disposition, filename) {
  const fallback = sanitizeFilename(filename)
    .replace(/[^\x20-\x7E]/g, "_")
    .replace(/["\\;]/g, "_") || "download";
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

async function deleteOssObjectByKey(objectKey) {
  if (!ossClient || !objectKey) return;
  try {
    await ossClient.delete(objectKey);
  } catch (error) {
    const status = Number(error?.status || error?.statusCode || error?.res?.status || 0);
    if (status === 404 || error?.code === "NoSuchKey") return;
    throw error;
  }
}

async function deleteStoredOssObject(row) {
  if (row?.storage_provider !== "oss" || !row?.object_key) return;
  await deleteOssObjectByKey(row.object_key);
}

async function ossStorageForUpload(item, file) {
  if (!ossClient) {
    throw new Error("OSS 文件存储未配置，不能上传附件");
  }
  const buffer = Buffer.from(file.contentBase64, "base64");
  const objectKey = ossObjectKeyForFile(item, file);
  const result = await ossClient.put(objectKey, buffer, {
    mime: file.mime,
    headers: {
      "Content-Disposition": contentDispositionHeader("attachment", file.filename)
    }
  });
  return {
    storageProvider: "oss",
    bucket: OSS_BUCKET,
    objectKey,
    etag: String(result?.res?.headers?.etag || "").replaceAll('"', ""),
    contentBase64: ""
  };
}

function signedOssUrl(row, disposition = "attachment") {
  if (!ossClient || !row?.object_key) return "";
  try {
    return ossClient.signatureUrl(row.object_key, {
      expires: OSS_SIGNED_URL_EXPIRES_SECONDS,
      response: {
        "content-disposition": contentDispositionHeader(disposition, row.filename)
      }
    });
  } catch (error) {
    console.warn("Failed to sign OSS url", {
      objectKey: row.object_key,
      filename: row.filename,
      error: error?.message || error
    });
    return "";
  }
}

function ossReadErrorDetails(error) {
  return {
    code: String(error?.code || error?.name || "").trim() || "UnknownError",
    status: Number(error?.status || error?.statusCode || error?.res?.status || 0) || undefined,
    requestId: String(error?.requestId || error?.res?.headers?.["x-oss-request-id"] || "").trim() || undefined,
    message: String(error?.message || error || "").trim().slice(0, 240)
  };
}

function waitForOssRetry(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function readOssObjectBuffer(objectKey) {
  if (!ossClient || !objectKey) {
    throw new Error("OSS 文件存储未配置或文件地址为空");
  }

  let lastError = null;
  for (let attempt = 0; attempt <= OSS_READ_RETRY_MAX; attempt += 1) {
    try {
      const result = await ossClient.get(objectKey, { timeout: OSS_REQUEST_TIMEOUT_MS });
      const content = Buffer.isBuffer(result?.content)
        ? result.content
        : Buffer.from(result?.content || []);
      if (!content.length) {
        const emptyError = new Error("OSS 返回空文件内容");
        emptyError.code = "EmptyObject";
        throw emptyError;
      }
      return content;
    } catch (error) {
      lastError = error;
      if (attempt >= OSS_READ_RETRY_MAX) break;
      await waitForOssRetry(OSS_READ_RETRY_DELAY_MS * (attempt + 1));
    }
  }

  throw lastError || new Error("OSS 文件读取失败");
}

async function migrateDatabaseFilesToOss() {
  return withAdvisoryLock(524459, async () => {
    const rows = await db.prepare(`
      SELECT * FROM files
      WHERE COALESCE(storage_provider, 'database') <> 'oss'
        AND COALESCE(object_key, '') = ''
        AND COALESCE(content_base64, '') <> ''
      ORDER BY id ASC
    `).all();
    if (rows.length === 0) return { migrated: 0, skipped: 0 };
    if (!ossClient) {
      console.warn(`Found ${rows.length} database-stored file(s), but OSS is not configured. Configure OSS and restart to migrate them.`);
      return { migrated: 0, skipped: rows.length };
    }

    let migrated = 0;
    for (const row of rows) {
      const file = {
        filename: sanitizeFilename(row.filename),
        mime: normalizeMime(row.mime),
        contentBase64: row.content_base64
      };
      const objectKey = ossObjectKeyForFile({ entityType: row.entity_type, entityId: row.entity_id }, file);
      const result = await ossClient.put(objectKey, Buffer.from(file.contentBase64, "base64"), {
        mime: file.mime,
        headers: {
          "Content-Disposition": contentDispositionHeader("attachment", file.filename)
        }
      });
      await db.prepare(`
        UPDATE files
        SET storage_provider = 'oss',
            bucket = @bucket,
            object_key = @objectKey,
            etag = @etag,
            content_base64 = ''
        WHERE id = @id
      `).run({
        id: row.id,
        bucket: OSS_BUCKET,
        objectKey,
        etag: String(result?.res?.headers?.etag || "").replaceAll('"', "")
      });
      migrated += 1;
    }
    console.log(`Migrated ${migrated} database-stored file(s) to OSS.`);
    return { migrated, skipped: 0 };
  });
}

function resolvePdfFontConfig() {
  const envPath = String(process.env.PDF_FONT_PATH || "").trim();
  const envFamily = String(process.env.PDF_FONT_FAMILY || "").trim();
  return [
    envPath ? { path: envPath, family: envFamily || undefined } : null,
    { path: "/usr/share/fonts/wenquanyi/wqy-zenhei.ttc" },
    { path: "/usr/share/fonts/wqy-zenhei/wqy-zenhei.ttc" },
    { path: "/usr/share/fonts/TTF/wqy-zenhei.ttc" },
    { path: "/usr/share/fonts/noto/NotoSansCJK-Regular.ttc", family: "NotoSansCJKsc-Regular" },
    { path: "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", family: "NotoSansCJKsc-Regular" },
    { path: "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc", family: "NotoSerifCJKsc-Regular" },
    { path: "/Library/Fonts/Arial Unicode.ttf" },
    { path: "/System/Library/Fonts/Supplemental/Arial Unicode.ttf" },
    { path: "C:/Windows/Fonts/msyh.ttc", family: "MicrosoftYaHei" },
    { path: "C:/Windows/Fonts/simsun.ttc", family: "SimSun" },
    { path: "C:/Windows/Fonts/simhei.ttf" }
  ].filter(Boolean).find((item) => fs.existsSync(item.path)) || null;
}

const USER_TEXT_COMPAT_CHAR_MAP = {
  "⺅": "亻",
  "⺆": "冂",
  "⺈": "刀",
  "⺉": "刂",
  "⺊": "卜",
  "⺋": "卩",
  "⺌": "小",
  "⺍": "小",
  "⺎": "兀",
  "⺏": "尢",
  "⺐": "尢",
  "⺑": "彐",
  "⺒": "巳",
  "⺓": "幺",
  "⺔": "彑",
  "⺕": "彐",
  "⺖": "忄",
  "⺗": "心",
  "⺘": "扌",
  "⺙": "攵",
  "⺛": "旡",
  "⺜": "日",
  "⺝": "月",
  "⺞": "歹",
  "⺟": "母",
  "⺠": "民",
  "⺡": "氵",
  "⺢": "氺",
  "⺣": "灬",
  "⺤": "爫",
  "⺥": "爫",
  "⺦": "丬",
  "⺧": "牛",
  "⺨": "犭",
  "⺩": "王",
  "⺪": "疋",
  "⺫": "目",
  "⺬": "礻",
  "⺭": "礻",
  "⺮": "竹",
  "⺯": "糹",
  "⺰": "纟",
  "⺱": "罒",
  "⺲": "罒",
  "⺳": "罒",
  "⺴": "罒",
  "⺵": "罒",
  "⺶": "羊",
  "⺷": "羊",
  "⺸": "羊",
  "⺹": "老",
  "⺺": "聿",
  "⺻": "聿",
  "⺼": "月",
  "⺽": "臼",
  "⺾": "艹",
  "⺿": "艹",
  "⻀": "艹",
  "⻁": "虎",
  "⻂": "衤",
  "⻃": "西",
  "⻄": "西",
  "⻅": "见",
  "⻆": "角",
  "⻇": "角",
  "⻈": "讠",
  "⻉": "贝",
  "⻊": "足",
  "⻋": "车",
  "⻌": "辶",
  "⻍": "辶",
  "⻎": "辶",
  "⻏": "阝",
  "⻐": "钅",
  "⻑": "長",
  "⻒": "镸",
  "⻓": "长",
  "⻔": "门",
  "⻕": "阝",
  "⻖": "阝",
  "⻗": "雨",
  "⻘": "青",
  "⻙": "韦",
  "⻚": "页",
  "⻛": "风",
  "⻜": "飞",
  "⻝": "食",
  "⻞": "食",
  "⻟": "食",
  "⻠": "饣",
  "⻢": "马",
  "⻣": "骨",
  "⻥": "鱼",
  "⻦": "鸟",
  "⻧": "卤",
  "⻨": "麦",
  "⻩": "黄",
  "⻪": "黾",
  "⻫": "齐",
  "⻬": "齐",
  "⻭": "齿",
  "⻮": "齿",
  "⻯": "龙",
  "⻰": "龙",
  "⻱": "龟",
  "⻲": "龟",
  "⻳": "龟"
};
const USER_TEXT_COMPAT_CHAR_RE = new RegExp(`[${Object.keys(USER_TEXT_COMPAT_CHAR_MAP).join("")}]`, "g");
const USER_TEXT_CJK = "\\u3400-\\u9fff\\uf900-\\ufaff";

function normalizeUserText(value = "", options = {}) {
  const source = String(value ?? "");
  let text = typeof source.normalize === "function" ? source.normalize("NFKC") : source;
  text = text
    .replace(USER_TEXT_COMPAT_CHAR_RE, (char) => USER_TEXT_COMPAT_CHAR_MAP[char] || char)
    .replace(/\u00a0/g, " ")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/\r\n?/g, "\n");
  if (options.singleLine) text = text.replace(/\n+/g, " ");
  if (options.compactCjkSpacing) {
    text = text
      .replace(new RegExp(`([${USER_TEXT_CJK}])[\\t ]+(?=[${USER_TEXT_CJK}])`, "gu"), "$1")
      .replace(new RegExp(`([${USER_TEXT_CJK}])[\\t ]+(?=\\d)`, "gu"), "$1")
      .replace(new RegExp(`(\\d)[\\t ]+(?=[${USER_TEXT_CJK}])`, "gu"), "$1")
      .replace(/(\d)[\t ]+(?=\d)/g, "$1")
      .replace(/(\d)\s*-\s*(?=\d)/g, "$1-")
      .replace(new RegExp(`([${USER_TEXT_CJK}])\\s*([:：])\\s*`, "gu"), "$1$2")
      .replace(new RegExp(`([:：])\\s*(?=[${USER_TEXT_CJK}\\d])`, "gu"), "$1");
  }
  if (options.collapseSpaces !== false) text = text.replace(/[ \t]{2,}/g, " ");
  return options.trim === false ? text : text.trim();
}

function userTextValue(value, options = {}) {
  return normalizeUserText(value, {
    singleLine: options.singleLine !== false,
    compactCjkSpacing: true
  });
}

function userMultilineTextValue(value) {
  return normalizeUserText(value, { compactCjkSpacing: true });
}

function userRawMultilineTextValue(value) {
  return String(value ?? "").replace(/\r\n?/g, "\n");
}

function normalizeLocationPartText(value = "") {
  return userTextValue(value);
}

function normalizeLocationDetailText(value = "") {
  return normalizeUserText(value, { trim: false, collapseSpaces: false });
}

function composeLocationEntryText(city = "", district = "", detail = "") {
  const cityText = normalizeLocationPartText(city);
  const districtText = normalizeLocationPartText(district);
  const detailText = normalizeLocationDetailText(detail);
  if (!cityText && !districtText) return detailText;
  if (cityText && !districtText && !detailText) return cityText;
  if (cityText && districtText && !detailText) return [cityText, districtText].join(" / ");
  if (cityText && !districtText && detailText) return [cityText, detailText].join(" / ");
  return [cityText, districtText, detailText].join(" / ");
}

function splitLegacyLocationEntry(value = "") {
  const text = String(value ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return { city: "", district: "", detail: "" };
  const normalized = text.replace(/[／｜|]/g, "/");
  if (!normalized.includes("/")) {
    return { city: "", district: "", detail: text };
  }
  const parts = normalized.split("/").map((part) => part.trim());
  if (!looksLikeLegacyStructuredLocationParts(parts)) {
    return { city: "", district: "", detail: text };
  }
  return {
    city: normalizeLocationPartText(parts[0] || ""),
    district: normalizeLocationPartText(parts[1] || ""),
    detail: normalizeLocationDetailText(parts.slice(2).join(" / "))
  };
}

function looksLikeLegacyStructuredLocationCity(value = "") {
  const text = normalizeLocationPartText(value);
  if (!text || text.length > 12) return false;
  if (["香港", "澳门", "深圳", "东莞", "广州", "惠州", "佛山", "中山", "珠海", "江门", "肇庆"].includes(text)) return true;
  return /(?:市|盟|地区|自治州|特别行政区|特別行政區)$/.test(text);
}

function looksLikeLegacyStructuredLocationDistrict(value = "") {
  const text = normalizeLocationPartText(value);
  if (!text || text.length > 18) return false;
  if (["九龙", "九龍", "新界", "港岛", "港島", "柴湾", "柴灣", "荃湾", "荃灣", "沙田", "屯门", "屯門"].includes(text)) return true;
  return /(?:区|區|县|縣|镇|鎮|乡|鄉|街道|开发区|工業區|工业区|新区)$/.test(text);
}

function looksLikeLegacyStructuredLocationParts(parts = []) {
  const [city = "", district = ""] = parts;
  if (!looksLikeLegacyStructuredLocationCity(city)) return false;
  if (!district) return true;
  return looksLikeLegacyStructuredLocationDistrict(district) || normalizeLocationPartText(district).length <= 12;
}

function parseLocationEntriesJson(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") return [value];
  const text = String(value ?? "").trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") return [parsed];
  } catch {
    // Not JSON; callers may still treat the value as a legacy location string.
  }
  return [];
}

function normalizeLocationEntry(row) {
  if (row && typeof row === "object" && !Array.isArray(row)) {
    const hasStructuredParts = Object.prototype.hasOwnProperty.call(row, "city")
      || Object.prototype.hasOwnProperty.call(row, "district")
      || Object.prototype.hasOwnProperty.call(row, "detail");
    if (hasStructuredParts) {
      return {
        city: normalizeLocationPartText(row.city),
        district: normalizeLocationPartText(row.district),
        detail: normalizeLocationDetailText(row.detail)
      };
    }
    if (Object.prototype.hasOwnProperty.call(row, "value")) {
      return splitLegacyLocationEntry(row.value);
    }
  }
  return splitLegacyLocationEntry(row);
}

function locationEntryHasValue(row = {}) {
  return Boolean(String(row.city || row.district || row.detail || "").trim());
}

function splitLegacyLocationEntries(value = "") {
  const raw = String(value ?? "").replace(/\r\n?/g, "\n");
  if (!raw.trim()) return [];
  return raw
    .split(/[；;]+/)
    .map((entry) => normalizeLocationEntry(entry))
    .filter(locationEntryHasValue);
}

function normalizeLocationEntries(value, fallbackText = "", options = {}) {
  const parsed = parseLocationEntriesJson(value)
    .map((entry) => normalizeLocationEntry(entry))
    .filter(locationEntryHasValue);
  if (parsed.length) return parsed;
  const fallback = normalizeLocationDetailText(fallbackText || (typeof value === "string" ? value : ""));
  if (options.fallbackAsDetail && fallback) {
    return [{ city: "", district: "", detail: fallback }];
  }
  if (typeof value === "string" && options.parseLegacy !== false) {
    return splitLegacyLocationEntries(fallback);
  }
  return [];
}

function hasOwnValue(row = {}, key = "") {
  return row && typeof row === "object" && Object.prototype.hasOwnProperty.call(row, key);
}

function locationEntriesPayloadValue(row = {}, target = "", existingValue = "") {
  const camelKey = `${target}Locations`;
  const snakeKey = `${target}_locations`;
  if (hasOwnValue(row, camelKey)) return { provided: true, value: row[camelKey] };
  if (hasOwnValue(row, snakeKey)) return { provided: true, value: row[snakeKey] };
  return { provided: false, value: existingValue };
}

function normalizeLocationEntriesFromPayload(row = {}, target = "", fallbackText = "", existingValue = "") {
  const { provided, value } = locationEntriesPayloadValue(row, target, existingValue);
  if (provided) {
    return normalizeLocationEntries(value, fallbackText, {
      parseLegacy: false,
      fallbackAsDetail: true
    });
  }
  return normalizeLocationEntries(value, fallbackText);
}

function composeLocationEntriesText(entries = []) {
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => composeLocationEntryText(entry.city, entry.district, entry.detail))
    .filter((entry) => String(entry || "").trim())
    .join("；");
}

function locationEntriesJson(entries = []) {
  return JSON.stringify((Array.isArray(entries) ? entries : [])
    .map((entry) => ({
      city: normalizeLocationPartText(entry.city),
      district: normalizeLocationPartText(entry.district),
      detail: normalizeLocationDetailText(entry.detail)
    }))
    .filter(locationEntryHasValue));
}

function normalizePlateText(value = "") {
  return userTextValue(value)
    .replace(/\s+/g, "")
    .toUpperCase();
}

function textValue(value) {
  if (value === null || value === undefined) return "";
  return String(value);
}

function htmlEscape(value) {
  return textValue(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function csvCell(value) {
  return `"${textValue(value).replaceAll('"', '""')}"`;
}

function csvRows(headers, rows) {
  return [headers, ...rows]
    .map((row) => row.map(csvCell).join(","))
    .join("\n");
}

function shortLocationValue(value) {
  const text = firstExportLocationLine(value);
  const parts = text
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 2 ? parts.slice(0, 2).join(" / ") : text;
}

function firstExportLocationLine(value) {
  const text = textValue(value).replace(/\r/g, "\n").trim();
  if (!text) return "";
  const parts = text
    .split(/[；;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts[0] || text;
}

function dispatchExportNormalizeLocationText(value = "") {
  return String(value || "")
    .replace(/[市区县區镇鎮街道\s/｜|,，-]/g, "")
    .toLowerCase();
}

function dispatchExportLocationAnnotationIndex(value = "") {
  const text = String(value || "").trim();
  if (!text) return -1;
  const patterns = [
    /\s*[+＋]/,
    /\s*(?:联系人|聯絡人|联系电话|電話|手机|手機|备注|備注|客户要求|注意事项|注意事項|仓库|倉庫|货好|貨好|装货地址|卸货地址|进口交货地址|交货地址|提货地址)\s*[:：]?/i
  ];
  let index = -1;
  patterns.forEach((pattern) => {
    const matchIndex = text.search(pattern);
    if (matchIndex >= 0 && (index < 0 || matchIndex < index)) {
      index = matchIndex;
    }
  });
  return index;
}

function dispatchExportTrimLocationAnnotation(value = "") {
  const text = String(value || "").replace(/\r/g, "\n").trim();
  if (!text) return "";
  const cutIndex = dispatchExportLocationAnnotationIndex(text);
  if (cutIndex === 0) return "";
  if (cutIndex > 0) return text.slice(0, cutIndex).trim();
  return text;
}

function dispatchExportLocationParts(value = "") {
  const text = dispatchExportTrimLocationAnnotation(firstExportLocationLine(value));
  if (!text) return { city: "", district: "", detail: "" };
  if (["香港", "澳门"].includes(text.trim())) {
    return { city: text.trim(), district: "", detail: "" };
  }
  if (text.includes("/")) {
    const parts = text.split("/").map((part) => part.trim()).filter(Boolean);
    if (parts.length >= 2) {
      return {
        city: parts[0] || "",
        district: parts[1] || "",
        detail: parts.slice(2).join(" / ")
      };
    }
    return { city: parts[0] || "", district: "", detail: "" };
  }
  const compact = text.replace(/\s+/g, "");
  const cityMatch = compact.match(/^(.+?(?:市|盟|州|地区|特別行政區|特别行政区|香港|澳门))/);
  if (cityMatch) {
    const city = cityMatch[1] || "";
    const rest = compact.slice(city.length);
    const districtMatch = rest.match(/^(.+?(?:区|區|县|縣|镇|鎮|乡|鄉|街道))/);
    return {
      city,
      district: districtMatch?.[1] || "",
      detail: districtMatch ? rest.slice(districtMatch[1].length) : rest
    };
  }
  return {
    city: "",
    district: "",
    detail: text
  };
}

function dispatchExportLocationSummaryPart(value = "") {
  const parts = dispatchExportLocationParts(value);
  return {
    city: dispatchExportTrimLocationAnnotation(parts.city),
    district: dispatchExportTrimLocationAnnotation(parts.district),
    source: dispatchExportTrimLocationAnnotation(firstExportLocationLine(value))
  };
}

function dispatchExportLooksLikeDistrictOnly(value = "") {
  const text = dispatchExportTrimLocationAnnotation(value).replace(/\s+/g, "");
  if (!text) return false;
  if (text.length > 8) return false;
  if (/[0-9:：@#（）()]/.test(text)) return false;
  return !/^(?:联系人|聯絡人|联系电话|電話|手机|手機|备注|備注|客户要求|注意事项|注意事項|仓库|倉庫|货好|貨好|装货地址|卸货地址|进口交货地址|交货地址|提货地址)/i.test(text);
}

function dispatchExportLocationSummarySegments(value = "") {
  return String(value || "")
    .replace(/\r/g, "\n")
    .split(/[；;]+/)
    .flatMap((item) => item.split(/[+＋]/))
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => dispatchExportLocationSummaryPart(item))
    .filter((item) => item.city || item.district || item.source);
}

function dispatchExportLocationSummary(value = "") {
  return dispatchExportLocationSummarySegments(value)
    .map((entry) => String(entry.district || entry.city || entry.source || "").trim())
    .filter(Boolean)
    .join(" + ");
}

function exportLocationCityDistrict(value) {
  const text = firstExportLocationLine(value);
  if (!text) return "";
  if (text.includes("/")) {
    const parts = text
      .split("/")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length >= 3 && /省|自治区|自治州|特别行政区|特別行政區/.test(parts[0])) {
      return parts.slice(1, 3).join("");
    }
    if (parts.length >= 2) return parts.slice(0, 2).join("");
    return parts[0] || "";
  }
  const compact = text.replace(/\s+/g, "");
  const cityMatch = compact.match(/^(.+?(?:市|盟|州|地区|特別行政區|特别行政区))/);
  if (cityMatch) {
    const city = cityMatch[1] || "";
    const rest = compact.slice(city.length);
    const districtMatch = rest.match(/^(.+?(?:区|區|县|縣|镇|鎮|乡|鄉|街道))/);
    return `${city}${districtMatch?.[1] || ""}`;
  }
  return shortLocationValue(text).replace(/\s*\/\s*/g, "");
}

function exportFeeColumnComparableName(column = {}) {
  return exportFeeColumnName(column)
    .replace(/\s*(?:RMB|HKD|人民币|港币)$/i, "")
    .trim();
}

function exportLocationFeeType(column = {}) {
  const feeName = exportFeeColumnComparableName(column);
  if (feeName.includes("装货费")) return "loading";
  if (feeName.includes("卸货费")) return "unloading";
  return "";
}

function formatFeeMathNumber(value) {
  const rawText = textValue(value).trim();
  const amount = Number(value);
  if (!Number.isFinite(amount)) return rawText;
  if (Number.isInteger(amount)) return String(amount);
  return amount.toFixed(2).replace(/\.?0+$/, "");
}

function exportFeeCalculationText(fee = {}) {
  const unitPriceValue = fee.unitPrice ?? fee.unit_price ?? fee.price;
  const amountValue = fee.amount ?? 0;
  const amountNumber = Number(amountValue || 0);
  const unitPriceText = textValue(unitPriceValue).trim();
  const unitPriceNumber = Number(unitPriceValue);
  const rawQuantityValue = fee.quantity ?? fee.qty;
  const quantityTextRaw = textValue(rawQuantityValue).trim();
  const quantityValue = quantityTextRaw
    ? rawQuantityValue
    : (Number.isFinite(amountNumber) && amountNumber !== 0 ? 1 : "");
  const quantityText = textValue(quantityValue).trim();
  const derivedUnitPrice = !unitPriceText && quantityText
    ? (Number.isFinite(Number(quantityValue)) && Number(quantityValue) !== 0 ? amountNumber / Number(quantityValue) : null)
    : null;
  const resolvedUnitPriceValue = unitPriceText && Number.isFinite(unitPriceNumber)
    ? unitPriceValue
    : derivedUnitPrice;
  const hasUsefulUnitPrice = Number.isFinite(Number(resolvedUnitPriceValue))
    && (Number(resolvedUnitPriceValue) !== 0 || amountNumber === 0);
  if (quantityText && hasUsefulUnitPrice) {
    return `${formatFeeMathNumber(quantityValue)}*${formatFeeMathNumber(resolvedUnitPriceValue)}=${formatFeeMathNumber(amountValue)}`;
  }
  return formatFeeMathNumber(amountValue);
}

function locationFeeDetailForColumn(order, column) {
  const locationType = exportLocationFeeType(column);
  if (!locationType) return "";
  const feeName = exportFeeColumnComparableName(column) || exportColumnBaseLabel(column) || "费用";
  const locationText = exportLocationCityDistrict(order?.[locationType]);
  const rows = feeRowsForColumn(order, column)
    .filter((fee) => Number(fee.amount || 0) !== 0);
  const detail = rows
    .map((fee) => [locationText, exportFeeCalculationText(fee)].filter(Boolean).join(" "))
    .filter(Boolean)
    .join("；");
  if (!detail) return "";
  return `${feeName}：${detail}`;
}

function exportFeeAdvanceAddress(fee = {}) {
  return textValue(fee.advanceAddress || fee.advance_address).trim();
}

function exportFeeAdvanceAddressDisplay(fee = {}) {
  const text = exportFeeAdvanceAddress(fee);
  if (!text) return "";
  return text
    .replace(/\r/g, "\n")
    .split(/\n+/)
    .map((line) => shortLocationValue(line.trim()))
    .filter(Boolean)
    .join("；");
}

function isAdvanceExportFee(fee = {}) {
  return textValue(fee.category).trim() === "代垫";
}

function formatExportAmount(value, emptyZero = true) {
  const amount = Number(value || 0);
  if (!amount && emptyZero) return "";
  return amount ? amount.toLocaleString("zh-Hans-CN") : "0";
}

function duplicateFeeDisplayForColumn(rows = []) {
  const detailRows = rows.filter((fee) => Number(fee.amount || 0) !== 0);
  if (detailRows.length <= 1) return "";
  const parts = detailRows
    .map((fee) => {
      const amountText = formatExportAmount(Number(fee.amount || 0), false);
      const address = isAdvanceExportFee(fee) ? exportFeeAdvanceAddressDisplay(fee) : "";
      return `${address}${amountText}`;
    })
    .filter(Boolean);
  if (parts.length <= 1) return "";
  const total = detailRows.reduce((sum, fee) => sum + Number(fee.amount || 0), 0);
  return `${parts.join("+")}=${formatExportAmount(total, false)}`;
}

function exportFeeItemCurrencyForColumn(column = {}) {
  const feeItemId = textValue(column?.feeItemId).trim();
  const feeName = textValue(column?.feeName || column?.label).trim();
  const columnCurrency = textValue(column?.feeCurrency).trim();
  if (columnCurrency) return columnCurrency;
  if (feeItemId) {
    const row = db
      .prepare("SELECT currency FROM fee_items WHERE id = ? AND deleted_at IS NULL")
      .get(Number(feeItemId));
    if (row?.currency) return row.currency;
  }
  if (feeName) {
    const row = [...exportFeeNameVariants(feeName)]
      .map((name) => db
        .prepare("SELECT currency FROM fee_items WHERE name = ? AND deleted_at IS NULL")
        .get(name))
      .find(Boolean);
    if (row?.currency) return row.currency;
  }
  return "";
}

function feeAmountForColumn(order, column) {
  return feeRowsForColumn(order, column)
    .reduce((sum, fee) => sum + Number(fee.amount || 0), 0);
}

function feeDisplayForColumn(order, column, options = {}) {
  const rows = feeRowsForColumn(order, column);
  // 装货费/卸货费明细改放到备注，单元格只保留金额，便于合计公式计算。
  if (exportLocationFeeType(column)) {
    const amount = rows.reduce((sum, fee) => sum + Number(fee.amount || 0), 0);
    return formatExportAmount(amount);
  }
  const duplicateDetail = duplicateFeeDisplayForColumn(rows);
  if (duplicateDetail) return duplicateDetail;
  if (options.includeAdvanceAddress) {
    const detailRows = rows
      .filter((fee) => Number(fee.amount || 0) !== 0 || exportFeeAdvanceAddress(fee))
      .map((fee) => {
        const amountText = formatExportAmount(Number(fee.amount || 0));
        if (!amountText) return "";
        const address = isAdvanceExportFee(fee) ? exportFeeAdvanceAddressDisplay(fee) : "";
        return address ? `${address}：${amountText}` : amountText;
      })
      .filter(Boolean);
    if (detailRows.length) return detailRows.join("；");
  }
  const amount = rows.reduce((sum, fee) => sum + Number(fee.amount || 0), 0);
  const amountText = formatExportAmount(amount);
  if (amountText) return amountText;
  return "";
}

function feeRemarkForColumn(order, column) {
  const remarks = feeRowsForColumn(order, column)
    .map((fee) => exportFeeUserRemark(fee))
    .filter(Boolean);
  return Array.from(new Set(remarks)).join("；");
}

function exportOrderColumnComment(order, column) {
  if (!isExportFeeItemColumn(column)) return "";
  return feeRemarkForColumn(order, column);
}

function feeHasRecordedValue(fee) {
  if (!textValue(fee?.name).trim()) return false;
  return Number(fee?.amount || 0) !== 0
    || Boolean(textValue(fee?.quantity).trim())
    || Boolean(textValue(fee?.remark).trim());
}

function feeRowsForColumn(order, column) {
  const fees = Array.isArray(order?.fees) ? order.fees : [];
  const feeItemId = textValue(column?.feeItemId).trim();
  const rawFeeName = textValue(column?.feeName || column?.label).trim();
  const feeName = exportFeeColumnComparableName(column);
  const feeNameVariants = new Set([
    ...exportFeeNameVariants(rawFeeName),
    ...exportFeeNameVariants(feeName)
  ]);
  const renamedFeeName = [...EXPORT_FEE_NAME_ALIASES.values()].find((name) => feeNameVariants.has(name));
  const feeCurrency = exportFeeItemCurrencyForColumn(column);
  const normalizedColumnCurrency = normalizeFeeCurrency(feeCurrency);
  if (!feeItemId && !rawFeeName && !feeName) return [];
  return fees.filter((fee) => {
    const name = textValue(fee.name).trim();
    const canonicalName = canonicalExportFeeName(name);
    const itemId = textValue(fee.feeItemId || fee.fee_item_id).trim();
    const currencyMatches = !feeCurrency || normalizeFeeCurrency(fee.currency) === normalizedColumnCurrency;
    if (feeItemId && itemId) {
      // Historical snapshots can use a different item ID for the renamed tax.
      // The merged alias column must include both IDs without mixing currencies.
      const renamedFeeMatches = canonicalName === renamedFeeName;
      return (itemId === feeItemId || renamedFeeMatches) && currencyMatches;
    }
    return (feeNameVariants.has(name) || feeNameVariants.has(canonicalName)) && currencyMatches;
  });
}

function feeColumnHasRecordedValue(column, orders = []) {
  return orders.some((order) => feeRowsForColumn(order, column).some(feeHasRecordedValue));
}

function feeColumnHasDisplayValue(column, orders = []) {
  return orders.some((order) => feeRowsForColumn(order, column).some((fee) =>
    Number(fee?.amount || 0) !== 0
  ));
}

function isExportAmountColumn(column) {
  const key = textValue(column?.key);
  const label = textValue(column?.label);
  return key === "__hkdTotal"
    || key === "__rmbTotal"
    || key === "receivableHKD"
    || key === "receivableRMB"
    || column.amount === true
    || key.startsWith("fee-item-")
    || isExportFeeItemColumn(column)
    || /金额|应收|港币|人民币|运费|税金|过磅费|停车费|登记费|等候费|装货费|卸货费/.test(label);
}

function exportOrderColumnAmount(order, column) {
  const key = textValue(column?.key);
  if (key === "__sequence") return 0;
  if (key === "__chargeNote") return 0;
  if (key === "__hkdTotal") return Number(order?.receivableHKD || 0);
  if (key === "__rmbTotal") return Number(order?.receivableRMB || 0);
  if (column?.linkedCustomsField === "itemCount" || key.startsWith("linkedCustomsItemCount:")) {
    return Number(linkedCustomsIndexedColumnValue(order, column) || 0);
  }
  if (key === "linkedCustomsItemCount") return Number(order?.linkedCustomsBusiness?.itemCount || 0);
  if (key === "linkedCustomsPageCount") return Number(order?.linkedCustomsBusiness?.pageCount || 0);
  if (key === "linkedCustomsPageFee") return Number(order?.linkedCustomsBusiness?.pageFee || 0);
  if (key === "linkedCustomsProductionCertificateFee") return Number(order?.linkedCustomsBusiness?.productionCertificateFee || 0);
  if (key === "linkedCustomsCustomsFee") return Number(order?.linkedCustomsBusiness?.customsFee || 0);
  if (key === "linkedCustomsManifestFee") return Number(order?.linkedCustomsBusiness?.manifestFee || 0);
  if (key === "linkedCustomsCheckFee") return Number(order?.linkedCustomsBusiness?.checkFee || 0);
  if (key === "linkedCustomsVerificationFee") return Number(order?.linkedCustomsBusiness?.verificationFee || 0);
  if (key === "linkedCustomsOtherFee") return Number(order?.linkedCustomsBusiness?.otherFee || 0);
  if (key === "linkedCustomsTotal") return Number(order?.linkedCustomsBusiness?.total || 0);
  if (key.startsWith("linkedCustomsCustom:")) {
    const name = key.slice("linkedCustomsCustom:".length);
    const field = normalizeCustomsBusinessCustomFields(order?.linkedCustomsBusiness?.customFields).find((item) => item.name === name);
    return field ? Number(field.value || 0) : 0;
  }
  if (isExportFeeItemColumn(column)) return feeAmountForColumn(order, column);
  if (key === "receivableHKD" || key === "receivableRMB") return Number(order?.[key] || 0);
  return Number(order?.[key] || 0);
}

function firstExportFieldValue(...values) {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string" && !value.trim()) continue;
    return value;
  }
  return "";
}

function exportOrderFieldValue(order = {}, key = "", column = {}) {
  const label = exportColumnBaseLabel(column);
  if (key === "no" || key === "orderNo" || key === "order_no" || key === "订单号" || label === "订单号") {
    return firstExportFieldValue(order?.no, order?.orderNo, order?.order_no);
  }
  if (key === "dispatchNo" || key === "dispatch_no" || key === "排车单号" || label === "排车单号") {
    return firstExportFieldValue(order?.dispatchNo, order?.dispatch_no);
  }
  if (key === "date" || key === "orderDate" || key === "order_date" || key === "日期" || label === "日期") {
    return firstExportFieldValue(order?.date, order?.orderDate, order?.order_date);
  }
  if (key === "customer" || key === "customerName" || key === "customer_name" || key === "客户" || label === "客户" || label === "客户简称") {
    return firstExportFieldValue(order?.customer, order?.customerName, order?.customer_name);
  }
  if (key === "quantity" || key === "pieces" || key === "pieceCount" || key === "piece_count" || key === "件数" || key === "件/板数" || key === "件数/板数" || label === "件数" || label === "件/板数" || label === "件数/板数") {
    return firstExportFieldValue(order?.quantity, order?.pieces, order?.pieceCount, order?.piece_count);
  }
  if (key === "tonnage" || key === "tons" || key === "吨位" || label === "吨位") {
    return firstExportFieldValue(order?.tonnage, order?.tons);
  }
  if (key === "plate" || key === "vehiclePlate" || key === "vehicle_plate" || key === "carPlate" || key === "car_plate" || key === "车牌" || label === "车牌") {
    return firstExportFieldValue(order?.plate, order?.vehiclePlate, order?.vehicle_plate, order?.carPlate, order?.car_plate);
  }
  if (key === "sixSheetNo" || key === "six_sheet_no" || key === "六联单号" || key === "六连单号" || label === "六联单号" || label === "六连单号") {
    return orderSixSheetNoValue(order);
  }
  if (key === "tripNo" || key === "trip_no" || key === "车次号" || label === "车次号") {
    return firstExportFieldValue(order?.tripNo, order?.trip_no);
  }
  return order?.[key];
}

function exportOrderColumnValue(order, column, rowIndex = 0, options = {}) {
  const key = textValue(column?.key);
  const customDeclarationNoIndex = Number(column?.orderCustomsDeclarationNoIndex);
  if (Number.isInteger(customDeclarationNoIndex) && customDeclarationNoIndex >= 0) {
    return order?.customsDeclarationNosForExport?.[customDeclarationNoIndex] || "";
  }
  if (key === "__sequence") return rowIndex + 1;
  if (key === "__chargeNote") return orderChargeNoteText(order, options.columns);
  if (key === "__hkdTotal") return formatExportAmount(order?.receivableHKD);
  if (key === "__rmbTotal") return formatExportAmount(order?.receivableRMB);
  if (column?.linkedCustomsField || key.startsWith("linkedCustomsDeclarationNo:") || key.startsWith("linkedCustomsItemCount:")) {
    const value = linkedCustomsIndexedColumnValue(order, column);
    if (column?.linkedCustomsField === "itemCount" || key.startsWith("linkedCustomsItemCount:")) {
      return formatExportAmount(value);
    }
    return value ?? "";
  }
  if (key === "linkedCustomsDate"
    || key === "linkedCustomsDeclarationNo"
    || key === "linkedCustomsSixSheetNo"
    || key === "linkedCustomsCompany"
    || key === "linkedCustomsDirection"
    || key === "linkedCustomsRemark") {
    return linkedCustomsBusinessFixedColumnValue(order, column);
  }
  if (key === "linkedCustomsItemCount"
    || key === "linkedCustomsPageCount"
    || key === "linkedCustomsPageFee"
    || key === "linkedCustomsProductionCertificateFee"
    || key === "linkedCustomsCustomsFee"
    || key === "linkedCustomsManifestFee"
    || key === "linkedCustomsInspectionFee"
    || key === "linkedCustomsCheckFee"
    || key === "linkedCustomsVerificationFee"
    || key === "linkedCustomsOtherFee"
    || key === "linkedCustomsTotal"
    || key.startsWith("linkedCustomsCustom:")) {
    return formatExportAmount(exportOrderColumnAmount(order, column));
  }
  if (key === "loading" || key === "unloading") return shortLocationValue(order?.[key]);
  if (isExportFeeItemColumn(column)) return feeDisplayForColumn(order, column, options);
  if (key === "receivableHKD" || key === "receivableRMB") return formatExportAmount(order?.[key]);
  if (key === "newOld") return normalizeOrderNewOld(order?.newOld ?? order?.new_old);
  if (key === "specialCar") return booleanFlag(order?.specialCar ?? order?.special_car, false) ? "专车" : "";
  const value = exportOrderFieldValue(order, key, column);
  if (value !== undefined && value !== null && value !== "" && Number(value) === 0) return "";
  return value ?? "";
}

function normalizeExportExchange(input = null) {
  const mode = textValue(input?.mode || input?.exchangeMode).trim();
  const rate = Number(input?.rate ?? input?.exchangeRate ?? 0);
  if (!["hkd-to-rmb", "rmb-to-hkd"].includes(mode) || !Number.isFinite(rate) || rate <= 0) {
    return null;
  }
  return { mode, rate };
}

function exportTotalAmountForColumn(orders, column, exchange = null, options = {}) {
  const key = textValue(column?.key);
  const hkdTotal = orders.reduce((sum, order) => sum + Number(order?.receivableHKD || 0), 0);
  const rmbTotal = orders.reduce((sum, order) => sum + Number(order?.receivableRMB || 0), 0);
  if (!options.rawCurrencyTotals && exchange?.mode === "hkd-to-rmb" && (key === "__rmbTotal" || key === "receivableRMB")) {
    return rmbTotal + (hkdTotal * exchange.rate);
  }
  if (!options.rawCurrencyTotals && exchange?.mode === "rmb-to-hkd" && (key === "__hkdTotal" || key === "receivableHKD")) {
    return hkdTotal + (rmbTotal / exchange.rate);
  }
  return orders.reduce((sum, order) => sum + exportOrderColumnAmount(order, column), 0);
}

function isLinkedCustomsItemCountExportColumn(column = {}) {
  const key = textValue(column?.key);
  return column?.linkedCustomsField === "itemCount"
    || key === "linkedCustomsItemCount"
    || key.startsWith("linkedCustomsItemCount:");
}

function exportTotalRow(orders, columns, exchangeInput = null, options = {}) {
  const exchange = normalizeExportExchange(exchangeInput);
  const totalOrders = Array.isArray(options.totalOrders) ? options.totalOrders : orders;
  return columns.map((column, index) => {
    if (index === 0) return "合计";
    // 品名项数只做展示，不参与底部合计。
    if (!isExportAmountColumn(column) || isLinkedCustomsItemCountExportColumn(column)) return "";
    return formatExportAmount(exportTotalAmountForColumn(totalOrders, column, exchange, options), false);
  });
}

// 对账单客户的增值税税点（%）。一份客户对账单只有一个客户，取第一个有税点的订单。
function exportStatementVatRate(orders = []) {
  for (const order of orders) {
    const rate = normalizeCustomerVatRate(order?.customerVatRate ?? order?.customer_vat_rate);
    if (rate > 0) return rate;
  }
  return 0;
}

function exportVatRateLabel(rate = 0) {
  return `含${String(Number(rate))}%增值税价格：`;
}

function exportSettlementTotalSummary(orders = [], exchangeInput = null) {
  const exchange = normalizeExportExchange(exchangeInput);
  if (!exchange) return null;
  const hkd = orders.reduce((sum, order) => sum + Number(order?.receivableHKD || 0), 0);
  const rmb = orders.reduce((sum, order) => sum + Number(order?.receivableRMB || 0), 0);
  if (exchange.mode === "rmb-to-hkd") {
    return {
      currency: "港币",
      label: "总计港币合计：",
      amount: hkd + (rmb / exchange.rate),
      hkd,
      rmb,
      rate: exchange.rate,
      targetKeys: ["__hkdTotal", "receivableHKD"]
    };
  }
  return {
    currency: "人民币",
    label: "总计人民币合计：",
    amount: rmb + (hkd * exchange.rate),
    hkd,
    rmb,
    rate: exchange.rate,
    targetKeys: ["__rmbTotal", "receivableRMB"]
  };
}

function exportPreferredColumnIndex(columns = [], keys = []) {
  for (const key of keys) {
    const index = columns.findIndex((column) => textValue(column?.key) === key);
    if (index >= 0) return index;
  }
  return -1;
}

function exportSettlementTotalTargetIndex(columns = [], summary = null) {
  const keys = Array.isArray(summary?.targetKeys) ? summary.targetKeys : [];
  const index = exportPreferredColumnIndex(columns, keys);
  return index >= 0 ? index : Math.max(0, columns.length - 1);
}

function exportSettlementTotalRow(orders, columns, exchangeInput = null, options = {}) {
  const totalOrders = Array.isArray(options.totalOrders) ? options.totalOrders : orders;
  const summary = exportSettlementTotalSummary(totalOrders, exchangeInput);
  if (!summary) return null;
  const targetIndex = exportSettlementTotalTargetIndex(columns, summary);
  const labelIndex = Math.max(0, targetIndex - 1);
  const values = columns.map(() => "");
  values[labelIndex] = summary.label;
  values[targetIndex] = formatExportAmount(summary.amount, false);
  return {
    kind: "settlementTotal",
    values,
    summary,
    labelIndex,
    targetIndex
  };
}

function exportNativeVatTotalRow(orders = [], columns = [], vatRate = 0, options = {}) {
  const totalOrders = Array.isArray(options.totalOrders) ? options.totalOrders : orders;
  const values = columns.map(() => "");
  const labelIndex = 0;
  values[labelIndex] = exportVatRateLabel(vatRate);
  ["__hkdTotal", "receivableHKD", "__rmbTotal", "receivableRMB"].forEach((key) => {
    const index = columns.findIndex((column) => textValue(column?.key) === key);
    if (index < 0 || values[index]) return;
    const amount = totalOrders.reduce((sum, order) => sum + exportOrderColumnAmount(order, columns[index]), 0);
    values[index] = formatExportAmount(Number((amount * (1 + vatRate / 100)).toFixed(2)), false);
  });
  return {
    kind: "vatTotal",
    values,
    summary: { vatRate },
    labelIndex,
    targetIndex: -1
  };
}

function isCustomerStatementExportTitle(title = "") {
  return textValue(title).trim().startsWith("客户对账单");
}

function isSupplierStatementExportTitle(title = "") {
  return textValue(title).trim().startsWith("供应商对账单");
}

// Keep printed statements legible, including exports from older templates.
const STATEMENT_TABLE_BORDER_COLOR = "#000000";
const STATEMENT_TABLE_BORDER_WIDTH = 1.5;
const STATEMENT_TABLE_EXCEL_BORDER = { style: "medium", color: { argb: "FF000000" } };

function statementExcelTableBorder() {
  const border = STATEMENT_TABLE_EXCEL_BORDER;
  return { top: border, left: border, bottom: border, right: border };
}

function shouldIncludeSettlementTotal(title = "", exchangeInput = null) {
  return isCustomerStatementExportTitle(title) && Boolean(normalizeExportExchange(exchangeInput));
}

function exportOrderNoForSort(order = {}) {
  return textValue(order?.no || order?.orderNo || order?.order_no).trim();
}

function sortOrdersForExport(orders = []) {
  return [...orders];
}

function exportTableRowData(orders, columns, exchange = null, options = {}) {
  const sortedOrders = sortOrdersForExport(orders);
  const includeSettlementTotal = Boolean(options.includeSettlementTotal);
  const totalOrders = options.excludeChargedFromTotals
    ? sortedOrders.filter((order) => !orderIsCharged(order))
    : sortedOrders;
  const valueOptions = {
    includeAdvanceAddress: Boolean(options.includeAdvanceAddress)
  };
  const rows = sortedOrders.map((order, rowIndex) => ({
    kind: "order",
    order,
    values: columns.map((column) => exportOrderColumnValue(order, column, rowIndex, { ...valueOptions, columns }))
  }));
  rows.push({
    kind: "total",
    values: exportTotalRow(sortedOrders, columns, exchange, {
      rawCurrencyTotals: includeSettlementTotal,
      totalOrders
    })
  });
  const settlementRow = includeSettlementTotal
    ? exportSettlementTotalRow(sortedOrders, columns, exchange, { totalOrders })
    : null;
  if (settlementRow) rows.push(settlementRow);
  const vatRate = options.includeVatRow ? exportStatementVatRate(totalOrders) : 0;
  if (vatRate > 0) {
    if (settlementRow) {
      const vatValues = columns.map(() => "");
      vatValues[settlementRow.labelIndex] = exportVatRateLabel(vatRate);
      vatValues[settlementRow.targetIndex] = formatExportAmount(
        Number((settlementRow.summary.amount * (1 + vatRate / 100)).toFixed(2)),
        false
      );
      rows.push({
        kind: "vatTotal",
        values: vatValues,
        summary: { ...settlementRow.summary, vatRate },
        labelIndex: settlementRow.labelIndex,
        targetIndex: settlementRow.targetIndex
      });
    } else {
      rows.push(exportNativeVatTotalRow(sortedOrders, columns, vatRate, { totalOrders }));
    }
  }
  return { sortedOrders, totalOrders, rows };
}

function exportTableRows(orders, columns, exchange = null, options = {}) {
  return exportTableRowData(orders, columns, exchange, options).rows.map((row) => row.values);
}

function exportFilenamePart(value, fallback = "未填写") {
  return textValue(value || fallback)
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, "")
    .trim() || fallback;
}

function exportOrderDailySequence(order) {
  const match = textValue(order?.no).match(/(\d+)$/);
  if (!match) return "01";
  return String(Number(match[1].slice(-2)) || 1).padStart(2, "0");
}

function orderExportFilename(orders, extension) {
  const first = orders[0] || {};
  const customer = exportFilenamePart(first.customer || "客户");
  const date = exportFilenamePart(first.date || todayInputValue()).replaceAll("-", "");
  const sequence = exportOrderDailySequence(first);
  return `${customer}_${date}${sequence}.${extension}`;
}

async function exportTemplateById(templateId) {
  const id = Number(templateId || 0);
  if (!id) return null;
  const row = await db.prepare("SELECT * FROM templates WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row?.content) return null;
  try {
    const content = JSON.parse(row.content);
    return content?.type === "visual-export-template" ? content : null;
  } catch {
    return null;
  }
}

async function exportTemplateMetaById(templateId) {
  const id = Number(templateId || 0);
  if (!id) return null;
  return db.prepare("SELECT id, name, content FROM templates WHERE id = ? AND deleted_at IS NULL").get(id);
}

function isKenfaExportTemplatePayload(value = null) {
  if (!value || typeof value !== "object") return false;
  return value.type === "kenfa-export-template" || value.exportKind === "kenfa";
}

function exportColumnsFromTemplate(template = null) {
  const normalized = normalizeExportTemplate(template);
  const columns = normalized?.columns?.length
    ? normalized.columns
    : ORDER_EXPORT_COLUMNS.map(([label, key, width]) => ({ label, key, width }));
  const withoutSequenceColumn = columns.filter((column) =>
    column.key !== ORDER_EXPORT_SYSTEM_SEQUENCE_COLUMN.key
    && !ORDER_EXPORT_REMOVED_COLUMN_KEYS.has(String(column.key || ""))
  );
  const visibleColumns = withoutSequenceColumn.filter((column) => column.visible !== false);
  const bodyColumns = visibleColumns.filter((column) => !ORDER_EXPORT_SYSTEM_TOTAL_COLUMN_KEYS.has(column.key));
  const configuredTotals = visibleColumns
    .filter((column) => ORDER_EXPORT_SYSTEM_TOTAL_COLUMN_KEYS.has(column.key))
    .map((column, index) => ({ column, index }));
  const hasSavedTotalOrder = configuredTotals.some(({ column }) => exportTemplateColumnHasSavedOrder(column));
  const totalOrder = hasSavedTotalOrder
    ? new Map(configuredTotals.map(({ column, index }) => [column.key, index]))
    : new Map();
  const totalColumns = ORDER_EXPORT_SYSTEM_TOTAL_COLUMNS
    .map((systemColumn, index) => ({
      ...systemColumn,
      ...(visibleColumns.find((column) => column.key === systemColumn.key) || {}),
      fallbackOrder: configuredTotals.length + index
    }))
    .sort((left, right) =>
      (totalOrder.get(left.key) ?? left.fallbackOrder)
      - (totalOrder.get(right.key) ?? right.fallbackOrder)
    )
    .map(({ fallbackOrder, ...column }) => column);
  return [{ ...ORDER_EXPORT_SYSTEM_SEQUENCE_COLUMN }, ...bodyColumns, ...totalColumns];
}

function statementColumnMatchesKey(column = {}, requiredKey = "") {
  const key = textValue(column?.key).trim();
  const label = exportColumnBaseLabel(column).trim();
  const aliases = {
    no: ["no", "orderNo", "order_no", "订单号"],
    date: ["date", "orderDate", "order_date", "日期"],
    customer: ["customer", "customerName", "customer_name", "客户", "客户简称"],
    quantity: ["quantity", "pieces", "pieceCount", "piece_count", "件数", "件/板数", "件数/板数"],
    tonnage: ["tonnage", "tons", "吨位"],
    plate: ["plate", "vehiclePlate", "vehicle_plate", "carPlate", "car_plate", "车牌"]
  };
  return (aliases[requiredKey] || []).includes(key) || (aliases[requiredKey] || []).includes(label);
}

function ensureStatementRequiredColumns(columns = []) {
  const result = [...columns];
  const firstBodyDataColumnIndex = () => result.findIndex((column) =>
    isExportFeeItemColumn(column)
    || ORDER_EXPORT_SYSTEM_TOTAL_COLUMN_KEYS.has(textValue(column?.key))
    || textValue(column?.key) === "__chargeNote"
  );
  STATEMENT_REQUIRED_COLUMNS.forEach((requiredColumn) => {
    if (result.some((column) => statementColumnMatchesKey(column, requiredColumn.key))) return;
    const insertAt = firstBodyDataColumnIndex() >= 0 ? firstBodyDataColumnIndex() : result.length;
    result.splice(insertAt, 0, { ...requiredColumn });
  });
  return result;
}

function normalizeFeeCurrency(value = "") {
  const text = textValue(value).trim().toUpperCase();
  if (text === "人民币" || text === "RMB") return "RMB";
  return "HKD";
}

function currencyDisplay(value = "") {
  return normalizeFeeCurrency(value) === "RMB" ? "RMB" : "HKD";
}

function currencyNameDisplay(value = "") {
  return normalizeFeeCurrency(value) === "RMB" ? "人民币" : "港币";
}

function exportColumnCurrencyLabel(column = {}) {
  const key = textValue(column.key);
  if (key === "__hkdTotal" || key === "receivableHKD") return "HKD";
  if (key === "__rmbTotal" || key === "receivableRMB") return "RMB";
  if (key.startsWith("fee-item-") || column.feeItemId || column.feeName) {
    const feeCurrency = exportFeeItemCurrencyForColumn(column);
    return feeCurrency ? currencyDisplay(feeCurrency) : "";
  }
  return "";
}

function exportColumnBaseLabel(column = {}) {
  const label = textValue(column.label);
  const currency = exportColumnCurrencyLabel(column);
  if (!currency) return label;
  const normalizedCurrency = normalizeFeeCurrency(currency);
  const displayCurrency = currencyNameDisplay(currency);
  return label
    .replace(new RegExp(`\\s*(?:${currency}|${normalizedCurrency}|${displayCurrency})$`, "i"), "")
    .trim() || label;
}

function exportColumnHeaderText(column = {}) {
  const currency = exportColumnCurrencyLabel(column);
  return currency ? `${exportColumnBaseLabel(column)}\n${currency}` : exportColumnBaseLabel(column);
}

function exportColumnHeaderHtml(column = {}) {
  const currency = exportColumnCurrencyLabel(column);
  const label = htmlEscape(exportColumnBaseLabel(column));
  if (!currency) return label;
  return `<span class="table-header-label">${label}</span><span class="table-header-currency">${htmlEscape(currency)}</span>`;
}

function exportColumnHeaderBold(column = {}, template = null) {
  if (column.headerBold === true) return true;
  if (column.headerBold === false) return false;
  return template?.tableHeaderBold !== false;
}

// Keep every customer statement's fee columns in a stable RMB-then-HKD order.
function groupCustomerStatementFeeColumns(bodyColumns = [], totalColumns = [], customerName = "", orders = [], enabled = false) {
  if (!enabled) {
    return { bodyColumns, totalColumns };
  }
  const feeColumns = bodyColumns.filter(isExportFeeItemColumn);
  if (!feeColumns.length) return { bodyColumns, totalColumns };
  const firstFeeIndex = bodyColumns.findIndex(isExportFeeItemColumn);
  const nonFeeColumns = bodyColumns.filter((column) => !isExportFeeItemColumn(column));
  const nonFeeColumnsBeforeFirstFee = bodyColumns
    .slice(0, firstFeeIndex)
    .filter((column) => !isExportFeeItemColumn(column)).length;
  const rmbColumns = feeColumns.filter((column) => exportColumnCurrencyLabel(column) === "RMB");
  const hkdColumns = feeColumns.filter((column) => exportColumnCurrencyLabel(column) === "HKD");
  const unknownColumns = feeColumns.filter((column) => !["RMB", "HKD"].includes(exportColumnCurrencyLabel(column)));
  const groupedFeeBlock = [
    ...rmbColumns,
    ...hkdColumns,
    ...unknownColumns
  ];
  const nextBodyColumns = [
    ...nonFeeColumns.slice(0, nonFeeColumnsBeforeFirstFee),
    ...groupedFeeBlock,
    ...nonFeeColumns.slice(nonFeeColumnsBeforeFirstFee)
  ];
  const rmbTotal = totalColumns.find((column) => textValue(column?.key) === "__rmbTotal");
  const hkdTotal = totalColumns.find((column) => textValue(column?.key) === "__hkdTotal");
  const orderedTotals = [
    ...(rmbTotal ? [rmbTotal] : []),
    ...(hkdTotal ? [hkdTotal] : []),
    ...totalColumns.filter((column) => column !== rmbTotal && column !== hkdTotal)
  ];
  return {
    bodyColumns: nextBodyColumns,
    totalColumns: orderedTotals
  };
}

function pdfTextWithWeight(doc, text, x, y, options = {}, bold = false) {
  doc.text(text, x, y, options);
  if (bold) doc.text(text, x + 0.18, y, options);
}

function dynamicExportFeeColumns(orders = [], existingColumns = []) {
  const existingFeeKeys = new Set(existingColumns
    .filter(isExportFeeItemColumn)
    .map(exportFeeColumnKey)
    .filter((key) => !key.startsWith("|")));
  const feeColumns = [];
  const seen = new Set();
  orders.forEach((order) => {
    (Array.isArray(order?.fees) ? order.fees : []).forEach((fee) => {
      const name = canonicalExportFeeName(fee.name);
      const currency = normalizeFeeCurrency(fee.currency);
      if (!name || Number(fee?.amount || 0) === 0) return;
      const key = `${name}|${currency}`;
      if (existingFeeKeys.has(key)) return;
      if (seen.has(key)) return;
      seen.add(key);
      feeColumns.push({
        key: `fee-item-dynamic-${feeColumns.length + 1}`,
        label: name,
        feeName: name,
        feeCurrency: currency,
        width: Math.max(76, Math.min(140, stringDisplayWidth(`${name} ${currency}`) * 8))
      });
    });
  });
  return feeColumns;
}

function normalizeTemplateFeeColumnsForOrders(columns = [], orders = []) {
  const orderFeeCurrenciesByName = new Map();
  orders.forEach((order) => {
    (Array.isArray(order?.fees) ? order.fees : []).forEach((fee) => {
      if (!feeHasRecordedValue(fee)) return;
      const canonicalName = canonicalExportFeeName(fee.name);
      if (!canonicalName) return;
      const currencies = orderFeeCurrenciesByName.get(canonicalName) || new Set();
      currencies.add(normalizeFeeCurrency(fee.currency));
      orderFeeCurrenciesByName.set(canonicalName, currencies);
    });
  });
  const seen = new Set();
  return columns.flatMap((column) => {
    if (!isExportFeeItemColumn(column)) return column;
    column = normalizeExportTemplateColumn(column);
    const columnName = canonicalExportFeeName(column.feeName || column.label);
    const actualCurrencies = orderFeeCurrenciesByName.get(columnName);
    const hasConfiguredCurrency = Boolean(textValue(column.feeCurrency).trim());
    if (!hasConfiguredCurrency && actualCurrencies?.size > 1) {
      // Old templates can omit the currency entirely. Give each actual
      // currency its own column so it is neither lost nor counted twice.
      return ["RMB", "HKD"].filter((currency) => actualCurrencies.has(currency))
        .map((currency, index) => ({
          ...column,
          key: index === 0 ? column.key : `${column.key}-${currency}`,
          feeCurrency: currency === "RMB" ? "人民币" : "港币"
        }));
    }
    if (!actualCurrencies || actualCurrencies.size !== 1) return column;
    const actualCurrency = [...actualCurrencies][0];
    const configuredCurrency = normalizeFeeCurrency(column.feeCurrency);
    if (hasConfiguredCurrency && configuredCurrency === actualCurrency) return column;
    return {
      ...column,
      feeCurrency: actualCurrency === "RMB" ? "人民币" : "港币"
    };
  }).filter((column) => {
    if (!isExportFeeItemColumn(column)) return true;
    // Renamed fee items and old template columns describe the same charge.
    // Keep one column per canonical name and currency after currency repair.
    const key = exportFeeColumnKey(column);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function exportFeeColumnName(column = {}) {
  return canonicalExportFeeName(column.feeName || column.label);
}

function exportFeeColumnKey(column = {}) {
  return `${exportFeeColumnName(column)}|${normalizeFeeCurrency(exportFeeItemCurrencyForColumn(column))}`;
}

// 模板里所有费用列（包括没勾选的）的保存位置。
// 订单里出现、但模板没勾选的费用，也按它在模板里的位置排，而不是统一放到最后。
function exportTemplateFeePositionLookup(templatePayload = null) {
  const rawColumns = Array.isArray(templatePayload?.columns) ? templatePayload.columns : [];
  const entries = [];
  rawColumns.forEach((column) => {
    if (!column || typeof column !== "object") return;
    const key = textValue(column.key);
    const isFeeColumn = Boolean(column.feeItemId)
      || key.startsWith("fee-item-")
      || Boolean(textValue(column.feeName).trim());
    if (!isFeeColumn) return;
    const name = canonicalExportFeeName(column.feeName || column.label);
    const order = Number(column.order || column.sortOrder || 0) || 0;
    if (!name || order <= 0) return;
    const currencyText = textValue(column.feeCurrency).trim();
    entries.push({ name, order, currency: currencyText ? normalizeFeeCurrency(currencyText) : "" });
  });
  return (column) => {
    const name = exportFeeColumnName(column);
    const sameName = entries.filter((entry) => entry.name === name);
    if (!sameName.length) return 0;
    const currency = normalizeFeeCurrency(column.feeCurrency || "");
    const sameCurrency = sameName.find((entry) => entry.currency === currency);
    return (sameCurrency || sameName[0]).order;
  };
}

function mergeExportColumnsByTemplateOrder(templateColumns = [], includedColumns = [], dynamicColumns = [], positionOf = null) {
  const includedSet = new Set(includedColumns);
  const usedDynamic = new Set();
  const result = [];
  templateColumns.forEach((column) => {
    if (includedSet.has(column)) result.push(column);
    if (!isExportFeeItemColumn(column)) return;
    const templateName = exportFeeColumnName(column);
    dynamicColumns.forEach((dynamicColumn) => {
      if (usedDynamic.has(dynamicColumn)) return;
      if (exportFeeColumnName(dynamicColumn) !== templateName) return;
      result.push(dynamicColumn);
      usedDynamic.add(dynamicColumn);
    });
  });
  const positioned = [];
  const unpositioned = [];
  dynamicColumns.filter((column) => !usedDynamic.has(column)).forEach((column) => {
    const order = typeof positionOf === "function" ? Number(positionOf(column) || 0) : 0;
    if (order > 0) positioned.push({ column, order });
    else unpositioned.push(column);
  });
  // 有模板位置的：插到第一个位置更靠后的列之前；找不到就放最后。
  positioned
    .sort((left, right) => left.order - right.order)
    .forEach(({ column, order }) => {
      let at = result.findIndex((item) => Number(item?.order || 0) > order);
      if (at < 0) at = result.length;
      result.splice(at, 0, { ...column, order });
    });
  // 模板里根本没有的新费用：放在所有列的最后。
  unpositioned.forEach((column) => result.push(column));
  return result;
}

function ordersHaveOperatingUnit(orders = []) {
  return orders.some((order) =>
    textValue(order?.operatingUnit || order?.operating_unit).trim()
    || orderCustomerFeatureEnabled(order, "customerOperatingUnitEnabled", "customer_operating_unit_enabled")
  );
}

function insertOperatingUnitExportColumn(columns = []) {
  if (columns.some((column) => textValue(column?.key) === ORDER_EXPORT_OPERATING_UNIT_COLUMN.key)) return columns;
  const nextColumns = [...columns];
  const customerIndex = nextColumns.findIndex((column) => textValue(column?.key) === "customer");
  nextColumns.splice(customerIndex >= 0 ? customerIndex + 1 : Math.min(4, nextColumns.length), 0, { ...ORDER_EXPORT_OPERATING_UNIT_COLUMN });
  return nextColumns;
}

function orderCustomerFeatureEnabled(order = {}, camelKey = "", snakeKey = "") {
  return booleanFlag(order?.[camelKey] ?? order?.[snakeKey], false);
}

function ordersHaveNewOld(orders = []) {
  return orders.some((order) =>
    normalizeOrderNewOld(order?.newOld ?? order?.new_old)
    || orderCustomerFeatureEnabled(order, "customerNewOldEnabled", "customer_new_old_enabled")
  );
}

function ordersHaveSpecialCar(orders = []) {
  return orders.some((order) =>
    booleanFlag(order?.specialCar ?? order?.special_car, false)
    || orderCustomerFeatureEnabled(order, "customerSpecialCarEnabled", "customer_special_car_enabled")
  );
}

function insertOrderAttributeExportColumn(columns = [], columnConfig = {}, afterKeys = []) {
  const key = textValue(columnConfig.key);
  if (!key || columns.some((column) => textValue(column?.key) === key)) return columns;
  const nextColumns = [...columns];
  const anchorIndex = afterKeys
    .map((afterKey) => nextColumns.findIndex((column) => textValue(column?.key) === afterKey))
    .find((index) => index >= 0);
  nextColumns.splice(anchorIndex >= 0 ? anchorIndex + 1 : Math.min(5, nextColumns.length), 0, { ...columnConfig });
  return nextColumns;
}

function orderSixSheetNoValue(order = {}) {
  return textValue(order?.sixSheetNo || order?.six_sheet_no).trim();
}

function orderTripNoValue(order = {}) {
  return textValue(firstExportFieldValue(order?.tripNo, order?.trip_no)).trim();
}

function ordersHaveTripNo(orders = []) {
  return orders.some((order) => Boolean(orderTripNoValue(order)));
}

function insertTripNoExportColumn(columns = []) {
  const nextColumns = [...columns];
  const alreadyHasTripNo = nextColumns.some((column) =>
    ["tripNo", "trip_no", "车次号"].includes(textValue(column?.key).trim())
    || exportColumnBaseLabel(column).trim() === ORDER_EXPORT_TRIP_NO_COLUMN.label
  );
  if (alreadyHasTripNo) return nextColumns;
  const plateIndex = nextColumns.findIndex((column) => statementColumnMatchesKey(column, "plate"));
  const firstFeeIndex = nextColumns.findIndex(isExportFeeItemColumn);
  const insertAt = plateIndex >= 0
    ? plateIndex + 1
    : (firstFeeIndex >= 0 ? firstFeeIndex : nextColumns.length);
  nextColumns.splice(insertAt, 0, { ...ORDER_EXPORT_TRIP_NO_COLUMN });
  return nextColumns;
}

function ordersHaveSixSheetNo(orders = []) {
  return orders.some((order) => Boolean(orderSixSheetNoValue(order)));
}

function isMainlandHongKongFreightExportColumn(column = {}) {
  const name = exportFeeColumnName(column) || exportColumnBaseLabel(column);
  return name === "中港运费";
}

function insertSixSheetNoExportColumn(columns = []) {
  const nextColumns = [...columns];
  const existingIndex = nextColumns.findIndex((column) =>
    textValue(column?.key) === ORDER_EXPORT_SIX_SHEET_NO_COLUMN.key
    || exportColumnBaseLabel(column) === ORDER_EXPORT_SIX_SHEET_NO_COLUMN.label
  );
  const existingColumn = existingIndex >= 0
    ? nextColumns.splice(existingIndex, 1)[0]
    : { ...ORDER_EXPORT_SIX_SHEET_NO_COLUMN };
  const freightIndex = nextColumns.findIndex((column) => isMainlandHongKongFreightExportColumn(column));
  const insertAt = freightIndex >= 0
    ? freightIndex
    : (() => {
      const firstFeeIndex = nextColumns.findIndex((column) => isExportFeeItemColumn(column));
      return firstFeeIndex >= 0 ? firstFeeIndex : nextColumns.length;
    })();
  nextColumns.splice(insertAt, 0, {
    ...ORDER_EXPORT_SIX_SHEET_NO_COLUMN,
    ...existingColumn,
    key: ORDER_EXPORT_SIX_SHEET_NO_COLUMN.key,
    label: ORDER_EXPORT_SIX_SHEET_NO_COLUMN.label
  });
  return nextColumns;
}

function exportTemplateColumnHasDisplayValue(column = {}, orders = [], options = {}) {
  if (isExportFeeItemColumn(column)) return feeColumnHasDisplayValue(column, orders);
  return orders.some((order, index) => {
    const value = exportOrderColumnValue(order, column, index, {
      includeAdvanceAddress: Boolean(options.includeAdvanceAddress)
    });
    return textValue(value).trim() !== "";
  });
}

function exportColumnsForOrders(templatePayload = null, orders = [], options = {}) {
  const template = normalizeExportTemplate(templatePayload);
  let columns = normalizeTemplateFeeColumnsForOrders(
    exportColumnsFromTemplate(templatePayload),
    orders
  );
  if (options.includeStatementRequiredColumns) {
    columns = ensureStatementRequiredColumns(columns);
  }
  const sequenceColumn = columns.find((column) => column.key === ORDER_EXPORT_SYSTEM_SEQUENCE_COLUMN.key);
  const templateBodyColumns = columns.filter((column) =>
    column.key !== ORDER_EXPORT_SYSTEM_SEQUENCE_COLUMN.key
    && !ORDER_EXPORT_SYSTEM_TOTAL_COLUMN_KEYS.has(column.key)
  );
  const bodyColumns = templateBodyColumns.filter((column) =>
    column.key !== ORDER_EXPORT_SYSTEM_SEQUENCE_COLUMN.key
    && (
      !options.hideEmptyTemplateColumns
      || STATEMENT_REQUIRED_COLUMNS.some((requiredColumn) => statementColumnMatchesKey(column, requiredColumn.key))
      || exportTemplateColumnHasDisplayValue(column, orders, options)
    )
  );
  const totalColumns = ORDER_EXPORT_SYSTEM_TOTAL_COLUMNS
    .map((systemColumn) => ({
      ...systemColumn,
      ...(columns.find((column) => column.key === systemColumn.key) || {})
    }))
    .sort((left, right) =>
      columns.findIndex((column) => column.key === left.key)
      - columns.findIndex((column) => column.key === right.key)
    );
  const dynamicColumns = dynamicExportFeeColumns(orders, bodyColumns);
  const chargeNoteColumns = options.includeChargeNoteColumn
    ? [{ ...ORDER_EXPORT_CHARGE_NOTE_COLUMN }]
    : [];
  const linkedCustomsColumns = options.includeLinkedCustomsColumns
    ? [
      ...linkedCustomsBusinessExportColumns(orders),
      ...orderCustomsDeclarationNoExportColumns(orders)
    ]
    : [];
  const mergedBodyColumns = mergeExportColumnsByTemplateOrder(
    bodyColumns,
    bodyColumns,
    dynamicColumns,
    exportTemplateFeePositionLookup(templatePayload)
  );
  const groupedStatementColumns = groupCustomerStatementFeeColumns(
    mergedBodyColumns,
    totalColumns,
    options.statementCustomerName,
    orders,
    Boolean(options.groupCustomerStatementFeeColumns)
  );
  const statementBodyColumns = groupedStatementColumns.bodyColumns;
  const statementTotalColumns = groupedStatementColumns.totalColumns;
  let exportBodyColumns = options.includeOperatingUnitColumn && ordersHaveOperatingUnit(orders)
    ? insertOperatingUnitExportColumn(statementBodyColumns)
    : statementBodyColumns;
  if (options.includeCustomerOrderAttributeColumns && ordersHaveNewOld(orders)) {
    exportBodyColumns = insertOrderAttributeExportColumn(exportBodyColumns, ORDER_EXPORT_NEW_OLD_COLUMN, ["operatingUnit", "customer"]);
  }
  if (options.includeCustomerOrderAttributeColumns && ordersHaveSpecialCar(orders)) {
    exportBodyColumns = insertOrderAttributeExportColumn(exportBodyColumns, ORDER_EXPORT_SPECIAL_CAR_COLUMN, ["newOld", "operatingUnit", "customer"]);
  }
  // 客户对账单：只要本批订单有六联单号，就把该列放到“中港运费”前面；没有则不插入。
  if (options.includeSixSheetNoColumn && ordersHaveSixSheetNo(orders)) {
    exportBodyColumns = insertSixSheetNoExportColumn(exportBodyColumns);
  }
  // Customer statements include a trip number whenever any exported order has one.
  if (options.includeTripNoColumn && ordersHaveTripNo(orders)) {
    exportBodyColumns = insertTripNoExportColumn(exportBodyColumns);
  }
  return [
    sequenceColumn || { ...ORDER_EXPORT_SYSTEM_SEQUENCE_COLUMN },
    ...exportBodyColumns,
    ...linkedCustomsColumns,
    ...statementTotalColumns,
    ...chargeNoteColumns
  ].map((column) => ({
    ...column,
    width: exportColumnAutoWidth(column, orders, { fluid: template?.orientation === "fluid" })
  }));
}

function exportTemplateTextRows(templatePayload = null, title = "订单导出") {
  const template = normalizeExportTemplate(templatePayload);
  const context = {
    title,
    date: todayInputValue(),
    user: "高级管理员",
    page: 1,
    pages: 1
  };
  const headerItems = template
    ? (
      template.headerTextItems.length
        ? template.headerTextItems
        : [{ text: template.header || "{{title}}\n日期：{{date}}" }]
    )
    : [{ text: title }, { text: `导出时间：${todayInputValue()}` }];
  const footerItems = exportTemplateFooterItems(template);
  return {
    headerRows: headerItems
      .map((item) => templateText(item.text, context))
      .filter(Boolean)
      .flatMap((text) => text.split(/\r?\n/).filter(Boolean)),
    footerRows: footerItems
      .map((item) => templateText(item.text, context))
      .filter(Boolean)
      .flatMap((text) => text.split(/\r?\n/).filter(Boolean))
  };
}

function parseLinkedCustomsBusinessIds(value = []) {
  if (Array.isArray(value)) {
    return [...new Set(value.map((item) => String(item || "").trim()).filter(Boolean))];
  }
  if (value === null || value === undefined) return [];
  const text = String(value || "").trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return [...new Set(parsed.map((item) => String(item || "").trim()).filter(Boolean))];
    }
  } catch {
    // fall through: comma/space separated fallback
  }
  return [...new Set(text.split(/[\s,，、;；]+/).map((item) => item.trim()).filter(Boolean))];
}

function normalizeLinkedCustomsBusinessIdsInput(value = [], fallbackSingle = null) {
  const ids = parseLinkedCustomsBusinessIds(value);
  if (ids.length) return ids;
  const single = String(fallbackSingle || "").trim();
  return single ? [single] : [];
}

function orderLinkedCustomsBusinessIds(order = {}) {
  const fromArray = parseLinkedCustomsBusinessIds(
    order?.linkedCustomsBusinessIds
    ?? order?.linked_customs_business_ids
    ?? order?.linkedCustomsBusinesses?.map?.((item) => item?.id)
    ?? []
  );
  if (fromArray.length) return fromArray;
  const single = String(order?.linkedCustomsBusinessId || order?.linked_customs_business_id || "").trim();
  return single ? [single] : [];
}

function orderLinkedCustomsBusinessId(order = {}) {
  return orderLinkedCustomsBusinessIds(order)[0] || "";
}

async function loadLinkedCustomsBusinessesByIds(ids = []) {
  const uniqueIds = [...new Set(ids.map((value) => String(value || "").trim()).filter(Boolean))];
  if (!uniqueIds.length) return new Map();
  const placeholders = uniqueIds.map(() => "?").join(",");
  const rows = await db.prepare(`
    SELECT * FROM customs_businesses
    WHERE deleted_at IS NULL
      AND id IN (${placeholders})
  `).all(...uniqueIds);
  return new Map(rows.map((row) => [String(row.id || "").trim(), mapCustomsBusiness(row)]));
}

async function loadLinkedCustomsBusinessIdSet() {
  const ids = new Set();
  if (await orderColumnExists("linked_customs_business_id")) {
    const rows = await db.prepare(`
      SELECT DISTINCT linked_customs_business_id AS id
      FROM orders
      WHERE deleted_at IS NULL
        AND linked_customs_business_id IS NOT NULL
    `).all();
    rows.forEach((row) => {
      const id = String(row.id || "").trim();
      if (id) ids.add(id);
    });
  }
  if (await orderColumnExists("linked_customs_business_ids")) {
    const rows = await db.prepare(`
      SELECT linked_customs_business_ids AS ids
      FROM orders
      WHERE deleted_at IS NULL
        AND COALESCE(linked_customs_business_ids, '') <> ''
        AND COALESCE(linked_customs_business_ids, '[]') <> '[]'
    `).all();
    rows.forEach((row) => {
      parseLinkedCustomsBusinessIds(row.ids).forEach((id) => ids.add(id));
    });
  }
  return ids;
}

const ORDER_EXPORT_LINKED_CUSTOMS_FIXED_COLUMNS = [
  // 客户对账单不导出关联报关单的“报关日期/报关客户/进出口”，避免与订单主列重复。
  { key: "linkedCustomsDeclarationNo", label: "报关单号", width: 22, pdfWidth: 86 },
  { key: "linkedCustomsSixSheetNo", label: "六联单号", width: 16, pdfWidth: 60 },
  { key: "linkedCustomsItemCount", label: "品名项数", width: 10, pdfWidth: 34, amount: true },
  { key: "linkedCustomsPageCount", label: "续页", width: 8, pdfWidth: 30, amount: true },
  { key: "linkedCustomsPageFee", label: "续页费", width: 11, pdfWidth: 44, amount: true },
  { key: "linkedCustomsProductionCertificateFee", label: "产证地", width: 11, pdfWidth: 44, amount: true },
  { key: "linkedCustomsCustomsFee", label: "报关费", width: 11, pdfWidth: 44, amount: true },
  { key: "linkedCustomsManifestFee", label: "舱单费", width: 11, pdfWidth: 44, amount: true },
  { key: "linkedCustomsCheckFee", label: "查验费", width: 11, pdfWidth: 44, amount: true },
  { key: "linkedCustomsVerificationFee", label: "核注费", width: 11, pdfWidth: 44, amount: true },
  { key: "linkedCustomsOtherFee", label: "其他费用", width: 12, pdfWidth: 44, amount: true },
  { key: "linkedCustomsTotal", label: "合计", width: 12, pdfWidth: 48, amount: true },
  { key: "linkedCustomsRemark", label: "备注", width: 20, pdfWidth: 66 }
];

function linkedCustomsBusinessFixedColumnValue(order = {}, column = {}) {
  const customs = order?.linkedCustomsBusiness || null;
  if (!customs) return "";
  const key = textValue(column?.key);
  if (key === "linkedCustomsDate") return customs.date || "";
  if (key === "linkedCustomsDeclarationNo") return customs.declarationNo || "";
  if (key === "linkedCustomsSixSheetNo") return customs.sixSheetNo || "";
  if (key === "linkedCustomsCompany") return customs.company || "";
  if (key === "linkedCustomsDirection") return customs.direction || "";
  if (key === "linkedCustomsItemCount") return Number(customs.itemCount || 0) || "";
  if (key === "linkedCustomsPageCount") return Number(customs.pageCount || 0) || "";
  if (key === "linkedCustomsPageFee") return Number(customs.pageFee || 0) || "";
  if (key === "linkedCustomsProductionCertificateFee") return Number(customs.productionCertificateFee || 0) || "";
  if (key === "linkedCustomsCustomsFee") return Number(customs.customsFee || 0) || "";
  if (key === "linkedCustomsManifestFee") return Number(customs.manifestFee || 0) || "";
  if (key === "linkedCustomsCheckFee") return Number(customs.checkFee || 0) || "";
  if (key === "linkedCustomsVerificationFee") return Number(customs.verificationFee || 0) || "";
  if (key === "linkedCustomsOtherFee") return Number(customs.otherFee || 0) || "";
  if (key === "linkedCustomsTotal") return Number(customs.total || 0) || "";
  if (key === "linkedCustomsRemark") return customs.remark || "";
  return "";
}

function linkedCustomsBusinessCustomFieldValue(order = {}, fieldName = "") {
  const customs = order?.linkedCustomsBusiness || null;
  if (!customs) return "";
  const target = String(fieldName || "").trim();
  if (!target) return "";
  const field = normalizeCustomsBusinessCustomFields(customs.customFields).find((item) => item.name === target);
  return field ? Number(field.value || 0) || "" : "";
}

function linkedCustomsBusinessExportColumns(orders = []) {
  // 已关联的报关业务保留原有“报关单号/品名项数”列对。
  const maxLinkedCount = orders.reduce((max, order) => {
    const count = Array.isArray(order?.linkedCustomsBusinesses) && order.linkedCustomsBusinesses.length
      ? order.linkedCustomsBusinesses.length
      : (order?.linkedCustomsBusiness || orderLinkedCustomsBusinessId(order) ? 1 : 0);
    return Math.max(max, count);
  }, 0);
  if (!maxLinkedCount) return [];
  const columns = [];
  for (let index = 0; index < maxLinkedCount; index += 1) {
    columns.push(
      {
        key: `linkedCustomsDeclarationNo:${index}`,
        label: "报关单号",
        width: 22,
        pdfWidth: 86,
        linkedCustomsIndex: index,
        linkedCustomsField: "declarationNo"
      },
      {
        key: `linkedCustomsItemCount:${index}`,
        label: "品名项数",
        width: 10,
        pdfWidth: 34,
        amount: true,
        linkedCustomsIndex: index,
        linkedCustomsField: "itemCount"
      }
    );
  }
  return columns;
}

function orderCustomsDeclarationNoExportColumns(orders = []) {
  const maxDeclarationCount = orders.reduce((max, order) =>
    Math.max(max, Array.isArray(order?.customsDeclarationNosForExport) ? order.customsDeclarationNosForExport.length : 0), 0);
  return Array.from({ length: maxDeclarationCount }, (_, index) => ({
    key: `orderCustomsDeclarationNo:${index}`,
    label: "报关单号",
    width: 22,
    pdfWidth: 86,
    orderCustomsDeclarationNoIndex: index
  }));
}

function linkedCustomsBusinessAt(order = {}, index = 0) {
  if (Array.isArray(order?.linkedCustomsBusinesses) && order.linkedCustomsBusinesses.length) {
    return order.linkedCustomsBusinesses[index] || null;
  }
  if (Number(index) === 0) return order?.linkedCustomsBusiness || null;
  return null;
}

function linkedCustomsIndexedColumnValue(order = {}, column = {}) {
  const index = Number(column?.linkedCustomsIndex);
  if (!Number.isFinite(index) || index < 0) return "";
  const customs = linkedCustomsBusinessAt(order, index);
  if (!customs) return "";
  const field = textValue(column?.linkedCustomsField);
  if (field === "declarationNo") return customs.declarationNo || "";
  if (field === "itemCount") return Number(customs.itemCount || 0) || "";
  return "";
}

async function renderOrdersCsv(orders, title = "订单导出", templatePayload = null, exchange = null) {
  const isCustomerStatement = isCustomerStatementExportTitle(title);
  const isSupplierStatement = isSupplierStatementExportTitle(title);
  const exportOrders = isCustomerStatement ? await attachLinkedCustomsBusinessesToOrders(orders) : orders;
  const columns = exportColumnsForOrders(templatePayload, exportOrders, {
    includeChargeNoteColumn: isCustomerStatement,
    includeOperatingUnitColumn: isCustomerStatement,
    includeCustomerOrderAttributeColumns: isCustomerStatement,
    includeSixSheetNoColumn: isCustomerStatement,
    includeTripNoColumn: isCustomerStatement,
    includeLinkedCustomsColumns: isCustomerStatement,
    hideEmptyTemplateColumns: isCustomerStatement || isSupplierStatement,
    includeStatementRequiredColumns: isCustomerStatement || isSupplierStatement,
    groupCustomerStatementFeeColumns: isCustomerStatement
  });
  const headers = columns.map(exportColumnHeaderText);
  const rows = exportTableRows(exportOrders, columns, exchange, {
    includeSettlementTotal: shouldIncludeSettlementTotal(title, exchange),
    includeAdvanceAddress: isCustomerStatement,
    includeVatRow: isCustomerStatement,
    excludeChargedFromTotals: isCustomerStatement
  });
  const { headerRows, footerRows } = exportTemplateTextRows(templatePayload, title);
  const csvBodyRows = [
    ...headerRows.map((text) => [text]),
    ...(headerRows.length ? [[]] : []),
    headers,
    ...rows,
    ...(footerRows.length ? [[], ...footerRows.map((text) => [text])] : [])
  ];
  return csvRows(csvBodyRows[0] || [], csvBodyRows.slice(1));
}

function stringDisplayWidth(value) {
  return Array.from(textValue(value)).reduce((sum, char) => {
    return sum + (/[\u2e80-\u9fff\uff00-\uffef]/.test(char) ? 2 : 1);
  }, 0);
}

function cellDisplayWidth(value) {
  const lines = textValue(value).split(/\r?\n/);
  return Math.max(...lines.map(stringDisplayWidth), 0);
}

function exportCellLineCount(value, columnWidth = 76) {
  const usableWidth = Math.max(1, Number(columnWidth || 76) - 10);
  const maxCharsPerLine = Math.max(1, Math.floor(usableWidth / 6.5));
  const explicitLines = textValue(value).split(/\r?\n/);
  const estimated = explicitLines.reduce((sum, line) => {
    return sum + Math.max(1, Math.ceil(stringDisplayWidth(line) / maxCharsPerLine));
  }, 0);
  return Math.min(10, Math.max(1, estimated));
}

function isExportFeeItemColumn(column = {}) {
  const key = textValue(column.key);
  return key.startsWith("fee-item-") || column.feeItemId || column.feeName;
}

function exportColumnMinimumWidth(column = {}) {
  const key = textValue(column.key);
  if (key === "sixSheetNo" || key === "linkedCustomsSixSheetNo") return 148;
  if (key === "linkedCustomsDeclarationNo" || exportColumnBaseLabel(column) === "报关单号") return 120;
  if (key === ORDER_EXPORT_CHARGE_NOTE_COLUMN.key) return 104;
  const isFeeColumn = isExportFeeItemColumn(column);
  const widthUnits = Math.max(
    stringDisplayWidth(exportColumnBaseLabel(column)),
    stringDisplayWidth(exportColumnCurrencyLabel(column))
  );
  const baseWidth = widthUnits * 5.2 + 16;
  return Math.max(isFeeColumn ? 46 : 34, Math.min(isFeeColumn ? 90 : 120, baseWidth));
}

function exportColumnMaxWidth(column = {}) {
  const key = textValue(column.key);
  if (key === ORDER_EXPORT_SYSTEM_SEQUENCE_COLUMN.key) return 42;
  if (key === ORDER_EXPORT_CHARGE_NOTE_COLUMN.key) return 180;
  if (key === "date") return 72;
  if (key === "linkedCustomsDate") return 72;
  if (["direction", "currency", "tonnage"].includes(key)) return 50;
  if (["newOld", "specialCar"].includes(key)) return 58;
  if (["linkedCustomsDirection"].includes(key)) return 50;
  if (["quantity", "weight", "status"].includes(key)) return 68;
  if (["plate", "driver", "hkDriver", "mainlandDriver"].includes(key)) return 82;
  if (["sixSheetNo", "linkedCustomsSixSheetNo"].includes(key)) return 168;
  if (key === "linkedCustomsDeclarationNo") return 150;
  if (["dispatchNo", "no", "tripNo"].includes(key)) return 98;
  if (["customer", "supplier", "operatingUnit"].includes(key)) return 138;
  if (["loading", "unloading"].includes(key)) return 132;
  if (["linkedCustomsCompany"].includes(key)) return 138;
  if (["linkedCustomsItemCount", "linkedCustomsPageCount"].includes(key)) return 68;
  if (["linkedCustomsPageFee", "linkedCustomsProductionCertificateFee", "linkedCustomsCustomsFee", "linkedCustomsManifestFee", "linkedCustomsInspectionFee", "linkedCustomsCheckFee", "linkedCustomsVerificationFee", "linkedCustomsOtherFee", "linkedCustomsTotal"].includes(key)) return 76;
  if (key === "linkedCustomsRemark") return 150;
  if (key.startsWith("linkedCustomsCustom:")) return 112;
  if (key === "__hkdTotal" || key === "__rmbTotal" || key === "receivableHKD" || key === "receivableRMB") return 76;
  if (exportLocationFeeType(column)) return 150;
  if (isExportFeeItemColumn(column)) return 112;
  return 118;
}

function exportColumnFluidMaxWidth(column = {}) {
  const key = textValue(column.key);
  if (key === ORDER_EXPORT_SYSTEM_SEQUENCE_COLUMN.key) return 42;
  if (key === ORDER_EXPORT_CHARGE_NOTE_COLUMN.key) return 240;
  if (key === "linkedCustomsDate") return 76;
  if (key === "linkedCustomsDeclarationNo") return 180;
  if (["linkedCustomsSixSheetNo"].includes(key)) return 120;
  if (key === "linkedCustomsCompany" || key === "linkedCustomsRemark") return 240;
  if (["linkedCustomsDirection"].includes(key)) return 56;
  if (["linkedCustomsItemCount", "linkedCustomsPageCount"].includes(key)) return 72;
  if (["linkedCustomsPageFee", "linkedCustomsProductionCertificateFee", "linkedCustomsCustomsFee", "linkedCustomsManifestFee", "linkedCustomsInspectionFee", "linkedCustomsCheckFee", "linkedCustomsVerificationFee", "linkedCustomsOtherFee", "linkedCustomsTotal"].includes(key)) return 96;
  if (key.startsWith("linkedCustomsCustom:")) return 180;
  if (["direction", "currency", "tonnage"].includes(key)) return 56;
  if (["newOld", "specialCar"].includes(key)) return 64;
  if (key === "date") return 76;
  if (key === "customer" || key === "supplier" || key === "operatingUnit") return 240;
  if (key === "loading" || key === "unloading") return 260;
  if (exportLocationFeeType(column)) return 240;
  if (isExportFeeItemColumn(column)) return 180;
  return 180;
}

function exportColumnAutoWidth(column = {}, orders = [], options = {}) {
  const sidePadding = options.fluid ? 14 : 10;
  const headerWidth = exportColumnMinimumWidth(column);
  const valueWidth = orders.reduce((max, order, index) => {
    return Math.max(max, cellDisplayWidth(exportOrderColumnValue(order, column, index)));
  }, 0);
  const contentWidth = valueWidth ? valueWidth * (options.fluid ? 6.5 : 4.2) + 18 + sidePadding : 0;
  return Math.round(Math.max(
    headerWidth + sidePadding,
    Math.min(options.fluid ? exportColumnFluidMaxWidth(column) : exportColumnMaxWidth(column), contentWidth || headerWidth)
  ));
}

function excelArgb(value, fallback = "#17233c") {
  return `FF${validHexColor(value, fallback).slice(1).toUpperCase()}`;
}

function excelAlignment(align = "left") {
  return ["left", "center", "right"].includes(align) ? align : "left";
}

function excelColumnWidthForExport(column = {}, headerValue = "", rowValues = [], template = null) {
  const tableFontSize = Number(template?.tableFontSize || 8);
  const bodyFontSize = Number(column.fontSize || tableFontSize);
  const fontScale = Math.max(0.75, bodyFontSize / 11);
  const headerScale = Math.max(0.75, tableFontSize / 11);
  const headerWidth = cellDisplayWidth(headerValue) * headerScale;
  const bodyWidth = rowValues.reduce((max, value) => {
    return Math.max(max, cellDisplayWidth(value) * fontScale);
  }, 0);
  const key = textValue(column?.key);
  const label = exportColumnBaseLabel(column);
  // 六联单号经常是 18 位数字；fluid 模板按内容估算会偏窄，导致末尾被截断。
  const isSixSheetNoColumn = key === "sixSheetNo"
    || key === "linkedCustomsSixSheetNo"
    || label === "六联单号"
    || label === "六连单号";
  const isDeclarationNoColumn = key === "linkedCustomsDeclarationNo" || label === "报关单号";
  const maxWidth = template?.orientation === "fluid" ? 72 : 46;
  const minWidth = isSixSheetNoColumn
    ? Math.max(22, Math.ceil(18 * fontScale + 4))
    : (isDeclarationNoColumn ? Math.max(14, Math.ceil(stringDisplayWidth("报关单号") * headerScale + 4)) : 6);
  return Math.max(minWidth, Math.min(maxWidth, Math.ceil(Math.max(headerWidth, bodyWidth) + 2)));
}

function excelCellLineCount(value, excelColumnWidth = 12) {
  const width = Math.max(4, Number(excelColumnWidth || 12));
  const maxCharsPerLine = Math.max(1, Math.floor(width * 1.7));
  return textValue(value).split(/\r?\n/).reduce((sum, line) => {
    return sum + Math.max(1, Math.ceil(stringDisplayWidth(line) / maxCharsPerLine));
  }, 0);
}

function excelRowHeightForText(value, fontSize = 10, excelColumnWidth = 12, minHeight = 18) {
  const lines = excelCellLineCount(value, excelColumnWidth);
  return Math.min(260, Math.max(minHeight, Math.ceil(lines * Number(fontSize || 10) * 1.35 + 8)));
}

function excelSingleLineValue(value) {
  if (typeof value !== "string") return value;
  return value.replace(/\s*[\r\n]+\s*/g, " ").replace(/[ \t]{2,}/g, " ").trim();
}

function excelColumnLetter(columnNumber = 1) {
  let n = Math.max(1, Number(columnNumber || 1));
  let text = "";
  while (n > 0) {
    const remainder = (n - 1) % 26;
    text = String.fromCharCode(65 + remainder) + text;
    n = Math.floor((n - 1) / 26);
  }
  return text;
}

function exportSettlementTotalExcelFormula(summary, columns = [], detailStartRow = 0, detailEndRow = 0, options = {}) {
  if (!summary?.rate) return "";
  const hkdIndex = exportPreferredColumnIndex(columns, ["__hkdTotal", "receivableHKD"]);
  const rmbIndex = exportPreferredColumnIndex(columns, ["__rmbTotal", "receivableRMB"]);
  if (hkdIndex < 0 || rmbIndex < 0 || !detailStartRow || !detailEndRow) return "";
  const hkdSum = exportExcelAmountRangeFormula(columns, hkdIndex, detailStartRow, detailEndRow, options);
  const rmbSum = exportExcelAmountRangeFormula(columns, rmbIndex, detailStartRow, detailEndRow, options);
  if (!hkdSum || !rmbSum) return "";
  const rate = Number(summary.rate || 0);
  if (!Number.isFinite(rate) || rate <= 0) return "";
  return summary.currency === "港币"
    ? `(${hkdSum})+(${rmbSum})/${rate}`
    : `(${rmbSum})+(${hkdSum})*${rate}`;
}

function exportExcelAmountRangeFormula(columns = [], columnIndex = -1, detailStartRow = 0, detailEndRow = 0, options = {}) {
  if (columnIndex < 0 || !detailStartRow || !detailEndRow) return "";
  const amountColumn = columns[columnIndex];
  if (!amountColumn || !isExportAmountColumn(amountColumn)) return "";
  if (isExportFeeItemColumn(amountColumn) && Array.isArray(options.orders)
    && !options.orders.every((order) => exportExcelFeeCellCanBeNumeric(order, amountColumn, options.valueOptions || {}))) {
    return "";
  }
  const letter = excelColumnLetter(columnIndex + 1);
  const amountRange = `${letter}${detailStartRow}:${letter}${detailEndRow}`;
  // 已收费（客户已付款）的订单不计入应收合计：只对未收费的订单行求和，不依赖备注文字。
  const sortedOrders = Array.isArray(options.sortedOrders) ? options.sortedOrders : null;
  if (!options.excludeChargedFromTotals || !sortedOrders) return `SUM(${amountRange})`;
  const unchargedRows = sortedOrders
    .map((order, index) => (orderIsCharged(order) ? 0 : detailStartRow + index))
    .filter(Boolean);
  if (unchargedRows.length === sortedOrders.length) return `SUM(${amountRange})`;
  if (!unchargedRows.length) return "0";
  return `SUM(${unchargedRows.map((row) => `${letter}${row}`).join(",")})`;
}

// 同一列有多条非零费用时，文字展示为"30+120=150"。
// Excel 里改写成公式 =30+120（保持可计算），明细文字放进单元格批注。
function exportFeeCellFormulaAmounts(order, column) {
  if (!isExportFeeItemColumn(column)) return null;
  const amounts = feeRowsForColumn(order, column)
    .map((fee) => Number(fee.amount || 0))
    .filter((amount) => amount !== 0);
  return amounts.length > 1 ? amounts : null;
}

// 同列多条费用的明细文字，放进备注：名称/代垫地址 + 金额，用 + 连接，最后 =合计
function exportFeeDuplicateDetailText(order, column) {
  const rows = feeRowsForColumn(order, column).filter((fee) => Number(fee.amount || 0) !== 0);
  if (rows.length <= 1) return "";
  const parts = rows.map((fee) => {
    const address = isAdvanceExportFee(fee) ? exportFeeAdvanceAddressDisplay(fee) : "";
    const label = address || textValue(fee.name).trim();
    return `${label}${formatExportAmount(Number(fee.amount || 0), false)}`;
  });
  const total = rows.reduce((sum, fee) => sum + Number(fee.amount || 0), 0);
  return `${parts.join("+")}=${formatExportAmount(total, false)}`;
}

function orderLocationFeeDetailsText(order, columns = []) {
  return columns
    .filter((column) => exportLocationFeeType(column))
    .map((column) => locationFeeDetailForColumn(order, column))
    .filter(Boolean)
    .join("；");
}

function orderDuplicateFeeDetailsText(order, columns = []) {
  return columns
    .filter((column) => exportFeeCellFormulaAmounts(order, column))
    .map((column) => exportFeeDuplicateDetailText(order, column))
    .filter(Boolean)
    .join("；");
}

function exportFeeCellFormulaText(amounts = []) {
  return amounts.map((amount) => (amount < 0 ? `(${amount})` : String(amount))).join("+");
}

function exportExcelFeeCellCanBeNumeric(order, column, options = {}) {
  if (!isExportFeeItemColumn(column)) return false;
  if (exportFeeCellFormulaAmounts(order, column)) return true;
  const amount = Number(exportOrderColumnAmount(order, column) || 0);
  const display = textValue(exportOrderColumnValue(order, column, 0, options)).replaceAll(",", "").trim();
  if (!display) return amount === 0;
  const displayNumber = Number(display);
  return Number.isFinite(displayNumber) && displayNumber === amount;
}

function exportExcelOrderCurrencyTotalFormula(order, columns = [], rowNumber = 0, currency = "", options = {}) {
  const normalizedCurrency = normalizeFeeCurrency(currency);
  const feeColumns = columns.filter((column) =>
    isExportFeeItemColumn(column)
    && normalizeFeeCurrency(exportFeeItemCurrencyForColumn(column)) === normalizedCurrency
  );
  if (!feeColumns.length) return "";
  const orderFees = (Array.isArray(order?.fees) ? order.fees : [])
    .filter(feeHasRecordedValue)
    .filter((fee) => normalizeFeeCurrency(fee.currency) === normalizedCurrency);
  if (!orderFees.length) return "";
  const matchedColumns = feeColumns.filter((column) =>
    feeRowsForColumn(order, column).some((fee) => orderFees.includes(fee))
  );
  if (matchedColumns.length === 0) return "";
  const allFeesCovered = orderFees.every((fee) =>
    matchedColumns.some((column) => feeRowsForColumn(order, column).includes(fee))
  );
  if (!allFeesCovered) return "";
  if (!matchedColumns.every((column) => exportExcelFeeCellCanBeNumeric(order, column, options))) return "";
  const references = matchedColumns.map((column) => {
    const columnIndex = columns.indexOf(column);
    return `${excelColumnLetter(columnIndex + 1)}${rowNumber}`;
  });
  return `SUM(${references.join(",")})`;
}

function applyExcelTemplateLogo(workbook, worksheet, template, headerBlockRows, columnWidths = []) {
  const image = template?.logo ? dataUrlImage(template.logo) : null;
  if (!image) return;
  try {
    const imageId = workbook.addImage(image);
    const logoWidth = Math.max(36, Math.min(180, Number(template.logoWidth || 92)));
    const logoHeight = Math.max(24, Math.min(120, Number(template.logoHeight || 56)));
    const logoX = Math.max(0, Number(template.logoX || 0));
    const logoY = Math.max(0, Number(template.logoY || 0));
    worksheet.addImage(imageId, {
      tl: { col: logoX / 72, row: logoY / 20 },
      ext: { width: logoWidth, height: logoHeight },
      editAs: "oneCell"
    });
    const firstLogoRow = Math.max(1, Math.min(headerBlockRows, 1 + Math.floor(logoY / 20)));
    const row = worksheet.getRow(firstLogoRow);
    row.height = Math.max(Number(row.height || 0), Math.ceil(logoHeight * 0.75) + 6);
    if (columnWidths.length) {
      const firstLogoColumn = Math.max(1, Math.min(columnWidths.length, 1 + Math.floor(logoX / 72)));
      const currentWidth = worksheet.getColumn(firstLogoColumn).width || columnWidths[firstLogoColumn - 1] || 10;
      worksheet.getColumn(firstLogoColumn).width = Math.max(currentWidth, Math.ceil(logoWidth / 7));
    }
  } catch {
    // Ignore unsupported image payloads so data export still succeeds.
  }
}

function statementReceiptImageExtension(file = {}) {
  const mime = normalizeMime(file.mime || "");
  const filename = String(file.filename || "").toLowerCase();
  if (mime === "image/png" || filename.endsWith(".png")) return "png";
  if (mime === "image/jpeg" || mime === "image/pjpeg" || /\.(jpe?g)$/i.test(filename)) return "jpeg";
  return "";
}

let receiptSharpPromise = null;

function loadReceiptSharp() {
  if (!receiptSharpPromise) {
    receiptSharpPromise = import("sharp")
      .then((module) => module.default || module)
      .catch(() => null);
  }
  return receiptSharpPromise;
}

async function trimReceiptImageBuffer(buffer, extension = "") {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const normalizedExtension = String(extension || "").toLowerCase();
  if (!bytes.length || !["png", "jpeg"].includes(normalizedExtension)) return bytes;
  const sharp = await loadReceiptSharp();
  if (!sharp) return bytes;
  try {
    const image = sharp(bytes, { failOn: "none" }).rotate();
    const { data } = await image.trim({ threshold: 12 }).toBuffer({ resolveWithObject: true });
    return data?.length ? data : bytes;
  } catch {
    return bytes;
  }
}

function statementReceiptImageLabel(file = {}) {
  const fee = file.fee && typeof file.fee === "object" ? file.fee : null;
  if (fee?.name) {
    const name = userTextValue(fee.name);
    const address = normalizeOrderFeeCategory(fee.category) === "代垫"
      ? statementReceiptAddressSummary(fee.advanceAddress || fee.advance_address)
      : "";
    return address ? `${name}：${address}` : name;
  }
  const category = String(file.category || "").trim();
  if (category.startsWith("收费项目-")) {
    const name = category.replace(/^收费项目-/, "").trim();
    if (name) return name;
  }
  return "订单附件";
}

function statementReceiptCategoryFeeName(category = "") {
  const text = String(category || "").trim();
  if (!text.startsWith("收费项目-")) return "";
  return text.replace(/^收费项目-/, "").trim();
}

function statementReceiptCategoryClientKey(category = "") {
  const text = String(category || "").trim();
  if (!text.startsWith("收费项目行-")) return "";
  return text.replace(/^收费项目行-/, "").trim();
}

function statementReceiptFileIsFeeAttachment(file = {}) {
  const category = String(file.category || "").trim();
  return Boolean(
    statementReceiptCategoryClientKey(category)
    || statementReceiptCategoryFeeName(category)
  );
}

function truncateDisplayText(value = "", maxWidth = 28) {
  const text = userTextValue(value);
  if (!text || stringDisplayWidth(text) <= maxWidth) return text;
  let output = "";
  let width = 0;
  const limit = Math.max(1, Number(maxWidth || 1) - 1);
  for (const char of Array.from(text)) {
    const charWidth = stringDisplayWidth(char);
    if (width + charWidth > limit) break;
    output += char;
    width += charWidth;
  }
  return `${output}…`;
}

function statementReceiptAddressSummary(value = "") {
  const text = userTextValue(value)
    .replace(/^(发生)?地址[:：\s]*/u, "")
    .trim();
  return truncateDisplayText(text, 20);
}

function statementImageDimensions(buffer, extension = "") {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (!bytes.length) return null;
  if (extension === "png" && bytes.length >= 24 && bytes.readUInt32BE(12) === 0x49484452) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (extension === "jpeg") {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1];
      if (marker === 0xd8 || marker === 0xd9) {
        offset += 2;
        continue;
      }
      const size = bytes.readUInt16BE(offset + 2);
      if (size < 2) break;
      if (
        marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3
        || marker === 0xc5 || marker === 0xc6 || marker === 0xc7
        || marker === 0xc9 || marker === 0xca || marker === 0xcb
        || marker === 0xcd || marker === 0xce || marker === 0xcf
      ) {
        return {
          height: bytes.readUInt16BE(offset + 5),
          width: bytes.readUInt16BE(offset + 7)
        };
      }
      offset += 2 + size;
    }
  }
  return null;
}

function fitImageBox(imageWidth, imageHeight, maxWidth = 160, maxHeight = 140, options = {}) {
  const width = Math.max(1, Number(imageWidth || 1));
  const height = Math.max(1, Number(imageHeight || 1));
  const maxScale = options.allowUpscale ? Math.max(1, Number(options.maxScale || 1.8)) : 1;
  const ratio = Math.min(maxWidth / width, maxHeight / height, maxScale);
  return {
    width: Math.round(width * ratio),
    height: Math.round(height * ratio)
  };
}

function excelColumnWidthToPixels(width = 10) {
  return Math.max(1, Math.floor(Number(width || 10) * 7 + 5));
}

function imagePixelHeightToExcelRowHeight(pixelHeight = 1, padding = 16) {
  return Math.ceil(Math.max(1, Number(pixelHeight || 1)) * 0.75 + padding);
}

function excelRowHeightToPixels(rowHeight = 22) {
  return Math.max(1, Number(rowHeight || 22) / 0.75);
}

function statementReceiptDateLabel(value = "") {
  const text = String(value || "").trim();
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return text || "未填写日期";
  return `${Number(match[2])}月${Number(match[3])}号`;
}

async function loadOrderReceiptImageRows(orders = []) {
  const orderNos = orders.map((order) => String(order.no || "").trim()).filter(Boolean);
  if (!orderNos.length) return [];
  const placeholders = orderNos.map(() => "?").join(",");
  const orderMeta = new Map(orders.map((order) => [
    String(order.no || "").trim(),
    {
      no: String(order.no || "").trim(),
      date: String(order.date || "").trim(),
      customer: String(order.customer || "").trim()
    }
  ]));
  const feeRows = await db.prepare(`
    SELECT order_no, client_key, category, name, advance_address
    FROM order_fees
    WHERE order_no IN (${placeholders})
    ORDER BY order_no ASC, id ASC
  `).all(...orderNos);
  const feesByClientKey = new Map();
  const feesByLegacyName = new Map();
  feeRows.forEach((row) => {
    const orderNo = String(row.order_no || "").trim();
    const name = userTextValue(row.name);
    const clientKey = String(row.client_key || "").trim();
    const fee = {
      clientKey,
      category: normalizeOrderFeeCategory(row.category),
      name,
      advanceAddress: userTextValue(row.advance_address)
    };
    if (orderNo && clientKey) feesByClientKey.set(`${orderNo}::${clientKey}`, fee);
    if (orderNo && name && !feesByLegacyName.has(`${orderNo}::${name}`)) {
      feesByLegacyName.set(`${orderNo}::${name}`, fee);
    }
  });
  const rows = await db.prepare(`
    SELECT *
    FROM files
    WHERE deleted_at IS NULL
      AND entity_type = 'order'
      AND entity_id IN (${placeholders})
    ORDER BY entity_id ASC, created_at ASC, id ASC
  `).all(...orderNos);
  return rows
    .map((row) => {
      const orderNo = String(row.entity_id || "").trim();
      const clientKey = statementReceiptCategoryClientKey(row.category);
      const legacyFeeName = statementReceiptCategoryFeeName(row.category);
      const fee = (clientKey ? feesByClientKey.get(`${orderNo}::${clientKey}`) : null)
        || (legacyFeeName ? feesByLegacyName.get(`${orderNo}::${legacyFeeName}`) : null)
        || null;
      return {
        ...row,
        extension: statementReceiptImageExtension(row),
        order: orderMeta.get(orderNo) || null,
        fee
      };
    })
    // The receipt sheet is for fee receipts only. Generic order attachments
    // (category "订单附件") must not be mixed into a statement just because
    // they happen to be image files.
    .filter((row) => row.extension && row.order && row.fee && statementReceiptFileIsFeeAttachment(row));
}

async function fetchReceiptImageBuffer(file = {}) {
  if (file.storage_provider !== "oss" || !file.object_key || !ossClient) return null;
  try {
    const buffer = await readOssObjectBuffer(file.object_key);
    if (!buffer.length || buffer.length > MAX_UPLOAD_BYTES) return null;
    return trimReceiptImageBuffer(buffer, file.extension);
  } catch {
    return null;
  }
}

async function loadReceiptImageBuffers(files = []) {
  const imageBuffers = new Array(files.length).fill(null);
  let nextIndex = 0;
  const workerCount = Math.min(STATEMENT_RECEIPT_READ_CONCURRENCY, files.length);

  async function readNextReceipt() {
    while (nextIndex < files.length) {
      const index = nextIndex;
      nextIndex += 1;
      imageBuffers[index] = await fetchReceiptImageBuffer(files[index]);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => readNextReceipt()));
  return imageBuffers;
}

async function addStatementReceiptSheet(workbook, orders = []) {
  const receiptRows = await loadOrderReceiptImageRows(orders);
  const worksheet = workbook.addWorksheet("票据");
  const receiptColumnWidth = 46;
  const receiptColumnPixelWidth = excelColumnWidthToPixels(receiptColumnWidth);
  const receiptImageCellPadding = 1;
  const receiptColumnImageWidth = Math.max(320, receiptColumnPixelWidth - receiptImageCellPadding * 2);
  const receiptImageMaxHeight = 560;
  worksheet.properties.defaultRowHeight = 22;
  worksheet.pageSetup = {
    paperSize: 9,
    orientation: "portrait",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    margins: { left: 0.35, right: 0.35, top: 0.35, bottom: 0.35, header: 0.1, footer: 0.1 }
  };
  worksheet.columns = [
    { width: receiptColumnWidth },
    { width: receiptColumnWidth },
    { width: receiptColumnWidth }
  ];
  const border = STATEMENT_TABLE_EXCEL_BORDER;
  let cursorRow = 1;
  if (!receiptRows.length) {
    worksheet.mergeCells(cursorRow, 1, cursorRow, 3);
    const emptyCell = worksheet.getCell(cursorRow, 1);
    emptyCell.value = "未找到可导出的票据图片";
    emptyCell.font = { name: "Microsoft YaHei", size: 12, bold: true, color: { argb: excelArgb("#b91c1c") } };
    emptyCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: excelArgb("#fef2f2") } };
    emptyCell.alignment = { vertical: "middle", horizontal: "center" };
    emptyCell.border = { top: border, left: border, bottom: border, right: border };
    worksheet.getRow(cursorRow).height = 24;
    return;
  }
  const grouped = new Map();
  receiptRows.forEach((file) => {
    const date = file.order.date || "未填写日期";
    if (!grouped.has(date)) grouped.set(date, []);
    grouped.get(date).push(file);
  });
  const receiptImageBuffers = await loadReceiptImageBuffers(receiptRows);
  const receiptImageBufferByFile = new Map(
    receiptRows.map((file, index) => [file, receiptImageBuffers[index]])
  );
  const sortedGroups = Array.from(grouped.entries()).sort(([left], [right]) => left.localeCompare(right));
  for (const [date, files] of sortedGroups) {
    if (files.length > worksheet.columnCount) {
      for (let index = worksheet.columnCount + 1; index <= files.length; index += 1) {
        worksheet.getColumn(index).width = receiptColumnWidth;
      }
    }
    const lastColumn = Math.max(1, files.length);
    worksheet.mergeCells(cursorRow, 1, cursorRow, lastColumn);
    const dateCell = worksheet.getCell(cursorRow, 1);
    dateCell.value = statementReceiptDateLabel(date);
    dateCell.font = { name: "Microsoft YaHei", size: 13, bold: true, color: { argb: excelArgb("#17233c") } };
    dateCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: excelArgb("#f1f5f9") } };
    dateCell.alignment = { vertical: "middle", horizontal: "left" };
    dateCell.border = { top: border, left: border, bottom: border, right: border };
    worksheet.getRow(cursorRow).height = 24;
    cursorRow += 1;

    const titleRowNumber = cursorRow;
    const imageRowNumber = cursorRow + 1;
    const rowHeights = [];
    const titleHeights = [];
    files.forEach((file, itemIndex) => {
      const startColumn = 1 + itemIndex;
      const titleCell = worksheet.getCell(titleRowNumber, startColumn);
      const label = statementReceiptImageLabel(file);
      titleCell.value = label;
      titleCell.font = { name: "Microsoft YaHei", size: 10, bold: true, color: { argb: excelArgb("#334155") } };
      titleCell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
      titleCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: excelArgb("#f8fafc") } };
      titleCell.border = { top: border, left: border, bottom: border, right: border };
      titleHeights.push(Math.min(48, excelRowHeightForText(label, 10, receiptColumnWidth, 26)));
    });
    for (let itemIndex = 0; itemIndex < files.length; itemIndex += 1) {
      const file = files[itemIndex];
      const startColumn = 1 + itemIndex;
      const imageCell = worksheet.getCell(imageRowNumber, startColumn);
      imageCell.alignment = { vertical: "middle", horizontal: "center" };
      imageCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: excelArgb("#ffffff") } };
      imageCell.border = { top: border, left: border, bottom: border, right: border };
      const imageBuffer = receiptImageBufferByFile.get(file);
      if (!imageBuffer) {
        imageCell.value = "图片读取失败";
        imageCell.font = { name: "Microsoft YaHei", size: 10, color: { argb: excelArgb("#dc2626") } };
        imageCell.alignment = { vertical: "middle", horizontal: "center" };
        imageCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: excelArgb("#fff1f2") } };
        imageCell.border = { top: border, left: border, bottom: border, right: border };
        rowHeights.push(72);
        continue;
      }
      const dims = statementImageDimensions(imageBuffer, file.extension) || { width: 4, height: 3 };
      const box = fitImageBox(dims.width, dims.height, receiptColumnImageWidth, receiptImageMaxHeight, { allowUpscale: true, maxScale: 8 });
      let imageId = null;
      try {
        imageId = workbook.addImage({
          buffer: imageBuffer,
          extension: file.extension
        });
      } catch (error) {
        console.warn("Statement receipt image skipped", {
          fileId: file.id,
          filename: file.filename,
          extension: file.extension,
          message: error?.message || String(error)
        });
        imageCell.value = "图片格式不支持";
        imageCell.font = { name: "Microsoft YaHei", size: 10, color: { argb: excelArgb("#dc2626") } };
        imageCell.alignment = { vertical: "middle", horizontal: "center" };
        imageCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: excelArgb("#fff1f2") } };
        imageCell.border = { top: border, left: border, bottom: border, right: border };
        rowHeights.push(72);
        continue;
      }
      rowHeights.push(imagePixelHeightToExcelRowHeight(box.height, 2));
      file._receiptImage = { imageId, box, startColumn };
    }
    worksheet.getRow(titleRowNumber).height = Math.max(26, ...titleHeights);
    const imageRowHeight = Math.max(120, ...rowHeights);
    worksheet.getRow(imageRowNumber).height = imageRowHeight;
    const imageRowPixelHeight = excelRowHeightToPixels(imageRowHeight);
    for (const file of files) {
      if (!file._receiptImage) continue;
      const { imageId, box, startColumn } = file._receiptImage;
      const columnPixelWidth = excelColumnWidthToPixels(worksheet.getColumn(startColumn).width || receiptColumnWidth);
      const horizontalOffset = Math.max(receiptImageCellPadding, (columnPixelWidth - box.width) / 2);
      const verticalOffset = Math.max(receiptImageCellPadding, (imageRowPixelHeight - box.height) / 2);
      worksheet.addImage(imageId, {
        tl: {
          col: startColumn - 1 + horizontalOffset / columnPixelWidth,
          row: imageRowNumber - 1 + verticalOffset / imageRowPixelHeight
        },
        ext: { width: box.width, height: box.height },
        editAs: "oneCell"
      });
      delete file._receiptImage;
    }
    cursorRow += 2;
    cursorRow += 1;
  }
}

function pdfTextHeight(doc, value, width, fontSize, options = {}) {
  doc.fontSize(Number(fontSize || 8));
  return doc.heightOfString(textValue(value), {
    width: Math.max(1, Number(width || 1)),
    lineGap: Number(options.lineGap ?? 1)
  });
}

function pdfRowHeightForValues(doc, values = [], columns = [], template = null) {
  const baseHeight = template?.orientation === "fluid"
    ? Math.max(22, Number(template?.tableFontSize || 8) * 1.35 + 12)
    : Math.max(28, Number(template?.tableFontSize || 8) * 2.35 + 12);
  const contentHeight = values.reduce((max, value, index) => {
    const column = columns[index] || {};
    const height = pdfTextHeight(doc, value, Number(column.width || 0) - 6, column.fontSize || template?.tableFontSize || 8, { lineGap: 1 });
    return Math.max(max, height + 12);
  }, baseHeight);
  return Math.min(180, Math.max(baseHeight, Math.ceil(contentHeight)));
}

function pdfTemplatePageHeight(template = null) {
  return template?.orientation === "portrait" ? 842 : 595;
}

function pdfFooterItemY(item = {}, template = null) {
  const rawY = Number(item.y || 0);
  const footerHeight = Math.max(28, Math.min(140, Number(template?.footerHeight || 70)));
  const pageHeight = pdfTemplatePageHeight(template);
  if (!Number.isFinite(rawY) || rawY < 0) return 0;
  if (rawY > pageHeight * 1.5) return 0;
  if (rawY >= pageHeight - footerHeight) return Math.max(0, rawY - (pageHeight - footerHeight));
  return Math.max(0, Math.min(rawY, footerHeight - 4));
}

async function attachLinkedCustomsBusinessesToOrders(orders = []) {
  const linkedIds = [...new Set(orders.flatMap((order) => orderLinkedCustomsBusinessIds(order)))];
  const linkedBusinesses = linkedIds.length
    ? await loadLinkedCustomsBusinessesByIds(linkedIds)
    : new Map();
  return orders.map((order) => {
    const linkedCustomsBusinessIds = orderLinkedCustomsBusinessIds(order);
    const linkedCustomsBusinesses = linkedCustomsBusinessIds
      .map((id) => linkedBusinesses.get(String(id)) || null)
      .filter(Boolean);
    const linkedDeclarationNos = new Set(linkedCustomsBusinesses
      .map((business) => String(business?.declarationNo || "").trim())
      .filter(Boolean));
    const customsDeclarationNosForExport = booleanFlag(
      order.customerCustomsDeclarationNoEnabled ?? order.customer_customs_declaration_no_enabled,
      false
    )
      ? normalizeOrderCustomsDeclarationNos(order.customsDeclarationNos ?? order.customs_declaration_nos)
        .filter((declarationNo) => !linkedDeclarationNos.has(declarationNo))
      : [];
    const linkedCustomsBusinessId = linkedCustomsBusinessIds[0] || null;
    return {
      ...order,
      linkedCustomsBusinessId,
      linkedCustomsBusinessIds,
      linkedCustomsBusiness: linkedCustomsBusinessId ? linkedBusinesses.get(String(linkedCustomsBusinessId)) || null : null,
      linkedCustomsBusinesses,
      customsDeclarationNosForExport
    };
  });
}

async function renderOrdersXlsxBuffer(orders, title = "订单导出", templatePayload = null, exchange = null, options = {}) {
  const template = normalizeExportTemplate(templatePayload);
  const isCustomerStatement = isCustomerStatementExportTitle(title);
  const isSupplierStatement = isSupplierStatementExportTitle(title);
  const exportOrders = isCustomerStatement ? await attachLinkedCustomsBusinessesToOrders(orders) : orders;
  const columns = exportColumnsForOrders(templatePayload, exportOrders, {
    includeChargeNoteColumn: isCustomerStatement,
    includeOperatingUnitColumn: isCustomerStatement,
    includeCustomerOrderAttributeColumns: isCustomerStatement,
    includeSixSheetNoColumn: isCustomerStatement,
    includeTripNoColumn: isCustomerStatement,
    includeLinkedCustomsColumns: isCustomerStatement,
    hideEmptyTemplateColumns: isCustomerStatement || isSupplierStatement,
    includeStatementRequiredColumns: isCustomerStatement || isSupplierStatement,
    statementCustomerName: options.statementCustomerName,
    groupCustomerStatementFeeColumns: isCustomerStatement
  });
  const headers = columns.map(exportColumnHeaderText);
  const includeSettlementTotal = shouldIncludeSettlementTotal(title, exchange);
  const tableData = exportTableRowData(exportOrders, columns, exchange, {
    includeSettlementTotal,
    includeAdvanceAddress: isCustomerStatement,
    includeVatRow: isCustomerStatement,
    excludeChargedFromTotals: isCustomerStatement
  });
  const rows = tableData.rows.map((row) => row.values);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "汉业管理系统";
  workbook.created = new Date();
  workbook.calcProperties.fullCalcOnLoad = true;
  const worksheet = workbook.addWorksheet("订单导出");
  worksheet.pageSetup = {
    paperSize: 9,
    orientation: template?.orientation === "portrait" ? "portrait" : "landscape",
    fitToPage: template?.orientation !== "fluid",
    fitToWidth: template?.orientation === "fluid" ? 0 : 1,
    fitToHeight: 0,
    horizontalCentered: true,
    margins: {
      left: 0.3,
      right: 0.3,
      top: 0.35,
      bottom: 0.35,
      header: 0.1,
      footer: 0.1
    }
  };
  const context = {
    title,
    date: todayInputValue(),
    user: "高级管理员",
    page: 1,
    pages: 1
  };

  const excelColumnWidths = columns.map((column, index) =>
    excelColumnWidthForExport(
      column,
      headers[index],
      rows.map((row) => row[index]),
      template
    )
  );
  const settlementTotalRow = includeSettlementTotal ? tableData.rows.find((row) => row.kind === "settlementTotal") || null : null;
  if (settlementTotalRow) {
    const settlementDisplayValue = formatExportAmount(settlementTotalRow.summary?.amount, false);
    const settlementWidth = Math.min(
      24,
      Math.max(
        excelColumnWidths[settlementTotalRow.targetIndex] || 0,
        cellDisplayWidth(settlementDisplayValue) + 4,
        16
      )
    );
    excelColumnWidths[settlementTotalRow.targetIndex] = settlementWidth;
  }
  excelColumnWidths.forEach((width, index) => {
    worksheet.getColumn(index + 1).width = width;
  });

  const headerHeight = template?.headerHeight || 72;
  const headerBlockRows = Math.max(2, Math.ceil(headerHeight / 20));
  const mergeEndColumn = Math.max(1, columns.length);
  const rawHeaderItems = template
    ? (
      template.headerTextItems.length
        ? template.headerTextItems
        : [{ text: template.header || "{{title}}\n日期：{{date}}", color: template.headerTextColor, fontSize: template.headerFontSize, bold: true }]
    )
    : [{ text: title, fontSize: 15, bold: true }, { text: `导出时间：${todayInputValue()}    订单数：${orders.length}`, fontSize: 9, color: "#64748b" }];
  // 画布里拖到表头区域之外的自由文本，导出时放到表格下方，避免“编辑在下、Excel在上”。
  const headerItems = [];
  const deferredBodyTextItems = [];
  rawHeaderItems.forEach((item, itemIndex) => {
    const y = Number(item?.y ?? itemIndex * 18);
    const isFreeBelowHeader = item?.free === true && Number.isFinite(y) && y >= Number(headerHeight || 72);
    if (isFreeBelowHeader) deferredBodyTextItems.push(item);
    else headerItems.push(item);
  });

  applyExcelTemplateLogo(workbook, worksheet, template, headerBlockRows, excelColumnWidths);

  headerItems.forEach((item, itemIndex) => {
    const text = templateText(item.text, context);
    if (!text) return;
    const rowNumber = Math.max(1, Math.min(headerBlockRows, 1 + Math.floor(Number(item.y ?? itemIndex * 18) / 20)));
    const columnNumber = Math.max(1, Math.min(mergeEndColumn, 1 + Math.floor(Number(item.x || 0) / 72)));
    const fontSize = Number(item.fontSize || template?.headerFontSize || 14);
    const cell = worksheet.getCell(rowNumber, columnNumber);
    cell.value = text;
    cell.font = {
      name: "Microsoft YaHei",
      size: fontSize,
      bold: Boolean(item.bold),
      color: { argb: excelArgb(item.color || template?.headerTextColor || "#17233c") }
    };
    cell.alignment = { vertical: "top", horizontal: excelAlignment(item.align), wrapText: true };
    const mergedWidth = excelColumnWidths.slice(columnNumber - 1).reduce((sum, width) => sum + Number(width || 0), 0);
    const row = worksheet.getRow(rowNumber);
    const heightFromBox = Math.max(20, Number(item.height || 0));
    row.height = Math.max(
      Number(row.height || 0),
      heightFromBox,
      excelRowHeightForText(text, fontSize, Math.max(mergedWidth, excelColumnWidths[columnNumber - 1] || 12), 20)
    );
    if (columnNumber < mergeEndColumn) {
      try {
        worksheet.mergeCells(rowNumber, columnNumber, rowNumber, mergeEndColumn);
      } catch {
        // Multiple text boxes can intentionally share a row; keep the cell unmerged.
      }
    }
  });

  const tableStartRow = headerBlockRows + 2;
  const borderStyle = isCustomerStatement || isSupplierStatement ? STATEMENT_TABLE_EXCEL_BORDER : template?.tableBorderWidth === 0 ? undefined : {
    style: Number(template?.tableBorderWidth || 1) > 1 ? "medium" : "thin",
    color: { argb: excelArgb(template?.tableBorderColor || "#d9e3f2") }
  };
  const tableBorder = borderStyle
    ? { top: borderStyle, left: borderStyle, bottom: borderStyle, right: borderStyle }
    : {};
  const headerRow = worksheet.getRow(tableStartRow);
  headerRow.values = headers;
  const tableFontSize = Number(template?.tableFontSize || 8);
  const headerRowMinHeight = Math.max(44, tableFontSize * 3.2 + 16);
  headerRow.height = headers.reduce((height, header, index) =>
    Math.max(
      height,
      excelRowHeightForText(header, tableFontSize, excelColumnWidths[index] || 12, headerRowMinHeight)
    ), headerRowMinHeight);
  headerRow.eachCell((cell, columnNumber) => {
    const column = columns[columnNumber - 1] || {};
    cell.font = {
      name: "Microsoft YaHei",
      size: tableFontSize,
      bold: exportColumnHeaderBold(column, template),
      color: { argb: excelArgb(template?.tableHeaderTextColor || "#1f2a44") }
    };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: excelArgb(template?.tableHeaderBgColor || "#f1f5f9") }
    };
    cell.alignment = { vertical: "middle", horizontal: excelAlignment(template?.tableAlign), wrapText: true };
    cell.border = tableBorder;
  });

  const sortedOrders = tableData.sortedOrders;
  const totalOrders = tableData.totalOrders || sortedOrders;
  const valueOptions = {
    includeAdvanceAddress: isCustomerStatement
  };
  const detailStartRow = tableStartRow + 1;
  const detailEndRow = tableStartRow + sortedOrders.length;
  rows.forEach((rowValues, rowIndex) => {
    const rowMeta = tableData.rows[rowIndex] || {};
    const isTotalRow = rowMeta.kind === "total";
    const isVatTotalRow = rowMeta.kind === "vatTotal";
    const isSettlementTotalRow = rowMeta.kind === "settlementTotal" || isVatTotalRow;
    const isSummaryRow = isTotalRow || isSettlementTotalRow;
    const sourceOrder = rowMeta.kind === "order" ? rowMeta.order : null;
    const row = worksheet.getRow(tableStartRow + 1 + rowIndex);
    const excelRowValues = rowValues.map(excelSingleLineValue);
    row.values = excelRowValues;
    row.height = Math.max(isSettlementTotalRow ? 24 : 22, tableFontSize * 1.9 + 12);
    row.eachCell((cell, columnNumber) => {
      const column = columns[columnNumber - 1] || {};
      const isChargeNoteColumn = textValue(column.key) === ORDER_EXPORT_CHARGE_NOTE_COLUMN.key;
      const isChargeNoteCell = isChargeNoteColumn && !isSummaryRow && sourceOrder && orderIsCharged(sourceOrder);
      if (isVatTotalRow && columnNumber - 1 === rowMeta.targetIndex) {
        const totalCellRef = `${excelColumnLetter(rowMeta.targetIndex + 1)}${row.number - 1}`;
        const vatRate = Number(rowMeta.summary?.vatRate || 0);
        cell.value = {
          formula: `${totalCellRef}*(1+${vatRate}/100)`,
          result: Number((Number(rowMeta.summary?.amount || 0) * (1 + vatRate / 100)).toFixed(2))
        };
        cell.numFmt = "#,##0.00";
      } else if (isSettlementTotalRow && columnNumber - 1 === rowMeta.targetIndex) {
        const formula = exportSettlementTotalExcelFormula(
          rowMeta.summary,
          columns,
          detailStartRow,
          detailEndRow,
          {
            excludeChargedFromTotals: isCustomerStatement,
            orders: totalOrders,
            sortedOrders,
            valueOptions
          }
        );
        cell.value = formula
          ? { formula, result: Number(rowMeta.summary?.amount || 0) }
          : Number(rowMeta.summary?.amount || 0);
        cell.numFmt = "#,##0.00";
      } else if (isTotalRow && isExportAmountColumn(column) && !isLinkedCustomsItemCountExportColumn(column)) {
        const amount = isTotalRow
          ? exportTotalAmountForColumn(totalOrders, column, exchange, { rawCurrencyTotals: includeSettlementTotal })
          : exportOrderColumnAmount(sourceOrder, column);
        const formula = exportExcelAmountRangeFormula(
          columns,
          columnNumber - 1,
          detailStartRow,
          detailEndRow,
          {
            excludeChargedFromTotals: isCustomerStatement,
            orders: totalOrders,
            sortedOrders,
            valueOptions
          }
        );
        cell.value = formula
          ? { formula, result: Number(amount || 0) }
          : Number(amount || 0);
        cell.numFmt = "#,##0";
      } else if (sourceOrder && !isSummaryRow && (textValue(column.key) === "__hkdTotal" || textValue(column.key) === "__rmbTotal")) {
        const currency = textValue(column.key) === "__hkdTotal" ? "HKD" : "RMB";
        const formula = exportExcelOrderCurrencyTotalFormula(sourceOrder, columns, row.number, currency, valueOptions);
        if (formula) {
          const amount = exportOrderColumnAmount(sourceOrder, column);
          cell.value = { formula, result: Number(amount || 0) };
        } else {
          // Keep currency total detail cells numeric so the settlement formula
          // can sum them after Excel/WPS recalculates the workbook.
          cell.value = Number(exportOrderColumnAmount(sourceOrder, column) || 0);
        }
        cell.numFmt = "#,##0";
      } else if (sourceOrder && !isSummaryRow && isExportAmountColumn(column)
        && (!isExportFeeItemColumn(column) || exportExcelFeeCellCanBeNumeric(sourceOrder, column, valueOptions))) {
        const amount = exportOrderColumnAmount(sourceOrder, column);
        const formulaAmounts = exportFeeCellFormulaAmounts(sourceOrder, column);
        if (formulaAmounts) {
          cell.value = {
            formula: exportFeeCellFormulaText(formulaAmounts),
            result: Number(Number(amount || 0).toFixed(2))
          };
        } else {
          cell.value = Number(amount || 0) !== 0 ? Number(amount || 0) : "";
        }
        cell.numFmt = "#,##0";
      }
      cell.font = {
        name: "Microsoft YaHei",
        size: Number(column.fontSize || tableFontSize),
        bold: isSummaryRow || Boolean(isChargeNoteCell) || Boolean(template?.tableBold),
        color: { argb: isChargeNoteCell ? excelArgb("#047857") : excelArgb(template?.tableTextColor || "#17233c") }
      };
      if (isTotalRow) {
        cell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: excelArgb(template?.tableHeaderBgColor || "#f1f5f9") }
        };
      }
      if (isSettlementTotalRow && columnNumber - 1 === rowMeta.labelIndex) {
        cell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: "FFFFFF00" }
        };
      }
      if (isChargeNoteCell) {
        cell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: excelArgb("#dcfce7") }
        };
      }
      const horizontal = isSettlementTotalRow
        ? (columnNumber - 1 === rowMeta.targetIndex ? "right" : "center")
        : excelAlignment(template?.tableAlign);
      cell.alignment = { vertical: "middle", horizontal, wrapText: isChargeNoteColumn };
      if (!isSummaryRow && sourceOrder) {
        const noteText = exportOrderColumnComment(sourceOrder, column);
        if (noteText) {
          cell.note = noteText;
        }
      }
      cell.border = tableBorder;
    });
  });

  const footerItems = exportTemplateFooterItems(template, template?.footerTextColor);
  let footerRowNumber = tableStartRow + rows.length + 2;
  const writeTemplateTextBlock = (item, defaultFontSize = 9, defaultColor = "#64748b") => {
    const text = templateText(item?.text, context);
    if (!text) return;
    const row = worksheet.getRow(footerRowNumber);
    const columnNumber = Math.max(1, Math.min(mergeEndColumn, 1 + Math.floor(Number(item?.x || 0) / 72)));
    const cell = row.getCell(columnNumber);
    cell.value = text;
    const fontSize = Number(item?.fontSize || defaultFontSize);
    cell.font = {
      name: "Microsoft YaHei",
      size: fontSize,
      bold: Boolean(item?.bold),
      color: { argb: excelArgb(item?.color || defaultColor) }
    };
    cell.alignment = { vertical: "top", horizontal: excelAlignment(item?.align), wrapText: true };
    const mergedWidth = excelColumnWidths.slice(columnNumber - 1).reduce((sum, width) => sum + Number(width || 0), 0);
    const heightFromBox = Math.max(18, Number(item?.height || 0));
    row.height = Math.max(
      Number(row.height || 0),
      heightFromBox,
      excelRowHeightForText(text, fontSize, Math.max(mergedWidth, excelColumnWidths[columnNumber - 1] || 12), 18)
    );
    if (columnNumber < mergeEndColumn) {
      try {
        worksheet.mergeCells(footerRowNumber, columnNumber, footerRowNumber, mergeEndColumn);
      } catch {
        // Keep export alive when merges overlap.
      }
    }
    footerRowNumber += 1;
  };
  // 先写编辑器里放在列表下方的自由文本（例如收款账号），保证和画布位置一致。
  // 收款账号已改由模板中心配置，不再按结算币种强行追加。
  deferredBodyTextItems
    .slice()
    .sort((left, right) => Number(left?.y || 0) - Number(right?.y || 0))
    .forEach((item) => writeTemplateTextBlock(item, template?.headerFontSize || 14, template?.headerTextColor || "#17233c"));
  footerItems.forEach((item) => {
    writeTemplateTextBlock(item, template?.footerFontSize || 9, template?.footerTextColor || "#64748b");
  });

  const shouldIncludeReceiptSheet = Boolean(options.includeReceiptSheet) || String(title || "").startsWith("客户对账单");
  if (shouldIncludeReceiptSheet) {
    await addStatementReceiptSheet(workbook, exportOrders);
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

const KENFA_LOGO_FILE_URL = new URL("./assets/kenfa-logo.png", import.meta.url);
const KENFA_LOGO_BUFFER = fs.existsSync(KENFA_LOGO_FILE_URL) ? fs.readFileSync(KENFA_LOGO_FILE_URL) : null;
const KENFA_LOGO_DATA_URL = KENFA_LOGO_BUFFER ? `data:image/png;base64,${KENFA_LOGO_BUFFER.toString("base64")}` : "";
const KENFA_COMPANY_NAME = "深圳市汉业国际货运代理有限公司";
const KENFA_COMPANY_ADDRESS = "地址：深圳市南山区招商街道桃花园社区南海大道1115号美年国际广场4栋1205A";
const KENFA_COMPANY_CONTACT = "联系人：刘先生   电话：0755-83007202";

function kenfaAmountToRmb(amount = 0, currency = "人民币", exchange = null) {
  const value = Number(amount || 0);
  if (normalizeFeeCurrency(currency) === "HKD" && Number(exchange?.rate) > 0) {
    return value * Number(exchange.rate || 0);
  }
  return value;
}

function kenfaOrderRmbAmount(order = {}, exchange = null) {
  const rmb = Number(order.receivableRMB || 0);
  const hkd = Number(order.receivableHKD || 0);
  if (Number(exchange?.rate) > 0) return rmb + hkd * Number(exchange.rate || 0);
  return rmb;
}

function kenfaInvoiceDate(order = {}) {
  return textValue(order.date || todayInputValue()).slice(0, 10) || todayInputValue();
}

function kenfaInvoiceNo(date = "", index = 0) {
  const compact = date.replaceAll("-", "").slice(2);
  return index > 0 ? `KF${compact}-${index + 1}` : `KF${compact}`;
}

function kenfaDestination(order = {}) {
  return shortLocationValue(order.unloading || order.loading || "");
}

function kenfaPortOfDeparture(order = {}) {
  return shortLocationValue(order.loading || order.port || "");
}

function kenfaCargoOwner(orders = []) {
  return textValue(orders[0]?.customer || "客户");
}

function groupedKenfaOrders(orders = []) {
  // 一个订单一个 INVOICE sheet；同一天的多个订单按原有顺序依次排列。
  return sortOrdersForExport(orders)
    .map((order) => [kenfaInvoiceDate(order), [order]])
    .sort(([left], [right]) => left.localeCompare(right));
}

function kenfaSetCell(cell, value, options = {}) {
  cell.value = value;
  cell.font = {
    name: options.fontName || "Arial",
    size: Number(options.size || 10),
    bold: Boolean(options.bold),
    italic: Boolean(options.italic),
    color: { argb: options.color ? excelArgb(options.color) : "FF000000" }
  };
  cell.alignment = {
    vertical: "middle",
    horizontal: options.align || "left",
    wrapText: options.wrap !== false
  };
  if (options.border !== false) {
    const border = { style: options.borderStyle || STATEMENT_TABLE_EXCEL_BORDER.style, color: { argb: options.borderColor || STATEMENT_TABLE_EXCEL_BORDER.color.argb } };
    cell.border = { top: border, left: border, bottom: border, right: border };
  }
  if (options.fill) {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: excelArgb(options.fill) } };
  }
  if (options.numFmt) cell.numFmt = options.numFmt;
}

function kenfaBlankMergedCell(worksheet, range, options = {}) {
  kenfaMerge(worksheet, range);
  const [start, end] = range.split(":");
  kenfaSetCell(worksheet.getCell(start), options.value ?? "", options);
  const matchStart = start.match(/^([A-Z]+)(\d+)$/);
  const matchEnd = end.match(/^([A-Z]+)(\d+)$/);
  if (!matchStart || !matchEnd) return;
  const startCol = worksheet.getColumn(matchStart[1]).number;
  const endCol = worksheet.getColumn(matchEnd[1]).number;
  const startRow = Number(matchStart[2]);
  const endRow = Number(matchEnd[2]);
  for (let row = startRow; row <= endRow; row += 1) {
    for (let col = startCol; col <= endCol; col += 1) {
      worksheet.getCell(row, col).border = options.border === false ? undefined : statementExcelTableBorder();
    }
  }
}

function kenfaAddLogo(workbook, worksheet, anchor = {}) {
  try {
    const logoBuffer = KENFA_LOGO_BUFFER;
    if (!logoBuffer) return;
    const imageId = workbook.addImage({
      buffer: logoBuffer,
      extension: "png"
    });
    worksheet.addImage(imageId, {
      tl: { col: Number(anchor.col ?? 0.4), row: Number(anchor.row ?? 0.6) },
      ext: { width: Number(anchor.width || 205), height: Number(anchor.height || 74) },
      editAs: "oneCell"
    });
  } catch (error) {
    console.warn("Kenfa logo render failed", error.message);
  }
}

function kenfaFormatDateCn(date = "") {
  const match = textValue(date).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return textValue(date);
  return `${match[1]}.${match[2]}.${match[3]}`;
}

function kenfaFeeLabel(name = "") {
  // 肯发专用明细直接使用订单费用名称，避免把“香港停车费”等映射成“工厂停车费”。
  return textValue(name).trim() || "收费项目";
}

function kenfaFormulaNumber(value = 0) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? String(number) : "0";
}

function kenfaHkdConversionRemark(amount = 0, exchange = null) {
  const value = Number(amount || 0);
  const rate = Number(exchange?.rate || 0);
  if (!Number.isFinite(value) || !Number.isFinite(rate) || rate <= 0) return "";
  const converted = Number((value * rate).toFixed(2));
  return `HKD${kenfaFormulaNumber(value)}*${kenfaFormulaNumber(rate)}=${kenfaFormulaNumber(converted)}`;
}

function kenfaFeeRemark(fee = {}, exchange = null) {
  const originalRemark = exportFeeUserRemark(fee);
  const conversionRemark = normalizeFeeCurrency(fee.currency) === "HKD"
    ? kenfaHkdConversionRemark(fee.amount, exchange)
    : "";
  return [originalRemark, conversionRemark].filter(Boolean).join("；");
}

function kenfaDayWeight(dayOrders = []) {
  const weights = dayOrders.map((order) => textValue(order.weight).trim()).filter(Boolean);
  return weights.length ? weights.join("、") : 0;
}

function kenfaDailyFeeRows(dayOrders = [], exchange = null) {
  const rows = [];
  dayOrders.forEach((order) => {
    const feeRows = Array.isArray(order.fees) ? order.fees.filter(feeHasRecordedValue) : [];
    feeRows.forEach((fee) => {
      rows.push({
        name: kenfaFeeLabel(fee.name),
        remark: kenfaFeeRemark(fee, exchange),
        amount: Number(kenfaAmountToRmb(fee.amount, fee.currency, exchange).toFixed(2))
      });
    });
    if (!feeRows.length) {
      rows.push({
        name: order.businessType || "中港吨车费",
        remark: kenfaHkdConversionRemark(order.receivableHKD, exchange),
        amount: Number(kenfaOrderRmbAmount(order, exchange).toFixed(2))
      });
    }
  });
  return rows.filter((row) => Number(row.amount || 0) !== 0);
}

function kenfaMerge(worksheet, range) {
  try {
    worksheet.mergeCells(range);
  } catch {
    // Template-like merged cells can overlap when a future edit shifts rows; keep export alive.
  }
}

function kenfaApplyDailyLayout(worksheet) {
  [16.5, 11, 5.33, 11.16, 3.83, 11, 2.5, 7.66, 4.5, 4.16, 27.16, 24].forEach((width, index) => {
    worksheet.getColumn(index + 1).width = width;
  });
  [20, 34.5, 14.25, 15, 34.5, 45.75, 25.75, 60.75, 55.5, 42, 25.75, 42.75, 48, 30.75, 30, 41.25, 28.75, 25.75, 25.75, 23, 25.75].forEach((height, index) => {
    worksheet.getRow(index + 1).height = height;
  });
  worksheet.pageSetup = {
    paperSize: 9,
    orientation: "portrait",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    margins: { left: 0.35, right: 0.35, top: 0.35, bottom: 0.35, header: 0.1, footer: 0.1 }
  };
}

function addKenfaDailySheet(workbook, date, dayOrders, index, exchange = null) {
  const first = dayOrders[0] || {};
  const invoiceNo = kenfaInvoiceNo(date, index);
  const worksheet = workbook.addWorksheet(String(index + 1));
  kenfaApplyDailyLayout(worksheet);
  kenfaAddLogo(workbook, worksheet, { col: 0.25, row: 0.4, width: 205, height: 74 });
  ["A1:E3", "F1:K1", "F2:K2", "F3:K4", "A4:E4"].forEach((range) => kenfaMerge(worksheet, range));
  kenfaSetCell(worksheet.getCell("F1"), KENFA_COMPANY_NAME, { bold: true, size: 14, align: "left", border: false });
  kenfaSetCell(worksheet.getCell("F2"), KENFA_COMPANY_ADDRESS, { size: 11, border: false });
  kenfaSetCell(worksheet.getCell("F3"), KENFA_COMPANY_CONTACT, { size: 11, border: false });
  kenfaSetCell(worksheet.getCell("A4"), "", { border: false });

  kenfaBlankMergedCell(worksheet, "A5:K5", { value: "INVOICE", bold: true, size: 22, align: "center" });
  kenfaBlankMergedCell(worksheet, "A6:A6", { value: "货主：", bold: true, size: 11 });
  kenfaBlankMergedCell(worksheet, "B6:F6", { value: kenfaCargoOwner(dayOrders), bold: true, size: 11, align: "center" });
  kenfaBlankMergedCell(worksheet, "G6:I6", { value: "INV No.:", bold: true, size: 11, align: "right" });
  kenfaBlankMergedCell(worksheet, "J6:K6", { value: invoiceNo, color: "#ff0000", size: 11 });
  kenfaBlankMergedCell(worksheet, "B7:C7", { value: "" });
  kenfaBlankMergedCell(worksheet, "E7:G7", { value: "" });
  kenfaBlankMergedCell(worksheet, "H7:J7", { value: "运输時間:", bold: true, size: 11 });
  kenfaSetCell(worksheet.getCell("K7"), kenfaFormatDateCn(date), { size: 11 });
  kenfaSetCell(worksheet.getCell("A8"), "起運港：", { bold: true, size: 11 });
  kenfaBlankMergedCell(worksheet, "B8:C8", { value: kenfaPortOfDeparture(first), size: 11 });
  kenfaSetCell(worksheet.getCell("D8"), "目的港：", { bold: true, size: 11 });
  kenfaBlankMergedCell(worksheet, "E8:G8", { value: kenfaDestination(first), size: 11 });
  kenfaBlankMergedCell(worksheet, "H8:J8", { value: "交货车牌：", bold: true, size: 11 });
  kenfaSetCell(worksheet.getCell("K8"), first.plate || "", { size: 11 });
  kenfaSetCell(worksheet.getCell("A9"), "件數：", { bold: true, size: 11 });
  kenfaBlankMergedCell(worksheet, "B9:C9", { value: first.quantity || "", size: 11 });
  kenfaSetCell(worksheet.getCell("D9"), "重量(KG):", { bold: true, size: 11 });
  kenfaBlankMergedCell(worksheet, "E9:G9", { value: kenfaDayWeight(dayOrders), size: 11 });
  kenfaBlankMergedCell(worksheet, "H9:J9", { value: "汇率：", bold: true, size: 11 });
  kenfaSetCell(worksheet.getCell("K9"), exchange?.rate ? Number(exchange.rate) : "", { size: 11 });
  kenfaSetCell(worksheet.getCell("A10"), "车型：", { bold: true, size: 11 });
  kenfaBlankMergedCell(worksheet, "B10:C10", { value: first.tonnage || first.transportMode || "", bold: true, size: 11 });
  kenfaSetCell(worksheet.getCell("D10"), "板数：", { bold: true, size: 11 });
  kenfaBlankMergedCell(worksheet, "E10:G10", { value: first.quantity || "", size: 11 });
  kenfaBlankMergedCell(worksheet, "H10:J10", { value: "币制：", bold: true, size: 11 });
  kenfaSetCell(worksheet.getCell("K10"), "人民币/RMB", { size: 11 });

  kenfaBlankMergedCell(worksheet, "A11:B11", { value: "費用名称:", bold: true, align: "center", size: 11 });
  kenfaBlankMergedCell(worksheet, "C11:J11", { value: "备注：", bold: true, align: "center", size: 11 });
  kenfaSetCell(worksheet.getCell("K11"), "金额：", { bold: true, size: 11 });

  const firstDetailRow = 12;
  const feeRows = kenfaDailyFeeRows(dayOrders, exchange).slice(0, 12);
  const dailyTotal = feeRows.reduce((sum, fee) => sum + Number(fee.amount || 0), 0);
  feeRows.forEach((fee, rowIndex) => {
    const rowNumber = firstDetailRow + rowIndex;
    kenfaBlankMergedCell(worksheet, `A${rowNumber}:B${rowNumber}`, { value: fee.name, size: 11, align: "center" });
    kenfaBlankMergedCell(worksheet, `C${rowNumber}:J${rowNumber}`, { value: fee.remark, size: 10, align: "center" });
    kenfaSetCell(worksheet.getCell(`K${rowNumber}`), fee.amount, { size: 11, numFmt: "#,##0.00" });
    worksheet.getRow(rowNumber).height = [42.75, 48, 30.75, 30, 41.25][rowIndex] || 30;
  });

  const totalRow = firstDetailRow + Math.max(feeRows.length, 1);
  kenfaBlankMergedCell(worksheet, `A${totalRow}:J${totalRow}`, { value: "", size: 11 });
  kenfaSetCell(worksheet.getCell(`K${totalRow}`), {
    formula: `SUM(K${firstDetailRow}:K${totalRow - 1})`,
    result: dailyTotal
  }, { size: 11, numFmt: "#,##0.00" });
  kenfaBlankMergedCell(worksheet, `I${totalRow + 1}:K${totalRow + 1}`, { value: "制表：  廖木凤", bold: true, align: "center", size: 11, border: false });
  kenfaBlankMergedCell(worksheet, `A${totalRow + 2}:C${totalRow + 2}`, { value: "備註: ", bold: true, size: 11, border: false });
  kenfaBlankMergedCell(worksheet, `A${totalRow + 3}:K${totalRow + 3}`, { value: "INVOICE如有問題,煩請於三日內與本公司經辦人聯系更改.", bold: true, size: 11, border: false });

  return {
    sheetName: worksheet.name,
    invoiceNo,
    date,
    departure: kenfaPortOfDeparture(first),
    destination: kenfaDestination(first),
    totalCell: `'${worksheet.name}'!K${totalRow}`,
    total: dailyTotal
  };
}

async function renderKenfaStatementXlsxBuffer(orders, title = "客户对账单", exchangeInput = null) {
  const exchange = normalizeExportExchange(exchangeInput);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "汉业管理系统";
  workbook.created = new Date();
  workbook.calcProperties.fullCalcOnLoad = true;
  const groups = groupedKenfaOrders(orders);
  const dailySummaries = groups.map(([date, dayOrders], index) => addKenfaDailySheet(workbook, date, dayOrders, index, exchange));
  const summary = workbook.addWorksheet("总表");
  [6.16, 12.5, 15.66, 3.5, 7.66, 18.33, 14.66, 10.66, 20.66, 9, 14.16, 9].forEach((width, index) => {
    summary.getColumn(index + 1).width = width;
  });
  [17, 15, 15, 25.5, 42, 33.75, 17.25, 49.5].forEach((height, index) => {
    summary.getRow(index + 1).height = height;
  });
  summary.pageSetup = {
    paperSize: 9,
    orientation: "portrait",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    margins: { left: 0.35, right: 0.35, top: 0.35, bottom: 0.35, header: 0.1, footer: 0.1 }
  };
  const startDate = groups[0]?.[0] || "";
  const endDate = groups[groups.length - 1]?.[0] || "";
  const customer = kenfaCargoOwner(orders);
  kenfaAddLogo(workbook, summary, { col: 0.35, row: 0.55, width: 205, height: 74 });
  ["A1:D4", "E1:I1", "E2:I2", "E3:I3", "A5:I5", "B6:G6", "F7:I7"].forEach((range) => kenfaMerge(summary, range));
  kenfaSetCell(summary.getCell("E1"), KENFA_COMPANY_NAME, { bold: true, size: 14, border: false });
  kenfaSetCell(summary.getCell("E2"), KENFA_COMPANY_ADDRESS, { bold: true, size: 11, border: false });
  kenfaSetCell(summary.getCell("E3"), KENFA_COMPANY_CONTACT, { bold: true, size: 11, border: false });
  const titleMonth = endDate ? `${endDate.slice(0, 4)}年${Number(endDate.slice(5, 7))}月份结书` : "月份结书";
  kenfaSetCell(summary.getCell("A5"), titleMonth, { bold: true, size: 22, align: "center", border: false });
  kenfaSetCell(summary.getCell("A6"), "TO：", { bold: true, size: 12, border: false });
  kenfaSetCell(summary.getCell("B6"), customer, { bold: true, size: 11, align: "center", border: false });
  kenfaSetCell(summary.getCell("A7"), `对帐单号：KFJM${(endDate || todayInputValue()).replaceAll("-", "").slice(0, 6)}A`, { bold: true, size: 11, border: false });
  kenfaSetCell(summary.getCell("F7"), `${startDate || "全部"}-${endDate || "全部"}`, { size: 11, border: false });

  const headerRow = 8;
  const headers = [
    "序号",
    "发票日期",
    "起运地",
    "目的地",
    "",
    "",
    "发票编号",
    "",
    "总金额(人民币)"
  ];
  headers.forEach((value, index) => {
    kenfaSetCell(summary.getCell(headerRow, index + 1), value, { bold: true, align: "center", size: index === 8 ? 12 : 11 });
  });
  kenfaMerge(summary, `D${headerRow}:F${headerRow}`);
  kenfaMerge(summary, `G${headerRow}:H${headerRow}`);
  dailySummaries.forEach((item, index) => {
    const rowNumber = headerRow + 1 + index;
    summary.getRow(rowNumber).height = 18;
    kenfaSetCell(summary.getCell(rowNumber, 1), index + 1, { bold: true, align: "center", size: 11 });
    kenfaSetCell(summary.getCell(rowNumber, 2), item.date, { align: "center", size: 11 });
    kenfaSetCell(summary.getCell(rowNumber, 3), item.departure, { bold: true, align: "center", size: 11 });
    kenfaMerge(summary, `D${rowNumber}:F${rowNumber}`);
    kenfaSetCell(summary.getCell(rowNumber, 4), item.destination, { bold: true, align: "center", size: 11 });
    kenfaMerge(summary, `G${rowNumber}:H${rowNumber}`);
    kenfaSetCell(summary.getCell(rowNumber, 7), item.invoiceNo, { bold: true, align: "center", size: 11 });
    kenfaSetCell(summary.getCell(rowNumber, 9), {
      formula: item.totalCell,
      result: Number(item.total || 0)
    }, { align: "right", numFmt: "#,##0.00", size: 11, color: index === 10 ? "#ff0000" : "#000000" });
  });
  // 合计紧跟最后一笔明细，不再固定落到第 24 行，避免中间空一大截。
  const lastDetailRow = headerRow + dailySummaries.length;
  const totalRow = lastDetailRow > headerRow ? lastDetailRow + 1 : headerRow + 1;
  kenfaMerge(summary, `A${totalRow}:H${totalRow}`);
  kenfaSetCell(summary.getCell(totalRow, 1), "", { bold: true, align: "right" });
  const summaryTotal = dailySummaries.reduce((sum, item) => sum + Number(item.total || 0), 0);
  kenfaSetCell(summary.getCell(totalRow, 9), {
    formula: lastDetailRow > headerRow ? `SUM(I${headerRow + 1}:I${lastDetailRow})` : "0",
    result: summaryTotal
  }, { bold: true, align: "right", numFmt: "#,##0.00", size: 12 });
  const vatRow = totalRow + 1;
  kenfaMerge(summary, `A${vatRow}:H${vatRow}`);
  kenfaMerge(summary, `G${vatRow}:H${vatRow}`);
  kenfaSetCell(summary.getCell(vatRow, 7), "含6%增值税价格", { align: "center", size: 11, border: false });
  kenfaSetCell(summary.getCell(vatRow, 9), {
    formula: `I${totalRow}*1.06`,
    result: summaryTotal * 1.06
  }, { bold: true, align: "right", numFmt: "#,##0.00", size: 12, border: false });
  // 收款信息改由模板中心配置，肯发总表不再按币种强行追加。
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function renderOrdersExcelHtml(orders, title = "订单导出", templatePayload = null, exchange = null) {
  const template = normalizeExportTemplate(templatePayload);
  const isCustomerStatement = isCustomerStatementExportTitle(title);
  const isSupplierStatement = isSupplierStatementExportTitle(title);
  const exportOrders = isCustomerStatement ? await attachLinkedCustomsBusinessesToOrders(orders) : orders;
  const columns = exportColumnsForOrders(templatePayload, exportOrders, {
    includeChargeNoteColumn: isCustomerStatement,
    includeOperatingUnitColumn: isCustomerStatement,
    includeSixSheetNoColumn: isCustomerStatement,
    includeTripNoColumn: isCustomerStatement,
    includeLinkedCustomsColumns: isCustomerStatement,
    hideEmptyTemplateColumns: isCustomerStatement || isSupplierStatement,
    includeStatementRequiredColumns: isCustomerStatement || isSupplierStatement,
    groupCustomerStatementFeeColumns: isCustomerStatement
  });
  const context = {
    title,
    date: todayInputValue(),
    user: "高级管理员",
    page: 1,
    pages: 1
  };
  const headerItems = template
    ? (
      template.headerTextItems.length
        ? template.headerTextItems
        : [{ text: template.header || "{{title}}\n日期：{{date}}", color: template.headerTextColor, fontSize: template.headerFontSize }]
    )
    : [{ text: title }, { text: `导出时间：${todayInputValue()}    订单数：${exportOrders.length}` }];
  const footerItems = exportTemplateFooterItems(template, template?.footerTextColor);
  const headerHtml = headerItems
    .filter((item) => item?.text)
    .map((item) => `<div class="header-line" style="color:${htmlEscape(item.color || template?.headerTextColor || "#17233c")};font-size:${Number(item.fontSize || template?.headerFontSize || 14)}px;font-weight:${item.bold ? 700 : 400};text-align:${htmlEscape(item.align || "left")};width:${Math.max(80, Math.min(520, Number(item.width || 260)))}px;">${htmlEscape(templateText(item.text, context)).replaceAll("\n", "<br>")}</div>`)
    .join("");
  const logoWidth = template ? Math.max(48, Math.min(180, Number(template.logoWidth || 92))) : 92;
  const logoHeight = template ? Math.max(28, Math.min(120, Number(template.logoHeight || 56))) : 56;
  const logoFit = template?.logoFit === "cover" ? "cover" : "contain";
  const logoSource = template?.logo && dataUrlBuffer(template.logo)
    ? template.logo
    : (isCustomerStatement ? KENFA_LOGO_DATA_URL : "");
  const logoHtml = logoSource
    ? `<td class="header-logo-cell" style="width:${logoWidth + 16}px;"><img class="header-logo" src="${htmlEscape(logoSource)}" style="width:${logoWidth}px;height:${logoHeight}px;object-fit:${logoFit};" alt="logo"></td>`
    : "";
  const headerBlockHtml = logoHtml
    ? `<table class="header-layout"><tr>${logoHtml}<td class="header-text-cell">${headerHtml}</td></tr></table>`
    : headerHtml;
  const footerHtml = footerItems
    .filter((item) => item?.text)
    .map((item) => `<div class="footer-line" style="color:${htmlEscape(item.color || template?.footerTextColor || "#64748b")};font-size:${Number(item.fontSize || template?.footerFontSize || 9)}px;font-weight:${item.bold ? 700 : 400};text-align:${htmlEscape(item.align || "left")};width:${Math.max(80, Math.min(520, Number(item.width || 280)))}px;">${htmlEscape(templateText(item.text, context)).replaceAll("\n", "<br>")}</div>`)
    .join("");
  const headerBg = template?.tableHeaderBgColor || "#f1f5f9";
  const headerColor = template?.tableHeaderTextColor || "#1f2a44";
  const textColor = template?.tableTextColor || "#17233c";
  const borderColor = isCustomerStatement || isSupplierStatement ? STATEMENT_TABLE_BORDER_COLOR : template?.tableBorderColor || "#d9e3f2";
  const borderWidth = isCustomerStatement || isSupplierStatement ? `${STATEMENT_TABLE_BORDER_WIDTH}pt` : "1px";
  const tableFontSize = Number(template?.tableFontSize || 11);
  const tableFontWeight = template?.tableBold ? 700 : 400;
  const tableHeaderFontWeight = template?.tableHeaderBold === false ? 400 : 700;
  const tableAlign = template?.tableAlign || "left";
  const tablePixelWidth = columns.reduce((sum, column) => sum + Number(column.width || 76), 0);
  const tableWidthCss = template?.orientation === "fluid" ? `${Math.max(1, tablePixelWidth)}px` : "100%";
  const tableData = exportTableRowData(exportOrders, columns, exchange, {
    includeSettlementTotal: shouldIncludeSettlementTotal(title, exchange),
    includeAdvanceAddress: isCustomerStatement,
    includeVatRow: isCustomerStatement,
    excludeChargedFromTotals: isCustomerStatement
  });
  const rowsHtml = tableData.rows.map((rowData) => `
    <tr${rowData.kind === "total" || rowData.kind === "settlementTotal" || rowData.kind === "vatTotal" ? ' class="total-row"' : ""}>
      ${rowData.values.map((value, columnIndex) => `<td${(rowData.kind === "settlementTotal" || rowData.kind === "vatTotal") && columnIndex === rowData.labelIndex ? ' class="settlement-total-label"' : ""}>${htmlEscape(value)}</td>`).join("")}
    </tr>
  `).join("");
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: "Microsoft YaHei", Arial, sans-serif; color: ${textColor}; }
    .header { margin-bottom: 14px; }
    .header-layout { border-collapse: collapse; width: 100%; margin: 0 0 8px 0; }
    .header-layout td { border: 0; padding: 0; vertical-align: top; }
    .header-logo-cell { padding-top: 4px; }
    .header-logo { display: block; }
    .header-line { font-weight: 700; line-height: 1.45; margin: 2px 0; }
    .data-table { border-collapse: collapse; width: ${tableWidthCss}; font-size: ${tableFontSize}px; text-align: ${tableAlign}; }
    .data-table th { background: ${headerBg}; color: ${headerColor}; font-weight: ${tableHeaderFontWeight}; }
    .data-table th, .data-table td { border: ${borderWidth} solid ${borderColor}; padding: 6px 8px; line-height: 1.25; mso-number-format: "\\@"; vertical-align: top; }
    .data-table th { overflow-wrap: anywhere; white-space: normal; }
    .data-table td { overflow-wrap: normal; white-space: nowrap; }
    .data-table th span { display: block; }
    .data-table .table-header-currency { margin-top: 2px; color: ${headerColor}; font-size: 0.86em; }
    .data-table td { font-weight: ${tableFontWeight}; }
    .data-table .total-row td { background: ${headerBg}; font-weight: 700; }
    .data-table .settlement-total-label { background: #ffff00 !important; text-align: center; }
    .footer { margin-top: 14px; color: #64748b; }
  </style>
</head>
<body>
  <div class="header">${headerBlockHtml}</div>
  <table class="data-table">
    <thead><tr>${columns.map((column) => `<th style="font-weight:${exportColumnHeaderBold(column, template) ? 700 : 400};">${exportColumnHeaderHtml(column)}</th>`).join("")}</tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <div class="footer">${footerHtml}</div>
  </body>
</html>`;
}

const DRIVER_WAGE_TEMPLATE_FILE_URL = new URL("./assets/driver-wage-template.xlsx", import.meta.url);
const DRIVER_WAGE_TEMPLATE_MERGES = ["V81:Y82", "V75:X75", "P76:T76", "P77:T77", "K78:T78", "P80:U80", "V80:Y80", "U76:U78"];
const DRIVER_WAGE_TEMPLATE_HEADER_LABELS = {
  1: "序号",
  2: "时间",
  3: "客户",
  4: "装/卸",
  5: "进口/出口",
  6: "汽车器材",
  7: "油费",
  8: "香港坐车",
  9: "香港停车费",
  10: "存放叉车",
  11: "打的接车",
  12: "大陆停车费",
  13: "深圳湾停车费",
  14: "洗车/加油",
  15: "其它",
  16: "杂费合计HKD",
  17: "杂费合计RMB",
  18: "运费合计HKD",
  19: "司机",
  20: "加点费HKD",
  21: "备注"
};

function cloneExcelStyle(value) {
  return value ? JSON.parse(JSON.stringify(value)) : value;
}

function copyExcelCellStyle(targetCell, sourceCell) {
  targetCell.font = cloneExcelStyle(sourceCell.font);
  targetCell.alignment = cloneExcelStyle(sourceCell.alignment);
  targetCell.border = cloneExcelStyle(sourceCell.border);
  targetCell.fill = cloneExcelStyle(sourceCell.fill);
  targetCell.numFmt = sourceCell.numFmt;
  targetCell.protection = cloneExcelStyle(sourceCell.protection);
}

function copyExcelRowStyle(targetRow, sourceRow, columnCount = 25) {
  targetRow.height = sourceRow.height;
  for (let column = 1; column <= columnCount; column += 1) {
    copyExcelCellStyle(targetRow.getCell(column), sourceRow.getCell(column));
  }
}

function shiftA1RangeRows(range = "", offset = 0) {
  if (!offset) return range;
  return String(range || "").replace(/([A-Z]+)(\d+)/g, (_match, column, row) => `${column}${Number(row || 0) + Number(offset)}`);
}

function formatDriverWageNoteNumber(value = 0) {
  const number = Number(value || 0);
  if (!Number.isFinite(number)) return "0";
  const text = number.toFixed(2);
  return text.replace(/\.00$/, "").replace(/(\.\d)0$/, "$1").replace(/\.$/, "");
}

function sumNumericRowColumn(rows = [], columnIndex = 0) {
  return Number(rows.reduce((sum, row) => sum + Number(row?.[columnIndex] ?? 0), 0).toFixed(2));
}

function setDriverWageNumberFormat(cell, prefix = "") {
  if (!cell) return;
  const raw = cell.value;
  let number = null;
  if (raw && typeof raw === "object" && Object.prototype.hasOwnProperty.call(raw, "result")) {
    number = Number(raw.result);
  } else if (raw !== null && raw !== undefined && raw !== "") {
    number = Number(raw);
  } else {
    // 空单元格不要套小数格式，避免 Excel 显示成 "0."
    cell.numFmt = prefix ? `"${prefix} "#,##0` : "#,##0";
    return;
  }
  // 0 / 整数用 #,##0；只有真有小数时才用 #.##，避免 200. / 0.
  const isInteger = Number.isFinite(number) && Math.abs(number - Math.round(number)) < 1e-9;
  const pattern = (!Number.isFinite(number) || isInteger) ? "#,##0" : "#,##0.##";
  cell.numFmt = prefix ? `"${prefix} "${pattern}` : pattern;
}

function setDriverWageTextFormat(cell) {
  if (!cell) return;
  cell.numFmt = "@";
}

function normalizeDriverWageExportColumns(columns = []) {
  if (!Array.isArray(columns)) return [];
  return columns
    .map((column, index) => {
      if (!column || typeof column !== "object") return null;
      const key = String(column.key || `column-${index + 1}`).trim();
      const label = String(column.label || key).trim();
      const kind = String(column.kind || "").trim();
      if (!key || !label || !kind) return null;
      return {
        ...column,
        key,
        label,
        kind,
        currency: String(column.currency || "").trim().toUpperCase(),
        projectKey: String(column.projectKey || "").trim()
      };
    })
    .filter(Boolean);
}

function excelSumCellFormula(columnIndexes = [], rowNumber = 0) {
  const references = columnIndexes
    .map((columnIndex) => `${excelColumnLetter(Number(columnIndex) + 1)}${rowNumber}`)
    .filter(Boolean);
  return references.length ? `SUM(${references.join(",")})` : "0";
}

function excelSumColumnFormula(columnIndex = -1, startRow = 0, endRow = 0) {
  if (columnIndex < 0 || !startRow || !endRow || endRow < startRow) return "0";
  const column = excelColumnLetter(Number(columnIndex) + 1);
  return `SUM(${column}${startRow}:${column}${endRow})`;
}

function copyDriverWageWorksheetConfig(target, source) {
  target.pageSetup = {
    ...(source.pageSetup || {}),
    orientation: "landscape",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0
  };
  target.pageMargins = cloneExcelStyle(source.pageMargins) || {
    left: 0.3,
    right: 0.3,
    top: 0.5,
    bottom: 0.5,
    header: 0.2,
    footer: 0.2
  };
  target.views = cloneExcelStyle(source.views) || [];
  target.showGridLines = source.showGridLines;
  target.properties = cloneExcelStyle(source.properties) || {};
}

function driverWageDynamicCellStyle(cell, sourceCell, alignment = {}) {
  copyExcelCellStyle(cell, sourceCell);
  cell.font = {
    ...(cloneExcelStyle(cell.font) || {}),
    color: { argb: "FF000000" }
  };
  cell.alignment = {
    ...(cloneExcelStyle(sourceCell.alignment) || {}),
    ...alignment
  };
}

async function renderDynamicDriverWageSettlementXlsxBuffer(payload = {}, templateBuffer = null, columns = []) {
  if (!templateBuffer || !columns.length) {
    throw new Error("司机工资单动态列配置缺失");
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(templateBuffer);
  const sourceWorksheet = workbook.worksheets[0];
  if (!sourceWorksheet) {
    throw new Error("司机工资单模板无可用工作表");
  }

  const worksheet = workbook.addWorksheet("工资单");
  copyDriverWageWorksheetConfig(worksheet, sourceWorksheet);
  const sourceCells = {
    header: sourceWorksheet.getCell("H1"),
    headerIndex: sourceWorksheet.getCell("A1"),
    index: sourceWorksheet.getCell("A2"),
    date: sourceWorksheet.getCell("B2"),
    text: sourceWorksheet.getCell("C2"),
    route: sourceWorksheet.getCell("D2"),
    amount: sourceWorksheet.getCell("I2"),
    total: sourceWorksheet.getCell("P75"),
    driver: sourceWorksheet.getCell("S2"),
    remark: sourceWorksheet.getCell("U2"),
    footerLabel: sourceWorksheet.getCell("B76"),
    footerValue: sourceWorksheet.getCell("P76"),
    footerFormula: sourceWorksheet.getCell("K78")
  };

  const rawRows = Array.isArray(payload.rows) ? payload.rows : [];
  const rows = rawRows.map((row) => {
    const values = Array.isArray(row) ? [...row] : [];
    while (values.length < columns.length) values.push("");
    return values.slice(0, columns.length);
  });
  const lastColumn = Math.max(1, columns.length);
  const dataStartRow = 2;
  const dataEndRow = rows.length ? dataStartRow + rows.length - 1 : dataStartRow - 1;
  const summaryRow = Math.max(dataStartRow + 1, dataEndRow + 2);
  const footerRow1 = summaryRow + 2;
  const footerRow2 = footerRow1 + 1;
  const footerRow3 = footerRow2 + 1;
  const lastColumnLetter = excelColumnLetter(lastColumn);
  const dataEndReferenceRow = Math.max(dataEndRow, dataStartRow);

  const projectColumnIndexesByCurrency = new Map([
    ["HKD", []],
    ["RMB", []]
  ]);
  columns.forEach((column, index) => {
    if (column.kind === "project" && projectColumnIndexesByCurrency.has(column.currency)) {
      projectColumnIndexesByCurrency.get(column.currency).push(index);
    }
  });
  const freightColumnIndexes = {
    HKD: columns.findIndex((column) => column.kind === "freightTotal" && column.currency === "HKD"),
    RMB: columns.findIndex((column) => column.kind === "freightTotal" && column.currency === "RMB")
  };

  const rowValue = (values, index) => values[index] === "" || values[index] === null || values[index] === undefined
    ? null
    : values[index];
  const numericValue = (value) => {
    const number = Number(value || 0);
    return Number.isFinite(number) ? number : 0;
  };
  const rowMiscTotal = (values, currency) =>
    (projectColumnIndexesByCurrency.get(currency) || []).reduce((sum, index) => sum + numericValue(values[index]), 0);
  const rowFreightTotal = (values, currency) => {
    const index = freightColumnIndexes[currency];
    return index >= 0 ? numericValue(values[index]) : 0;
  };

  columns.forEach((column, index) => {
    worksheet.getColumn(index + 1).width = (() => {
      const values = rows.map((row) => rowValue(row, index)).filter((value) => value !== null);
      const baseWidth = column.kind === "remark"
        ? 34
        : column.key === "route"
          ? 28
          : column.key === "customer"
            ? 20
            : column.kind === "project"
              ? 13
              : column.kind === "date"
                ? 13
                : 11;
      return Math.max(baseWidth, Math.min(36, excelColumnWidthForExport(column, column.label, values)));
    })();
  });
  worksheet.getColumn(1).width = Math.max(13, Number(worksheet.getColumn(1).width || 0));

  columns.forEach((column, index) => {
    const cell = worksheet.getCell(1, index + 1);
    driverWageDynamicCellStyle(
      cell,
      column.kind === "index" ? sourceCells.headerIndex : sourceCells.header,
      {
        horizontal: "center",
        vertical: "middle",
        wrapText: true
      }
    );
    cell.font = {
      ...(cloneExcelStyle(cell.font) || {}),
      bold: true
    };
    cell.value = column.label;
    setDriverWageTextFormat(cell);
  });
  const headerLineCount = columns.reduce((max, column, index) => Math.max(
    max,
    excelCellLineCount(column.label, Number(worksheet.getColumn(index + 1).width || 12))
  ), 1);
  worksheet.getRow(1).height = Math.min(120, Math.max(42, headerLineCount * 18 + 12));

  const sourceCellForColumn = (column) => {
    if (column.kind === "index") return sourceCells.index;
    if (column.kind === "date") return sourceCells.date;
    if (column.kind === "project" || column.kind === "miscTotal" || column.kind === "freightTotal") {
      return sourceCells.amount;
    }
    if (column.kind === "driver") return sourceCells.driver;
    if (column.kind === "remark") return sourceCells.remark;
    return sourceCells.text;
  };
  const columnAlignment = (column) => {
    if (column.kind === "remark") return { horizontal: "left", vertical: "top", wrapText: true };
    if (column.kind === "project" || column.kind === "miscTotal" || column.kind === "freightTotal") {
      return { horizontal: "center", vertical: "middle", wrapText: false };
    }
    return { horizontal: "center", vertical: "middle", wrapText: column.key === "route" || column.kind === "driver" };
  };

  rows.forEach((values, rowIndex) => {
    const rowNumber = dataStartRow + rowIndex;
    const row = worksheet.getRow(rowNumber);
    row.height = Math.max(24, Math.min(72, excelRowHeightForText(
      values.find((value, index) => columns[index]?.kind === "remark") || "",
      10,
      Number(worksheet.getColumn(lastColumn).width || 12),
      24
    )));
    columns.forEach((column, columnIndex) => {
      const cell = row.getCell(columnIndex + 1);
      driverWageDynamicCellStyle(cell, sourceCellForColumn(column), columnAlignment(column));
      const incoming = rowValue(values, columnIndex);
      if (column.kind === "miscTotal") {
        const currency = column.currency === "RMB" ? "RMB" : "HKD";
        const formula = excelSumCellFormula(projectColumnIndexesByCurrency.get(currency) || [], rowNumber);
        cell.value = { formula, result: rowMiscTotal(values, currency) };
        setDriverWageNumberFormat(cell);
        return;
      }
      if (column.kind === "date" && incoming) {
        const dateText = incoming instanceof Date
          ? incoming.toISOString().slice(0, 10)
          : String(incoming).slice(0, 10);
        cell.value = /^\d{4}-\d{2}-\d{2}$/.test(dateText) ? dateText : incoming;
        setDriverWageTextFormat(cell);
        return;
      }
      cell.value = incoming;
      if (column.kind === "project" || column.kind === "freightTotal") {
        setDriverWageNumberFormat(cell);
      } else {
        setDriverWageTextFormat(cell);
      }
    });
  });

  const summaryRowObject = worksheet.getRow(summaryRow);
  summaryRowObject.height = 28;
  columns.forEach((column, index) => {
    const cell = summaryRowObject.getCell(index + 1);
    driverWageDynamicCellStyle(
      cell,
      column.kind === "index" ? sourceCells.total : sourceCells.total,
      {
        horizontal: "center",
        vertical: "middle",
        wrapText: true
      }
    );
    if (column.kind === "index") {
      cell.value = "合计";
      setDriverWageTextFormat(cell);
    } else if (column.kind === "project") {
      const formula = excelSumColumnFormula(index, dataStartRow, dataEndReferenceRow);
      const result = rows.reduce((sum, values) => sum + numericValue(values[index]), 0);
      cell.value = { formula, result };
      setDriverWageNumberFormat(cell);
    } else if (column.kind === "miscTotal") {
      const currency = column.currency === "RMB" ? "RMB" : "HKD";
      const formula = excelSumColumnFormula(index, dataStartRow, dataEndReferenceRow);
      const result = rows.reduce((sum, values) => sum + rowMiscTotal(values, currency), 0);
      cell.value = { formula, result };
      setDriverWageNumberFormat(cell);
    } else if (column.kind === "freightTotal") {
      const currency = column.currency === "RMB" ? "RMB" : "HKD";
      const formula = excelSumColumnFormula(index, dataStartRow, dataEndReferenceRow);
      const result = rows.reduce((sum, values) => sum + rowFreightTotal(values, currency), 0);
      cell.value = { formula, result };
      setDriverWageNumberFormat(cell);
    } else {
      cell.value = null;
      setDriverWageTextFormat(cell);
    }
  });

  const summaryValueReference = (kind, currency = "") => {
    const index = columns.findIndex((column) =>
      column.kind === kind && (!currency || column.currency === currency)
    );
    return index >= 0 ? `${excelColumnLetter(index + 1)}${summaryRow}` : "0";
  };
  const miscHKDTotal = rows.reduce((sum, values) => sum + rowMiscTotal(values, "HKD"), 0);
  const miscRMBTotal = rows.reduce((sum, values) => sum + rowMiscTotal(values, "RMB"), 0);
  const freightHKDTotal = rows.reduce((sum, values) => sum + rowFreightTotal(values, "HKD"), 0);
  const freightRMBTotal = rows.reduce((sum, values) => sum + rowFreightTotal(values, "RMB"), 0);
  const advanceIncludedInMisc = booleanFlag(payload.advanceIncludedInMisc, false);
  const advanceHKD = advanceIncludedInMisc
    ? 0
    : numericValue(payload.advanceHKD ?? payload.adjustmentsHKD);
  const advanceRMB = advanceIncludedInMisc ? 0 : numericValue(payload.advanceRMB);
  const exchangeRate = numericValue(payload.exchangeRate);
  const deductionsHKD = numericValue(payload.deductionsHKD);
  const parkingReimbursementHKD = numericValue(payload.parkingReimbursementHKD);
  const rmbProjectTotal = Number((miscRMBTotal + freightRMBTotal + advanceRMB).toFixed(2));
  const convertedRMB = exchangeRate
    ? Number((rmbProjectTotal / exchangeRate).toFixed(2))
    : 0;
  const payableTotal = Math.max(0, Number((freightHKDTotal + miscHKDTotal + advanceHKD + convertedRMB + parkingReimbursementHKD - deductionsHKD).toFixed(2)));
  const payableWithoutAdvance = Math.max(0, Number((
    freightHKDTotal
    + miscHKDTotal
    + (exchangeRate ? (miscRMBTotal + freightRMBTotal) / exchangeRate : 0)
    + parkingReimbursementHKD
    - deductionsHKD
  ).toFixed(2)));

  const clearFooterCell = (cell) => {
    cell.value = null;
    cell.fill = { type: "pattern", pattern: "none" };
    driverWageDynamicCellStyle(cell, sourceCells.footerValue, {
      vertical: "middle",
      horizontal: "left",
      wrapText: true
    });
    setDriverWageTextFormat(cell);
  };
  for (let rowNumber = footerRow1; rowNumber <= footerRow3; rowNumber += 1) {
    const footerRow = worksheet.getRow(rowNumber);
    footerRow.height = rowNumber === footerRow2 ? 42 : 24;
    for (let columnIndex = 1; columnIndex <= lastColumn; columnIndex += 1) {
      clearFooterCell(footerRow.getCell(columnIndex));
    }
  }
  worksheet.getCell(`A${footerRow1}`).value = "备注：";
  worksheet.getCell(`A${footerRow2}`).value = "应付金额：";
  worksheet.getCell(`A${footerRow3}`).value = "计算：";
  [footerRow1, footerRow2, footerRow3].forEach((rowNumber) => {
    const cell = worksheet.getCell(`A${rowNumber}`);
    driverWageDynamicCellStyle(cell, sourceCells.footerLabel, {
      horizontal: "right",
      vertical: "middle",
      wrapText: true
    });
    cell.font = {
      ...(cloneExcelStyle(cell.font) || {}),
      bold: true,
      color: { argb: "FF000000" }
    };
    setDriverWageTextFormat(cell);
  });

  const noteText = [String(payload.summaryNote || "").trim(), String(payload.paymentLabel || "").trim()]
    .filter(Boolean)
    .join(" · ") || "-";
  worksheet.mergeCells(`B${footerRow1}:${lastColumnLetter}${footerRow1}`);
  worksheet.getCell(`B${footerRow1}`).value = noteText;
  worksheet.getCell(`B${footerRow1}`).alignment = { horizontal: "left", vertical: "middle", wrapText: true };
  setDriverWageTextFormat(worksheet.getCell(`B${footerRow1}`));

  const payableFormula = [
    summaryValueReference("freightTotal", "HKD"),
    summaryValueReference("miscTotal", "HKD"),
    !exchangeRate || summaryValueReference("freightTotal", "RMB") === "0" ? "" : `${summaryValueReference("freightTotal", "RMB")}/${exchangeRate}`,
    !exchangeRate || summaryValueReference("miscTotal", "RMB") === "0" ? "" : `${summaryValueReference("miscTotal", "RMB")}/${exchangeRate}`,
    String(advanceHKD),
    advanceRMB && exchangeRate ? `${advanceRMB}/${exchangeRate}` : "",
    parkingReimbursementHKD ? `+${parkingReimbursementHKD}` : "",
    deductionsHKD ? `-${deductionsHKD}` : ""
  ].filter(Boolean).join("+") || "0";
  const payableCell = worksheet.getCell(`B${footerRow2}`);
  worksheet.mergeCells(`B${footerRow2}:${lastColumn >= 3 ? "C" : "B"}${footerRow2}`);
  payableCell.value = {
    formula: payableFormula,
    result: payableTotal
  };
  setDriverWageNumberFormat(payableCell, "HKD");
  payableCell.alignment = { horizontal: "center", vertical: "middle", wrapText: false };
  if (lastColumn >= 4) {
    worksheet.mergeCells(`D${footerRow2}:${lastColumnLetter}${footerRow2}`);
    const rmbCalculation = exchangeRate
      ? `人民币项目RMB ${formatDriverWageNoteNumber(rmbProjectTotal)} ÷ 汇率${formatDriverWageNoteNumber(exchangeRate)} = HKD ${formatDriverWageNoteNumber(convertedRMB)}`
      : `人民币项目RMB ${formatDriverWageNoteNumber(rmbProjectTotal)}（汇率无效，未折算）`;
    worksheet.getCell(`D${footerRow2}`).value = advanceIncludedInMisc
      ? `运费合计HKD ${formatDriverWageNoteNumber(freightHKDTotal)} + 杂费合计HKD ${formatDriverWageNoteNumber(miscHKDTotal)} + ${rmbCalculation}${parkingReimbursementHKD ? ` + 停车费报销HKD ${formatDriverWageNoteNumber(parkingReimbursementHKD)}` : ""} - 工资扣减HKD ${formatDriverWageNoteNumber(deductionsHKD)} = 应付HKD ${formatDriverWageNoteNumber(payableTotal)}`
      : `运费合计HKD ${formatDriverWageNoteNumber(freightHKDTotal)} + 杂费合计HKD ${formatDriverWageNoteNumber(miscHKDTotal)} + ${rmbCalculation} + 司机代垫HKD ${formatDriverWageNoteNumber(advanceHKD)}${parkingReimbursementHKD ? ` + 停车费报销HKD ${formatDriverWageNoteNumber(parkingReimbursementHKD)}` : ""} - 工资扣减HKD ${formatDriverWageNoteNumber(deductionsHKD)} = 应付HKD ${formatDriverWageNoteNumber(payableTotal)}；去除司机代垫后HKD ${formatDriverWageNoteNumber(payableWithoutAdvance)}`;
    worksheet.getCell(`D${footerRow2}`).alignment = { horizontal: "left", vertical: "middle", wrapText: true };
    setDriverWageTextFormat(worksheet.getCell(`D${footerRow2}`));
  }
  worksheet.mergeCells(`B${footerRow3}:${lastColumnLetter}${footerRow3}`);
  worksheet.getCell(`B${footerRow3}`).value = `杂费合计HKD ${formatDriverWageNoteNumber(miscHKDTotal)} + 杂费合计RMB ${formatDriverWageNoteNumber(miscRMBTotal)} + 运费合计HKD ${formatDriverWageNoteNumber(freightHKDTotal)}${freightRMBTotal ? ` + 运费合计RMB ${formatDriverWageNoteNumber(freightRMBTotal)}` : ""}`;
  worksheet.getCell(`B${footerRow3}`).alignment = { horizontal: "left", vertical: "middle", wrapText: true };
  setDriverWageTextFormat(worksheet.getCell(`B${footerRow3}`));

  worksheet.autoFilter = {
    from: "A1",
    to: `${lastColumnLetter}${dataEndReferenceRow}`
  };
  worksheet.views = [{ state: "frozen", ySplit: 1 }];
  worksheet.pageSetup.printTitlesRow = "1:1";
  workbook.calcProperties.fullCalcOnLoad = true;
  workbook.calcProperties.forceFullCalc = true;
  workbook.calcProperties.calcMode = "auto";
  workbook.removeWorksheet(sourceWorksheet.id);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function renderDriverWageSettlementXlsxBuffer(payload = {}) {
  const templateBuffer = DRIVER_WAGE_TEMPLATE_FILE_URL && fs.existsSync(DRIVER_WAGE_TEMPLATE_FILE_URL)
    ? fs.readFileSync(DRIVER_WAGE_TEMPLATE_FILE_URL)
    : null;
  if (!templateBuffer) {
    throw new Error("司机工资单模板缺失");
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(templateBuffer);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    throw new Error("司机工资单模板无可用工作表");
  }

  const dynamicColumns = normalizeDriverWageExportColumns(payload.columns);
  if (dynamicColumns.length >= 5) {
    return renderDynamicDriverWageSettlementXlsxBuffer(payload, templateBuffer, dynamicColumns);
  }

  const rawRows = Array.isArray(payload.rows) ? payload.rows : [];
  const rows = rawRows.map((row) => {
    const values = Array.isArray(row) ? [...row] : [];
    while (values.length < 22) values.push("");
    return values.slice(0, 22);
  });
  const extraRows = Math.max(0, rows.length - 73);
  if (extraRows > 0) {
    worksheet.spliceRows(75, 0, ...Array.from({ length: extraRows }, () => []));
    const styleSourceRow = worksheet.getRow(74);
    for (let rowNumber = 75; rowNumber < 75 + extraRows; rowNumber += 1) {
      copyExcelRowStyle(worksheet.getRow(rowNumber), styleSourceRow);
    }
  }

  const summaryRowNumber = 75 + extraRows;
  const footerRow1 = summaryRowNumber + 1;
  const footerRow2 = summaryRowNumber + 2;
  const footerRow3 = summaryRowNumber + 3;
  const footerHiddenStartRow = summaryRowNumber + 4;
  const footerHiddenEndRow = summaryRowNumber + 9;

  DRIVER_WAGE_TEMPLATE_MERGES.forEach((range) => {
    const targetRange = shiftA1RangeRows(range, extraRows);
    try {
      worksheet.unMergeCells(targetRange);
    } catch (error) {
      // Some templates may not expose the exact merged range after load/splice.
    }
  });
  for (let rowNumber = footerRow1; rowNumber <= footerHiddenEndRow; rowNumber += 1) {
    for (let column = 1; column <= 25; column += 1) {
      worksheet.getRow(rowNumber).getCell(column).value = null;
    }
  }

  worksheet.getColumn(19).hidden = false;
  for (const [index, label] of Object.entries(DRIVER_WAGE_TEMPLATE_HEADER_LABELS)) {
    worksheet.getCell(1, Number(index)).value = label;
  }
  worksheet.getRow(1).height = 28;
  worksheet.getRow(1).alignment = {
    vertical: "middle",
    horizontal: "center",
    wrapText: false
  };

  const clearCellVisualStyle = (cell) => {
    const nextFont = cloneExcelStyle(cell.font) || {};
    nextFont.color = { argb: "FF000000" };
    cell.font = nextFont;
    cell.fill = { type: "pattern", pattern: "none" };
  };

  for (let rowNumber = 1; rowNumber <= footerHiddenEndRow; rowNumber += 1) {
    for (let column = 1; column <= 25; column += 1) {
      clearCellVisualStyle(worksheet.getRow(rowNumber).getCell(column));
    }
  }

  for (let rowNumber = 2; rowNumber < summaryRowNumber; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    if (rowNumber <= rows.length + 1) continue;
    for (let column = 1; column <= 22; column += 1) {
      row.getCell(column).value = null;
    }
  }

  rows.forEach((values, index) => {
    const rowNumber = index + 2;
    const row = worksheet.getRow(rowNumber);
    row.height = row.height || 22.5;
    values.forEach((value, columnIndex) => {
      const cell = row.getCell(columnIndex + 1);
      if (columnIndex === 1 && value) {
        // Keep the business date as text so Excel/Node timezone conversion
        // cannot move it to the previous calendar day.
        const dateText = value instanceof Date
          ? value.toISOString().slice(0, 10)
          : String(value || "").slice(0, 10);
        cell.value = /^\d{4}-\d{2}-\d{2}$/.test(dateText) ? dateText : value;
        return;
      }
      cell.value = value === "" ? null : value;
    });
    [1, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 20].forEach((column) => {
      setDriverWageNumberFormat(row.getCell(column));
    });
  });

  const totalP = sumNumericRowColumn(rows, 15);
  const totalQ = sumNumericRowColumn(rows, 16);
  const totalR = sumNumericRowColumn(rows, 17);
  const totalT = sumNumericRowColumn(rows, 19);
  const advanceHKD = Number(payload.advanceHKD ?? payload.adjustmentsHKD ?? 0);
  const deductionsHKD = Number(payload.deductionsHKD || 0);
  const parkingReimbursementHKD = Number(payload.parkingReimbursementHKD || 0);
  const exchangeRate = Number(payload.exchangeRate ?? 0);
  const convertedRMB = exchangeRate ? Number((totalQ / exchangeRate).toFixed(2)) : 0;
  const payableTotal = Math.max(0, Number((totalR + totalT + advanceHKD + convertedRMB + parkingReimbursementHKD - deductionsHKD).toFixed(2)));
  const payableWithoutAdvance = Math.max(0, Number((totalR + totalT + convertedRMB + parkingReimbursementHKD - deductionsHKD).toFixed(2)));
  const summaryNote = String(payload.summaryNote || `${rows.length}车骑师/口岸过车`).trim();
  const paymentLabel = String(payload.paymentLabel || "").trim();
  const payableFormulaText = `运费${formatDriverWageNoteNumber(totalR)} + 装卸过海加点${formatDriverWageNoteNumber(totalT)} + 司机代垫${formatDriverWageNoteNumber(advanceHKD)} + 杂费${formatDriverWageNoteNumber(convertedRMB)}${parkingReimbursementHKD ? ` + 停车费报销${formatDriverWageNoteNumber(parkingReimbursementHKD)}` : ""} - 工资扣减HKD${formatDriverWageNoteNumber(deductionsHKD)} = 应付HKD${formatDriverWageNoteNumber(payableTotal)}；去除系统代垫后HKD${formatDriverWageNoteNumber(payableWithoutAdvance)}`;

  worksheet.getCell(`P${summaryRowNumber}`).value = totalP;
  worksheet.getCell(`Q${summaryRowNumber}`).value = totalQ;
  worksheet.getCell(`R${summaryRowNumber}`).value = totalR;
  worksheet.getCell(`T${summaryRowNumber}`).value = totalT;
  worksheet.getCell(`V${summaryRowNumber}`).value = summaryNote;
  worksheet.getCell(`S${summaryRowNumber}`).value = null;
  [16, 17, 18, 20].forEach((column) => {
    setDriverWageNumberFormat(worksheet.getRow(summaryRowNumber).getCell(column));
  });

  worksheet.getRow(summaryRowNumber).height = worksheet.getRow(summaryRowNumber).height || 22.5;
  worksheet.getCell(`B${footerRow1}`).value = "备注：";
  worksheet.getCell(`P${footerRow1}`).value = summaryNote || "-";
  worksheet.getCell(`U${footerRow1}`).value = paymentLabel || "未付款";
  worksheet.getCell(`B${footerRow2}`).value = "应付金额：";
  worksheet.getCell(`P${footerRow2}`).value = `HKD ${formatDriverWageNoteNumber(payableTotal)}`;
  worksheet.getCell(`B${footerRow3}`).value = "计算：";
  worksheet.getCell(`K${footerRow3}`).value = payableFormulaText;

  [footerRow1, footerRow2, footerRow3].forEach((rowNumber, index) => {
    const row = worksheet.getRow(rowNumber);
    row.hidden = false;
    row.height = [22.5, 28, 22.5][index];
    [2, 11, 16, 17, 18, 20, 21].forEach((column) => {
      const cell = row.getCell(column);
      if (!cell) return;
      cell.font = { ...(cloneExcelStyle(cell.font) || {}), bold: column === 2 || column === 11, color: { argb: "FF000000" } };
      cell.alignment = { vertical: "middle", horizontal: column === 2 ? "right" : "left", wrapText: true };
    });
  });

  for (let rowNumber = footerHiddenStartRow; rowNumber <= footerHiddenEndRow; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    row.hidden = true;
    row.height = 0;
    for (let column = 1; column <= 25; column += 1) {
      row.getCell(column).value = null;
    }
  }

  for (let rowNumber = 1; rowNumber <= footerHiddenEndRow; rowNumber += 1) {
    for (let column = 1; column <= 25; column += 1) {
      const cell = worksheet.getRow(rowNumber).getCell(column);
      if (cell.value !== null && cell.value !== undefined) {
        cell.fill = { type: "pattern", pattern: "none" };
      }
    }
  }

  const columnWidths = {
    1: 5,
    2: 11.75,
    3: 22.375,
    4: 31,
    5: 11.125,
    6: 9.5,
    7: 8,
    8: 9.5,
    9: 11,
    10: 10,
    11: 9,
    12: 10.5,
    13: 11,
    14: 10,
    15: 8,
    16: 11,
    17: 11,
    18: 11,
    20: 11,
    21: 36
  };
  Object.entries(columnWidths).forEach(([index, width]) => {
    worksheet.getColumn(Number(index)).width = width;
  });

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

const ORDER_DEFAULT_SORT_SQL = `
      ORDER BY
        CASE WHEN COALESCE(NULLIF(plate, ''), NULLIF(supplier, '')) IS NULL THEN 1 ELSE 0 END,
        COALESCE(NULLIF(plate, ''), NULLIF(supplier, '')),
        order_date ASC,
        no ASC
    `;

async function loadExportOrders(orderNos = [], account = null) {
  const specialLookup = await loadSpecialCustomerOrderLookup();
  if (orderNos.length > 0) {
    const placeholders = orderNos.map(() => "?").join(",");
    const rows = await db.prepare(`
      SELECT * FROM orders
      WHERE deleted_at IS NULL AND no IN (${placeholders})
      ${ORDER_DEFAULT_SORT_SQL}
    `).all(...orderNos);
    const orderIndex = new Map(orderNos.map((no, index) => [no, index]));
    const visibleRows = await filterVisibleOrdersForAccount(rows.map(mapOrder), account, specialLookup);
    const hydrated = await attachTransportCustomerFeatureFlagsToOrders(await hydrateOrderFees(visibleRows));
    return hydrated.sort((a, b) => (orderIndex.get(a.no) ?? 0) - (orderIndex.get(b.no) ?? 0));
  }
  const rows = await db.prepare(`
    SELECT * FROM orders
    WHERE deleted_at IS NULL
    ${ORDER_DEFAULT_SORT_SQL}
  `).all();
  const visibleRows = await filterVisibleOrdersForAccount(rows.map(mapOrder), account, specialLookup);
  return attachTransportCustomerFeatureFlagsToOrders(await hydrateOrderFees(visibleRows));
}

function normalizeExportOrderFee(fee = {}) {
  if (!fee || typeof fee !== "object") return null;
  const amount = Number(fee.amount || 0);
  const name = String(fee.name || "").trim();
  if (!name && !amount) return null;
  return {
    name,
    currency: String(fee.currency || "港币").trim() || "港币",
    amount,
    quantity: fee.quantity ?? fee.qty ?? "",
    unitPrice: fee.unitPrice ?? fee.unit_price ?? fee.price ?? "",
    category: String(fee.category || "正常").trim() || "正常",
    feeItemId: String(fee.feeItemId || fee.fee_item_id || "").trim(),
    driverRole: String(fee.driverRole || fee.driver_role || "").trim(),
    driverName: String(fee.driverName || fee.driver_name || "").trim(),
    advanceAddress: String(fee.advanceAddress || fee.advance_address || "").trim(),
    note: String(fee.note || "").trim(),
    remark: String(fee.remark || "").trim()
  };
}

function normalizeExportBoolean(value = false) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function normalizeExportOrderSnapshot(order = {}) {
  const snapshot = {};
  Object.entries(order || {}).forEach(([key, value]) => {
    if (key === "fees") return;
    if (value === null || value === undefined) return;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      snapshot[key] = value;
    }
  });
  snapshot.dispatchNo = String(firstExportFieldValue(snapshot.dispatchNo, order.dispatchNo, order.dispatch_no));
  snapshot.no = String(firstExportFieldValue(snapshot.no, order.no, order.orderNo, order.order_no));
  snapshot.orderNo = String(firstExportFieldValue(snapshot.orderNo, order.orderNo, order.order_no, snapshot.no));
  snapshot.createdByName = String(snapshot.createdByName || order.createdByName || order.created_by_display_name || order.createdByUsername || order.created_by_username || "");
  snapshot.createdByUsername = String(snapshot.createdByUsername || order.createdByUsername || order.created_by_username || "");
  snapshot.customer = String(firstExportFieldValue(snapshot.customer, order.customer, order.customerName, order.customer_name));
  snapshot.customsDeclarationNos = normalizeOrderCustomsDeclarationNos(
    order.customsDeclarationNos ?? order.customs_declaration_nos ?? []
  );
  snapshot.customerCustomsDeclarationNoEnabled = normalizeExportBoolean(
    order.customerCustomsDeclarationNoEnabled
      ?? order.customer_customs_declaration_no_enabled
      ?? false
  );
  snapshot.businessType = String(snapshot.businessType || order.businessType || "");
  snapshot.port = normalizePortText(snapshot.port || order.port || "");
  snapshot.direction = String(snapshot.direction || order.direction || "");
  snapshot.tonnage = String(firstExportFieldValue(snapshot.tonnage, order.tonnage, order.tons));
  snapshot.currency = String(snapshot.currency || order.currency || "港币");
  snapshot.quantity = firstExportFieldValue(snapshot.quantity, order.quantity, order.pieces, order.pieceCount, order.piece_count);
  snapshot.weight = String(snapshot.weight || order.weight || "");
  snapshot.vehicleSource = String(snapshot.vehicleSource || order.vehicleSource || "");
  snapshot.plate = String(firstExportFieldValue(snapshot.plate, order.plate, order.vehiclePlate, order.vehicle_plate, order.carPlate, order.car_plate));
  snapshot.driver = String(snapshot.driver || order.driver || "");
  snapshot.hkDriver = String(snapshot.hkDriver || order.hkDriver || order.hk_driver || "");
  snapshot.mainlandDriver = String(snapshot.mainlandDriver || order.mainlandDriver || order.mainland_driver || "");
  snapshot.transportMode = String(snapshot.transportMode || order.transportMode || "");
  snapshot.supplier = String(snapshot.supplier || order.supplier || "");
  snapshot.linkedCustomsBusinessIds = orderLinkedCustomsBusinessIds({
    ...order,
    ...snapshot
  });
  snapshot.linkedCustomsBusinessId = snapshot.linkedCustomsBusinessIds[0] || "";
  snapshot.loading = String(snapshot.loading || order.loading || "");
  snapshot.unloading = String(snapshot.unloading || order.unloading || "");
  snapshot.date = String(firstExportFieldValue(snapshot.date, order.date, order.orderDate, order.order_date));
  snapshot.receivableHKD = Number(snapshot.receivableHKD ?? order.receivableHKD ?? 0);
  snapshot.receivableRMB = Number(snapshot.receivableRMB ?? order.receivableRMB ?? 0);
  snapshot.status = String(snapshot.status || order.status || "");
  snapshot.operatingUnit = String(snapshot.operatingUnit || order.operatingUnit || order.operating_unit || "");
  snapshot.newOld = normalizeOrderNewOld(snapshot.newOld || order.newOld || order.new_old || "");
  snapshot.specialCar = normalizeExportBoolean(snapshot.specialCar ?? order.specialCar ?? order.special_car);
  snapshot.customerOperatingUnitEnabled = normalizeExportBoolean(snapshot.customerOperatingUnitEnabled ?? order.customerOperatingUnitEnabled ?? order.customer_operating_unit_enabled);
  snapshot.customerNewOldEnabled = normalizeExportBoolean(snapshot.customerNewOldEnabled ?? order.customerNewOldEnabled ?? order.customer_new_old_enabled);
  snapshot.customerSpecialCarEnabled = normalizeExportBoolean(snapshot.customerSpecialCarEnabled ?? order.customerSpecialCarEnabled ?? order.customer_special_car_enabled);
  snapshot.customerVatRate = normalizeCustomerVatRate(snapshot.customerVatRate ?? order.customerVatRate ?? order.customer_vat_rate);
  snapshot.chargedAt = normalizeOrderChargedAt(snapshot.chargedAt || order.chargedAt || order.charged_at || "");
  snapshot.remark = String(snapshot.remark || order.remark || "");
  snapshot.tripNoEnabled = normalizeExportBoolean(snapshot.tripNoEnabled ?? order.tripNoEnabled ?? order.trip_no_enabled);
  snapshot.tripNo = String(snapshot.tripNo || order.tripNo || order.trip_no || "");
  snapshot.sixSheetEnabled = normalizeExportBoolean(snapshot.sixSheetEnabled ?? order.sixSheetEnabled ?? order.six_sheet_enabled);
  snapshot.sixSheetNo = String(snapshot.sixSheetNo || order.sixSheetNo || order.six_sheet_no || "");
  snapshot.fees = Array.isArray(order.fees)
    ? order.fees.map(normalizeExportOrderFee).filter(Boolean)
    : [];
  return snapshot;
}

async function loadExportOrdersFromRequest(body = {}, orderNos = [], account = null) {
  const snapshotOrders = Array.isArray(body.orders)
    ? body.orders.map(normalizeExportOrderSnapshot).filter((order) => order.no || order.dispatchNo || order.customer || order.supplier)
    : [];
  const specialLookup = await loadSpecialCustomerOrderLookup();
  const visibleSnapshotOrders = await filterVisibleOrdersForAccount(snapshotOrders, account, specialLookup);
  if (snapshotOrders.length > 0) {
    // Snapshots from older web clients may not contain the customer's VAT
    // rate. Refresh customer feature flags from the database before export so
    // a saved customer tax point is still reflected in the statement.
    return attachTransportCustomerFeatureFlagsToOrders(visibleSnapshotOrders);
  }
  return loadExportOrders(orderNos, account);
}

async function renderOrdersPdf(res, orders, title = "订单导出", templatePayload = null, filename = "", exchange = null, options = {}) {
  const template = normalizeExportTemplate(templatePayload);
  const isCustomerStatement = isCustomerStatementExportTitle(title);
  const isSupplierStatement = isSupplierStatementExportTitle(title);
  const tableBorderWidth = isCustomerStatement || isSupplierStatement ? STATEMENT_TABLE_BORDER_WIDTH : template?.tableBorderWidth ?? 1;
  const tableBorderColor = isCustomerStatement || isSupplierStatement ? STATEMENT_TABLE_BORDER_COLOR : template?.tableBorderColor;
  const exportOrders = isCustomerStatement ? await attachLinkedCustomsBusinessesToOrders(orders) : orders;
  const sourceColumns = exportColumnsForOrders(templatePayload, exportOrders, {
    includeChargeNoteColumn: isCustomerStatement,
    includeOperatingUnitColumn: isCustomerStatement,
    includeCustomerOrderAttributeColumns: isCustomerStatement,
    includeSixSheetNoColumn: isCustomerStatement,
    includeTripNoColumn: isCustomerStatement,
    includeLinkedCustomsColumns: isCustomerStatement,
    hideEmptyTemplateColumns: isCustomerStatement || isSupplierStatement,
    includeStatementRequiredColumns: isCustomerStatement || isSupplierStatement,
    statementCustomerName: options.statementCustomerName,
    groupCustomerStatementFeeColumns: isCustomerStatement
  });
  const tableWidth = sourceColumns.reduce((sum, column) => sum + Number(column.width || 76), 0);
  const fluidPageWidth = Math.max(842, Math.ceil(tableWidth + 48));
  const layout = template?.orientation === "portrait" ? "portrait" : "landscape";
  const doc = new PDFDocument({
    size: template?.orientation === "fluid" ? [fluidPageWidth, 595] : "A4",
    layout,
    margin: 24,
    bufferPages: true
  });
  const fontConfig = resolvePdfFontConfig();
  let fontUnavailable = false;
  function usePdfFont() {
    if (!fontConfig || fontUnavailable) return;
    try {
      if (fontConfig.family) doc.font(fontConfig.path, fontConfig.family);
      else doc.font(fontConfig.path);
    } catch (error) {
      fontUnavailable = true;
      console.warn(`PDF font unavailable: ${fontConfig.path}`, error.message);
    }
  }
  usePdfFont();
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename || `${title}-${todayInputValue()}.pdf`)}`);
  doc.pipe(res);

  const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const scale = template?.orientation === "fluid" ? 1 : Math.min(1, pageWidth / tableWidth);
  const columns = sourceColumns.map((column) => ({
    ...column,
    width: Number(column.width || 76) * scale,
    fontSize: Number(column.fontSize || template?.tableFontSize || 8)
  }));
  const startX = doc.page.margins.left;
  const tableHeaderHeight = Math.max(30, Number(template?.tableFontSize || 8) * 2.45 + 12);
  const headerHeight = template?.headerHeight || 58;
  const footerHeight = template?.footerHeight || 28;
  const footerFontSize = template?.footerFontSize || 8;
  const contextBase = {
    title,
    date: todayInputValue(),
    user: "高级管理员"
  };

  function measureFooterReserve() {
    if (!template?.footerTextItems?.length) return footerHeight;
    usePdfFont();
    const reserve = template.footerTextItems.reduce((max, item) => {
      doc.fontSize(Number(item.fontSize || footerFontSize));
      const textHeight = doc.heightOfString(templateText(item.text, { ...contextBase, page: 999, pages: 999 }), {
        width: pageWidth - Number(item.x || 0),
        lineGap: 2
      });
      return Math.max(max, pdfFooterItemY(item, template) + Math.ceil(textHeight) + 8);
    }, footerHeight);
    return Math.max(footerHeight, reserve);
  }

  const footerReserve = measureFooterReserve();

  function drawHeader() {
    if (template) {
      const logoBuffer = dataUrlBuffer(template.logo || (isCustomerStatement ? KENFA_LOGO_DATA_URL : ""));
      if (logoBuffer) {
        try {
          const logoWidth = Math.max(36, Math.min(180, Number(template.logoWidth || 92)));
          const logoHeight = Math.max(24, Math.min(120, Number(template.logoHeight || 56)));
          const logoBox = template.logoFit === "cover"
            ? { cover: [logoWidth, logoHeight] }
            : { fit: [logoWidth, logoHeight] };
          doc.image(logoBuffer, startX + template.logoX, doc.page.margins.top + template.logoY, logoBox);
          usePdfFont();
        } catch {
          // Ignore invalid image payloads so export still succeeds.
        }
      }
      if (template.headerTextItems.length) {
        template.headerTextItems.forEach((item) => {
          const fontSize = Number(item.fontSize || template.headerFontSize || 14);
          usePdfFont();
          doc.fontSize(fontSize).fillColor(item.color || template.headerTextColor || "#17233c");
          doc.text(
            templateText(item.text, contextBase),
            startX + Number(item.x || 0),
            doc.page.margins.top + Number(item.y || 0),
            {
              width: Math.min(Number(item.width || 260), pageWidth - Number(item.x || 0)),
              align: item.align || "left",
              lineGap: 2
            }
          );
        });
      } else {
        usePdfFont();
        doc.fontSize(template.headerFontSize).fillColor(template.headerTextColor || "#17233c").text(
          templateText(template.header || "{{title}}\n日期：{{date}}", contextBase),
          startX,
          doc.page.margins.top,
          { width: pageWidth }
        );
      }
    } else {
      usePdfFont();
      doc.fontSize(15).fillColor("#17233c").text(title, startX, 18, { continued: false });
      doc.fontSize(9).fillColor("#64748b").text(`导出时间：${todayInputValue()}    订单数：${exportOrders.length}`, startX, 38);
    }
    let x = startX;
    const y = doc.page.margins.top + headerHeight;
    doc.rect(startX, y, columns.reduce((sum, column) => sum + column.width, 0), tableHeaderHeight).fill(template?.tableHeaderBgColor || "#f1f5f9");
    usePdfFont();
    doc.fillColor(template?.tableHeaderTextColor || "#1f2a44").fontSize(template?.tableFontSize || 8);
    columns.forEach((column, columnIndex) => {
      doc.lineWidth(tableBorderWidth).rect(x, y, column.width, tableHeaderHeight).strokeColor(tableBorderColor || "#d9e3f2").stroke();
      const currency = exportColumnCurrencyLabel(column);
      const labelHeight = currency ? Math.max(9, tableHeaderHeight * 0.45) : tableHeaderHeight - 8;
      const headerBold = exportColumnHeaderBold(column, template);
      pdfTextWithWeight(doc, exportColumnBaseLabel(column), x + 3, y + (currency ? 5 : 8), {
        width: column.width - 6,
        height: labelHeight,
        align: template?.tableAlign || "left",
        lineGap: 1
      }, headerBold);
      if (currency) {
        doc.fontSize(Math.max(5, Number(template?.tableFontSize || 8) - 1));
        pdfTextWithWeight(doc, currency, x + 3, y + 5 + labelHeight, {
          width: column.width - 6,
          height: tableHeaderHeight - labelHeight - 6,
          align: template?.tableAlign || "left",
          lineGap: 1
        }, headerBold);
        doc.fontSize(template?.tableFontSize || 8);
      }
      x += column.width;
    });
    return y + tableHeaderHeight;
  }

  const includeSettlementTotal = shouldIncludeSettlementTotal(title, exchange);
  const { rows: pdfRows } = exportTableRowData(exportOrders, columns, exchange, {
    includeSettlementTotal,
    includeAdvanceAddress: isCustomerStatement,
    includeVatRow: isCustomerStatement,
    excludeChargedFromTotals: isCustomerStatement
  });
  let y = drawHeader();
  pdfRows.forEach((rowData) => {
    usePdfFont();
    const currentRowHeight = pdfRowHeightForValues(doc, rowData.values, columns, template);
    if (y + currentRowHeight > doc.page.height - doc.page.margins.bottom - footerReserve) {
      doc.addPage();
      y = drawHeader();
    }
    let x = startX;
    doc.fillColor(template?.tableTextColor || "#17233c");
    columns.forEach((column, columnIndex) => {
      usePdfFont();
      doc.fontSize(column.fontSize || template?.tableFontSize || 7.3);
      if (rowData.kind === "total" || rowData.kind === "settlementTotal" || rowData.kind === "vatTotal") {
        doc.rect(x, y, column.width, currentRowHeight).fill(template?.tableHeaderBgColor || "#f1f5f9");
        doc.fillColor(template?.tableTextColor || "#17233c");
      }
      if ((rowData.kind === "settlementTotal" || rowData.kind === "vatTotal") && columnIndex === rowData.labelIndex) {
        doc.rect(x, y, column.width, currentRowHeight).fill("#ffff00");
        doc.fillColor(template?.tableTextColor || "#17233c");
      }
      doc.lineWidth(tableBorderWidth).rect(x, y, column.width, currentRowHeight).strokeColor(tableBorderColor || "#e9eef6").stroke();
      const textOptions = {
        width: column.width - 6,
        align: template?.tableAlign || "left",
        lineGap: 1,
        height: currentRowHeight - 8
      };
      doc.text(textValue(rowData.values[columnIndex]), x + 3, y + 6, textOptions);
      x += column.width;
    });
    y += currentRowHeight;
  });

  const range = doc.bufferedPageRange();
  for (let index = range.start; index < range.start + range.count; index += 1) {
    doc.switchToPage(index);
    const page = index + 1 - range.start;
    if (template?.footerTextItems?.length) {
      template.footerTextItems.forEach((item) => {
        usePdfFont();
        doc.fontSize(Number(item.fontSize || footerFontSize)).fillColor(item.color || template.footerTextColor || "#64748b");
        doc.text(
          templateText(item.text, { ...contextBase, page, pages: range.count }),
          doc.page.margins.left + Number(item.x || 0),
          doc.page.height - doc.page.margins.bottom - footerReserve + pdfFooterItemY(item, template),
          {
            width: Math.min(Number(item.width || 280), pageWidth - Number(item.x || 0)),
            align: item.align || "left",
            lineGap: 2
          }
        );
      });
    } else {
      const footerText = `第 ${page} / ${range.count} 页`;
      usePdfFont();
      doc.fontSize(footerFontSize);
      const footerTextHeight = doc.heightOfString(footerText, {
        width: pageWidth,
        lineGap: 2
      });
      doc.fillColor("#64748b").text(
        footerText,
        doc.page.margins.left,
        doc.page.height - doc.page.margins.bottom - footerTextHeight,
        { align: "right", width: pageWidth, lineGap: 2 }
      );
    }
  }

  doc.end();
}

function normalizeOrderFeeAssigneeFields(fee = {}) {
  const driverName = userTextValue(fee.driverName ?? fee.driver_name);
  const role = userTextValue(fee.driverRole ?? fee.driver_role);
  const driverRole = [
    "香港司机",
    "大陆骑师",
    "跟随订单司机",
    "手动指定",
    "香港司机/大陆骑师",
    "香港司机 / 大陆骑师",
    "香港司机 + 大陆骑师接驳"
  ].includes(role)
    && (role !== "手动指定" || driverName) ? role : "";
  return { driverRole, driverName };
}

function mapOrderFee(row) {
  const quantity = Number(row.quantity || 0) > 0 ? Number(row.quantity) : 1;
  const costParts = normalizeOrderFeeCostParts(row.cost_parts_json);
  const costManual = Boolean(row.cost_manual);
  return {
    id: row.id,
    clientKey: userTextValue(row.client_key),
    category: userTextValue(row.category),
    name: canonicalExportFeeName(userTextValue(row.name)),
    quantity,
    unitPrice: row.unit_price || 0,
    unitPriceManual: Boolean(row.unit_price_manual),
    currency: userTextValue(row.currency),
    amount: row.amount,
    amountManual: Boolean(row.amount_manual),
    cost: row.cost == null ? null : Number(row.cost || 0),
    costCurrency: userTextValue(row.cost_currency || row.currency || "港币"),
    costHKD: row.cost_hkd == null ? null : Number(row.cost_hkd || 0),
    costRMB: row.cost_rmb == null ? null : Number(row.cost_rmb || 0),
    costParts,
    costManual,
    costSplitManual: costManual && (
      costParts.length > 0
      || (row.cost_hkd != null && row.cost_rmb != null)
    ),
    fxLinks: parseJsonObjectText(row.fx_links_json, {}),
    advanceAddress: userTextValue(row.advance_address),
    remark: userTextValue(row.remark),
    ...normalizeOrderFeeAssigneeFields(row)
  };
}

function mapAddressBook(row) {
  return {
    id: row.id,
    area: userTextValue(row.area),
    contact: userTextValue(row.contact),
    phone: userTextValue(row.phone),
    address: userMultilineTextValue(row.address),
    note: userTextValue(row.note),
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || ""
  };
}

function mapCustomerContact(row) {
  return {
    id: row.id,
    customerId: row.customer_id,
    name: userTextValue(row.name),
    gender: userTextValue(row.gender),
    title: userTextValue(row.title),
    mobile: userTextValue(row.mobile),
    phone: userTextValue(row.phone),
    area: userTextValue(row.area),
    address: userMultilineTextValue(row.address),
    fax: userTextValue(row.fax),
    email: userTextValue(row.email),
    wechat: userTextValue(row.wechat),
    qq: userTextValue(row.qq),
    remark: userTextValue(row.remark),
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || ""
  };
}

function normalizeAddressBookPayload(body) {
  return {
    area: userTextValue(body.area),
    contact: userTextValue(body.contact),
    phone: userTextValue(body.phone),
    address: userMultilineTextValue(body.address),
    note: userTextValue(body.note)
  };
}

function addressHistoryKey(value) {
  return String(value || "").replace(/\s+/g, "").toLowerCase();
}

function normalizeCustomerContactPayload(body, existing = null) {
  return {
    customerId: String(body.customerId || body.customer_id || existing?.customer_id || "").trim(),
    name: userTextValue(body.name || existing?.name),
    gender: userTextValue(body.gender || existing?.gender),
    title: userTextValue(body.title || existing?.title),
    mobile: userTextValue(body.mobile || existing?.mobile),
    phone: userTextValue(body.phone || existing?.phone),
    area: userTextValue(body.area || existing?.area),
    address: userMultilineTextValue(body.address || existing?.address),
    fax: userTextValue(body.fax || existing?.fax),
    email: userTextValue(body.email || existing?.email),
    wechat: userTextValue(body.wechat || existing?.wechat),
    qq: userTextValue(body.qq || existing?.qq),
    remark: userTextValue(body.remark || existing?.remark)
  };
}

function mapVehicle(row) {
  return {
    plate: normalizePlateText(row.plate),
    brand: userTextValue(row.brand),
    model: userTextValue(row.model),
    type: userTextValue(row.vehicle_type),
    purchaseDate: row.purchase_date,
    factoryDate: row.factory_date,
    mainlandReviewDate: row.mainland_review_date,
    hkReviewDate: row.hk_review_date,
    mainlandInsuranceDate: row.mainland_insurance_date,
    hkInsuranceDate: row.hk_insurance_date,
    insuranceReminder: userTextValue(row.insurance_reminder),
    maintenanceReminder: userTextValue(row.maintenance_reminder),
    maintenanceDueDate: userTextValue(row.maintenance_due_date),
    maintenanceDueKm: Number(row.maintenance_due_km || 0),
    status: userTextValue(row.status),
    monthlyCost: row.monthly_cost,
    note: userTextValue(row.note)
  };
}

function mapVehicleExpense(row) {
  const year = row.expense_year || String(row.start_date || row.expense_date || "").slice(0, 4) || "";
  const startDate = row.start_date || "";
  const endDate = row.end_date || "";
  const fuelLiters = Number(row.fuel_liters || 0);
  const fuelPricePerLiter = Number(row.fuel_price_per_liter || 0) || (fuelLiters > 0 && Number(row.amount || 0) > 0 ? Number((Number(row.amount || 0) / fuelLiters).toFixed(2)) : 0);
  const repairItems = normalizeVehicleRepairItems(row.repair_items_json);
  const fallbackRepairItems = row.expense_type === "repair" && repairItems.length === 0
    ? normalizeVehicleRepairItems([{
      content: userTextValue(row.name) || "维修费",
      quantity: 1,
      unit: "项",
      unitPrice: Number(row.amount || 0),
      amount: Number(row.amount || 0)
    }])
    : [];
  return {
    id: row.id,
    type: row.expense_type,
    name: row.expense_type === "annual" ? normalizeVehicleAnnualExpenseName(row.name) : userTextValue(row.name),
    fuelStation: userTextValue(row.fuel_station),
    fuelLiters,
    fuelPricePerLiter,
    odometerKm: Number(row.odometer_km || 0),
    isMaintenance: Boolean(row.is_maintenance),
    maintenanceNextDate: userTextValue(row.maintenance_next_date),
    maintenanceNextKm: Number(row.maintenance_next_km || 0),
    repairItems: repairItems.length ? repairItems : fallbackRepairItems,
    plate: normalizePlateText(row.plate),
    date: row.expense_date || "",
    year,
    startDate,
    endDate,
    paymentDate: row.payment_date || "",
    currency: userTextValue(row.currency || "人民币"),
    amount: Number(row.amount || 0),
    note: userTextValue(row.note),
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || ""
  };
}

function normalizeVehicleAnnualExpenseName(value = "") {
  const text = userTextValue(value);
  if (VEHICLE_ANNUAL_EXPENSE_NAME_ALIASES.has(text)) return VEHICLE_ANNUAL_EXPENSE_NAME_ALIASES.get(text);
  return VEHICLE_ANNUAL_EXPENSE_NAMES.has(text) ? text : "大陆保险";
}

function vehicleExpenseAnnualIsMonthBasedName(value = "") {
  return VEHICLE_ANNUAL_EXPENSE_MONTH_BASED_NAMES.has(normalizeVehicleAnnualExpenseName(value));
}

function vehicleExpenseAnnualValidityYears(value = "") {
  return VEHICLE_ANNUAL_EXPENSE_VALIDITY_YEARS.get(normalizeVehicleAnnualExpenseName(value)) || 1;
}

function vehicleAnnualExpenseReminderField(name = "") {
  return VEHICLE_ANNUAL_EXPENSE_REMINDER_FIELDS.get(normalizeVehicleAnnualExpenseName(name)) || "";
}

function vehicleAnnualExpenseReminderDate(row = {}) {
  return String(row.end_date || row.endDate || row.expense_date || row.date || "").trim();
}

async function syncVehicleAnnualExpenseReminderDates(plate) {
  const normalizedPlate = normalizePlateText(plate);
  if (!normalizedPlate) return null;
  const vehicle = await db.prepare("SELECT plate FROM vehicles WHERE plate = ? AND deleted_at IS NULL").get(normalizedPlate);
  if (!vehicle) return null;
  const rows = await db.prepare(`
    SELECT name, expense_date, start_date, end_date
    FROM vehicle_expenses
    WHERE deleted_at IS NULL
      AND expense_type = 'annual'
      AND plate = ?
    ORDER BY COALESCE(NULLIF(end_date, ''), NULLIF(start_date, ''), expense_date) DESC, id DESC
  `).all(normalizedPlate);
  const nextValues = {
    mainland_review_date: "",
    hk_review_date: "",
    mainland_insurance_date: "",
    hk_insurance_date: ""
  };
  rows.forEach((row) => {
    const field = vehicleAnnualExpenseReminderField(row.name);
    if (!field || nextValues[field]) return;
    nextValues[field] = vehicleAnnualExpenseReminderDate(row);
  });
  await db.prepare(`
    UPDATE vehicles
    SET mainland_review_date = ?,
        hk_review_date = ?,
        mainland_insurance_date = ?,
        hk_insurance_date = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE plate = ? AND deleted_at IS NULL
  `).run(
    nextValues.mainland_review_date,
    nextValues.hk_review_date,
    nextValues.mainland_insurance_date,
    nextValues.hk_insurance_date,
    normalizedPlate
  );
  return nextValues;
}

async function syncVehicleMaintenanceReminderDate(plate) {
  const normalizedPlate = normalizePlateText(plate);
  if (!normalizedPlate) return null;
  const vehicle = await db.prepare("SELECT plate FROM vehicles WHERE plate = ? AND deleted_at IS NULL").get(normalizedPlate);
  if (!vehicle) return null;
  const vehicleSupport = await vehicleMaintenanceReminderWriteColumnSupport();
  const maintenanceSupport = await vehicleExpenseMaintenanceColumnSupport();
  if (!maintenanceSupport.maintenanceNextDate && !maintenanceSupport.maintenanceNextKm) {
    return { maintenanceDueDate: "", maintenanceDueKm: 0 };
  }
  const selectMaintenanceNextDate = maintenanceSupport.maintenanceNextDate ? "maintenance_next_date" : "NULL AS maintenance_next_date";
  const selectMaintenanceNextKm = maintenanceSupport.maintenanceNextKm ? ", maintenance_next_km" : "";
  const maintenanceConditions = [];
  if (maintenanceSupport.maintenanceNextDate) {
    maintenanceConditions.push("COALESCE(NULLIF(maintenance_next_date, ''), '') <> ''");
  }
  if (maintenanceSupport.maintenanceNextKm) {
    maintenanceConditions.push("COALESCE(maintenance_next_km, 0) > 0");
  }
  const row = await db.prepare(`
    SELECT ${selectMaintenanceNextDate}${selectMaintenanceNextKm}
    FROM vehicle_expenses
    WHERE deleted_at IS NULL
      AND expense_type = 'repair'
      AND COALESCE(is_maintenance, false) = true
      AND (${maintenanceConditions.join(" OR ")})
      AND plate = ?
    ORDER BY COALESCE(NULLIF(expense_date, ''), created_at) DESC, id DESC
    LIMIT 1
  `).get(normalizedPlate);
  const maintenanceDueDate = String(row?.maintenance_next_date || "").trim();
  const maintenanceDueKm = maintenanceSupport.maintenanceNextKm ? Number(row?.maintenance_next_km || 0) : 0;
  if (!vehicleSupport.maintenanceDueDate && !vehicleSupport.maintenanceDueKm) {
    return { maintenanceDueDate, maintenanceDueKm };
  }
  const updateParts = [];
  const updateValues = [];
  if (vehicleSupport.maintenanceDueDate) {
    updateParts.push("maintenance_due_date = ?");
    updateValues.push(maintenanceDueDate);
  }
  if (vehicleSupport.maintenanceDueKm) {
    updateParts.push("maintenance_due_km = ?");
    updateValues.push(maintenanceDueKm);
  }
  updateParts.push("updated_at = CURRENT_TIMESTAMP");
  updateValues.push(normalizedPlate);
  await db.prepare(`
    UPDATE vehicles
    SET ${updateParts.join(",\n        ")}
    WHERE plate = ? AND deleted_at IS NULL
  `).run(...updateValues);
  return { maintenanceDueDate, maintenanceDueKm };
}

function normalizeVehicleExpenseCurrency(value = "") {
  const text = String(value || "").trim().toUpperCase();
  if (text === "HKD" || text === "港币") return "港币";
  return "人民币";
}

function vehicleRepairNumberField(value, decimals = 2) {
  const number = Number(value ?? 0);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Number(number.toFixed(decimals));
}

function normalizeVehicleRepairItems(value = []) {
  const source = Array.isArray(value) ? value : parseJsonArrayText(value);
  return source
    .map((item, index) => {
      const content = userTextValue(
        item?.content
        ?? item?.itemContent
        ?? item?.repairItemContent
        ?? item?.name
        ?? item?.item
        ?? ""
      );
      const quantity = vehicleRepairNumberField(item?.quantity ?? item?.qty, 3);
      const unit = userTextValue(item?.unit ?? "");
      let unitPrice = vehicleRepairNumberField(item?.unitPrice ?? item?.unit_price ?? item?.price);
      let amount = vehicleRepairNumberField(item?.amount ?? item?.total ?? item?.priceYuan ?? item?.price_yuan);
      if (!amount && quantity > 0 && unitPrice > 0) amount = vehicleRepairNumberField(quantity * unitPrice);
      if (!unitPrice && quantity > 0 && amount > 0) unitPrice = vehicleRepairNumberField(amount / quantity);
      return {
        content,
        quantity,
        unit,
        unitPrice,
        amount,
        sortOrder: Number.isFinite(Number(item?.sortOrder ?? item?.sort_order)) ? Number(item?.sortOrder ?? item?.sort_order) : index
      };
    })
    .filter((item) => item.content)
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .slice(0, 100);
}

function vehicleRepairItemsTotal(items = []) {
  return vehicleRepairNumberField(normalizeVehicleRepairItems(items).reduce((sum, item) => sum + Number(item.amount || 0), 0));
}

function vehicleRepairSummaryName(items = []) {
  const names = normalizeVehicleRepairItems(items)
    .map((item) => item.content)
    .filter(Boolean);
  if (names.length === 0) return "维修费";
  if (names.length <= 2) return names.join("、");
  return `${names.slice(0, 2).join("、")}等${names.length}项`;
}

function normalizeVehicleExpensePayload(body = {}, current = null) {
  const type = VEHICLE_EXPENSE_TYPES.has(String(body.type || body.expenseType || current?.expense_type || "fuel"))
    ? String(body.type || body.expenseType || current?.expense_type || "fuel")
    : "fuel";
  const rawName = userTextValue(body.name ?? current?.name ?? "");
  const currentYear = Number(current?.expense_year || String(current?.expense_date || "").slice(0, 4) || new Date().getFullYear());
  const yearValue = Number(body.year ?? body.expenseYear ?? current?.expense_year ?? currentYear);
  const year = Number.isInteger(yearValue) && yearValue >= 2000 && yearValue <= 2100 ? yearValue : currentYear || new Date().getFullYear();
  const rawDate = String(body.date || body.expenseDate || current?.expense_date || todayInputValue()).trim();
  const otherMonth = normalizePeriodMonthKey(rawDate || current?.expense_date || todayInputValue());
  const explicitStartDate = String(body.startDate || body.start_date || "").trim();
  const explicitEndDate = String(body.endDate || body.end_date || "").trim();
  const annualName = type === "annual" ? normalizeVehicleAnnualExpenseName(rawName || current?.name || "大陆保险") : "";
  const annualMonthBased = type === "annual" && vehicleExpenseAnnualIsMonthBasedName(annualName);
  const paymentDate = normalizeVehicleExpensePaymentDate(body.paymentDate ?? body.payment_date ?? current?.payment_date ?? "");
  let startDate = "";
  let endDate = "";
  if (type === "annual") {
    if (annualMonthBased) {
      const monthKey = normalizePeriodMonthKey(rawDate || explicitStartDate || current?.start_date || current?.expense_date || todayInputValue());
      startDate = monthStartInputValue(monthKey || explicitStartDate || current?.start_date || current?.expense_date || `${year}-01`);
      endDate = monthEndInputValue(startDate);
    } else {
      startDate = explicitStartDate || String(current?.start_date || "").trim() || `${year}-01-01`;
      endDate = explicitEndDate || String(current?.end_date || "").trim() || addInputYears(startDate, vehicleExpenseAnnualValidityYears(annualName));
    }
  }
  const startYear = Number(String(startDate || "").slice(0, 4));
  const annualYear = type === "annual" && Number.isInteger(startYear) && startYear >= 2000 && startYear <= 2100 ? startYear : year;
  const date = type === "annual"
    ? startDate || `${year}-01-01`
    : (type === "other" ? otherMonth : rawDate);
  const defaultNames = {
    fuel: "加油记录",
    repair: "维修费",
    annual: "大陆保险",
    other: ""
  };
  const amountRaw = Number(body.amount ?? current?.amount ?? 0);
  const repairItems = type === "repair"
    ? normalizeVehicleRepairItems(body.repairItems ?? body.repair_items ?? current?.repair_items_json ?? [])
    : [];
  const isMaintenance = type === "repair"
    ? booleanFlag(body.isMaintenance ?? body.is_maintenance ?? current?.is_maintenance ?? false)
    : false;
  const maintenanceNextDate = type === "repair" && isMaintenance
    ? String(body.maintenanceNextDate || body.maintenance_next_date || current?.maintenance_next_date || "").trim()
    : "";
  const rawOdometerKm = Number(body.odometerKm ?? body.odometer_km ?? current?.odometer_km ?? 0);
  const normalizedOdometerKm = Number.isFinite(rawOdometerKm) && rawOdometerKm > 0
    ? Number(rawOdometerKm.toFixed(2))
    : 0;
  const maintenanceNextKm = type === "repair" && isMaintenance
    ? vehicleRepairNumberField(body.maintenanceNextKm ?? body.maintenance_next_km ?? current?.maintenance_next_km ?? 0, 2)
    : 0;
  const repairFallbackItems = type === "repair" && repairItems.length === 0 && (rawName || Number(amountRaw || 0) > 0)
    ? normalizeVehicleRepairItems([{
      content: rawName || defaultNames.repair,
      quantity: 1,
      unit: "项",
      unitPrice: Number(amountRaw || 0),
      amount: Number(amountRaw || 0)
    }])
    : [];
  const normalizedRepairItems = repairItems.length ? repairItems : repairFallbackItems;
  const name = type === "annual"
    ? annualName
    : (type === "repair" ? vehicleRepairSummaryName(normalizedRepairItems) : (rawName || defaultNames[type]));
  const fuelLitersRaw = Number(body.fuelLiters ?? body.fuel_liters ?? current?.fuel_liters ?? 0);
  const derivedFuelPrice = fuelLitersRaw > 0 && Number(body.amount ?? current?.amount ?? 0) > 0
    ? Number((Number(body.amount ?? current?.amount ?? 0) / fuelLitersRaw).toFixed(2))
    : 0;
  const fuelPriceRaw = Number(body.fuelPricePerLiter ?? body.fuel_price_per_liter ?? current?.fuel_price_per_liter ?? derivedFuelPrice ?? 0);
  const normalizedFuelLiters = type === "fuel" && Number.isFinite(fuelLitersRaw) && fuelLitersRaw > 0 ? fuelLitersRaw : 0;
  const roundedFuelPrice = type === "fuel" ? Number(fuelPriceRaw.toFixed(2)) : 0;
  let normalizedAmount = Number.isFinite(amountRaw) ? amountRaw : 0;
  if (type === "fuel") {
    if (roundedFuelPrice > 0 && normalizedFuelLiters > 0) {
      normalizedAmount = normalizedFuelLiters * roundedFuelPrice;
    } else if (roundedFuelPrice > 0 && normalizedAmount > 0 && normalizedFuelLiters <= 0) {
      const litersFromAmount = normalizedAmount / roundedFuelPrice;
      return {
        type,
        name,
        fuelStation: userTextValue(body.fuelStation ?? body.fuel_station ?? current?.fuel_station ?? ""),
        fuelLiters: litersFromAmount,
        fuelPricePerLiter: roundedFuelPrice,
        odometerKm: normalizedOdometerKm,
        plate: normalizePlateText(body.plate ?? current?.plate ?? ""),
        date,
        year: type === "annual" ? annualYear : null,
        startDate,
        endDate,
        paymentDate,
        currency: normalizeVehicleExpenseCurrency(body.currency ?? current?.currency ?? "人民币"),
        amount: normalizedAmount,
        repairItems: [],
        repairItemsJson: "[]",
        isMaintenance: false,
        maintenanceNextDate: "",
        maintenanceNextKm: 0,
        note: userTextValue(body.note ?? current?.note ?? "")
      };
    }
    if (roundedFuelPrice > 0 && normalizedAmount > 0 && normalizedFuelLiters > 0) {
      normalizedAmount = normalizedFuelLiters * roundedFuelPrice;
    }
  }
  return {
    type,
    name,
    fuelStation: type === "fuel"
      ? userTextValue(body.fuelStation ?? body.fuel_station ?? current?.fuel_station ?? "")
      : "",
    fuelLiters: type === "fuel" ? normalizedFuelLiters : 0,
    fuelPricePerLiter: type === "fuel" ? roundedFuelPrice : 0,
    odometerKm: type === "fuel" || (type === "repair" && isMaintenance) ? normalizedOdometerKm : 0,
    plate: normalizePlateText(body.plate ?? current?.plate ?? ""),
    date,
    year: type === "annual" ? annualYear : null,
    startDate,
    endDate,
    paymentDate,
    currency: type === "repair" ? "人民币" : normalizeVehicleExpenseCurrency(body.currency ?? current?.currency ?? "人民币"),
    amount: type === "fuel"
      ? normalizedAmount
      : (type === "repair" ? vehicleRepairItemsTotal(normalizedRepairItems) : Number(body.amount ?? current?.amount ?? 0)),
    repairItems: normalizedRepairItems,
    repairItemsJson: type === "repair" ? JSON.stringify(normalizedRepairItems) : "[]",
    isMaintenance,
    maintenanceNextDate,
    maintenanceNextKm,
    note: userTextValue(body.note ?? current?.note ?? "")
  };
}

function vehicleExpenseCreateKey(item = {}) {
  return [
    item.type,
    item.plate,
    item.date,
    item.startDate,
    item.endDate,
    item.year ?? "",
    item.name,
    item.currency,
    Number(item.amount || 0).toFixed(3),
    Number(item.fuelLiters || 0).toFixed(3),
    Number(item.fuelPricePerLiter || 0).toFixed(3),
    Number(item.odometerKm || 0).toFixed(3),
    item.isMaintenance ? "1" : "0",
    item.maintenanceNextDate,
    Number(item.maintenanceNextKm || 0).toFixed(3),
    item.repairItemsJson || "[]",
    item.note
  ].map((value) => String(value ?? "")).join("\u001f");
}

async function lockVehicleExpenseCreation(item = {}) {
  await db.prepare("SELECT pg_advisory_xact_lock(?, hashtext(?))").get(VEHICLE_EXPENSE_CREATE_LOCK_NAMESPACE, vehicleExpenseCreateKey(item));
}

let vehicleExpenseHasMaintenanceNextKmColumnCache;
let vehicleExpenseHasMaintenanceNextDateColumnCache;
let vehicleExpenseHasPaymentDateColumnCache;

async function vehicleExpenseHasMaintenanceNextKmColumn() {
  if (vehicleExpenseHasMaintenanceNextKmColumnCache !== undefined) {
    return vehicleExpenseHasMaintenanceNextKmColumnCache;
  }
  try {
    const row = await db.prepare(`
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ?
        AND column_name = ?
      LIMIT 1
    `).get("vehicle_expenses", "maintenance_next_km");
    vehicleExpenseHasMaintenanceNextKmColumnCache = Boolean(row);
  } catch (error) {
    console.warn("Failed to inspect vehicle_expenses schema", error);
    vehicleExpenseHasMaintenanceNextKmColumnCache = false;
  }
  return vehicleExpenseHasMaintenanceNextKmColumnCache;
}

async function vehicleExpenseHasMaintenanceNextDateColumn() {
  if (vehicleExpenseHasMaintenanceNextDateColumnCache !== undefined) {
    return vehicleExpenseHasMaintenanceNextDateColumnCache;
  }
  try {
    const row = await db.prepare(`
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ?
        AND column_name = ?
      LIMIT 1
    `).get("vehicle_expenses", "maintenance_next_date");
    vehicleExpenseHasMaintenanceNextDateColumnCache = Boolean(row);
  } catch (error) {
    console.warn("Failed to inspect vehicle_expenses schema", error);
    vehicleExpenseHasMaintenanceNextDateColumnCache = false;
  }
  return vehicleExpenseHasMaintenanceNextDateColumnCache;
}

async function vehicleExpenseHasPaymentDateColumn() {
  if (vehicleExpenseHasPaymentDateColumnCache !== undefined) {
    return vehicleExpenseHasPaymentDateColumnCache;
  }
  try {
    const row = await db.prepare(`
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ?
        AND column_name = ?
      LIMIT 1
    `).get("vehicle_expenses", "payment_date");
    vehicleExpenseHasPaymentDateColumnCache = Boolean(row);
  } catch (error) {
    console.warn("Failed to inspect vehicle_expenses schema", error);
    vehicleExpenseHasPaymentDateColumnCache = false;
  }
  return vehicleExpenseHasPaymentDateColumnCache;
}

async function vehicleExpenseMaintenanceColumnSupport() {
  const [maintenanceNextDate, maintenanceNextKm, paymentDate] = await Promise.all([
    vehicleExpenseHasMaintenanceNextDateColumn(),
    vehicleExpenseHasMaintenanceNextKmColumn(),
    vehicleExpenseHasPaymentDateColumn()
  ]);
  return { maintenanceNextDate, maintenanceNextKm, paymentDate };
}

async function findRecentDuplicateVehicleExpense(item = {}, hasMaintenanceNextKm = true) {
  const maintenanceSupport = await vehicleExpenseMaintenanceColumnSupport();
  const conditions = [
    "deleted_at IS NULL",
    "expense_type = @type",
    "plate = @plate",
    "expense_date = @date",
    "COALESCE(start_date, '') = @startDate",
    "COALESCE(end_date, '') = @endDate",
    "expense_year IS NOT DISTINCT FROM @year",
    "COALESCE(name, '') = @name",
    "COALESCE(currency, '') = @currency",
    "ABS(COALESCE(amount, 0) - @amount) < 0.000001",
    "ABS(COALESCE(fuel_liters, 0) - @fuelLiters) < 0.000001",
    "ABS(COALESCE(fuel_price_per_liter, 0) - @fuelPricePerLiter) < 0.000001",
    "ABS(COALESCE(odometer_km, 0) - @odometerKm) < 0.000001",
    "COALESCE(is_maintenance, false) = @isMaintenance",
    "COALESCE(repair_items_json, '[]') = @repairItemsJson",
    "COALESCE(note, '') = @note",
    "COALESCE(NULLIF(created_at, ''), CURRENT_TIMESTAMP::text)::timestamptz >= CURRENT_TIMESTAMP - INTERVAL '30 seconds'"
  ];
  if (maintenanceSupport.maintenanceNextDate) {
    conditions.push("COALESCE(maintenance_next_date, '') = @maintenanceNextDate");
  }
  if (maintenanceSupport.maintenanceNextKm && hasMaintenanceNextKm) {
    conditions.push("ABS(COALESCE(maintenance_next_km, 0) - @maintenanceNextKm) < 0.000001");
  }
  return db.prepare(`
    SELECT *
    FROM vehicle_expenses
    WHERE ${conditions.join("\n      AND ")}
    ORDER BY id DESC
    LIMIT 1
  `).get(item);
}

function mapDriver(row) {
  return {
    id: row.id,
    type: userTextValue(row.type || "香港司机"),
    name: userTextValue(row.name),
    phone: userTextValue(row.phone),
    idNo: userTextValue(row.id_no),
    license: userTextValue(row.license),
    birthday: row.birthday,
    hireDate: row.hire_date,
    leaveDate: row.leave_date,
    employmentStatus: userTextValue(row.employment_status || "在职"),
    expireAt: row.expire_at,
    status: userTextValue(row.status),
    defaultWage: row.default_wage,
    note: userTextValue(row.note)
  };
}

const FEE_ITEM_CATEGORY_OPTIONS = ["正常", "代垫"];
const ORDER_FEE_CATEGORY_OPTIONS = ["正常", "代垫", "公司自费"];
const FEE_ITEM_COST_SOURCE_OPTIONS = ["供应商", "香港司机", "大陆骑师", "公司自费", "其他支出"];

function normalizeFeeItemCategory(value = "", fallback = "正常") {
  const category = userTextValue(value);
  return FEE_ITEM_CATEGORY_OPTIONS.includes(category) ? category : fallback;
}

function normalizeOrderFeeCategory(value = "", fallback = "正常") {
  const category = userTextValue(value);
  return ORDER_FEE_CATEGORY_OPTIONS.includes(category) ? category : fallback;
}

function normalizeFeeItemCostSourceToken(value = "") {
  const source = userTextValue(value);
  if (source === "司机") return "香港司机";
  if (source === "其他平台") return "大陆骑师";
  return source;
}

function normalizeFeeItemCostSources(value = "供应商") {
  let parsedValue = value;
  if (typeof parsedValue === "string" && parsedValue.trim().startsWith("[")) {
    try {
      parsedValue = JSON.parse(parsedValue);
    } catch {
      parsedValue = value;
    }
  }
  const rawValues = Array.isArray(parsedValue)
    ? parsedValue
    : String(parsedValue || "供应商")
      .replace(/，/g, ",")
      .replace(/、/g, ",")
      .split(",");
  const sources = rawValues
    .map(normalizeFeeItemCostSourceToken)
    .filter((source, index, list) => FEE_ITEM_COST_SOURCE_OPTIONS.includes(source) && list.indexOf(source) === index);
  return sources.length ? sources : ["供应商"];
}

function feeItemCostSourceText(value = "供应商") {
  return normalizeFeeItemCostSources(value).join(",");
}

function feeItemCategoryValue(category = "") {
  return normalizeFeeItemCategory(category);
}

function feeItemCostSourceValue(value = "供应商") {
  return feeItemCostSourceText(value);
}

function mapFeeItem(row) {
  const costSources = normalizeFeeItemCostSources(row.cost_source);
  return {
    id: row.id,
    category: feeItemCategoryValue(row.category),
    name: canonicalExportFeeName(userTextValue(row.name)),
    currency: userTextValue(row.currency),
    defaultAmount: row.default_amount,
    defaultDriverRole: userTextValue(row.default_driver_role),
    costSource: costSources.join(","),
    costSources,
    sortOrder: row.sort_order
  };
}

function mapFreightRate(row) {
  return {
    id: row.id,
    customerId: row.customer_id || "",
    customerName: userTextValue(row.customer_name),
    direction: userTextValue(row.direction),
    level1: userTextValue(row.level1 || row.city),
    level2: userTextValue(row.level2),
    level3: userTextValue(row.level3),
    city: userTextValue(row.city),
    tonnage: userTextValue(row.tonnage),
    rmbAmount: row.rmb_amount,
    hkdAmount: row.hkd_amount,
    sortOrder: row.sort_order,
    effectiveDate: row.effective_date || "1970-01-01",
    updatedAt: row.updated_at || ""
  };
}

function mapDriverWageRule(row) {
  let advanceFeeRates = {};
  try {
    advanceFeeRates = JSON.parse(row.advance_fee_rates || "{}") || {};
  } catch {
    advanceFeeRates = {};
  }
  return {
    id: row.id,
    driverId: row.driver_id,
    direction: userTextValue(row.direction),
    city: userTextValue(row.city),
    transportMode: normalizeTransportMode(row.transport_mode || "单司机") || "单司机",
    currency: userTextValue(row.currency),
    baseRMB: row.base_rmb,
    baseHKD: row.base_hkd,
    loadPerBoard: row.load_per_board,
    unloadPerBoard: row.unload_per_board,
    crossSeaFee: row.cross_sea_fee,
    addPointFee: row.add_point_fee,
    waitingPerHour: row.waiting_per_hour,
    advanceFeeRates,
    note: userTextValue(row.note)
  };
}

function normalizeCostCenterSource(value = "") {
  const source = normalizeFeeItemCostSourceToken(value);
  return FEE_ITEM_COST_SOURCE_OPTIONS.includes(source) ? source : "";
}

function normalizeCostCenterCurrency(value = "", fallback = "港币") {
  const text = String(value || "").trim().toUpperCase();
  if (text === "RMB" || text === "人民币") return "人民币";
  if (text === "HKD" || text === "港币") return "港币";
  return fallback === "人民币" ? "人民币" : "港币";
}

function normalizeCostCenterValue(value = 0, fallbackCurrency = "港币") {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const amount = Number(value.amount ?? value.value ?? value.cost ?? 0);
    return {
      amount: Number.isFinite(amount) && amount >= 0 ? amount : 0,
      currency: normalizeCostCenterCurrency(value.currency, fallbackCurrency)
    };
  }
  const amount = Number(value || 0);
  return {
    amount: Number.isFinite(amount) && amount >= 0 ? amount : 0,
    currency: normalizeCostCenterCurrency("", fallbackCurrency)
  };
}

function normalizeCostCenterValues(value = {}, fallbackCurrency = "港币") {
  let parsedValue = value;
  if (typeof parsedValue === "string") {
    try {
      parsedValue = JSON.parse(parsedValue || "{}") || {};
    } catch {
      parsedValue = {};
    }
  }
  return Object.fromEntries(
    Object.entries(parsedValue || {})
      .map(([key, amount]) => [String(key), normalizeCostCenterValue(amount, fallbackCurrency)])
      .filter(([key]) => key)
  );
}

function mapCostCenterRate(row) {
  const source = normalizeCostCenterSource(row.source);
  return {
    id: row.id,
    source,
    entityId: row.entity_id || "",
    entityName: userTextValue(row.entity_name),
    origin: userTextValue(row.origin),
    destination: userTextValue(row.destination),
    tonnage: userTextValue(row.tonnage || (source === "供应商" ? "3T" : "")),
    currency: userTextValue(row.currency || "港币"),
    costValues: normalizeCostCenterValues(row.cost_values, row.currency || "港币"),
    note: userTextValue(row.note),
    effectiveDate: row.effective_date || "1970-01-01",
    updatedAt: row.updated_at || row.created_at || ""
  };
}

function normalizePeriodMonthKey(value = "") {
  const matched = String(value || "").trim().match(/^(\d{4})-(\d{1,2})/);
  if (!matched) return "";
  const monthNumber = Number(matched[2]);
  if (!Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) return "";
  return `${matched[1]}-${String(monthNumber).padStart(2, "0")}`;
}

function statementCustomerExchangeRateCustomer(payload = {}) {
  const customerId = userTextValue(payload.customerId ?? payload.customer_id);
  const customerName = userTextValue(payload.customerName ?? payload.customer_name).replace(/\s+/g, " ");
  const normalizedName = customerName.toLowerCase();
  const customerKey = customerId ? `id:${customerId}` : (normalizedName ? `name:${normalizedName}` : "");
  return { customerKey, customerId, customerName };
}

const STATEMENT_CUSTOMER_EXCHANGE_RATE_SETTING_PREFIX = "statement_customer_exchange_rate:";

function statementCustomerExchangeRateSettingKey(periodMonth = "", customerKey = "") {
  const month = normalizePeriodMonthKey(periodMonth);
  const key = userTextValue(customerKey);
  return month && key ? `${STATEMENT_CUSTOMER_EXCHANGE_RATE_SETTING_PREFIX}${month}:${key}` : "";
}

function parseStatementCustomerExchangeRateSetting(row = {}) {
  let value;
  try {
    value = JSON.parse(String(row.value || ""));
  } catch {
    return null;
  }
  const periodMonth = normalizePeriodMonthKey(value.periodMonth ?? value.period_month);
  const customer = statementCustomerExchangeRateCustomer(value);
  const customerKey = userTextValue(value.customerKey ?? value.customer_key) || customer.customerKey;
  const rate = Number(value.rate);
  if (!periodMonth || !customerKey || !Number.isFinite(rate) || rate <= 0) return null;
  return {
    period_month: periodMonth,
    customer_key: customerKey,
    customer_id: customer.customerId,
    customer_name: customer.customerName,
    rate,
    created_at: String(value.createdAt ?? value.created_at ?? ""),
    updated_at: String(value.updatedAt ?? value.updated_at ?? value.createdAt ?? value.created_at ?? "")
  };
}

function statementCustomerExchangeRateRecordKey(row = {}) {
  return `${row.period_month || ""}\u0000${row.customer_key || ""}`;
}

async function loadStatementCustomerExchangeRateRows() {
  const prefix = STATEMENT_CUSTOMER_EXCHANGE_RATE_SETTING_PREFIX;
  const settings = await db.prepare(`
    SELECT key, value FROM app_settings
    WHERE LEFT(key, LENGTH(?)) = ?
  `).all(prefix, prefix);
  const rowsByKey = new Map();

  const relation = await db.prepare("SELECT to_regclass('statement_customer_exchange_rates') AS name").get();
  if (relation?.name) {
    const legacyRows = await db.prepare(`
      SELECT period_month, customer_key, customer_id, customer_name, rate, created_at, updated_at
      FROM statement_customer_exchange_rates
    `).all();
    legacyRows.forEach((row) => rowsByKey.set(statementCustomerExchangeRateRecordKey(row), row));
  }

  settings
    .map(parseStatementCustomerExchangeRateSetting)
    .filter(Boolean)
    .forEach((row) => rowsByKey.set(statementCustomerExchangeRateRecordKey(row), row));

  return Array.from(rowsByKey.values()).sort((left, right) =>
    right.period_month.localeCompare(left.period_month)
      || left.customer_name.localeCompare(right.customer_name, "zh-CN")
  );
}

function mapStatementCustomerExchangeRate(row = {}) {
  return {
    periodMonth: row.period_month || row.periodMonth || "",
    customerKey: row.customer_key || row.customerKey || "",
    customerId: row.customer_id || row.customerId || "",
    customerName: row.customer_name || row.customerName || "",
    rate: Number(row.rate || 0),
    updatedAt: row.updated_at || row.updatedAt || row.created_at || row.createdAt || ""
  };
}

function monthStartInputValue(value = "") {
  const monthKey = normalizePeriodMonthKey(value);
  return monthKey ? `${monthKey}-01` : "";
}

function monthEndInputValue(value = "") {
  const monthKey = normalizePeriodMonthKey(value);
  if (!monthKey) return "";
  const [year, month] = monthKey.split("-").map(Number);
  return dateInputFromDate(new Date(year, month, 0));
}

function normalizeVehicleExpensePaymentDate(value = "") {
  const text = String(value || "").trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

function normalizeVehicleProfitExchangeRate(value = VEHICLE_PROFIT_DEFAULT_EXCHANGE_RATE) {
  const rate = Number(value);
  return Number.isFinite(rate) && rate > 0 ? rate : VEHICLE_PROFIT_DEFAULT_EXCHANGE_RATE;
}

function mapVehicleProfitExchangeRate(row) {
  return {
    id: row.id,
    periodMonth: row.period_month || "",
    rate: normalizeVehicleProfitExchangeRate(row.rate),
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || row.created_at || ""
  };
}

function mapCompanyExpense(row) {
  return {
    id: row.id,
    entryType: row.entry_type || "expense",
    periodMonth: row.period_month || "",
    category: row.category || "",
    employeeName: row.employee_name || "",
    amount: Number(row.amount || 0),
    salaryStatus: normalizeCompanyExpenseSalaryStatus(row.salary_status),
    settledAt: row.settled_at || "",
    note: row.note || "",
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || row.created_at || ""
  };
}

const COMPANY_EXPENSE_SALARY_PENDING_STATUS = "工资待结算";
const COMPANY_EXPENSE_SALARY_SETTLED_STATUS = "已结算";

function normalizeCompanyExpenseSalaryStatus(value = "") {
  return String(value || "").trim() === COMPANY_EXPENSE_SALARY_SETTLED_STATUS
    ? COMPANY_EXPENSE_SALARY_SETTLED_STATUS
    : COMPANY_EXPENSE_SALARY_PENDING_STATUS;
}

function readCompanyExpensePayload(body = {}, current = null) {
  const entryType = String(body.entryType ?? body.entry_type ?? current?.entry_type ?? "expense").trim();
  return {
    entryType: entryType === "income" ? "income" : "expense",
    periodMonth: normalizePeriodMonthKey(body.periodMonth ?? body.period_month ?? body.month ?? current?.period_month ?? ""),
    category: userTextValue(body.category ?? current?.category ?? ""),
    employeeName: userTextValue(body.employeeName ?? body.employee_name ?? current?.employee_name ?? ""),
    amount: Number(body.amount ?? current?.amount ?? 0),
    salaryStatus: normalizeCompanyExpenseSalaryStatus(body.salaryStatus ?? body.salary_status ?? body.status ?? current?.salary_status ?? ""),
    settledAt: userTextValue(body.settledAt ?? body.settled_at ?? current?.settled_at ?? ""),
    note: userTextValue(body.note ?? current?.note ?? "")
  };
}

function companyExpenseRequiresEmployeeName(item = {}) {
  const entryType = String(item.entryType ?? item.entry_type ?? "").trim();
  return entryType === "expense" && String(item.category || "").trim() === "员工工资";
}

function normalizeCompanyExpenseForSave(item = {}) {
  const salaryStatus = normalizeCompanyExpenseSalaryStatus(item.salaryStatus);
  const isSalary = companyExpenseRequiresEmployeeName(item);
  return {
    ...item,
    salaryStatus: isSalary ? salaryStatus : COMPANY_EXPENSE_SALARY_PENDING_STATUS,
    settledAt: isSalary && salaryStatus === COMPANY_EXPENSE_SALARY_SETTLED_STATUS ? userTextValue(item.settledAt) : ""
  };
}

function companyExpenseWriteEntries(support = {}) {
  const entries = [
    ["entry_type", "entryType"],
    ["period_month", "periodMonth"],
    ["category", "category"],
    ["employee_name", "employeeName"],
    ["amount", "amount"]
  ];
  if (support.salaryStatus) entries.push(["salary_status", "salaryStatus"]);
  if (support.settledAt) entries.push(["settled_at", "settledAt"]);
  entries.push(["note", "note"]);
  return entries;
}

function validateCompanyExpensePayload(item = {}) {
  if (!item.periodMonth) return "请选择有效月份";
  if (!item.category) return "请填写项目名称";
  if (!Number.isFinite(item.amount) || item.amount <= 0) return "请填写大于 0 的金额";
  if (companyExpenseRequiresEmployeeName(item) && !String(item.employeeName || "").trim()) {
    return "请填写员工姓名";
  }
  if (
    companyExpenseRequiresEmployeeName(item)
    && item.salaryStatus === COMPANY_EXPENSE_SALARY_SETTLED_STATUS
    && !String(item.settledAt || "").trim()
  ) {
    return "请选择结算日期";
  }
  return "";
}

function readCostCenterRatePayload(body = {}, current = null) {
  const origin = userTextValue(body.origin ?? current?.origin ?? "");
  const destination = userTextValue(body.destination ?? current?.destination ?? "");
  const source = normalizeCostCenterSource(body.source ?? current?.source ?? "");
  const tonnage = userTextValue(body.tonnage ?? current?.tonnage ?? "") || (source === "供应商" ? "3T" : "");
  const fallbackEffectiveDate = current?.effective_date || todayInputValue();
  const entityName = userTextValue(body.entityName ?? body.entity_name ?? current?.entity_name ?? "")
    || [origin, destination].filter(Boolean).join(" - ")
    || source;
  return {
    source,
    entityId: String(body.entityId ?? body.entity_id ?? current?.entity_id ?? "").trim(),
    entityName,
    origin,
    destination,
    tonnage,
    currency: normalizeCostCenterCurrency(body.currency ?? current?.currency ?? "港币"),
    costValues: JSON.stringify(normalizeCostCenterValues(
      body.costValues ?? body.cost_values ?? current?.cost_values,
      body.currency ?? current?.currency ?? "港币"
    )),
    note: userTextValue(body.note ?? current?.note ?? ""),
    effectiveDate: normalizeEffectiveDate(
      body.effectiveDate ?? body.effective_date ?? body.modifiedDate ?? body.modified_date ?? current?.effective_date,
      fallbackEffectiveDate
    )
  };
}

function mapDriverAdjustment(row) {
  return {
    id: row.id,
    driverId: row.driver_id,
    date: row.date,
    type: row.type,
    currency: row.currency,
    amount: row.amount,
    status: row.status,
    settledAt: row.settled_at || "",
    note: row.note,
    createdAt: row.created_at
  };
}

const DRIVER_WAGE_SETTLEMENT_PENDING_STATUS = "未结算";
const DRIVER_WAGE_SETTLEMENT_SETTLED_STATUS = "已结算";

function normalizeDriverWageSettlementStatus(value = "") {
  return String(value || "").trim() === DRIVER_WAGE_SETTLEMENT_SETTLED_STATUS
    ? DRIVER_WAGE_SETTLEMENT_SETTLED_STATUS
    : DRIVER_WAGE_SETTLEMENT_PENDING_STATUS;
}

function normalizeOptionalDriverWageAmount(value = null) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const amount = Number(text);
  if (!Number.isFinite(amount)) return null;
  return Number(amount.toFixed(2));
}

function normalizeDriverWageFeeUnit(value = "") {
  const unit = String(value ?? "").trim();
  return unit.slice(0, 20) || "项";
}

function normalizeDriverWageFeeCurrency(value = "", legacyUnit = "") {
  const source = String(value || legacyUnit || "").trim().toUpperCase();
  if (source === "RMB" || source === "人民币") return "RMB";
  return "HKD";
}

function normalizeDriverWageParkingFeeTreatment(value = "", fallback = "reimbursement") {
  // Parking fees are always reimbursed. Legacy deduction values are migrated
  // on read and write so they cannot reduce the driver's pay.
  return "reimbursement";
}

const DRIVER_WAGE_SETTLEMENT_NOTE_META_MARKER = "\n[[hanye-driver-wage-meta:v1]]";

function unpackDriverWageSettlementNote(value = "") {
  const source = String(value ?? "");
  const markerIndex = source.lastIndexOf(DRIVER_WAGE_SETTLEMENT_NOTE_META_MARKER);
  if (markerIndex < 0) return { note: source, metadata: {} };
  try {
    const metadata = JSON.parse(source.slice(markerIndex + DRIVER_WAGE_SETTLEMENT_NOTE_META_MARKER.length));
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
      return { note: source, metadata: {} };
    }
    return { note: source.slice(0, markerIndex), metadata };
  } catch {
    return { note: source, metadata: {} };
  }
}

function packDriverWageSettlementNote(note = "", metadata = {}) {
  const userNote = unpackDriverWageSettlementNote(note).note;
  const entries = Object.entries(metadata).filter(([, value]) => value !== undefined);
  return entries.length
    ? `${userNote}${DRIVER_WAGE_SETTLEMENT_NOTE_META_MARKER}${JSON.stringify(Object.fromEntries(entries))}`
    : userNote;
}

function normalizeDriverWageSettlementWriteItem(item = {}, support = {}) {
  const currency = normalizeDriverWageFeeCurrency(item.adjustmentsCurrency, item.adjustmentsUnit);
  const hasExplicitRmb = item.adjustmentsRMB !== undefined && item.adjustmentsRMB !== null;
  const hasExplicitHkd = item.adjustmentsHKD !== undefined && item.adjustmentsHKD !== null;
  const legacyRmbOnly = currency === "RMB" && hasExplicitHkd && !hasExplicitRmb;
  const canonical = {
    ...item,
    // Keep the two currencies in their own columns. Older clients sent one
    // amount in adjustmentsHKD with adjustmentsCurrency=RMB; migrate that
    // shape to the dedicated RMB column while retaining both new fields.
    adjustmentsHKD: legacyRmbOnly
      ? item.adjustmentsHKD
      : item.adjustmentsHKD ?? (currency === "RMB" ? item.adjustmentsRMB : null),
    adjustmentsRMB: legacyRmbOnly
      ? item.adjustmentsHKD
      : (item.adjustmentsHKD == null && currency === "RMB" ? null : item.adjustmentsRMB ?? null),
    parkingFeeTreatment: normalizeDriverWageParkingFeeTreatment(item.parkingFeeTreatment, "reimbursement")
  };
  const metadata = { parkingFeeTreatment: canonical.parkingFeeTreatment };
  const compatibilityColumns = [
    ["adjustmentsHKD", "adjustmentsHKD"],
    ["adjustmentsRMB", "adjustmentsRMB"],
    ["adjustmentsUnit", "adjustmentsUnit"],
    ["adjustmentsCurrency", "adjustmentsCurrency"],
    ["plateFeeHKD", "plateFeeHKD"],
    ["plateFeeUnit", "plateFeeUnit"],
    ["plateFeeCurrency", "plateFeeCurrency"],
    ["socialSecurityFeeHKD", "socialSecurityFeeHKD"],
    ["socialSecurityFeeUnit", "socialSecurityFeeUnit"],
    ["socialSecurityFeeCurrency", "socialSecurityFeeCurrency"],
    ["parkingFeeHKD", "parkingFeeHKD"],
    ["parkingFeeUnit", "parkingFeeUnit"],
    ["parkingFeeCurrency", "parkingFeeCurrency"]
  ];
  compatibilityColumns.forEach(([supportKey, itemKey]) => {
    if (!support[supportKey] && canonical[itemKey] !== undefined) metadata[itemKey] = canonical[itemKey];
  });

  // Older production schemas only understand the two legacy amount columns.
  // Project RMB values back to that shape and store fields with no legacy
  // column in the existing note field instead of silently dropping them.
  const hasDualAdjustmentAmounts = hasExplicitHkd && hasExplicitRmb;
  const legacyAmounts = support.adjustmentsCurrency || hasDualAdjustmentAmounts ? canonical : {
    ...canonical,
    adjustmentsHKD: currency === "RMB" ? null : canonical.adjustmentsHKD,
    adjustmentsRMB: currency === "RMB" ? (item.adjustmentsHKD ?? item.adjustmentsRMB) : canonical.adjustmentsRMB
  };
  return { ...legacyAmounts, note: packDriverWageSettlementNote(item.note, metadata) };
}

function mapDriverWageSettlement(row) {
  const { note, metadata } = unpackDriverWageSettlementNote(row.note);
  const storedAdjustmentsHKD = row.adjustments_hkd ?? metadata.adjustmentsHKD ?? null;
  const storedAdjustmentsRMB = row.adjustments_rmb ?? metadata.adjustmentsRMB ?? null;
  const hasStoredCurrency = row.adjustments_currency != null || metadata.adjustmentsCurrency != null;
  const storedCurrency = normalizeDriverWageFeeCurrency(
    row.adjustments_currency ?? metadata.adjustmentsCurrency,
    row.adjustments_unit ?? metadata.adjustmentsUnit
  );
  const legacyRmbInHkdColumn = (storedAdjustmentsHKD != null
    && storedAdjustmentsRMB == null
    && storedCurrency === "RMB")
    || (!hasStoredCurrency && storedAdjustmentsHKD == null && storedAdjustmentsRMB != null);
  const legacyRmbWasUnlabelled = !hasStoredCurrency && storedAdjustmentsHKD == null && storedAdjustmentsRMB != null;
  const mappedAdjustmentsCurrency = legacyRmbInHkdColumn || legacyRmbWasUnlabelled ? "RMB" : storedCurrency;
  return {
    id: row.id,
    periodKey: row.period_key || "",
    driverId: row.driver_id,
    status: normalizeDriverWageSettlementStatus(row.status),
    settledAt: row.settled_at || "",
    adjustmentsHKD: legacyRmbWasUnlabelled ? storedAdjustmentsRMB : legacyRmbInHkdColumn ? null : storedAdjustmentsHKD,
    adjustmentsRMB: legacyRmbWasUnlabelled ? null : legacyRmbInHkdColumn ? storedAdjustmentsHKD : storedAdjustmentsRMB,
    adjustmentsUnit: normalizeDriverWageFeeUnit(row.adjustments_unit ?? metadata.adjustmentsUnit),
    adjustmentsCurrency: mappedAdjustmentsCurrency,
    plateFeeHKD: row.plate_fee_hkd ?? metadata.plateFeeHKD ?? null,
    plateFeeUnit: normalizeDriverWageFeeUnit(row.plate_fee_unit ?? metadata.plateFeeUnit),
    plateFeeCurrency: normalizeDriverWageFeeCurrency(row.plate_fee_currency ?? metadata.plateFeeCurrency, row.plate_fee_unit ?? metadata.plateFeeUnit),
    socialSecurityFeeHKD: row.social_security_fee_hkd ?? metadata.socialSecurityFeeHKD ?? null,
    socialSecurityFeeUnit: normalizeDriverWageFeeUnit(row.social_security_fee_unit ?? metadata.socialSecurityFeeUnit),
    socialSecurityFeeCurrency: normalizeDriverWageFeeCurrency(row.social_security_fee_currency ?? metadata.socialSecurityFeeCurrency, row.social_security_fee_unit ?? metadata.socialSecurityFeeUnit),
    parkingFeeHKD: row.parking_fee_hkd ?? metadata.parkingFeeHKD ?? null,
    parkingFeeUnit: normalizeDriverWageFeeUnit(row.parking_fee_unit ?? metadata.parkingFeeUnit),
    parkingFeeCurrency: normalizeDriverWageFeeCurrency(row.parking_fee_currency ?? metadata.parkingFeeCurrency, row.parking_fee_unit ?? metadata.parkingFeeUnit),
    parkingFeeTreatment: normalizeDriverWageParkingFeeTreatment(metadata.parkingFeeTreatment, "reimbursement"),
    advanceAt: row.advance_at || "",
    note: note || "",
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || row.created_at || ""
  };
}

function readDriverWageSettlementPayload(body = {}, current = null) {
  const noteValue = pickBody(body, "note", "remark", current?.note ?? "");
  const currentMetadata = unpackDriverWageSettlementNote(current?.note).metadata;
  const currentStoredCurrency = normalizeDriverWageFeeCurrency(
    current?.adjustments_currency ?? currentMetadata.adjustmentsCurrency,
    current?.adjustments_unit ?? currentMetadata.adjustmentsUnit
  );
  const currentHasStoredCurrency = current?.adjustments_currency != null || currentMetadata.adjustmentsCurrency != null;
  const currentAdjustmentsHKD = current?.adjustments_hkd ?? currentMetadata.adjustmentsHKD ?? null;
  const currentAdjustmentsRMB = current?.adjustments_rmb ?? currentMetadata.adjustmentsRMB ?? null;
  const currentLegacyRmbInHkdColumn = currentAdjustmentsHKD != null
    && currentAdjustmentsRMB == null
    && currentStoredCurrency === "RMB";
  const currentLegacyUnlabelledRmb = !currentHasStoredCurrency
    && currentAdjustmentsHKD == null
    && currentAdjustmentsRMB != null;
  return {
    periodKey: String(body.periodKey ?? body.period_key ?? current?.period_key ?? "").trim(),
    driverId: Number(body.driverId ?? body.driver_id ?? current?.driver_id ?? 0),
    status: normalizeDriverWageSettlementStatus(body.status ?? body.settlementStatus ?? body.settlement_status ?? current?.status ?? ""),
    settledAt: String(body.settledAt ?? body.settled_at ?? current?.settled_at ?? "").trim(),
    adjustmentsHKD: normalizeOptionalDriverWageAmount(pickBody(body, "adjustmentsHKD", "adjustments_hkd", currentLegacyUnlabelledRmb ? currentAdjustmentsRMB : currentLegacyRmbInHkdColumn ? null : currentAdjustmentsHKD)),
    adjustmentsRMB: normalizeOptionalDriverWageAmount(pickBody(body, "adjustmentsRMB", "adjustments_rmb", currentLegacyUnlabelledRmb ? null : currentLegacyRmbInHkdColumn ? currentAdjustmentsHKD : currentAdjustmentsRMB)),
    adjustmentsUnit: normalizeDriverWageFeeUnit(pickBody(body, "adjustmentsUnit", "adjustments_unit", current?.adjustments_unit ?? currentMetadata.adjustmentsUnit)),
    adjustmentsCurrency: normalizeDriverWageFeeCurrency(pickBody(body, "adjustmentsCurrency", "adjustments_currency", currentStoredCurrency), pickBody(body, "adjustmentsUnit", "adjustments_unit", current?.adjustments_unit ?? currentMetadata.adjustmentsUnit)),
    plateFeeHKD: normalizeOptionalDriverWageAmount(pickBody(body, "plateFeeHKD", "plate_fee_hkd", current?.plate_fee_hkd ?? currentMetadata.plateFeeHKD)),
    plateFeeUnit: normalizeDriverWageFeeUnit(pickBody(body, "plateFeeUnit", "plate_fee_unit", current?.plate_fee_unit ?? currentMetadata.plateFeeUnit)),
    plateFeeCurrency: normalizeDriverWageFeeCurrency(pickBody(body, "plateFeeCurrency", "plate_fee_currency", current?.plate_fee_currency ?? currentMetadata.plateFeeCurrency), pickBody(body, "plateFeeUnit", "plate_fee_unit", current?.plate_fee_unit ?? currentMetadata.plateFeeUnit)),
    socialSecurityFeeHKD: normalizeOptionalDriverWageAmount(pickBody(body, "socialSecurityFeeHKD", "social_security_fee_hkd", current?.social_security_fee_hkd ?? currentMetadata.socialSecurityFeeHKD)),
    socialSecurityFeeUnit: normalizeDriverWageFeeUnit(pickBody(body, "socialSecurityFeeUnit", "social_security_fee_unit", current?.social_security_fee_unit ?? currentMetadata.socialSecurityFeeUnit)),
    socialSecurityFeeCurrency: normalizeDriverWageFeeCurrency(pickBody(body, "socialSecurityFeeCurrency", "social_security_fee_currency", current?.social_security_fee_currency ?? currentMetadata.socialSecurityFeeCurrency), pickBody(body, "socialSecurityFeeUnit", "social_security_fee_unit", current?.social_security_fee_unit ?? currentMetadata.socialSecurityFeeUnit)),
    parkingFeeHKD: normalizeOptionalDriverWageAmount(pickBody(body, "parkingFeeHKD", "parking_fee_hkd", current?.parking_fee_hkd ?? currentMetadata.parkingFeeHKD)),
    parkingFeeUnit: normalizeDriverWageFeeUnit(pickBody(body, "parkingFeeUnit", "parking_fee_unit", current?.parking_fee_unit ?? currentMetadata.parkingFeeUnit)),
    parkingFeeCurrency: normalizeDriverWageFeeCurrency(pickBody(body, "parkingFeeCurrency", "parking_fee_currency", current?.parking_fee_currency ?? currentMetadata.parkingFeeCurrency), pickBody(body, "parkingFeeUnit", "parking_fee_unit", current?.parking_fee_unit ?? currentMetadata.parkingFeeUnit)),
    parkingFeeTreatment: normalizeDriverWageParkingFeeTreatment(
      pickBody(body, "parkingFeeTreatment", "parking_fee_treatment", currentMetadata.parkingFeeTreatment ?? "reimbursement"),
      "reimbursement"
    ),
    advanceAt: String(body.advanceAt ?? body.advance_at ?? current?.advance_at ?? "").trim(),
    note: noteValue === null || noteValue === undefined ? "" : String(noteValue).trim()
  };
}

function validateDriverWageSettlementPayload(item = {}) {
  if (!item.periodKey) return "请选择统计期间";
  if (!item.driverId) return "请选择司机";
  if (item.status === DRIVER_WAGE_SETTLEMENT_SETTLED_STATUS && !String(item.settledAt || "").trim()) {
    return "请选择结算时间";
  }
  return "";
}

function parseJsonArrayText(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeOrderFeeCostSplitPart(part = {}, index = 0) {
  const fallbackCurrency = index === 1 ? "人民币" : "港币";
  const rawAmount = Number(part.amount ?? part.sourceAmount ?? 0);
  return {
    role: userTextValue(part.role || (index === 0 ? "香港司机" : "大陆骑师")),
    driverName: userTextValue(part.driverName || part.driver_name),
    currency: normalizeCostCenterCurrency(part.currency || part.sourceCurrency || fallbackCurrency, fallbackCurrency),
    amount: Number.isFinite(rawAmount) && rawAmount >= 0 ? Number(rawAmount.toFixed(2)) : 0,
    matched: Boolean(part.matched)
  };
}

function normalizeOrderFeeCostParts(value = []) {
  const source = Array.isArray(value) ? value : parseJsonArrayText(value);
  return source.map((part, index) => normalizeOrderFeeCostSplitPart(part, index));
}

function mapDriverRouteAdjustRule(row) {
  const driverIds = parseJsonArrayText(row.driver_ids)
    .map((id) => Number(id))
    .filter((id) => Number.isFinite(id) && id > 0);
  const driverNames = parseJsonArrayText(row.driver_names)
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  return {
    id: row.id,
    sourceKey: row.source_key || "",
    customerName: row.customer_name || "",
    driverIds,
    driverNames,
    driverId: row.driver_id || "",
    driverName: row.driver_name || "",
    transportMode: normalizeTransportMode(row.transport_mode || ""),
    loading: row.loading || "",
    unloading: row.unloading || "",
    amountHKD: row.amount_hkd || 0,
    amountRMB: row.amount_rmb || 0,
    note: row.note || "",
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || ""
  };
}

function mapStatementDownload(row) {
  const type = normalizeStatementType(row.statement_type || "customer");
  const status = normalizeStatementDownloadStatus(row.status || "已导出", type);
  const paymentStatus = statementStatusIsSettled(status, type)
    ? statementFinalStatusForType(type)
    : normalizeStatementPaymentStatus(row.payment_status || "未收款", type);
  return {
    id: row.id,
    key: row.download_key || "",
    downloadKey: row.download_key || "",
    type,
    statementType: type,
    entityName: row.entity_name || "全部",
    start: row.start_date || "",
    end: row.end_date || "",
    periodKey: row.period_key || "",
    periodMode: row.period_mode || inferStatementPeriodMode(row.period_key || "") || inferStatementPeriodModeFromRange(row.start_date, row.end_date),
    status,
    paymentStatus,
    paymentDate: row.payment_date || "",
    amountHKD: Number(row.amount_hkd || 0),
    amountRMB: Number(row.amount_rmb || 0),
    recordCount: Number(row.record_count || 0),
    snapshotReady: Boolean(row.snapshot_ready),
    downloadedAt: row.downloaded_at || row.updated_at || row.created_at || "",
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || ""
  };
}

function mapCustomsBusiness(row) {
  const legacyInspectionFee = Number(row.inspection_fee || 0);
  const customFields = normalizeCustomsBusinessCustomFields([
    ...normalizeCustomsBusinessCustomFields(row.custom_fields),
    ...(legacyInspectionFee > 0 ? [{ name: "报检费", value: legacyInspectionFee }] : [])
  ]);
  const productionCertificateFee = Number(row.home_fee || 0);
  const computedTotal = userTextValue(row.direction) === "产证地"
    ? productionCertificateFee
    : Number(row.customs_fee || 0)
      + Number(row.page_fee || 0)
      + Number(row.manifest_fee || 0)
      + Number(row.check_fee || 0)
      + Number(row.verification_fee || 0)
      + Number(row.other_fee || 0)
      + customsBusinessCustomFieldsTotal(customFields);
  return {
    id: row.id,
    date: row.business_date || "",
    declarationNo: userTextValue(row.declaration_no),
    sixSheetNo: userTextValue(row.six_sheet_no),
    company: userTextValue(row.company),
    customsCustomerType: userTextValue(row.customs_customer_type),
    direction: userTextValue(row.direction),
    itemCount: Number(row.item_count || 0),
    pageCount: Number(row.page_count || 0),
    homeFee: productionCertificateFee,
    productionCertificateFee,
    customsFee: Number(row.customs_fee || 0),
    pageFee: Number(row.page_fee || 0),
    manifestFee: Number(row.manifest_fee || 0),
    inspectionFee: 0,
    checkFee: Number(row.check_fee || 0),
    verificationFee: Number(row.verification_fee || 0),
    otherFee: Number(row.other_fee || 0),
    customFields,
    total: computedTotal,
    remark: userTextValue(row.remark),
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || "",
    deletedAt: row.deleted_at || ""
  };
}

function mapOtherBusiness(row) {
  return {
    id: row.id,
    date: row.business_date || "",
    title: userTextValue(row.title),
    customer: userTextValue(row.customer),
    cost: Number(row.cost || 0),
    income: Number(row.income || 0),
    customFields: normalizeOtherBusinessCustomFields(row.custom_fields),
    totalCost: Number(row.total_cost || 0),
    totalIncome: Number(row.total_income || 0),
    profit: Number(row.profit || 0),
    remark: userTextValue(row.remark),
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || "",
    deletedAt: row.deleted_at || ""
  };
}

function normalizeCustomsBusinessDate(value) {
  const text = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : todayInputValue();
}

function normalizeCustomsMonth(value) {
  const text = String(value || "").trim();
  return /^\d{4}-\d{2}$/.test(text) ? text : todayInputValue().slice(0, 7);
}

function normalizeCustomsYear(value) {
  const text = String(value || "").trim().slice(0, 4);
  return /^\d{4}$/.test(text) ? text : todayInputValue().slice(0, 4);
}

function nextMonthValue(month) {
  const [year, monthIndex] = normalizeCustomsMonth(month).split("-").map(Number);
  const next = new Date(year, monthIndex, 1);
  return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}`;
}

function dateInputFromDate(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function parseInputDate(value) {
  const text = String(value || "").trim();
  const matched = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!matched) return null;
  const date = new Date(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3]));
  return dateInputFromDate(date) === text ? date : null;
}

function addInputDays(value, days) {
  const date = parseInputDate(value) || parseInputDate(todayInputValue()) || new Date();
  date.setDate(date.getDate() + Number(days || 0));
  return dateInputFromDate(date);
}

function addInputYears(value, years) {
  const date = parseInputDate(value) || parseInputDate(todayInputValue()) || new Date();
  date.setFullYear(date.getFullYear() + Number(years || 0));
  return dateInputFromDate(date);
}

const EXPIRY_REMINDER_WINDOW_DAYS = 30;
const VEHICLE_EXPIRY_REMINDER_FIELDS = [
  { field: "mainland_review_date", camelField: "mainlandReviewDate", label: "中检年审(行驶证)", type: "mainlandReview" },
  { field: "hk_review_date", camelField: "hkReviewDate", label: "香港年审", type: "hkReview" },
  { field: "mainland_insurance_date", camelField: "mainlandInsuranceDate", label: "大陆保险", type: "mainlandInsurance" },
  { field: "hk_insurance_date", camelField: "hkInsuranceDate", label: "香港保险", type: "hkInsurance" },
  { field: "maintenance_due_date", camelField: "maintenanceDueDate", label: "保养", type: "maintenance" }
];

function inputDateDaysUntil(value, referenceValue = todayInputValue()) {
  const target = parseInputDate(value);
  const reference = parseInputDate(referenceValue);
  if (!target || !reference) return null;
  const targetUtc = Date.UTC(target.getFullYear(), target.getMonth(), target.getDate());
  const referenceUtc = Date.UTC(reference.getFullYear(), reference.getMonth(), reference.getDate());
  return Math.ceil((targetUtc - referenceUtc) / 86400000);
}

function expiryReminderStatus(days) {
  if (days < 0) return "overdue";
  if (days === 0) return "today";
  return "upcoming";
}

function expiryReminderSeverity(days) {
  if (days <= 0 || days <= 7) return "danger";
  return "warning";
}

function expiryReminderStatusText(days) {
  if (days < 0) return "已过期";
  if (days === 0) return "今天到期";
  if (days <= 7) return "7天内到期";
  return "30天内到期";
}

function expiryReminderMessage(owner, itemLabel, days) {
  if (days < 0) return `${owner}${itemLabel}已过期${Math.abs(days)}天`;
  if (days === 0) return `${owner}${itemLabel}今天到期`;
  return `${owner}${itemLabel}到期还剩${days}天`;
}

function expiryReminderSortRank(days) {
  if (days < 0) return 0;
  if (days === 0) return 1;
  if (days <= 7) return 2;
  return 3;
}

function buildExpiryReminderRow(source = {}, options = {}) {
  const expireDate = String(options.expireDate || "").trim();
  const days = inputDateDaysUntil(expireDate, options.referenceDate);
  if (days === null || days > EXPIRY_REMINDER_WINDOW_DAYS) return null;
  const entityName = String(options.entityName || "").trim();
  const itemLabel = String(options.itemLabel || "").trim();
  const key = [
    options.entityType,
    options.entityId,
    options.field,
    expireDate
  ].map((part) => String(part || "").trim()).join(":");
  if (!entityName || !itemLabel || !key || key.includes("::")) return null;
  return {
    key,
    entityType: options.entityType,
    entityId: String(options.entityId || "").trim(),
    entityName,
    entityLabel: options.entityLabel || entityName,
    itemType: options.itemType || options.field,
    itemLabel,
    field: options.camelField || options.field,
    expireDate,
    days,
    status: expiryReminderStatus(days),
    statusText: expiryReminderStatusText(days),
    severity: expiryReminderSeverity(days),
    message: expiryReminderMessage(entityName, itemLabel, days),
    sourceStatus: source.status || "",
    sortRank: expiryReminderSortRank(days)
  };
}

function summarizeExpiryReminderRows(rows = []) {
  return rows.reduce((summary, row) => {
    summary.total += 1;
    if (!row.acknowledged) summary.unacknowledged += 1;
    if (row.entityType === "driver") summary.drivers += 1;
    if (row.entityType === "vehicle") summary.vehicles += 1;
    if (row.days < 0) summary.overdue += 1;
    if (row.days === 0) summary.dueToday += 1;
    if (row.days >= 0 && row.days <= 7) summary.dueIn7 += 1;
    if (row.days >= 0 && row.days <= EXPIRY_REMINDER_WINDOW_DAYS) summary.dueIn30 += 1;
    return summary;
  }, {
    total: 0,
    unacknowledged: 0,
    overdue: 0,
    dueToday: 0,
    dueIn7: 0,
    dueIn30: 0,
    drivers: 0,
    vehicles: 0
  });
}

async function loadExpiryReminderRowsForAccount(accountId) {
  const referenceDate = todayInputValue();
  const [vehicleRows, driverRows, ackRows] = await Promise.all([
    db.prepare("SELECT * FROM vehicles WHERE deleted_at IS NULL ORDER BY plate ASC").all(),
    db.prepare("SELECT * FROM drivers WHERE deleted_at IS NULL ORDER BY id ASC").all(),
    accountId
      ? db.prepare("SELECT reminder_key, acknowledged_at FROM reminder_acknowledgements WHERE account_id = ?").all(accountId)
      : Promise.resolve([])
  ]);
  const acknowledgementMap = new Map(
    ackRows.map((row) => [row.reminder_key, row.acknowledged_at || ""])
  );
  const rows = [];
  for (const vehicle of vehicleRows) {
    for (const config of VEHICLE_EXPIRY_REMINDER_FIELDS) {
      const row = buildExpiryReminderRow(vehicle, {
        referenceDate,
        entityType: "vehicle",
        entityId: vehicle.plate,
        entityName: vehicle.plate,
        entityLabel: "车辆",
        field: config.field,
        camelField: config.camelField,
        itemType: config.type,
        itemLabel: config.label,
        expireDate: vehicle[config.field]
      });
      if (row) rows.push(row);
    }
  }
  for (const driver of driverRows) {
    const row = buildExpiryReminderRow(driver, {
      referenceDate,
      entityType: "driver",
      entityId: driver.id,
      entityName: driver.name,
      entityLabel: driver.type || "司机",
      field: "expire_at",
      camelField: "expireAt",
      itemType: "driverCertificate",
      itemLabel: `${driver.type || "司机"}证件`,
      expireDate: driver.expire_at
    });
    if (row) rows.push(row);
  }
  rows.forEach((row) => {
    row.acknowledged = acknowledgementMap.has(row.key);
    row.acknowledgedAt = acknowledgementMap.get(row.key) || "";
  });
  rows.sort((left, right) =>
    left.sortRank - right.sortRank
    || left.days - right.days
    || left.entityType.localeCompare(right.entityType)
    || left.entityName.localeCompare(right.entityName, "zh-Hans-CN", { numeric: true, sensitivity: "base" })
    || left.itemLabel.localeCompare(right.itemLabel, "zh-Hans-CN", { numeric: true, sensitivity: "base" })
  );
  const summary = summarizeExpiryReminderRows(rows);
  return {
    rows,
    unacknowledgedRows: rows.filter((row) => !row.acknowledged),
    summary,
    today: referenceDate,
    windowDays: EXPIRY_REMINDER_WINDOW_DAYS
  };
}

function normalizeDispatchPlanDate(value, fallback = todayInputValue()) {
  const text = String(value || "").trim();
  return parseInputDate(text) ? text : fallback;
}

function dispatchPlanPeriodBounds(query = {}) {
  const period = String(query.period || "").trim() || "today";
  if (period === "all") return { start: "", end: "" };

  const today = parseInputDate(todayInputValue()) || new Date();
  const singleDay = (offset) => {
    const startDate = new Date(today);
    startDate.setDate(today.getDate() + offset);
    const start = dateInputFromDate(startDate);
    return { start, end: addInputDays(start, 1) };
  };

  if (period === "yesterday") return singleDay(-1);
  if (period === "today") return singleDay(0);
  if (period === "tomorrow") return singleDay(1);

  if (period === "week") {
    const startDate = new Date(today);
    startDate.setDate(today.getDate() - ((today.getDay() + 6) % 7));
    const start = dateInputFromDate(startDate);
    return { start, end: addInputDays(start, 7) };
  }

  if (period === "month") {
    const start = dateInputFromDate(new Date(today.getFullYear(), today.getMonth(), 1));
    const end = dateInputFromDate(new Date(today.getFullYear(), today.getMonth() + 1, 1));
    return { start, end };
  }

  if (period === "lastMonth") {
    const start = dateInputFromDate(new Date(today.getFullYear(), today.getMonth() - 1, 1));
    const end = dateInputFromDate(new Date(today.getFullYear(), today.getMonth(), 1));
    return { start, end };
  }

  if (period === "custom") {
    const start = normalizeDispatchPlanDate(query.start || query.from || query.begin);
    const end = normalizeDispatchPlanDate(query.end || query.to, start);
    const first = start <= end ? start : end;
    const last = start <= end ? end : start;
    return { start: first, end: addInputDays(last, 1) };
  }

  return singleDay(0);
}

function orderListDateBounds(query = {}) {
  const start = String(query.start || query.from || query.begin || "").trim().slice(0, 10);
  const end = String(query.end || query.to || "").trim().slice(0, 10);
  if (!parseInputDate(start) || !parseInputDate(end)) return { start: "", end: "" };
  const first = start <= end ? start : end;
  const last = start <= end ? end : start;
  return { start: first, end: addInputDays(last, 1) };
}

function customsBusinessPeriodBounds(query = {}) {
  const period = String(query.period || "").trim();
  const mode = String(query.mode || "").trim();
  if (period === "all" || mode === "all") return { start: "", end: "" };

  if (["yesterday", "today", "tomorrow", "week", "month", "lastMonth"].includes(period)) {
    return dispatchPlanPeriodBounds({ period });
  }

  const periodDayMatched = period.match(/^day:(\d{4}-\d{2}-\d{2})$/);
  if (periodDayMatched || mode === "day") {
    const day = normalizeCustomsBusinessDate(periodDayMatched?.[1] || query.day || query.date);
    return { start: day, end: addInputDays(day, 1) };
  }

  const rangeMatched = period.match(/^range:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/);
  if (rangeMatched || mode === "range") {
    const start = normalizeCustomsBusinessDate(rangeMatched?.[1] || query.start || query.from || query.begin);
    const end = normalizeCustomsBusinessDate(rangeMatched?.[2] || query.end || query.to);
    const first = start <= end ? start : end;
    const last = start <= end ? end : start;
    return { start: first, end: addInputDays(last, 1) };
  }

  const periodYearMatched = period.match(/^year:(\d{4})$/);
  if (periodYearMatched || mode === "year") {
    const year = normalizeCustomsYear(periodYearMatched?.[1] || query.year);
    return { start: `${year}-01-01`, end: `${Number(year) + 1}-01-01` };
  }

  const month = normalizeCustomsMonth(period || query.month);
  return { start: `${month}-01`, end: `${nextMonthValue(month)}-01` };
}

const CUSTOMS_STATEMENT_EXPORT_COLUMNS = [
  { key: "__sequence", label: "序号", width: 8, pdfWidth: 26, align: "center" },
  { key: "date", label: "日期", width: 12, pdfWidth: 52 },
  { key: "declarationNo", label: "报关单号", width: 18, pdfWidth: 70 },
  { key: "sixSheetNo", label: "六联单号", width: 16, pdfWidth: 60 },
  { key: "company", label: "客户", width: 28, pdfWidth: 110 },
  { key: "direction", label: "进出口", width: 10, pdfWidth: 42 },
  { key: "itemCount", label: "品名项数", width: 10, pdfWidth: 34, amount: true },
  { key: "pageCount", label: "续页", width: 8, pdfWidth: 30, amount: true },
  { key: "pageFee", label: "续页费", width: 11, pdfWidth: 44, amount: true },
  { key: "productionCertificateFee", label: "产证地", width: 11, pdfWidth: 44, amount: true },
  { key: "customsFee", label: "报关费", width: 11, pdfWidth: 44, amount: true },
  { key: "manifestFee", label: "舱单费", width: 11, pdfWidth: 44, amount: true },
  { key: "checkFee", label: "查验费", width: 11, pdfWidth: 44, amount: true },
  { key: "verificationFee", label: "核注费", width: 11, pdfWidth: 44, amount: true },
  { key: "otherFee", label: "其他费用", width: 12, pdfWidth: 44, amount: true },
  { key: "total", label: "合计", width: 12, pdfWidth: 48, amount: true },
  { key: "remark", label: "备注", width: 20, pdfWidth: 66 }
];

const CUSTOMS_STATEMENT_EXPORT_COLUMN_MAP = new Map(
  CUSTOMS_STATEMENT_EXPORT_COLUMNS.map((column) => [column.key, column])
);

function customsStatementSafeCompany(value = "") {
  return String(value || "").trim() || "未填写客户";
}

function statementFilenamePeriodLabel(start = "", end = "") {
  const startMonth = String(start || "").match(/^(\d{4})-(\d{2})(?:-|$)/);
  const endMonth = String(end || "").match(/^(\d{4})-(\d{2})(?:-|$)/);
  const monthLabel = (match) => `${match[1]}年${Number(match[2])}月`;
  if (!start && !end) return "全部";
  if (startMonth && endMonth) {
    if (startMonth[1] === endMonth[1] && startMonth[2] === endMonth[2]) return monthLabel(startMonth);
    if (startMonth[1] === endMonth[1] && startMonth[2] === "01" && endMonth[2] === "12"
      && start === `${startMonth[1]}-01-01` && end === `${endMonth[1]}-12-31`) {
      return `${startMonth[1]}年`;
    }
    return `${monthLabel(startMonth)}至${monthLabel(endMonth)}`;
  }
  if (startMonth && !end) return `${monthLabel(startMonth)}起`;
  if (endMonth && !start) return `截至${monthLabel(endMonth)}`;
  return exportFilenamePart(`${start || "全部"}至${end || "全部"}`);
}

async function customsStatementFilename(company = "客户", start = "", end = "", extension = "xlsx") {
  const shortNames = await loadCustomerShortNameMap({ category: "报关客户" });
  const name = shortNameFromMap(company, shortNames) || company;
  return `${exportFilenamePart(name)}${statementFilenamePeriodLabel(start, end)}报关对账单.${extension}`;
}

function normalizeCustomsStatementExportColumns(columns = []) {
  const normalized = [];
  const seen = new Set(["__sequence", "actions"]);
  if (Array.isArray(columns)) {
    columns.forEach((column) => {
      const key = String(column?.key || "").trim();
      if (!key || seen.has(key)) return;
      if (key.startsWith("custom:")) {
        const label = String(column?.label || key.slice(7)).trim().slice(0, 40);
        if (!label) return;
        normalized.push({ key, label, width: Math.max(10, Math.min(24, Math.ceil(label.length * 1.6 + 6))), pdfWidth: 44, amount: true, custom: true });
        seen.add(key);
        return;
      }
      const baseColumn = CUSTOMS_STATEMENT_EXPORT_COLUMN_MAP.get(key);
      if (!baseColumn) return;
      normalized.push({
        ...baseColumn,
        label: String(column?.label || baseColumn.label || key).trim().slice(0, 40) || baseColumn.label
      });
      seen.add(key);
    });
  }
  const columnsWithSequence = [
    CUSTOMS_STATEMENT_EXPORT_COLUMN_MAP.get("__sequence"),
    ...(normalized.length ? normalized : CUSTOMS_STATEMENT_EXPORT_COLUMNS.filter((column) => column.key !== "__sequence"))
  ].filter(Boolean);
  return columnsWithSequence;
}

function customsStatementExportValue(row = {}, column = {}, index = 0) {
  if (column.key === "__sequence") return index + 1;
  if (column.custom) {
    const name = String(column.key || "").slice(7);
    const customField = normalizeCustomsBusinessCustomFields(row.customFields).find((field) => field.name === name);
    return customField ? Number(customField.value || 0) || "" : "";
  }
  const value = row[column.key];
  if (column.amount) return Number(value || 0) || "";
  return value ?? "";
}

function customsStatementExportRows(rows = [], columns = CUSTOMS_STATEMENT_EXPORT_COLUMNS) {
  return rows.map((row, index) =>
    columns.map((column) => customsStatementExportValue(row, column, index))
  );
}

function customsStatementTotalRow(rows = [], columns = CUSTOMS_STATEMENT_EXPORT_COLUMNS) {
  return columns.map((column, index) => {
    if (index === 0) return "合计";
    return "";
  });
}

function customsStatementAmountColumnIndexes(columns = []) {
  return columns.reduce((indexes, column, index) => {
    const key = String(column?.key || "");
    if (column.amount && key !== "total" && key !== "itemCount" && key !== "pageCount") {
      indexes.push(index + 1);
    }
    return indexes;
  }, []);
}

function customsStatementSumFormula(columnIndexes = [], rowNumber = 1) {
  const references = columnIndexes.map((columnNumber) => `${excelColumnLetter(columnNumber)}${rowNumber}`);
  return `SUM(${references.length ? references.join(",") : "0"})`;
}

async function loadCustomsStatementExportRows(company = "", period = "", options = {}) {
  const targetCompany = customsStatementSafeCompany(company);
  const scope = String(options.scope || "customer").trim() === "customerType" ? "customerType" : "customer";
  const { start, end } = customsBusinessPeriodBounds({ period });
  const dateWhere = start && end ? "AND business_date >= ? AND business_date < ?" : "";
  const params = start && end ? [start, end] : [];
  let customerTypeCompanies = null;
  if (scope === "customerType") {
    // This field was added after the original customer table schema.  Keep
    // legacy databases usable: the regular customer export still works, and
    // the optional customer-type export simply has no rows until the column
    // exists.
    if (!(await customerColumnExists("customs_customer_type"))) return [];
    const customers = await db.prepare(`
      SELECT name, short_name, customs_customer_type
      FROM customers
      WHERE deleted_at IS NULL
        AND type = '客户'
        AND customer_category = '报关客户'
    `).all();
    const currentCustomer = customers.find((customer) =>
      [customer.name, customer.short_name]
        .map((value) => String(value || "").trim())
        .filter(Boolean)
        .includes(targetCompany)
    );
    const customerType = String(currentCustomer?.customs_customer_type || "").trim();
    if (!customerType) return [];
    customerTypeCompanies = new Set(
      customers
        .filter((customer) => String(customer.customs_customer_type || "").trim() === customerType)
        .flatMap((customer) => [customer.name, customer.short_name])
        .map((value) => String(value || "").trim())
        .filter(Boolean)
    );
  }
  const linkedIds = await loadLinkedCustomsBusinessIdSet();
  const rows = await db.prepare(`
    SELECT * FROM customs_businesses
    WHERE deleted_at IS NULL
      ${dateWhere}
    ORDER BY business_date ASC, declaration_no ASC, six_sheet_no ASC, id ASC
  `).all(...params);
  return rows
    .map(mapCustomsBusiness)
    .filter((row) => scope === "customerType"
      ? customerTypeCompanies.has(customsStatementSafeCompany(row.company))
      : customsStatementSafeCompany(row.company) === targetCompany)
    .filter((row) => !linkedIds.has(String(row.id || "").trim()));
}

function customsStatementExportContext(body = {}) {
  const company = customsStatementSafeCompany(body.company);
  const period = String(body.period || "").trim() || "all";
  const scope = String(body.scope || "").trim() === "customerType" ? "customerType" : "customer";
  const start = String(body.start || "").trim();
  const end = String(body.end || "").trim();
  const rangeLabel = start || end ? `${start || "全部"} 至 ${end || "全部"}` : "全部";
  const title = String(body.title || `${company}报关对账单`).trim() || `${company}报关对账单`;
  const columns = normalizeCustomsStatementExportColumns(body.columns);
  return { company, period, scope, start, end, rangeLabel, title, columns };
}

const CUSTOMS_STATEMENT_PAYMENT_FOOTER_LINES = [
  "费用请转入以下账号：",
  "户名：深圳市汉业国际货运代理有限公司",
  "账号：760164710106",
  "开户行：中国银行股份有限公司深圳河套皇岗分行"
];

async function renderCustomsStatementXlsxBuffer(rows = [], context = {}) {
  const columns = Array.isArray(context.columns) && context.columns.length ? context.columns : CUSTOMS_STATEMENT_EXPORT_COLUMNS;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "汉业管理系统";
  workbook.created = new Date();
  workbook.calcProperties.fullCalcOnLoad = true;
  workbook.calcProperties.forceFullCalc = true;
  workbook.calcProperties.calcMode = "auto";
  const worksheet = workbook.addWorksheet("报关对账");
  worksheet.pageSetup = {
    paperSize: 9,
    orientation: "landscape",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    horizontalCentered: true,
    margins: {
      left: 0.25,
      right: 0.25,
      top: 0.35,
      bottom: 0.35,
      header: 0.1,
      footer: 0.1
    }
  };
  columns.forEach((column, index) => {
    worksheet.getColumn(index + 1).width = column.width;
  });
  const mergeEndColumn = columns.length;
  worksheet.mergeCells(1, 1, 1, mergeEndColumn);
  const titleCell = worksheet.getCell(1, 1);
  titleCell.value = context.title || "报关对账单";
  titleCell.font = { name: "Microsoft YaHei", size: 16, bold: true, color: { argb: "FF17233C" } };
  titleCell.alignment = { vertical: "middle", horizontal: "center", wrapText: false };
  worksheet.getRow(1).height = 28;

  worksheet.mergeCells(2, 1, 2, mergeEndColumn);
  const metaCell = worksheet.getCell(2, 1);
  metaCell.value = `客户：${context.company || ""}    范围：${context.rangeLabel || "全部"}    记录：${rows.length} 条`;
  metaCell.font = { name: "Microsoft YaHei", size: 10, color: { argb: "FF475569" } };
  metaCell.alignment = { vertical: "middle", horizontal: "center", wrapText: false };
  worksheet.getRow(2).height = 22;

  const tableStartRow = 4;
  const bodyRows = [...customsStatementExportRows(rows, columns), customsStatementTotalRow(rows, columns)];
  const tableEndRow = tableStartRow + bodyRows.length;
  const totalColumnNumber = columns.findIndex((column) => column.key === "total") + 1;
  const amountColumnIndexes = customsStatementAmountColumnIndexes(columns);
  const detailTotalResults = [];
  const headerRow = worksheet.getRow(tableStartRow);
  headerRow.values = columns.map((column) => column.label);
  headerRow.height = 36;
  for (let columnNumber = 1; columnNumber <= mergeEndColumn; columnNumber += 1) {
    const cell = headerRow.getCell(columnNumber);
    cell.font = { name: "Microsoft YaHei", size: 10, bold: true, color: { argb: "FF1F2A44" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    cell.border = statementExcelTableBorder();
  }

  bodyRows.forEach((values, rowIndex) => {
    const isTotalRow = rowIndex === bodyRows.length - 1;
    const rowNumber = tableStartRow + 1 + rowIndex;
    const row = worksheet.getRow(rowNumber);
    row.values = values.map(excelSingleLineValue);
    row.height = isTotalRow ? 26 : 24;
    if (totalColumnNumber > 0) {
      const totalCell = row.getCell(totalColumnNumber);
      const totalColumnLetter = excelColumnLetter(totalColumnNumber);
      if (isTotalRow) {
        const formula = rows.length
          ? `SUM(${totalColumnLetter}${tableStartRow + 1}:${totalColumnLetter}${rowNumber - 1})`
          : "SUM(0)";
        totalCell.value = {
          formula,
          result: detailTotalResults.reduce((sum, value) => sum + value, 0)
        };
      } else {
        const result = amountColumnIndexes.reduce(
          (sum, columnNumber) => sum + (Number(row.getCell(columnNumber).value) || 0),
          0
        );
        detailTotalResults.push(result);
        totalCell.value = {
          formula: customsStatementSumFormula(amountColumnIndexes, rowNumber),
          result
        };
      }
    }
    for (let columnNumber = 1; columnNumber <= mergeEndColumn; columnNumber += 1) {
      const cell = row.getCell(columnNumber);
      const column = columns[columnNumber - 1] || {};
      if (column.amount && cell.value !== "") cell.numFmt = "#,##0";
      cell.font = { name: "Microsoft YaHei", size: 10, bold: isTotalRow, color: { argb: "FF17233C" } };
      cell.alignment = {
        vertical: "middle",
        horizontal: "center",
        wrapText: false
      };
      if (isTotalRow) {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
      }
      cell.border = statementExcelTableBorder();
    }
  });

  const footerStartRow = tableEndRow + 3;
  const footerStartColumn = Math.min(4, mergeEndColumn);
  const footerEndColumn = Math.min(8, mergeEndColumn);
  CUSTOMS_STATEMENT_PAYMENT_FOOTER_LINES.forEach((line, index) => {
    const rowNumber = footerStartRow + index;
    worksheet.mergeCells(rowNumber, footerStartColumn, rowNumber, footerEndColumn);
    const cell = worksheet.getCell(rowNumber, footerStartColumn);
    cell.value = line;
    cell.font = { name: "Microsoft YaHei", size: 12, color: { argb: "FF000000" } };
    cell.alignment = { vertical: "middle", horizontal: "left", wrapText: false };
    worksheet.getRow(rowNumber).height = 20;
  });
  worksheet.views = [{ state: "frozen", ySplit: tableStartRow }];
  return workbook.xlsx.writeBuffer();
}

function customsPdfText(doc, text, x, y, options = {}, bold = false) {
  doc.text(textValue(text), x, y, options);
  if (bold) doc.text(textValue(text), x + 0.15, y, options);
}

function drawCustomsPdfCell(doc, text, x, y, width, height, options = {}) {
  const fill = options.fill || "#ffffff";
  const stroke = options.stroke || STATEMENT_TABLE_BORDER_COLOR;
  doc.save();
  doc.lineWidth(STATEMENT_TABLE_BORDER_WIDTH);
  doc.rect(x, y, width, height).fillAndStroke(fill, stroke);
  doc.restore();
  doc.fillColor(options.color || "#17233c").fontSize(options.fontSize || 6.2);
  customsPdfText(
    doc,
    text,
    x + 2,
    y + 4,
    {
      width: Math.max(4, width - 4),
      height: Math.max(4, height - 6),
      align: options.align || "left",
      ellipsis: true,
      lineGap: 0.5
    },
    Boolean(options.bold)
  );
}

function customsPdfRowHeight(doc, values = [], columns = CUSTOMS_STATEMENT_EXPORT_COLUMNS, fontSize = 6.2) {
  doc.fontSize(fontSize);
  return Math.min(54, Math.max(18, Math.ceil(values.reduce((height, value, index) => {
    const width = Number(columns[index]?.pdfWidth || 40) - 4;
    return Math.max(height, doc.heightOfString(textValue(value), { width, lineGap: 0.5 }) + 8);
  }, 0))));
}

function renderCustomsStatementPdf(res, rows = [], context = {}, filename = "") {
  const columns = Array.isArray(context.columns) && context.columns.length ? context.columns : CUSTOMS_STATEMENT_EXPORT_COLUMNS;
  const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 18, bufferPages: true });
  const fontConfig = resolvePdfFontConfig();
  let fontUnavailable = false;
  function usePdfFont() {
    if (!fontConfig || fontUnavailable) return;
    try {
      if (fontConfig.family) doc.font(fontConfig.path, fontConfig.family);
      else doc.font(fontConfig.path);
    } catch (error) {
      fontUnavailable = true;
      console.warn(`PDF font unavailable: ${fontConfig.path}`, error.message);
    }
  }

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", contentDispositionHeader("attachment", filename || "报关对账单.pdf"));
  doc.pipe(res);
  usePdfFont();

  const pageLeft = doc.page.margins.left;
  const pageTop = doc.page.margins.top;
  const pageBottom = doc.page.height - doc.page.margins.bottom;
  const tableWidth = columns.reduce((sum, column) => sum + Number(column.pdfWidth || 0), 0);
  const tableLeft = pageLeft + Math.max(0, (doc.page.width - pageLeft - doc.page.margins.right - tableWidth) / 2);
  let y = pageTop;

  function drawTitle() {
    usePdfFont();
    doc.fillColor("#17233c").fontSize(15);
    customsPdfText(doc, context.title || "报关对账单", tableLeft, y, { width: tableWidth, align: "center" }, true);
    y += 24;
    doc.fillColor("#64748b").fontSize(8);
    customsPdfText(
      doc,
      `客户：${context.company || ""}    范围：${context.rangeLabel || "全部"}    记录：${rows.length} 条`,
      tableLeft,
      y,
      { width: tableWidth, align: "center" }
    );
    y += 18;
  }

  function drawTableHeader() {
    let x = tableLeft;
    columns.forEach((column) => {
      drawCustomsPdfCell(doc, column.label, x, y, column.pdfWidth, 20, {
        fill: "#f1f5f9",
        bold: true,
        align: "center",
        fontSize: 6.5
      });
      x += column.pdfWidth;
    });
    y += 20;
  }

  function ensureRowSpace(height) {
    if (y + height <= pageBottom) return;
    doc.addPage({ size: "A4", layout: "landscape", margin: 18 });
    y = pageTop;
    drawTitle();
    drawTableHeader();
  }

  drawTitle();
  drawTableHeader();
  const bodyRows = [...customsStatementExportRows(rows, columns), customsStatementTotalRow(rows, columns)];
  bodyRows.forEach((values, rowIndex) => {
    const isTotalRow = rowIndex === bodyRows.length - 1;
    const height = customsPdfRowHeight(doc, values, columns);
    ensureRowSpace(height);
    let x = tableLeft;
    values.forEach((value, columnIndex) => {
      const column = columns[columnIndex] || {};
      const displayValue = column.amount && value !== "" ? formatExportAmount(value, false) : value;
      drawCustomsPdfCell(doc, displayValue, x, y, column.pdfWidth, height, {
        fill: isTotalRow ? "#f1f5f9" : "#ffffff",
        bold: isTotalRow,
        align: column.amount ? "right" : (column.align || "left"),
        fontSize: 6.2
      });
      x += column.pdfWidth;
    });
    y += height;
  });
  doc.end();
}

function numberField(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? number : 0;
}

function integerField(value) {
  const number = numberField(value);
  if (number < 0) return 0;
  return Math.round(number);
}

function moneyNumberField(value) {
  const number = numberField(value);
  if (number < 0) return 0;
  return Number(number.toFixed(2));
}

function signedMoneyNumberField(value) {
  const number = numberField(value);
  return Number(number.toFixed(2));
}

function normalizeCustomsBusinessCustomFields(value = []) {
  const source = Array.isArray(value) ? value : parseJsonArrayText(value);
  const fieldsByName = new Map();
  source.forEach((field) => {
    const rawName = userTextValue(field?.name ?? field?.label ?? field?.key ?? "");
    const name = ["法检/3C商检", "商检费"].includes(rawName) ? "报检费" : rawName;
    if (!name) return;
    const amount = integerField(field?.value ?? field?.amount ?? field?.fee);
    fieldsByName.set(name, {
      name,
      value: integerField((fieldsByName.get(name)?.value || 0) + amount)
    });
  });
  return Array.from(fieldsByName.values()).slice(0, 40);
}

function normalizeOtherBusinessCustomFields(value = []) {
  const source = Array.isArray(value) ? value : parseJsonArrayText(value);
  const fieldsByName = new Map();
  source.forEach((field) => {
    const name = userTextValue(field?.name ?? field?.label ?? field?.key ?? "");
    if (!name) return;
    const existing = fieldsByName.get(name) || { name, income: 0, cost: 0 };
    existing.income = moneyNumberField(existing.income + moneyNumberField(field?.income ?? field?.revenue ?? field?.amount ?? field?.value));
    existing.cost = moneyNumberField(existing.cost + moneyNumberField(field?.cost ?? field?.expense));
    existing.profit = signedMoneyNumberField(existing.income - existing.cost);
    fieldsByName.set(name, existing);
  });
  return Array.from(fieldsByName.values()).slice(0, 40);
}

function customsBusinessCustomFieldsTotal(fields = []) {
  return normalizeCustomsBusinessCustomFields(fields).reduce((sum, field) => sum + integerField(field.value), 0);
}

function customsBusinessAllowsInspectionFee(direction = "") {
  return ["进口", "金二进口"].includes(userTextValue(direction));
}

function otherBusinessCustomFieldsBreakdown(fields = []) {
  return normalizeOtherBusinessCustomFields(fields).reduce((sum, field) => ({
    income: sum.income + moneyNumberField(field.income),
    cost: sum.cost + moneyNumberField(field.cost)
  }), { income: 0, cost: 0 });
}

function normalizeCustomsBusinessPayload(body = {}) {
  const direction = userTextValue(body.direction ?? "");
  const isProductionCertificateDirection = direction === "产证地";
  const homeFee = isProductionCertificateDirection
    ? integerField(body.productionCertificateFee ?? body.homeFee ?? body.home_fee)
    : 0;
  const customsFee = isProductionCertificateDirection ? 0 : integerField(body.customsFee ?? body.customs_fee);
  const pageFee = isProductionCertificateDirection ? 0 : integerField(body.pageFee ?? body.page_fee);
  const manifestFee = isProductionCertificateDirection ? 0 : integerField(body.manifestFee ?? body.manifest_fee);
  const inspectionFee = 0;
  const checkFee = isProductionCertificateDirection ? 0 : integerField(body.checkFee ?? body.check_fee);
  const verificationFee = isProductionCertificateDirection
    ? 0
    : (["金二进口", "金二出口"].includes(direction)
      ? integerField(body.verificationFee ?? body.verification_fee)
      : 0);
  const otherFee = isProductionCertificateDirection ? 0 : integerField(body.otherFee ?? body.other_fee);
  const itemCount = isProductionCertificateDirection ? 0 : integerField(body.itemCount ?? body.item_count);
  const pageCount = isProductionCertificateDirection ? 0 : integerField(body.pageCount ?? body.page_count);
  const customFields = isProductionCertificateDirection
    ? []
    : normalizeCustomsBusinessCustomFields(body.customFields ?? body.custom_fields)
      .map((field) => field.name === "报检费" && !customsBusinessAllowsInspectionFee(direction)
        ? { ...field, value: 0 }
        : field);
  const computedTotal = homeFee + customsFee + pageFee + manifestFee + inspectionFee + checkFee + verificationFee
    + otherFee
    + customsBusinessCustomFieldsTotal(customFields);
  return {
    date: normalizeCustomsBusinessDate(body.date ?? body.businessDate ?? body.business_date),
    declarationNo: userTextValue(body.declarationNo ?? body.declaration_no ?? ""),
    sixSheetNo: userTextValue(body.sixSheetNo ?? body.six_sheet_no ?? ""),
    company: userTextValue(body.company ?? ""),
    direction,
    itemCount,
    pageCount,
    homeFee,
    customsFee,
    pageFee,
    manifestFee,
    inspectionFee,
    checkFee,
    verificationFee,
    otherFee,
    customFields,
    customFieldsJson: JSON.stringify(customFields),
    total: computedTotal,
    remark: userTextValue(body.remark ?? "")
  };
}

function customsBusinessDuplicateIdentifier(item = {}) {
  const declarationNo = userTextValue(item.declarationNo);
  const sixSheetNo = userTextValue(item.sixSheetNo);
  return declarationNo || sixSheetNo;
}

async function lockCustomsBusinessCreation(item = {}) {
  // Serialize creates for the same customer so two concurrent requests cannot
  // both pass the recent-duplicate check before either insert commits.
  await db.prepare("SELECT pg_advisory_xact_lock(?, hashtext(?))")
    .get(CUSTOMS_BUSINESS_CREATE_LOCK_NAMESPACE, userTextValue(item.company));
}

async function findRecentCustomsBusinessDuplicate(item = {}) {
  const declarationNo = userTextValue(item.declarationNo);
  const sixSheetNo = userTextValue(item.sixSheetNo);
  if (!declarationNo && !sixSheetNo) return null;
  return db.prepare(`
    SELECT *
    FROM customs_businesses
    WHERE deleted_at IS NULL
      AND company = @company
      AND created_at::timestamptz >= CURRENT_TIMESTAMP - INTERVAL '${CUSTOMS_BUSINESS_DUPLICATE_WINDOW_SECONDS} seconds'
      AND (
        (@declarationNo <> '' AND declaration_no = @declarationNo)
        OR (@sixSheetNo <> '' AND six_sheet_no = @sixSheetNo)
      )
    ORDER BY id DESC
    LIMIT 1
  `).get({ company: userTextValue(item.company), declarationNo, sixSheetNo });
}

async function createCustomsBusinessWithDuplicateProtection(item, hasHomeFee) {
  const create = db.transaction(async () => {
    await lockCustomsBusinessCreation(item);
    const duplicate = await findRecentCustomsBusinessDuplicate(item);
    if (duplicate) return { duplicate, row: duplicate };
    const inserted = await db.prepare(`
      INSERT INTO customs_businesses
        (business_date, declaration_no, six_sheet_no, company, direction, item_count, page_count,
         ${hasHomeFee ? "home_fee, " : ""}customs_fee, page_fee, manifest_fee, inspection_fee, check_fee, verification_fee, other_fee, custom_fields, total, remark)
      VALUES
        (@date, @declarationNo, @sixSheetNo, @company, @direction, @itemCount, @pageCount,
         ${hasHomeFee ? "@homeFee, " : ""}@customsFee, @pageFee, @manifestFee, @inspectionFee, @checkFee, @verificationFee, @otherFee, @customFieldsJson, @total, @remark)
    `).run(item);
    const row = await db.prepare("SELECT * FROM customs_businesses WHERE id = ?").get(inserted.lastInsertId);
    return { inserted, row };
  });
  return create();
}

function normalizeOtherBusinessPayload(body = {}) {
  const cost = moneyNumberField(body.cost ?? body.baseCost ?? body.base_cost);
  const income = moneyNumberField(body.income ?? body.revenue);
  const customFields = normalizeOtherBusinessCustomFields(body.customFields ?? body.custom_fields);
  const customBreakdown = otherBusinessCustomFieldsBreakdown(customFields);
  const totalCost = moneyNumberField(cost + customBreakdown.cost);
  const totalIncome = moneyNumberField(income + customBreakdown.income);
  return {
    date: normalizeCustomsBusinessDate(body.date ?? body.businessDate ?? body.business_date),
    title: userTextValue(body.title ?? ""),
    customer: userTextValue(body.customer ?? body.company ?? ""),
    cost,
    income,
    customFields,
    customFieldsJson: JSON.stringify(customFields),
    totalCost,
    totalIncome,
    profit: signedMoneyNumberField(totalIncome - totalCost),
    remark: userTextValue(body.remark ?? "")
  };
}

function templateContentType(content = "") {
  try {
    return JSON.parse(content || "{}")?.type || "";
  } catch {
    return "";
  }
}

function normalizeTemplateFeeNames(content = "") {
  try {
    const template = JSON.parse(content);
    if (template?.type === "visual-export-template" && Array.isArray(template.columns)) {
      template.columns = template.columns.map((column) => {
        const normalized = normalizeExportTemplateColumn(column);
        if (normalized === column) return column;
        const name = textValue(column.feeName || column.label).trim();
        const label = textValue(column.label).trim();
        if (canonicalExportFeeName(name) === name && canonicalExportFeeName(label) === label) return column;
        return { ...normalized, label: canonicalExportFeeName(label) || normalized.label };
      });
    } else if (template?.type === "order-freight-template" && Array.isArray(template.fees)) {
      template.fees = template.fees.map((fee) => fee && typeof fee === "object" && !Array.isArray(fee)
        ? { ...fee, name: canonicalExportFeeName(fee.name) }
        : fee);
    } else {
      return content;
    }
    return JSON.stringify(template);
  } catch {
    return content;
  }
}

function mapTemplate(row, options = {}) {
  const contentType = templateContentType(row.content);
  const includeContent = options.includeContent !== false;
  const numericId = Number(row.id);
  return {
    id: Number.isFinite(numericId) ? numericId : row.id,
    name: row.name,
    format: row.format,
    description: row.description,
    content: includeContent ? normalizeTemplateFeeNames(row.content) : "",
    contentType,
    contentLoaded: includeContent,
    updatedAt: row.updated_at
  };
}

function isProtectedTemplateName(name = "") {
  return ["通用模板", "肯发专用"].includes(String(name || "").trim());
}

// 通用模板允许修改内容（表头位置、表格明细列等），但不能改名或删除；
// 肯发专用由系统固定生成，完全不允许修改。
function isEditableProtectedTemplateName(name = "") {
  return String(name || "").trim() === "通用模板";
}

function mapRule(row) {
  return {
    id: row.id,
    ruleType: row.rule_type,
    name: row.name,
    content: row.content,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at
  };
}

function mapMasterData(row) {
  const isPort = String(row.type || "") === "口岸";
  return {
    id: row.id,
    type: row.type,
    name: isPort ? normalizePortText(row.name) : row.name,
    value: isPort ? normalizePortText(row.value || row.name) : row.value,
    sortOrder: row.sort_order
  };
}

function parseJsonObjectText(value = "", fallback = {}) {
  try {
    const parsed = JSON.parse(String(value || "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function mapAccount(row) {
  const role = normalizeAccountRole(row.role);
  return {
    id: row.id,
    username: row.username,
    displayName: userTextValue(row.display_name),
    name: userTextValue(row.display_name),
    role,
    roleLevel: roleLevelFor(role),
    status: row.status,
    hireDate: row.hire_date || "",
    phone: userTextValue(row.phone),
    email: userTextValue(row.email),
    note: userTextValue(row.note),
    permissions: accountPermissionsForAccount(row),
    allowedModules: allowedModulesForAccount(row),
    tablePreferences: parseJsonObjectText(row.table_preferences, {}),
    createdAt: row.created_at
  };
}

function mapAuditLog(row) {
  const actorName = row.actor || "admin";
  return {
    id: row.id,
    actor: actorName,
    actorName,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    detail: row.detail,
    createdAt: row.created_at
  };
}

function auditFieldValue(record = {}, key = "") {
  const text = String(key || "").trim();
  if (!text) return undefined;
  const snake = text.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`);
  const camel = text.replace(/_([a-z])/g, (_, char) => char.toUpperCase());
  const candidates = [text, snake, camel].filter(Boolean);
  for (const candidate of candidates) {
    if (record && Object.prototype.hasOwnProperty.call(record, candidate)) {
      return record[candidate];
    }
  }
  const normalizedText = text.replace(/_/g, "").toLowerCase();
  const normalizedSnake = snake.replace(/_/g, "").toLowerCase();
  const matchedKey = Object.keys(record || {}).find((candidate) => {
    const normalizedCandidate = candidate.replace(/_/g, "").toLowerCase();
    return normalizedCandidate === normalizedText || normalizedCandidate === normalizedSnake;
  });
  if (matchedKey) return record[matchedKey];
  return undefined;
}

function auditDisplayValue(value) {
  if (value === null || value === undefined || value === "") return "-";
  if (Array.isArray(value)) {
    return value.map((item) => auditDisplayValue(item)).filter((item) => item && item !== "-").join("、") || "-";
  }
  if (typeof value === "boolean") return value ? "是" : "否";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "-";
  if (typeof value === "object") {
    return auditDisplayValue(value.name || value.displayName || value.text || value.value || value.label || value.id || "");
  }
  const text = String(value).trim();
  return text || "-";
}

function auditPreviewValue(value, maxLength = 24) {
  const text = auditDisplayValue(value);
  if (text === "-" || text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}…`;
}

function auditChangeSummary(before = {}, after = {}, fields = [], options = {}) {
  const changes = [];
  fields.forEach((field) => {
    const spec = typeof field === "string" ? { key: field } : (field || {});
    const beforeValue = typeof spec.before === "function" ? spec.before(before, after) : auditFieldValue(before, spec.key);
    const afterValue = typeof spec.after === "function" ? spec.after(before, after) : auditFieldValue(after, spec.key);
    const beforeText = auditDisplayValue(typeof spec.formatBefore === "function" ? spec.formatBefore(beforeValue, before, after) : beforeValue);
    const afterText = auditDisplayValue(typeof spec.formatAfter === "function" ? spec.formatAfter(afterValue, before, after) : afterValue);
    if (beforeText !== afterText) {
      changes.push(`${spec.label || spec.key}：${beforeText} → ${afterText}`);
    }
  });
  if (!changes.length) return options.fallback || "修改";
  const maxItems = Number(options.maxItems || 4);
  const prefix = options.prefix || "修改";
  const body = changes.slice(0, maxItems).join("；");
  return `${prefix}${options.entityLabel ? ` ${options.entityLabel}` : ""}：${body}${changes.length > maxItems ? "…" : ""}`;
}

async function loadCustomerShortNameMap(options = {}) {
  const category = String(options.category || "").trim();
  return cachedOrderListLookup(`customer-short-names:${category || "all"}`, async () => {
    const rows = category
      ? await db.prepare(`
        SELECT id, name, short_name
        FROM customers
        WHERE deleted_at IS NULL AND type = '客户'
          AND (
            customer_category = ?
            OR (? = '运输客户' AND COALESCE(customer_category, '运输客户') <> '报关客户')
          )
        ORDER BY created_at DESC, id DESC
      `).all(category, category)
      : await db.prepare(`
        SELECT id, name, short_name
        FROM customers
        WHERE deleted_at IS NULL AND type = '客户'
        ORDER BY created_at DESC, id DESC
      `).all();
    const map = new Map();
    rows.forEach((row) => {
      const shortName = String(row.short_name || "").trim();
      const name = String(row.name || "").trim();
      if (!shortName || !name) return;
      map.set(String(row.id || "").trim(), shortName);
      if (!map.has(name)) map.set(name, shortName);
    });
    return map;
  });
}

function shortNameFromMap(value = "", shortNameMap = new Map()) {
  const text = String(value || "").trim();
  return shortNameMap.get(text) || "";
}

async function latestDeleteOperatorName(entityType, entityIds = []) {
  const ids = [...new Set((Array.isArray(entityIds) ? entityIds : [entityIds])
    .map((item) => String(item || "").trim())
    .filter(Boolean))];
  if (!entityType || ids.length === 0) return "";
  const row = await db.prepare(`
    SELECT actor
    FROM audit_logs
    WHERE action = 'delete'
      AND entity_type = @entityType
      AND entity_id = ANY(@entityIds::text[])
    ORDER BY id DESC
    LIMIT 1
  `).get({ entityType, entityIds: ids });
  return String(row?.actor || "").trim() || "";
}

function mapFile(row) {
  const storageProvider = row.storage_provider || "";
  const hasOssObject = storageProvider === "oss" && Boolean(row.object_key);
  const previewUrl = hasOssObject ? signedOssUrl(row, "inline") : "";
  const downloadUrl = hasOssObject ? signedOssUrl(row, "attachment") : "";
  return {
    id: row.id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    category: row.category,
    filename: row.filename,
    mime: row.mime,
    size: row.size,
    storageProvider,
    previewUrl,
    downloadUrl,
    available: Boolean(previewUrl || downloadUrl),
    createdAt: row.created_at,
    deletedAt: row.deleted_at || ""
  };
}

async function hydrateOrderFees(orders) {
  if (orders.length === 0) return orders;
  const fees = await db.prepare(`
    SELECT * FROM order_fees
    WHERE order_no IN (${orders.map(() => "?").join(",")})
    ORDER BY id ASC
  `).all(...orders.map((item) => item.no));
  const feeMap = new Map();
  fees.forEach((fee) => {
    if (!feeMap.has(fee.order_no)) feeMap.set(fee.order_no, []);
    feeMap.get(fee.order_no).push(mapOrderFee(fee));
  });
  return orders.map((item) => {
    const fees = feeMap.get(item.no) || [];
    return { ...item, fees, feesLoaded: true, feesVersion: orderFeesVersion(fees) };
  });
}

function orderFeesVersion(fees = []) {
  return crypto.createHash("sha256").update(JSON.stringify(fees)).digest("hex");
}

function orderFeesAuditSnapshot(fees = [], currency = "港币") {
  return fees.map((fee) => ({
    ...normalizeOrderFee(fee, currency),
    amount: Number(fee.amount || 0)
  })).filter((fee) => fee.name);
}

async function attachTransportCustomerFeatureFlagsToOrders(orders = []) {
  if (!orders.length) return orders;
  const customerFeatureMap = await loadTransportCustomerFeatureMap();
  return orders.map((order) => {
    const feature = customerFeatureMap.get(String(order.customerId || "").trim())
      || customerFeatureMap.get(String(order.customer || "").trim())
      || customerFeatureMap.get(String(order.customerShortName || "").trim())
      || {};
    const hasFeature = Object.keys(feature).length > 0;
    return {
      ...order,
      customerOperatingUnitEnabled: hasFeature
        ? Boolean(feature.operatingUnitEnabled)
        : Boolean(order.customerOperatingUnitEnabled ?? order.customer_operating_unit_enabled),
      customerNewOldEnabled: hasFeature
        ? Boolean(feature.newOldEnabled)
        : Boolean(order.customerNewOldEnabled ?? order.customer_new_old_enabled),
      customerSpecialCarEnabled: hasFeature
        ? Boolean(feature.specialCarEnabled)
        : Boolean(order.customerSpecialCarEnabled ?? order.customer_special_car_enabled),
      customerCustomsDeclarationNoEnabled: hasFeature
        ? Boolean(feature.customsDeclarationNoEnabled)
        : Boolean(order.customerCustomsDeclarationNoEnabled ?? order.customer_customs_declaration_no_enabled),
      customerVatRate: hasFeature
        ? normalizeCustomerVatRate(feature.vatRate)
        : normalizeCustomerVatRate(order.customerVatRate ?? order.customer_vat_rate)
    };
  });
}

async function nextCustomerId(type) {
  const prefix = type === "供应商" ? "GY" : "KH";
  const row = await db.prepare(`
    SELECT id FROM customers
    WHERE id LIKE ?
    ORDER BY id DESC
    LIMIT 1
  `).get(`${prefix}%`);
  const next = row ? Number(row.id.slice(2)) + 1 : 21001;
  return `${prefix}${String(next).padStart(8, "0")}`;
}

function normalizeBusinessNoDate(value = todayInputValue()) {
  const text = String(value || "").trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : todayInputValue();
}

function businessNoPrefix(prefix, date = todayInputValue()) {
  return `${prefix}${normalizeBusinessNoDate(date).replaceAll("-", "")}`;
}

function nextBusinessNoFromRows(prefix, rows = []) {
  let max = 0;
  rows.forEach((row) => {
    const value = String(row?.no || row?.dispatch_no || row?.dispatchNo || "").trim();
    if (!value.startsWith(prefix)) return;
    const sequence = Number(value.slice(prefix.length));
    if (Number.isFinite(sequence)) max = Math.max(max, sequence);
  });
  return `${prefix}${String(max + 1).padStart(3, "0")}`;
}

async function dispatchPlanBusinessNumberRows() {
  const plans = await db.prepare("SELECT rows_json FROM dispatch_plans").all();
  return plans.flatMap((plan) => parseDispatchPlanRowsJson(plan.rows_json).flatMap((row) => [
    { no: row.orderNo || row.order_no || "" },
    { dispatch_no: row.dispatchNo || row.dispatch_no || "" }
  ]));
}

async function nextOrderNo(date = todayInputValue()) {
  const prefix = businessNoPrefix("HY", date);
  const rows = await db.prepare(`
    SELECT no FROM orders
    WHERE no LIKE ?
    UNION ALL
    SELECT order_no AS no FROM dispatch_plan_recycle
    WHERE order_no LIKE ?
  `).all(`${prefix}%`, `${prefix}%`);
  const planRows = (await dispatchPlanBusinessNumberRows())
    .filter((row) => String(row.no || "").startsWith(prefix));
  return nextBusinessNoFromRows(prefix, [...rows, ...planRows]);
}

async function nextDispatchNo(date = todayInputValue()) {
  const prefix = businessNoPrefix("PC", date);
  const orderRows = await db.prepare(`
    SELECT dispatch_no FROM orders
    WHERE dispatch_no LIKE ?
  `).all(`${prefix}%`);
  const recycleRows = await db.prepare(`
    SELECT dispatch_no FROM dispatch_plan_recycle
    WHERE dispatch_no LIKE ?
  `).all(`${prefix}%`);
  const planRows = (await dispatchPlanBusinessNumberRows())
    .filter((row) => String(row.dispatch_no || "").startsWith(prefix));
  return nextBusinessNoFromRows(prefix, [...orderRows, ...recycleRows, ...planRows]);
}

app.get("/api/health", async (_req, res) => {
  res.json({
    ok: true,
    database: databaseInfo,
    fileStorage: fileStorageProvider,
    realtimeClients: realtimeHub?.getClientCount?.() || 0
  });
});

app.post("/api/auth/login", async (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  if (!username || !password) {
    res.status(400).json({ message: "请输入账号和密码" });
    return;
  }
  const row = await db.prepare("SELECT * FROM app_accounts WHERE lower(username) = lower(?) AND deleted_at IS NULL ORDER BY id ASC LIMIT 1").get(username);
  if (!row) {
    res.status(404).json({ message: "账号不存在" });
    return;
  }
  if (row.status !== "启用") {
    res.status(403).json({ message: "账号已停用" });
    return;
  }
  if (!verifyPassword(password, row.password_hash)) {
    res.status(401).json({ message: "密码错误" });
    return;
  }
  const role = normalizeAccountRole(row.role);
  if (role === "司机") {
    res.status(403).json({ message: "司机账号无系统登录权限" });
    return;
  }
  const permissions = JSON.stringify(accountPermissionsForAccount(row));
  await db.prepare(`
    UPDATE app_accounts
    SET role = @role,
        role_level = @roleLevel,
        permissions = @permissions,
        last_login_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `).run({
    id: row.id,
    role,
    roleLevel: roleLevelFor(role),
    permissions
  });
  const account = mapAccount({ ...row, role, role_level: roleLevelFor(role), permissions });
  const authSession = createAuthToken(account);
  res.json({
    token: authSession.token,
    expiresAt: authSession.expiresAt,
    account,
    roles: ACCOUNT_ROLES
  });
});

async function authenticateApiRequest(req, res, next) {
  const payload = verifyAuthToken(bearerTokenFromRequest(req));
  if (!payload) {
    res.status(401).json({ message: "请先登录" });
    return;
  }
  const row = await db.prepare("SELECT * FROM app_accounts WHERE id = ? AND lower(username) = lower(?) AND deleted_at IS NULL").get(Number(payload.sub), payload.username);
  if (!row || row.status !== "启用") {
    res.status(401).json({ message: "登录状态已失效，请重新登录" });
    return;
  }
  if (normalizeAccountRole(row.role) === "司机") {
    res.status(401).json({ message: "司机账号无系统登录权限" });
    return;
  }
  req.account = mapAccount(row);
  next();
}

async function authenticateRealtimeToken(token = "") {
  const payload = verifyAuthToken(token);
  if (!payload) return null;
  const row = await db.prepare("SELECT * FROM app_accounts WHERE id = ? AND lower(username) = lower(?) AND deleted_at IS NULL").get(Number(payload.sub), payload.username);
  if (!row || row.status !== "启用") return null;
  if (normalizeAccountRole(row.role) === "司机") return null;
  return mapAccount(row);
}

function requiredModuleForRequest(req) {
  const path = req.path;
  if (path.startsWith("/accounts")) return "accounts";
  if (path.startsWith("/audit-logs")) return "security";
  if (path.startsWith("/customers")) return "customers";
  if (path.startsWith("/customer-contacts")) return "customers";
  if (path.startsWith("/orders")) return "orders";
  if (path.startsWith("/customs-businesses")) return "customsBusiness";
  if (path.startsWith("/other-businesses")) return "otherBusiness";
  if (path.startsWith("/dispatch-plans")) return "dispatchBoard";
  if (path.startsWith("/reminders")) return "vehicleDriver";
  if (path.startsWith("/vehicle-expenses")) return "vehicleDriver";
  if (path.startsWith("/vehicles")) return "vehicleDriver";
  if (path.startsWith("/drivers")) return "vehicleDriver";
  if (path.startsWith("/driver-wage-rules")) return "financeCostCenter";
  if (path.startsWith("/driver-adjustments")) return "vehicleDriver";
  if (path.startsWith("/driver-route-adjust-rules")) return "financeWages";
  if (path.startsWith("/cost-center-rates")) return "financeCostCenter";
  if (path.startsWith("/vehicle-profit-exchange-rates")) return "bossVehicleProfit";
  if (path.startsWith("/statement-customer-exchange-rates")) return "financeCosts";
  if (path.startsWith("/company-expenses")) return "bossCompanyExpenses";
  if (path.startsWith("/statement-downloads")) return "financeCosts";
  if (path.startsWith("/rules")) return "rules";
  if (path.startsWith("/templates") && req.method !== "GET") return "templates";
  if (path.startsWith("/master-data") && req.method !== "GET") return "master";
  if (path.startsWith("/freight-rates") && req.method !== "GET") return "freight";
  return "";
}

function canReadBossCenterData(account = null) {
  return BOSS_CENTER_READ_MODULES.some((moduleId) => canAccessModule(account, moduleId));
}

function authorizeApiRequest(req, res, next) {
  if (req.path.startsWith("/statement-customer-exchange-rates")) {
    const canReadRates = canAccessModule(req.account, "financeCosts")
      || canAccessModule(req.account, "orders")
      || canAccessModule(req.account, "dispatchBoard")
      || canReadBossCenterData(req.account);
    const canWriteRates = canAccessModule(req.account, "financeCosts");
    if (!(req.method === "GET" ? canReadRates : canWriteRates)) {
      res.status(403).json({ message: "当前账号无权访问该功能" });
      return;
    }
    next();
    return;
  }
  if (req.path.startsWith("/customers")) {
    const canAccessCustomers = req.method === "GET"
      ? canAccessModule(req.account, "customers") || canReadBossCenterData(req.account)
      : canAccessModule(req.account, "customers");
    if (!canAccessCustomers) {
      res.status(403).json({ message: "当前账号无权访问该功能" });
      return;
    }
    next();
    return;
  }
  if (req.path.startsWith("/customer-contacts")) {
    const canAccessCustomers = req.method === "GET"
      ? canAccessModule(req.account, "customers") || canReadBossCenterData(req.account)
      : canAccessModule(req.account, "customers");
    if (!canAccessCustomers) {
      res.status(403).json({ message: "当前账号无权访问该功能" });
      return;
    }
    next();
    return;
  }
  if (req.path.startsWith("/orders")) {
    const canAccessOrders = req.method === "GET"
      ? canAccessModule(req.account, "orders") || canReadBossCenterData(req.account)
      : canAccessModule(req.account, "orders");
    if (!canAccessOrders) {
      res.status(403).json({ message: "当前账号无权访问该功能" });
      return;
    }
    next();
    return;
  }
  if (req.path.startsWith("/customs-businesses")) {
    const canAccessCustomsBusiness = req.method === "GET"
      ? canAccessModule(req.account, "customsBusiness")
        || canAccessModule(req.account, "financeCustomsStatements")
        || canReadBossCenterData(req.account)
      : canAccessModule(req.account, "customsBusiness") || canAccessModule(req.account, "financeCustomsStatements");
    if (!canAccessCustomsBusiness) {
      res.status(403).json({ message: "当前账号无权访问该功能" });
      return;
    }
    next();
    return;
  }
  if (req.path.startsWith("/reminders") && req.method === "GET") {
    const canReadReminders = canAccessModule(req.account, "vehicleDriver")
      || canAccessModule(req.account, "dispatchBoard");
    if (!canReadReminders) {
      res.status(403).json({ message: "当前账号无权访问该功能" });
      return;
    }
    next();
    return;
  }
  if (req.path.startsWith("/vehicle-profit-exchange-rates")) {
    const canAccessExchangeRates = VEHICLE_PROFIT_EXCHANGE_RATE_MODULES.some((moduleId) => canAccessModule(req.account, moduleId));
    if (!canAccessExchangeRates) {
      res.status(403).json({ message: "当前账号无权访问该功能" });
      return;
    }
    next();
    return;
  }
  if (req.path.startsWith("/company-expenses")) {
    const canAccessCompanyExpenses = req.method === "GET"
      ? COMPANY_EXPENSE_MODULES.some((moduleId) => canAccessModule(req.account, moduleId))
      : canAccessModule(req.account, "bossCompanyExpenses");
    if (!canAccessCompanyExpenses) {
      res.status(403).json({ message: "当前账号无权访问该功能" });
      return;
    }
    next();
    return;
  }
  if (req.path.startsWith("/other-businesses")) {
    const canAccessOtherBusiness = req.method === "GET"
      ? canAccessModule(req.account, "otherBusiness")
        || COMPANY_EXPENSE_MODULES.some((moduleId) => canAccessModule(req.account, moduleId))
        || canReadBossCenterData(req.account)
      : canAccessModule(req.account, "otherBusiness");
    if (!canAccessOtherBusiness) {
      res.status(403).json({ message: "当前账号无权访问该功能" });
      return;
    }
    next();
    return;
  }
  if (req.path.startsWith("/statement-downloads")) {
    const canAccessStatements = req.method === "GET"
      ? ["financeCosts", "financeSupplierStatements", "financeCustomsStatements"].some((moduleId) => canAccessModule(req.account, moduleId))
        || canReadBossCenterData(req.account)
      : ["financeCosts", "financeSupplierStatements", "financeCustomsStatements"]
        .some((moduleId) => canAccessModule(req.account, moduleId));
    if (!canAccessStatements) {
      res.status(403).json({ message: "当前账号无权访问该功能" });
      return;
    }
    next();
    return;
  }
  const moduleId = requiredModuleForRequest(req);
  if (moduleId && !canAccessModule(req.account, moduleId)) {
    res.status(403).json({ message: "当前账号无权访问该功能" });
    return;
  }
  next();
}

app.use("/api", authenticateApiRequest, (req, res, next) => {
  auditActorContext.run(auditActorFromAccount(req.account), () => next());
}, authorizeApiRequest);

app.get("/api/auth/me", async (req, res) => {
  res.json({ account: req.account, roles: ACCOUNT_ROLES });
});

app.get("/api/auth/table-preferences", async (req, res) => {
  const row = await db.prepare("SELECT table_preferences FROM app_accounts WHERE id = ? AND deleted_at IS NULL").get(req.account.id);
  res.json(parseJsonObjectText(row?.table_preferences, {}));
});

app.patch("/api/auth/table-preferences", async (req, res) => {
  const preferences = req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? req.body
    : {};
  const text = JSON.stringify(preferences).slice(0, 20000);
  const result = await db.prepare(`
    UPDATE app_accounts
    SET table_preferences = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND deleted_at IS NULL
  `).run(text, req.account.id);
  if (result.changes === 0) {
    res.status(404).json({ message: "账号不存在或已删除" });
    return;
  }
  res.json(parseJsonObjectText(text, {}));
});

app.get("/api/reminders/expiry", async (req, res) => {
  res.json(await loadExpiryReminderRowsForAccount(req.account?.id));
});

app.post("/api/reminders/expiry/ack", async (req, res) => {
  const rawKeys = Array.isArray(req.body?.keys)
    ? req.body.keys
    : [req.body?.key].filter(Boolean);
  const keys = Array.from(new Set(
    rawKeys
      .map((key) => String(key || "").trim())
      .filter(Boolean)
  )).slice(0, 500);
  if (keys.length === 0) {
    res.status(400).json({ message: "请选择要确认的提醒" });
    return;
  }
  const accountId = Number(req.account?.id || 0);
  if (!accountId) {
    res.status(401).json({ message: "请先登录" });
    return;
  }
  const transaction = db.transaction(async () => {
    for (const key of keys) {
      await db.prepare(`
        INSERT INTO reminder_acknowledgements (account_id, reminder_key, acknowledged_at)
        VALUES (?, ?, CURRENT_TIMESTAMP::text)
        ON CONFLICT (account_id, reminder_key)
        DO UPDATE SET acknowledged_at = EXCLUDED.acknowledged_at
      `).run(accountId, key);
    }
  });
  await transaction();
  res.json(await loadExpiryReminderRowsForAccount(accountId));
});

app.patch("/api/auth/password", async (req, res) => {
  const currentPassword = String(req.body?.currentPassword || req.body?.current || "");
  const nextPassword = String(req.body?.nextPassword || req.body?.next || "");
  if (!currentPassword) {
    res.status(400).json({ message: "请输入原密码" });
    return;
  }
  if (nextPassword.length < 4) {
    res.status(400).json({ message: "新密码至少 4 位" });
    return;
  }
  if (currentPassword === nextPassword) {
    res.status(400).json({ message: "新密码不能和原密码相同" });
    return;
  }
  const row = await db.prepare("SELECT * FROM app_accounts WHERE id = ? AND deleted_at IS NULL").get(req.account.id);
  if (!row || !verifyPassword(currentPassword, row.password_hash)) {
    res.status(400).json({ message: "原密码不正确" });
    return;
  }
  await db.prepare(`
    UPDATE app_accounts
    SET password_hash = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(hashPassword(nextPassword), req.account.id);
  await writeAudit("update", "account_password", String(req.account.id), req.account.username);
  res.json({ ok: true });
});

app.patch("/api/auth/profile", async (req, res) => {
  const current = await db.prepare("SELECT * FROM app_accounts WHERE id = ? AND deleted_at IS NULL").get(req.account.id);
  if (!current) {
    res.status(404).json({ message: "账号不存在或已删除" });
    return;
  }
  const item = {
    id: req.account.id,
    displayName: userTextValue(req.body?.displayName),
    phone: userTextValue(req.body?.phone),
    email: userTextValue(req.body?.email),
    note: userTextValue(req.body?.note)
  };
  const result = await db.prepare(`
    UPDATE app_accounts
    SET display_name = @displayName,
        phone = @phone,
        email = @email,
        note = @note,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id AND deleted_at IS NULL
  `).run(item);
  if (result.changes === 0) {
    res.status(404).json({ message: "账号不存在或已删除" });
    return;
  }
  await writeAudit(
    "update",
    "account_profile",
    String(req.account.id),
    auditChangeSummary(current, item, [
      { key: "displayName", label: "姓名" },
      { key: "phone", label: "电话" },
      { key: "email", label: "邮箱" },
      { key: "note", label: "备注" }
    ], { entityLabel: "个人资料" })
  );
  res.json(mapAccount(await db.prepare("SELECT * FROM app_accounts WHERE id = ?").get(req.account.id)));
});

app.get("/api/customs-businesses", async (req, res) => {
  const { start, end } = customsBusinessPeriodBounds(req.query);
  const dateWhere = start && end ? "AND business_date >= ? AND business_date < ?" : "";
  const params = start && end ? [start, end] : [];
  const hasCustomsCustomerTypeColumn = await customerColumnExists("customs_customer_type");
  const customsCustomerTypeSelect = hasCustomsCustomerTypeColumn
    ? `COALESCE((
        SELECT c.customs_customer_type
        FROM customers c
        WHERE c.deleted_at IS NULL
          AND c.type = '客户'
          AND c.customer_category = '报关客户'
          AND (c.name = customs_businesses.company OR c.short_name = customs_businesses.company)
        ORDER BY CASE WHEN c.name = customs_businesses.company THEN 0 ELSE 1 END, c.id DESC
        LIMIT 1
      ), '') AS customs_customer_type`
    : "'' AS customs_customer_type";
  const rows = await db.prepare(`
    SELECT customs_businesses.*,
      ${customsCustomerTypeSelect}
    FROM customs_businesses
    WHERE customs_businesses.deleted_at IS NULL
      ${dateWhere}
    ORDER BY customs_businesses.business_date DESC, customs_businesses.id DESC
  `).all(...params);
  res.json(rows.map(mapCustomsBusiness));
});

app.get("/api/customs-businesses/recycle", async (_req, res) => {
  const rows = await db.prepare(`
    SELECT * FROM customs_businesses
    WHERE deleted_at IS NOT NULL
    ORDER BY deleted_at DESC, business_date DESC, id DESC
  `).all();
  const customerShortNames = await loadCustomerShortNameMap();
  const mappedRows = await Promise.all(rows.map(async (row) => ({
    ...mapCustomsBusiness(row),
    customerShortName: shortNameFromMap(row.company, customerShortNames),
    operatorName: await latestDeleteOperatorName("customs_business", String(row.id))
  })));
  res.json(mappedRows);
});

app.post("/api/customs-businesses/export/excel", async (req, res) => {
  const context = customsStatementExportContext(req.body || {});
  const rows = await loadCustomsStatementExportRows(context.company, context.period, context);
  if (!rows.length) {
    res.status(400).type("text/plain").send("当前条件没有可导出的报关业务");
    return;
  }
  try {
    const filename = await customsStatementFilename(context.company, context.start, context.end, "xlsx");
    const body = await renderCustomsStatementXlsxBuffer(rows, context);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", contentDispositionHeader("attachment", filename));
    await writeAudit("export", "customs_business", context.company, `Excel ${rows.length} 条`);
    res.send(body);
  } catch (error) {
    console.error("Customs statement Excel export failed", error);
    res.status(500).type("text/plain").send("报关对账单 Excel 导出失败");
  }
});

app.post("/api/customs-businesses/export/pdf", async (req, res) => {
  const context = customsStatementExportContext(req.body || {});
  const rows = await loadCustomsStatementExportRows(context.company, context.period, context);
  if (!rows.length) {
    res.status(400).type("text/plain").send("当前条件没有可导出的报关业务");
    return;
  }
  try {
    const filename = await customsStatementFilename(context.company, context.start, context.end, "pdf");
    await writeAudit("export", "customs_business", context.company, `PDF ${rows.length} 条`);
    renderCustomsStatementPdf(res, rows, context, filename);
  } catch (error) {
    console.error("Customs statement PDF export failed", error);
    if (!res.headersSent) res.status(500).type("text/plain").send("报关对账单 PDF 导出失败");
  }
});

app.post("/api/customs-businesses", async (req, res) => {
  const item = normalizeCustomsBusinessPayload(req.body || {});
  if (!item.company) {
    res.status(400).json({ message: "请选择客户" });
    return;
  }
  if (!item.declarationNo && !item.sixSheetNo) {
    res.status(400).json({ message: "请填写报关单号或六联单号" });
    return;
  }
  const hasHomeFee = await customsBusinessColumnExists("home_fee");
  const result = await createCustomsBusinessWithDuplicateProtection(item, hasHomeFee);
  if (result.duplicate) {
    const identifier = customsBusinessDuplicateIdentifier(item);
    const identifierLabel = item.declarationNo ? "报关单号" : "六联单号";
    res.status(409).json({
      message: `${identifierLabel}${identifier ? `“${identifier}”` : ""}刚刚已新增，请勿重复提交；如需修改请编辑已有记录`,
      duplicate: true,
      existingId: result.row.id
    });
    return;
  }
  const { inserted } = result;
  await writeAudit("create", "customs_business", String(inserted.lastInsertId), `${item.date}/${item.company}/${item.declarationNo || item.sixSheetNo}`);
  res.status(201).json(mapCustomsBusiness(result.row));
});

app.put("/api/customs-businesses/:id", async (req, res) => {
  const id = Number(req.params.id || 0);
  const current = await db.prepare("SELECT * FROM customs_businesses WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "报关业务不存在或已删除" });
    return;
  }

  const item = normalizeCustomsBusinessPayload(req.body || {});
  if (!item.company) {
    res.status(400).json({ message: "请选择客户" });
    return;
  }
  if (!item.declarationNo && !item.sixSheetNo) {
    res.status(400).json({ message: "请填写报关单号或六联单号" });
    return;
  }

  const hasHomeFee = await customsBusinessColumnExists("home_fee");
  await db.prepare(`
    UPDATE customs_businesses
    SET business_date = @date,
        declaration_no = @declarationNo,
        six_sheet_no = @sixSheetNo,
        company = @company,
        direction = @direction,
        item_count = @itemCount,
        page_count = @pageCount,
        ${hasHomeFee ? "home_fee = @homeFee," : ""}
        customs_fee = @customsFee,
        page_fee = @pageFee,
        manifest_fee = @manifestFee,
        inspection_fee = @inspectionFee,
        check_fee = @checkFee,
        verification_fee = @verificationFee,
        other_fee = @otherFee,
        custom_fields = @customFieldsJson,
        total = @total,
        remark = @remark,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id AND deleted_at IS NULL
  `).run({ ...item, id });
  await writeAudit(
    "update",
    "customs_business",
    String(id),
    auditChangeSummary(current, item, [
      { label: "日期", before: (before) => before.business_date, after: () => item.date },
      { key: "company", label: "公司" },
      { key: "direction", label: "进出口" },
      { key: "declarationNo", label: "报关单号" },
      { key: "sixSheetNo", label: "六联单号" },
      { key: "itemCount", label: "主页品名项" },
      { key: "pageCount", label: "续页" },
      { label: "产证地", before: (before) => before.home_fee, after: () => item.homeFee },
      { key: "customsFee", label: "报关费" },
      { key: "manifestFee", label: "舱单费" },
      { key: "pageFee", label: "续页费" },
      { key: "total", label: "合计" },
      { key: "remark", label: "备注" }
    ], { entityLabel: "报关业务", maxItems: 6 })
  );
  const row = await db.prepare("SELECT * FROM customs_businesses WHERE id = ?").get(id);
  res.json(mapCustomsBusiness(row));
});

app.delete("/api/customs-businesses/:id", async (req, res) => {
  const id = Number(req.params.id || 0);
  const row = await db.prepare("SELECT * FROM customs_businesses WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "报关业务不存在或已删除" });
    return;
  }
  await db.prepare(`
    UPDATE customs_businesses
    SET deleted_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND deleted_at IS NULL
  `).run(id);
  await writeAudit("delete", "customs_business", String(id), `${row.business_date}/${row.company}/${row.declaration_no || row.six_sheet_no}`);
  res.json({ ok: true });
});

app.post("/api/customs-businesses/:id/restore", async (req, res) => {
  const id = Number(req.params.id || 0);
  const result = await db.prepare(`
    UPDATE customs_businesses
    SET deleted_at = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND deleted_at IS NOT NULL
  `).run(id);
  if (result.changes === 0) {
    res.status(404).json({ message: "回收站内找不到该报关业务" });
    return;
  }
  await writeAudit("restore", "customs_business", String(id), "从回收站恢复");
  const row = await db.prepare("SELECT * FROM customs_businesses WHERE id = ?").get(id);
  res.json(mapCustomsBusiness(row));
});

app.get("/api/other-businesses", async (req, res) => {
  const { start, end } = customsBusinessPeriodBounds(req.query);
  const dateWhere = start && end ? "AND business_date >= ? AND business_date < ?" : "";
  const params = start && end ? [start, end] : [];
  const rows = await db.prepare(`
    SELECT * FROM other_businesses
    WHERE deleted_at IS NULL
      ${dateWhere}
    ORDER BY business_date DESC, id DESC
  `).all(...params);
  res.json(rows.map(mapOtherBusiness));
});

app.get("/api/other-businesses/recycle", async (_req, res) => {
  const rows = await db.prepare(`
    SELECT * FROM other_businesses
    WHERE deleted_at IS NOT NULL
    ORDER BY deleted_at DESC, business_date DESC, id DESC
  `).all();
  const customerShortNames = await loadCustomerShortNameMap();
  const mappedRows = await Promise.all(rows.map(async (row) => ({
    ...mapOtherBusiness(row),
    customerShortName: shortNameFromMap(row.customer, customerShortNames),
    operatorName: await latestDeleteOperatorName("other_business", String(row.id))
  })));
  res.json(mappedRows);
});

app.post("/api/other-businesses", async (req, res) => {
  const item = normalizeOtherBusinessPayload(req.body || {});
  if (!item.title) {
    res.status(400).json({ message: "请填写标题" });
    return;
  }
  if (!item.customer) {
    res.status(400).json({ message: "请选择或填写客户" });
    return;
  }
  const result = await db.prepare(`
    INSERT INTO other_businesses
      (business_date, title, customer, cost, income, custom_fields, total_cost, total_income, profit, remark)
    VALUES
      (@date, @title, @customer, @cost, @income, @customFieldsJson, @totalCost, @totalIncome, @profit, @remark)
  `).run(item);
  await writeAudit("create", "other_business", String(result.lastInsertId), `${item.date}/${item.customer}/${item.title}`);
  const row = await db.prepare("SELECT * FROM other_businesses WHERE id = ?").get(result.lastInsertId);
  res.status(201).json(mapOtherBusiness(row));
});

app.put("/api/other-businesses/:id", async (req, res) => {
  const id = Number(req.params.id || 0);
  const current = await db.prepare("SELECT * FROM other_businesses WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "其他业务不存在或已删除" });
    return;
  }

  const item = normalizeOtherBusinessPayload(req.body || {});
  if (!item.title) {
    res.status(400).json({ message: "请填写标题" });
    return;
  }
  if (!item.customer) {
    res.status(400).json({ message: "请选择或填写客户" });
    return;
  }

  await db.prepare(`
    UPDATE other_businesses
    SET business_date = @date,
        title = @title,
        customer = @customer,
        cost = @cost,
        income = @income,
        custom_fields = @customFieldsJson,
        total_cost = @totalCost,
        total_income = @totalIncome,
        profit = @profit,
        remark = @remark,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id AND deleted_at IS NULL
  `).run({ ...item, id });
  await writeAudit(
    "update",
    "other_business",
    String(id),
    auditChangeSummary(current, item, [
      { label: "日期", before: (before) => before.business_date, after: () => item.date },
      { key: "title", label: "标题" },
      { key: "customer", label: "客户" },
      { key: "cost", label: "成本" },
      { key: "income", label: "收入" },
      { key: "totalCost", label: "总成本" },
      { key: "totalIncome", label: "总收入" },
      { key: "profit", label: "利润" },
      { key: "remark", label: "备注" }
    ], { entityLabel: "其他业务" })
  );
  const row = await db.prepare("SELECT * FROM other_businesses WHERE id = ?").get(id);
  res.json(mapOtherBusiness(row));
});

app.delete("/api/other-businesses/:id", async (req, res) => {
  const id = Number(req.params.id || 0);
  const row = await db.prepare("SELECT * FROM other_businesses WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "其他业务不存在或已删除" });
    return;
  }
  await db.prepare(`
    UPDATE other_businesses
    SET deleted_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND deleted_at IS NULL
  `).run(id);
  await writeAudit("delete", "other_business", String(id), `${row.business_date}/${row.customer}/${row.title}`);
  res.json({ ok: true });
});

app.post("/api/other-businesses/:id/restore", async (req, res) => {
  const id = Number(req.params.id || 0);
  const result = await db.prepare(`
    UPDATE other_businesses
    SET deleted_at = NULL,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND deleted_at IS NOT NULL
  `).run(id);
  if (result.changes === 0) {
    res.status(404).json({ message: "回收站内找不到该其他业务" });
    return;
  }
  await writeAudit("restore", "other_business", String(id), "从回收站恢复");
  const row = await db.prepare("SELECT * FROM other_businesses WHERE id = ?").get(id);
  res.json(mapOtherBusiness(row));
});

app.get("/api/files", async (req, res) => {
  const entityType = String(req.query.entityType || "").trim();
  const entityId = String(req.query.entityId || "").trim();
  const entityIds = [...new Set(
    String(req.query.entityIds || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
  )];
  const includeOrderFiles = String(req.query.includeOrderFiles || "") === "1";
  const deletedOnly = String(req.query.deletedOnly || "") === "1";
  if (!entityType || (!entityId && entityIds.length === 0)) {
    res.status(400).json({ message: "缺少文件归属信息" });
    return;
  }
  if (includeOrderFiles && entityType === "customer") {
    const rows = await db.prepare(`
      SELECT f.*, '客户附件' AS source_label, '' AS order_no, '' AS order_date, '' AS order_business_type
      FROM files f
      WHERE f.deleted_at IS NULL
        AND f.entity_type = 'customer'
        AND f.entity_id = ?
      UNION ALL
      SELECT f.*, '订单附件' AS source_label, o.no AS order_no, o.order_date AS order_date, o.business_type AS order_business_type
      FROM files f
      JOIN orders o ON o.no = f.entity_id
      WHERE f.deleted_at IS NULL
        AND f.entity_type = 'order'
        AND o.deleted_at IS NULL
        AND o.customer_id = ?
      ORDER BY created_at DESC, id DESC
    `).all(entityId, entityId);
    res.json(rows.map((row) => ({
      ...mapFile(row),
      sourceLabel: row.source_label || "",
      orderNo: row.order_no || "",
      orderDate: row.order_date || "",
      orderBusinessType: row.order_business_type || ""
    })));
    return;
  }
  const deletedClause = deletedOnly ? "deleted_at IS NOT NULL" : "deleted_at IS NULL";
  const entityIdValues = entityIds.length > 0 ? entityIds : [entityId];
  const entityIdPlaceholders = entityIdValues.map(() => "?").join(", ");
  const rows = await db.prepare(`
    SELECT * FROM files
    WHERE ${deletedClause}
      AND entity_type = ?
      AND entity_id IN (${entityIdPlaceholders})
    ORDER BY ${deletedOnly ? "deleted_at" : "created_at"} DESC, id DESC
  `).all(entityType, ...entityIdValues);
  res.json(rows.map(mapFile));
});

app.post("/api/files", async (req, res) => {
  const item = {
    entityType: String(req.body.entityType || "").trim(),
    entityId: String(req.body.entityId || "").trim(),
    category: String(req.body.category || "").trim(),
    filename: String(req.body.filename || "").trim(),
    mime: String(req.body.mime || "application/octet-stream").trim(),
    size: Number(req.body.size || 0),
    contentBase64: String(req.body.contentBase64 || "").trim()
  };

  if (!item.entityType || !item.entityId || !item.filename || !item.contentBase64) {
    res.status(400).json({ message: "文件名称、归属和内容不能为空" });
    return;
  }
  if (!ossClient) {
    await writeAudit("reject_upload", "file", `${item.entityType}/${item.entityId}`, `${item.filename}: OSS 未配置`);
    res.status(503).json({ message: "OSS 文件存储未配置，不能上传附件" });
    return;
  }
  const validated = validateStoredFilePayload(item);
  if (validated.error) {
    await writeAudit("reject_upload", "file", `${item.entityType}/${item.entityId}`, `${item.filename}: ${validated.error}`);
    res.status(400).json({ message: validated.error });
    return;
  }

  let storage;
  try {
    storage = await ossStorageForUpload(item, validated);
  } catch (error) {
    console.error("OSS upload failed", error);
    await writeAudit("reject_upload", "file", `${item.entityType}/${item.entityId}`, `${validated.filename}: OSS 上传失败`);
    res.status(502).json({ message: "OSS 上传失败，请检查 Bucket、Region、AccessKey 和服务器网络配置" });
    return;
  }
  let result;
  try {
    result = await db.prepare(`
      INSERT INTO files
        (entity_type, entity_id, category, filename, mime, size, content_base64, storage_provider, bucket, object_key, etag)
      VALUES
        (@entityType, @entityId, @category, @filename, @mime, @size, @contentBase64, @storageProvider, @bucket, @objectKey, @etag)
    `).run({ ...item, ...validated, ...storage });
  } catch (error) {
    if (storage.storageProvider === "oss") {
      await deleteOssObjectByKey(storage.objectKey).catch((deleteError) => {
        console.error("Failed to clean up OSS object after database insert error", deleteError);
      });
    }
    throw error;
  }
  await writeAudit("upload", "file", String(result.lastInsertId), `${item.entityType}/${item.entityId}/${validated.filename}`);
  const row = await db.prepare("SELECT * FROM files WHERE id = ?").get(result.lastInsertId);
  res.status(201).json(mapFile(row));
});

app.patch("/api/files/:id/move", async (req, res) => {
  const id = Number(req.params.id || 0);
  const entityType = String(req.body?.entityType || "").trim();
  const entityId = String(req.body?.entityId || "").trim();
  if (!id || !entityType || !entityId) {
    res.status(400).json({ message: "文件转移参数无效" });
    return;
  }
  const existing = await db.prepare("SELECT * FROM files WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!existing) {
    res.status(404).json({ message: "文件不存在" });
    return;
  }
  await db.prepare(`
    UPDATE files
    SET entity_type = ?,
        entity_id = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND deleted_at IS NULL
  `).run(entityType, entityId, id);
  await writeAudit(
    "update",
    "file",
    String(id),
    auditChangeSummary(existing, { ...existing, entityType, entityId }, [
      { key: "entityType", label: "归属类型" },
      { key: "entityId", label: "关联记录" }
    ], { entityLabel: "文件" })
  );
  const row = await db.prepare("SELECT * FROM files WHERE id = ?").get(id);
  res.json(mapFile(row));
});

async function sendStoredFile(req, res, disposition) {
  const id = Number(req.params.id || 0);
  const row = await db.prepare("SELECT * FROM files WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "文件不存在" });
    return;
  }
  const mime = normalizeMime(row.mime);
  const safeDisposition = disposition === "inline" && PREVIEW_MIMES.has(mime) ? "inline" : "attachment";
  if (row.storage_provider === "oss" && row.object_key) {
    if (!ossClient) {
      res.status(503).json({ message: "OSS 文件存储未配置，暂时无法读取该附件" });
      return;
    }
    const url = signedOssUrl(row, safeDisposition);
    if (!url) {
      res.status(503).json({ message: "OSS 签名地址生成失败，请检查 OSS 配置" });
      return;
    }
    await writeAudit(safeDisposition === "inline" ? "preview" : "download", "file", String(id), row.filename);
    res.redirect(302, url);
    return;
  }
  res.status(410).json({ message: "该附件尚未迁移到 OSS，请配置 OSS 并重启服务完成迁移" });
}

async function sendStoredFileContent(req, res) {
  const id = Number(req.params.id || 0);
  const row = await db.prepare("SELECT * FROM files WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "文件不存在" });
    return;
  }
  if (row.storage_provider !== "oss" || !row.object_key) {
    res.status(410).json({ message: "该附件尚未迁移到 OSS，请配置 OSS 并重启服务完成迁移" });
    return;
  }
  if (!ossClient) {
    res.status(503).json({ message: "OSS 文件存储未配置，暂时无法读取该附件" });
    return;
  }
  try {
    const content = await readOssObjectBuffer(row.object_key);
    res.setHeader("Content-Type", normalizeMime(row.mime));
    res.setHeader("Content-Disposition", contentDispositionHeader("inline", row.filename));
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("Content-Length", String(content.length));
    await writeAudit("preview", "file", String(id), row.filename);
    res.end(content);
  } catch (error) {
    console.error("OSS content fetch failed", {
      fileId: id,
      objectKey: row.object_key,
      ...ossReadErrorDetails(error)
    });
    res.status(502).json({ message: "OSS 文件读取失败，请点击重试" });
  }
}

app.get("/api/files/:id/preview", async (req, res) => sendStoredFile(req, res, "inline"));

app.get("/api/files/:id/content", sendStoredFileContent);

app.get("/api/files/:id/download", async (req, res) => sendStoredFile(req, res, "attachment"));

app.delete("/api/files/:id", async (req, res) => {
  const id = Number(req.params.id || 0);
  const row = await db.prepare("SELECT * FROM files WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "文件不存在" });
    return;
  }
  await db.prepare("UPDATE files SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
  await writeAudit("delete", "file", String(id), row.filename);
  res.json({ ok: true });
});

app.post("/api/files/:id/restore", async (req, res) => {
  const id = Number(req.params.id || 0);
  const row = await db.prepare("SELECT * FROM files WHERE id = ? AND deleted_at IS NOT NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "回收站内找不到该文件" });
    return;
  }
  await db.prepare("UPDATE files SET deleted_at = NULL WHERE id = ?").run(id);
  await writeAudit("restore", "file", String(id), row.filename);
  const restored = await db.prepare("SELECT * FROM files WHERE id = ?").get(id);
  res.json(mapFile(restored));
});

app.delete("/api/files/:id/permanent", async (req, res) => {
  const id = Number(req.params.id || 0);
  const row = await db.prepare("SELECT * FROM files WHERE id = ?").get(id);
  if (!row) {
    res.status(404).json({ message: "文件不存在" });
    return;
  }
  if (row.storage_provider === "oss" && row.object_key && !ossClient) {
    res.status(503).json({ message: "OSS 文件存储未配置，暂时无法彻底删除该附件" });
    return;
  }
  await deleteStoredOssObject(row);
  await db.prepare("DELETE FROM files WHERE id = ?").run(id);
  await writeAudit("purge", "file", String(id), row.filename);
  res.json({ ok: true });
});

app.get("/api/customers", async (req, res) => {
  const type = req.query.type === "供应商" ? "供应商" : req.query.type === "客户" ? "客户" : null;
  const category = req.query.category === "报关客户" || req.query.category === "运输客户" ? req.query.category : null;
  let rows;
  if (type && category) {
    if (type !== "客户") {
      rows = [];
    } else if (category === "报关客户") {
      rows = await db.prepare(`
        SELECT *
        FROM customers
        WHERE deleted_at IS NULL
          AND type = '客户'
          AND customer_category = '报关客户'
        ORDER BY created_at DESC, id DESC
      `).all();
    } else {
      rows = await db.prepare(`
        SELECT *
        FROM customers
        WHERE deleted_at IS NULL
          AND type = '客户'
          AND COALESCE(customer_category, '') <> '报关客户'
        ORDER BY created_at DESC, id DESC
      `).all();
    }
  } else if (type) {
    rows = await db.prepare("SELECT * FROM customers WHERE deleted_at IS NULL AND type = ? ORDER BY created_at DESC, id DESC").all(type);
  } else if (category) {
    if (category === "报关客户") {
      rows = await db.prepare(`
        SELECT *
        FROM customers
        WHERE deleted_at IS NULL
          AND type = '客户'
          AND customer_category = '报关客户'
        ORDER BY created_at DESC, id DESC
      `).all();
    } else {
      rows = await db.prepare(`
        SELECT *
        FROM customers
        WHERE deleted_at IS NULL
          AND type = '客户'
          AND COALESCE(customer_category, '') <> '报关客户'
        ORDER BY created_at DESC, id DESC
      `).all();
    }
  } else {
    rows = await db.prepare("SELECT * FROM customers WHERE deleted_at IS NULL ORDER BY created_at DESC, id DESC").all();
  }
  res.json(rows.map(mapCustomer));
});

app.patch("/api/customers/:id", async (req, res) => {
  const id = String(req.params.id || "").trim();
  const existing = await db.prepare("SELECT * FROM customers WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!existing) {
    res.status(404).json({ message: "客户不存在或已删除" });
    return;
  }
  const requestBody = customerPayloadForUpdate(req.body || {}, existing);
  const hasCustomsDeclarationNoFlag = Object.prototype.hasOwnProperty.call(requestBody, "customsDeclarationNoEnabled")
    || Object.prototype.hasOwnProperty.call(requestBody, "customs_declaration_no_enabled");
  const item = normalizeCustomerPayload(
    hasCustomsDeclarationNoFlag
      ? requestBody
      : {
          ...requestBody,
          customsDeclarationNoEnabled: transportCustomsDeclarationNoEnabled(existing.customs_custom_fields)
        },
    id
  );
  if (item.type === "客户" && item.customerCategory !== "运输客户") {
    item.tripNoRequired = false;
    item.sixSheetNoRequired = false;
    item.specialCustomer = false;
  }
  if (!requestCanViewSpecialCustomerOrders(req)) {
    item.specialCustomer = booleanFlag(existing.special_customer, false);
  }

  if (!item.name) {
    res.status(400).json({ message: "名称不能为空" });
    return;
  }

  const hasSpecialCustomerColumn = await customerColumnExists("special_customer");
  const requirementSupport = await customerRequirementColumnSupport();
  const hasCustomsCustomerTypeColumn = await customerColumnExists("customs_customer_type");
  const hasCustomsVerificationFee = await customerColumnExists("customs_verification_fee");
  const hasCustomsManifestFee = await customerColumnExists("customs_manifest_fee");
  const hasCustomsProductionCertificateFee = await customerColumnExists("customs_production_certificate_fee");
  const hasCustomsInspectionFee = await customerColumnExists("customs_inspection_fee");
  const hasCustomsCustomFields = await customerColumnExists("customs_custom_fields");
  if (hasCustomsCustomFields) {
    item.customsCustomFields = withTransportCustomerVatRateFallback(
      item.customsCustomFields,
      requirementSupport.vatRate ? 0 : item.vatRate
    );
    item.customsCustomFieldsJson = JSON.stringify(item.customsCustomFields);
  }
  const updateSets = [
    "type = @type",
    "customer_category = @customerCategory",
    "name = @name",
    "short_name = @shortName",
    "province = @province",
    "city = @city",
    "address = @address",
    "term = @term",
    "settlement_currency = @settlementCurrency",
    "receivable_rmb = @receivableRMB",
    "receivable_hkd = @receivableHKD",
    "tax_no = @taxNo",
    "contact = @contact",
    "mobile = @mobile",
    "driver_wage_adjust_hkd = @driverWageAdjustHKD",
    "default_template_id = @defaultTemplateId",
    "invoice_title = @invoiceTitle",
    "invoice_tax_no = @invoiceTaxNo",
    "invoice_bank = @invoiceBank",
    "invoice_account = @invoiceAccount",
    "invoice_address_phone = @invoiceAddressPhone",
    "customs_home_item_count = @customsHomeItemCount",
    "customs_page_item_count = @customsPageItemCount",
    "customs_import_home_fee = @customsImportHomeFee",
    "customs_export_home_fee = @customsExportHomeFee",
    "customs_import_page_fee = @customsImportPageFee",
    "customs_export_page_fee = @customsExportPageFee"
  ];
  if (hasCustomsCustomerTypeColumn) updateSets.push("customs_customer_type = @customsCustomerType");
  if (requirementSupport.tripNoRequired) updateSets.push("trip_no_required = @tripNoRequired");
  if (requirementSupport.sixSheetNoRequired) updateSets.push("six_sheet_no_required = @sixSheetNoRequired");
  if (hasCustomsProductionCertificateFee) updateSets.push("customs_production_certificate_fee = @customsProductionCertificateFee");
  if (hasCustomsInspectionFee) updateSets.push("customs_inspection_fee = @customsInspectionFee");
  if (hasSpecialCustomerColumn) updateSets.push("special_customer = @specialCustomer");
  if (requirementSupport.operatingUnitEnabled) updateSets.push("operating_unit_enabled = @operatingUnitEnabled");
  if (requirementSupport.newOldEnabled) updateSets.push("new_old_enabled = @newOldEnabled");
  if (requirementSupport.specialCarEnabled) updateSets.push("special_car_enabled = @specialCarEnabled");
  if (requirementSupport.vatRate) updateSets.push("vat_rate = @vatRate");
  if (hasCustomsManifestFee) updateSets.push("customs_manifest_fee = @customsManifestFee");
  if (hasCustomsVerificationFee) updateSets.push("customs_verification_fee = @customsVerificationFee");
  if (hasCustomsCustomFields) updateSets.push("customs_custom_fields = @customsCustomFieldsJson");
  const result = await db.prepare(`
    UPDATE customers
    SET ${updateSets.join(", ")}
    WHERE id = @id AND deleted_at IS NULL
  `).run(item);
  if (result.changes === 0) {
    res.status(404).json({ message: "客户不存在或已删除" });
    return;
  }
  clearOrderListLookupCache();
  await writeAudit(
    "update",
    "customer",
    id,
    auditChangeSummary(existing, item, [
      { key: "name", label: item.type === "客户" ? "客户全称" : "公司名称" },
      { key: "shortName", label: item.type === "客户" ? "客户简称" : "简称" },
      { key: "customerCategory", label: "客户类别" },
      { key: "settlementCurrency", label: "结算币种" },
      { key: "contact", label: "联系人" },
      { key: "mobile", label: "电话" },
      { key: "tripNoRequired", label: "车次号必须" },
      { key: "sixSheetNoRequired", label: "六联单号必须" },
      { key: "specialCustomer", label: "特殊客户" },
      { key: "operatingUnitEnabled", label: "经营单位必须" },
      { key: "newOldEnabled", label: "新/旧" },
      { key: "specialCarEnabled", label: "专车" },
      { key: "vatRate", label: "增值税税点" },
      { key: "customsProductionCertificateFee", label: "产证地" },
      { key: "customsInspectionFee", label: "报检费" }
    ], { entityLabel: "客户" })
  );
  res.json(mapCustomer(await db.prepare("SELECT * FROM customers WHERE id = ?").get(id)));
});

app.post("/api/customers", async (req, res) => {
  const item = normalizeCustomerPayload(req.body, req.body.id || (await nextCustomerId(req.body.type)));
  if (item.type === "客户" && item.customerCategory !== "运输客户") {
    item.tripNoRequired = false;
    item.sixSheetNoRequired = false;
    item.specialCustomer = false;
  }
  if (!requestCanViewSpecialCustomerOrders(req)) {
    item.specialCustomer = false;
  }

  if (!item.name) {
    res.status(400).json({ message: "名称不能为空" });
    return;
  }

  const hasSpecialCustomerColumn = await customerColumnExists("special_customer");
  const requirementSupport = await customerRequirementColumnSupport();
  const hasCustomsCustomerTypeColumn = await customerColumnExists("customs_customer_type");
  const hasCustomsVerificationFee = await customerColumnExists("customs_verification_fee");
  const hasCustomsManifestFee = await customerColumnExists("customs_manifest_fee");
  const hasCustomsProductionCertificateFee = await customerColumnExists("customs_production_certificate_fee");
  const hasCustomsInspectionFee = await customerColumnExists("customs_inspection_fee");
  const hasCustomsCustomFields = await customerColumnExists("customs_custom_fields");
  if (hasCustomsCustomFields) {
    item.customsCustomFields = withTransportCustomerVatRateFallback(
      item.customsCustomFields,
      requirementSupport.vatRate ? 0 : item.vatRate
    );
    item.customsCustomFieldsJson = JSON.stringify(item.customsCustomFields);
  }
  const insertColumns = [
    "id",
    "type",
    "customer_category",
    "name",
    "short_name",
    "province",
    "city",
    "address",
    "term",
    "settlement_currency",
    "receivable_rmb",
    "receivable_hkd",
    "recent_order",
    "created_at",
    "tax_no",
    "contact",
    "mobile",
    "driver_wage_adjust_hkd",
    "default_template_id",
    "invoice_title",
    "invoice_tax_no",
    "invoice_bank",
    "invoice_account",
    "invoice_address_phone",
    "customs_home_item_count",
    "customs_page_item_count",
    "customs_import_home_fee",
    "customs_export_home_fee",
    "customs_import_page_fee",
    "customs_export_page_fee"
  ];
  const insertValues = [
    "@id",
    "@type",
    "@customerCategory",
    "@name",
    "@shortName",
    "@province",
    "@city",
    "@address",
    "@term",
    "@settlementCurrency",
    "@receivableRMB",
    "@receivableHKD",
    "@recentOrder",
    "@createdAt",
    "@taxNo",
    "@contact",
    "@mobile",
    "@driverWageAdjustHKD",
    "@defaultTemplateId",
    "@invoiceTitle",
    "@invoiceTaxNo",
    "@invoiceBank",
    "@invoiceAccount",
    "@invoiceAddressPhone",
    "@customsHomeItemCount",
    "@customsPageItemCount",
    "@customsImportHomeFee",
    "@customsExportHomeFee",
    "@customsImportPageFee",
    "@customsExportPageFee"
  ];
  if (hasCustomsCustomerTypeColumn) {
    insertColumns.splice(5, 0, "customs_customer_type");
    insertValues.splice(5, 0, "@customsCustomerType");
  }
  if (requirementSupport.tripNoRequired) {
    insertColumns.push("trip_no_required");
    insertValues.push("@tripNoRequired");
  }
  if (requirementSupport.sixSheetNoRequired) {
    insertColumns.push("six_sheet_no_required");
    insertValues.push("@sixSheetNoRequired");
  }
  if (hasSpecialCustomerColumn) {
    insertColumns.push("special_customer");
    insertValues.push("@specialCustomer");
  }
  if (requirementSupport.operatingUnitEnabled) {
    insertColumns.push("operating_unit_enabled");
    insertValues.push("@operatingUnitEnabled");
  }
  if (requirementSupport.newOldEnabled) {
    insertColumns.push("new_old_enabled");
    insertValues.push("@newOldEnabled");
  }
  if (requirementSupport.specialCarEnabled) {
    insertColumns.push("special_car_enabled");
    insertValues.push("@specialCarEnabled");
  }
  if (requirementSupport.vatRate) {
    insertColumns.push("vat_rate");
    insertValues.push("@vatRate");
  }
  if (hasCustomsManifestFee) {
    insertColumns.push("customs_manifest_fee");
    insertValues.push("@customsManifestFee");
  }
  if (hasCustomsVerificationFee) {
    insertColumns.push("customs_verification_fee");
    insertValues.push("@customsVerificationFee");
  }
  if (hasCustomsProductionCertificateFee) {
    insertColumns.push("customs_production_certificate_fee");
    insertValues.push("@customsProductionCertificateFee");
  }
  if (hasCustomsInspectionFee) {
    insertColumns.push("customs_inspection_fee");
    insertValues.push("@customsInspectionFee");
  }
  if (hasCustomsCustomFields) {
    insertColumns.push("customs_custom_fields");
    insertValues.push("@customsCustomFieldsJson");
  }
  await db.prepare(`
    INSERT INTO customers
      (${insertColumns.join(", ")})
    VALUES
      (${insertValues.join(", ")})
  `).run(item);
  clearOrderListLookupCache();
  await writeAudit("create", "customer", item.id, item.name);
  res.status(201).json(mapCustomer(await db.prepare("SELECT * FROM customers WHERE id = ?").get(item.id)));
});

app.delete("/api/customers/:id", async (req, res) => {
  const id = String(req.params.id || "").trim();
  const customer = await db.prepare("SELECT * FROM customers WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!customer) {
    res.status(404).json({ message: "客户或供应商不存在" });
    return;
  }
  const orderCount = (await db.prepare(`
    SELECT COUNT(*) AS count
    FROM orders
    WHERE deleted_at IS NULL
      AND (customer_id = ? OR customer = ? OR supplier = ?)
  `).get(id, customer.name, customer.name)).count;
  if (orderCount > 0) {
    res.status(409).json({ message: "已有订单记录，不允许删除" });
    return;
  }
  await db.prepare("UPDATE customers SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
  clearOrderListLookupCache();
  await writeAudit("delete", "customer", id, customer.name);
  res.json({ ok: true });
});

app.get("/api/customer-contacts", async (req, res) => {
  const customerId = String(req.query.customerId || "").trim();
  const rows = customerId
    ? await db.prepare("SELECT * FROM customer_contacts WHERE deleted_at IS NULL AND customer_id = ? ORDER BY id DESC").all(customerId)
    : await db.prepare("SELECT * FROM customer_contacts WHERE deleted_at IS NULL ORDER BY id DESC").all();
  res.json(rows.map(mapCustomerContact));
});

app.post("/api/customer-contacts", async (req, res) => {
  const item = normalizeCustomerContactPayload(req.body);
  if (!item.customerId) {
    res.status(400).json({ message: "请选择客户" });
    return;
  }
  const customer = await db.prepare("SELECT id, name FROM customers WHERE id = ? AND deleted_at IS NULL").get(item.customerId);
  if (!customer) {
    res.status(404).json({ message: "客户不存在或已删除" });
    return;
  }
  if (!item.name) {
    res.status(400).json({ message: "联系人姓名不能为空" });
    return;
  }
  const result = await db.prepare(`
    INSERT INTO customer_contacts
      (customer_id, name, gender, title, mobile, phone, area, address, fax, email, wechat, qq, remark)
    VALUES
      (@customerId, @name, @gender, @title, @mobile, @phone, @area, @address, @fax, @email, @wechat, @qq, @remark)
  `).run(item);
  await writeAudit("create", "customer_contact", String(result.lastInsertId), `${customer.name} / ${item.name}`);
  res.status(201).json(mapCustomerContact(await db.prepare("SELECT * FROM customer_contacts WHERE id = ?").get(result.lastInsertId)));
});

app.patch("/api/customer-contacts/:id", async (req, res) => {
  const id = Number(req.params.id);
  const existing = await db.prepare("SELECT * FROM customer_contacts WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!existing) {
    res.status(404).json({ message: "联系人不存在或已删除" });
    return;
  }
  const item = normalizeCustomerContactPayload(req.body, existing);
  if (!item.name) {
    res.status(400).json({ message: "联系人姓名不能为空" });
    return;
  }
  await db.prepare(`
    UPDATE customer_contacts
    SET name = @name,
        gender = @gender,
        title = @title,
        mobile = @mobile,
        phone = @phone,
        area = @area,
        address = @address,
        fax = @fax,
        email = @email,
        wechat = @wechat,
        qq = @qq,
        remark = @remark,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `).run({ id, ...item });
  await writeAudit(
    "update",
    "customer_contact",
    String(id),
    auditChangeSummary(existing, item, [
      { key: "name", label: "姓名" },
      { key: "mobile", label: "手机" },
      { key: "phone", label: "电话" },
      { key: "area", label: "片区" },
      { key: "address", label: "地址" },
      { key: "remark", label: "备注" }
    ], { entityLabel: "联系人" })
  );
  res.json(mapCustomerContact(await db.prepare("SELECT * FROM customer_contacts WHERE id = ?").get(id)));
});

app.delete("/api/customer-contacts/:id", async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.prepare("SELECT * FROM customer_contacts WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "联系人不存在或已删除" });
    return;
  }
  await db.prepare("UPDATE customer_contacts SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
  await writeAudit("delete", "customer_contact", String(id), row.name);
  res.json({ ok: true });
});

app.get("/api/orders", async (req, res) => {
  const { start, end } = orderListDateBounds(req.query);
  const dispatchView = String(req.query.view || "").trim() === "dispatch";
  const dateCte = start && end
    ? `WITH dispatch_refs AS MATERIALIZED (
      SELECT DISTINCT
        COALESCE(NULLIF(dispatch_row->>'orderNo', ''), NULLIF(dispatch_row->>'order_no', '')) AS order_no,
        COALESCE(NULLIF(dispatch_row->>'dispatchNo', ''), NULLIF(dispatch_row->>'dispatch_no', '')) AS dispatch_no,
        COALESCE(NULLIF(dispatch_row->>'dispatchGroupId', ''), NULLIF(dispatch_row->>'dispatch_group_id', '')) AS dispatch_group_id
      FROM dispatch_plans AS dp
      CROSS JOIN LATERAL jsonb_array_elements(dp.rows_json::jsonb) AS dispatch_row
      WHERE COALESCE(
        NULLIF(dispatch_row->>'date', ''),
        NULLIF(dispatch_row->>'dispatchLoadDate', ''),
        NULLIF(dispatch_row->>'dispatch_load_date', ''),
        dp.plan_date
      ) >= ?
        AND COALESCE(
          NULLIF(dispatch_row->>'date', ''),
          NULLIF(dispatch_row->>'dispatchLoadDate', ''),
          NULLIF(dispatch_row->>'dispatch_load_date', ''),
          dp.plan_date
        ) < ?
    )`
    : "";
  const dateWhere = start && end
    ? `AND (
      (o.order_date >= ? AND o.order_date < ?)
      OR EXISTS (
        SELECT 1
        FROM dispatch_refs AS ref
        WHERE ref.order_no = o.no
          OR (ref.dispatch_no IS NOT NULL AND ref.dispatch_no = o.dispatch_no)
          OR (ref.dispatch_group_id IS NOT NULL AND ref.dispatch_group_id = o.dispatch_group_id)
      )
    )`
    : "";
  const params = start && end ? [start, end, start, end] : [];
  const specialLookup = await loadSpecialCustomerOrderLookup();
  const rows = await db.prepare(`
    ${dateCte}
    SELECT o.* FROM orders AS o
    WHERE o.deleted_at IS NULL
      ${dateWhere}
    ${ORDER_DEFAULT_SORT_SQL}
  `).all(...params);
  const visibleRows = await filterVisibleOrdersForAccount(rows.map(mapOrder), req.account, specialLookup);
  res.json(await hydrateOrderRowsForApi(visibleRows, { start, end, view: dispatchView ? "dispatch" : "" }));
});

function parseDispatchPlanRowsJson(rowsJson = "[]") {
  try {
    const parsed = JSON.parse(rowsJson || "[]");
    return Array.isArray(parsed)
      ? parsed.map((row) => ({
        ...row,
        vehicleSource: normalizeVehicleSource(row?.vehicleSource || row?.vehicle_source || "")
      }))
      : [];
  } catch {
    return [];
  }
}

function parseDispatchPlanRowJson(rowJson = "{}") {
  try {
    const parsed = JSON.parse(rowJson || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function dispatchRowLookupKeys(row = {}) {
  const id = String(row?.id || "").trim();
  const dispatchNo = String(row?.dispatchNo || row?.dispatch_no || "").trim();
  const orderNo = String(row?.orderNo || row?.order_no || "").trim();
  const dispatchGroupId = dispatchRowGroupId(row);
  return [
    id && `id:${id}`,
    dispatchGroupId && `group:${dispatchGroupId}`,
    ...dispatchRowLinkedDispatchNos(row).map((value) => `dispatch:${value}`),
    ...dispatchRowLinkedOrderNos(row).map((value) => `order:${value}`),
    dispatchNo && `dispatch:${dispatchNo}`,
    orderNo && `order:${orderNo}`
  ].filter(Boolean);
}

function dispatchRowReferenceSet(row = {}) {
  return new Set(dispatchRowLookupKeys(row));
}

function dispatchRowMatchesRef(row = {}, ref = {}) {
  const refKeys = dispatchRowReferenceSet(ref);
  return refKeys.size > 0 && dispatchRowLookupKeys(row).some((key) => refKeys.has(key));
}

function dispatchRowLookup(rows = []) {
  const lookup = new Map();
  rows.forEach((row) => {
    dispatchRowLookupKeys(row).forEach((key) => {
      if (!lookup.has(key)) lookup.set(key, row);
    });
  });
  return lookup;
}

function findExistingDispatchRow(row = {}, lookup = new Map()) {
  for (const key of dispatchRowLookupKeys(row)) {
    const existing = lookup.get(key);
    if (existing) return existing;
  }
  return null;
}

function findDispatchRowIndex(row = {}, rows = []) {
  const keys = dispatchRowReferenceSet(row);
  if (!keys.size) return -1;
  return rows.findIndex((item) =>
    dispatchRowMatchesRef(item, row)
  );
}

function dispatchRowText(row = {}, key = "") {
  return String(row?.[key] ?? "").trim();
}

function dispatchRowFieldProvided(row = {}, camelKey = "", snakeKey = "") {
  if (!row || typeof row !== "object") return false;
  return Object.prototype.hasOwnProperty.call(row, camelKey)
    || (snakeKey ? Object.prototype.hasOwnProperty.call(row, snakeKey) : false);
}

function dispatchRowStringField(row = {}, existingRow = null, camelKey = "", snakeKey = "", fallback = "") {
  if (Object.prototype.hasOwnProperty.call(row, camelKey)) return userTextValue(row[camelKey]);
  if (snakeKey && Object.prototype.hasOwnProperty.call(row, snakeKey)) return userTextValue(row[snakeKey]);
  if (existingRow && Object.prototype.hasOwnProperty.call(existingRow, camelKey)) return userTextValue(existingRow[camelKey]);
  if (existingRow && snakeKey && Object.prototype.hasOwnProperty.call(existingRow, snakeKey)) return userTextValue(existingRow[snakeKey]);
  return userTextValue(fallback);
}

function dispatchRowArrayField(row = {}, existingRow = null, camelKey = "", snakeKey = "") {
  const source = Object.prototype.hasOwnProperty.call(row, camelKey)
    ? row[camelKey]
    : snakeKey && Object.prototype.hasOwnProperty.call(row, snakeKey)
      ? row[snakeKey]
      : existingRow && Object.prototype.hasOwnProperty.call(existingRow, camelKey)
        ? existingRow[camelKey]
        : existingRow && snakeKey && Object.prototype.hasOwnProperty.call(existingRow, snakeKey)
          ? existingRow[snakeKey]
          : [];
  let values = [];
  if (Array.isArray(source)) {
    values = source;
  } else {
    const text = String(source || "").trim();
    if (text.startsWith("[")) {
      try {
        const parsed = JSON.parse(text);
        values = Array.isArray(parsed) ? parsed : [];
      } catch {
        values = [];
      }
    } else {
      values = text ? text.split(/[\/／,，;；、]+/) : [];
    }
  }
  return Array.from(new Set(values.map((value) => userTextValue(value)).filter(Boolean)));
}

function dispatchRowGroupId(row = {}) {
  return userTextValue(row?.dispatchGroupId || row?.dispatch_group_id || row?.rowSplitFrom || row?.row_split_from);
}

function dispatchRowLinkedOrderNos(row = {}, includePrimary = true) {
  return compactLookupValues([
    ...(includePrimary ? [row?.orderNo, row?.order_no] : []),
    ...dispatchRowArrayField(row, null, "linkedOrderNos", "linked_order_nos"),
    ...dispatchRowArrayField(row, null, "orderNos", "order_nos")
  ]);
}

function dispatchRowLinkedDispatchNos(row = {}, includePrimary = true) {
  return compactLookupValues([
    ...(includePrimary ? [row?.dispatchNo, row?.dispatch_no] : []),
    ...dispatchRowArrayField(row, null, "linkedDispatchNos", "linked_dispatch_nos"),
    ...dispatchRowArrayField(row, null, "dispatchNos", "dispatch_nos")
  ]);
}

function dispatchRowBooleanField(row = {}, existingRow = null, camelKey = "", snakeKey = "", fallback = false) {
  if (Object.prototype.hasOwnProperty.call(row, camelKey)) return booleanFlag(row[camelKey], fallback);
  if (snakeKey && Object.prototype.hasOwnProperty.call(row, snakeKey)) return booleanFlag(row[snakeKey], fallback);
  if (existingRow && Object.prototype.hasOwnProperty.call(existingRow, camelKey)) return booleanFlag(existingRow[camelKey], fallback);
  if (existingRow && snakeKey && Object.prototype.hasOwnProperty.call(existingRow, snakeKey)) return booleanFlag(existingRow[snakeKey], fallback);
  return fallback;
}

function localTimestampInputValue(date = new Date()) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 19).replace("T", " ");
}

function normalizeTimestampText(value = "") {
  const text = String(value || "").trim();
  const matched = text.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!matched) return "";
  const date = parseInputDate(matched[1]) ? matched[1] : "";
  if (!date) return "";
  if (!matched[2]) return `${date} 00:00:00`;
  return `${date} ${matched[2]}:${matched[3]}:${matched[4] || "00"}`;
}

function dispatchRowTimestampFromId(row = {}) {
  const id = String(row?.id || "").trim();
  const matched = id.match(/(?:^|[-_])(\d{13})(?:$|[-_])/);
  if (!matched) return "";
  const timestamp = Number(matched[1]);
  if (!Number.isFinite(timestamp)) return "";
  const date = new Date(timestamp);
  const year = date.getFullYear();
  if (year < 2020 || year > 2100) return "";
  return localTimestampInputValue(date);
}

function dispatchRowCreatedAt(row = {}, fallbackDate = "") {
  return normalizeTimestampText(row?.createdAt || row?.created_at)
    || dispatchRowTimestampFromId(row)
    || normalizeTimestampText(fallbackDate)
    || `${todayInputValue()} 00:00:00`;
}

function dispatchRowCreatedDate(row = {}, fallbackDate = "") {
  return dispatchRowCreatedAt(row, fallbackDate).slice(0, 10);
}

function dispatchRowBusinessDate(row = {}, fallbackDate = "") {
  const rowDate = String(row?.date || "").trim().slice(0, 10);
  const fallback = String(fallbackDate || "").trim().slice(0, 10);
  return (parseInputDate(rowDate) ? rowDate : "")
    || (parseInputDate(fallback) ? fallback : "");
}

function dispatchRowStatusRank(row = {}) {
  const status = normalizeDispatchPlanStatus(row?.status || row?.dispatch_status || "");
  if (status === "已签收") return 60;
  if (status === "异常滞留") return 55;
  if (status === "通关中") return 50;
  if (status === "已派车") return 40;
  if (status === DISPATCH_PLAN_DEFAULT_STATUS) return 30;
  return status ? 20 : 0;
}

function isPreferredDispatchDateCandidate(candidate, existing) {
  if (!existing) return true;
  if (candidate.priority !== existing.priority) return candidate.priority > existing.priority;
  if (candidate.statusRank !== existing.statusRank) return candidate.statusRank > existing.statusRank;
  if (candidate.date !== existing.date) return candidate.date > existing.date;
  return candidate.createdAt > existing.createdAt;
}

function dispatchRowHasReference(row = {}) {
  return dispatchRowLookupKeys(row).length > 0;
}

function dispatchRowReferenceValue(row = {}, camelKey = "", snakeKey = "") {
  return String(row?.[camelKey] ?? (snakeKey ? row?.[snakeKey] : "") ?? "").trim();
}

function dispatchRowOrderNo(row = {}) {
  return dispatchRowReferenceValue(row, "orderNo", "order_no");
}

function dispatchRowDispatchNo(row = {}) {
  return dispatchRowReferenceValue(row, "dispatchNo", "dispatch_no");
}

function dispatchRowLoadTime(row = {}) {
  return String(row?.loadTime ?? row?.load_time ?? "").trim();
}

async function orderDateFromLinkedDispatchRow(orderNo = "", dispatchNo = "", fallbackDate = "") {
  const normalizedOrderNo = String(orderNo || "").trim();
  const normalizedDispatchNo = String(dispatchNo || "").trim();
  if (!normalizedOrderNo && !normalizedDispatchNo) return String(fallbackDate || "").trim().slice(0, 10);

  let matched = null;
  const recordMatch = (row = {}, planDate = "", priority = 0) => {
    const matches = (normalizedOrderNo && dispatchRowLinkedOrderNos(row).includes(normalizedOrderNo))
      || (normalizedDispatchNo && dispatchRowLinkedDispatchNos(row).includes(normalizedDispatchNo));
    if (!matches) return;
    const createdAt = dispatchRowCreatedAt(row, planDate);
    const candidate = { date: dispatchRowBusinessDate(row, planDate), createdAt, priority, statusRank: dispatchRowStatusRank(row) };
    if (candidate.date && isPreferredDispatchDateCandidate(candidate, matched)) {
      matched = candidate;
    }
  };

  const plans = await db.prepare("SELECT plan_date, rows_json FROM dispatch_plans").all();
  for (const plan of plans) {
    const rows = parseDispatchPlanRowsJson(plan.rows_json);
    rows.forEach((row) => recordMatch(row, plan.plan_date, 2));
  }

	  const recycleRows = await db.prepare(`
	    SELECT plan_date, row_json
	    FROM dispatch_plan_recycle
	    ORDER BY restored_at NULLS FIRST, deleted_at DESC, id DESC
	  `).all();
  for (const recycle of recycleRows) {
    const row = parseDispatchPlanRowJson(recycle.row_json);
    if (dispatchRowHasReference(row)) recordMatch(row, recycle.plan_date, 1);
  }

  if (matched?.date) return matched.date;
  return String(fallbackDate || "").trim().slice(0, 10);
}

function recordOrderDispatchLoadInfoCandidate(lookup = new Map(), row = {}, planDate = "", priority = 0) {
  const date = dispatchRowBusinessDate(row, planDate);
  if (!date) return;
  const keys = dispatchRowLookupKeys(row).filter((key) => key.startsWith("order:") || key.startsWith("dispatch:"));
  if (!keys.length) return;
  const candidate = {
    date,
    loadTime: dispatchRowLoadTime(row),
    createdAt: dispatchRowCreatedAt(row, planDate),
    priority,
    statusRank: dispatchRowStatusRank(row),
    dispatchNo: dispatchRowDispatchNo(row),
    businessType: userTextValue(row.businessType || row.business_type || ""),
    port: normalizePortText(row.port || ""),
    direction: userTextValue(row.direction),
    tonnage: userTextValue(row.tonnage),
    quantity: userTextValue(row.quantity),
    weight: userTextValue(row.weight),
    vehicleSource: normalizeVehicleSource(row.vehicleSource || row.vehicle_source || ""),
    supplier: userTextValue(row.supplier),
    plate: normalizePlateText(row.plate),
    driver: userTextValue(row.driver),
    hkDriver: userTextValue(row.hkDriver || row.hk_driver),
    mainlandDriver: userTextValue(row.mainlandDriver || row.mainland_driver),
    transportMode: normalizeTransportMode(row.transportMode || row.transport_mode || ""),
    loading: userTextValue(row.loading),
    unloading: userTextValue(row.unloading),
    driverText: [
      dispatchRowText(row, "driver"),
      dispatchRowText(row, "hkDriver"),
      dispatchRowText(row, "mainlandDriver")
    ]
      .flatMap((value) => String(value || "").split(/[\/／|｜、]+/))
      .map((value) => String(value || "").trim())
      .filter(Boolean)
      .filter((value, index, list) => list.indexOf(value) === index)
      .join(" / ")
  };
  keys.forEach((key) => {
    const existing = lookup.get(key);
    const candidates = Array.isArray(existing) ? existing : (existing ? [existing] : []);
    const duplicate = candidates.some((item) =>
      item.date === candidate.date
      && item.loadTime === candidate.loadTime
      && item.createdAt === candidate.createdAt
      && item.priority === candidate.priority
      && item.dispatchNo === candidate.dispatchNo
    );
    if (!duplicate) lookup.set(key, [...candidates, candidate]);
  });
}

function orderDispatchCandidateForOrder(order = {}, lookup = new Map()) {
  const orderNo = String(order.no || order.order_no || "").trim();
  const dispatchNo = String(order.dispatchNo || order.dispatch_no || "").trim();
  const candidates = [
    ...(orderNo ? lookup.get(`order:${orderNo}`) || [] : []),
    ...(dispatchNo ? lookup.get(`dispatch:${dispatchNo}`) || [] : [])
  ];
  return Array.from(new Set(candidates)).reduce((best, candidate) => {
    if (!best) return candidate;
    if (candidate.priority !== best.priority) return candidate.priority > best.priority ? candidate : best;
    if (candidate.date !== best.date) return candidate.date > best.date ? candidate : best;
    if (candidate.statusRank !== best.statusRank) return candidate.statusRank > best.statusRank ? candidate : best;
    return candidate.createdAt > best.createdAt ? candidate : best;
  }, null);
}

function orderAssignmentSourceValue(source = {}, key = "", column = "") {
  if (Object.prototype.hasOwnProperty.call(source, key)) return source[key];
  if (column && Object.prototype.hasOwnProperty.call(source, column)) return source[column];
  return "";
}

function orderAssignmentFieldsFromSource(source = {}) {
  return {
    vehicleSource: normalizeVehicleSource(orderAssignmentSourceValue(source, "vehicleSource", "vehicle_source")),
    supplier: userTextValue(orderAssignmentSourceValue(source, "supplier")),
    plate: normalizePlateText(orderAssignmentSourceValue(source, "plate")),
    driver: userTextValue(orderAssignmentSourceValue(source, "driver")),
    hkDriver: userTextValue(orderAssignmentSourceValue(source, "hkDriver", "hk_driver")),
    mainlandDriver: userTextValue(orderAssignmentSourceValue(source, "mainlandDriver", "mainland_driver")),
    transportMode: normalizeTransportMode(orderAssignmentSourceValue(source, "transportMode", "transport_mode"))
  };
}

function applyOrderDispatchAssignment(order = {}, dispatchCandidate = null) {
  if (!dispatchCandidate) return { ...order, ...orderAssignmentFieldsFromSource(order) };
  const current = orderAssignmentFieldsFromSource(order);
  const assignment = orderAssignmentFieldsFromSource(dispatchCandidate);
  // Some older orders were saved as double-driver while their dispatch row
  // still contains the previous single-driver assignment or no mode. Keep the order's
  // relay assignment in that specific conflict so reopening the order does
  // not silently turn it back into a single-driver order.
  const orderUsesRelayDrivers = ["双司机", "口岸转国内车"].includes(current.transportMode);
  const dispatchLacksRelayMode = !assignment.transportMode || assignment.transportMode === "单司机";
  const merged = Object.fromEntries(Object.keys(ORDER_ASSIGNMENT_BASE_FIELDS).map((key) => [
    key,
    orderUsesRelayDrivers && dispatchLacksRelayMode &&
      ["driver", "hkDriver", "mainlandDriver", "transportMode"].includes(key)
      ? current[key] || ""
      : assignment[key] || current[key] || ""
  ]));
  return { ...order, ...merged };
}

async function orderDispatchLoadInfoLookup() {
  return cachedOrderListLookup("order-dispatch-load-info", async () => {
    const lookup = new Map();
    const [plans, recycleRows] = await Promise.all([
      db.prepare("SELECT plan_date, rows_json FROM dispatch_plans").all(),
      db.prepare(`
        SELECT plan_date, row_json
        FROM dispatch_plan_recycle
        ORDER BY restored_at NULLS FIRST, deleted_at DESC, id DESC
      `).all()
    ]);
    for (const plan of plans) {
      parseDispatchPlanRowsJson(plan.rows_json).forEach((row) =>
        recordOrderDispatchLoadInfoCandidate(lookup, row, plan.plan_date, 2)
      );
    }
    for (const recycle of recycleRows) {
      const row = parseDispatchPlanRowJson(recycle.row_json);
      if (dispatchRowHasReference(row)) recordOrderDispatchLoadInfoCandidate(lookup, row, recycle.plan_date, 1);
    }
    return lookup;
  });
}

async function hydrateOrderDispatchLoadInfo(orders = [], options = {}) {
  if (!orders.length) return orders;
  const lookup = await orderDispatchLoadInfoLookup();
  const rangeStart = String(options.start || "").trim().slice(0, 10);
  const rangeEnd = String(options.end || "").trim().slice(0, 10);
  const hasDateRange = Boolean(rangeStart && rangeEnd);
  const dateInRange = (value) => {
    const date = String(value || "").trim().slice(0, 10);
    return hasDateRange && date >= rangeStart && date < rangeEnd;
  };
  const candidatesForKey = (key) => {
    const value = lookup.get(key);
    return Array.isArray(value) ? value : (value ? [value] : []);
  };
  return orders.map((order) => {
    const candidates = [
      ...(order?.no ? candidatesForKey(`order:${order.no}`) : []),
      ...(order?.dispatchNo ? candidatesForKey(`dispatch:${order.dispatchNo}`) : [])
    ];
    const rangeCandidates = hasDateRange ? candidates.filter((candidate) => dateInRange(candidate.date)) : [];
    const matched = (rangeCandidates.length ? rangeCandidates : candidates).reduce((best, candidate) =>
      isPreferredDispatchDateCandidate(candidate, best) ? candidate : best
    , null);
    const assignmentCandidate = orderDispatchCandidateForOrder(order, lookup);
    const orderWithAssignment = applyOrderDispatchAssignment(order, assignmentCandidate);
    const orderDate = String(order?.date || "").trim().slice(0, 10);
    const dispatchLoadDate = hasDateRange && !rangeCandidates.length && dateInRange(orderDate)
      ? orderDate
      : (matched?.date || orderDate);
    return {
      ...orderWithAssignment,
      dispatchNo: String(order?.dispatchNo || matched?.dispatchNo || "").trim(),
      businessType: String(order?.businessType || matched?.businessType || "").trim(),
      port: String(order?.port || matched?.port || "").trim(),
      direction: String(order?.direction || matched?.direction || "").trim(),
      tonnage: String(order?.tonnage || matched?.tonnage || "").trim(),
      quantity: String(order?.quantity || matched?.quantity || "").trim(),
      weight: String(order?.weight || matched?.weight || "").trim(),
      loading: String(order?.loading || "").trim() || String(matched?.loading || "").trim(),
      unloading: String(order?.unloading || "").trim() || String(matched?.unloading || "").trim(),
      dispatchLoadDate,
      dispatchLoadTime: matched?.loadTime || "",
      dispatchDriver: matched?.driverText || ""
    };
  });
}

async function hydrateOrderRowsForApi(orders = [], options = {}) {
  if (!orders.length) return orders;
  if (options.view === "dispatch") {
    return hydrateOrderDispatchLoadInfo(orders, options);
  }
  const [dispatchRows, feeRows, customerShortNames, specialCustomerMap, customerFeatureMap] = await Promise.all([
    hydrateOrderDispatchLoadInfo(orders, options),
    hydrateOrderFees(orders),
    loadCustomerShortNameMap({ category: "运输客户" }),
    loadCustomerSpecialCustomerMap(),
    loadTransportCustomerFeatureMap()
  ]);
  const feesByOrderNo = new Map(feeRows.map((row) => [String(row.no || "").trim(), row]));
  const rows = dispatchRows.map((row) => ({
    ...row,
    fees: feesByOrderNo.get(String(row.no || "").trim())?.fees || [],
    feesLoaded: true,
    feesVersion: feesByOrderNo.get(String(row.no || "").trim())?.feesVersion
  }));
  return rows.map((row) => {
    const customerShortName = shortNameFromMap(row.customerId, customerShortNames)
      || shortNameFromMap(row.customer, customerShortNames)
      || row.customerShortName
      || "";
    const feature = customerFeatureMap.get(String(row.customerId || "").trim())
      || customerFeatureMap.get(String(row.customer || "").trim())
      || customerFeatureMap.get(String(customerShortName || "").trim())
      || {};
    return {
      ...row,
      customerSpecialCustomer:
        booleanFlag(row.customerSpecialCustomer ?? row.customer_special_customer, false)
        || specialCustomerMap.has(String(row.customerId || "").trim())
        || specialCustomerMap.has(String(row.customer || "").trim())
        || specialCustomerMap.has(String(customerShortName || "").trim()),
      customerOperatingUnitEnabled: Boolean(feature.operatingUnitEnabled),
      customerNewOldEnabled: Boolean(feature.newOldEnabled),
      customerSpecialCarEnabled: Boolean(feature.specialCarEnabled),
      customerCustomsDeclarationNoEnabled: Boolean(feature.customsDeclarationNoEnabled),
      customerVatRate: normalizeCustomerVatRate(feature.vatRate),
      customerShortName
    };
  });
}

function dedupeDispatchPlanRows(rows = []) {
  const dedupedRows = [];
  const seenKeys = new Set();
  for (const row of rows) {
    const keys = dispatchRowLookupKeys(row);
    if (!keys.length) continue;
    if (keys.some((key) => seenKeys.has(key))) continue;
    dedupedRows.push(row);
    keys.forEach((key) => seenKeys.add(key));
  }
  return dedupedRows;
}

function normalizeDispatchPlanRow(row = {}, existingRow = null, requestCreator = {}, fallbackDate = "") {
  const item = row && typeof row === "object" ? row : {};
  const creator = dispatchRowCreatorFields(item, existingRow, requestCreator);
  const customerIds = dispatchRowArrayField(item, existingRow, "customerIds", "customer_ids");
  const customerNames = dispatchRowArrayField(item, existingRow, "customerNames", "customer_names");
  const linkedOrderNos = compactLookupValues([
    ...dispatchRowLinkedOrderNos(item),
    ...dispatchRowLinkedOrderNos(existingRow || {}, false)
  ]);
  const linkedDispatchNos = compactLookupValues([
    ...dispatchRowLinkedDispatchNos(item),
    ...dispatchRowLinkedDispatchNos(existingRow || {}, false)
  ]);
  const dispatchGroupId = dispatchRowGroupId(item) || dispatchRowGroupId(existingRow || {});
  const primaryCustomerId = customerIds[0] || dispatchRowStringField(item, existingRow, "customerId", "customer_id");
  const customerDisplay = customerNames.length ? customerNames.join(" / ") : userTextValue(item.customer);
  const loadingLocations = normalizeLocationEntriesFromPayload(
    item,
    "loading",
    item.loading,
    existingRow?.loadingLocations || existingRow?.loading_locations || ""
  );
  const unloadingLocations = normalizeLocationEntriesFromPayload(
    item,
    "unloading",
    item.unloading,
    existingRow?.unloadingLocations || existingRow?.unloading_locations || ""
  );
  return {
    id: String(item.id || ""),
    createdAt: dispatchRowCreatedAt(item.createdAt || item.created_at ? item : (existingRow || item), item.date || existingRow?.date || fallbackDate),
    date: String(fallbackDate || item.date || ""),
    dispatchNo: dispatchRowDispatchNo(item),
    orderNo: dispatchRowOrderNo(item),
    dispatchGroupId,
    linkedOrderNos,
    linkedDispatchNos,
    customerId: primaryCustomerId,
    customer: customerDisplay,
    customerIds,
    customerNames,
    businessType: dispatchRowStringField(item, existingRow, "businessType", "business_type"),
    currency: dispatchRowStringField(item, existingRow, "currency"),
    plate: normalizePlateText(item.plate),
    port: normalizePortText(item.port),
    needsWeighing: dispatchRowBooleanField(item, existingRow, "needsWeighing", "needs_weighing", false),
    direction: userTextValue(item.direction),
    tonnage: userTextValue(item.tonnage),
    quantity: dispatchRowStringField(item, existingRow, "quantity"),
    weight: userTextValue(item.weight),
    loading: composeLocationEntriesText(loadingLocations) || userRawMultilineTextValue(item.loading),
    loadingLocations,
    unloading: composeLocationEntriesText(unloadingLocations) || userRawMultilineTextValue(item.unloading),
    unloadingLocations,
    loadTime: userTextValue(item.loadTime || item.load_time),
    vehicleSource: normalizeVehicleSource(item.vehicleSource || item.vehicle_source),
    supplier: userTextValue(item.supplier),
    transportMode: userTextValue(item.transportMode || item.transport_mode),
    driver: userTextValue(item.driver),
    hkDriver: userTextValue(item.hkDriver || item.hk_driver),
    mainlandDriver: userTextValue(item.mainlandDriver || item.mainland_driver),
    status: userTextValue(item.status),
    previousStatus: userTextValue(item.previousStatus || item.previous_status),
    createdByAccountId: creator.createdByAccountId,
    createdByUsername: creator.createdByUsername,
    createdByName: creator.createdByName,
    note: userTextValue(item.note),
    tripNoEnabled: dispatchRowBooleanField(item, existingRow, "tripNoEnabled", "trip_no_enabled", false) ? 1 : 0,
    tripNo: dispatchRowStringField(item, existingRow, "tripNo", "trip_no"),
    sixSheetEnabled: dispatchRowBooleanField(item, existingRow, "sixSheetEnabled", "six_sheet_enabled", false) ? 1 : 0,
    sixSheetNo: dispatchRowStringField(item, existingRow, "sixSheetNo", "six_sheet_no"),
    rowSplitFrom: userTextValue(item.rowSplitFrom || item.row_split_from || existingRow?.rowSplitFrom || existingRow?.row_split_from)
  };
}

function collapseDispatchPlanLinkedRows(rows = []) {
  const splitGroups = new Map();
  const rowsById = new Map();
  const rowsByDispatchNo = new Map();
  rows.forEach((row) => {
    const id = String(row.id || "").trim();
    const dispatchNo = String(row.dispatchNo || "").trim();
    if (id && !rowsById.has(id)) rowsById.set(id, row);
    if (dispatchNo && !rowsByDispatchNo.has(dispatchNo)) rowsByDispatchNo.set(dispatchNo, row);
    const splitFrom = userTextValue(row.rowSplitFrom);
    if (!splitFrom) return;
    if (!splitGroups.has(splitFrom)) splitGroups.set(splitFrom, []);
    splitGroups.get(splitFrom).push(row);
  });
  if (!splitGroups.size) return rows;

  const replacements = new Map();
  const removed = new Set();
  splitGroups.forEach((members, splitFrom) => {
    const primary = rowsById.get(splitFrom) || rowsByDispatchNo.get(splitFrom) || members[0];
    const groupMembers = [primary, ...members.filter((row) => row !== primary)];
    const dispatchGroupId = dispatchRowGroupId(primary) || splitFrom;
    const customerIds = compactLookupValues(groupMembers.flatMap((row) => dispatchRowArrayField(row, null, "customerIds", "customer_ids")));
    const customerNames = compactLookupValues(groupMembers.flatMap((row) =>
      dispatchRowArrayField(row, null, "customerNames", "customer_names").length
        ? dispatchRowArrayField(row, null, "customerNames", "customer_names")
        : [row.customer]
    ));
    const linkedOrderNos = compactLookupValues(groupMembers.flatMap((row) => dispatchRowLinkedOrderNos(row)));
    const linkedDispatchNos = compactLookupValues(groupMembers.flatMap((row) => dispatchRowLinkedDispatchNos(row)));
    replacements.set(primary, {
      ...primary,
      dispatchGroupId,
      linkedOrderNos,
      linkedDispatchNos,
      customerId: customerIds[0] || primary.customerId || "",
      customer: customerNames.length ? customerNames.join(" / ") : primary.customer || "",
      customerIds,
      customerNames,
      rowSplitFrom: ""
    });
    groupMembers.forEach((row) => {
      if (row !== primary) removed.add(row);
    });
  });

  return rows
    .map((row) => replacements.get(row) || row)
    .filter((row) => !removed.has(row));
}

function dispatchExportNestedRow(row = {}) {
  return row && typeof row === "object" && !Array.isArray(row) ? row : {};
}

function dispatchExportOrderRemark(order = {}) {
  return stripOrderCustomsRemarkText(order.remark || "");
}

function dispatchExportText(...values) {
  for (const value of values) {
    const text = String(value ?? "").trim();
    if (text) return text;
  }
  return "";
}

function dispatchExportOptionalText(...values) {
  for (const value of values) {
    const text = String(value ?? "").trim();
    if (text && !["-", "—", "－"].includes(text)) return text;
  }
  return "";
}

function dispatchExportShortCustomer(row = {}, customerShortNames = new Map()) {
  const order = dispatchExportNestedRow(row.order);
  const customerIds = dispatchRowArrayField(row, order, "customerIds", "customer_ids");
  const customerNames = dispatchRowArrayField(row, order, "customerNames", "customer_names");
  const customerLabels = customerNames.map((name, index) => dispatchExportText(
    customerIds[index] ? customerShortNames.get(customerIds[index]) : "",
    name ? customerShortNames.get(name) : "",
    name
  )).filter(Boolean);
  if (customerLabels.length) return Array.from(new Set(customerLabels)).join(" / ");
  const customerId = dispatchExportText(order.customerId, row.customerId);
  const customerName = dispatchExportText(order.customer, row.customer);
  const candidate = dispatchExportText(
    customerId ? customerShortNames.get(customerId) : "",
    customerName ? customerShortNames.get(customerName) : "",
    order.customerShortName,
    order.shortName,
    row.customerShortName,
    row.shortName
  );
  return candidate || customerName;
}

function dispatchExportShortSupplier(row = {}, supplierShortNames = new Map()) {
  if (!dispatchExportIsOutsourced(row)) return OWN_VEHICLE_SOURCE;
  const order = dispatchExportNestedRow(row.order);
  const supplierId = dispatchExportText(order.supplierId, row.supplierId);
  const supplierName = dispatchExportOptionalText(order.supplier, row.supplier);
  const candidate = dispatchExportText(
    order.supplierShortName,
    row.supplierShortName,
    supplierId ? supplierShortNames.get(supplierId) : "",
    supplierName ? supplierShortNames.get(supplierName) : ""
  );
  return candidate || supplierName;
}

function dispatchExportFirstLocation(value = "") {
  return String(value || "")
    .replace(/\r/g, "\n")
    .split(/[；;]+/)
    .map((item) => item.trim())
    .filter(Boolean)[0] || "";
}

function dispatchExportShortLocation(value = "") {
  return dispatchExportLocationSummary(value);
}

function dispatchExportLocationEntries(row = {}, target = "") {
  const order = dispatchExportNestedRow(row.order);
  const orderLocations = order[`${target}Locations`] || order[`${target}_locations`];
  const rowLocations = row[`${target}Locations`] || row[`${target}_locations`];
  const text = dispatchExportText(row[target], order[target]);
  return normalizeLocationEntries(orderLocations && orderLocations.length ? orderLocations : rowLocations, text);
}

function dispatchExportLocationSummaryFromEntries(entries = []) {
  return normalizeLocationEntries(entries)
    .map((entry) => String(entry.district || entry.city || entry.detail || "").trim())
    .filter(Boolean)
    .join(" + ");
}

function dispatchExportRoute(row = {}) {
  const order = dispatchExportNestedRow(row.order);
  const loading = dispatchExportLocationSummaryFromEntries(dispatchExportLocationEntries(row, "loading"))
    || dispatchExportShortLocation(dispatchExportText(row.loading, order.loading));
  const unloading = dispatchExportLocationSummaryFromEntries(dispatchExportLocationEntries(row, "unloading"))
    || dispatchExportShortLocation(dispatchExportText(row.unloading, order.unloading));
  return [loading, unloading].filter(Boolean).join(" / ") || "-";
}

function dispatchExportTextWidth(value = "") {
  return String(value || "")
    .split(/\r?\n/)
    .reduce((max, line) => {
      const width = Array.from(line).reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? 2 : 1), 0);
      return Math.max(max, width);
    }, 0);
}

function dispatchExportWrappedLineCount(value = "", maxWidth = 34) {
  const lines = String(value || "").split(/\r?\n/);
  const wrappedLines = lines.map((line) => Math.max(1, Math.ceil(dispatchExportTextWidth(line) / maxWidth)));
  return Math.max(1, wrappedLines.reduce((sum, item) => sum + item, 0));
}

function dispatchExportCellDisplayText(value, columnNumber) {
  if (value instanceof Date) {
    if (columnNumber === 2) {
      return `${value.getMonth() + 1}月${value.getDate()}日`;
    }
    return `${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}`;
  }
  return String(value ?? "");
}

function dispatchExportRowHeight(values = [], columnWidths = []) {
  const baseHeight = 20;
  const extraLineHeight = 16;
  const lineCounts = values.map((value, index) => {
    const width = Number(columnWidths[index] || 0);
    const effectiveWidth = Math.max(8, Math.floor(width * 1.1));
    return dispatchExportWrappedLineCount(dispatchExportCellDisplayText(value, index + 1), effectiveWidth);
  });
  const maxLines = Math.max(1, ...lineCounts);
  return Math.min(260, baseHeight + Math.max(0, maxLines - 1) * extraLineHeight);
}

function dispatchExportDateValue(value = "", fallback = "") {
  const text = dispatchExportText(value, fallback);
  const matched = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (matched) return new Date(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3]), 12, 0, 0);
  return parseInputDate(text) || text;
}

function dispatchExportTimeValue(value = "") {
  const matched = String(value || "").trim().match(/(\d{1,2}):(\d{2})(?::\d{2})?/);
  if (!matched) return String(value || "");
  return `${String(Number(matched[1])).padStart(2, "0")}:${matched[2]}`;
}

function dispatchExportPlateGroup(row = {}) {
  const order = dispatchExportNestedRow(row.order);
  return dispatchExportText(row.plate, order.plate);
}

function dispatchExportComparableDate(row = {}) {
  const order = dispatchExportNestedRow(row.order);
  const dateText = dispatchExportText(row.date, order.date);
  const date = parseInputDate(dateText);
  return date ? date.getTime() : Number.POSITIVE_INFINITY;
}

function dispatchExportDateGroupKey(row = {}, fallbackDate = "") {
  const order = dispatchExportNestedRow(row.order);
  const dateText = dispatchExportText(row.date, order.date, fallbackDate);
  const date = parseInputDate(dateText);
  if (!date) return String(dateText || fallbackDate || "").trim();
  return dateInputFromDate(date);
}

function dispatchExportComparableTime(row = {}) {
  const order = dispatchExportNestedRow(row.order);
  const timeText = dispatchExportText(row.loadTime, order.loadTime, order.loadingTime);
  const matched = String(timeText || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!matched) return Number.POSITIVE_INFINITY;
  return Number(matched[1]) * 60 + Number(matched[2]);
}

function dispatchExportVehicleSourceRank(row = {}) {
  const order = dispatchExportNestedRow(row.order);
  const vehicleSource = normalizeVehicleSource(dispatchExportText(order.vehicleSource, row.vehicleSource));
  if (vehicleSource === "汉业物流") return 0;
  if (vehicleSource === "外派车辆") return 1;
  return 2;
}

function dispatchExportIsOutsourced(row = {}) {
  return dispatchExportVehicleSourceRank(row) === 1;
}

function dispatchExportSupplierGroup(row = {}) {
  if (!dispatchExportIsOutsourced(row)) return OWN_VEHICLE_SOURCE;
  const order = dispatchExportNestedRow(row.order);
  return dispatchExportText(order.supplier, row.supplier) || OWN_VEHICLE_SOURCE;
}

function compareDispatchExportRows(left = {}, right = {}) {
  const leftPlate = dispatchExportPlateGroup(left);
  const rightPlate = dispatchExportPlateGroup(right);
  const leftIsLastPlate = leftPlate === "粤ZEJ59港";
  const rightIsLastPlate = rightPlate === "粤ZEJ59港";
  if (leftIsLastPlate !== rightIsLastPlate) return leftIsLastPlate ? 1 : -1;
  const leftOutsourced = dispatchExportIsOutsourced(left);
  const rightOutsourced = dispatchExportIsOutsourced(right);
  if (leftOutsourced !== rightOutsourced) return leftOutsourced ? -1 : 1;

  const leftSupplier = dispatchExportSupplierGroup(left);
  const rightSupplier = dispatchExportSupplierGroup(right);

  if (leftOutsourced) {
    const supplierCompare = String(leftSupplier || "").localeCompare(String(rightSupplier || ""), "zh-Hans-CN", { numeric: true, sensitivity: "base" });
    if (supplierCompare !== 0) return supplierCompare;

    const timeCompare = dispatchExportComparableTime(left) - dispatchExportComparableTime(right);
    if (timeCompare !== 0) return timeCompare;

    const dateCompare = dispatchExportComparableDate(left) - dispatchExportComparableDate(right);
    if (dateCompare !== 0) return dateCompare;
  } else {
    if (!leftPlate && rightPlate) return 1;
    if (!rightPlate && leftPlate) return -1;
    const plateCompare = String(leftPlate || "").localeCompare(String(rightPlate || ""), "zh-Hans-CN", { numeric: true, sensitivity: "base" });
    if (plateCompare !== 0) return plateCompare;

    const dateCompare = dispatchExportComparableDate(left) - dispatchExportComparableDate(right);
    if (dateCompare !== 0) return dateCompare;

    const timeCompare = dispatchExportComparableTime(left) - dispatchExportComparableTime(right);
    if (timeCompare !== 0) return timeCompare;
  }

  const noCompare = dispatchExportText(left.dispatchNo, left.order?.dispatchNo).localeCompare(
    dispatchExportText(right.dispatchNo, right.order?.dispatchNo),
    "zh-Hans-CN",
    { numeric: true, sensitivity: "base" }
  );
  if (noCompare !== 0) return noCompare;

  return (left.__exportIndex ?? 0) - (right.__exportIndex ?? 0);
}

function compareDispatchExportRowsByDate(left = {}, right = {}, fallbackDate = "") {
  const leftDate = dispatchExportDateGroupKey(left, fallbackDate);
  const rightDate = dispatchExportDateGroupKey(right, fallbackDate);
  const leftDateValue = parseInputDate(leftDate)?.getTime() ?? Number.POSITIVE_INFINITY;
  const rightDateValue = parseInputDate(rightDate)?.getTime() ?? Number.POSITIVE_INFINITY;
  if (leftDateValue !== rightDateValue) return leftDateValue - rightDateValue;
  const textCompare = String(leftDate || "").localeCompare(String(rightDate || ""), "zh-Hans-CN", { numeric: true, sensitivity: "base" });
  if (textCompare !== 0) return textCompare;
  return compareDispatchExportRows(left, right);
}

function dispatchExportWorkbookTitle(rows = [], fallbackDate = todayInputValue()) {
  const first = rows.find((row) => dispatchExportText(row?.plate, row?.order?.plate) || dispatchExportText(row?.dispatchNo, row?.order?.dispatchNo)) || rows[0] || {};
  const order = dispatchExportNestedRow(first.order);
  const dateText = dispatchExportText(first.date, order.date, fallbackDate);
  const date = parseInputDate(dateText);
  if (!date) return `${dateText || fallbackDate}汉业公司跟单表`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日汉业公司跟单表`;
}

function dispatchExportRowsForWorkbook(rows = [], fallbackDate = "", customerShortNames = new Map(), supplierShortNames = new Map(), options = {}) {
  const dateGroupKeys = new Set(rows.map((row) => dispatchExportDateGroupKey(row, fallbackDate)).filter(Boolean));
  const multiDayExport = dateGroupKeys.size > 1;
  const sortedRows = [...rows]
    .map((row, index) => ({ ...row, __exportIndex: index }))
    .sort((left, right) => multiDayExport
      ? compareDispatchExportRowsByDate(left, right, fallbackDate)
      : compareDispatchExportRows(left, right)
    );
  const bodyRows = [];
  let previousGroupKey = "";
  let previousDateKey = "";
  let previousOutsourced = false;
  let serialNumber = 0;
  sortedRows.forEach((row) => {
    const dateKey = dispatchExportDateGroupKey(row, fallbackDate);
    const plate = dispatchExportPlateGroup(row);
    const outsourced = dispatchExportIsOutsourced(row);
    const supplierGroup = dispatchExportSupplierGroup(row);
    const groupKey = outsourced ? `outsourced:${supplierGroup}` : `own:${plate}`;
    if (bodyRows.length && (multiDayExport ? dateKey !== previousDateKey || groupKey !== previousGroupKey : groupKey !== previousGroupKey)) {
      const blankRowCount = multiDayExport && dateKey !== previousDateKey
        ? 2
        : (options.spacingMode === "day" || multiDayExport)
        ? (outsourced && previousOutsourced ? 0 : 1)
        : 2;
      for (let index = 0; index < blankRowCount; index += 1) {
        bodyRows.push(null);
      }
    }
    previousGroupKey = groupKey;
    previousDateKey = dateKey;
    previousOutsourced = outsourced;
    serialNumber += 1;
    const order = dispatchExportNestedRow(row.order);
    const vehicleSource = dispatchExportText(order.vehicleSource, row.vehicleSource);
    const supplier = dispatchExportText(order.supplier, row.supplier);
    const hkDriver = dispatchExportText(row.hkDriver, order.hkDriver, row.driver, order.driver);
    const mainlandDriver = dispatchExportText(row.mainlandDriver, order.mainlandDriver);
    const supplierDisplay = dispatchExportOptionalText(order.supplier, row.supplier);
    bodyRows.push([
      serialNumber,
      dispatchExportDateValue(dispatchExportText(row.date, order.date, fallbackDate), fallbackDate),
      dispatchExportShortCustomer(row, customerShortNames),
      dispatchExportText(row.plate, order.plate),
      dispatchExportRoute(row),
      dispatchExportText(order.tonnage, row.tonnage),
      row.quantity,
      hkDriver,
      mainlandDriver,
      dispatchExportText(normalizePortText(order.port), normalizePortText(row.port)),
      dispatchExportText(order.direction, row.direction),
      dispatchExportTimeValue(dispatchExportText(row.loadTime, order.loadTime, order.loadingTime)),
      dispatchExportShortSupplier(row, supplierShortNames),
      supplierDisplay ? "外派" : "",
      dispatchExportText(row.note, dispatchExportOrderRemark(order))
    ]);
  });
  return bodyRows;
}

async function renderDispatchPlanXlsxBuffer(rows = [], title = "", fallbackDate = "", options = {}) {
  const spacingMode = String(options.exportSpacing || "").trim() || "default";
  const customerShortNameRows = await db.prepare(`
    SELECT id, name, short_name
    FROM customers
    WHERE deleted_at IS NULL
      AND type = '客户'
      AND COALESCE(customer_category, '运输客户') <> '报关客户'
    ORDER BY created_at DESC, id DESC
  `).all();
  const customerShortNames = new Map();
  customerShortNameRows.forEach((row) => {
    const shortName = String(row.short_name || "").trim();
    const name = String(row.name || "").trim();
    if (shortName && name) {
      customerShortNames.set(String(row.id || "").trim(), shortName);
      if (!customerShortNames.has(name)) customerShortNames.set(name, shortName);
    }
  });
  const supplierShortNameRows = await db.prepare(`
    SELECT id, name, short_name
    FROM customers
    WHERE deleted_at IS NULL AND type = '供应商'
  `).all();
  const supplierShortNames = new Map();
  supplierShortNameRows.forEach((row) => {
    const shortName = String(row.short_name || "").trim();
    const name = String(row.name || "").trim();
    if (shortName && name) {
      supplierShortNames.set(name, shortName);
      supplierShortNames.set(String(row.id || "").trim(), shortName);
    }
  });
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "汉业管理系统";
  workbook.created = new Date();
  const worksheet = workbook.addWorksheet("排车表");
  const headers = ["序号", "日期", "客户", "车牌", "装/卸", "吨位", "计重", "HK司机", "大陆司机", "口岸", "进/出", "订车时间", "供应商", "外派", "备注"];
  const columnWidths = [6.5, 12, 21, 15.5, 48, 8.5, 18, 12.5, 10.5, 13.5, 9, 10.5, 16, 10.5, 36];
  columnWidths.forEach((width, index) => {
    worksheet.getColumn(index + 1).width = width;
  });
  worksheet.pageSetup = {
    paperSize: 9,
    orientation: "landscape",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    horizontalCentered: true,
    margins: { left: 0.2, right: 0.2, top: 0.3, bottom: 0.3, header: 0.1, footer: 0.1 }
  };
  worksheet.mergeCells("A1:K1");
  const titleCell = worksheet.getCell("A1");
  titleCell.value = title || dispatchExportWorkbookTitle(rows);
  titleCell.font = { name: "SimSun", size: 18 };
  titleCell.alignment = { horizontal: "center", vertical: "middle" };
  titleCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } };
  titleCell.border = { bottom: { style: "medium", color: { argb: "FF000000" } } };
  worksheet.getRow(1).height = 22.5;

  const headerBorder = {
    top: { style: "medium", color: { argb: "FF000000" } },
    left: { style: "medium", color: { argb: "FF000000" } },
    bottom: { style: "medium", color: { argb: "FF000000" } },
    right: { style: "medium", color: { argb: "FF000000" } }
  };
  const bodyBorder = {
    top: { style: "thin", color: { argb: "FF000000" } },
    left: { style: "thin", color: { argb: "FF000000" } },
    bottom: { style: "thin", color: { argb: "FF000000" } },
    right: { style: "thin", color: { argb: "FF000000" } }
  };
  headers.forEach((header, index) => {
    const column = index + 1;
    worksheet.mergeCells(2, column, 3, column);
    const cell = worksheet.getCell(2, column);
    cell.value = header;
    cell.font = { name: "SimSun", size: 14 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFF00" } };
    cell.alignment = { horizontal: "center", vertical: "middle", wrapText: column !== 1 };
    cell.border = headerBorder;
    worksheet.getCell(3, column).border = headerBorder;
  });
  worksheet.getRow(2).height = 18;
  worksheet.getRow(3).height = 18;

  const bodyRows = dispatchExportRowsForWorkbook(rows, fallbackDate, customerShortNames, supplierShortNames, { spacingMode });
  bodyRows.forEach((values, rowIndex) => {
    const excelRow = worksheet.getRow(rowIndex + 4);
    if (!values) {
      excelRow.values = Array(15).fill(null);
      excelRow.height = 16;
      return;
    }
    excelRow.values = values;
    excelRow.height = dispatchExportRowHeight(values, columnWidths);
    excelRow.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
      cell.font = { name: "SimSun", size: 14 };
      cell.alignment = {
        horizontal: columnNumber === 15 ? "left" : "center",
        vertical: "middle",
        wrapText: columnNumber === 5 || columnNumber === 15
      };
      cell.border = bodyBorder;
      if (columnNumber === 2 && cell.value instanceof Date) cell.numFmt = "m\"月\"d\"日\"";
      if (columnNumber === 12 && cell.value instanceof Date) cell.numFmt = "h:mm";
    });
  });

  worksheet.views = [{ state: "frozen", ySplit: 3 }];
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function dispatchRowsEquivalent(left = {}, right = {}) {
  const comparableLocationJson = (row = {}, target = "") => {
    const camelKey = `${target}Locations`;
    const snakeKey = `${target}_locations`;
    const rawValue = Object.prototype.hasOwnProperty.call(row, camelKey)
      ? row[camelKey]
      : (Object.prototype.hasOwnProperty.call(row, snakeKey) ? row[snakeKey] : row?.[target]);
    return locationEntriesJson(normalizeLocationEntries(rawValue, row?.[target] || ""));
  };
	  const keys = [
	    "id",
	    "dispatchNo",
	    "orderNo",
	    "dispatchGroupId",
	    "linkedOrderNos",
	    "linkedDispatchNos",
	    "customerId",
    "customer",
    "businessType",
    "currency",
    "plate",
    "port",
    "needsWeighing",
    "direction",
    "tonnage",
    "quantity",
    "weight",
    "loadTime",
    "vehicleSource",
    "supplier",
    "transportMode",
    "driver",
    "hkDriver",
    "mainlandDriver",
    "status",
    "previousStatus",
    "note",
    "tripNoEnabled",
    "tripNo",
    "sixSheetEnabled",
    "sixSheetNo"
  ];
  const scalarEquivalent = keys.every((key) => {
    if (["needsWeighing", "tripNoEnabled", "sixSheetEnabled"].includes(key)) {
      return booleanFlag(left?.[key], false) === booleanFlag(right?.[key], false);
    }
    return String(left?.[key] ?? "") === String(right?.[key] ?? "");
  });
  return scalarEquivalent
    && comparableLocationJson(left, "loading") === comparableLocationJson(right, "loading")
    && comparableLocationJson(left, "unloading") === comparableLocationJson(right, "unloading");
}

function createDispatchPlanConflictError(message, detail = "") {
  const error = new Error(message);
  error.statusCode = 409;
  error.detail = detail;
  return error;
}

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function mergeDispatchPlanRows(existingRows = [], incomingRows = []) {
  const normalizedExistingRows = dedupeDispatchPlanRows(existingRows);
  const normalizedIncomingRows = dedupeDispatchPlanRows(incomingRows);
  const mergedRows = [];
  const seenExistingKeys = new Set();
  const stats = {
    added: 0,
    updated: 0,
    unchanged: 0,
    staleSkipped: 0,
    conflict: 0
  };

  const existingLookup = dispatchRowLookup(normalizedExistingRows);

  for (const row of normalizedIncomingRows) {
    const existingRow = findExistingDispatchRow(row, existingLookup);
    const rowKeys = dispatchRowLookupKeys(row);
    rowKeys.forEach((key) => seenExistingKeys.add(key));

    if (existingRow) {
      if (dispatchRowsEquivalent(existingRow, row)) {
        mergedRows.push(existingRow);
        stats.unchanged += 1;
      } else {
        mergedRows.push(row);
        stats.updated += 1;
      }
      continue;
    }

    mergedRows.push(row);
    stats.added += 1;
  }

  const protectedRows = normalizedExistingRows.filter((row) =>
    !dispatchRowLookupKeys(row).some((key) => seenExistingKeys.has(key))
  );
  const rows = dedupeDispatchPlanRows([...mergedRows, ...protectedRows]);
  stats.protected = protectedRows.length;
  return { rows, stats };
}

async function lockDispatchPlanDate(date) {
  await db.prepare("SELECT pg_advisory_xact_lock(524458, hashtext(?))").get(`dispatch_plan:${date}`);
}

function dispatchRowOrderSyncKey(row = {}) {
  return [
    "createdAt",
    "date",
    "orderNo",
    "dispatchNo",
    "dispatchGroupId",
    "linkedOrderNos",
    "linkedDispatchNos",
    "customerIds",
    "customerNames",
    "plate",
    "vehicleSource",
    "supplier",
    "transportMode",
    "driver",
    "hkDriver",
	    "mainlandDriver",
	    "loading",
	    "unloading",
	    "loadingLocations",
	    "unloadingLocations",
	    "status",
	    "previousStatus"
	  ].map((key) => {
    if (key.endsWith("Locations")) return `${key}:${locationEntriesJson(row[key])}`;
    if (key === "linkedOrderNos" || key === "linkedDispatchNos" || key === "customerIds" || key === "customerNames") {
      return `${key}:${dispatchRowArrayField(row, null, key, "").join("|")}`;
    }
    return `${key}:${dispatchRowText(row, key)}`;
  }).join("|");
}

function dispatchRowNeedsOrderSync(row = {}, existingRow = null) {
  if (!dispatchRowLinkedOrderNos(row).length && !dispatchRowLinkedDispatchNos(row).length && !dispatchRowGroupId(row)) return false;
  if (!existingRow) return true;
  return dispatchRowOrderSyncKey(row) !== dispatchRowOrderSyncKey(existingRow);
}

function mergeUnchangedDispatchAssignmentFields(row = {}, existingRow = null, baseRow = null) {
  if (!existingRow || !baseRow) return row;
  const merged = { ...row };
  const modeChanged = dispatchRowFieldProvided(baseRow, "transportMode", "transport_mode")
    && orderAssignmentBaseValue("transportMode", orderAssignmentSourceValue(row, "transportMode", "transport_mode"))
      !== orderAssignmentBaseValue("transportMode", orderAssignmentSourceValue(baseRow, "transportMode", "transport_mode"));
  for (const [key, column] of Object.entries(ORDER_ASSIGNMENT_BASE_FIELDS)) {
    if (!dispatchRowFieldProvided(baseRow, key, column) || !dispatchRowFieldProvided(existingRow, key, column)) continue;
    if (modeChanged && ["driver", "hkDriver", "mainlandDriver"].includes(key)) continue;
    const incomingValue = orderAssignmentSourceValue(row, key, column);
    const baselineValue = orderAssignmentSourceValue(baseRow, key, column);
    if (orderAssignmentBaseValue(key, incomingValue) !== orderAssignmentBaseValue(key, baselineValue)) continue;
    // An unchanged field in an old page must not undo an order editor's save.
    merged[key] = orderAssignmentSourceValue(existingRow, key, column);
    if (column !== key && Object.prototype.hasOwnProperty.call(merged, column)) merged[column] = merged[key];
  }
  return merged;
}

function dispatchRowQuantityWasEdited(row, existingRow, baseRow) {
  // The base snapshot is the only way to distinguish an intentional quantity
  // edit from an older page auto-saving a stale row. Without it, preserve the
  // order's current quantity and let the read/export hydration fill the row.
  if (!existingRow || !baseRow || !dispatchRowFieldProvided(row, "quantity")) return false;
  return dispatchRowText(row, "quantity") !== dispatchRowText(baseRow, "quantity");
}

function dispatchRowCreatorFields(row = {}, existingRow = null, requestCreator = {}) {
  if (existingRow) {
    const existingCreator = creatorFieldsFromRecord(existingRow);
    if (creatorFieldsHaveValue(existingCreator)) return existingCreator;
    return creatorFieldsFromRecord(row);
  }
  const incomingCreator = creatorFieldsFromRecord(row);
  return creatorFieldsHaveValue(incomingCreator) ? incomingCreator : requestCreator;
}

function mapDispatchPlanRecord(row = {}) {
  const rows = collapseDispatchPlanLinkedRows(
    dedupeDispatchPlanRows(parseDispatchPlanRowsJson(row.rows_json).map((item) => normalizeDispatchPlanRow(item, null, {}, row.plan_date)))
  );
  return {
    date: row.plan_date,
    rows,
    createdByAccountId: row.created_by_account_id || null,
    createdByUsername: row.created_by_username || "",
    createdByName: row.created_by_display_name || row.created_by_username || "",
    updatedAt: row.updated_at || "",
    version: row.updated_at || ""
  };
}

function normalizeDispatchRecycleRow(row = {}, planDate = todayInputValue()) {
  const item = row && typeof row === "object" ? row : {};
  const creator = creatorFieldsFromRecord(item);
  const customerIds = dispatchRowArrayField(item, null, "customerIds", "customer_ids");
  const customerNames = dispatchRowArrayField(item, null, "customerNames", "customer_names");
  const linkedOrderNos = dispatchRowLinkedOrderNos(item);
  const linkedDispatchNos = dispatchRowLinkedDispatchNos(item);
  const dispatchGroupId = dispatchRowGroupId(item);
  const primaryCustomerId = customerIds[0] || String(item.customerId || item.customer_id || "");
  const customerDisplay = customerNames.length ? customerNames.join(" / ") : userTextValue(item.customer);
  const loadingLocations = normalizeLocationEntriesFromPayload(item, "loading", item.loading);
  const unloadingLocations = normalizeLocationEntriesFromPayload(item, "unloading", item.unloading);
  return {
    id: String(item.id || item.dispatchNo || item.dispatch_no || `dispatch-restored-${Date.now()}`),
    createdAt: dispatchRowCreatedAt(item, planDate),
    dispatchNo: String(item.dispatchNo || item.dispatch_no || ""),
    orderNo: String(item.orderNo || item.order_no || ""),
    dispatchGroupId,
    linkedOrderNos,
    linkedDispatchNos,
    customerId: primaryCustomerId,
    customer: customerDisplay,
    customerIds,
    customerNames,
    businessType: userTextValue(item.businessType || item.business_type),
    currency: userTextValue(item.currency),
    plate: normalizePlateText(item.plate),
    port: normalizePortText(item.port),
    needsWeighing: booleanFlag(item.needsWeighing ?? item.needs_weighing, false),
    direction: userTextValue(item.direction),
    tonnage: userTextValue(item.tonnage),
    quantity: userTextValue(item.quantity ?? ""),
    weight: userTextValue(item.weight),
    loading: composeLocationEntriesText(loadingLocations) || userRawMultilineTextValue(item.loading),
    loadingLocations,
    unloading: composeLocationEntriesText(unloadingLocations) || userRawMultilineTextValue(item.unloading),
    unloadingLocations,
    loadTime: userTextValue(item.loadTime || item.load_time),
    vehicleSource: normalizeVehicleSource(item.vehicleSource || item.vehicle_source),
    supplier: userTextValue(item.supplier),
    transportMode: userTextValue(item.transportMode || item.transport_mode),
    driver: userTextValue(item.driver),
    hkDriver: userTextValue(item.hkDriver || item.hk_driver),
    mainlandDriver: userTextValue(item.mainlandDriver || item.mainland_driver),
    status: userTextValue(item.status),
    previousStatus: userTextValue(item.previousStatus || item.previous_status),
    createdByAccountId: creator.createdByAccountId,
    createdByUsername: creator.createdByUsername,
    createdByName: creator.createdByName,
    note: userTextValue(item.note),
    tripNoEnabled: booleanFlag(item.tripNoEnabled ?? item.trip_no_enabled, false) ? 1 : 0,
    tripNo: String(item.tripNo || item.trip_no || ""),
    sixSheetEnabled: booleanFlag(item.sixSheetEnabled ?? item.six_sheet_enabled, false) ? 1 : 0,
    sixSheetNo: String(item.sixSheetNo || item.six_sheet_no || ""),
    rowSplitFrom: userTextValue(item.rowSplitFrom || item.row_split_from),
    date: String(item.date || planDate || "")
  };
}

function mapDispatchRecycleRecord(row = {}) {
  const planDate = row.plan_date || "";
  const payload = normalizeDispatchRecycleRow(parseDispatchPlanRowJson(row.row_json), planDate);
  return {
    id: row.id,
    date: planDate,
    planDate,
    dispatchNo: row.dispatch_no || payload.dispatchNo || "",
    orderNo: row.order_no || payload.orderNo || "",
    customer: row.customer || payload.customer || "",
    row: payload,
    deletedAt: row.deleted_at || "",
    restoredAt: row.restored_at || ""
  };
}

function dispatchRowMatchesRefs(row = {}, orderNo = "", dispatchNo = "", dispatchGroupId = "") {
  const rowOrderNos = dispatchRowLinkedOrderNos(row);
  const rowDispatchNos = dispatchRowLinkedDispatchNos(row);
  const rowDispatchGroupId = dispatchRowGroupId(row);
  return Boolean(
    (dispatchGroupId && rowDispatchGroupId && rowDispatchGroupId === dispatchGroupId)
    || (orderNo && rowOrderNos.includes(orderNo))
    || (dispatchNo && rowDispatchNos.includes(dispatchNo))
  );
}

function attachDispatchOrderRefs(row = {}, order = {}, sourceRow = row) {
  const orderNo = String(order.no || order.order_no || "").trim();
  const dispatchNo = String(order.dispatchNo || order.dispatch_no || "").trim();
  if (orderNo) row.orderNo = orderNo;
  if (dispatchNo) row.dispatchNo = dispatchNo;
  row.linkedOrderNos = compactLookupValues([
    ...dispatchRowLinkedOrderNos(sourceRow),
    ...dispatchRowLinkedOrderNos(row),
    orderNo
  ]);
  row.linkedDispatchNos = compactLookupValues([
    ...dispatchRowLinkedDispatchNos(sourceRow),
    ...dispatchRowLinkedDispatchNos(row),
    dispatchNo
  ]);
  return row;
}

function attachDispatchOrderRefsToRows(rows = [], sourceRow = {}, order = {}) {
  if (!Array.isArray(rows) || !rows.length) return false;
  const rowId = String(sourceRow.id || sourceRow._id || "").trim();
  const orderRefs = compactLookupValues([
    sourceRow.orderNo,
    sourceRow.order_no,
    ...dispatchRowLinkedOrderNos(sourceRow)
  ]);
  const dispatchRefs = compactLookupValues([
    sourceRow.dispatchNo,
    sourceRow.dispatch_no,
    ...dispatchRowLinkedDispatchNos(sourceRow)
  ]);
  const groupId = dispatchRowGroupId(sourceRow);
  let changed = false;
  rows.forEach((row) => {
    const targetRowId = String(row.id || row._id || "").trim();
    const matches = (
      (rowId && targetRowId && rowId === targetRowId)
      || (groupId && dispatchRowGroupId(row) === groupId)
      || orderRefs.some((orderNo) => dispatchRowLinkedOrderNos(row).includes(orderNo))
      || dispatchRefs.some((dispatchNo) => dispatchRowLinkedDispatchNos(row).includes(dispatchNo))
    );
    if (!matches) return;
    attachDispatchOrderRefs(row, order, sourceRow);
    changed = true;
  });
  return changed;
}

async function recycleDispatchPlanRows(planDate, rows = []) {
  const validRows = rows
    .map((row) => normalizeDispatchRecycleRow(row, planDate))
    .filter((row) => dispatchRowText(row, "dispatchNo") || dispatchRowText(row, "orderNo"));
  if (!validRows.length) return 0;

  const insert = await db.prepare(`
    INSERT INTO dispatch_plan_recycle
      (plan_date, dispatch_no, order_no, customer, row_json, deleted_at)
    VALUES
      (@planDate, @dispatchNo, @orderNo, @customer, @rowJson, CURRENT_TIMESTAMP)
  `);
  for (const row of validRows) {
    await insert.run({
      planDate,
      dispatchNo: row.dispatchNo,
      orderNo: row.orderNo,
      customer: row.customer,
      rowJson: JSON.stringify(row)
    });
  }
  clearOrderListLookupCache();
  return validRows.length;
}

async function restoreDispatchRecycleRecord(recycleId) {
  const recycleRow = await db.prepare("SELECT * FROM dispatch_plan_recycle WHERE id = ? AND restored_at IS NULL").get(recycleId);
  if (!recycleRow) return null;

  const planDate = recycleRow.plan_date;
  await lockDispatchPlanDate(planDate);
  const restoredRow = normalizeDispatchRecycleRow(parseDispatchPlanRowJson(recycleRow.row_json), planDate);
  const plan = await db.prepare("SELECT * FROM dispatch_plans WHERE plan_date = ?").get(planDate);
  const existingRows = parseDispatchPlanRowsJson(plan?.rows_json);
  const alreadyExists = existingRows.some((row) =>
    dispatchRowMatchesRefs(row, restoredRow.orderNo, restoredRow.dispatchNo, restoredRow.dispatchGroupId)
  );
  const nextRows = alreadyExists ? existingRows : [...existingRows, restoredRow];
  const rowsJson = JSON.stringify(nextRows);
  const creator = creatorFieldsFromRecord(restoredRow);
  await upsertDispatchPlanRow(planDate, rowsJson, creator);

  await db.prepare("UPDATE dispatch_plan_recycle SET restored_at = CURRENT_TIMESTAMP WHERE id = ?").run(recycleId);
  const updatedRecycleRow = await db.prepare("SELECT * FROM dispatch_plan_recycle WHERE id = ?").get(recycleId);
  return mapDispatchRecycleRecord(updatedRecycleRow);
}

async function restoreDispatchPlanRowsLinkedToOrder(orderRow = {}) {
  const orderNo = String(orderRow.no || "").trim();
  const dispatchNo = String(orderRow.dispatch_no || orderRow.dispatchNo || "").trim();
  const dispatchGroupId = String(orderRow.dispatch_group_id || orderRow.dispatchGroupId || "").trim();
  if (!orderNo && !dispatchNo && !dispatchGroupId) return [];

  const recycleRows = await db.prepare(`
    SELECT * FROM dispatch_plan_recycle
    WHERE restored_at IS NULL
    ORDER BY deleted_at DESC, id DESC
  `).all();
  const rows = recycleRows.filter((recycleRow) => {
    const row = parseDispatchPlanRowJson(recycleRow.row_json);
    return dispatchRowMatchesRefs(row, orderNo, dispatchNo, dispatchGroupId)
      || dispatchRowMatchesRefs(recycleRow, orderNo, dispatchNo, dispatchGroupId);
  });

  const restored = [];
  for (const row of rows) {
    const item = await restoreDispatchRecycleRecord(row.id);
    if (item) restored.push(item);
  }
  if (restored.length === 0 && dispatchNo) {
    const restoredOrder = orderRow.deleted_at
      ? { ...orderRow, deleted_at: null }
      : await db.prepare("SELECT * FROM orders WHERE no = ?").get(orderNo);
    const synthetic = dispatchRecycleRowFromOrder(restoredOrder);
    await recycleDispatchPlanRows(synthetic.date, [synthetic]);
    const latest = await db.prepare(`
      SELECT id FROM dispatch_plan_recycle
      WHERE restored_at IS NULL
        AND order_no = @orderNo
        AND dispatch_no = @dispatchNo
      ORDER BY id DESC
      LIMIT 1
    `).get({ orderNo, dispatchNo });
    if (latest) {
      const item = await restoreDispatchRecycleRecord(latest.id);
      if (item) restored.push(item);
    }
  }
  return restored;
}

async function syncDispatchPlanRowsStatusForOrder(orderRow = {}, dispatchStatus = "") {
  const normalizedStatus = String(dispatchStatus || "").trim();
  if (!DISPATCH_STATUS_OPTIONS.includes(normalizedStatus)) return 0;
  const orderNo = String(orderRow.no || orderRow.order_no || "").trim();
  const dispatchNo = String(orderRow.dispatch_no || orderRow.dispatchNo || "").trim();
  const dispatchGroupId = String(orderRow.dispatch_group_id || orderRow.dispatchGroupId || "").trim();
  if (!orderNo && !dispatchNo && !dispatchGroupId) return 0;

  const plans = await db.prepare("SELECT plan_date, rows_json FROM dispatch_plans").all();
  let changed = 0;
  for (const plan of plans) {
    await lockDispatchPlanDate(plan.plan_date);
    const rows = parseDispatchPlanRowsJson(plan.rows_json);
    let planChanged = false;
    const nextRows = rows.map((row) => {
      if (!dispatchRowMatchesRefs(row, orderNo, dispatchNo, dispatchGroupId)) return row;
      const previousStatus = normalizeDispatchPlanStatus(row.status);
      if (previousStatus === normalizedStatus) return row;
      planChanged = true;
      changed += 1;
      const isRollbackFromSigned = previousStatus === "已签收"
        && ["通关中", "异常滞留"].includes(normalizedStatus);
      return {
        ...row,
        status: normalizedStatus,
        previousStatus: isRollbackFromSigned
          ? ""
          : (previousStatus && previousStatus !== normalizedStatus ? previousStatus : row.previousStatus || "")
      };
    });
    if (!planChanged) continue;
    await updateDispatchPlanRowsJson(plan.plan_date, JSON.stringify(nextRows));
  }
  return changed;
}

function dispatchRowSingleCustomerReference(row = {}) {
  const customerIds = dispatchRowArrayField(row, null, "customerIds", "customer_ids");
  const customerNames = dispatchRowArrayField(row, null, "customerNames", "customer_names");
  if (customerIds.length > 1 || customerNames.length > 1) return null;
  const customerId = String(row.customerId || row.customer_id || customerIds[0] || "").trim();
  const customerName = String(row.customer || row.customer_name || customerNames[0] || "").trim();
  if (!customerId && !customerName) return null;
  return { customerId, customerName };
}

async function createOrderFromDispatchRowForSync(row = {}, planDate = "", orderStatus = "通关中") {
  const customerRef = dispatchRowSingleCustomerReference(row);
  if (!customerRef) return null;
  const normalizedStatus = normalizeOrderStatus(orderStatus || "通关中", "通关中");
  const payload = {
    no: String(row.orderNo || row.order_no || "").trim(),
    dispatchNo: String(row.dispatchNo || row.dispatch_no || "").trim(),
    dispatchGroupId: dispatchRowGroupId(row),
    date: dispatchRowBusinessDate(row, planDate || todayInputValue()) || String(planDate || todayInputValue()).trim().slice(0, 10),
    customerId: customerRef.customerId,
    customer: customerRef.customerName,
    businessType: userTextValue(row.businessType || row.business_type || "运输"),
    port: normalizePortText(row.port || ""),
    needsWeighing: booleanFlag(row.needsWeighing ?? row.needs_weighing, false),
    direction: userTextValue(row.direction),
    tonnage: userTextValue(row.tonnage),
    currency: userTextValue(row.currency || "港币") || "港币",
    quantity: userTextValue(row.quantity),
    weight: userTextValue(row.weight),
    vehicleSource: normalizeVehicleSource(row.vehicleSource || row.vehicle_source || ""),
    supplier: userTextValue(row.supplier),
    plate: normalizePlateText(row.plate),
    driver: userTextValue(row.driver),
    hkDriver: userTextValue(row.hkDriver || row.hk_driver),
    mainlandDriver: userTextValue(row.mainlandDriver || row.mainland_driver),
    transportMode: normalizeTransportMode(row.transportMode || row.transport_mode || ""),
    loading: userTextValue(row.loading),
    loadingLocations: normalizeLocationEntriesFromPayload(row, "loading", row.loading),
    unloading: userTextValue(row.unloading),
    unloadingLocations: normalizeLocationEntriesFromPayload(row, "unloading", row.unloading),
    status: normalizedStatus,
    remark: userMultilineTextValue(row.note || row.remark || ""),
    tripNoEnabled: booleanFlag(row.tripNoEnabled ?? row.trip_no_enabled, false) ? 1 : 0,
    tripNo: userTextValue(row.tripNo || row.trip_no),
    sixSheetEnabled: booleanFlag(row.sixSheetEnabled ?? row.six_sheet_enabled, false) ? 1 : 0,
    sixSheetNo: userTextValue(row.sixSheetNo || row.six_sheet_no),
    fees: []
  };

  await lockOrderCreation();
  const deletedOrder = await loadDeletedOrderLinkedToDispatchRow(payload);
  if (deletedOrder) {
    await db.prepare("UPDATE orders SET deleted_at = NULL WHERE no = ? AND deleted_at IS NOT NULL").run(deletedOrder.no);
    const restored = await db.prepare("SELECT * FROM orders WHERE no = ?").get(deletedOrder.no);
    return restored ? mapOrder(restored) : null;
  }
  const existingOrders = await loadOrdersLinkedToDispatchRow(payload);
  if (existingOrders.length) {
    const existing = await db.prepare("SELECT * FROM orders WHERE no = ?").get(existingOrders[0].no);
    return existing ? mapOrder(existing) : mapOrder(existingOrders[0]);
  }

  const item = await readOrderPayload(payload);
  if (!(await resolveOrderCustomer(item))) return null;
  item.fees = [];
  await assignOrderBusinessNumbers(item, payload.no, payload.dispatchNo);
  const conflict = await orderBusinessNumberConflict(item.no, item.dispatchNo);
  if (conflict) {
    throw createDispatchPlanConflictError(conflict);
  }
  await writeOrderRow(item, { includeNo: true });
  await saveOrderFees(item.no, item.fees, item.currency);
  const created = await db.prepare("SELECT * FROM orders WHERE no = ?").get(item.no);
  return created ? mapOrder(created) : null;
}

async function loadDeletedOrderLinkedToDispatchRow(row = {}) {
  const support = await orderWriteColumnSupport();
  const orderNo = String(row.orderNo || row.order_no || "").trim();
  const dispatchNo = String(row.dispatchNo || row.dispatch_no || "").trim();
  const dispatchGroupId = String(row.dispatchGroupId || row.dispatch_group_id || "").trim();
  const conditions = [];
  const params = {};
  if (orderNo) {
    conditions.push("no = @orderNo");
    params.orderNo = orderNo;
  }
  if (dispatchNo && support.dispatchNo) {
    conditions.push("dispatch_no = @dispatchNo");
    params.dispatchNo = dispatchNo;
  }
  if (dispatchGroupId && support.dispatchGroupId) {
    conditions.push("dispatch_group_id = @dispatchGroupId");
    params.dispatchGroupId = dispatchGroupId;
  }
  if (!conditions.length) return null;
  return db.prepare(`
    SELECT *
    FROM orders
    WHERE deleted_at IS NOT NULL
      AND (${conditions.join(" OR ")})
    ORDER BY deleted_at DESC, order_date DESC
    LIMIT 1
  `).get(params);
}

function dispatchRecycleRowFromOrder(order = {}) {
  const mapped = mapOrder(order);
  const creator = creatorFieldsFromRecord(order);
  const dispatchStatus = ORDER_STATUS_TO_DISPATCH_STATUS[mapped.status] || "预排";
  return {
    id: `dispatch-restored-${mapped.no || mapped.dispatchNo || Date.now()}`,
    createdAt: mapped.date || todayInputValue(),
    dispatchNo: mapped.dispatchNo,
    orderNo: mapped.no,
    customer: mapped.customer || "",
    plate: mapped.plate || "",
    port: mapped.port || "",
    needsWeighing: booleanFlag(mapped.needsWeighing, false),
    direction: mapped.direction || "",
    tonnage: mapped.tonnage || "",
    quantity: mapped.quantity || "",
	    weight: mapped.weight || "",
	    loading: mapped.loading || "",
	    loadingLocations: mapped.loadingLocations || [],
	    unloading: mapped.unloading || "",
	    unloadingLocations: mapped.unloadingLocations || [],
    loadTime: "",
    vehicleSource: mapped.vehicleSource || "",
    supplier: mapped.supplier || "",
    transportMode: mapped.transportMode || "",
    driver: mapped.transportMode === "单司机" ? (mapped.driver || mapped.hkDriver || "") : "",
    hkDriver: mapped.hkDriver || "",
    mainlandDriver: mapped.mainlandDriver || "",
    status: dispatchStatus,
    previousStatus: "",
    createdByAccountId: creator.createdByAccountId,
    createdByUsername: creator.createdByUsername,
    createdByName: creator.createdByName,
    note: mapped.remark || "",
    date: mapped.date || todayInputValue()
  };
}

async function loadOrdersByDispatchRefs({ orderNos = [], dispatchNos = [], dispatchGroupId = "" } = {}, options = {}) {
  const support = await orderWriteColumnSupport();
  const normalizedOrderNos = compactLookupValues(orderNos);
  const normalizedDispatchNos = compactLookupValues(dispatchNos);
  const groupId = userTextValue(dispatchGroupId);
  const conditions = [];
  const params = [];
  if (groupId && support.dispatchGroupId) {
    conditions.push("dispatch_group_id = ?");
    params.push(groupId);
  }
  if (normalizedOrderNos.length) {
    conditions.push(`no IN (${normalizedOrderNos.map(() => "?").join(",")})`);
    params.push(...normalizedOrderNos);
  }
  if (normalizedDispatchNos.length && support.dispatchNo) {
    conditions.push(`dispatch_no IN (${normalizedDispatchNos.map(() => "?").join(",")})`);
    params.push(...normalizedDispatchNos);
  }
  if (!conditions.length) return [];
  const rows = await db.prepare(`
    SELECT * FROM orders
    WHERE ${options.includeDeleted ? "1=1" : "deleted_at IS NULL"}
      AND (${conditions.join(" OR ")})
    ${ORDER_DEFAULT_SORT_SQL}
  `).all(...params);
  return rows;
}

async function loadOrdersLinkedToDispatchRow(row = {}, options = {}) {
  return loadOrdersByDispatchRefs({
    orderNos: dispatchRowLinkedOrderNos(row),
    dispatchNos: dispatchRowLinkedDispatchNos(row),
    dispatchGroupId: dispatchRowGroupId(row)
  }, options);
}

function dispatchQuantityOrderLookup(orders) {
  const byNo = new Map();
  const byDispatchNo = new Map();
  for (const order of orders) {
    byNo.set(order.no, order);
    if (!order.dispatch_no) continue;
    // A duplicate dispatch number cannot identify an order on its own.
    byDispatchNo.set(order.dispatch_no, byDispatchNo.has(order.dispatch_no) ? null : order);
  }
  return { byNo, byDispatchNo };
}

function dispatchQuantityOrder(row, { byNo, byDispatchNo }) {
  const primary = byNo.get(dispatchRowOrderNo(row)) || byDispatchNo.get(dispatchRowDispatchNo(row));
  if (primary) return primary;
  const linked = new Set([
    ...dispatchRowLinkedOrderNos(row, false).map((no) => byNo.get(no)),
    ...dispatchRowLinkedDispatchNos(row, false).map((no) => byDispatchNo.get(no))
  ].filter(Boolean));
  return linked.size === 1 ? linked.values().next().value : null;
}

async function loadDispatchQuantityOrders(rows, account, specialLookup) {
  const canViewSpecial = requestCanViewSpecialCustomerOrders({ account });
  const visibleRows = canViewSpecial ? rows : rows.filter((row) => !row.orderRestricted);
  const orderNos = compactLookupValues(visibleRows.flatMap((row) => dispatchRowLinkedOrderNos(row)));
  const dispatchNos = compactLookupValues(visibleRows.flatMap((row) => dispatchRowLinkedDispatchNos(row)));
  if (!orderNos.length && !dispatchNos.length) return dispatchQuantityOrderLookup([]);
  const hasDispatchNo = await orderColumnExists("dispatch_no");
  const orders = await db.prepare(`
    SELECT no, ${hasDispatchNo ? "dispatch_no" : "NULL AS dispatch_no"}, quantity, customer_id, customer
    FROM orders
    WHERE deleted_at IS NULL AND (no = ANY(?::text[])${hasDispatchNo ? " OR dispatch_no = ANY(?::text[])" : ""})
  `).all(...(hasDispatchNo ? [orderNos, dispatchNos] : [orderNos]));
  return dispatchQuantityOrderLookup(orders.filter((order) => canViewSpecial || !orderMatchesSpecialCustomer(order, specialLookup)));
}

function resolveDispatchRowQuantity(row, orderLookup) {
  const order = row.orderRestricted ? null : dispatchQuantityOrder(row, orderLookup);
  return {
    ...row,
    quantity: order
      ? dispatchRowText(order, "quantity")
      : dispatchExportText(row.quantity, row.order?.quantity)
  };
}

async function loadOrdersLinkedToOrderRow(orderRow = {}, options = {}) {
  return loadOrdersByDispatchRefs({
    orderNos: [orderRow.no || orderRow.order_no],
    dispatchNos: [orderRow.dispatch_no || orderRow.dispatchNo],
    dispatchGroupId: orderRow.dispatch_group_id || orderRow.dispatchGroupId
  }, options);
}

async function assertOrderRowsCanBeDeleted(orderRows = [], req, specialLookup = null) {
  if (!orderRows.length) return;
  const lookup = specialLookup || await loadSpecialCustomerOrderLookup();
  const visibleRows = await filterVisibleOrdersForAccount(orderRows.map(mapOrder), req.account, lookup);
  if (visibleRows.length !== orderRows.length) {
    throw createHttpError(403, "无权查看该订单");
  }
  if (requestHasAdminOrderDeletePermission(req)) return;
  const blocked = orderRows.find((row) => !NON_ADMIN_DELETABLE_ORDER_STATUSES.has(normalizeOrderStatus(row.status, "")));
  if (blocked) {
    throw createHttpError(403, `${blocked.status || "当前状态"}订单不可删除，只有预排或已派车订单可以删除`);
  }
}

function assertDispatchRowsCanBeDeleted(rows = [], req) {
  if (!rows.length || requestHasAdminOrderDeletePermission(req)) return;
  const blocked = rows.find((row) => !NON_ADMIN_DELETABLE_DISPATCH_STATUSES.has(normalizeDispatchPlanStatus(row.status)));
  if (blocked) {
    throw createHttpError(403, `${normalizeDispatchPlanStatus(blocked.status)}排车单不可删除，只有预排或已派车排车单可以删除`);
  }
}

async function loadDispatchPlanRowsLinkedToOrder(orderRow = {}) {
  const orderNo = String(orderRow.no || orderRow.order_no || "").trim();
  const dispatchNo = String(orderRow.dispatch_no || orderRow.dispatchNo || "").trim();
  const dispatchGroupId = String(orderRow.dispatch_group_id || orderRow.dispatchGroupId || "").trim();
  if (!orderNo && !dispatchNo && !dispatchGroupId) return [];

  const plans = await db.prepare("SELECT plan_date, rows_json FROM dispatch_plans").all();
  return plans.flatMap((plan) =>
    parseDispatchPlanRowsJson(plan.rows_json)
      .filter((row) => dispatchRowMatchesRefs(row, orderNo, dispatchNo, dispatchGroupId))
      .map((row) => ({ ...row, planDate: plan.plan_date }))
  );
}

function deletedOrderRefsPayload(orderRows = []) {
  const mapped = orderRows.map(mapOrder);
  return {
    deletedOrderNos: compactLookupValues(mapped.map((order) => order.no)),
    deletedDispatchNos: compactLookupValues(mapped.map((order) => order.dispatchNo)),
    deletedDispatchGroupIds: compactLookupValues(mapped.map((order) => order.dispatchGroupId))
  };
}

async function syncDispatchPlanRowsToOrders(planDate, rows = [], rowsForPersistence = null, canEditQuantity = () => true) {
  const rowsToSync = rows.filter(({ row }) =>
    dispatchRowLinkedOrderNos(row).length || dispatchRowLinkedDispatchNos(row).length || dispatchRowGroupId(row)
  );
  if (!rowsToSync.length) return 0;

  const plan = await db.prepare("SELECT * FROM dispatch_plans WHERE plan_date = ?").get(planDate);
  const persistedRows = parseDispatchPlanRowsJson(plan?.rows_json);
  const persistedLookup = dispatchRowLookup(persistedRows);
  const persistenceRows = Array.isArray(rowsForPersistence) ? rowsForPersistence : null;
  let persistedRowsChanged = false;
  let synced = 0;
  for (const { row, syncOrderFields, quantityEdited } of rowsToSync) {
    const orderNo = dispatchRowText(row, "orderNo");
    const rowDispatchNo = dispatchRowText(row, "dispatchNo");
    const dispatchGroupId = dispatchRowGroupId(row);
    let linkedOrders = await loadOrdersLinkedToDispatchRow(row);
    const normalizedDispatchStatus = normalizeDispatchPlanStatus(row.status);
    if (syncOrderFields && !linkedOrders.length && normalizedDispatchStatus === "通关中") {
      const createdOrder = await createOrderFromDispatchRowForSync(row, planDate, normalizedDispatchStatus);
      if (createdOrder) {
        linkedOrders = [createdOrder];
        const rowsChanged = persistenceRows
          ? (attachDispatchOrderRefsToRows(persistenceRows, row, createdOrder)
            || (() => {
              const fallbackRow = findExistingDispatchRow(row, persistedLookup);
              return fallbackRow ? attachDispatchOrderRefsToRows(persistenceRows, fallbackRow, createdOrder) : false;
            })())
          : attachDispatchOrderRefsToRows(persistedRows, row, createdOrder);
        const targetRow = findExistingDispatchRow(row, persistedLookup);
        if (targetRow) {
          attachDispatchOrderRefs(targetRow, createdOrder, row);
        }
        persistedRowsChanged = rowsChanged || persistedRowsChanged;
      }
    }
    const quantityOrder = quantityEdited
      ? dispatchQuantityOrder(row, dispatchQuantityOrderLookup(linkedOrders))
      : null;
    for (const order of linkedOrders) {
      if (!order || order.status === "已审核") continue;
      const writesQuantity = order === quantityOrder && canEditQuantity(order);
      if (!syncOrderFields) {
        if (writesQuantity) {
          await db.prepare("UPDATE orders SET quantity = ? WHERE no = ? AND deleted_at IS NULL")
            .run(dispatchRowText(row, "quantity"), order.no);
          clearOrderListLookupCache();
          synced += 1;
        }
        continue;
      }

      const currentOrder = mapOrder(order);
      const transportMode = normalizeTransportMode(row.transportMode || order.transport_mode || "") || order.transport_mode || "";
      const isSingleDriver = transportMode === "单司机";
      const rowDriver = dispatchRowText(row, "driver");
      const rowHkDriver = dispatchRowText(row, "hkDriver");
      const rowMainlandDriver = dispatchRowText(row, "mainlandDriver");
      const driver = isSingleDriver
        ? (rowDriver || rowHkDriver || currentOrder.driver || "")
        : [rowHkDriver || rowDriver, rowMainlandDriver].filter(Boolean).join(" / ");
      const mappedOrderStatus = DISPATCH_STATUS_TO_ORDER_STATUS[normalizeDispatchPlanStatus(row.status)] || order.status || "预排";
      const orderStatus = shouldPreventOrderStatusDowngrade(order.status, mappedOrderStatus)
        ? order.status
        : mappedOrderStatus;
      const shouldUseRowDispatchNo = (orderNo && order.no === orderNo) || (rowDispatchNo && order.dispatch_no === rowDispatchNo);

      await updateOrderRow(order.no, {
        ...currentOrder,
        dispatchNo: shouldUseRowDispatchNo ? (rowDispatchNo || currentOrder.dispatchNo || "") : (currentOrder.dispatchNo || ""),
        dispatchGroupId: dispatchGroupId || currentOrder.dispatchGroupId || "",
        businessType: dispatchRowText(row, "businessType") || currentOrder.businessType || "",
        port: normalizePortText(dispatchRowText(row, "port") || currentOrder.port || ""),
        direction: dispatchRowText(row, "direction") || currentOrder.direction || "",
        tonnage: dispatchRowText(row, "tonnage") || currentOrder.tonnage || "",
        quantity: writesQuantity ? dispatchRowText(row, "quantity") : currentOrder.quantity,
        weight: dispatchRowText(row, "weight") || currentOrder.weight || "",
        needsWeighing: booleanFlag(row.needsWeighing ?? order.needs_weighing, false),
        vehicleSource: normalizeVehicleSource(dispatchRowText(row, "vehicleSource") || currentOrder.vehicleSource || ""),
        supplier: normalizeVehicleSource(dispatchRowText(row, "vehicleSource")) === "外派车辆" ? dispatchRowText(row, "supplier") : "",
        plate: dispatchRowText(row, "plate"),
        driver,
        hkDriver: isSingleDriver ? "" : (rowHkDriver || rowDriver),
        mainlandDriver: isSingleDriver ? "" : rowMainlandDriver,
        transportMode,
        loading: dispatchRowText(row, "loading"),
        loadingLocationsJson: locationEntriesJson(row.loadingLocations),
        unloading: dispatchRowText(row, "unloading"),
        unloadingLocationsJson: locationEntriesJson(row.unloadingLocations),
        remark: dispatchRowText(row, "note") || currentOrder.remark || "",
        status: orderStatus,
        date: dispatchRowBusinessDate(row, planDate || currentOrder.date)
      });
      synced += 1;
    }
  }

  if (persistedRowsChanged) {
    const rowsJson = JSON.stringify(persistenceRows || persistedRows);
    await updateDispatchPlanRowsJson(planDate, rowsJson);
  }

  return synced;
}

async function syncDispatchPlanRowsAssignmentFromOrder(order = {}) {
  const orderNo = userTextValue(order.no);
  const dispatchNo = userTextValue(order.dispatchNo);
  const dispatchGroupId = userTextValue(order.dispatchGroupId);
  if (!orderNo && !dispatchNo && !dispatchGroupId) return 0;
  const assignment = orderAssignmentFieldsFromSource(order);
  if (["双司机", "口岸转国内车"].includes(assignment.transportMode)) assignment.driver = "";
  const plans = await db.prepare("SELECT plan_date, rows_json FROM dispatch_plans").all();
  let changed = 0;
  for (const plan of plans) {
    const rows = parseDispatchPlanRowsJson(plan.rows_json);
    let planChanged = false;
    for (const row of rows) {
      if (!dispatchRowMatchesRefs(row, orderNo, dispatchNo, dispatchGroupId)) continue;
      for (const [key, column] of Object.entries(ORDER_ASSIGNMENT_BASE_FIELDS)) {
        const value = assignment[key];
        if (row[key] !== value) {
          row[key] = value;
          planChanged = true;
        }
        // Older rows may still expose snake_case aliases when a driver is cleared.
        if (column !== key && Object.prototype.hasOwnProperty.call(row, column) && row[column] !== value) {
          row[column] = value;
          planChanged = true;
        }
      }
    }
    if (!planChanged) continue;
    await updateDispatchPlanRowsJson(plan.plan_date, JSON.stringify(rows));
    changed += 1;
  }
  return changed;
}

async function syncDispatchPlanRowsRemarkFromOrder(order = {}) {
  const orderNo = String(order.no || "").trim();
  const dispatchNo = String(order.dispatchNo || "").trim();
  const dispatchGroupId = String(order.dispatchGroupId || "").trim();
  if (!orderNo && !dispatchNo && !dispatchGroupId) return 0;
  const note = stripOrderCustomsRemarkText(order.remark || "");
  const plans = await db.prepare("SELECT plan_date, rows_json FROM dispatch_plans").all();
  let changed = 0;
  for (const plan of plans) {
    const rows = parseDispatchPlanRowsJson(plan.rows_json);
    let planChanged = false;
    rows.forEach((row) => {
      const matches = (orderNo && (
        dispatchRowLinkedOrderNos(row).includes(orderNo)
        || String(row.orderNo || row.order_no || "").trim() === orderNo
      )) || (dispatchNo && (
        dispatchRowLinkedDispatchNos(row).includes(dispatchNo)
        || String(row.dispatchNo || row.dispatch_no || "").trim() === dispatchNo
      )) || (dispatchGroupId && dispatchRowGroupId(row) === dispatchGroupId);
      if (!matches) return;
      if (String(row.note || "") === note) return;
      row.note = note;
      planChanged = true;
    });
    if (!planChanged) continue;
    await updateDispatchPlanRowsJson(plan.plan_date, JSON.stringify(rows));
    changed += 1;
  }
  return changed;
}

async function orderStatusByDispatchReferences(rows = []) {
  const support = await orderWriteColumnSupport();
  const refs = rows
    .flatMap((row) => [
      ...dispatchRowLinkedOrderNos(row).map((orderNo) => ({ orderNo, dispatchNo: "" })),
      ...dispatchRowLinkedDispatchNos(row).map((dispatchNo) => ({ orderNo: "", dispatchNo }))
    ])
    .filter((ref) => ref.orderNo || ref.dispatchNo);
  if (!refs.length) return new Map();
  const conditions = [];
  const params = {};
  refs.forEach((ref, index) => {
    if (ref.orderNo) {
      const key = `orderNo${index}`;
      params[key] = ref.orderNo;
      conditions.push(`no = @${key}`);
    }
    if (ref.dispatchNo && support.dispatchNo) {
      const key = `dispatchNo${index}`;
      params[key] = ref.dispatchNo;
      conditions.push(`dispatch_no = @${key}`);
    }
  });
  if (!conditions.length) return new Map();
  const dispatchNoSelect = support.dispatchNo ? "dispatch_no" : "NULL AS dispatch_no";
  const orders = await db.prepare(`
    SELECT no, ${dispatchNoSelect}, status
    FROM orders
    WHERE deleted_at IS NULL
      AND (${conditions.join(" OR ")})
  `).all(params);
  const map = new Map();
  orders.forEach((order) => {
    const status = normalizeOrderStatus(order.status, "");
    if (!status) return;
    [
      order.no && `order:${order.no}`,
      order.dispatch_no && `dispatch:${order.dispatch_no}`
    ].filter(Boolean).forEach((key) => map.set(key, status));
  });
  return map;
}

function dispatchStatusFromProtectedOrderStatus(orderStatus = "") {
  const status = normalizeOrderStatus(orderStatus, "");
  if (status === "已签收" || status === "已审核") return "已签收";
  if (status === "费用待确认" || status === "缺票据") return "异常滞留";
  if (status === "通关中") return "通关中";
  return "";
}

function dispatchStatusRollbackAllowedFromSignedOrder(orderStatus = "", existingRow = {}, nextStatus = "") {
  if (normalizeOrderStatus(orderStatus, "") !== "已签收") return false;
  if (normalizeDispatchPlanStatus(existingRow?.status) !== "已签收") return false;
  const recordedPreviousStatus = normalizeDispatchPlanStatus(existingRow?.previousStatus || "");
  const fallbackPreviousStatus = recordedPreviousStatus || "通关中";
  return nextStatus === fallbackPreviousStatus
    && ["通关中", "异常滞留"].includes(nextStatus);
}

async function protectDispatchRowsFromOrderDowngrade(rows = [], existingRows = []) {
  const statusMap = await orderStatusByDispatchReferences(rows);
  if (!statusMap.size) return rows;
  const existingLookup = dispatchRowLookup(existingRows);
  return rows.map((row) => {
    const orderStatus = dispatchRowLookupKeys(row)
      .map((key) => statusMap.get(key))
      .filter(Boolean)
      .sort((left, right) => orderStatusRank(right) - orderStatusRank(left))[0] || "";
    const protectedDispatchStatus = dispatchStatusFromProtectedOrderStatus(orderStatus);
    if (!protectedDispatchStatus) return row;
    const currentStatus = normalizeDispatchPlanStatus(row.status);
    const existingRow = findExistingDispatchRow(row, existingLookup);
    const existingStatus = normalizeDispatchPlanStatus(existingRow?.status || "");
    const existingPreviousStatus = normalizeDispatchPlanStatus(existingRow?.previousStatus || "");
    if (dispatchStatusRollbackAllowedFromSignedOrder(orderStatus, existingRow, currentStatus)) {
      return {
        ...row,
        previousStatus: ""
      };
    }
    if (dispatchRowStatusRank({ status: protectedDispatchStatus }) <= dispatchRowStatusRank({ status: currentStatus })) {
      return row;
    }
    return {
      ...row,
      status: protectedDispatchStatus,
      previousStatus: existingStatus === protectedDispatchStatus && existingPreviousStatus && existingPreviousStatus !== protectedDispatchStatus
        ? existingPreviousStatus
        : (currentStatus && currentStatus !== protectedDispatchStatus ? currentStatus : row.previousStatus || "")
    };
  });
}

async function removeDispatchPlanRowsLinkedToOrder(orderRow = {}) {
  const orderNo = String(orderRow.no || "").trim();
  const dispatchNo = String(orderRow.dispatch_no || orderRow.dispatchNo || "").trim();
  const dispatchGroupId = String(orderRow.dispatch_group_id || orderRow.dispatchGroupId || "").trim();
  if (!orderNo && !dispatchNo && !dispatchGroupId) return 0;

  const plans = await db.prepare("SELECT plan_date, rows_json FROM dispatch_plans").all();
  let removed = 0;
  for (const plan of plans) {
    await lockDispatchPlanDate(plan.plan_date);
    const rows = parseDispatchPlanRowsJson(plan.rows_json);
    const rowsToRecycle = rows.filter((row) => dispatchRowMatchesRefs(row, orderNo, dispatchNo, dispatchGroupId));
    const nextRows = rows.filter((row) => !dispatchRowMatchesRefs(row, orderNo, dispatchNo, dispatchGroupId));
    if (nextRows.length === rows.length) continue;
    removed += rows.length - nextRows.length;
    await recycleDispatchPlanRows(plan.plan_date, rowsToRecycle);
    await updateDispatchPlanRowsJson(plan.plan_date, JSON.stringify(nextRows));
  }
  return removed;
}

app.get("/api/dispatch-plans", async (req, res) => {
  const { start, end } = dispatchPlanPeriodBounds(req.query);
  const dateWhere = start && end ? "WHERE plan_date >= ? AND plan_date < ?" : "";
  const params = start && end ? [start, end] : [];
  const records = await db.prepare(`
    SELECT * FROM dispatch_plans
    ${dateWhere}
    ORDER BY plan_date DESC
  `).all(...params);
  const specialLookup = await loadSpecialCustomerOrderLookup();
  res.json(await mapDispatchPlanRecordsForAccount(records, req.account, specialLookup));
});

app.get("/api/dispatch-plans/recycle", async (_req, res) => {
  const rows = await db.prepare(`
    SELECT * FROM dispatch_plan_recycle
    WHERE restored_at IS NULL
    ORDER BY deleted_at DESC, plan_date DESC, id DESC
  `).all();
  const specialLookup = await loadSpecialCustomerOrderLookup();
  const customerShortNames = await loadCustomerShortNameMap({ category: "运输客户" });
  const mappedRows = await Promise.all(rows.map(async (row) => {
    const mapped = mapDispatchRecycleRecord(row);
    return {
      ...mapped,
      customerShortName: shortNameFromMap(row.customer || row.row?.customer || "", customerShortNames),
      operatorName: await latestDeleteOperatorName("dispatch_plan", [
        row.dispatch_no,
        row.order_no,
        row.plan_date
      ])
    };
  }));
  const visibleRows = filterVisibleDispatchRowsForAccount(mappedRows, _req.account, specialLookup);
  res.json(visibleRows);
});

app.post("/api/dispatch-plans/recycle", async (req, res) => {
  const planDate = String(req.body?.date || req.body?.planDate || "").trim();
  const row = req.body?.row && typeof req.body.row === "object" ? req.body.row : null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(planDate) || !row) {
    res.status(400).json({ message: "排车单回收数据无效" });
    return;
  }
  if (!dispatchRowHasReference(row)) {
    res.status(400).json({ message: "排车单缺少排车单号或订单号，无法进入回收站" });
    return;
  }
  const specialLookup = await loadSpecialCustomerOrderLookup();
  if (!requestCanViewSpecialCustomerOrders(req) && orderMatchesSpecialCustomer(row, specialLookup)) {
    res.status(403).json({ message: "无权操作该排车单" });
    return;
  }
  try {
    assertDispatchRowsCanBeDeleted([row], req);
    const linkedOrders = await loadOrdersLinkedToDispatchRow(row);
    await assertOrderRowsCanBeDeleted(linkedOrders, req, specialLookup);
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
    return;
  }

  const result = await db.transaction(async () => {
    await lockDispatchPlanDate(planDate);
    const plan = await db.prepare("SELECT * FROM dispatch_plans WHERE plan_date = ?").get(planDate);
    const rows = parseDispatchPlanRowsJson(plan?.rows_json);
    const matchedRows = rows.filter((item) => dispatchRowMatchesRef(item, row));
    const rowsToRecycle = matchedRows.length ? matchedRows : [row];
    await recycleDispatchPlanRows(planDate, rowsToRecycle);
    if (matchedRows.length && plan) {
      const nextRows = rows.filter((item) => !dispatchRowMatchesRef(item, row));
      await upsertDispatchPlanRow(planDate, JSON.stringify(nextRows));
    }
    const latest = await db.prepare(`
      SELECT * FROM dispatch_plan_recycle
      WHERE plan_date = @planDate
        AND restored_at IS NULL
        AND (
          (@orderNo <> '' AND order_no = @orderNo)
          OR (@dispatchNo <> '' AND dispatch_no = @dispatchNo)
        )
      ORDER BY id DESC
      LIMIT 1
    `).get({
      planDate,
      orderNo: String(row.orderNo || row.order_no || "").trim(),
      dispatchNo: String(row.dispatchNo || row.dispatch_no || "").trim()
    });
    return { latest, removed: matchedRows.length };
  })();

  await writeAudit(
    "delete",
    "dispatch_plan",
    row.dispatchNo || row.orderNo || planDate,
    result.removed ? "移入回收站并删除排车行" : "移入回收站"
  );
  res.status(201).json(mapDispatchRecycleRecord(result.latest));
});

app.delete("/api/dispatch-plans/:date/rows", async (req, res) => {
  const date = String(req.params.date || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ message: "排车日期无效" });
    return;
  }

  const refs = Array.isArray(req.body?.refs) ? req.body.refs : [req.body?.row || req.body || {}];
  const normalizedRefs = refs
    .map((ref) => ({
      id: String(ref?.id || "").trim(),
      dispatchNo: String(ref?.dispatchNo || ref?.dispatch_no || "").trim(),
      orderNo: String(ref?.orderNo || ref?.order_no || "").trim()
    }))
    .filter(dispatchRowHasReference);
  if (!normalizedRefs.length) {
    res.status(400).json({ message: "缺少要删除的排车单号或订单号" });
    return;
  }
  const specialLookup = await loadSpecialCustomerOrderLookup();

  let result;
  try {
    result = await db.transaction(async () => {
      await lockOrderDispatchSync();
      await lockDispatchPlanDate(date);
      const plan = await db.prepare("SELECT * FROM dispatch_plans WHERE plan_date = ?").get(date);
      const rows = parseDispatchPlanRowsJson(plan?.rows_json);
      const rowsToRecycle = rows.filter((row) => normalizedRefs.some((ref) =>
        dispatchRowMatchesRef(row, ref)
      ));
      if (!requestCanViewSpecialCustomerOrders(req) && rowsToRecycle.some((row) => orderMatchesSpecialCustomer(row, specialLookup))) {
        return { removed: 0, saved: plan ? mapDispatchPlanRecord(plan) : { date, rows: [], updatedAt: "" }, forbidden: true };
      }
      if (!rowsToRecycle.length) {
        return { removed: 0, saved: plan ? mapDispatchPlanRecord(plan) : { date, rows: [], updatedAt: "" }, deletedOrders: [] };
      }
      assertDispatchRowsCanBeDeleted(rowsToRecycle, req);
      const linkedOrderMap = new Map();
      for (const row of rowsToRecycle) {
        const linkedOrders = await loadOrdersLinkedToDispatchRow(row);
        linkedOrders.forEach((order) => linkedOrderMap.set(order.no, order));
      }
      const linkedOrders = [...linkedOrderMap.values()];
      await assertOrderRowsCanBeDeleted(linkedOrders, req, specialLookup);
      await recycleDispatchPlanRows(date, rowsToRecycle);
      for (const order of linkedOrders) {
        await db.prepare("UPDATE orders SET deleted_at = CURRENT_TIMESTAMP WHERE no = ? AND deleted_at IS NULL").run(order.no);
      }
      const nextRows = rows.filter((row) => !rowsToRecycle.includes(row));
      const rowsJson = JSON.stringify(nextRows);
      await upsertDispatchPlanRow(date, rowsJson);
      const saved = await db.prepare("SELECT * FROM dispatch_plans WHERE plan_date = ?").get(date);
      return { removed: rowsToRecycle.length, saved, deletedOrders: linkedOrders };
    })();
  } catch (error) {
    if (error?.statusCode) {
      res.status(error.statusCode).json({ message: error.message });
      return;
    }
    throw error;
  }

  if (result.forbidden) {
    res.status(403).json({ message: "无权删除该排车单" });
    return;
  }
  if (result.removed === 0) {
    res.status(404).json({ message: "找不到要删除的排车单" });
    return;
  }
  await writeAudit("delete", "dispatch_plan", date, `显式删除 ${result.removed} 条`);
  const [plan] = await mapDispatchPlanRecordsForAccount([result.saved], req.account, specialLookup);
  res.json({ ok: true, removed: result.removed, plan, ...deletedOrderRefsPayload(result.deletedOrders || []) });
});

app.post("/api/dispatch-plans/export/xlsx", async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length) {
    res.status(400).type("text/plain").send("没有可导出的排车数据");
    return;
  }
  try {
    const specialLookup = await loadSpecialCustomerOrderLookup();
    const visibleRows = filterVisibleDispatchRowsForAccount(rows, req.account, specialLookup);
    if (!visibleRows.length) {
      res.status(400).type("text/plain").send("没有可导出的排车数据");
      return;
    }
    const orderLookup = await loadDispatchQuantityOrders(visibleRows, req.account, specialLookup);
    const exportRows = visibleRows.map((row) => resolveDispatchRowQuantity(row, orderLookup));
    const title = String(req.body?.title || "").trim() || dispatchExportWorkbookTitle(exportRows, String(req.body?.date || ""));
    const buffer = await renderDispatchPlanXlsxBuffer(exportRows, title, String(req.body?.date || ""), {
      exportSpacing: req.body?.exportSpacing
    });
    const date = exportFilenamePart(String(req.body?.date || visibleRows[0]?.order?.date || visibleRows[0]?.date || todayInputValue()).replaceAll("-", ""));
    const scope = String(req.body?.scope || "全部").trim() || "全部";
    const filename = `排车表_${date}_${scope}${visibleRows.length}单.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(buffer);
  } catch (error) {
    console.error(error);
    res.status(500).type("text/plain").send("排车表 Excel 导出失败");
  }
});

app.post("/api/driver-wage-settlements/export/xlsx", async (req, res) => {
  if (!canAccessModule(req.account, "financeWages")) {
    res.status(403).json({ message: "无权导出司机工资单" });
    return;
  }
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length) {
    res.status(400).type("text/plain").send("没有可导出的司机工资数据");
    return;
  }
  try {
    const buffer = await renderDriverWageSettlementXlsxBuffer({
      columns: req.body?.columns,
      rows,
      periodLabel: req.body?.periodLabel,
      summaryNote: req.body?.summaryNote,
      noteLines: req.body?.noteLines,
      paymentLabel: req.body?.paymentLabel,
      exchangeRate: req.body?.exchangeRate,
      advanceHKD: req.body?.advanceHKD,
      advanceRMB: req.body?.advanceRMB,
      advanceIncludedInMisc: req.body?.advanceIncludedInMisc,
      adjustmentsHKD: req.body?.adjustmentsHKD,
      deductionsHKD: req.body?.deductionsHKD,
      parkingReimbursementHKD: req.body?.parkingReimbursementHKD
    });
    const filename = String(req.body?.filename || "").trim() || `司机工资单_${exportFilenamePart(req.body?.driverName || "司机")}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(buffer);
  } catch (error) {
    console.error(error);
    res.status(500).type("text/plain").send(error.message || "司机工资单 Excel 导出失败");
  }
});

app.post("/api/dispatch-plans/recycle/:id/restore", async (req, res) => {
  const id = Number(req.params.id || 0);
  const recycleRow = await db.prepare("SELECT * FROM dispatch_plan_recycle WHERE id = ? AND restored_at IS NULL").get(id);
  if (!recycleRow) {
    res.status(404).json({ message: "回收站内找不到该排车单" });
    return;
  }
  const specialLookup = await loadSpecialCustomerOrderLookup();
  const recycleRecord = mapDispatchRecycleRecord(recycleRow);
  if (!requestCanViewSpecialCustomerOrders(req) && orderMatchesSpecialCustomer(recycleRecord, specialLookup)) {
    res.status(403).json({ message: "无权恢复该排车单" });
    return;
  }
  const restoredRecord = await db.transaction(async () => {
    await lockOrderDispatchSync();
    const payload = normalizeDispatchRecycleRow(parseDispatchPlanRowJson(recycleRow.row_json), recycleRow.plan_date);
    const linkedOrders = await loadOrdersLinkedToDispatchRow(payload, { includeDeleted: true });
    const restoredOrderRows = [];
    for (const order of linkedOrders) {
      await db.prepare("UPDATE orders SET deleted_at = NULL WHERE no = ? AND deleted_at IS NOT NULL").run(order.no);
      const restored = await db.prepare("SELECT * FROM orders WHERE no = ?").get(order.no);
      if (restored) restoredOrderRows.push(mapOrder(restored));
    }
    const restoredOrders = await hydrateOrderRowsForApi(restoredOrderRows);
    const restoredDispatch = await restoreDispatchRecycleRecord(id);
    return { dispatch: restoredDispatch, order: restoredOrders[0] || null, orders: restoredOrders };
  })();
  await writeAudit("restore", "dispatch_plan", recycleRow.dispatch_no || String(id), "从回收站恢复");
  res.json(restoredRecord);
});

app.get("/api/dispatch-plans/:date", async (req, res) => {
  const date = String(req.params.date || "").trim();
  const row = await db.prepare("SELECT * FROM dispatch_plans WHERE plan_date = ?").get(date);
  if (!row) {
    res.json({ date, rows: [], updatedAt: "" });
    return;
  }
  const specialLookup = await loadSpecialCustomerOrderLookup();
  const [record] = await mapDispatchPlanRecordsForAccount([row], req.account, specialLookup);
  res.json(record);
});

app.put("/api/dispatch-plans/:date", async (req, res) => {
  const date = String(req.params.date || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ message: "排车日期无效" });
    return;
  }
  const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
  if (rows.length > 2000) {
    res.status(413).json({ message: "单次保存的排车行过多，请分批保存" });
    return;
  }
  const requestCreator = creatorFieldsFromAccount(req.account);
  const baseRows = Array.isArray(req.body.baseRows) ? req.body.baseRows : [];
  const specialLookup = await loadSpecialCustomerOrderLookup();
  const canViewSpecial = requestCanViewSpecialCustomerOrders(req);
  let result;
  try {
    result = await db.transaction(async () => {
      await lockOrderDispatchSync();
      await lockDispatchPlanDate(date);
      const existingPlan = await db.prepare("SELECT * FROM dispatch_plans WHERE plan_date = ?").get(date);
      const existingRows = parseDispatchPlanRowsJson(existingPlan?.rows_json);
      const existingRowsLookup = dispatchRowLookup(existingRows);
      const baseRowsLookup = dispatchRowLookup(baseRows);
      let staleStatusRows = 0;
      const rowsNeedingOrderSync = [];
      const cleanRows = rows
        .map((row) => {
          const existingRow = findExistingDispatchRow(row, existingRowsLookup);
          const baseRow = findExistingDispatchRow(row, baseRowsLookup);
          const cleanRow = mergeUnchangedDispatchAssignmentFields(
            normalizeDispatchPlanRow(row, existingRow, requestCreator, date), existingRow, baseRow
          );
          const quantityEdited = (canViewSpecial || !orderMatchesSpecialCustomer(cleanRow, specialLookup))
            && dispatchRowQuantityWasEdited(row, existingRow, baseRow);
          if (!quantityEdited && existingRow) cleanRow.quantity = dispatchRowText(existingRow, "quantity");
          if (existingRow && baseRow) {
            const incomingStatus = normalizeDispatchPlanStatus(cleanRow.status);
            const baseStatus = normalizeDispatchPlanStatus(baseRow.status);
            const existingStatus = normalizeDispatchPlanStatus(existingRow.status);
            // A status that is unchanged from the client's base snapshot but
            // already changed on the server is a stale save. Keep the server
            // status so an old auto-save cannot undo a deliberate rollback.
            if (incomingStatus === baseStatus && existingStatus !== baseStatus) {
              cleanRow.status = existingStatus;
              cleanRow.previousStatus = existingRow.previousStatus || "";
              staleStatusRows += 1;
            }
          }
          const syncOrderFields = dispatchRowNeedsOrderSync(cleanRow, existingRow);
          if (dispatchRowHasReference(cleanRow) && (quantityEdited || syncOrderFields)) {
            rowsNeedingOrderSync.push({ row: cleanRow, quantityEdited, syncOrderFields });
          }
          return cleanRow;
        })
        .filter(dispatchRowHasReference);
      const merged = mergeDispatchPlanRows(existingRows, cleanRows);
      const protectedRows = await protectDispatchRowsFromOrderDowngrade(merged.rows, existingRows);
      const savedRows = collapseDispatchPlanLinkedRows(protectedRows);
      const rowsJson = JSON.stringify(savedRows);
      const planCreator = existingPlan && creatorFieldsHaveValue(creatorFieldsFromRecord(existingPlan))
        ? creatorFieldsFromRecord(existingPlan)
        : requestCreator;
      await upsertDispatchPlanRow(date, rowsJson, planCreator);
      await syncDispatchPlanRowsToOrders(
        date, rowsNeedingOrderSync, savedRows,
        (order) => canViewSpecial || !orderMatchesSpecialCustomer(order, specialLookup)
      );
      const saved = await db.prepare("SELECT * FROM dispatch_plans WHERE plan_date = ?").get(date);
      return {
        saved,
        incomingCount: cleanRows.length,
        savedCount: savedRows.length,
        staleStatusRows,
        stats: merged.stats
      };
    })();
  } catch (error) {
    if (error?.statusCode === 409) {
      const latest = await db.prepare("SELECT * FROM dispatch_plans WHERE plan_date = ?").get(date);
      res.status(409).json({
        message: error.message,
        detail: error.detail || "",
        latest: latest
          ? (await mapDispatchPlanRecordsForAccount([latest], req.account, specialLookup))[0]
          : { date, rows: [], updatedAt: "" }
      });
      return;
    }
    throw error;
  }
  await writeAudit(
    "update",
    "dispatch_plan",
    date,
    `修改排车计划：合并保存 ${result.incomingCount} 条，当前 ${result.savedCount} 条，保护 ${result.stats.protected} 条${result.staleStatusRows ? `，忽略旧状态 ${result.staleStatusRows} 条` : ""}${result.stats.staleSkipped ? `，跳过旧快照 ${result.stats.staleSkipped} 条` : ""}`
  );
  const [record] = await mapDispatchPlanRecordsForAccount([result.saved], req.account, specialLookup);
  res.json(record);
});

app.get("/api/orders/recycle", async (_req, res) => {
  const specialLookup = await loadSpecialCustomerOrderLookup();
  const rows = await db.prepare("SELECT * FROM orders WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, order_date DESC").all();
  const visibleRows = await filterVisibleOrdersForAccount(rows.map(mapOrder), _req.account, specialLookup);
  const mappedRows = await hydrateOrderRowsForApi(visibleRows);
  const customerShortNames = await loadCustomerShortNameMap({ category: "运输客户" });
  const rowsWithOperator = await Promise.all(mappedRows.map(async (row) => ({
    ...row,
    customerShortName: shortNameFromMap(row.customerId, customerShortNames)
      || shortNameFromMap(row.customer, customerShortNames)
      || row.customerShortName
      || "",
    operatorName: await latestDeleteOperatorName("order", String(row.no))
  })));
  res.json(rowsWithOperator);
});

app.get("/api/orders/export/csv", async (req, res) => {
  const orderNos = String(req.query.orderNos || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const title = String(req.query.title || "订单导出").trim() || "订单导出";
  const template = await exportTemplateById(req.query.templateId);
  const exchange = normalizeExportExchange(req.query);
  const orders = await loadExportOrders(orderNos, req.account);
  if (orders.length === 0) {
    res.status(400).type("text/plain").send("没有可导出的订单");
    return;
  }
  const body = `\ufeff${await renderOrdersCsv(orders, title, template, exchange)}`;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(orderExportFilename(orders, "csv"))}`);
  await writeAudit("export", "order", orderNos.join(",") || "all", `CSV ${orders.length} 条`);
  res.send(body);
});

app.get("/api/orders/export/excel", async (req, res) => {
  try {
    const orderNos = String(req.query.orderNos || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const title = String(req.query.title || "订单导出").trim() || "订单导出";
    const template = await exportTemplateById(req.query.templateId);
    const exchange = normalizeExportExchange(req.query);
    const orders = await loadExportOrders(orderNos, req.account);
    if (orders.length === 0) {
      res.status(400).type("text/plain").send("没有可导出的订单");
      return;
    }
    const body = await renderOrdersXlsxBuffer(orders, title, template, exchange);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(orderExportFilename(orders, "xlsx"))}`);
    await writeAudit("export", "order", orderNos.join(",") || "all", `Excel ${orders.length} 条`);
    res.send(body);
  } catch (error) {
    console.error("Excel export failed", {
      method: req.method,
      path: req.originalUrl,
      accountId: req.account?.id,
      message: error?.message || String(error),
      stack: error?.stack
    });
    if (!res.headersSent) res.status(500).type("text/plain").send("Excel 导出失败，请稍后重试");
  }
});

app.post("/api/orders/export/excel", async (req, res) => {
  try {
    const orderNos = Array.isArray(req.body.orderNos) ? req.body.orderNos.map(String).filter(Boolean) : [];
    const title = String(req.body.title || "订单导出").trim() || "订单导出";
    const templateMeta = await exportTemplateMetaById(req.body.templateId);
    let template = req.body.template && typeof req.body.template === "object" ? req.body.template : null;
    if (!template && templateMeta?.content) {
      try {
        template = JSON.parse(templateMeta.content);
      } catch {
        template = null;
      }
    }
    const visualTemplate = template?.type === "visual-export-template" ? template : null;
    const exchange = normalizeExportExchange(req.body.exchange);
    const orders = await loadExportOrdersFromRequest(req.body, orderNos, req.account);
    if (orders.length === 0) {
      res.status(400).type("text/plain").send("没有可导出的订单");
      return;
    }
    const useKenfaTemplate = req.body.templateKind === "kenfa"
      || templateMeta?.name === "肯发专用"
      || isKenfaExportTemplatePayload(template);
    const body = useKenfaTemplate
      ? await renderKenfaStatementXlsxBuffer(orders, title, exchange)
      : await renderOrdersXlsxBuffer(orders, title, visualTemplate, exchange, {
        includeReceiptSheet: Boolean(req.body.includeReceiptSheet),
        statementCustomerName: req.body.statementCustomerName || ""
      });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(orderExportFilename(orders, "xlsx"))}`);
    await writeAudit("export", "order", orderNos.join(",") || "snapshot", `Excel ${orders.length} 条`);
    res.send(body);
  } catch (error) {
    console.error("Excel export failed", {
      method: req.method,
      path: req.originalUrl,
      accountId: req.account?.id,
      orderCount: Array.isArray(req.body?.orders) ? req.body.orders.length : 0,
      title: req.body?.title,
      message: error?.message || String(error),
      stack: error?.stack
    });
    if (!res.headersSent) res.status(500).type("text/plain").send("Excel 导出失败，请稍后重试");
  }
});

app.post("/api/orders/export/pdf", async (req, res) => {
  const orderNos = Array.isArray(req.body.orderNos) ? req.body.orderNos.map(String).filter(Boolean) : [];
  const title = String(req.body.title || "订单导出").trim() || "订单导出";
  const template = req.body.template && typeof req.body.template === "object" ? req.body.template : null;
  const exchange = normalizeExportExchange(req.body.exchange);
  const orders = await loadExportOrdersFromRequest(req.body, orderNos, req.account);
  if (orders.length === 0) {
    res.status(400).json({ message: "没有可导出的订单" });
    return;
  }
  await writeAudit("export", "order", orderNos.join(",") || "all", `PDF ${orders.length} 条`);
  await renderOrdersPdf(res, orders, title, template, orderExportFilename(orders, "pdf"), exchange, {
    statementCustomerName: req.body.statementCustomerName || ""
  });
});

app.post("/api/orders/audit", async (req, res) => {
  if (!requestCanManageOrderAudit(req)) {
    res.status(403).json({ message: "只有财务或管理员可以审核订单" });
    return;
  }
  const orderNos = Array.isArray(req.body.orderNos) ? [...new Set(req.body.orderNos.map(String).filter(Boolean))] : [];
  if (orderNos.length === 0) {
    res.status(400).json({ message: "请选择需要审核的订单" });
    return;
  }

  const select = await db.prepare("SELECT * FROM orders WHERE no = ? AND deleted_at IS NULL");
  const blockedRows = [];
  for (const no of orderNos) {
    const row = await select.get(no);
    if (!row) {
      blockedRows.push(`${no}：订单不存在`);
    } else if (row.status !== "已签收") {
      blockedRows.push(`${no}：${row.status || "无状态"}`);
    }
  }
  if (blockedRows.length > 0) {
    res.status(409).json({ message: `只有已签收订单才能审核：${blockedRows.slice(0, 5).join("、")}${blockedRows.length > 5 ? "等" : ""}` });
    return;
  }

  const update = await db.prepare("UPDATE orders SET status = '已审核' WHERE no = ? AND status = '已签收' AND deleted_at IS NULL");
  const updated = [];

  const transaction = db.transaction(async (nos) => {
    for (const no of nos) {
      await update.run(no);
      const row = await select.get(no);
      if (row) {
        await writeAudit("audit", "order", no, "批量审核通过");
        updated.push(mapOrder(row));
      }
    }
  });

  await transaction(orderNos);
  clearOrderListLookupCache();
  res.json(await hydrateOrderRowsForApi(updated));
});

function pickBody(body, camelKey, snakeKey, fallback) {
  if (Object.prototype.hasOwnProperty.call(body, camelKey)) return body[camelKey];
  if (snakeKey && Object.prototype.hasOwnProperty.call(body, snakeKey)) return body[snakeKey];
  return fallback;
}

const ORDER_ASSIGNMENT_BASE_FIELDS = {
  vehicleSource: "vehicle_source",
  supplier: "supplier",
  plate: "plate",
  driver: "driver",
  hkDriver: "hk_driver",
  mainlandDriver: "mainland_driver",
  transportMode: "transport_mode"
};

function orderAssignmentBaseValue(key, value) {
  if (key === "vehicleSource") return normalizeVehicleSource(value);
  if (key === "plate") return normalizePlateText(value);
  if (key === "transportMode") return normalizeTransportMode(value);
  return userTextValue(value);
}

function mergeUnchangedOrderAssignmentFields(body = {}, existing = {}, dispatchAssignment = null) {
  const baseline = body.orderAssignmentBase;
  const hasBaseline = baseline && typeof baseline === "object" && !Array.isArray(baseline);
  if (!dispatchAssignment && !hasBaseline) return body;

  const merged = { ...body };
  // Older clients submit snake_case fields. Promote explicit values, including
  // empty strings, before comparing them with the editor's baseline.
  for (const [key, column] of Object.entries(ORDER_ASSIGNMENT_BASE_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(merged, key) && Object.prototype.hasOwnProperty.call(body, column)) {
      merged[key] = body[column];
    }
  }
  const currentAssignment = applyOrderDispatchAssignment(existing, dispatchAssignment);
  const baseTransportMode = hasBaseline && (Object.prototype.hasOwnProperty.call(baseline, "transportMode")
    || Object.prototype.hasOwnProperty.call(baseline, "transport_mode"))
    ? orderAssignmentSourceValue(baseline, "transportMode", "transport_mode")
    : orderAssignmentSourceValue(existing, "transportMode", "transport_mode");
  const transportModeChanged = Object.prototype.hasOwnProperty.call(merged, "transportMode")
    && orderAssignmentBaseValue("transportMode", merged.transportMode) !== orderAssignmentBaseValue("transportMode", baseTransportMode);
  for (const [key, column] of Object.entries(ORDER_ASSIGNMENT_BASE_FIELDS)) {
    const hasSubmittedValue = Object.prototype.hasOwnProperty.call(merged, key);
    // A mode change also changes the meaning of all three driver fields.
    if (transportModeChanged && hasSubmittedValue && ["driver", "hkDriver", "mainlandDriver"].includes(key)) continue;
    const hasBaselineValue = hasBaseline && (Object.prototype.hasOwnProperty.call(baseline, key)
      || Object.prototype.hasOwnProperty.call(baseline, column));
    const comparisonValue = hasBaselineValue ? orderAssignmentSourceValue(baseline, key, column) : orderAssignmentSourceValue(existing, key, column);
    if (hasSubmittedValue && orderAssignmentBaseValue(key, merged[key]) !== orderAssignmentBaseValue(key, comparisonValue)) continue;
    // Keep the live assignment when this editor did not change that field.
    // The modal can remain open while dispatch management assigns another vehicle.
    // Older clients without a baseline are compared against the stored order value.
    merged[key] = orderAssignmentSourceValue(currentAssignment, key, column) ?? "";
  }
  delete merged.orderAssignmentBase;
  return merged;
}

async function readOrderPayload(body, existing = null) {
  const submittedDateInput = pickBody(body, "date", "order_date", existing?.order_date || "");
  const submittedDate = submittedDateInput || todayInputValue();
  const dispatchNo = userTextValue(pickBody(body, "dispatchNo", "dispatch_no", existing?.dispatch_no || ""));
  const dispatchGroupId = userTextValue(pickBody(body, "dispatchGroupId", "dispatch_group_id", existing?.dispatch_group_id || ""));
  const initialLinkedDate = await orderDateFromLinkedDispatchRow(existing?.no || body.no || "", dispatchNo, submittedDate);
  const dateForNewNumbers = initialLinkedDate || submittedDate;
  const no = existing?.no || body.no || (await nextOrderNo(dateForNewNumbers));
  const resolvedDispatchNo = dispatchNo || (existing ? "" : await nextDispatchNo(dateForNewNumbers));
  const dispatchDate = await orderDateFromLinkedDispatchRow(no, resolvedDispatchNo, dateForNewNumbers);
  const submittedStatus = normalizeOrderStatus(
    pickBody(body, "status", null, existing?.status || "待确认"),
    existing?.status || "待确认"
  );
  const status = existing && shouldPreventOrderStatusDowngrade(existing.status, submittedStatus)
    ? existing.status
    : submittedStatus;
  const vehicleSource = normalizeVehicleSource(pickBody(body, "vehicleSource", "vehicle_source", existing?.vehicle_source || ""));
  const businessTypeInput = pickBody(body, "businessType", "business_type", existing?.business_type || "");
  const currency = userTextValue(pickBody(body, "currency", null, existing?.currency || "港币")) || "港币";
  const transportModeInput = userTextValue(pickBody(body, "transportMode", "transport_mode", existing?.transport_mode || ""));
  const transportMode = normalizeTransportMode(transportModeInput || (vehicleSource === OWN_VEHICLE_SOURCE ? "单司机" : ""))
    || (vehicleSource === OWN_VEHICLE_SOURCE ? "单司机" : "");
  const hasLinkedIdsArray = Object.prototype.hasOwnProperty.call(body || {}, "linkedCustomsBusinessIds")
    || Object.prototype.hasOwnProperty.call(body || {}, "linked_customs_business_ids");
  const linkedCustomsBusinessIds = hasLinkedIdsArray
    ? normalizeLinkedCustomsBusinessIdsInput(
      body.linkedCustomsBusinessIds ?? body.linked_customs_business_ids,
      null
    )
    : normalizeLinkedCustomsBusinessIdsInput(
      existing?.linked_customs_business_ids ?? existing?.linkedCustomsBusinessIds ?? [],
      pickBody(
        body,
        "linkedCustomsBusinessId",
        "linked_customs_business_id",
        existing?.linked_customs_business_id ?? existing?.linkedCustomsBusinessId ?? null
      )
    );
  const linkedCustomsBusinessId = linkedCustomsBusinessIds[0] ? Number(linkedCustomsBusinessIds[0]) : null;
  const loadingText = pickBody(body, "loading", "loading_place", existing?.loading || "");
  const unloadingText = pickBody(body, "unloading", "unloading_place", existing?.unloading || "");
  const loadingLocations = normalizeLocationEntriesFromPayload(body, "loading", loadingText, existing?.loading_locations || "");
  const unloadingLocations = normalizeLocationEntriesFromPayload(body, "unloading", unloadingText, existing?.unloading_locations || "");
  const submittedRemark = userMultilineTextValue(pickBody(body, "remark", null, existing?.remark || ""));
  const hasCustomsDeclarationNos = Object.prototype.hasOwnProperty.call(body || {}, "customsDeclarationNos")
    || Object.prototype.hasOwnProperty.call(body || {}, "customs_declaration_nos");
  const customsDeclarationNos = hasCustomsDeclarationNos
    ? normalizeOrderCustomsDeclarationNos(body.customsDeclarationNos ?? body.customs_declaration_nos)
    : orderCustomsDeclarationNosFromRecord(existing || { remark: submittedRemark });
  return {
    no,
    dispatchNo: resolvedDispatchNo,
    dispatchGroupId,
    linkedCustomsBusinessId: Number.isFinite(linkedCustomsBusinessId) && linkedCustomsBusinessId > 0 ? linkedCustomsBusinessId : null,
    linkedCustomsBusinessIds,
    linkedCustomsBusinessIdsJson: JSON.stringify(linkedCustomsBusinessIds),
    customsDeclarationNos,
    customerId: pickBody(body, "customerId", "customer_id", existing?.customer_id || null),
    customer: userTextValue(pickBody(body, "customer", "customer_name", existing?.customer || "")),
    businessType: userTextValue(businessTypeInput || "运输"),
    port: normalizePortText(pickBody(body, "port", null, existing?.port || "")),
    needsWeighing: booleanFlag(pickBody(body, "needsWeighing", "needs_weighing", existing?.needs_weighing || false), false) ? 1 : 0,
    direction: userTextValue(pickBody(body, "direction", null, existing?.direction || "")),
    tonnage: userTextValue(pickBody(body, "tonnage", null, existing?.tonnage || "")),
    currency,
    quantity: userTextValue(pickBody(body, "quantity", null, existing?.quantity || "")),
    weight: userTextValue(pickBody(body, "weight", null, existing?.weight || "")),
    vehicleSource,
    supplier: userTextValue(pickBody(body, "supplier", null, existing?.supplier || "-") || "-"),
    plate: normalizePlateText(pickBody(body, "plate", null, existing?.plate || "")),
    driver: userTextValue(pickBody(body, "driver", null, existing?.driver || "")),
    hkDriver: userTextValue(pickBody(body, "hkDriver", "hk_driver", existing?.hk_driver || "")),
    mainlandDriver: userTextValue(pickBody(body, "mainlandDriver", "mainland_driver", existing?.mainland_driver || "")),
    transportMode,
    loading: composeLocationEntriesText(loadingLocations) || userRawMultilineTextValue(loadingText),
    loadingLocations,
    loadingLocationsJson: locationEntriesJson(loadingLocations),
    unloading: composeLocationEntriesText(unloadingLocations) || userRawMultilineTextValue(unloadingText),
    unloadingLocations,
    unloadingLocationsJson: locationEntriesJson(unloadingLocations),
    date: dispatchDate || dateForNewNumbers,
    receivableHKD: Number(pickBody(body, "receivableHKD", "hkd_receivable", existing?.receivable_hkd || 0) || 0),
    receivableRMB: Number(pickBody(body, "receivableRMB", "rmb_receivable", existing?.receivable_rmb || 0) || 0),
    status,
    operatingUnit: userTextValue(pickBody(body, "operatingUnit", "operating_unit", existing?.operating_unit || "")),
    newOld: normalizeOrderNewOld(pickBody(body, "newOld", "new_old", existing?.new_old || "")),
    specialCar: booleanFlag(pickBody(body, "specialCar", "special_car", existing?.special_car || false), false),
    remark: stripOrderCustomsDeclarationNosRemark(submittedRemark),
    tripNoEnabled: booleanFlag(pickBody(body, "tripNoEnabled", "trip_no_enabled", existing?.trip_no_enabled || 0), false) ? 1 : 0,
    tripNo: userTextValue(pickBody(body, "tripNo", "trip_no", existing?.trip_no || "")),
    sixSheetEnabled: booleanFlag(pickBody(body, "sixSheetEnabled", "six_sheet_enabled", existing?.six_sheet_enabled || 0), false) ? 1 : 0,
    sixSheetNo: userTextValue(pickBody(body, "sixSheetNo", "six_sheet_no", existing?.six_sheet_no || "")),
    fees: Array.isArray(body.fees) ? body.fees : null,
    _signRequiredValues: {
      dispatchNo,
      businessType: userTextValue(businessTypeInput),
      date: userTextValue(submittedDateInput)
    }
  };
}

function orderWriteEntries(item = {}, support = {}, existing = {}) {
  const loadingLocationsJson = item.loadingLocationsJson || locationEntriesJson(item.loadingLocations || item.loading_locations || []);
  const unloadingLocationsJson = item.unloadingLocationsJson || locationEntriesJson(item.unloadingLocations || item.unloading_locations || []);
  const remark = item.remark ?? existing.remark ?? existing.remarks ?? "";
  const submittedDeclarationNos = item.customsDeclarationNos ?? item.customs_declaration_nos;
  const customsDeclarationNos = submittedDeclarationNos !== undefined && submittedDeclarationNos !== null
    ? orderCustomsDeclarationNosFromColumn(submittedDeclarationNos)
    : orderCustomsDeclarationNosFromRecord({ ...existing, remark });
  const entries = [
    ["customer_id", item.customerId ?? null],
    ["customer", userTextValue(item.customer)],
    ["business_type", userTextValue(item.businessType || "运输")],
    ["port", normalizePortText(item.port)],
    ["needs_weighing", booleanFlag(item.needsWeighing, false) ? 1 : 0],
    ["direction", userTextValue(item.direction)],
    ["tonnage", userTextValue(item.tonnage)],
    ["currency", userTextValue(item.currency)],
    ["quantity", userTextValue(item.quantity)],
    ["weight", userTextValue(item.weight)],
    ["vehicle_source", normalizeVehicleSource(item.vehicleSource)],
    ["supplier", userTextValue(item.supplier)],
    ["plate", normalizePlateText(item.plate)],
    ["driver", userTextValue(item.driver)],
    ["hk_driver", userTextValue(item.hkDriver)],
    ["mainland_driver", userTextValue(item.mainlandDriver)],
    ["transport_mode", userTextValue(item.transportMode)],
    ["loading", userTextValue(item.loading)],
    ["unloading", userTextValue(item.unloading)],
    ["order_date", String(item.date || "").trim()],
    ["receivable_hkd", Number(item.receivableHKD || 0)],
    ["receivable_rmb", Number(item.receivableRMB || 0)],
    ["status", normalizeOrderStatus(item.status, "待确认")],
    ["remark", orderRemarkForStorage(
      userMultilineTextValue(remark),
      customsDeclarationNos,
      Boolean(support.customsDeclarationNos)
    )]
  ];

  if (support.dispatchNo) entries.splice(1, 0, ["dispatch_no", userTextValue(item.dispatchNo ?? existing.dispatchNo ?? existing.dispatch_no)]);
  if (support.dispatchGroupId) entries.splice(2, 0, ["dispatch_group_id", userTextValue(item.dispatchGroupId ?? existing.dispatchGroupId ?? existing.dispatch_group_id)]);
  if (support.customsDeclarationNos) {
    entries.push(["customs_declaration_nos", JSON.stringify(normalizeOrderCustomsDeclarationNos(customsDeclarationNos))]);
  }
  if (support.linkedCustomsBusinessId) entries.splice(entries.findIndex(([column]) => column === "vehicle_source") + 1, 0, ["linked_customs_business_id", item.linkedCustomsBusinessId]);
  if (support.linkedCustomsBusinessIds) {
    const idsJson = item.linkedCustomsBusinessIdsJson
      || JSON.stringify(normalizeLinkedCustomsBusinessIdsInput(item.linkedCustomsBusinessIds, item.linkedCustomsBusinessId));
    entries.splice(entries.findIndex(([column]) => column === "vehicle_source") + 1, 0, ["linked_customs_business_ids", idsJson]);
  }
  if (support.loadingLocations) entries.splice(entries.findIndex(([column]) => column === "loading") + 1, 0, ["loading_locations", loadingLocationsJson]);
  if (support.unloadingLocations) entries.splice(entries.findIndex(([column]) => column === "unloading") + 1, 0, ["unloading_locations", unloadingLocationsJson]);
  if (support.operatingUnit) entries.push(["operating_unit", userTextValue(item.operatingUnit ?? existing.operatingUnit ?? existing.operating_unit)]);
  if (support.newOld) entries.push(["new_old", normalizeOrderNewOld(item.newOld ?? existing.newOld ?? existing.new_old)]);
  if (support.specialCar) entries.push(["special_car", booleanFlag(item.specialCar ?? existing.specialCar ?? existing.special_car, false) ? 1 : 0]);
  if (support.createdByAccountId) entries.push(["created_by_account_id", item.createdByAccountId ?? existing.createdByAccountId ?? existing.created_by_account_id ?? null]);
  if (support.createdByUsername) entries.push(["created_by_username", userTextValue(item.createdByUsername ?? existing.createdByUsername ?? existing.created_by_username)]);
  if (support.createdByName) entries.push(["created_by_display_name", userTextValue(item.createdByName ?? existing.createdByName ?? existing.created_by_display_name)]);
  if (support.tripNoEnabled) entries.push(["trip_no_enabled", booleanFlag(item.tripNoEnabled, false) ? 1 : 0]);
  if (support.tripNo) entries.push(["trip_no", userTextValue(item.tripNo)]);
  if (support.sixSheetEnabled) entries.push(["six_sheet_enabled", booleanFlag(item.sixSheetEnabled, false) ? 1 : 0]);
  if (support.sixSheetNo) entries.push(["six_sheet_no", userTextValue(item.sixSheetNo)]);
  if (support.chargedAt) entries.push(["charged_at", userTextValue(item.chargedAt ?? existing.chargedAt ?? existing.charged_at)]);
  return entries;
}

async function writeOrderRow(item = {}, { includeNo = false } = {}) {
  const support = await orderWriteColumnSupport();
  const entries = orderWriteEntries(item, support);
  if (includeNo) entries.unshift(["no", userTextValue(item.no)]);
  const columns = entries.map(([column]) => column);
  const params = Object.fromEntries(entries.map(([column, value]) => [column, value]));
  const placeholders = columns.map((column) => `@${column}`);
  await db.prepare(`
    INSERT INTO orders (${columns.join(", ")})
    VALUES (${placeholders.join(", ")})
  `).run(params);
  clearOrderListLookupCache();
}

async function updateOrderRow(no, item = {}, { existing = null, includeChargedAt = false } = {}) {
  const support = await orderWriteColumnSupport();
  const entries = orderWriteEntries(item, support, existing || item)
    .filter(([column]) => column !== "no" && (includeChargedAt || column !== "charged_at"));
  const columns = entries.map(([column]) => column);
  const params = Object.fromEntries(entries.map(([column, value]) => [column, value]));
  params.no = userTextValue(no);
  if (!columns.length) return { changes: 0 };
  const assignments = columns.map((column) => `${column} = @${column}`);
  const result = await db.prepare(`
    UPDATE orders
    SET ${assignments.join(", ")}
    WHERE no = @no AND deleted_at IS NULL
  `).run(params);
  clearOrderListLookupCache();
  return result;
}

async function upsertDispatchPlanRow(date = "", rowsJson = "[]", creator = {}) {
  const support = await dispatchPlanWriteColumnSupport();
  const columns = ["plan_date", "rows_json"];
  const values = ["@planDate", "@rowsJson"];
  const params = {
    planDate: String(date || "").trim(),
    rowsJson: String(rowsJson || "[]")
  };
  if (support.createdByAccountId) {
    columns.push("created_by_account_id");
    values.push("@createdByAccountId");
    params.createdByAccountId = creator.createdByAccountId ?? null;
  }
  if (support.createdByUsername) {
    columns.push("created_by_username");
    values.push("@createdByUsername");
    params.createdByUsername = userTextValue(creator.createdByUsername);
  }
  if (support.createdByName) {
    columns.push("created_by_display_name");
    values.push("@createdByName");
    params.createdByName = userTextValue(creator.createdByName);
  }
  const updateSets = ["rows_json = excluded.rows_json"];
  if (support.updatedAt) updateSets.push("updated_at = CURRENT_TIMESTAMP");
  await db.prepare(`
    INSERT INTO dispatch_plans (${columns.join(", ")})
    VALUES (${values.join(", ")})
    ON CONFLICT(plan_date) DO UPDATE SET ${updateSets.join(", ")}
  `).run(params);
  clearOrderListLookupCache();
}

async function updateDispatchPlanRowsJson(planDate, rowsJson = "[]") {
  const support = await dispatchPlanWriteColumnSupport();
  const updateParts = ["rows_json = ?"];
  if (support.updatedAt) updateParts.push("updated_at = CURRENT_TIMESTAMP");
  await db.prepare(`
    UPDATE dispatch_plans
    SET ${updateParts.join(", ")}
    WHERE plan_date = ?
  `).run(String(rowsJson || "[]"), planDate);
  clearOrderListLookupCache();
}

async function assignOrderBusinessNumbers(item, requestedNo = "", requestedDispatchNo = "") {
  const no = String(requestedNo || "").trim();
  const dispatchNo = String(requestedDispatchNo || "").trim();
  const date = normalizeBusinessNoDate(item.date || todayInputValue());
  item.no = no || await nextOrderNo(date);
  item.dispatchNo = dispatchNo || await nextDispatchNo(date);
}

async function lockOrderCreation() {
  await db.prepare("SELECT pg_advisory_xact_lock(?)").get(ORDER_CREATE_LOCK_ID);
}

async function lockOrderDispatchSync() {
  await db.prepare("SELECT pg_advisory_xact_lock(?)").get(ORDER_DISPATCH_SYNC_LOCK_ID);
}

async function orderBusinessNumberConflict(no = "", dispatchNo = "") {
  const orderNo = String(no || "").trim();
  const dispatch = String(dispatchNo || "").trim();
  const existingOrder = await db.prepare(`
    SELECT no, dispatch_no, deleted_at
    FROM orders
    WHERE no = @orderNo
       OR (@dispatchNo <> '' AND dispatch_no = @dispatchNo)
    LIMIT 1
  `).get({ orderNo, dispatchNo: dispatch });
  if (existingOrder?.no === orderNo) return `订单号 ${orderNo} 已存在`;
  if (dispatch && existingOrder?.dispatch_no === dispatch) return `排车单号 ${dispatch} 已存在`;

  const recycleRow = await db.prepare(`
    SELECT order_no, dispatch_no
    FROM dispatch_plan_recycle
    WHERE (@orderNo <> '' AND order_no = @orderNo)
       OR (@dispatchNo <> '' AND dispatch_no = @dispatchNo)
    LIMIT 1
  `).get({ orderNo, dispatchNo: dispatch });
  if (recycleRow?.order_no === orderNo) return `订单号 ${orderNo} 已在回收站中`;
  if (dispatch && recycleRow?.dispatch_no === dispatch) return `排车单号 ${dispatch} 已在回收站中`;
  return "";
}

async function resolveOrderCustomer(item) {
  const customerId = String(item.customerId || "").trim();
  const customerName = String(item.customer || "").trim();
  const hasSpecialCustomerColumn = await customerColumnExists("special_customer");
  const requirementSupport = await customerRequirementColumnSupport();
  const customerRequirementSelect = [
    requirementSupport.tripNoRequired ? "trip_no_required" : "NULL AS trip_no_required",
    requirementSupport.sixSheetNoRequired ? "six_sheet_no_required" : "NULL AS six_sheet_no_required"
  ].join(", ");
  const specialCustomerSelect = hasSpecialCustomerColumn ? ", special_customer" : "";
  let customer = null;

  if (customerId) {
    customer = await db.prepare(`
      SELECT id, name, short_name, ${customerRequirementSelect}${specialCustomerSelect}
      FROM customers
      WHERE id = ?
        AND deleted_at IS NULL
        AND type = '客户'
        AND COALESCE(customer_category, '运输客户') <> '报关客户'
    `).get(customerId);
  }

  if (!customer && customerName) {
    customer = await db.prepare(`
      SELECT id, name, short_name, ${customerRequirementSelect}${specialCustomerSelect}
      FROM customers
      WHERE deleted_at IS NULL
        AND type = '客户'
        AND COALESCE(customer_category, '运输客户') <> '报关客户'
        AND (name = ? OR short_name = ?)
      LIMIT 1
    `).get(customerName, customerName);
  }

  if (!customer) {
    return false;
  }

  item.customerId = customer.id;
  item.customer = customer.name;
  item._resolvedCustomer = customer;
  return true;
}

async function loadSpecialCustomerOrderLookup() {
  return cachedOrderListLookup("special-customer-orders", async () => {
    if (!(await customerColumnExists("special_customer"))) {
      return {
        ids: new Set(),
        names: new Set(),
        shortNames: new Set(),
        orderNos: new Set(),
        dispatchNos: new Set()
      };
    }
    const [rows, orderRows] = await Promise.all([
      db.prepare(`
        SELECT id, name, short_name
        FROM customers
        WHERE deleted_at IS NULL
          AND type = '客户'
          AND COALESCE(special_customer, false) = true
      `).all(),
      db.prepare(`
        SELECT orders.no, orders.dispatch_no
        FROM orders
        INNER JOIN customers ON customers.id = orders.customer_id
        WHERE customers.deleted_at IS NULL
          AND customers.type = '客户'
          AND COALESCE(customers.special_customer, false) = true
      `).all()
    ]);
    return {
      ids: new Set(rows.map((row) => String(row.id || "").trim()).filter(Boolean)),
      names: new Set(rows.map((row) => String(row.name || "").trim()).filter(Boolean)),
      shortNames: new Set(rows.map((row) => String(row.short_name || "").trim()).filter(Boolean)),
      orderNos: new Set(orderRows.map((row) => String(row.no || "").trim()).filter(Boolean)),
      dispatchNos: new Set(orderRows.map((row) => String(row.dispatch_no || "").trim()).filter(Boolean))
    };
  });
}

function compactLookupValues(values = []) {
  return Array.from(new Set(values.map((value) => String(value ?? "").trim()).filter(Boolean)));
}

function lookupHasAny(set = new Set(), values = []) {
  return compactLookupValues(values).some((value) => set.has(value));
}

function orderMatchesSpecialCustomer(order = {}, lookup = null) {
  if (!lookup) return false;
  const nestedOrder = order?.order && typeof order.order === "object" && !Array.isArray(order.order) ? order.order : null;
  const sources = nestedOrder ? [order, nestedOrder] : [order];
  const orderNos = sources.flatMap((source) => [
    source?.no,
    source?.orderNo,
    source?.order_no,
    ...dispatchRowLinkedOrderNos(source || {}, false)
  ]);
  const dispatchNos = sources.flatMap((source) => [
    source?.dispatchNo,
    source?.dispatch_no,
    ...dispatchRowLinkedDispatchNos(source || {}, false)
  ]);
  const customerIds = sources.flatMap((source) => [
    source?.customerId,
    source?.customer_id,
    ...dispatchRowArrayField(source || {}, null, "customerIds", "customer_ids")
  ]);
  const customerNames = sources.flatMap((source) => [
    source?.customer,
    source?.customerShortName,
    source?.customer_short_name,
    source?.shortName,
    source?.short_name,
    ...dispatchRowArrayField(source || {}, null, "customerNames", "customer_names")
  ]);
  return (
    lookupHasAny(lookup.orderNos, orderNos)
    || lookupHasAny(lookup.dispatchNos, dispatchNos)
    || lookupHasAny(lookup.ids, customerIds)
    || lookupHasAny(lookup.names, customerNames)
    || lookupHasAny(lookup.shortNames, customerNames)
  );
}

function customerRequiresOrderRestriction(customer = {}) {
  return booleanFlag(customer?.specialCustomer ?? customer?.special_customer, false);
}

async function filterVisibleOrdersForAccount(orders = [], account = null, lookup = null) {
  if (requestCanViewSpecialCustomerOrders({ account })) return orders;
  const specialLookup = lookup || await loadSpecialCustomerOrderLookup();
  return orders.filter((order) => !orderMatchesSpecialCustomer(order, specialLookup));
}

function filterVisibleDispatchRowsForAccount(rows = [], account = null, lookup = null) {
  if (requestCanViewSpecialCustomerOrders({ account })) return rows;
  return rows.filter((row) => !orderMatchesSpecialCustomer(row, lookup));
}

async function annotateDispatchRowsForAccount(rows = [], account = null, lookup = null) {
  if (requestCanViewSpecialCustomerOrders({ account })) {
    return rows.map((row) => ({
      ...row,
      orderRestricted: false
    }));
  }
  const specialLookup = lookup || await loadSpecialCustomerOrderLookup();
  return rows.map((row) => ({
    ...row,
    orderRestricted:
      booleanFlag(row.orderRestricted ?? row.order_restricted, false)
      || orderMatchesSpecialCustomer(row, specialLookup)
  }));
}

async function mapDispatchPlanRecordsForAccount(records, account, specialLookup) {
  const plans = await Promise.all(records.map(async (row) => {
    const record = mapDispatchPlanRecord(row);
    return { ...record, rows: await annotateDispatchRowsForAccount(record.rows, account, specialLookup) };
  }));
  const orderLookup = await loadDispatchQuantityOrders(plans.flatMap((plan) => plan.rows), account, specialLookup);
  return plans.map((record) => ({
    ...record,
    rows: record.rows.map((row) => resolveDispatchRowQuantity(row, orderLookup))
  }));
}

async function assertOrderVisibleForAccount(order = {}, req, lookup = null) {
  const visibleOrders = await filterVisibleOrdersForAccount([mapOrder(order)], req?.account, lookup);
  return visibleOrders.length > 0;
}

async function validateOrderReadyForSignedStatus(item = {}, customer = item?._resolvedCustomer || {}) {
  if (normalizeOrderStatus(item.status, "") !== "已签收") return "";
  return orderSignRequiredMessage(await missingOrderSignRequiredFieldLabels(item, customer));
}

app.post("/api/orders", async (req, res) => {
  const isCopyRequest = Boolean(
    String(req.body?.copyFromOrderNo || "").trim()
    || String(req.body?.copyFromDispatchNo || "").trim()
  );
  const requestedNo = isCopyRequest ? "" : String(req.body?.no || "").trim();
  const requestedDispatchNo = isCopyRequest
    ? ""
    : String(req.body?.dispatchNo || req.body?.dispatch_no || "").trim();
  const item = await readOrderPayload({ ...req.body, no: requestedNo || undefined, dispatchNo: requestedDispatchNo });
  Object.assign(item, creatorFieldsFromAccount(req.account));
  item.fees = item.fees || [];
  if (!(await resolveOrderCustomer(item))) {
    res.status(400).json({ message: "请选择有效客户" });
    return;
  }
  if (item._resolvedCustomer && customerRequiresOrderRestriction(item._resolvedCustomer) && !requestCanViewSpecialCustomerOrders(req)) {
    res.status(403).json({ message: "无权查看该订单" });
    return;
  }

  if (item.fees.length > 0) {
    Object.assign(item, calculateOrderReceivables(item.fees, item.currency));
  }

  const transaction = db.transaction(async () => {
    await lockOrderDispatchSync();
    await lockOrderCreation();
    await assignOrderBusinessNumbers(item, requestedNo, requestedDispatchNo);
    const conflict = await orderBusinessNumberConflict(item.no, item.dispatchNo);
    if (conflict) {
      throw createDispatchPlanConflictError(conflict);
    }
    await writeOrderRow(item, { includeNo: true });
    await saveOrderFees(item.no, item.fees, item.currency);
    await syncDispatchPlanRowsAssignmentFromOrder(item);
    await syncDispatchPlanRowsRemarkFromOrder(item);
  });
  try {
    await transaction();
  } catch (error) {
    if (error?.statusCode === 409) {
      res.status(409).json({ message: error.message });
      return;
    }
    throw error;
  }
  await writeAudit("create", "order", item.no, item.customer);
  const created = await db.prepare("SELECT * FROM orders WHERE no = ?").get(item.no);
  res.status(201).json((await hydrateOrderRowsForApi([mapOrder(created)]))[0]);
});

function normalizeOrderFee(fee, fallbackCurrency) {
  const assignee = normalizeOrderFeeAssigneeFields(fee);
  const clientKey = userTextValue(fee.clientKey || fee.client_key || fee._clientKey);
  const rawQuantity = Number(fee.quantity);
  const quantity = Number.isFinite(rawQuantity) && rawQuantity > 0 ? rawQuantity : 1;
  const rawUnitPrice = Number(fee.unitPrice ?? fee.unit_price ?? 0);
  const unitPrice = Number.isFinite(rawUnitPrice) && rawUnitPrice >= 0 ? rawUnitPrice : 0;
  const unitPriceManual = booleanFlag(fee.unitPriceManual ?? fee.unit_price_manual ?? fee.manualUnitPrice ?? fee._manualUnitPrice, false);
  const amountManual = booleanFlag(fee.amountManual ?? fee.amount_manual ?? fee.manualAmount ?? fee._manualAmount, false);
  const rawAmount = Number(fee.amount ?? 0);
  const calculatedAmount = Number((quantity * unitPrice).toFixed(2));
  const amount = amountManual && Number.isFinite(rawAmount) && rawAmount >= 0
    ? rawAmount
    : calculatedAmount;
  const rawCost = fee.cost ?? fee.costValue ?? fee.cost_value ?? fee.costAmount ?? fee.cost_amount;
  const costCurrency = normalizeCostCenterCurrency(
    (fee.costCurrency ?? fee.cost_currency ?? fee._costCurrency ?? fee.currency ?? fallbackCurrency) || "港币",
    fallbackCurrency || "港币"
  );
  const rawCostManual = fee.costManual ?? fee.cost_manual ?? fee.manualCost ?? fee._manualCost;
  const costNumber = rawCost === undefined || rawCost === null || String(rawCost).trim() === ""
    ? null
    : Number(rawCost);
  const cost = Number.isFinite(costNumber) && costNumber >= 0 ? costNumber : null;
  const costParts = normalizeOrderFeeCostParts(fee.costParts ?? fee.cost_parts ?? fee.costPartsJson ?? fee.cost_parts_json);
  const rawCostHKD = fee.costHKD ?? fee.cost_hkd ?? fee._costHKD ?? fee._costHkd;
  const rawCostRMB = fee.costRMB ?? fee.cost_rmb ?? fee._costRMB ?? fee._costRmb;
  const costHKD = rawCostHKD === undefined || rawCostHKD === null || String(rawCostHKD).trim() === ""
    ? null
    : Number(rawCostHKD);
  const costRMB = rawCostRMB === undefined || rawCostRMB === null || String(rawCostRMB).trim() === ""
    ? null
    : Number(rawCostRMB);
  const normalizedCostHKD = Number.isFinite(costHKD) && costHKD >= 0 ? costHKD : null;
  const normalizedCostRMB = Number.isFinite(costRMB) && costRMB >= 0 ? costRMB : null;
  let finalCostHKD = normalizedCostHKD;
  let finalCostRMB = normalizedCostRMB;
  const hasSplitCostPayload = booleanFlag(fee.costSplit ?? fee.cost_split ?? fee._costSplit, false)
    || finalCostHKD !== null
    || finalCostRMB !== null
    || costParts.length > 0;
  let finalCost = cost;
  if (costParts.length > 0) {
    finalCostHKD = Number(costParts.reduce((sum, part) =>
      sum + (normalizeCostCenterCurrency(part.currency || "港币") === "港币" ? Number(part.amount || 0) : 0), 0).toFixed(2));
    finalCostRMB = Number(costParts.reduce((sum, part) =>
      sum + (normalizeCostCenterCurrency(part.currency || "港币") === "人民币" ? Number(part.amount || 0) : 0), 0).toFixed(2));
  }
  if (hasSplitCostPayload) {
    finalCost = Number((Number(finalCostHKD || 0) + Number(finalCostRMB || 0)).toFixed(2));
  }
  if (!hasSplitCostPayload && cost !== null) {
    if (costCurrency === "人民币" || costCurrency === "RMB") {
      finalCostRMB = cost;
    } else {
      finalCostHKD = cost;
    }
  }
  return {
    clientKey,
    category: normalizeOrderFeeCategory(fee.category),
    name: canonicalExportFeeName(userTextValue(fee.name)),
    quantity,
    unitPrice,
    unitPriceManual,
    currency: userTextValue(fee.currency || fallbackCurrency || "港币"),
    amount,
    amountManual,
    cost: finalCost,
    costCurrency: hasSplitCostPayload ? "港币" : costCurrency,
    costHKD: finalCostHKD,
    costRMB: finalCostRMB,
    costParts,
    costPartsJson: JSON.stringify(costParts),
    costManual: cost == null ? false : booleanFlag(rawCostManual, false),
    fxLinksJson: JSON.stringify(normalizeOrderFeeFxLinks(fee)),
    advanceAddress: userTextValue(fee.advanceAddress || fee.advance_address),
    remark: userTextValue(fee.remark),
    ...assignee
  };
}

function normalizeOrderFeeFxLinks(fee = {}) {
  const raw = fee.fxLinks ?? fee.fx_links ?? fee.fx_links_json ?? {};
  const source = typeof raw === "string" ? parseJsonObjectText(raw, {}) : raw;
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  const normalizeFxCurrency = (value = "") => {
    const text = String(value || "").trim().toUpperCase();
    if (text === "RMB" || text === "人民币") return "人民币";
    if (text === "HKD" || text === "港币") return "港币";
    return "";
  };
  return ["unitPrice", "amount", "cost"].reduce((links, field) => {
    const link = source[field];
    if (!link || typeof link !== "object" || Array.isArray(link)) return links;
    const sourceValue = Number(link.sourceValue ?? link.source_value);
    const rate = Number(link.rateAtConversion ?? link.rate_at_conversion ?? link.rate);
    const sourceCurrency = normalizeFxCurrency(link.sourceCurrency ?? link.source_currency);
    const targetCurrency = normalizeFxCurrency(link.targetCurrency ?? link.target_currency);
    if (!Number.isFinite(sourceValue) || sourceValue < 0 || !sourceCurrency || !targetCurrency || sourceCurrency === targetCurrency) {
      return links;
    }
    links[field] = {
      field,
      sourceValue,
      sourceCurrency,
      targetCurrency,
      customerId: userTextValue(link.customerId ?? link.customer_id),
      customerName: userTextValue(link.customerName ?? link.customer_name),
      periodMonth: userTextValue(link.periodMonth ?? link.period_month),
      rateAtConversion: Number.isFinite(rate) && rate > 0 ? rate : null,
      convertedAt: userTextValue(link.convertedAt ?? link.converted_at)
    };
    return links;
  }, {});
}

function calculateOrderReceivables(fees, fallbackCurrency) {
  return fees
    .map((fee) => normalizeOrderFee(fee, fallbackCurrency))
    .filter((fee) => fee.name)
    .reduce((totals, fee) => {
      if (fee.currency === "人民币" || fee.currency === "RMB") {
        totals.receivableRMB += fee.amount;
      } else {
        totals.receivableHKD += fee.amount;
      }
      return totals;
    }, { receivableHKD: 0, receivableRMB: 0 });
}

async function saveOrderFees(orderNo, fees, fallbackCurrency) {
  await ensureOrderFeeCostCurrencyColumn();
  const support = await orderFeeInsertColumnSupport();
  const insertColumns = [
    "order_no",
    ...(support.clientKey ? ["client_key"] : []),
    "category",
    "name",
    "quantity",
    "unit_price",
    "unit_price_manual",
    "currency",
    "amount",
    "amount_manual",
    "cost",
    ...(support.costCurrency ? ["cost_currency"] : []),
    ...(support.costHKD ? ["cost_hkd"] : []),
    ...(support.costRMB ? ["cost_rmb"] : []),
    ...(support.costPartsJson ? ["cost_parts_json"] : []),
    "cost_manual",
    ...(support.fxLinksJson ? ["fx_links_json"] : []),
    ...(support.advanceAddress ? ["advance_address"] : []),
    "remark",
    "driver_role",
    "driver_name"
  ];
  const insertValues = [
    "@orderNo",
    ...(support.clientKey ? ["@clientKey"] : []),
    "@category",
    "@name",
    "@quantity",
    "@unitPrice",
    "@unitPriceManual",
    "@currency",
    "@amount",
    "@amountManual",
    "@cost",
    ...(support.costCurrency ? ["@costCurrency"] : []),
    ...(support.costHKD ? ["@costHKD"] : []),
    ...(support.costRMB ? ["@costRMB"] : []),
    ...(support.costPartsJson ? ["@costPartsJson"] : []),
    "@costManual",
    ...(support.fxLinksJson ? ["@fxLinksJson"] : []),
    ...(support.advanceAddress ? ["@advanceAddress"] : []),
    "@remark",
    "@driverRole",
    "@driverName"
  ];
  const insert = await db.prepare(`
    INSERT INTO order_fees (${insertColumns.join(", ")})
    VALUES (${insertValues.join(", ")})
  `);
  await db.prepare("DELETE FROM order_fees WHERE order_no = ?").run(orderNo);
  const normalizedFees = fees
    .map((fee) => normalizeOrderFee(fee, fallbackCurrency))
    .filter((fee) => fee.name);
  for (const fee of normalizedFees) {
    await insert.run({ orderNo, ...fee });
  }
}

app.get("/api/orders/:no", async (req, res) => {
  const row = await db.prepare("SELECT * FROM orders WHERE no = ? AND deleted_at IS NULL").get(String(req.params.no || "").trim());
  if (!row) {
    res.status(404).json({ message: "订单不存在或已删除" });
    return;
  }
  const specialLookup = await loadSpecialCustomerOrderLookup();
  if (!(await assertOrderVisibleForAccount(row, req, specialLookup))) {
    res.status(403).json({ message: "无权查看该订单" });
    return;
  }
  res.json((await hydrateOrderRowsForApi([mapOrder(row)]))[0]);
});

app.patch("/api/orders/:no", async (req, res) => {
  const no = String(req.params.no || "").trim();
  const existing = await db.prepare("SELECT * FROM orders WHERE no = ? AND deleted_at IS NULL").get(no);
  if (!existing) {
    res.status(404).json({ message: "订单不存在或已删除" });
    return;
  }
  const specialLookup = await loadSpecialCustomerOrderLookup();
  if (!(await assertOrderVisibleForAccount(existing, req, specialLookup))) {
    res.status(403).json({ message: "无权查看该订单" });
    return;
  }
  if (existing.status === "已审核") {
    res.status(409).json({ message: "已审核订单不可编辑，请先取消审核" });
    return;
  }

  const skipSignValidation = booleanFlag(req.body?.skipSignValidation ?? req.body?.skip_sign_validation, false);
  const dispatchLookup = await orderDispatchLoadInfoLookup();
  const currentDispatchAssignment = orderDispatchCandidateForOrder(existing, dispatchLookup);
  const updateBody = mergeUnchangedOrderAssignmentFields(req.body, existing, currentDispatchAssignment);
  const item = await readOrderPayload(updateBody, existing);
  item.no = no;
  const writesFees = Array.isArray(req.body.fees);
  if (!(await resolveOrderCustomer(item))) {
    res.status(400).json({ message: "请选择有效客户" });
    return;
  }
  if (item._resolvedCustomer && customerRequiresOrderRestriction(item._resolvedCustomer) && !requestCanViewSpecialCustomerOrders(req)) {
    res.status(403).json({ message: "无权查看该订单" });
    return;
  }

  let savedFeesState;
  const transaction = db.transaction(async () => {
    await lockOrderDispatchSync();
    // Read and compare under the same lock as replacement. Partial order edits
    // must never rewrite fees copied before another user's save completed.
    const currentOrder = await db.prepare("SELECT * FROM orders WHERE no = ? AND deleted_at IS NULL").get(no);
    if (!currentOrder || currentOrder.status === "已审核") {
      const error = new Error("订单状态已变化，本次未保存。请刷新后重新打开订单");
      error.statusCode = 409;
      throw error;
    }
    const currentFees = (await hydrateOrderFees([mapOrder(existing)]))[0];
    if (writesFees && (!req.body.feesVersion || req.body.feesVersion !== currentFees.feesVersion)) {
      const error = new Error(req.body.feesVersion
        ? "订单费用已被其他操作更新，本次未保存。请保留当前录入内容，重新打开订单核对后再保存"
        : "订单费用未完整加载，本次未保存。请刷新页面并重新打开订单后再保存");
      error.statusCode = 409;
      throw error;
    }
    item.fees = writesFees ? item.fees : currentFees.fees;
    if (writesFees) {
      Object.assign(item, calculateOrderReceivables(item.fees, item.currency));
    } else {
      // A non-fee edit must preserve historical totals, including amount-only
      // fees and legacy orders without fee rows. Ignore stale client totals.
      item.receivableHKD = Number(currentOrder.receivable_hkd || 0);
      item.receivableRMB = Number(currentOrder.receivable_rmb || 0);
    }
    await updateOrderRow(no, item, { existing: mapOrder(existing) });
    if (writesFees) {
      await saveOrderFees(no, item.fees, item.currency);
      savedFeesState = (await hydrateOrderFees([mapOrder(currentOrder)]))[0];
      const before = orderFeesAuditSnapshot(currentFees.fees, existing.currency);
      const after = orderFeesAuditSnapshot(savedFeesState.fees, item.currency);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await writeAudit("update_fees", "order", no, JSON.stringify({ before, after }));
      }
    }
    const dispatchStatus = ORDER_STATUS_TO_DISPATCH_STATUS[item.status] || "";
    if (dispatchStatus) {
      await syncDispatchPlanRowsStatusForOrder(item, dispatchStatus);
    }
    await syncDispatchPlanRowsAssignmentFromOrder(item);
    await syncDispatchPlanRowsRemarkFromOrder(item);
    if (!writesFees) savedFeesState = currentFees;
  });

  try {
    await transaction();
  } catch (error) {
    if (error?.statusCode === 409) {
      res.status(409).json({ message: error.message });
      return;
    }
    throw error;
  }
  await writeAudit(
    "update",
    "order",
    no,
    auditChangeSummary(existing, item, [
      { key: "customer", label: "客户" },
      { key: "dispatchNo", label: "排车单号" },
      { key: "status", label: "状态" },
      { key: "operatingUnit", label: "经营单位" },
      { key: "newOld", label: "新/旧" },
      { key: "specialCar", label: "专车" },
      { key: "plate", label: "车牌" },
      { key: "driver", label: "司机" },
      { key: "supplier", label: "供应商" },
      { key: "loading", label: "装货地" },
      { key: "unloading", label: "卸货地" },
      { key: "remark", label: "备注" }
    ], { entityLabel: "订单" })
  );
  const updated = await db.prepare("SELECT * FROM orders WHERE no = ?").get(no);
  const response = (await hydrateOrderRowsForApi([mapOrder(updated)]))[0];
  // Keep the returned version tied to this save even if another save commits
  // while the remaining order display fields are being hydrated.
  res.json({ ...response, fees: savedFeesState.fees, feesLoaded: true, feesVersion: savedFeesState.feesVersion });
});

app.patch("/api/orders/:no/status", async (req, res) => {
  const no = String(req.params.no || "").trim();
  const status = String(req.body.status || "").trim();
  const skipSignValidation = booleanFlag(req.body?.skipSignValidation ?? req.body?.skip_sign_validation, false);
  const allowedStatuses = new Set(["待确认", "预排", "正常", "通关中", "已签收", "已审核", "缺票据", "费用待确认"]);
  const hasSpecialCustomerColumn = await customerColumnExists("special_customer");
  const requirementSupport = await customerRequirementColumnSupport();

  if (!allowedStatuses.has(status)) {
    res.status(400).json({ message: "订单状态无效" });
    return;
  }

  const customerSelectColumns = [
    "customers.short_name AS customer_short_name",
    requirementSupport.tripNoRequired
      ? "customers.trip_no_required AS customer_trip_no_required"
      : "NULL AS customer_trip_no_required",
    requirementSupport.sixSheetNoRequired
      ? "customers.six_sheet_no_required AS customer_six_sheet_no_required"
      : "NULL AS customer_six_sheet_no_required",
    requirementSupport.operatingUnitEnabled
      ? "customers.operating_unit_enabled AS customer_operating_unit_enabled"
      : "NULL AS customer_operating_unit_enabled"
  ];
  if (hasSpecialCustomerColumn) {
    customerSelectColumns.push("customers.special_customer AS customer_special_customer");
  }
  const current = await db.prepare(`
    SELECT orders.*, ${customerSelectColumns.join(", ")}
    FROM orders
    LEFT JOIN customers ON customers.id = orders.customer_id
    WHERE orders.no = ? AND orders.deleted_at IS NULL
  `).get(no);
  if (!current) {
    res.status(404).json({ message: "订单不存在或已删除" });
    return;
  }
  const specialLookup = await loadSpecialCustomerOrderLookup();
  if (!(await assertOrderVisibleForAccount(current, req, specialLookup))) {
    res.status(403).json({ message: "无权查看该订单" });
    return;
  }
  if ((status === "已审核" || current.status === "已审核") && !requestCanManageOrderAudit(req)) {
    res.status(403).json({ message: "只有财务或管理员可以审核或取消审核订单" });
    return;
  }
  if (status === "已审核" && current.status !== "已签收") {
    res.status(409).json({ message: "只有已签收订单才能审核" });
    return;
  }
  if (current.status === "已审核" && status !== "已签收") {
    res.status(409).json({ message: "已审核订单只能先取消审核" });
    return;
  }
  if (!(current.status === "已审核" && status === "已签收") && shouldPreventOrderStatusDowngrade(current.status, status)) {
    res.status(409).json({ message: `${current.status}订单不能退回${status}` });
    return;
  }
  const isKenfaOrder = isKenfaCustomer({
    short_name: current.customer_short_name,
    name: current.customer
  }, current.customer);
  if ((!skipSignValidation || isKenfaOrder) && status === "已签收" && current.status !== "已审核") {
    const labels = await missingOrderSignRequiredFieldLabels(current, {
      id: current.customer_id,
      name: current.customer,
      short_name: current.customer_short_name,
      tripNoRequired: current.customer_trip_no_required,
      sixSheetNoRequired: current.customer_six_sheet_no_required,
      operatingUnitEnabled: current.customer_operating_unit_enabled
    });
    if (labels.length) {
      res.status(409).json({ message: orderSignRequiredMessage(labels) });
      return;
    }
  }

  const dispatchStatus = ORDER_STATUS_TO_DISPATCH_STATUS[status] || "";
  const transaction = db.transaction(async () => {
    await lockOrderDispatchSync();
    const result = await db.prepare("UPDATE orders SET status = ? WHERE no = ? AND deleted_at IS NULL").run(status, no);
    if (result.changes === 0) return null;
    const row = await db.prepare("SELECT * FROM orders WHERE no = ?").get(no);
    if (dispatchStatus) {
      await syncDispatchPlanRowsStatusForOrder(row, dispatchStatus);
    }
    return row;
  });
  const row = await transaction();
  if (!row) {
    res.status(404).json({ message: "订单不存在或已删除" });
    return;
  }

  clearOrderListLookupCache();
  await writeAudit(status === "已审核" ? "audit" : "update_status", "order", no, `状态改为${status}`);
  res.json((await hydrateOrderRowsForApi([mapOrder(row)]))[0]);
});

app.patch("/api/orders/:no/charge", async (req, res) => {
  const no = String(req.params.no || "").trim();
  const current = await db.prepare("SELECT * FROM orders WHERE no = ? AND deleted_at IS NULL").get(no);
  if (!current) {
    res.status(404).json({ message: "订单不存在或已删除" });
    return;
  }
  const specialLookup = await loadSpecialCustomerOrderLookup();
  if (!(await assertOrderVisibleForAccount(current, req, specialLookup))) {
    res.status(403).json({ message: "无权查看该订单" });
    return;
  }
  if (String(current.status || "").trim() !== "已审核") {
    res.status(409).json({ message: "只有已审核订单才能标记收费状态" });
    return;
  }
  const chargedAt = normalizeOrderChargedAt(req.body?.chargedAt ?? req.body?.charged_at ?? "");
  const rawHasDate = userTextValue(req.body?.chargedAt ?? req.body?.charged_at ?? "");
  if (rawHasDate && !chargedAt) {
    res.status(400).json({ message: "收费日期格式应为 YYYY-MM-DD" });
    return;
  }
  await updateOrderRow(no, { ...mapOrder(current), chargedAt }, { includeChargedAt: true });
  await writeAudit(chargedAt ? "mark_charged" : "cancel_charged", "order", no, chargedAt ? `收费日期 ${chargedAt}` : "取消已收费");
  const row = await db.prepare("SELECT * FROM orders WHERE no = ?").get(no);
  res.json((await hydrateOrderRowsForApi([mapOrder(row)]))[0]);
});

app.delete("/api/orders/:no", async (req, res) => {
  const no = String(req.params.no || "").trim();
  const row = await db.prepare("SELECT * FROM orders WHERE no = ? AND deleted_at IS NULL").get(no);
  if (!row) {
    res.status(404).json({ message: "订单不存在或已删除" });
    return;
  }
  const specialLookup = await loadSpecialCustomerOrderLookup();
  const linkedOrders = await loadOrdersLinkedToOrderRow(row);
  const ordersToDelete = linkedOrders.length ? linkedOrders : [row];
  try {
    await assertOrderRowsCanBeDeleted(ordersToDelete, req, specialLookup);
    const linkedDispatchRows = await loadDispatchPlanRowsLinkedToOrder(row);
    assertDispatchRowsCanBeDeleted(linkedDispatchRows, req);
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
    return;
  }

  const transaction = db.transaction(async () => {
    await lockOrderDispatchSync();
    for (const order of ordersToDelete) {
      await db.prepare("UPDATE orders SET deleted_at = CURRENT_TIMESTAMP WHERE no = ? AND deleted_at IS NULL").run(order.no);
    }
    await removeDispatchPlanRowsLinkedToOrder(row);
  });
  await transaction();
  clearOrderListLookupCache();
  await writeAudit("delete", "order", no, ordersToDelete.length > 1 ? `移入回收站，同组 ${ordersToDelete.length} 条订单` : "移入回收站");
  res.json({ ok: true, ...deletedOrderRefsPayload(ordersToDelete) });
});

app.post("/api/orders/:no/restore", async (req, res) => {
  const no = String(req.params.no || "").trim();
  const deletedOrder = await db.prepare("SELECT * FROM orders WHERE no = ? AND deleted_at IS NOT NULL").get(no);
  if (!deletedOrder) {
    res.status(404).json({ message: "回收站内找不到该订单" });
    return;
  }
  const specialLookup = await loadSpecialCustomerOrderLookup();
  if (!(await assertOrderVisibleForAccount(deletedOrder, req, specialLookup))) {
    res.status(403).json({ message: "无权查看该订单" });
    return;
  }
  const linkedOrders = await loadOrdersLinkedToOrderRow(deletedOrder, { includeDeleted: true });
  const ordersToRestore = linkedOrders.length ? linkedOrders : [deletedOrder];
  const restoredDispatchRows = [];
  const transaction = db.transaction(async () => {
    await lockOrderDispatchSync();
    for (const order of ordersToRestore) {
      await db.prepare("UPDATE orders SET deleted_at = NULL WHERE no = ? AND deleted_at IS NOT NULL").run(order.no);
    }
    restoredDispatchRows.push(...await restoreDispatchPlanRowsLinkedToOrder(deletedOrder));
  });
  await transaction();
  clearOrderListLookupCache();
  await writeAudit("restore", "order", no, ordersToRestore.length > 1 ? `从回收站恢复，同组 ${ordersToRestore.length} 条订单` : "从回收站恢复");
  const restoredRows = [];
  for (const order of ordersToRestore) {
    const restored = await db.prepare("SELECT * FROM orders WHERE no = ?").get(order.no);
    if (restored) restoredRows.push(mapOrder(restored));
  }
  const restoredOrders = await hydrateOrderRowsForApi(restoredRows);
  const restoredOrder = restoredOrders.find((order) => order.no === no) || restoredOrders[0] || null;
  res.json({
    order: restoredOrder,
    orders: restoredOrders,
    dispatchRows: restoredDispatchRows,
    ...(restoredOrder || {})
  });
});

app.get("/api/vehicles", async (_req, res) => {
  const rows = await db.prepare("SELECT * FROM vehicles WHERE deleted_at IS NULL ORDER BY plate ASC").all();
  res.json(rows.map(mapVehicle));
});

app.post("/api/vehicles", async (req, res) => {
  const item = {
    plate: normalizePlateText(req.body.plate),
    brand: userTextValue(req.body.brand),
    model: userTextValue(req.body.model),
    type: userTextValue(req.body.type),
    purchaseDate: String(req.body.purchaseDate || "").trim(),
    factoryDate: String(req.body.factoryDate || "").trim(),
    mainlandReviewDate: String(req.body.mainlandReviewDate || "").trim(),
    hkReviewDate: String(req.body.hkReviewDate || "").trim(),
    mainlandInsuranceDate: String(req.body.mainlandInsuranceDate || "").trim(),
    hkInsuranceDate: String(req.body.hkInsuranceDate || "").trim(),
    insuranceReminder: userTextValue(req.body.insuranceReminder || "提前30天"),
    maintenanceReminder: userTextValue(req.body.maintenanceReminder),
    status: userTextValue(req.body.status || "正常"),
    monthlyCost: Number(req.body.monthlyCost || 0),
    note: userTextValue(req.body.note)
  };
  if (!item.plate) {
    res.status(400).json({ message: "车牌不能为空" });
    return;
  }
  const duplicate = await db.prepare("SELECT plate FROM vehicles WHERE plate = ?").get(item.plate);
  if (duplicate) {
    res.status(409).json({ message: "车牌已存在，不能重复" });
    return;
  }
  await db.prepare(`
    INSERT INTO vehicles
      (plate, brand, model, vehicle_type, purchase_date, factory_date, mainland_review_date,
       hk_review_date, mainland_insurance_date, hk_insurance_date, insurance_reminder,
       maintenance_reminder, status, monthly_cost, note)
    VALUES
      (@plate, @brand, @model, @type, @purchaseDate, @factoryDate, @mainlandReviewDate,
       @hkReviewDate, @mainlandInsuranceDate, @hkInsuranceDate, @insuranceReminder,
       @maintenanceReminder, @status, @monthlyCost, @note)
  `).run(item);
  await writeAudit("create", "vehicle", item.plate, item.note);
  res.status(201).json(mapVehicle(await db.prepare("SELECT * FROM vehicles WHERE plate = ?").get(item.plate)));
});

app.patch("/api/vehicles/:plate", async (req, res) => {
  const originalPlate = String(req.params.plate || "").trim();
  const current = await db.prepare("SELECT * FROM vehicles WHERE plate = ? AND deleted_at IS NULL").get(originalPlate);
  if (!current) {
    res.status(404).json({ message: "车辆不存在或已删除" });
    return;
  }
  const item = {
    originalPlate,
    plate: normalizePlateText(req.body.plate || originalPlate),
    brand: userTextValue(req.body.brand ?? current.brand ?? ""),
    model: userTextValue(req.body.model ?? current.model ?? ""),
    type: userTextValue(req.body.type ?? current.vehicle_type ?? ""),
    purchaseDate: String(req.body.purchaseDate ?? current.purchase_date ?? "").trim(),
    factoryDate: String(req.body.factoryDate ?? current.factory_date ?? "").trim(),
    mainlandReviewDate: String(req.body.mainlandReviewDate ?? current.mainland_review_date ?? "").trim(),
    hkReviewDate: String(req.body.hkReviewDate ?? current.hk_review_date ?? "").trim(),
    mainlandInsuranceDate: String(req.body.mainlandInsuranceDate ?? current.mainland_insurance_date ?? "").trim(),
    hkInsuranceDate: String(req.body.hkInsuranceDate ?? current.hk_insurance_date ?? "").trim(),
    insuranceReminder: userTextValue(req.body.insuranceReminder ?? current.insurance_reminder ?? "提前30天"),
    maintenanceReminder: userTextValue(req.body.maintenanceReminder ?? current.maintenance_reminder ?? ""),
    status: userTextValue(req.body.status ?? current.status ?? "正常"),
    monthlyCost: Number(req.body.monthlyCost ?? current.monthly_cost ?? 0),
    note: userTextValue(req.body.note ?? current.note ?? "")
  };
  if (!item.plate) {
    res.status(400).json({ message: "车牌不能为空" });
    return;
  }
  if (item.plate !== originalPlate) {
    const duplicate = await db.prepare("SELECT plate FROM vehicles WHERE plate = ? AND deleted_at IS NULL").get(item.plate);
    if (duplicate) {
      res.status(409).json({ message: "车牌已存在，不能重复" });
      return;
    }
  }
  const transaction = db.transaction(async () => {
    const result = await db.prepare(`
      UPDATE vehicles
      SET plate = @plate, brand = @brand, model = @model, vehicle_type = @type,
          purchase_date = @purchaseDate, factory_date = @factoryDate,
          mainland_review_date = @mainlandReviewDate, hk_review_date = @hkReviewDate,
          mainland_insurance_date = @mainlandInsuranceDate, hk_insurance_date = @hkInsuranceDate,
          insurance_reminder = @insuranceReminder, maintenance_reminder = @maintenanceReminder,
          status = @status, monthly_cost = @monthlyCost, note = @note
      WHERE plate = @originalPlate AND deleted_at IS NULL
    `).run(item);
    if (result.changes === 0) {
      throw new Error("车辆不存在或已删除");
    }
    if (item.plate !== originalPlate) {
      await db.prepare("UPDATE orders SET plate = ? WHERE plate = ? AND deleted_at IS NULL").run(item.plate, originalPlate);
      await db.prepare("UPDATE files SET entity_id = ? WHERE entity_type = 'vehicle' AND entity_id = ? AND deleted_at IS NULL").run(item.plate, originalPlate);
      await db.prepare("UPDATE vehicle_expenses SET plate = ?, updated_at = CURRENT_TIMESTAMP WHERE plate = ? AND deleted_at IS NULL").run(item.plate, originalPlate);
    }
  });
  try {
    await transaction();
  } catch (error) {
    res.status(404).json({ message: error.message });
    return;
  }
  await writeAudit(
    "update",
    "vehicle",
    item.plate,
    auditChangeSummary(current, item, [
      { key: "plate", label: "车牌" },
      { key: "brand", label: "品牌" },
      { key: "model", label: "型号" },
      { label: "类型", before: (before) => before.vehicle_type, after: () => item.type },
      { key: "status", label: "状态" },
      { key: "monthlyCost", label: "月成本" },
      { key: "maintenanceReminder", label: "保养提醒" },
      { key: "note", label: "备注" }
    ], { entityLabel: "车辆" })
  );
  res.json(mapVehicle(await db.prepare("SELECT * FROM vehicles WHERE plate = ?").get(item.plate)));
});

app.delete("/api/vehicles/:plate", async (req, res) => {
  const plate = String(req.params.plate || "").trim();
  const vehicle = await db.prepare("SELECT plate FROM vehicles WHERE plate = ? AND deleted_at IS NULL").get(plate);
  if (!vehicle) {
    res.status(404).json({ message: "车辆不存在或已删除" });
    return;
  }
  const orderCount = (await db.prepare("SELECT COUNT(*) AS count FROM orders WHERE plate = ? AND deleted_at IS NULL").get(plate)).count;
  if (orderCount > 0) {
    res.status(409).json({ message: "车辆已有订单记录，不允许删除" });
    return;
  }
  const expenseCount = (await db.prepare("SELECT COUNT(*) AS count FROM vehicle_expenses WHERE plate = ? AND deleted_at IS NULL").get(plate)).count;
  if (expenseCount > 0) {
    res.status(409).json({ message: "车辆已有费用记录，不允许删除" });
    return;
  }
  const result = await db.prepare("UPDATE vehicles SET deleted_at = CURRENT_TIMESTAMP WHERE plate = ? AND deleted_at IS NULL").run(plate);
  if (result.changes === 0) {
    res.status(404).json({ message: "车辆不存在或已删除" });
    return;
  }
  await writeAudit("delete", "vehicle", plate, "移入回收站");
  res.json({ ok: true });
});

app.get("/api/vehicle-expenses", async (req, res) => {
  const type = String(req.query.type || "").trim();
  const rows = VEHICLE_EXPENSE_TYPES.has(type)
    ? await db.prepare(`
      SELECT * FROM vehicle_expenses
      WHERE deleted_at IS NULL AND expense_type = ?
      ORDER BY COALESCE(NULLIF(start_date, ''), expense_date) DESC, id DESC
    `).all(type)
    : await db.prepare(`
      SELECT * FROM vehicle_expenses
      WHERE deleted_at IS NULL
      ORDER BY COALESCE(NULLIF(start_date, ''), expense_date) DESC, id DESC
    `).all();
  res.json(rows.map(mapVehicleExpense));
});

app.post("/api/vehicle-expenses", async (req, res) => {
  const item = normalizeVehicleExpensePayload(req.body || {});
  const maintenanceSupport = await vehicleExpenseMaintenanceColumnSupport();
  if (!item.plate) {
    res.status(400).json({ message: "请选择车牌" });
    return;
  }
  const vehicle = await db.prepare("SELECT plate FROM vehicles WHERE plate = ? AND deleted_at IS NULL").get(item.plate);
  if (!vehicle) {
    res.status(404).json({ message: "车辆不存在或已删除" });
    return;
  }
  if (item.type === "other" && !item.name) {
    res.status(400).json({ message: "请填写支出名称" });
    return;
  }
  if (item.type === "repair" && (!Array.isArray(item.repairItems) || item.repairItems.length === 0)) {
    res.status(400).json({ message: "请至少填写一条维修项目" });
    return;
  }
  if (!Number.isFinite(item.amount) || item.amount <= 0) {
    res.status(400).json({ message: "请填写大于 0 的费用金额" });
    return;
  }
  if (item.type === "other" && !/^\d{4}-\d{2}$/.test(item.date)) {
    res.status(400).json({ message: "请填写正确的费用月份" });
    return;
  }
  if (!["annual", "other"].includes(item.type) && !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) {
    res.status(400).json({ message: "请填写正确的费用日期" });
    return;
  }
  if (item.type === "annual") {
    if (!parseInputDate(item.startDate) || !parseInputDate(item.endDate)) {
      res.status(400).json({ message: "请填写正确的起止日期" });
      return;
    }
    if (item.startDate > item.endDate) {
      res.status(400).json({ message: "开始日期不能晚于到期日期" });
      return;
    }
    if (maintenanceSupport.paymentDate && item.paymentDate && !parseInputDate(item.paymentDate)) {
      res.status(400).json({ message: "请填写正确的交费时间" });
      return;
    }
  }
  const transaction = db.transaction(async () => {
    await lockVehicleExpenseCreation(item);
    const duplicate = await findRecentDuplicateVehicleExpense(item, maintenanceSupport.maintenanceNextKm);
    if (duplicate) {
      return { row: duplicate, created: false };
    }
    const insertColumns = [
      "expense_type",
      "name",
      "fuel_station",
      "fuel_liters",
      "fuel_price_per_liter",
      "odometer_km",
      "is_maintenance"
    ];
    const insertValues = [
      "@type",
      "@name",
      "@fuelStation",
      "@fuelLiters",
      "@fuelPricePerLiter",
      "@odometerKm",
      "@isMaintenance"
    ];
    if (maintenanceSupport.maintenanceNextDate) {
      insertColumns.push("maintenance_next_date");
      insertValues.push("@maintenanceNextDate");
    }
    if (maintenanceSupport.maintenanceNextKm) {
      insertColumns.push("maintenance_next_km");
      insertValues.push("@maintenanceNextKm");
    }
    insertColumns.push("repair_items_json", "plate", "expense_date", "start_date", "end_date", "expense_year");
    insertValues.push("@repairItemsJson", "@plate", "@date", "@startDate", "@endDate", "@year");
    if (maintenanceSupport.paymentDate) {
      insertColumns.push("payment_date");
      insertValues.push("@paymentDate");
    }
    insertColumns.push("currency", "amount", "note");
    insertValues.push("@currency", "@amount", "@note");
    const result = await db.prepare(`
      INSERT INTO vehicle_expenses (${insertColumns.join(", ")})
      VALUES (${insertValues.join(", ")})
    `).run(item);
    return {
      row: await db.prepare("SELECT * FROM vehicle_expenses WHERE id = ?").get(result.lastInsertId),
      created: true
    };
  });
  const saved = await transaction();
  if (item.type === "annual") {
    try {
      await syncVehicleAnnualExpenseReminderDates(item.plate);
    } catch (error) {
      console.warn("Failed to sync annual expense reminder dates", {
        plate: item.plate,
        error: error?.message || error
      });
    }
  }
  if (item.type === "repair") {
    try {
      await syncVehicleMaintenanceReminderDate(item.plate);
    } catch (error) {
      console.warn("Failed to sync maintenance reminder date", {
        plate: item.plate,
        error: error?.message || error
      });
    }
  }
  if (saved.created) {
    await writeAudit("create", "vehicle_expense", String(saved.row.id), `${item.plate}/${item.name}/${item.amount}`);
  }
  res.status(saved.created ? 201 : 200).json(mapVehicleExpense(saved.row));
});

app.patch("/api/vehicle-expenses/:id", async (req, res) => {
  const id = Number(req.params.id || 0);
  const current = await db.prepare("SELECT * FROM vehicle_expenses WHERE id = ? AND deleted_at IS NULL").get(id);
  const maintenanceSupport = await vehicleExpenseMaintenanceColumnSupport();
  if (!current) {
    res.status(404).json({ message: "费用记录不存在或已删除" });
    return;
  }
  const item = normalizeVehicleExpensePayload(req.body || {}, current);
  if (!item.plate) {
    res.status(400).json({ message: "请选择车牌" });
    return;
  }
  const vehicle = await db.prepare("SELECT plate FROM vehicles WHERE plate = ? AND deleted_at IS NULL").get(item.plate);
  if (!vehicle) {
    res.status(404).json({ message: "车辆不存在或已删除" });
    return;
  }
  if (item.type === "other" && !item.name) {
    res.status(400).json({ message: "请填写支出名称" });
    return;
  }
  if (item.type === "repair" && (!Array.isArray(item.repairItems) || item.repairItems.length === 0)) {
    res.status(400).json({ message: "请至少填写一条维修项目" });
    return;
  }
  if (!Number.isFinite(item.amount) || item.amount <= 0) {
    res.status(400).json({ message: "请填写大于 0 的费用金额" });
    return;
  }
  if (item.type === "other" && !/^\d{4}-\d{2}$/.test(item.date)) {
    res.status(400).json({ message: "请填写正确的费用月份" });
    return;
  }
  if (!["annual", "other"].includes(item.type) && !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) {
    res.status(400).json({ message: "请填写正确的费用日期" });
    return;
  }
  if (item.type === "annual") {
    if (!parseInputDate(item.startDate) || !parseInputDate(item.endDate)) {
      res.status(400).json({ message: "请填写正确的起止日期" });
      return;
    }
    if (item.startDate > item.endDate) {
      res.status(400).json({ message: "开始日期不能晚于到期日期" });
      return;
    }
    if (maintenanceSupport.paymentDate && item.paymentDate && !parseInputDate(item.paymentDate)) {
      res.status(400).json({ message: "请填写正确的交费时间" });
      return;
    }
  }
  const updateParts = [
    "expense_type = @type",
    "name = @name",
    "fuel_station = @fuelStation",
    "fuel_liters = @fuelLiters",
    "fuel_price_per_liter = @fuelPricePerLiter",
    "odometer_km = @odometerKm",
    "is_maintenance = @isMaintenance"
  ];
  if (maintenanceSupport.maintenanceNextDate) {
    updateParts.push("maintenance_next_date = @maintenanceNextDate");
  }
  if (maintenanceSupport.maintenanceNextKm) {
    updateParts.push("maintenance_next_km = @maintenanceNextKm");
  }
  updateParts.push(
    "repair_items_json = @repairItemsJson",
    "plate = @plate",
    "expense_date = @date",
    "start_date = @startDate",
    "end_date = @endDate",
    "expense_year = @year",
    "currency = @currency",
    "amount = @amount",
    "note = @note",
    "updated_at = CURRENT_TIMESTAMP"
  );
  if (maintenanceSupport.paymentDate) {
    updateParts.splice(updateParts.indexOf("currency = @currency"), 0, "payment_date = @paymentDate");
  }
  await db.prepare(`
    UPDATE vehicle_expenses
    SET ${updateParts.join(",\n        ")}
    WHERE id = @id AND deleted_at IS NULL
    `).run({ id, ...item });
  if (current.expense_type === "annual" || item.type === "annual") {
    try {
      await syncVehicleAnnualExpenseReminderDates(current.plate);
      if (item.plate !== current.plate) {
        await syncVehicleAnnualExpenseReminderDates(item.plate);
      }
    } catch (error) {
      console.warn("Failed to sync annual expense reminder dates", {
        plate: item.plate,
        error: error?.message || error
      });
    }
  }
  if (current.expense_type === "repair" || item.type === "repair") {
    const syncPlates = new Set([current.plate, item.plate].filter(Boolean));
    for (const plate of syncPlates) {
      try {
        await syncVehicleMaintenanceReminderDate(plate);
      } catch (error) {
        console.warn("Failed to sync maintenance reminder date", {
          plate,
          error: error?.message || error
        });
      }
    }
  }
  await writeAudit(
    "update",
    "vehicle_expense",
    String(id),
    auditChangeSummary(current, item, [
      { label: "类型", before: (before) => before.expense_type, after: () => item.type },
      { key: "plate", label: "车牌" },
      { key: "name", label: "名称" },
      { label: "日期", before: (before) => before.expense_date, after: () => item.date },
      ...(maintenanceSupport.paymentDate ? [{ label: "交费时间", before: (before) => before.payment_date, after: () => item.paymentDate }] : []),
      { key: "amount", label: "金额" },
      { key: "currency", label: "币种" },
      { key: "isMaintenance", label: "保养" },
      { key: "maintenanceNextDate", label: "下次保养时间" },
      { key: "maintenanceNextKm", label: "下次保养里程" },
      { key: "note", label: "备注" }
    ], { entityLabel: "车辆支出" })
  );
  res.json(mapVehicleExpense(await db.prepare("SELECT * FROM vehicle_expenses WHERE id = ?").get(id)));
});

app.delete("/api/vehicle-expenses/:id", async (req, res) => {
  const id = Number(req.params.id || 0);
  const row = await db.prepare("SELECT * FROM vehicle_expenses WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "费用记录不存在或已删除" });
    return;
  }
  await db.prepare("UPDATE vehicle_expenses SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL").run(id);
  if (row.expense_type === "annual") {
    try {
      await syncVehicleAnnualExpenseReminderDates(row.plate);
    } catch (error) {
      console.warn("Failed to sync annual expense reminder dates", {
        plate: row.plate,
        error: error?.message || error
      });
    }
  }
  if (row.expense_type === "repair") {
    try {
      await syncVehicleMaintenanceReminderDate(row.plate);
    } catch (error) {
      console.warn("Failed to sync maintenance reminder date", {
        plate: row.plate,
        error: error?.message || error
      });
    }
  }
  await writeAudit("delete", "vehicle_expense", String(id), `${row.plate}/${row.name}`);
  res.json({ ok: true });
});

app.get("/api/drivers", async (_req, res) => {
  const rows = await db.prepare("SELECT * FROM drivers WHERE deleted_at IS NULL ORDER BY id ASC").all();
  res.json(rows.map(mapDriver));
});

app.post("/api/drivers", async (req, res) => {
  const item = {
    type: userTextValue(req.body.type || "香港司机"),
    name: userTextValue(req.body.name),
    phone: userTextValue(req.body.phone),
    idNo: userTextValue(req.body.idNo),
    license: userTextValue(req.body.license),
    birthday: String(req.body.birthday || "").trim(),
    hireDate: String(req.body.hireDate || "").trim(),
    leaveDate: String(req.body.leaveDate || "").trim(),
    employmentStatus: ["在职", "离职"].includes(String(req.body.employmentStatus || "").trim())
      ? String(req.body.employmentStatus || "").trim()
      : "在职",
    expireAt: String(req.body.expireAt || "").trim(),
    status: userTextValue(req.body.status || "正常"),
    defaultWage: Number(req.body.defaultWage || 0),
    note: userTextValue(req.body.note)
  };
  if (!item.name) {
    res.status(400).json({ message: "司机姓名不能为空" });
    return;
  }
  const duplicate = await db.prepare("SELECT * FROM drivers WHERE name = ?").get(item.name);
  if (duplicate?.deleted_at) {
    await db.prepare(`
      UPDATE drivers
      SET type = @type, name = @name, phone = @phone, id_no = @idNo, license = @license,
          birthday = @birthday, hire_date = @hireDate, leave_date = @leaveDate,
          employment_status = @employmentStatus, expire_at = @expireAt,
          status = @status, default_wage = @defaultWage, note = @note,
          deleted_at = NULL
      WHERE id = @id
    `).run({ ...item, id: duplicate.id });
    await writeAudit("restore", "driver", String(duplicate.id), item.name);
    res.json({ ...mapDriver(await db.prepare("SELECT * FROM drivers WHERE id = ?").get(duplicate.id)), restored: true });
    return;
  }
  if (duplicate) {
    res.status(409).json({ message: "司机姓名已存在，不能重复" });
    return;
  }
  const result = await db.prepare(`
    INSERT INTO drivers (type, name, phone, id_no, license, birthday, hire_date, leave_date, employment_status, expire_at, status, default_wage, note)
    VALUES (@type, @name, @phone, @idNo, @license, @birthday, @hireDate, @leaveDate, @employmentStatus, @expireAt, @status, @defaultWage, @note)
  `).run(item);
  await writeAudit("create", "driver", String(result.lastInsertId), item.name);
  res.status(201).json(mapDriver(await db.prepare("SELECT * FROM drivers WHERE id = ?").get(result.lastInsertId)));
});

app.patch("/api/drivers/:id", async (req, res) => {
  const id = Number(req.params.id);
  const current = await db.prepare("SELECT * FROM drivers WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "司机不存在或已删除" });
    return;
  }
  const item = {
    id,
    type: userTextValue(req.body.type ?? current.type ?? "香港司机") || "香港司机",
    name: userTextValue(req.body.name ?? current.name ?? ""),
    phone: userTextValue(req.body.phone ?? current.phone ?? ""),
    idNo: userTextValue(req.body.idNo ?? current.id_no ?? ""),
    license: userTextValue(req.body.license ?? current.license ?? ""),
    birthday: String(req.body.birthday ?? current.birthday ?? "").trim(),
    hireDate: String(req.body.hireDate ?? current.hire_date ?? "").trim(),
    leaveDate: String(req.body.leaveDate ?? current.leave_date ?? "").trim(),
    employmentStatus: ["在职", "离职"].includes(String(req.body.employmentStatus ?? current.employment_status ?? "在职").trim())
      ? String(req.body.employmentStatus ?? current.employment_status ?? "在职").trim()
      : "在职",
    expireAt: String(req.body.expireAt ?? current.expire_at ?? "").trim(),
    status: userTextValue(req.body.status ?? current.status ?? "正常"),
    defaultWage: Number(req.body.defaultWage ?? current.default_wage ?? 0),
    note: userTextValue(req.body.note ?? current.note ?? "")
  };
  if (!item.name) {
    res.status(400).json({ message: "司机姓名不能为空" });
    return;
  }
  if (item.name !== current.name) {
    const duplicate = await db.prepare("SELECT id FROM drivers WHERE name = ? AND id <> ?").get(item.name, id);
    if (duplicate) {
      res.status(409).json({ message: "司机姓名已存在，不能重复" });
      return;
    }
  }
  const transaction = db.transaction(async () => {
    const result = await db.prepare(`
      UPDATE drivers
      SET type = @type, name = @name, phone = @phone, id_no = @idNo, license = @license,
          birthday = @birthday, hire_date = @hireDate, leave_date = @leaveDate, expire_at = @expireAt,
          employment_status = @employmentStatus, status = @status, default_wage = @defaultWage, note = @note
      WHERE id = @id AND deleted_at IS NULL
    `).run(item);
    if (result.changes === 0) {
      throw new Error("司机不存在或已删除");
    }
    if (item.name !== current.name) {
      await db.prepare("UPDATE orders SET driver = ? WHERE driver = ? AND deleted_at IS NULL").run(item.name, current.name);
    }
  });
  try {
    await transaction();
  } catch (error) {
    res.status(404).json({ message: error.message });
    return;
  }
  await writeAudit(
    "update",
    "driver",
    String(id),
    auditChangeSummary(current, item, [
      { key: "type", label: "类型" },
      { key: "name", label: "姓名" },
      { key: "phone", label: "电话" },
      { key: "idNo", label: "证件号" },
      { key: "license", label: "执照" },
      { key: "employmentStatus", label: "在职状态" },
      { key: "status", label: "状态" },
      { key: "defaultWage", label: "默认工资" },
      { key: "note", label: "备注" }
    ], { entityLabel: "司机" })
  );
  res.json(mapDriver(await db.prepare("SELECT * FROM drivers WHERE id = ?").get(id)));
});

app.delete("/api/drivers/:id", async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.prepare("SELECT name FROM drivers WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "司机不存在或已删除" });
    return;
  }
  const orderCount = (await db.prepare("SELECT COUNT(*) AS count FROM orders WHERE driver = ? AND deleted_at IS NULL").get(row.name)).count;
  if (orderCount > 0) {
    res.status(409).json({ message: "司机已有订单记录，不允许删除" });
    return;
  }
  await db.prepare("UPDATE drivers SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
  await writeAudit("delete", "driver", String(id), row.name);
  res.json({ ok: true });
});

function readDriverWageRulePayload(body, current = null) {
  const transportMode = String(body.transportMode ?? body.transport_mode ?? current?.transport_mode ?? "单司机").trim();
  const normalizedTransportMode = normalizeTransportMode(transportMode) || "单司机";
  const currentAdvanceFeeRates = (() => {
    try {
      return JSON.parse(current?.advance_fee_rates || "{}") || {};
    } catch {
      return {};
    }
  })();
  const advanceFeeRates = Object.fromEntries(
    Object.entries(body.advanceFeeRates ?? currentAdvanceFeeRates)
      .map(([key, value]) => [String(key), Number(value || 0)])
      .filter(([key]) => key)
  );
  return {
    driverId: body.driverId === undefined
      ? (current?.driver_id ?? null)
      : (body.driverId ? Number(body.driverId) : null),
    direction: String(body.direction ?? current?.direction ?? SHARED_DIRECTION).trim() || SHARED_DIRECTION,
    city: String(body.city ?? current?.city ?? "").trim(),
    transportMode: normalizedTransportMode,
    currency: String(body.currency ?? current?.currency ?? "港币").trim() || "港币",
    baseRMB: Number(body.baseRMB ?? current?.base_rmb ?? 0) || 0,
    baseHKD: Number(body.baseHKD ?? current?.base_hkd ?? 0) || 0,
    loadPerBoard: Number(body.loadPerBoard ?? current?.load_per_board ?? 0) || 0,
    unloadPerBoard: Number(body.unloadPerBoard ?? current?.unload_per_board ?? 0) || 0,
    crossSeaFee: Number(body.crossSeaFee ?? current?.cross_sea_fee ?? 0) || 0,
    addPointFee: Number(body.addPointFee ?? current?.add_point_fee ?? 0) || 0,
    waitingPerHour: Number(body.waitingPerHour ?? current?.waiting_per_hour ?? 0) || 0,
    advanceFeeRates: JSON.stringify(advanceFeeRates),
    note: String(body.note ?? current?.note ?? "").trim()
  };
}

app.get("/api/driver-wage-rules", async (req, res) => {
  const driverId = req.query.driverId ? Number(req.query.driverId) : null;
  const rows = driverId
    ? await db.prepare(`
        SELECT * FROM driver_wage_rules
        WHERE deleted_at IS NULL AND (driver_id = ? OR driver_id IS NULL)
        ORDER BY direction ASC, city ASC, transport_mode ASC, id ASC
      `).all(driverId)
    : await db.prepare(`
        SELECT * FROM driver_wage_rules
        WHERE deleted_at IS NULL
        ORDER BY direction ASC, city ASC, transport_mode ASC, id ASC
      `).all();
  res.json(rows.map(mapDriverWageRule));
});

app.post("/api/driver-wage-rules", async (req, res) => {
  const item = readDriverWageRulePayload(req.body);
  if (!item.city) {
    res.status(400).json({ message: "计价城市不能为空" });
    return;
  }
  const duplicate = await db.prepare(`
    SELECT id FROM driver_wage_rules
    WHERE deleted_at IS NULL
      AND COALESCE(driver_id, 0) = COALESCE(?, 0)
      AND direction = ? AND city = ? AND transport_mode = ?
  `).get(item.driverId, item.direction, item.city, item.transportMode);
  if (duplicate) {
    res.status(409).json({ message: "同司机、方向、城市、运输模式的司机费用规则已存在" });
    return;
  }
  const result = await db.prepare(`
    INSERT INTO driver_wage_rules
      (driver_id, direction, city, transport_mode, currency, base_rmb, base_hkd, load_per_board, unload_per_board,
       cross_sea_fee, add_point_fee, waiting_per_hour, advance_fee_rates, note)
    VALUES
      (@driverId, @direction, @city, @transportMode, @currency, @baseRMB, @baseHKD, @loadPerBoard, @unloadPerBoard,
       @crossSeaFee, @addPointFee, @waitingPerHour, @advanceFeeRates, @note)
  `).run(item);
  await writeAudit("create", "driver_wage_rule", String(result.lastInsertId), `${item.direction}/${item.city}`);
  res.status(201).json(mapDriverWageRule(await db.prepare("SELECT * FROM driver_wage_rules WHERE id = ?").get(result.lastInsertId)));
});

app.patch("/api/driver-wage-rules/:id", async (req, res) => {
  const id = Number(req.params.id);
  const current = await db.prepare("SELECT * FROM driver_wage_rules WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "司机费用规则不存在或已删除" });
    return;
  }
  const item = { id, ...readDriverWageRulePayload(req.body, current) };
  if (!item.city) {
    res.status(400).json({ message: "计价城市不能为空" });
    return;
  }
  const duplicate = await db.prepare(`
    SELECT id FROM driver_wage_rules
    WHERE deleted_at IS NULL AND id <> ?
      AND COALESCE(driver_id, 0) = COALESCE(?, 0)
      AND direction = ? AND city = ? AND transport_mode = ?
  `).get(id, item.driverId, item.direction, item.city, item.transportMode);
  if (duplicate) {
    res.status(409).json({ message: "同司机、方向、城市、运输模式的司机费用规则已存在" });
    return;
  }
  await db.prepare(`
    UPDATE driver_wage_rules
    SET driver_id = @driverId, direction = @direction, city = @city, transport_mode = @transportMode, currency = @currency,
        base_rmb = @baseRMB, base_hkd = @baseHKD, load_per_board = @loadPerBoard,
        unload_per_board = @unloadPerBoard, cross_sea_fee = @crossSeaFee,
        add_point_fee = @addPointFee, waiting_per_hour = @waitingPerHour, advance_fee_rates = @advanceFeeRates, note = @note
    WHERE id = @id AND deleted_at IS NULL
  `).run(item);
  await writeAudit(
    "update",
    "driver_wage_rule",
    String(id),
    auditChangeSummary(current, item, [
      { key: "driverId", label: "司机" },
      { key: "direction", label: "方向" },
      { key: "city", label: "城市" },
      { key: "transportMode", label: "运输模式" },
      { key: "currency", label: "币种" },
      { key: "baseRMB", label: "基础RMB" },
      { key: "baseHKD", label: "基础HKD" },
      { key: "loadPerBoard", label: "装货板费" },
      { key: "unloadPerBoard", label: "卸货板费" },
      { key: "crossSeaFee", label: "过海费" },
      { key: "addPointFee", label: "加点费" },
      { key: "waitingPerHour", label: "等候费" },
      { key: "note", label: "备注" }
    ], { entityLabel: "司机费用规则" })
  );
  res.json(mapDriverWageRule(await db.prepare("SELECT * FROM driver_wage_rules WHERE id = ?").get(id)));
});

app.delete("/api/driver-wage-rules/:id", async (req, res) => {
  const id = Number(req.params.id);
  const result = await db.prepare("UPDATE driver_wage_rules SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL").run(id);
  if (result.changes === 0) {
    res.status(404).json({ message: "司机费用规则不存在或已删除" });
    return;
  }
  await writeAudit("delete", "driver_wage_rule", String(id), "移入回收站");
  res.json({ ok: true });
});

app.get("/api/cost-center-rates", async (req, res) => {
  const source = normalizeCostCenterSource(req.query.source);
  const rows = source
    ? await db.prepare(`
        SELECT * FROM cost_center_rates
        WHERE deleted_at IS NULL AND source = ?
        ORDER BY origin ASC, destination ASC, tonnage ASC, entity_name ASC, effective_date DESC, id ASC
      `).all(source)
    : await db.prepare(`
        SELECT * FROM cost_center_rates
        WHERE deleted_at IS NULL
        ORDER BY source ASC, origin ASC, destination ASC, tonnage ASC, entity_name ASC, effective_date DESC, id ASC
      `).all();
  res.json(rows.map(mapCostCenterRate));
});

app.post("/api/cost-center-rates", async (req, res) => {
  const id = Number(req.body?.id || 0);
  const current = id
    ? await db.prepare("SELECT * FROM cost_center_rates WHERE id = ? AND deleted_at IS NULL").get(id)
    : null;
  if (id && !current) {
    res.status(404).json({ message: "成本规则不存在或已删除" });
    return;
  }
  const item = readCostCenterRatePayload(req.body, current);
  if (!item.source) {
    res.status(400).json({ message: "成本来源不能为空" });
    return;
  }
  if (!item.origin || !item.destination) {
    res.status(400).json({ message: "装货地和卸货地不能为空" });
    return;
  }
  if (item.source === "供应商" && !item.tonnage) {
    res.status(400).json({ message: "请填写吨位" });
    return;
  }
  const payload = {
    ...item,
    entityId: item.entityId || `cost-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  };
  if (id) {
    if (payload.effectiveDate !== (current.effective_date || "1970-01-01")) {
      const versionPayload = {
        ...payload,
        entityId: `cost-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      };
      const result = await db.prepare(`
        INSERT INTO cost_center_rates (source, entity_id, entity_name, origin, destination, tonnage, currency, cost_values, note, effective_date)
        VALUES (@source, @entityId, @entityName, @origin, @destination, @tonnage, @currency, @costValues, @note, @effectiveDate)
        RETURNING id
      `).run(versionPayload);
      const savedId = result.lastInsertId || result.rows?.[0]?.id;
      await writeAudit("create", "cost_center_rate", String(savedId || versionPayload.entityId), `${versionPayload.source}/${versionPayload.origin}-${versionPayload.destination}/${versionPayload.tonnage || "全部"}/${versionPayload.effectiveDate}`);
      res.json(mapCostCenterRate(await db.prepare("SELECT * FROM cost_center_rates WHERE id = ?").get(savedId)));
      return;
    }
    await db.prepare(`
      UPDATE cost_center_rates
      SET source = @source,
          entity_id = @entityId,
          entity_name = @entityName,
          origin = @origin,
          destination = @destination,
          tonnage = @tonnage,
          currency = @currency,
          cost_values = @costValues,
          note = @note,
          effective_date = @effectiveDate,
          updated_at = CURRENT_TIMESTAMP,
          deleted_at = NULL
      WHERE id = @id
        AND deleted_at IS NULL
    `).run({ ...payload, id });
    await writeAudit(
      "update",
      "cost_center_rate",
      String(id),
      auditChangeSummary(current, payload, [
        { key: "source", label: "来源" },
        { key: "entityName", label: "名称" },
        { key: "origin", label: "装货地" },
        { key: "destination", label: "卸货地" },
        { key: "tonnage", label: "吨位" },
        { key: "currency", label: "币种" },
        { key: "costValues", label: "成本值", formatBefore: (value) => auditPreviewValue(value, 18), formatAfter: (value) => auditPreviewValue(value, 18) },
        { key: "note", label: "备注" },
        { key: "effectiveDate", label: "修改日期" }
      ], { entityLabel: "成本中心" })
    );
    res.json(mapCostCenterRate(await db.prepare("SELECT * FROM cost_center_rates WHERE id = ?").get(id)));
    return;
  }
  const result = await db.prepare(`
    INSERT INTO cost_center_rates (source, entity_id, entity_name, origin, destination, tonnage, currency, cost_values, note, effective_date)
    VALUES (@source, @entityId, @entityName, @origin, @destination, @tonnage, @currency, @costValues, @note, @effectiveDate)
    RETURNING id
  `).run(payload);
  const savedId = result.lastInsertId || result.rows?.[0]?.id;
  await writeAudit("create", "cost_center_rate", String(savedId || payload.entityId), `${payload.source}/${payload.origin}-${payload.destination}/${payload.tonnage || "全部"}/${payload.effectiveDate}`);
  res.json(mapCostCenterRate(await db.prepare("SELECT * FROM cost_center_rates WHERE id = ?").get(savedId)));
});

app.delete("/api/cost-center-rates/:id", async (req, res) => {
  const id = Number(req.params.id);
  const current = await db.prepare("SELECT * FROM cost_center_rates WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "成本行不存在或已删除" });
    return;
  }
  await db.prepare("UPDATE cost_center_rates SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL").run(id);
  await writeAudit("delete", "cost_center_rate", String(id), `${current.source}/${current.entity_name}`);
  res.json({ ok: true });
});

app.get("/api/vehicle-profit-exchange-rates", async (_req, res) => {
  const rows = await db.prepare(`
    SELECT * FROM vehicle_profit_exchange_rates
    WHERE deleted_at IS NULL
    ORDER BY period_month DESC
    LIMIT 240
  `).all();
  res.json(rows.map(mapVehicleProfitExchangeRate));
});

app.post("/api/vehicle-profit-exchange-rates", async (req, res) => {
  const periodMonth = normalizePeriodMonthKey(req.body?.periodMonth ?? req.body?.period_month ?? req.body?.month);
  const rate = normalizeVehicleProfitExchangeRate(req.body?.rate ?? req.body?.exchangeRate);
  if (!periodMonth) {
    res.status(400).json({ message: "请选择有效月份" });
    return;
  }
  if (!Number.isFinite(Number(req.body?.rate ?? req.body?.exchangeRate)) || Number(req.body?.rate ?? req.body?.exchangeRate) <= 0) {
    res.status(400).json({ message: "请填写有效汇率" });
    return;
  }
  const current = await db.prepare("SELECT * FROM vehicle_profit_exchange_rates WHERE period_month = ? AND deleted_at IS NULL").get(periodMonth);
  await db.prepare(`
    INSERT INTO vehicle_profit_exchange_rates (period_month, rate)
    VALUES (@periodMonth, @rate)
    ON CONFLICT (period_month)
    DO UPDATE SET
      rate = excluded.rate,
      updated_at = CURRENT_TIMESTAMP,
      deleted_at = NULL
  `).run({ periodMonth, rate });
  const row = await db.prepare("SELECT * FROM vehicle_profit_exchange_rates WHERE period_month = ?").get(periodMonth);
  await writeAudit(
    "update",
    "vehicle_profit_exchange_rate",
    periodMonth,
    auditChangeSummary({ periodMonth: current?.period_month, rate: current?.rate }, { periodMonth, rate }, [
      { key: "periodMonth", label: "月份" },
      { key: "rate", label: "汇率" }
    ], { entityLabel: "车辆利润汇率" })
  );
  res.json(mapVehicleProfitExchangeRate(row));
});

app.get("/api/statement-customer-exchange-rates", async (_req, res) => {
  const rows = await loadStatementCustomerExchangeRateRows();
  res.json(rows.map(mapStatementCustomerExchangeRate));
});

app.post("/api/statement-customer-exchange-rates", async (req, res) => {
  const periodMonth = normalizePeriodMonthKey(req.body?.periodMonth ?? req.body?.period_month ?? req.body?.month);
  const rateValue = req.body?.rate ?? req.body?.exchangeRate;
  const rate = Number(rateValue);
  const customer = statementCustomerExchangeRateCustomer(req.body);
  if (!periodMonth) {
    res.status(400).json({ message: "请选择有效月份" });
    return;
  }
  if (!customer.customerKey) {
    res.status(400).json({ message: "客户信息不能为空" });
    return;
  }
  if (!Number.isFinite(rate) || rate <= 0) {
    res.status(400).json({ message: "请填写大于 0 的有效汇率" });
    return;
  }

  const records = await loadStatementCustomerExchangeRateRows();
  const current = records.find((row) =>
    row.period_month === periodMonth && row.customer_key === customer.customerKey
  );
  const now = new Date().toISOString();
  const saved = {
    period_month: periodMonth,
    customer_key: customer.customerKey,
    customer_id: customer.customerId,
    customer_name: customer.customerName,
    rate,
    created_at: current?.created_at || now,
    updated_at: now
  };
  const settingKey = statementCustomerExchangeRateSettingKey(periodMonth, customer.customerKey);
  await setAppSetting(settingKey, JSON.stringify({
    periodMonth: saved.period_month,
    customerKey: saved.customer_key,
    customerId: saved.customer_id,
    customerName: saved.customer_name,
    rate: saved.rate,
    createdAt: saved.created_at,
    updatedAt: saved.updated_at
  }));
  await writeAudit(
    current ? "update" : "create",
    "statement_customer_exchange_rate",
    `${periodMonth}/${customer.customerKey}`,
    auditChangeSummary(
      { periodMonth: current?.period_month, customerName: current?.customer_name, rate: current?.rate },
      { periodMonth, customerName: customer.customerName, rate },
      [
        { key: "periodMonth", label: "月份" },
        { key: "customerName", label: "客户" },
        { key: "rate", label: "汇率" }
      ],
      { entityLabel: "客户月度汇率" }
    )
  );
  res.json(mapStatementCustomerExchangeRate(saved));
});

app.get("/api/company-expenses", async (_req, res) => {
  const rows = await db.prepare(`
    SELECT * FROM company_expenses
    WHERE deleted_at IS NULL
    ORDER BY period_month DESC, id DESC
    LIMIT 1200
  `).all();
  res.json(rows.map(mapCompanyExpense));
});

app.post("/api/company-expenses", async (req, res) => {
  const item = normalizeCompanyExpenseForSave(readCompanyExpensePayload(req.body || {}));
  const validationMessage = validateCompanyExpensePayload(item);
  if (validationMessage) {
    res.status(400).json({ message: validationMessage });
    return;
  }
  const support = await companyExpenseWriteColumnSupport();
  const { columnSql, valueSql } = buildNamedColumns(companyExpenseWriteEntries(support));
  const row = await db.prepare(`
    INSERT INTO company_expenses (${columnSql})
    VALUES (${valueSql})
    RETURNING *
  `).get(item);
  await writeAudit("create", "company_expense", String(row.id), `${item.entryType}/${item.periodMonth}/${item.category}${item.employeeName ? `/${item.employeeName}` : ""}/${item.amount}`);
  res.status(201).json(mapCompanyExpense(row));
});

app.post("/api/company-expenses/batch", async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length) {
    res.status(400).json({ message: "请先填写工资明细" });
    return;
  }
  const normalizedItems = items.map((body) => normalizeCompanyExpenseForSave(readCompanyExpensePayload(body || {})));
  for (const item of normalizedItems) {
    const validationMessage = validateCompanyExpensePayload(item);
    if (validationMessage) {
      res.status(400).json({ message: validationMessage });
      return;
    }
  }
  const rows = [];
  const support = await companyExpenseWriteColumnSupport();
  const { columnSql, valueSql } = buildNamedColumns(companyExpenseWriteEntries(support));
  const insert = await db.prepare(`
    INSERT INTO company_expenses (${columnSql})
    VALUES (${valueSql})
    RETURNING *
  `);
  const transaction = db.transaction(async (batchItems) => {
    for (const item of batchItems) {
      const row = await insert.get(item);
      rows.push(row);
    }
  });
  await transaction(normalizedItems);
  for (const row of rows) {
    const item = mapCompanyExpense(row);
    await writeAudit("create", "company_expense", String(item.id), `${item.entryType}/${item.periodMonth}/${item.category}${item.employeeName ? `/${item.employeeName}` : ""}/${item.amount}`);
  }
  res.status(201).json(rows.map(mapCompanyExpense));
});

app.patch("/api/company-expenses/:id", async (req, res) => {
  const id = Number(req.params.id || 0);
  const current = await db.prepare("SELECT * FROM company_expenses WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "记录不存在或已删除" });
    return;
  }
  if (
    companyExpenseRequiresEmployeeName(current)
    && normalizeCompanyExpenseSalaryStatus(current.salary_status) === COMPANY_EXPENSE_SALARY_SETTLED_STATUS
  ) {
    res.status(409).json({ message: "已结算工资不可编辑" });
    return;
  }
  const item = normalizeCompanyExpenseForSave(readCompanyExpensePayload(req.body || {}, current));
  const validationMessage = validateCompanyExpensePayload(item);
  if (validationMessage) {
    res.status(400).json({ message: validationMessage });
    return;
  }
  const support = await companyExpenseWriteColumnSupport();
  const { updateSql } = buildNamedColumns(companyExpenseWriteEntries(support));
  const updateParts = [updateSql];
  if (support.updatedAt) updateParts.push("updated_at = CURRENT_TIMESTAMP");
  await db.prepare(`
    UPDATE company_expenses
    SET ${updateParts.join(",\n        ")}
    WHERE id = @id AND deleted_at IS NULL
  `).run({ id, ...item });
  await writeAudit(
    "update",
    "company_expense",
    String(id),
    auditChangeSummary(current, item, [
      { key: "entryType", label: "类型" },
      { key: "periodMonth", label: "月份" },
      { key: "category", label: "类别" },
      { key: "employeeName", label: "员工" },
      { key: "amount", label: "金额" },
      { key: "salaryStatus", label: "工资状态" },
      { key: "settledAt", label: "结算日期" },
      { key: "note", label: "备注" }
    ], { entityLabel: "公司级支出" })
  );
  res.json(mapCompanyExpense(await db.prepare("SELECT * FROM company_expenses WHERE id = ?").get(id)));
});

app.delete("/api/company-expenses/:id", async (req, res) => {
  const id = Number(req.params.id || 0);
  const row = await db.prepare("SELECT * FROM company_expenses WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "记录不存在或已删除" });
    return;
  }
  const support = await companyExpenseWriteColumnSupport();
  const deleteParts = ["deleted_at = CURRENT_TIMESTAMP"];
  if (support.updatedAt) deleteParts.push("updated_at = CURRENT_TIMESTAMP");
  await db.prepare(`
    UPDATE company_expenses
    SET ${deleteParts.join(", ")}
    WHERE id = ? AND deleted_at IS NULL
  `).run(id);
  await writeAudit("delete", "company_expense", String(id), `${row.period_month}/${row.category}`);
  res.json({ ok: true });
});

function readDriverAdjustmentPayload(body, current = null) {
  return {
    driverId: body.driverId === undefined ? Number(current?.driver_id || 0) : Number(body.driverId || 0),
    date: String(body.date ?? current?.date ?? "").trim(),
    type: String(body.type ?? current?.type ?? "预支款").trim() || "预支款",
    currency: String(body.currency ?? current?.currency ?? "港币").trim() || "港币",
    amount: Number(body.amount ?? current?.amount ?? 0) || 0,
    status: String(body.status ?? current?.status ?? "待工资结算").trim() || "待工资结算",
    settledAt: String(body.settledAt ?? body.settled_at ?? current?.settled_at ?? "").trim(),
    note: String(body.note ?? current?.note ?? "").trim()
  };
}

app.get("/api/driver-adjustments", async (req, res) => {
  const driverId = req.query.driverId ? Number(req.query.driverId) : null;
  const rows = driverId
    ? await db.prepare(`
        SELECT * FROM driver_adjustments
        WHERE deleted_at IS NULL AND driver_id = ?
        ORDER BY date DESC, id DESC
      `).all(driverId)
    : await db.prepare(`
        SELECT * FROM driver_adjustments
        WHERE deleted_at IS NULL
        ORDER BY date DESC, id DESC
      `).all();
  res.json(rows.map(mapDriverAdjustment));
});

app.post("/api/driver-adjustments", async (req, res) => {
  const item = readDriverAdjustmentPayload(req.body);
  if (!item.driverId) {
    res.status(400).json({ message: "请选择司机" });
    return;
  }
  if (!item.date) {
    res.status(400).json({ message: "日期不能为空" });
    return;
  }
  const driver = await db.prepare("SELECT id, name FROM drivers WHERE id = ? AND deleted_at IS NULL").get(item.driverId);
  if (!driver) {
    res.status(404).json({ message: "司机不存在或已删除" });
    return;
  }
  const settledAt = item.status === "已结算" ? item.settledAt : "";
  if (item.status === "已结算" && !settledAt) {
    res.status(400).json({ message: "请选择结算日期" });
    return;
  }
  const support = await driverAdjustmentWriteColumnSupport();
  const entries = [
    ["driver_id", "driverId"],
    ["date", "date"],
    ["type", "type"],
    ["currency", "currency"],
    ["amount", "amount"],
    ["status", "status"],
    ...(support.settledAt ? [["settled_at", "settledAt"]] : []),
    ["note", "note"]
  ];
  const { columnSql, valueSql } = buildNamedColumns(entries);
  const result = await db.prepare(`
    INSERT INTO driver_adjustments (${columnSql})
    VALUES (${valueSql})
  `).run({ ...item, settledAt });
  await writeAudit("create", "driver_adjustment", String(result.lastInsertId), `${driver.name}/${item.type}`);
  res.status(201).json(mapDriverAdjustment(await db.prepare("SELECT * FROM driver_adjustments WHERE id = ?").get(result.lastInsertId)));
});

app.patch("/api/driver-adjustments/:id", async (req, res) => {
  const id = Number(req.params.id);
  const current = await db.prepare("SELECT * FROM driver_adjustments WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "预支/报销记录不存在或已删除" });
    return;
  }
  if (String(current.status || "").trim() === "已结算") {
    res.status(409).json({ message: "已结算记录不可编辑" });
    return;
  }
  const item = { id, ...readDriverAdjustmentPayload(req.body, current) };
  if (!item.driverId || !item.date) {
    res.status(400).json({ message: "司机和日期不能为空" });
    return;
  }
  const settledAt = item.status === "已结算" ? item.settledAt : "";
  if (item.status === "已结算" && !settledAt) {
    res.status(400).json({ message: "请选择结算日期" });
    return;
  }
  const support = await driverAdjustmentWriteColumnSupport();
  const entries = [
    ["driver_id", "driverId"],
    ["date", "date"],
    ["type", "type"],
    ["currency", "currency"],
    ["amount", "amount"],
    ["status", "status"],
    ...(support.settledAt ? [["settled_at", "settledAt"]] : []),
    ["note", "note"]
  ];
  const { updateSql } = buildNamedColumns(entries);
  const updateParts = [updateSql];
  if (support.updatedAt) updateParts.push("updated_at = CURRENT_TIMESTAMP");
  await db.prepare(`
    UPDATE driver_adjustments
    SET ${updateParts.join(",\n        ")}
    WHERE id = @id AND deleted_at IS NULL
  `).run({ ...item, settledAt });
  await writeAudit(
    "update",
    "driver_adjustment",
    String(id),
    auditChangeSummary(current, item, [
      { key: "driverId", label: "司机" },
      { key: "date", label: "日期" },
      { key: "type", label: "类型" },
      { key: "currency", label: "币种" },
      { key: "amount", label: "金额" },
      { key: "status", label: "状态" },
      { key: "note", label: "备注" }
    ], { entityLabel: "司机预支/报销" })
  );
  res.json(mapDriverAdjustment(await db.prepare("SELECT * FROM driver_adjustments WHERE id = ?").get(id)));
});

app.delete("/api/driver-adjustments/:id", async (req, res) => {
  const id = Number(req.params.id);
  const result = await db.prepare("UPDATE driver_adjustments SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL").run(id);
  if (result.changes === 0) {
    res.status(404).json({ message: "预支/报销记录不存在或已删除" });
    return;
  }
  await writeAudit("delete", "driver_adjustment", String(id), "移入回收站");
  res.json({ ok: true });
});

app.get("/api/driver-wage-settlements", async (req, res) => {
  if (!(await driverWageSettlementTableAvailable())) {
    res.json([]);
    return;
  }
  const periodKey = String(req.query.periodKey ?? req.query.period_key ?? "").trim();
  const rows = periodKey
    ? await db.prepare(`
        SELECT * FROM driver_wage_settlements
        WHERE period_key = ?
        ORDER BY driver_id ASC, id ASC
      `).all(periodKey)
    : await db.prepare(`
        SELECT * FROM driver_wage_settlements
        ORDER BY period_key DESC, driver_id ASC, id ASC
      `).all();
  res.json(rows.map(mapDriverWageSettlement));
});

app.post("/api/driver-wage-settlements", async (req, res) => {
  if (!(await driverWageSettlementTableAvailable())) {
    res.status(503).json({ message: "司机工资结算表未就绪" });
    return;
  }
  const current = await db.prepare(`
    SELECT * FROM driver_wage_settlements
    WHERE period_key = ? AND driver_id = ?
  `).get(
    String(req.body?.periodKey ?? req.body?.period_key ?? "").trim(),
    Number(req.body?.driverId ?? req.body?.driver_id ?? 0)
  );
  const incoming = readDriverWageSettlementPayload(req.body || {}, current);
  const adjustmentsChanged = !current
    || Number(current.adjustments_hkd ?? NaN) !== Number(incoming.adjustmentsHKD ?? NaN)
    || Number(current.adjustments_rmb ?? NaN) !== Number(incoming.adjustmentsRMB ?? NaN)
    || Number(current.plate_fee_hkd ?? NaN) !== Number(incoming.plateFeeHKD ?? NaN)
    || Number(current.social_security_fee_hkd ?? NaN) !== Number(incoming.socialSecurityFeeHKD ?? NaN)
    || Number(current.parking_fee_hkd ?? NaN) !== Number(incoming.parkingFeeHKD ?? NaN);
  const item = {
    ...incoming,
    // 结算时间永久展示；状态不影响已填日期保留。
    settledAt: incoming.settledAt || "",
    // 编辑预支杂费或其他工资扣减后更新预支日期；未改金额则保留原预支日期。
    advanceAt: adjustmentsChanged
      ? (incoming.advanceAt || todayInputValue())
      : (incoming.advanceAt || current?.advance_at || "")
  };
  const validationMessage = validateDriverWageSettlementPayload(item);
  if (validationMessage) {
    res.status(400).json({ message: validationMessage });
    return;
  }
  const driver = await db.prepare("SELECT id, name FROM drivers WHERE id = ? AND deleted_at IS NULL").get(item.driverId);
  if (!driver) {
    res.status(404).json({ message: "司机不存在或已删除" });
    return;
  }
  const support = await driverWageSettlementWriteColumnSupport();
  const entries = [
    ["period_key", "periodKey"],
    ["driver_id", "driverId"],
    ["status", "status"],
    ["settled_at", "settledAt"],
    ...(support.adjustmentsHKD ? [["adjustments_hkd", "adjustmentsHKD"]] : []),
    ...(support.adjustmentsRMB ? [["adjustments_rmb", "adjustmentsRMB"]] : []),
    ...(support.adjustmentsUnit ? [["adjustments_unit", "adjustmentsUnit"]] : []),
    ...(support.adjustmentsCurrency ? [["adjustments_currency", "adjustmentsCurrency"]] : []),
    ...(support.plateFeeHKD ? [["plate_fee_hkd", "plateFeeHKD"]] : []),
    ...(support.plateFeeUnit ? [["plate_fee_unit", "plateFeeUnit"]] : []),
    ...(support.plateFeeCurrency ? [["plate_fee_currency", "plateFeeCurrency"]] : []),
    ...(support.socialSecurityFeeHKD ? [["social_security_fee_hkd", "socialSecurityFeeHKD"]] : []),
    ...(support.socialSecurityFeeUnit ? [["social_security_fee_unit", "socialSecurityFeeUnit"]] : []),
    ...(support.socialSecurityFeeCurrency ? [["social_security_fee_currency", "socialSecurityFeeCurrency"]] : []),
    ...(support.parkingFeeHKD ? [["parking_fee_hkd", "parkingFeeHKD"]] : []),
    ...(support.parkingFeeUnit ? [["parking_fee_unit", "parkingFeeUnit"]] : []),
    ...(support.parkingFeeCurrency ? [["parking_fee_currency", "parkingFeeCurrency"]] : []),
    ...(support.advanceAt ? [["advance_at", "advanceAt"]] : []),
    ...(support.note ? [["note", "note"]] : [])
  ];
  const { columnSql, valueSql, updateSql } = buildNamedColumns(entries);
  const writeItem = normalizeDriverWageSettlementWriteItem(item, support);
  const updateParts = [updateSql];
  if (support.updatedAt) updateParts.push("updated_at = CURRENT_TIMESTAMP");
  await db.prepare(`
    INSERT INTO driver_wage_settlements (${columnSql})
    VALUES (${valueSql})
    ON CONFLICT (period_key, driver_id)
    DO UPDATE SET
      ${updateParts.join(",\n      ")}
    RETURNING *
  `).run(writeItem);
  const row = await db.prepare(`
    SELECT * FROM driver_wage_settlements
    WHERE period_key = ? AND driver_id = ?
  `).get(item.periodKey, item.driverId);
  await writeAudit(
    current ? "update" : "create",
    "driver_wage_settlement",
    `${item.periodKey}/${driver.id}`,
    `${item.periodKey}/${driver.name}/${item.status}${item.settledAt ? `/${item.settledAt}` : ""}${item.note ? `/备注:${item.note}` : ""}${item.adjustmentsHKD !== null || item.adjustmentsRMB !== null || item.plateFeeHKD !== null || item.socialSecurityFeeHKD !== null ? `/扣减HKD:${formatDriverWageNoteNumber(item.adjustmentsHKD ?? 0)}/${formatDriverWageNoteNumber(item.plateFeeHKD ?? 0)}/${formatDriverWageNoteNumber(item.socialSecurityFeeHKD ?? 0)}` : ""}${item.parkingFeeHKD !== null ? `/停车费${item.parkingFeeTreatment === "reimbursement" ? "报销" : "扣减"}${item.parkingFeeCurrency || "HKD"}:${formatDriverWageNoteNumber(item.parkingFeeHKD ?? 0)}` : ""}`
  );
  res.json(mapDriverWageSettlement(row));
});

app.delete("/api/driver-wage-settlements/:id", async (req, res) => {
  if (!(await driverWageSettlementTableAvailable())) {
    res.status(503).json({ message: "司机工资结算表未就绪" });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ message: "结算记录不存在或已删除" });
    return;
  }
  const current = await db.prepare("SELECT * FROM driver_wage_settlements WHERE id = ?").get(id);
  if (!current) {
    res.status(404).json({ message: "结算记录不存在或已删除" });
    return;
  }
  const driver = await db.prepare("SELECT id, name FROM drivers WHERE id = ?").get(current.driver_id);
  await db.prepare("DELETE FROM driver_wage_settlements WHERE id = ?").run(id);
  await writeAudit(
    "delete",
    "driver_wage_settlement",
    `${current.period_key}/${driver?.id || current.driver_id}`,
    `${current.period_key}/${driver?.name || current.driver_id}/${current.status}${current.settled_at ? `/${current.settled_at}` : ""}`
  );
  res.json({ ok: true });
});

function readDriverRouteAdjustRulePayload(body, current = null) {
  const sourceKey = String(
    body.sourceKey ?? body.source_key ??
    (typeof body.id === "string" && !/^\d+$/.test(body.id) ? body.id : "") ??
    current?.source_key ?? ""
  ).trim();
  const rawDriverIds = Array.isArray(body.driverIds)
    ? body.driverIds
    : parseJsonArrayText(body.driver_ids ?? current?.driver_ids);
  const driverIds = rawDriverIds
    .map((id) => Number(id))
    .filter((id) => Number.isFinite(id) && id > 0);
  const rawDriverNames = Array.isArray(body.driverNames)
    ? body.driverNames
    : parseJsonArrayText(body.driver_names ?? current?.driver_names);
  const driverNames = rawDriverNames
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  const driverIdValue = body.driverId ?? body.driver_id ?? current?.driver_id ?? (driverIds.length === 1 ? driverIds[0] : null);
  const driverId = Number(driverIdValue || 0) || null;
  const driverName = String(
    body.driverName ?? body.driver_name ?? current?.driver_name ?? (driverNames.length === 1 ? driverNames[0] : "")
  ).trim();
  const transportMode = normalizeTransportMode(body.transportMode ?? body.transport_mode ?? current?.transport_mode ?? "");
  return {
    sourceKey,
    customerName: String(body.customerName ?? body.customer_name ?? current?.customer_name ?? "").trim(),
    driverIds: JSON.stringify(driverIds),
    driverNames: JSON.stringify(driverNames),
    driverId,
    driverName,
    transportMode,
    loading: String(body.loading ?? current?.loading ?? "").trim(),
    unloading: String(body.unloading ?? current?.unloading ?? "").trim(),
    amountHKD: Number(body.amountHKD ?? body.amount_hkd ?? current?.amount_hkd ?? 0) || 0,
    amountRMB: Number(body.amountRMB ?? body.amount_rmb ?? current?.amount_rmb ?? 0) || 0,
    note: String(body.note ?? current?.note ?? "").trim()
  };
}

function driverRouteAdjustRuleHasScope(item) {
  const driverIds = parseJsonArrayText(item.driverIds);
  return Boolean(item.customerName || item.loading || item.unloading || item.driverId || item.driverName || driverIds.length);
}

async function saveDriverRouteAdjustRule(item) {
  if (item.driverId) {
    const driver = await db.prepare("SELECT id FROM drivers WHERE id = ? AND deleted_at IS NULL").get(item.driverId);
    if (!driver) item = { ...item, driverId: null };
  }
  const sql = item.sourceKey ? `
    INSERT INTO driver_route_adjust_rules
      (source_key, customer_name, driver_ids, driver_names, driver_id, driver_name, transport_mode, loading, unloading, amount_hkd, amount_rmb, note)
    VALUES
      (@sourceKey, @customerName, @driverIds, @driverNames, @driverId, @driverName, @transportMode, @loading, @unloading, @amountHKD, @amountRMB, @note)
    ON CONFLICT (source_key) WHERE source_key <> ''
    DO UPDATE SET
      customer_name = excluded.customer_name,
      driver_ids = excluded.driver_ids,
      driver_names = excluded.driver_names,
      driver_id = excluded.driver_id,
      driver_name = excluded.driver_name,
      transport_mode = excluded.transport_mode,
      loading = excluded.loading,
      unloading = excluded.unloading,
      amount_hkd = excluded.amount_hkd,
      amount_rmb = excluded.amount_rmb,
      note = excluded.note,
      updated_at = CURRENT_TIMESTAMP,
      deleted_at = NULL
  ` : `
    INSERT INTO driver_route_adjust_rules
      (source_key, customer_name, driver_ids, driver_names, driver_id, driver_name, transport_mode, loading, unloading, amount_hkd, amount_rmb, note)
    VALUES
      (@sourceKey, @customerName, @driverIds, @driverNames, @driverId, @driverName, @transportMode, @loading, @unloading, @amountHKD, @amountRMB, @note)
  `;
  const result = await db.prepare(sql).run(item);
  return db.prepare("SELECT * FROM driver_route_adjust_rules WHERE id = ?").get(result.lastInsertId);
}

app.get("/api/driver-route-adjust-rules", async (_req, res) => {
  const rows = await db.prepare(`
    SELECT * FROM driver_route_adjust_rules
    WHERE deleted_at IS NULL
    ORDER BY updated_at DESC, id DESC
  `).all();
  res.json(rows.map(mapDriverRouteAdjustRule));
});

app.post("/api/driver-route-adjust-rules", async (req, res) => {
  const item = readDriverRouteAdjustRulePayload(req.body);
  if (!driverRouteAdjustRuleHasScope(item)) {
    res.status(400).json({ message: "请至少填写客户、路线或指定司机" });
    return;
  }
  const row = await saveDriverRouteAdjustRule(item);
  await writeAudit("create", "driver_route_adjust_rule", String(row.id), `${item.customerName || "全部客户"}/${item.loading || "*"}-${item.unloading || "*"}`);
  res.status(201).json(mapDriverRouteAdjustRule(row));
});

app.post("/api/driver-route-adjust-rules/sync", async (req, res) => {
  const rows = Array.isArray(req.body.rows) ? req.body.rows.slice(0, 1000) : [];
  const savedRows = [];
  for (const source of rows) {
    const item = readDriverRouteAdjustRulePayload(source || {});
    if (!driverRouteAdjustRuleHasScope(item)) continue;
    const row = await saveDriverRouteAdjustRule(item);
    savedRows.push(mapDriverRouteAdjustRule(row));
  }
  if (savedRows.length > 0) {
    await writeAudit("sync", "driver_route_adjust_rule", "legacy-localStorage", `同步 ${savedRows.length} 条`);
  }
  res.json(savedRows);
});

app.delete("/api/driver-route-adjust-rules/:id", async (req, res) => {
  const id = Number(req.params.id);
  const result = await db.prepare(`
    UPDATE driver_route_adjust_rules
    SET deleted_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND deleted_at IS NULL
  `).run(id);
  if (result.changes === 0) {
    res.status(404).json({ message: "司机路线扣减规则不存在或已删除" });
    return;
  }
  await writeAudit("delete", "driver_route_adjust_rule", String(id), "移入回收站");
  res.json({ ok: true });
});

function normalizeStatementType(value = "") {
  return ["customer", "driver", "supplier", "customs"].includes(String(value || "")) ? String(value || "") : "customer";
}

const CUSTOMER_STATEMENT_STATUS_FLOW = ["未导出", "已导出", "已发送", "已开票", "已收款"];
const CUSTOMS_STATEMENT_STATUS_FLOW = CUSTOMER_STATEMENT_STATUS_FLOW;
const SUPPLIER_STATEMENT_STATUS_FLOW = ["未导出", "已导出", "已发送", "已开票", "已付款"];

function statementStatusFlowForType(type = "customer") {
  if (type === "supplier") return SUPPLIER_STATEMENT_STATUS_FLOW;
  if (type === "customs") return CUSTOMS_STATEMENT_STATUS_FLOW;
  return CUSTOMER_STATEMENT_STATUS_FLOW;
}

function statementFinalStatusForType(type = "customer") {
  const flow = statementStatusFlowForType(type);
  return flow[flow.length - 1] || "已收款";
}

function resolveStatementDownloadStatus(value = "", type = "customer", fallback = "") {
  const text = String(value || "").trim();
  const normalizedText = type === "supplier" && text === "已收款" ? "已付款" : text;
  return statementStatusFlowForType(type).includes(normalizedText) ? normalizedText : fallback;
}

function normalizeStatementDownloadStatus(value = "已导出", type = "customer") {
  return resolveStatementDownloadStatus(value, type, "已导出");
}

function isEditableStatementDownloadStatus(value = "", type = "customer") {
  return statementStatusFlowForType(type).slice(1).includes(resolveStatementDownloadStatus(value, type, ""));
}

function statementStatusIsSettled(status = "", type = "customer") {
  return resolveStatementDownloadStatus(status, type, "") === statementFinalStatusForType(type);
}

function normalizeStatementPaymentStatus(value = "未收款", type = "customer") {
  return statementStatusIsSettled(value, type) ? statementFinalStatusForType(type) : "未收款";
}

function normalizeStatementPaymentDate(value = "", status = "未收款", type = "customer") {
  const text = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  return normalizeStatementPaymentStatus(status, type) === statementFinalStatusForType(type) ? todayInputValue() : "";
}

function statementStatusTransitionIsAllowed(currentStatus = "未导出", nextStatus = "", type = "customer") {
  const flow = statementStatusFlowForType(type);
  const currentIndex = flow.indexOf(normalizeStatementDownloadStatus(currentStatus, type));
  const nextIndex = flow.indexOf(resolveStatementDownloadStatus(nextStatus, type, ""));
  if (nextIndex < 1 || currentIndex < 0) return false;
  return currentIndex === nextIndex || Math.abs(nextIndex - currentIndex) === 1;
}

function normalizeStatementPeriodMode(value = "") {
  const text = String(value || "").trim();
  return ["month", "range", "year", "all", "day"].includes(text) ? text : "";
}

function inferStatementPeriodMode(periodKey = "") {
  const key = String(periodKey || "").trim();
  if (/^\d{4}-\d{2}$/.test(key)) return "month";
  if (key === "all") return "all";
  if (key.startsWith("year:")) return "year";
  if (key.startsWith("range:")) return "range";
  if (key.startsWith("day:")) return "day";
  return "";
}

function inferStatementPeriodModeFromRange(start = "", end = "") {
  const startText = String(start || "").trim().slice(0, 10);
  const endText = String(end || "").trim().slice(0, 10);
  const matched = startText.match(/^(\d{4})-(\d{2})-01$/);
  if (!matched || !endText) return "";
  const lastDay = new Date(Number(matched[1]), Number(matched[2]), 0).getDate();
  return endText === `${matched[1]}-${matched[2]}-${String(lastDay).padStart(2, "0")}` ? "month" : "";
}

function statementDownloadKey(type, entityName, start, end) {
  return [type, entityName || "全部", start || "", end || ""].join("|");
}

function readStatementDownloadPayload(body, current = null) {
  const type = normalizeStatementType(body.type ?? body.statementType ?? body.statement_type ?? current?.statement_type ?? "customer");
  const entityName = String(body.entityName ?? body.entity_name ?? current?.entity_name ?? "全部").trim() || "全部";
  const start = String(body.start ?? body.startDate ?? body.start_date ?? current?.start_date ?? "").trim();
  const end = String(body.end ?? body.endDate ?? body.end_date ?? current?.end_date ?? "").trim();
  const periodKey = String(body.periodKey ?? body.period_key ?? current?.period_key ?? "").trim();
  const periodMode = normalizeStatementPeriodMode(body.periodMode ?? body.period_mode ?? current?.period_mode ?? "")
    || inferStatementPeriodMode(periodKey);
  const downloadKey = String(
    body.key ?? body.downloadKey ?? body.download_key ?? current?.download_key ?? statementDownloadKey(type, entityName, start, end)
  ).trim() || statementDownloadKey(type, entityName, start, end);
  const status = normalizeStatementDownloadStatus(body.status ?? body.statementStatus ?? body.statement_status ?? current?.status ?? "已导出", type);
  const paymentStatus = statementStatusIsSettled(status, type) ? statementFinalStatusForType(type) : "未收款";
  const amountHKD = Number(body.amountHKD ?? body.amount_hkd ?? current?.amount_hkd ?? 0);
  const amountRMB = Number(body.amountRMB ?? body.amount_rmb ?? current?.amount_rmb ?? 0);
  const recordCount = Number(body.recordCount ?? body.record_count ?? current?.record_count ?? 0);
  const snapshotReady = Boolean(
    body.snapshotReady ?? body.snapshot_ready ?? current?.snapshot_ready ?? (amountHKD || amountRMB || recordCount)
  );
  return {
    downloadKey,
    statementType: type,
    entityName,
    start,
    end,
    periodKey,
    periodMode,
    status,
    paymentStatus,
    paymentDate: normalizeStatementPaymentDate(body.paymentDate ?? body.payment_date ?? current?.payment_date ?? "", paymentStatus, type),
    amountHKD,
    amountRMB,
    recordCount,
    snapshotReady,
    downloadedAt: String(body.downloadedAt ?? body.downloaded_at ?? current?.downloaded_at ?? new Date().toISOString()).trim()
  };
}

async function saveStatementDownload(item) {
  const baseFields = [
    ["download_key", "downloadKey"],
    ["statement_type", "statementType"],
    ["entity_name", "entityName"],
    ["start_date", "start"],
    ["end_date", "end"],
    ["status", "status"],
    ["payment_status", "paymentStatus"],
    ["payment_date", "paymentDate"],
    ["downloaded_at", "downloadedAt"]
  ];
  const optionalFields = [
    ["period_key", "periodKey"],
    ["period_mode", "periodMode"],
    ["amount_hkd", "amountHKD"],
    ["amount_rmb", "amountRMB"],
    ["record_count", "recordCount"],
    ["snapshot_ready", "snapshotReady"]
  ];
  const availableOptionalFields = [];
  for (const field of optionalFields) {
    if (await tableColumnExists("statement_downloads", field[0])) {
      availableOptionalFields.push(field);
    }
  }
  const fields = [...baseFields, ...availableOptionalFields];
  const insertColumns = fields.map(([column]) => column).join(", ");
  const insertValues = fields.map(([, key]) => `@${key}`).join(", ");
  const updateSet = fields
    .filter(([column]) => column !== "download_key")
    .map(([column]) => `${column} = excluded.${column}`)
    .join(",\n      ");
  const result = await db.prepare(`
    INSERT INTO statement_downloads
      (${insertColumns})
    VALUES
      (${insertValues})
    ON CONFLICT (download_key)
    DO UPDATE SET
      ${updateSet},
      updated_at = CURRENT_TIMESTAMP,
      deleted_at = NULL
  `).run(item);
  return db.prepare("SELECT * FROM statement_downloads WHERE download_key = ? AND deleted_at IS NULL").get(item.downloadKey)
    || db.prepare("SELECT * FROM statement_downloads WHERE id = ?").get(result.lastInsertId);
}

app.get("/api/statement-downloads", async (_req, res) => {
  const rows = await db.prepare(`
    SELECT * FROM statement_downloads
    WHERE deleted_at IS NULL
    ORDER BY downloaded_at DESC, id DESC
    LIMIT 300
  `).all();
  res.json(rows.map(mapStatementDownload));
});

app.post("/api/statement-downloads", async (req, res) => {
  const body = req.body || {};
  const incoming = readStatementDownloadPayload(body);
  const current = await db.prepare("SELECT * FROM statement_downloads WHERE download_key = ? AND deleted_at IS NULL").get(incoming.downloadKey);
  const item = readStatementDownloadPayload(body, current);
  const row = await saveStatementDownload(item);
  await writeAudit(
    "download",
    "statement",
    item.downloadKey,
    auditChangeSummary(current || {}, item, [
      { key: "statementType", label: "类型" },
      { key: "entityName", label: "对象" },
      { key: "status", label: "状态" },
      { key: "paymentStatus", label: "收款状态" },
      { key: "paymentDate", label: "收款日期" }
    ], { entityLabel: "对账单" })
  );
  res.status(201).json(mapStatementDownload(row));
});

app.post("/api/statement-downloads/payment", async (req, res) => {
  const body = req.body || {};
  const incoming = readStatementDownloadPayload(body);
  const current = await db.prepare("SELECT * FROM statement_downloads WHERE download_key = ? AND deleted_at IS NULL").get(incoming.downloadKey);
  const item = readStatementDownloadPayload({
    ...body,
    status: body.status ?? current?.status ?? "未导出",
    downloadedAt: body.downloadedAt ?? current?.downloaded_at ?? new Date().toISOString()
  }, current);
  if (current && !statementStatusTransitionIsAllowed(current.status, item.status, item.statementType)) {
    res.status(400).json({ message: "对账单状态只能按流程前进或返回一步" });
    return;
  }
  const row = await saveStatementDownload(item);
  await writeAudit(
    "update",
    "statement",
    item.downloadKey,
    auditChangeSummary(current || {}, item, [
      { key: "status", label: "状态" },
      { key: "paymentStatus", label: "收款状态" },
      { key: "paymentDate", label: "收款日期" }
    ], { entityLabel: "对账单" })
  );
  res.json(mapStatementDownload(row));
});

app.patch("/api/statement-downloads/:id/status", async (req, res) => {
  const id = Number(req.params.id);
  const requestedStatus = String(req.body.status ?? req.body.statementStatus ?? req.body.statement_status ?? "").trim();
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ message: "对账单记录无效" });
    return;
  }
  const current = await db.prepare("SELECT * FROM statement_downloads WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "对账单下载记录不存在" });
    return;
  }
  const type = normalizeStatementType(current.statement_type);
  const status = resolveStatementDownloadStatus(requestedStatus, type, "");
  if (!isEditableStatementDownloadStatus(status, type)) {
    res.status(400).json({ message: "请选择有效对账单状态" });
    return;
  }
  if (!statementStatusTransitionIsAllowed(current.status, status, type)) {
    res.status(400).json({ message: "对账单状态只能按流程前进或返回一步" });
    return;
  }
  const paymentStatus = statementStatusIsSettled(status, type) ? statementFinalStatusForType(type) : "未收款";
  const paymentDate = statementStatusIsSettled(status, type)
    ? normalizeStatementPaymentDate(current.payment_date || "", paymentStatus, type)
    : "";
  await db.prepare(`
    UPDATE statement_downloads
    SET status = ?,
        payment_status = ?,
        payment_date = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND deleted_at IS NULL
  `).run(status, paymentStatus, paymentDate, id);
  const row = await db.prepare("SELECT * FROM statement_downloads WHERE id = ?").get(id);
  await writeAudit(
    "update",
    "statement",
    current.download_key || String(id),
    auditChangeSummary(current, { ...current, status, paymentStatus, paymentDate }, [
      { key: "status", label: "状态" },
      { key: "paymentStatus", label: "收款状态" },
      { key: "paymentDate", label: "收款日期" }
    ], { entityLabel: "对账单" })
  );
  res.json(mapStatementDownload(row));
});

app.post("/api/statement-downloads/sync", async (req, res) => {
  const rows = Array.isArray(req.body.rows) ? req.body.rows.slice(0, 1000) : [];
  const savedRows = [];
  for (const source of rows) {
    const item = readStatementDownloadPayload(source || {});
    const row = await saveStatementDownload(item);
    savedRows.push(mapStatementDownload(row));
  }
  if (savedRows.length > 0) {
    await writeAudit("sync", "statement", "legacy-localStorage", `同步 ${savedRows.length} 条下载记录`);
  }
  res.json(savedRows);
});

app.get("/api/fee-items", async (_req, res) => {
  const rows = await db.prepare("SELECT * FROM fee_items WHERE deleted_at IS NULL ORDER BY sort_order ASC, id ASC").all();
  res.json(rows.map(mapFeeItem));
});

function normalizeDefaultDriverRole(value = "") {
  const text = String(value || "").trim();
  return ["香港司机", "大陆骑师", "跟随订单司机", "手动指定"].includes(text) ? text : "";
}

function requestHasFeeItemCostSource(body = {}) {
  return body.costSources !== undefined || body.costSource !== undefined || body.cost_source !== undefined;
}

function requestFeeItemCostSource(body = {}, fallback = "供应商") {
  if (body.costSources !== undefined) return feeItemCostSourceText(body.costSources);
  if (body.costSource !== undefined) return feeItemCostSourceText(body.costSource);
  if (body.cost_source !== undefined) return feeItemCostSourceText(body.cost_source);
  return feeItemCostSourceText(fallback);
}

async function findFeeItemNameConflict(name, excludingId = 0) {
  const variants = [...exportFeeNameVariants(name)];
  const placeholders = variants.map(() => "?").join(",");
  // Check old stored names too. An active alias takes priority over deleted rows.
  return db.prepare(`
    SELECT id, deleted_at FROM fee_items
    WHERE name IN (${placeholders}) AND id <> ?
    ORDER BY CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END, id
    LIMIT 1
  `).get(...variants, excludingId);
}

app.post("/api/fee-items", async (req, res) => {
  const requestedSortOrder = Number(req.body.sortOrder);
  const nextSortOrder = (await db.prepare(`
    SELECT COALESCE(MAX(sort_order), 0) + 1 AS value
    FROM fee_items
    WHERE deleted_at IS NULL
  `).get()).value;
  const item = {
    category: normalizeFeeItemCategory(req.body.category),
    name: canonicalExportFeeName(req.body.name),
    currency: String(req.body.currency || "港币").trim(),
    defaultAmount: Number(req.body.defaultAmount || 0),
    defaultDriverRole: normalizeDefaultDriverRole(req.body.defaultDriverRole || req.body.default_driver_role),
    costSource: feeItemCostSourceValue(requestFeeItemCostSource(req.body)),
    sortOrder: Number.isFinite(requestedSortOrder) && requestedSortOrder > 0 ? requestedSortOrder : nextSortOrder
  };
  if (!item.name) {
    res.status(400).json({ message: "收费项目名称不能为空" });
    return;
  }
  const duplicate = await findFeeItemNameConflict(item.name);
  if (duplicate && !duplicate.deleted_at) {
    res.status(409).json({ message: "收费项目名称不能重复" });
    return;
  }
  try {
    let id;
    if (duplicate) {
      // 名称在数据库中全局唯一：重新启用已删除项目并使用本次填写的设置。
      const restored = await db.prepare(`
        UPDATE fee_items
        SET category = @category, currency = @currency, default_amount = @defaultAmount,
            default_driver_role = @defaultDriverRole, cost_source = @costSource,
            sort_order = @sortOrder, deleted_at = NULL
        WHERE id = @id AND deleted_at IS NOT NULL
      `).run({ ...item, id: duplicate.id });
      if (!restored.changes) {
        res.status(409).json({ message: "收费项目名称不能重复" });
        return;
      }
      id = duplicate.id;
    } else {
      const result = await db.prepare(`
        INSERT INTO fee_items (category, name, currency, default_amount, default_driver_role, cost_source, sort_order)
        VALUES (@category, @name, @currency, @defaultAmount, @defaultDriverRole, @costSource, @sortOrder)
      `).run(item);
      id = result.lastInsertId;
    }
    await writeAudit(duplicate ? "restore" : "create", "fee_item", String(id), item.name);
    res.status(201).json(mapFeeItem(await db.prepare("SELECT * FROM fee_items WHERE id = ?").get(id)));
  } catch (error) {
    if (error?.code === "23505" && error?.constraint === "fee_items_name_key") {
      res.status(409).json({ message: "收费项目名称不能重复" });
      return;
    }
    throw error;
  }
});

app.patch("/api/fee-items/order", async (req, res) => {
  const ids = Array.isArray(req.body.ids)
    ? req.body.ids.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)
    : [];
  if (ids.length === 0) {
    res.status(400).json({ message: "请选择需要排序的收费项目" });
    return;
  }
  const existingRows = await db.prepare(`
    SELECT id
    FROM fee_items
    WHERE deleted_at IS NULL
  `).all();
  const existingIds = new Set(existingRows.map((row) => row.id));
  const orderedIds = [];
  ids.forEach((id) => {
    if (existingIds.has(id) && !orderedIds.includes(id)) orderedIds.push(id);
  });
  existingRows.forEach((row) => {
    if (!orderedIds.includes(row.id)) orderedIds.push(row.id);
  });
  const updateSort = await db.prepare("UPDATE fee_items SET sort_order = ? WHERE id = ? AND deleted_at IS NULL");
  const updateOrder = db.transaction(async (orderIds) => {
    for (const [index, id] of orderIds.entries()) {
      await updateSort.run(index + 1, id);
    }
  });
  await updateOrder(orderedIds);
  await writeAudit("update", "fee_item_order", "all", `调整收费项目顺序 ${orderedIds.length} 项`);
  const rows = await db.prepare("SELECT * FROM fee_items WHERE deleted_at IS NULL ORDER BY sort_order ASC, id ASC").all();
  res.json(rows.map(mapFeeItem));
});

app.patch("/api/fee-items/:id", async (req, res) => {
  const id = Number(req.params.id);
  const current = await db.prepare("SELECT * FROM fee_items WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "收费项目不存在或已删除" });
    return;
  }
  const item = {
    id,
    category: req.body.category === undefined
      ? feeItemCategoryValue(current.category)
      : normalizeFeeItemCategory(req.body.category),
    name: canonicalExportFeeName(req.body.name === undefined ? current.name : req.body.name),
    currency: req.body.currency === undefined ? current.currency : String(req.body.currency || "港币").trim(),
    defaultAmount: req.body.defaultAmount === undefined ? Number(current.default_amount || 0) : Number(req.body.defaultAmount || 0),
    defaultDriverRole: req.body.defaultDriverRole === undefined && req.body.default_driver_role === undefined
      ? (current.default_driver_role || "")
      : normalizeDefaultDriverRole(req.body.defaultDriverRole || req.body.default_driver_role),
    costSource: feeItemCostSourceValue(
      requestHasFeeItemCostSource(req.body)
        ? requestFeeItemCostSource(req.body, current.cost_source)
        : feeItemCostSourceText(current.cost_source)
    )
  };
  if (!item.name) {
    res.status(400).json({ message: "收费项目名称不能为空" });
    return;
  }
  const unchangedName = item.name === canonicalExportFeeName(current.name);
  // Keep legacy IDs and stored names stable when editing an existing item.
  // Historical alias pairs must remain editable without a database cleanup.
  if (unchangedName) item.name = current.name;
  const duplicate = unchangedName ? null : await findFeeItemNameConflict(item.name, id);
  if (duplicate) {
    res.status(409).json({ message: duplicate.deleted_at
      ? "该收费项目名称曾被删除，请新建同名项目以恢复，或使用其他名称"
      : "收费项目名称不能重复" });
    return;
  }
  let result;
  try {
    result = await db.prepare(`
    UPDATE fee_items
    SET category = @category, name = @name, currency = @currency, default_amount = @defaultAmount, default_driver_role = @defaultDriverRole, cost_source = @costSource
    WHERE id = @id AND deleted_at IS NULL
    `).run(item);
  } catch (error) {
    if (error?.code === "23505" && error?.constraint === "fee_items_name_key") {
      res.status(409).json({ message: "收费项目名称已存在，请刷新后重试" });
      return;
    }
    throw error;
  }
  if (result.changes === 0) {
    res.status(404).json({ message: "收费项目不存在或已删除" });
    return;
  }
  await writeAudit(
    "update",
    "fee_item",
    String(id),
    auditChangeSummary(current, item, [
      { key: "category", label: "类别" },
      { key: "name", label: "名称" },
      { key: "currency", label: "币种" },
      { key: "defaultAmount", label: "默认金额" },
      { key: "defaultDriverRole", label: "默认归属" },
      { key: "costSource", label: "成本归属" }
    ], { entityLabel: "收费项目" })
  );
  res.json(mapFeeItem(await db.prepare("SELECT * FROM fee_items WHERE id = ?").get(id)));
});

app.delete("/api/fee-items/:id", async (req, res) => {
  const id = Number(req.params.id);
  const result = await db.prepare("UPDATE fee_items SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL").run(id);
  if (result.changes === 0) {
    res.status(404).json({ message: "收费项目不存在或已删除" });
    return;
  }
  await writeAudit("delete", "fee_item", String(id), "移入回收站");
  res.json({ ok: true });
});

function readFreightRatePayload(body, current = null) {
  const customerId = String(body.customerId ?? body.customer_id ?? current?.customer_id ?? "").trim();
  const customerName = String(body.customerName ?? body.customer_name ?? current?.customer_name ?? "").trim();
  const level1 = String(body.level1 ?? current?.level1 ?? current?.city ?? "").trim();
  const level2 = String(body.level2 ?? current?.level2 ?? "").trim();
  const level3 = String(body.level3 ?? current?.level3 ?? "").trim();
  const cityValue = body.city ?? current?.city ?? "";
  const city = String(cityValue).trim() || level3 || level2 || level1;
  const fallbackEffectiveDate = current?.effective_date || todayInputValue();
  return {
    customerId,
    customerName,
    direction: String(body.direction ?? current?.direction ?? "").trim(),
    level1,
    level2,
    level3,
    city,
    tonnage: String(body.tonnage ?? current?.tonnage ?? "").trim(),
    rmbAmount: Number(body.rmbAmount ?? current?.rmb_amount ?? 0) || 0,
    hkdAmount: Number(body.hkdAmount ?? current?.hkd_amount ?? 0) || 0,
    sortOrder: Number(body.sortOrder ?? current?.sort_order ?? 0) || 0,
    effectiveDate: normalizeEffectiveDate(
      body.effectiveDate ?? body.effective_date ?? body.modifiedDate ?? body.modified_date ?? current?.effective_date,
      fallbackEffectiveDate
    )
  };
}

app.get("/api/freight-rates", async (_req, res) => {
  const rows = await db.prepare("SELECT * FROM freight_rates WHERE deleted_at IS NULL ORDER BY sort_order ASC, effective_date DESC, id ASC").all();
  res.json(rows.map(mapFreightRate));
});

app.post("/api/freight-rates", async (req, res) => {
  const item = readFreightRatePayload(req.body);
  if (!item.direction || !item.level1 || !item.tonnage) {
    res.status(400).json({ message: "方向、一级目录、吨位不能为空" });
    return;
  }
  const duplicate = await db.prepare(`
    SELECT id FROM freight_rates
    WHERE deleted_at IS NULL
      AND customer_id = ?
      AND direction = ? AND level1 = ? AND level2 = ? AND level3 = ? AND tonnage = ?
      AND effective_date = ?
  `).get(item.customerId, item.direction, item.level1, item.level2, item.level3, item.tonnage, item.effectiveDate);
  if (duplicate) {
    res.status(409).json({ message: "同方向、目录、吨位、修改日期的运费模板已存在" });
    return;
  }
  const result = await db.prepare(`
    INSERT INTO freight_rates (customer_id, customer_name, direction, level1, level2, level3, city, tonnage, rmb_amount, hkd_amount, sort_order, effective_date)
    VALUES (@customerId, @customerName, @direction, @level1, @level2, @level3, @city, @tonnage, @rmbAmount, @hkdAmount, @sortOrder, @effectiveDate)
  `).run(item);
  await writeAudit("create", "freight_rate", String(result.lastInsertId), `${item.customerName || "公共模板"}/${item.direction}/${item.level1}/${item.level2}/${item.level3}/${item.tonnage}/${item.effectiveDate}`);
  res.status(201).json(mapFreightRate(await db.prepare("SELECT * FROM freight_rates WHERE id = ?").get(result.lastInsertId)));
});

app.patch("/api/freight-rates/:id", async (req, res) => {
  const id = Number(req.params.id);
  const current = await db.prepare("SELECT * FROM freight_rates WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "运费模板不存在或已删除" });
    return;
  }
  const item = { id, ...readFreightRatePayload(req.body, current) };
  if (!item.direction || !item.level1 || !item.tonnage) {
    res.status(400).json({ message: "方向、一级目录、吨位不能为空" });
    return;
  }
  const duplicate = await db.prepare(`
    SELECT id FROM freight_rates
    WHERE deleted_at IS NULL AND id <> ?
      AND customer_id = ?
      AND direction = ? AND level1 = ? AND level2 = ? AND level3 = ? AND tonnage = ?
      AND effective_date = ?
  `).get(id, item.customerId, item.direction, item.level1, item.level2, item.level3, item.tonnage, item.effectiveDate);
  if (duplicate) {
    res.status(409).json({ message: "同方向、目录、吨位、修改日期的运费模板已存在" });
    return;
  }
  if (item.effectiveDate !== (current.effective_date || "1970-01-01")) {
    const result = await db.prepare(`
      INSERT INTO freight_rates (customer_id, customer_name, direction, level1, level2, level3, city, tonnage, rmb_amount, hkd_amount, sort_order, effective_date)
      VALUES (@customerId, @customerName, @direction, @level1, @level2, @level3, @city, @tonnage, @rmbAmount, @hkdAmount, @sortOrder, @effectiveDate)
    `).run(item);
    await writeAudit("create", "freight_rate", String(result.lastInsertId), `${item.customerName || "公共模板"}/${item.direction}/${item.level1}/${item.level2}/${item.level3}/${item.tonnage}/${item.effectiveDate}`);
    res.json(mapFreightRate(await db.prepare("SELECT * FROM freight_rates WHERE id = ?").get(result.lastInsertId)));
    return;
  }
  await db.prepare(`
    UPDATE freight_rates
    SET customer_id = @customerId, customer_name = @customerName,
        direction = @direction, level1 = @level1, level2 = @level2, level3 = @level3,
        city = @city, tonnage = @tonnage,
        rmb_amount = @rmbAmount, hkd_amount = @hkdAmount, sort_order = @sortOrder,
        effective_date = @effectiveDate, updated_at = CURRENT_TIMESTAMP
    WHERE id = @id AND deleted_at IS NULL
  `).run(item);
  await writeAudit(
    "update",
    "freight_rate",
    String(id),
    auditChangeSummary(current, item, [
      { key: "customerName", label: "客户" },
      { key: "direction", label: "方向" },
      { key: "level1", label: "一级目录" },
      { key: "level2", label: "二级目录" },
      { key: "level3", label: "三级目录" },
      { key: "tonnage", label: "吨位" },
      { key: "rmbAmount", label: "RMB" },
      { key: "hkdAmount", label: "HKD" },
      { key: "effectiveDate", label: "修改日期" }
    ], { entityLabel: "运费模板" })
  );
  res.json(mapFreightRate(await db.prepare("SELECT * FROM freight_rates WHERE id = ?").get(id)));
});

app.delete("/api/freight-rates/:id", async (req, res) => {
  const id = Number(req.params.id);
  const result = await db.prepare("UPDATE freight_rates SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL").run(id);
  if (result.changes === 0) {
    res.status(404).json({ message: "运费模板不存在或已删除" });
    return;
  }
  await writeAudit("delete", "freight_rate", String(id), "移入回收站");
  res.json({ ok: true });
});

app.get("/api/templates", async (req, res) => {
  const includeContent = req.query.includeContent !== "0" && req.query.includeContent !== "false";
  let rows = await db.prepare("SELECT * FROM templates WHERE deleted_at IS NULL ORDER BY updated_at DESC, id DESC").all();
  if (req.query.scope === "export") {
    rows = rows.filter((row) => !["order-freight-template", "outsourced-cost-rule"].includes(templateContentType(row.content)));
  }
  res.json(rows.map((row) => mapTemplate(row, { includeContent })));
});

app.get("/api/templates/:id", async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.prepare("SELECT * FROM templates WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "模板不存在或已删除" });
    return;
  }
  res.json(mapTemplate(row, { includeContent: true }));
});

app.post("/api/templates", async (req, res) => {
  const item = {
    name: String(req.body.name || "").trim(),
    format: String(req.body.format || "通用").trim() || "通用",
    description: String(req.body.description || "").trim(),
    content: normalizeTemplateFeeNames(String(req.body.content || "").trim())
  };
  if (!item.name) {
    res.status(400).json({ message: "模板名称不能为空" });
    return;
  }
  if (isProtectedTemplateName(item.name)) {
    res.status(400).json({ message: `${item.name}为系统保留模板，不能新建` });
    return;
  }
  // 唯一约束 templates_name_key 覆盖已删除记录，查重不能只看 deleted_at IS NULL。
  const duplicate = await db.prepare("SELECT id, deleted_at FROM templates WHERE name = ?").get(item.name);
  if (duplicate) {
    res.status(409).json({
      message: duplicate.deleted_at
        ? "模板名称已存在于回收站，请换一个名称或先从回收站清理同名模板"
        : "模板名称已存在"
    });
    return;
  }
  try {
    const result = await db.prepare(`
      INSERT INTO templates (name, format, description, content, updated_at)
      VALUES (@name, @format, @description, @content, CURRENT_TIMESTAMP)
    `).run(item);
    await writeAudit("create", "template", String(result.lastInsertId), item.name);
    res.status(201).json(mapTemplate(await db.prepare("SELECT * FROM templates WHERE id = ?").get(result.lastInsertId)));
  } catch (error) {
    if (String(error?.code || "") === "23505" || /templates_name_key|duplicate key/i.test(String(error?.message || ""))) {
      res.status(409).json({ message: "模板名称已存在" });
      return;
    }
    throw error;
  }
});

app.patch("/api/templates/:id", async (req, res) => {
  const id = Number(req.params.id);
  const current = await db.prepare("SELECT * FROM templates WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "模板不存在或已删除" });
    return;
  }
  const item = {
    id,
    name: req.body.name === undefined ? current.name : String(req.body.name || "").trim(),
    format: "通用",
    description: req.body.description === undefined ? current.description : String(req.body.description || "").trim(),
    content: normalizeTemplateFeeNames(req.body.content === undefined ? current.content : String(req.body.content || "").trim())
  };
  if (!item.name) {
    res.status(400).json({ message: "模板名称不能为空" });
    return;
  }
  if (isProtectedTemplateName(current.name)) {
    if (!isEditableProtectedTemplateName(current.name)) {
      res.status(400).json({ message: `${current.name}为系统保留模板，不能修改` });
      return;
    }
    // 通用模板：只允许改内容，名称保持不变
    item.name = current.name;
  } else if (isProtectedTemplateName(item.name)) {
    res.status(400).json({ message: `${item.name}为系统保留模板，不能修改` });
    return;
  }
  // 唯一约束 templates_name_key 覆盖已删除记录，查重不能只看 deleted_at IS NULL。
  const duplicate = await db.prepare("SELECT id, deleted_at FROM templates WHERE name = ? AND id != ?").get(item.name, id);
  if (duplicate) {
    res.status(409).json({
      message: duplicate.deleted_at
        ? "模板名称已存在于回收站，请换一个名称或先从回收站清理同名模板"
        : "模板名称已存在"
    });
    return;
  }
  try {
    const result = await db.prepare(`
      UPDATE templates
      SET name = @name, format = @format, description = @description,
          content = @content, updated_at = CURRENT_TIMESTAMP
      WHERE id = @id AND deleted_at IS NULL
    `).run(item);
    if (result.changes === 0) {
      res.status(404).json({ message: "模板不存在或已删除" });
      return;
    }
    await writeAudit(
      "update",
      "template",
      String(id),
      auditChangeSummary(current, item, [
        { key: "name", label: "模板名称" },
        { key: "description", label: "说明" },
        { key: "content", label: "内容", formatBefore: (value) => auditPreviewValue(value, 18), formatAfter: (value) => auditPreviewValue(value, 18) }
      ], { entityLabel: "模板" })
    );
    res.json(mapTemplate(await db.prepare("SELECT * FROM templates WHERE id = ?").get(id)));
  } catch (error) {
    if (String(error?.code || "") === "23505" || /templates_name_key|duplicate key/i.test(String(error?.message || ""))) {
      res.status(409).json({ message: "模板名称已存在" });
      return;
    }
    throw error;
  }
});

app.delete("/api/templates/:id", async (req, res) => {
  const id = Number(req.params.id);
  const current = await db.prepare("SELECT id, name FROM templates WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "模板不存在或已删除" });
    return;
  }
  if (isProtectedTemplateName(current.name)) {
    res.status(400).json({ message: `${current.name}为系统保留模板，不能删除` });
    return;
  }
  const result = await db.prepare("UPDATE templates SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL").run(id);
  if (result.changes === 0) {
    res.status(404).json({ message: "模板不存在或已删除" });
    return;
  }
  await writeAudit("delete", "template", String(id), "移入回收站");
  res.json({ ok: true });
});

app.get("/api/rules", async (_req, res) => {
  const rows = await db.prepare("SELECT * FROM rule_items WHERE deleted_at IS NULL ORDER BY id ASC").all();
  res.json(rows.map(mapRule));
});

app.post("/api/rules", async (req, res) => {
  const item = {
    ruleType: String(req.body.ruleType || "业务规则").trim(),
    name: String(req.body.name || "").trim(),
    content: String(req.body.content || "").trim(),
    enabled: req.body.enabled === false ? 0 : 1
  };
  if (!item.name) {
    res.status(400).json({ message: "规则名称不能为空" });
    return;
  }
  const result = await db.prepare(`
    INSERT INTO rule_items (rule_type, name, content, enabled)
    VALUES (@ruleType, @name, @content, @enabled)
  `).run(item);
  await writeAudit("create", "rule", String(result.lastInsertId), item.name);
  res.status(201).json(mapRule(await db.prepare("SELECT * FROM rule_items WHERE id = ?").get(result.lastInsertId)));
});

app.patch("/api/rules/:id", async (req, res) => {
  const id = Number(req.params.id);
  const current = await db.prepare("SELECT * FROM rule_items WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "规则不存在或已删除" });
    return;
  }
  const item = {
    id,
    ruleType: req.body.ruleType === undefined ? current.rule_type : String(req.body.ruleType || "业务规则").trim(),
    name: req.body.name === undefined ? current.name : String(req.body.name || "").trim(),
    content: req.body.content === undefined ? current.content : String(req.body.content || "").trim(),
    enabled: req.body.enabled === undefined ? current.enabled : (req.body.enabled === false ? 0 : 1)
  };
  if (!item.name) {
    res.status(400).json({ message: "规则名称不能为空" });
    return;
  }
  const result = await db.prepare(`
    UPDATE rule_items
    SET rule_type = @ruleType, name = @name, content = @content, enabled = @enabled
    WHERE id = @id AND deleted_at IS NULL
  `).run(item);
  if (result.changes === 0) {
    res.status(404).json({ message: "规则不存在或已删除" });
    return;
  }
  await writeAudit(
    "update",
    "rule",
    String(id),
    auditChangeSummary(current, item, [
      { key: "ruleType", label: "规则类型" },
      { key: "name", label: "名称" },
      { key: "content", label: "内容", formatBefore: (value) => auditPreviewValue(value, 18), formatAfter: (value) => auditPreviewValue(value, 18) },
      { key: "enabled", label: "启用" }
    ], { entityLabel: "规则" })
  );
  res.json(mapRule(await db.prepare("SELECT * FROM rule_items WHERE id = ?").get(id)));
});

app.delete("/api/rules/:id", async (req, res) => {
  const id = Number(req.params.id);
  const result = await db.prepare("UPDATE rule_items SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL").run(id);
  if (result.changes === 0) {
    res.status(404).json({ message: "规则不存在或已删除" });
    return;
  }
  await writeAudit("delete", "rule", String(id), "移入回收站");
  res.json({ ok: true });
});

app.get("/api/master-data", async (_req, res) => {
  const rows = await db.prepare("SELECT * FROM master_data WHERE deleted_at IS NULL ORDER BY type ASC, sort_order ASC, id ASC").all();
  res.json(rows.map(mapMasterData));
});

app.post("/api/master-data", async (req, res) => {
  const item = {
    type: String(req.body.type || "").trim(),
    name: String(req.body.name || "").trim(),
    value: String(req.body.value || req.body.name || "").trim(),
    sortOrder: Number(req.body.sortOrder || 0)
  };
  if (item.type === "口岸") {
    item.name = normalizePortText(item.name);
    item.value = normalizePortText(item.value || item.name);
  }
  if (!item.type || !item.name) {
    res.status(400).json({ message: "类型和名称不能为空" });
    return;
  }
  const duplicate = await db.prepare("SELECT id FROM master_data WHERE type = ? AND name = ? AND deleted_at IS NULL").get(item.type, item.name);
  if (duplicate) {
    res.status(409).json({ message: "基础数据已存在" });
    return;
  }
  const result = await db.prepare(`
    INSERT INTO master_data (type, name, value, sort_order)
    VALUES (@type, @name, @value, @sortOrder)
  `).run(item);
  await writeAudit("create", "master_data", String(result.lastInsertId), `${item.type}/${item.name}`);
  res.status(201).json(mapMasterData(await db.prepare("SELECT * FROM master_data WHERE id = ?").get(result.lastInsertId)));
});

app.patch("/api/master-data/:id", async (req, res) => {
  const id = Number(req.params.id);
  const current = await db.prepare("SELECT * FROM master_data WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "基础数据不存在或已删除" });
    return;
  }
  const item = {
    id,
    type: req.body.type === undefined ? current.type : String(req.body.type || "").trim(),
    name: req.body.name === undefined ? current.name : String(req.body.name || "").trim(),
    value: req.body.value === undefined ? current.value : String(req.body.value || req.body.name || current.name || "").trim(),
    sortOrder: req.body.sortOrder === undefined ? Number(current.sort_order || 0) : Number(req.body.sortOrder || 0)
  };
  if (item.type === "口岸") {
    item.name = normalizePortText(item.name);
    item.value = normalizePortText(item.value || item.name);
  }
  if (!item.type || !item.name) {
    res.status(400).json({ message: "类型和名称不能为空" });
    return;
  }
  const duplicate = await db.prepare("SELECT id FROM master_data WHERE type = ? AND name = ? AND id != ? AND deleted_at IS NULL").get(item.type, item.name, id);
  if (duplicate) {
    res.status(409).json({ message: "基础数据已存在" });
    return;
  }
  const result = await db.prepare(`
    UPDATE master_data
    SET type = @type, name = @name, value = @value, sort_order = @sortOrder
    WHERE id = @id AND deleted_at IS NULL
  `).run(item);
  if (result.changes === 0) {
    res.status(404).json({ message: "基础数据不存在或已删除" });
    return;
  }
  await writeAudit(
    "update",
    "master_data",
    String(id),
    auditChangeSummary(current, item, [
      { key: "type", label: "类型" },
      { key: "name", label: "名称" },
      { key: "value", label: "值" },
      { key: "sortOrder", label: "排序" }
    ], { entityLabel: "基础数据" })
  );
  res.json(mapMasterData(await db.prepare("SELECT * FROM master_data WHERE id = ?").get(id)));
});

app.delete("/api/master-data/:id", async (req, res) => {
  const id = Number(req.params.id);
  const result = await db.prepare("UPDATE master_data SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL").run(id);
  if (result.changes === 0) {
    res.status(404).json({ message: "基础数据不存在或已删除" });
    return;
  }
  await writeAudit("delete", "master_data", String(id), "移入回收站");
  res.json({ ok: true });
});

app.get("/api/accounts", async (_req, res) => {
  const rows = await db.prepare("SELECT * FROM app_accounts WHERE deleted_at IS NULL ORDER BY id ASC").all();
  res.json(rows.map(mapAccount));
});

app.post("/api/accounts", async (req, res) => {
  const role = normalizeAccountRole(req.body.role || "跟单员");
  const password = String(req.body.password || "");
  const item = {
    username: String(req.body.username || "").trim(),
    displayName: String(req.body.displayName || "").trim(),
    role,
    roleLevel: roleLevelFor(role),
    status: String(req.body.status || "启用").trim(),
    passwordHash: password ? hashPassword(password) : "",
    hireDate: String(req.body.hireDate || "").trim(),
    phone: String(req.body.phone || "").trim(),
    email: String(req.body.email || "").trim(),
    note: String(req.body.note || "").trim()
  };
  item.permissions = JSON.stringify(accountPermissionsForAccount(item));
  if (!item.username) {
    res.status(400).json({ message: "账号不能为空" });
    return;
  }
  if (password.length < 4) {
    res.status(400).json({ message: "登录密码至少 4 位" });
    return;
  }
  const duplicate = await db.prepare("SELECT id FROM app_accounts WHERE username = ? AND deleted_at IS NULL").get(item.username);
  if (duplicate) {
    res.status(409).json({ message: "账号已存在" });
    return;
  }
  const result = await db.prepare(`
    INSERT INTO app_accounts (username, display_name, role, role_level, status, password_hash, hire_date, phone, email, note, permissions)
    VALUES (@username, @displayName, @role, @roleLevel, @status, @passwordHash, @hireDate, @phone, @email, @note, @permissions)
  `).run(item);
  await writeAudit("create", "account", String(result.lastInsertId), item.username);
  res.status(201).json(mapAccount(await db.prepare("SELECT * FROM app_accounts WHERE id = ?").get(result.lastInsertId)));
});

app.patch("/api/accounts/:id", async (req, res) => {
  const id = Number(req.params.id);
  const current = await db.prepare("SELECT * FROM app_accounts WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!current) {
    res.status(404).json({ message: "账号不存在或已删除" });
    return;
  }
  const role = req.body.role === undefined ? normalizeAccountRole(current.role) : normalizeAccountRole(req.body.role || "跟单员");
  const password = String(req.body.password || "");
  const item = {
    id,
    username: req.body.username === undefined ? current.username : String(req.body.username || "").trim(),
    displayName: req.body.displayName === undefined ? current.display_name : String(req.body.displayName || "").trim(),
    role,
    roleLevel: roleLevelFor(role),
    status: req.body.status === undefined ? current.status : String(req.body.status || "启用").trim(),
    passwordHash: password ? hashPassword(password) : null,
    hireDate: req.body.hireDate === undefined ? current.hire_date : String(req.body.hireDate || "").trim(),
    phone: req.body.phone === undefined ? current.phone : String(req.body.phone || "").trim(),
    email: req.body.email === undefined ? current.email : String(req.body.email || "").trim(),
    note: req.body.note === undefined ? current.note : String(req.body.note || "").trim()
  };
  item.permissions = JSON.stringify(accountPermissionsForAccount(item));
  if (!item.username) {
    res.status(400).json({ message: "账号不能为空" });
    return;
  }
  if (current.username === "admin" && item.username !== "admin") {
    res.status(409).json({ message: "默认管理员账号不可改名" });
    return;
  }
  if (password && password.length < 4) {
    res.status(400).json({ message: "登录密码至少 4 位" });
    return;
  }
  const duplicate = await db.prepare("SELECT id FROM app_accounts WHERE username = ? AND id != ? AND deleted_at IS NULL").get(item.username, id);
  if (duplicate) {
    res.status(409).json({ message: "账号已存在" });
    return;
  }
  const result = await db.prepare(`
    UPDATE app_accounts
    SET username = @username, display_name = @displayName, role = @role,
        role_level = @roleLevel, status = @status,
        password_hash = COALESCE(@passwordHash, password_hash),
        hire_date = @hireDate, phone = @phone, email = @email, note = @note,
        permissions = @permissions,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id AND deleted_at IS NULL
  `).run(item);
  if (result.changes === 0) {
    res.status(404).json({ message: "账号不存在或已删除" });
    return;
  }
  await writeAudit(
    "update",
    "account",
    String(id),
    auditChangeSummary(current, item, [
      { key: "username", label: "账号" },
      { key: "displayName", label: "姓名" },
      { key: "role", label: "部门" },
      { key: "status", label: "状态" },
      { key: "hireDate", label: "入职日期" },
      { key: "phone", label: "电话" },
      { key: "email", label: "邮箱" }
    ], { entityLabel: "账号" })
  );
  res.json(mapAccount(await db.prepare("SELECT * FROM app_accounts WHERE id = ?").get(id)));
});

app.delete("/api/accounts/:id", async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.prepare("SELECT username FROM app_accounts WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "账号不存在或已删除" });
    return;
  }
  if (row.username === "admin") {
    res.status(409).json({ message: "默认管理员账号不可删除" });
    return;
  }
  await db.prepare("UPDATE app_accounts SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
  await writeAudit("delete", "account", String(id), row.username);
  res.json({ ok: true });
});

app.get("/api/address-book", async (_req, res) => {
  const rows = await db.prepare("SELECT * FROM address_book WHERE deleted_at IS NULL ORDER BY id DESC").all();
  res.json(rows.map(mapAddressBook));
});

app.post("/api/address-book", async (req, res) => {
  const item = normalizeAddressBookPayload(req.body);
  if (!item.address) {
    res.status(400).json({ message: "请填写详细地址" });
    return;
  }
  const result = await db.prepare(`
    INSERT INTO address_book (area, contact, phone, address, note)
    VALUES (@area, @contact, @phone, @address, @note)
  `).run(item);
  await writeAudit("create", "address_book", String(result.lastInsertId), item.address);
  res.status(201).json(mapAddressBook(await db.prepare("SELECT * FROM address_book WHERE id = ?").get(result.lastInsertId)));
});

app.patch("/api/address-book/:id", async (req, res) => {
  const id = Number(req.params.id);
  const existing = await db.prepare("SELECT * FROM address_book WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!existing) {
    res.status(404).json({ message: "地址不存在或已删除" });
    return;
  }
  const item = normalizeAddressBookPayload(req.body);
  if (!item.address) {
    res.status(400).json({ message: "请填写详细地址" });
    return;
  }
  await db.prepare(`
    UPDATE address_book
    SET area = @area,
        contact = @contact,
        phone = @phone,
        address = @address,
        note = @note,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `).run({ id, ...item });
  await writeAudit(
    "update",
    "address_book",
    String(id),
    auditChangeSummary(existing, item, [
      { key: "area", label: "片区" },
      { key: "contact", label: "联系人" },
      { key: "phone", label: "电话" },
      { key: "address", label: "地址" },
      { key: "note", label: "备注" }
    ], { entityLabel: "地址" })
  );
  res.json(mapAddressBook(await db.prepare("SELECT * FROM address_book WHERE id = ?").get(id)));
});

app.delete("/api/address-book/:id", async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.prepare("SELECT * FROM address_book WHERE id = ? AND deleted_at IS NULL").get(id);
  if (!row) {
    res.status(404).json({ message: "地址不存在或已删除" });
    return;
  }
  await db.prepare("UPDATE address_book SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
  await writeAudit("delete", "address_book", String(id), row.address);
  res.json({ ok: true });
});

app.post("/api/address-book/batch-delete", async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
  if (ids.length === 0) {
    res.status(400).json({ message: "请先勾选地址" });
    return;
  }
  const deleteOne = await db.prepare("UPDATE address_book SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL");
  const transaction = db.transaction(async (items) => {
    for (const id of items) {
      await deleteOne.run(id);
    }
  });
  await transaction(ids);
  await writeAudit("delete", "address_book", ids.join(","), `批量删除 ${ids.length} 条地址`);
  res.json({ ok: true, count: ids.length });
});

app.get("/api/address-history-hidden", async (_req, res) => {
  const rows = await db.prepare("SELECT * FROM hidden_history_addresses ORDER BY created_at DESC").all();
  res.json(rows.map((row) => ({
    key: row.address_key,
    address: row.address,
    createdAt: row.created_at
  })));
});

app.post("/api/address-history-hidden", async (req, res) => {
  const address = String(req.body.address || "").trim();
  const key = addressHistoryKey(req.body.key || address);
  if (!address || !key) {
    res.status(400).json({ message: "地址不能为空" });
    return;
  }
  await db.prepare(`
    INSERT INTO hidden_history_addresses (address_key, address)
    VALUES (@key, @address)
    ON CONFLICT(address_key) DO UPDATE SET address = excluded.address
  `).run({ key, address });
  await writeAudit("delete", "address_history", key, address);
  res.status(201).json({ key, address });
});

app.get("/api/audit-logs", async (req, res) => {
  const requestedPage = Number(req.query.page || 1);
  const requestedPageSize = Number(req.query.pageSize || 100);
  const pageSize = Math.min(100, Math.max(1, Number.isFinite(requestedPageSize) ? Math.floor(requestedPageSize) : 100));
  const totalRow = await db.prepare("SELECT COUNT(*) AS count FROM audit_logs").get();
  const total = Math.min(1000, Number(totalRow?.count || 0));
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, Number.isFinite(requestedPage) ? Math.floor(requestedPage) : 1), totalPages);
  const offset = (page - 1) * pageSize;
  const rows = total > 0
    ? await db.prepare(`
        WITH latest_audit_logs AS (
          SELECT *
          FROM audit_logs
          ORDER BY id DESC
          LIMIT 1000
        )
        SELECT *
        FROM latest_audit_logs
        ORDER BY id DESC
        LIMIT ? OFFSET ?
      `).all(pageSize, offset)
    : [];
  res.json({
    items: rows.map(mapAuditLog),
    page,
    pageSize,
    total,
    totalPages
  });
});

function normalizeLocationEntriesForBackfill(currentValue, fallbackText = "") {
  const currentEntries = normalizeLocationEntries(currentValue, "", { parseLegacy: false });
  if (currentEntries.length) return currentEntries;
  return splitLegacyLocationEntries(fallbackText);
}

function backfillDispatchRowLocation(row = {}, target = "") {
  const camelKey = `${target}Locations`;
  const snakeKey = `${target}_locations`;
  const currentValue = hasOwnValue(row, camelKey) ? row[camelKey] : row[snakeKey];
  const entries = normalizeLocationEntriesForBackfill(currentValue, row[target]);
  if (!entries.length) return { row, changed: false };
  const nextText = composeLocationEntriesText(entries) || userRawMultilineTextValue(row[target]);
  const next = {
    ...row,
    [target]: nextText,
    [camelKey]: entries
  };
  if (hasOwnValue(next, snakeKey)) delete next[snakeKey];
  const changed = JSON.stringify(row[camelKey] || []) !== JSON.stringify(entries)
    || String(row[target] || "") !== nextText
    || hasOwnValue(row, snakeKey);
  return { row: next, changed };
}

function backfillDispatchRowLocations(row = {}) {
  let changed = false;
  let next = row && typeof row === "object" && !Array.isArray(row) ? { ...row } : {};
  ["loading", "unloading"].forEach((target) => {
    const result = backfillDispatchRowLocation(next, target);
    next = result.row;
    changed = changed || result.changed;
  });
  return { row: next, changed };
}

async function backfillOrderLocationColumns() {
  const hasLoadingLocations = await orderColumnExists("loading_locations");
  const hasUnloadingLocations = await orderColumnExists("unloading_locations");
  if (!hasLoadingLocations && !hasUnloadingLocations) return 0;
  if (!hasLoadingLocations || !hasUnloadingLocations) return 0;
  const rows = await db.prepare(`
    SELECT no, loading, loading_locations, unloading, unloading_locations
    FROM orders
    WHERE deleted_at IS NULL
      AND (
        (COALESCE(loading, '') <> '' AND COALESCE(NULLIF(loading_locations, ''), '[]') = '[]')
        OR (COALESCE(unloading, '') <> '' AND COALESCE(NULLIF(unloading_locations, ''), '[]') = '[]')
      )
  `).all();
  if (!rows.length) return 0;

  const update = await db.prepare(`
    UPDATE orders
    SET loading = @loading,
        loading_locations = @loadingLocationsJson,
        unloading = @unloading,
        unloading_locations = @unloadingLocationsJson
    WHERE no = @no
  `);
  let changed = 0;
  const transaction = db.transaction(async (items) => {
    for (const row of items) {
      const loadingLocations = normalizeLocationEntriesForBackfill(row.loading_locations, row.loading);
      const unloadingLocations = normalizeLocationEntriesForBackfill(row.unloading_locations, row.unloading);
      const loading = composeLocationEntriesText(loadingLocations) || userRawMultilineTextValue(row.loading);
      const unloading = composeLocationEntriesText(unloadingLocations) || userRawMultilineTextValue(row.unloading);
      await update.run({
        no: row.no,
        loading,
        loadingLocationsJson: locationEntriesJson(loadingLocations),
        unloading,
        unloadingLocationsJson: locationEntriesJson(unloadingLocations)
      });
      changed += 1;
    }
  });
  await transaction(rows);
  return changed;
}

async function backfillDispatchPlanLocationRows() {
  const plans = await db.prepare("SELECT plan_date, rows_json FROM dispatch_plans").all();
  if (!plans.length) return 0;
  let changed = 0;
  const transaction = db.transaction(async (items) => {
    for (const plan of items) {
      const rows = parseDispatchPlanRowsJson(plan.rows_json);
      let planChanged = false;
      const nextRows = rows.map((row) => {
        const result = backfillDispatchRowLocations(row);
        planChanged = planChanged || result.changed;
        return result.row;
      });
      if (!planChanged) continue;
      await updateDispatchPlanRowsJson(plan.plan_date, JSON.stringify(nextRows));
      changed += 1;
    }
  });
  await transaction(plans);
  return changed;
}

async function backfillOrderCustomsDeclarationNos() {
  if (!(await orderColumnExists("customs_declaration_nos"))) return 0;
  const rows = await db.prepare(`
    SELECT no, customs_declaration_nos, remark
    FROM orders
    WHERE COALESCE(remark, '') ~ ?
  `).all(ORDER_CUSTOMS_DECLARATION_NOS_REMARK_PATTERN);
  if (!rows.length) return 0;

  const update = await db.prepare(`
    UPDATE orders
    SET customs_declaration_nos = @customsDeclarationNos,
        remark = @nextRemark
    WHERE no = @no
      AND remark = @remark
      AND customs_declaration_nos = @storedDeclarationNos
  `);
  let changed = 0;
  const transaction = db.transaction(async (items) => {
    for (const row of items) {
      const storedNos = orderCustomsDeclarationNosFromColumn(row.customs_declaration_nos);
      const legacyNos = orderCustomsDeclarationNosFromRemark(row.remark);
      const customsDeclarationNos = normalizeOrderCustomsDeclarationNos([...storedNos, ...legacyNos]);
      const nextRemark = stripOrderCustomsDeclarationNosRemark(row.remark);
      if (nextRemark === row.remark && JSON.stringify(customsDeclarationNos) === JSON.stringify(storedNos)) continue;
      const result = await update.run({
        no: row.no,
        storedDeclarationNos: row.customs_declaration_nos,
        customsDeclarationNos: JSON.stringify(customsDeclarationNos),
        remark: row.remark,
        nextRemark
      });
      changed += Number(result.changes || 0);
    }
  });
  await transaction(rows);
  return changed;
}

async function backfillStructuredLocationData() {
  const declarationNoCount = await backfillOrderCustomsDeclarationNos();
  const orderCount = await backfillOrderLocationColumns();
  const planCount = await backfillDispatchPlanLocationRows();
  if (declarationNoCount) {
    console.log(`Moved legacy order customs declaration numbers out of remarks: ${declarationNoCount}`);
  }
  if (orderCount || planCount) {
    console.log(`Backfilled structured loading/unloading locations: orders=${orderCount}, dispatch_plans=${planCount}`);
  }
}

if (startupDatabaseMaintenanceEnabled) {
  try {
    await backfillStructuredLocationData();
    await migrateDatabaseFilesToOss();
  } catch (error) {
    console.error("Startup database maintenance failed", error);
    process.exit(1);
  }
} else {
  console.log("Startup database maintenance is disabled; skipping database backfills and file OSS migration.");
}

const server = http.createServer(app);
realtimeHub = createRealtimeHub({
  server,
  authenticate: authenticateRealtimeToken
});
listenRealtimeEvents((event) => realtimeHub?.broadcast(event));

server.listen(port, () => {
  console.log(`Hanye API listening on http://127.0.0.1:${port}`);
  console.log(`PostgreSQL database: ${databaseInfo}`);
  Promise.all([
    loadSpecialCustomerOrderLookup(),
    loadCustomerShortNameMap({ category: "运输客户" }),
    loadCustomerSpecialCustomerMap(),
    loadTransportCustomerFeatureMap(),
    orderDispatchLoadInfoLookup()
  ]).catch((error) => {
    console.warn("Order list lookup warm-up failed:", error.message);
  });
});
