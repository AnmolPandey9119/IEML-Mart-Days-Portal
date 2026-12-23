require("dotenv").config();
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const compression = require("compression");
const cookieParser = require("cookie-parser");
const jwt = require("jsonwebtoken");
const pool = require("./db");

const app = express();
app.use(compression()); // gzip/br every response — HTML/CSS/JS/JSON compress ~70-80%
const PORT = process.env.PORT || 4000;
const IS_PROD = process.env.NODE_ENV === "production";
const COOKIE_NAME = "ieml_mart_token";

app.set("trust proxy", 1); // Render sits behind a proxy — needed so req.ip is real

// ---------------------------------------------------------------------
// BRANDING — only thing you'd change if this portal is ever pointed at
// a different sub-event. Everything else below reads from here.
// ---------------------------------------------------------------------
const BRANDING = {
  eventName: process.env.EVENT_NAME || "IEML Mart Sourcing Days",
  edition: process.env.EVENT_EDITION || "32nd Edition",
  tagline: process.env.EVENT_TAGLINE || "Source Better. Discover More.",
  dateRange: process.env.EVENT_DATE_RANGE || "14–15 Dec 2026",
  coLocatedWith: process.env.EVENT_CO_LOCATED || "Global Bhakti Fest",
  venue: process.env.EVENT_VENUE || "India Expo Centre & Mart, Greater Noida, UP",
  registrationUrl: process.env.REGISTRATION_URL || "https://ieml-martdays-registration.vercel.app/",
  ownerRegistrationUrl: process.env.OWNER_REGISTRATION_URL || "https://ieml-mart-owner.vercel.app/",
};

// ---------------------------------------------------------------------
// VISITOR TABLE MAPPING
// ---------------------------------------------------------------------
// This portal reads from the SAME Neon database the public registration
// site (ieml-martdays-registration.vercel.app) already writes to. Set
// buyers_TABLE + the column names below to match that table exactly.
//
// Defaults below are our best guess from the live registration form's
// field names. To CONFIRM (or fix) them without touching any code, sign
// in to this portal once it's deployed and open Settings → "Check DB
// columns" in the sidebar (calls GET /api/schema-check) — it lists the
// real column names straight from Postgres. Then just edit the values
// below to match and redeploy.
//
// Confirmed live schema (given by the team): the buyer registrations
// table is `mart_days_registrations`. It has NO separate `id` column —
// `urn` (TEXT) is itself the primary key, and the timestamp column is
// `registered_at`, not `created_at`. The registration form and its badge
// print/scan kiosk also now write: nature_of_business, annual_turnover,
// known_through, online_seller, products_of_interest, print_count,
// scan_count, last_scanned_at, badge_download_count.
// ---------------------------------------------------------------------
const buyers_TABLE = process.env.buyers_TABLE || "mart_days_registrations";
const COL = {
  id: "urn", // urn IS the primary key — there is no separate id column
  urn: "urn",
  buyerType: "buyer_type",
  fullName: "full_name",
  companyName: "company_name",
  designation: "designation",
  email: "email",
  phone: "phone_number",
  address: "address",
  country: "country",
  state: "state",
  district: "district",
  pincode: "pincode",
  createdAt: "registered_at",
  // These two are ADDED by migrations/schema.sql — they do not exist on
  // the registration site's original table, so it's safe for this
  // portal to own them.
  attended: "attended",
  attendedAt: "attended_at",
  // Also added by migrations/schema.sql — registration approval workflow.
  status: "status",
  // Also added by migrations/schema.sql — lead source ("Website" by
  // default; "Meta" or "WhatsApp" for anything brought in via Bulk
  // Upload, depending which the admin picks at upload time).
  source: "source",
  // Also added by migrations/schema.sql — which Bulk Upload batch this
  // row came from (NULL for rows that were never bulk-uploaded). Lets a
  // whole batch be reverted later by id — see bulk_upload_batches below.
  bulkBatchId: "bulk_batch_id",
  // Business/interest details collected by the registration form.
  natureOfBusiness: "nature_of_business",
  annualTurnover: "annual_turnover",
  knownThrough: "known_through",
  onlineSeller: "online_seller",
  productsOfInterest: "products_of_interest",
  // Badge print/scan tracking — written by the registration site's
  // badge kiosk/scanner, read-only from this portal's point of view.
  printCount: "print_count",
  scanCount: "scan_count",
  lastScannedAt: "last_scanned_at",
  badgeDownloadCount: "badge_download_count",
};
const STATUS_VALUES = ["Registered", "Approved", "Rejected"];
// Fields the "Edit" action is allowed to change. Deliberately excludes
// urn/registered_at/attended/print_count/scan_count/last_scanned_at/
// badge_download_count — those are either identity, handled by their own
// dedicated actions, or owned by the badge kiosk/scanner, not the admin.
const EDITABLE_VISITOR_FIELDS = [
  "buyerType", "fullName", "companyName", "designation",
  "email", "phone", "address", "country", "state", "district", "pincode",
  "natureOfBusiness", "annualTurnover", "knownThrough", "onlineSeller", "productsOfInterest",
  "source",
];
// Dropdown options offered for the "Source" field (filter + edit). Not
// enforced strictly server-side — an existing/unusual value already on a
// row is always preserved and shown as an extra option by the frontend.
const SOURCE_VALUES = ["Website", "Meta", "WhatsApp", "Other"];
// Columns actually shown/searchable in the buyers table (in this order).
const VISITOR_LIST_COLUMNS = [
  { key: "urn", label: "URN" },
  { key: "fullName", label: "Full Name" },
  { key: "companyName", label: "Company" },
  { key: "designation", label: "Designation" },
  { key: "buyerType", label: "Buyer Type" },
  { key: "source", label: "Source" },
  { key: "phone", label: "Phone" },
  { key: "email", label: "Email" },
  { key: "country", label: "Country" },
  { key: "state", label: "State" },
  { key: "district", label: "District" },
  { key: "pincode", label: "Pincode" },
  { key: "natureOfBusiness", label: "Nature of Business" },
  { key: "annualTurnover", label: "Annual Turnover" },
  { key: "knownThrough", label: "Known Through" },
  { key: "onlineSeller", label: "Online Seller" },
  { key: "productsOfInterest", label: "Products of Interest" },
  { key: "createdAt", label: "Registered On" },
];

app.use(express.json({ limit: "2mb" }));
app.use(cookieParser());

app.get("/", (req, res) => res.redirect("/login.html"));
// ---------------------------------------------------------------------
// LIVE EDITION — edition / dates / venue are read straight from the
// `mart_days_edition` table in the SAME Neon database this portal already
// uses. That table is what the martdays-admin page edits every month, so
// nothing here changes when the month changes and there is no dependency
// on the Mart Days backend being awake. The BRANDING values above are
// only the FALLBACK (e.g. before the backend has created the table).
// Cached for 30s so the dashboard doesn't query on every page load.
// ---------------------------------------------------------------------
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function ordinal(n) {
  const v = n % 100;
  if (v >= 10 && v <= 20) return `${n}th`;
  return `${n}${{ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th"}`;
}
function formatDatesShort(a, b) { // a, b = "YYYY-MM-DD"
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  if (ay === by && am === bm && ad === bd) return `${ad} ${MONTHS_SHORT[bm - 1]} ${by}`;
  if (ay !== by) return `${ad} ${MONTHS_SHORT[am - 1]} ${ay} – ${bd} ${MONTHS_SHORT[bm - 1]} ${by}`;
  if (am !== bm) return `${ad} ${MONTHS_SHORT[am - 1]} – ${bd} ${MONTHS_SHORT[bm - 1]} ${by}`;
  return `${ad}–${bd} ${MONTHS_SHORT[bm - 1]} ${by}`;
}

let liveEdition = { at: 0, data: null };
async function getLiveEdition() {
  if (Date.now() - liveEdition.at < 30_000) return liveEdition.data;
  try {
    const { rows } = await pool.query(
      "SELECT edition_number, event_name, badge_tag, venue, co_located_with, to_char(start_date,'YYYY-MM-DD') AS s, to_char(end_date,'YYYY-MM-DD') AS e FROM mart_days_edition WHERE id = 1"
    );
    if (rows[0]) {
      const r = rows[0];
      liveEdition = {
        at: Date.now(),
        data: {
          eventName: r.event_name,
          edition: `${ordinal(r.edition_number)} Edition${r.badge_tag ? " · " + r.badge_tag : ""}`,
          dateRange: formatDatesShort(r.s, r.e),
          venue: r.venue,
          ...(r.co_located_with ? { coLocatedWith: r.co_located_with } : {}),
        },
      };
      return liveEdition.data;
    }
  } catch (err) {
    console.warn("[branding] live edition unavailable, using fallback:", err.message);
  }
  liveEdition = { at: Date.now(), data: null };
  return null;
}

app.get("/api/branding", async (req, res) => {
  const live = await getLiveEdition();
  res.json({ ...BRANDING, ...(live || {}) });
});
app.use(express.static(path.join(__dirname, "public"), {
  setHeaders: (res, filePath) => {
    // HTML must always be revalidated (so deploys show up immediately);
    // CSS/JS/images are safe to cache harder since they aren't
    // content-hashed — a short cache still cuts repeat-visit load time
    // a lot without risking someone being stuck on a stale file for long.
    if (filePath.endsWith(".html")) {
      res.setHeader("Cache-Control", "no-cache");
    } else {
      res.setHeader("Cache-Control", "public, max-age=3600");
    }
  },
}));

// ---------------------------------------------------------------------
// Auth — same secure pattern as the Bharat Packaging Expo portal:
// httpOnly JWT cookie, timing-safe credential compare, per-IP login
// rate limit, and a hard refusal to run with a guessable secret in prod.
// ---------------------------------------------------------------------
const CONFIGURED_JWT_SECRET = process.env.JWT_SECRET || null;
const JWT_SECRET = CONFIGURED_JWT_SECRET || (IS_PROD ? null : "dev-only-secret-change-me");

if (IS_PROD && !CONFIGURED_JWT_SECRET) {
  console.error("[fatal] JWT_SECRET is not set. Sessions will not work until it's added on Render.");
}

function requireJwtSecret(res) {
  if (JWT_SECRET) return true;
  res.status(500).json({ error: "Server is misconfigured (JWT_SECRET is not set). Contact the admin." });
  return false;
}

function signToken(username) {
  return jwt.sign({ username }, JWT_SECRET, { expiresIn: "12h" });
}

function requireAuth(req, res, next) {
  if (!requireJwtSecret(res)) return;
  const token = req.cookies[COOKIE_NAME];
  if (!token) return res.status(401).json({ error: "Not signed in." });
  try {
    req.admin = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Session expired. Please sign in again." });
  }
}

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a ?? ""));
  const bufB = Buffer.from(String(b ?? ""));
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

app.post("/api/login", (req, res) => {
  if (!requireJwtSecret(res)) return;
  const { username, password } = req.body || {};
  const validUser = process.env.ADMIN_USERNAME;
  const validPass = process.env.ADMIN_PASSWORD;
  if (!validUser || !validPass) {
    return res.status(500).json({ error: "Admin credentials are not configured on the server." });
  }
  if (!safeCompare(username, validUser) || !safeCompare(password, validPass)) {
    return res.status(401).json({ error: "Invalid username or password." });
  }
  const token = signToken(username);
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: IS_PROD,
    maxAge: 12 * 60 * 60 * 1000,
  });
  res.json({ success: true });
});

app.post("/api/logout", (req, res) => {
  res.clearCookie(COOKIE_NAME);
  res.json({ success: true });
});

app.get("/api/session", (req, res) => {
  const token = req.cookies[COOKIE_NAME];
  if (!token || !JWT_SECRET) return res.json({ authenticated: false });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    res.json({ authenticated: true, username: payload.username });
  } catch {
    res.json({ authenticated: false });
  }
});

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

// Turns a raw DB row (snake_case, per COL) into the logical-key shape
// the frontend uses (fullName, companyName, ...).
function mapVisitorRow(row) {
  const out = {};
  for (const [logicalKey, dbCol] of Object.entries(COL)) {
    out[logicalKey] = row[dbCol];
  }
  return out;
}

// Each filter below is its OWN field — they combine with AND, but each
// one only searches its own column (no more single combined search box).
function buildVisitorWhere(query) {
  const clauses = [];
  const values = [];

  const addIlike = (col, val) => {
    if (!val || !val.trim()) return;
    values.push(`%${val.trim()}%`);
    clauses.push(`${col} ILIKE $${values.length}`);
  };

  addIlike(COL.fullName, query.name);
  addIlike(COL.companyName, query.companyName);
  addIlike(COL.district, query.city);
  addIlike(COL.state, query.state);
  addIlike(COL.country, query.country);

  if (query.emailMobile && query.emailMobile.trim()) {
    values.push(`%${query.emailMobile.trim()}%`);
    const idx = values.length;
    clauses.push(`(${COL.email} ILIKE $${idx} OR ${COL.phone} ILIKE $${idx})`);
  }
  if (query.buyerType && query.buyerType.trim()) {
    values.push(query.buyerType.trim());
    clauses.push(`${COL.buyerType} = $${values.length}`);
  }
  if (query.source && query.source.trim()) {
    values.push(query.source.trim());
    clauses.push(`${COL.source} = $${values.length}`);
  }
  if (query.status && STATUS_VALUES.includes(query.status)) {
    values.push(query.status);
    clauses.push(`${COL.status} = $${values.length}`);
  }
  if (query.attended === "true" || query.attended === "false") {
    values.push(query.attended === "true");
    clauses.push(`${COL.attended} = $${values.length}`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return { where, values };
}

// ---------------------------------------------------------------------
// buyers
// ---------------------------------------------------------------------

app.get("/api/buyers", requireAuth, async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 200);
  const offset = (page - 1) * pageSize;
  const { where, values } = buildVisitorWhere(req.query);

  try {
    const dataValues = [...values, pageSize, offset];
    const dataResult = await pool.query(
      `SELECT *, COUNT(*) OVER() AS full_count
       FROM ${buyers_TABLE} ${where}
       ORDER BY ${COL.createdAt} DESC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      dataValues
    );
    const total = dataResult.rows.length ? parseInt(dataResult.rows[0].full_count, 10) : 0;

    res.json({
      rows: dataResult.rows.map(mapVisitorRow),
      total,
      page,
      pageSize,
      columns: VISITOR_LIST_COLUMNS,
    });
  } catch (err) {
    console.error("list buyers failed:", err.message);
    res.status(500).json({
      error:
        "Could not load buyers. This usually means a column name in server.js doesn't match your Neon table — check GET /api/schema-check.",
      detail: err.message,
    });
  }
});

// PATCH /api/buyers/:id/attended  { attended: true|false }
app.patch("/api/buyers/:id/attended", requireAuth, async (req, res) => {
  const attended = req.body && req.body.attended === true;
  try {
    const result = await pool.query(
      `UPDATE ${buyers_TABLE} SET ${COL.attended} = $1, ${COL.attendedAt} = $2 WHERE ${COL.id} = $3 RETURNING *`,
      [attended, attended ? new Date() : null, req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: "Visitor not found." });
    res.json({ success: true, row: mapVisitorRow(result.rows[0]) });
  } catch (err) {
    console.error("mark attended failed:", err.message);
    res.status(500).json({ error: "Could not update attendance.", detail: err.message });
  }
});

// PATCH /api/buyers/:id/status  { status: 'Registered'|'Approved'|'Rejected' }
// Used by the Approve / Reject action buttons.
app.patch("/api/buyers/:id/status", requireAuth, async (req, res) => {
  const status = req.body && req.body.status;
  if (!STATUS_VALUES.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${STATUS_VALUES.join(", ")}` });
  }
  try {
    const result = await pool.query(
      `UPDATE ${buyers_TABLE} SET ${COL.status} = $1 WHERE ${COL.id} = $2 RETURNING *`,
      [status, req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: "Visitor not found." });
    res.json({ success: true, row: mapVisitorRow(result.rows[0]) });
  } catch (err) {
    console.error("update status failed:", err.message);
    res.status(500).json({ error: "Could not update status.", detail: err.message });
  }
});

// PATCH /api/buyers/:id  — the "Edit" action. Only touches the fields
// listed in EDITABLE_VISITOR_FIELDS; urn/registered_at/attended are never
// changed here.
app.patch("/api/buyers/:id", requireAuth, async (req, res) => {
  const body = req.body || {};
  const setClauses = [];
  const values = [];
  for (const key of EDITABLE_VISITOR_FIELDS) {
    if (body[key] === undefined) continue;
    values.push(body[key] === "" ? null : body[key]);
    setClauses.push(`${COL[key]} = $${values.length}`);
  }
  if (setClauses.length === 0) return res.status(400).json({ error: "No valid fields to update." });
  values.push(req.params.id);
  try {
    const result = await pool.query(
      `UPDATE ${buyers_TABLE} SET ${setClauses.join(", ")} WHERE ${COL.id} = $${values.length} RETURNING *`,
      values
    );
    if (result.rowCount === 0) return res.status(404).json({ error: "Visitor not found." });
    res.json({ success: true, row: mapVisitorRow(result.rows[0]) });
  } catch (err) {
    console.error("edit visitor failed:", err.message);
    res.status(500).json({ error: "Could not save changes.", detail: err.message });
  }
});

// DELETE /api/buyers/:id — the "Delete" action. Permanently removes
// the registration row. Used sparingly — confirmed on the frontend first.
app.delete("/api/buyers/:id", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`DELETE FROM ${buyers_TABLE} WHERE ${COL.id} = $1`, [req.params.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: "Visitor not found." });
    res.json({ success: true });
  } catch (err) {
    console.error("delete visitor failed:", err.message);
    res.status(500).json({ error: "Could not delete visitor.", detail: err.message });
  }
});

app.get("/api/buyers/export", requireAuth, async (req, res) => {
  const { where, values } = buildVisitorWhere(req.query);
  try {
    const result = await pool.query(`SELECT * FROM ${buyers_TABLE} ${where} ORDER BY ${COL.createdAt} DESC`, values);
    const rows = result.rows.map(mapVisitorRow);
    const headers = [
      ...VISITOR_LIST_COLUMNS.map((c) => c.key),
      "status", "attended", "attendedAt",
      "printCount", "scanCount", "lastScannedAt", "badgeDownloadCount",
    ];
    const escape = (val) => {
      if (val === null || val === undefined) return "";
      return `"${String(val).replace(/"/g, '""')}"`;
    };
    const lines = [headers.join(",")];
    for (const row of rows) {
      lines.push(headers.map((h) => escape(row[h])).join(","));
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="mart-buyers.csv"');
    res.send("\uFEFF" + lines.join("\n"));
  } catch (err) {
    console.error("export buyers failed:", err.message);
    res.status(500).json({ error: "Could not export buyers.", detail: err.message });
  }
});

// ---------------------------------------------------------------------
// Bulk Upload — imports buyers from an external CSV/Excel file (e.g. a
// Meta / Facebook lead-ads export, or a WhatsApp-collected list). The
// frontend parses the file client-side (so any reasonably-named column
// headers can be matched loosely) and posts the already-mapped rows
// here as JSON, along with which source this batch came from. Every
// row inserted this way:
//   - is tagged ${COL.source} = the chosen source ("Meta" or "WhatsApp")
//   - is tagged ${COL.bulkBatchId} with a fresh id shared by every row
//     in this one upload, so the whole batch can be found (and
//     reverted) later as a unit
//   - gets a freshly generated 6-character URN, same format as every
//     other row, since bulk-uploaded leads never came from the
//     registration site and so never had one
// Every row in the file is imported, even if some fields are blank —
// nothing is skipped just because a column was empty. The live
// mart_days_registrations table has NOT NULL constraints on buyer_type,
// full_name, company_name, email, and phone_number specifically, so for
// THOSE columns only, a blank cell is saved as an empty string rather
// than being left out of the row (Postgres allows "", it just doesn't
// allow NULL there) — every other field is simply left unset when blank.
// A row only ever lands in "failed" for a genuine DB-level error.
// ---------------------------------------------------------------------
const BULK_UPLOAD_FIELDS = [
  "buyerType", "fullName", "companyName", "designation", "email", "phone",
  "address", "country", "state", "district", "pincode",
  "natureOfBusiness", "annualTurnover", "knownThrough", "onlineSeller", "productsOfInterest",
];
// These columns are NOT NULL on the live table — always included in the
// INSERT (as "" if blank in the file) so a missing value here never
// causes the whole row to fail or be skipped.
const BULK_NOT_NULL_FIELDS = ["buyerType", "fullName", "companyName", "email", "phone"];
// The only two sources a bulk-uploaded batch can be tagged with — the
// admin picks one in the upload modal before the file is even parsed.
const BULK_UPLOAD_SOURCES = ["Meta", "WhatsApp"];
const BULK_MAX_ROWS = 5000;

// Same style as the registration site's own URNs — a 6-character
// uppercase alphanumeric code (e.g. "0KUKWL", "A7AXQ6") — so
// bulk-uploaded buyers look identical to everyone else in the table.
// ~36^6 (≈2.2 billion) possible codes, but collisions are still checked
// for below and retried rather than assumed away.
const URN_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
function generateBulkUrn() {
  let out = "";
  for (let i = 0; i < 6; i++) out += URN_CHARS[crypto.randomInt(URN_CHARS.length)];
  return out;
}

// ---------------------------------------------------------------------
// Duplicate detection for Bulk Upload — scans by email and phone number
// (not name/company, which legitimately repeat). Phone numbers are
// normalised before comparing since the same visitor's number often
// shows up with/without a country code, spaces, dashes, or a leading 0
// (e.g. "+91 98765 43210", "0-9876543210", "9876543210" should all be
// treated as the same number) — we strip everything but digits and keep
// the last 10 digits (standard Indian mobile length) as the comparison
// key. Email is compared trimmed + lowercased. A row is flagged as a
// duplicate if EITHER its email or its phone matches something already
// in the buyers table, or matches an earlier row in the same file —
// duplicate rows are skipped (not inserted) and reported back so
// nothing silently vanishes.
// ---------------------------------------------------------------------
function normalizeEmailForDupeCheck(val) {
  const s = (val === undefined || val === null) ? "" : String(val).trim().toLowerCase();
  return s || null;
}
function normalizePhoneForDupeCheck(val) {
  const digits = (val === undefined || val === null) ? "" : String(val).replace(/\D/g, "");
  if (!digits) return null;
  return digits.length > 10 ? digits.slice(-10) : digits;
}

// ---------------------------------------------------------------------
// AiSensy WhatsApp trigger — mirrors the registration backend
// (ieml-badgedesk / services/whatsapp_service.py) exactly: same campaign,
// same template params, same e-badge PDF attached. Sent right after each
// bulk-uploaded row is inserted. Env (set the SAME values the badgedesk
// backend uses on Render):
//   AISENSY_API_KEY, AISENSY_CAMPAIGN_NAME   — required, else feature is off
//   AISENSY_PARAMS   — template {{1}},{{2}}... order. Default
//                      "name,event,dates,venue,urn". Available: name, event,
//                      edition, dates, timing, venue, co_located, urn, badge_link
//   AISENSY_ATTACH_BADGE   — "false" for text-only (default true)
//   BACKEND_PUBLIC_URL     — default https://ieml-badgedesk.onrender.com
//   BADGE_DOWNLOAD_PAGE_URL — only for the badge_link param
// Edition name / dates / venue are read live from `mart_days_edition`.
// A WhatsApp failure NEVER fails a row/upload — only counted and reported.
// ---------------------------------------------------------------------
const AISENSY_URL = process.env.AISENSY_API_URL || "https://backend.aisensy.com/campaign/t1/api/v2";
// Pasted env values often carry stray spaces/newlines/quotes (a very common
// cause of AiSensy "401 Unauthorized"). Clean them before use.
function cleanEnv(v) {
  return String(v == null ? "" : v).trim().replace(/^["'`]+|["'`]+$/g, "").trim();
}
function aisensyKey() { return cleanEnv(process.env.AISENSY_API_KEY).replace(/^Bearer\s+/i, ""); }
function aisensyCampaign() { return cleanEnv(process.env.AISENSY_CAMPAIGN_NAME); }
function aisensyEnabled() {
  return !!(aisensyKey() && aisensyCampaign());
}
const AISENSY_401_HINT = "AiSensy rejected the API key (401). Fix AISENSY_API_KEY on the server: copy the key from AiSensy dashboard -> Manage -> API Key (the Campaign API key, same one ieml-badgedesk uses), paste it with no quotes/spaces, then redeploy. Registrations were saved; no WhatsApp was sent.";
// '+91 98765 43210' / '9876543210' / '0987…' -> '+919876543210'
function normalizeWhatsAppPhone(raw) {
  raw = String(raw == null ? "" : raw).trim();
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  if (raw.startsWith("+")) return "+" + digits;
  if (raw.startsWith("00")) return "+" + digits.slice(2);
  if (digits.length === 10) return "+91" + digits;
  if (digits.length === 11 && digits.startsWith("0")) return "+91" + digits.slice(1);
  return "+" + digits;
}
const MONTHS_LONG = ["January","February","March","April","May","June","July","August","September","October","November","December"];
function formatEditionDates(s, e) {
  const a = new Date(s + "T00:00:00Z"), b = new Date(e + "T00:00:00Z");
  const m = (d) => MONTHS_LONG[d.getUTCMonth()];
  if (s === e) return `${a.getUTCDate()} ${m(a)} ${a.getUTCFullYear()}`;
  if (a.getUTCFullYear() !== b.getUTCFullYear()) return `${a.getUTCDate()} ${m(a)} ${a.getUTCFullYear()} – ${b.getUTCDate()} ${m(b)} ${b.getUTCFullYear()}`;
  if (a.getUTCMonth() !== b.getUTCMonth()) return `${a.getUTCDate()} ${m(a)} – ${b.getUTCDate()} ${m(b)} ${b.getUTCFullYear()}`;
  return `${a.getUTCDate()}–${b.getUTCDate()} ${m(b)} ${b.getUTCFullYear()}`;
}
// Read once per upload (not per row). Falls back to the same defaults the
// badgedesk backend uses if the table can't be read.
async function loadEditionForWhatsApp() {
  const fb = { edition_number: 32, event_name: "IEML Mart Sourcing Days", timing: "11 AM–5 PM",
    venue: "India Expo Centre & Mart, Greater Noida, Uttar Pradesh",
    co_located_with: "Global Bhakti Fest", s: "2026-12-14", e: "2026-12-15" };
  try {
    const r = await pool.query(
      "SELECT edition_number, event_name, timing, venue, co_located_with, email_note, to_char(start_date,'YYYY-MM-DD') AS s, to_char(end_date,'YYYY-MM-DD') AS e FROM mart_days_edition WHERE id = 1");
    if (r.rows[0]) return r.rows[0];
  } catch (err) { console.error("edition read failed, using defaults:", err.message); }
  return fb;
}
function whatsappParamValues(name, urn, ed) {
  const label = `${ordinal(ed.edition_number)} Edition`;
  return {
    name: (name || "").trim() || "Guest",
    event: `${ed.event_name} (${label})`,
    edition: label,
    dates: formatEditionDates(ed.s, ed.e),
    timing: ed.timing || "",
    venue: ed.venue || "",
    co_located: ed.co_located_with || "",
    urn,
    badge_link: process.env.BADGE_DOWNLOAD_PAGE_URL || "",
  };
}
async function sendAisensyWelcome({ urn, fullName, phone }, ed) {
  const destination = normalizeWhatsAppPhone(phone);
  if (!destination) return { ok: false, error: "no usable phone number" };
  const values = whatsappParamValues(fullName, urn, ed);
  const keys = (process.env.AISENSY_PARAMS || "name,event,dates,venue,urn").split(",").map((k) => k.trim()).filter((k) => k && k.toLowerCase() !== "none");
  const unknown = keys.filter((k) => !(k in values));
  if (unknown.length) return { ok: false, error: `AISENSY_PARAMS has unknown name(s): ${unknown.join(", ")}` };
  const payload = {
    apiKey: aisensyKey(),
    campaignName: aisensyCampaign(),
    destination,
    userName: values.name,
    source: "Mart Days Registration",
    templateParams: keys.map((k) => values[k] || "-"),
  };
  if (String(process.env.AISENSY_ATTACH_BADGE || "true").toLowerCase() !== "false") {
    const base = (process.env.BACKEND_PUBLIC_URL || "https://ieml-badgedesk.onrender.com").replace(/\/+$/, "");
    payload.media = { url: `${base}/api/mart-days/ebadge/${urn}.pdf`, filename: `${urn}-ebadge.pdf` };
  }
  try {
    const r = await fetch(AISENSY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(25000),
      body: JSON.stringify(payload),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => "");
      if (r.status === 401) return { ok: false, authError: true, error: AISENSY_401_HINT };
      return { ok: false, error: `AiSensy ${r.status}: ${t.slice(0, 200)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------------------------------------------------------------------
// Mailchimp e-mail trigger — fired right after each bulk-uploaded row is
// inserted, in addition to the AiSensy WhatsApp message above. Same
// idea as the public registration flow: the buyer gets a welcome mail.
// A mail failure NEVER fails a row/upload — only counted and reported.
//
// Two ways to send, picked automatically from the env that is set
// (set ONE of them, using the SAME account the registration mail uses):
//
//  A) Mailchimp TRANSACTIONAL (Mandrill) — sends a template directly
//     MANDRILL_API_KEY, MANDRILL_TEMPLATE_NAME     — required
//     MAIL_FROM_EMAIL, MAIL_FROM_NAME              — required (verified sender)
//     MAIL_SUBJECT                                 — optional (overrides template subject)
//     Merge tags available in the template (*|NAME|* style):
//       NAME, EVENT, EDITION, DATES, TIMING, VENUE, CO_LOCATED, URN, BADGE_LINK, BADGE_URL
//
//  B) Mailchimp MARKETING audience — adds/updates the buyer in an audience
//     so the audience's automation / welcome journey fires (this is how
//     most "mail on register" setups work)
//     MAILCHIMP_API_KEY (ends with -us21 etc.), MAILCHIMP_AUDIENCE_ID — required
//     MAILCHIMP_TAG   — optional tag added to every bulk-uploaded buyer
//                       (use it as the automation trigger if you want)
//     Audience merge fields filled: FNAME, COMPANY, URN, BADGE_URL
//
// BACKEND_PUBLIC_URL / BADGE_DOWNLOAD_PAGE_URL are shared with WhatsApp.
// ---------------------------------------------------------------------
// The registration backend (ieml-badgedesk) uses MAILCHIMP_TRANSACTIONAL_API_KEY /
// MAILCHIMP_SENDER_EMAIL. Both spellings work, so those values can be copied as-is.
function mandrillKey() { return cleanEnv(process.env.MANDRILL_API_KEY || process.env.MAILCHIMP_TRANSACTIONAL_API_KEY); }
function mailFromEmail() { return cleanEnv(process.env.MAIL_FROM_EMAIL || process.env.MAILCHIMP_SENDER_EMAIL); }
function mailFromName() { return cleanEnv(process.env.MAIL_FROM_NAME || process.env.MAILCHIMP_SENDER_NAME); }
function mandrillTemplate() { return cleanEnv(process.env.MANDRILL_TEMPLATE_NAME); }
function mcKey() { return cleanEnv(process.env.MAILCHIMP_API_KEY); }
function mcAudience() { return cleanEnv(process.env.MAILCHIMP_AUDIENCE_ID); }
function mailMode() {
  // Simple setup: only MANDRILL_API_KEY + MAIL_FROM_EMAIL are required.
  // MANDRILL_TEMPLATE_NAME is optional (if absent, a built-in mail is sent).
  if (mandrillKey() && mailFromEmail()) return "transactional";
  if (mcKey() && mcAudience() && mcKey().includes("-")) return "audience";
  return null;
}
function mailEnabled() { return !!mailMode(); }
function badgePdfUrl(urn) {
  const base = (process.env.BACKEND_PUBLIC_URL || "https://ieml-badgedesk.onrender.com").replace(/\/+$/, "");
  return `${base}/api/mart-days/ebadge/${urn}.pdf`;
}
function isLikelyEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || "").trim()); }

// The badgedesk backend builds the same PDF it attaches to registration mails.
// It can take a while to wake up on Render's free plan, hence the long timeout.
async function fetchBadgePdf(urn) {
  const r = await fetch(badgePdfUrl(urn), { signal: AbortSignal.timeout(35000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer()).toString("base64");
}

async function sendMandrillWelcome({ urn, fullName, email }, ed) {
  const v = whatsappParamValues(fullName, urn, ed);
  const vars = {
    NAME: v.name, EVENT: v.event, EDITION: v.edition, DATES: v.dates, TIMING: v.timing,
    VENUE: v.venue, CO_LOCATED: v.co_located, URN: urn, BADGE_LINK: v.badge_link, BADGE_URL: badgePdfUrl(urn),
  };
  const message = {
    from_email: mailFromEmail(),
    from_name: mailFromName() || ed.event_name,
    to: [{ email: String(email).trim(), name: v.name, type: "to" }],
    merge_language: "mailchimp",
    global_merge_vars: Object.keys(vars).map((k) => ({ name: k, content: String(vars[k] || "") })),
    tags: ["bulk-upload"],
  };
  // Same wording and layout as the registration confirmation mail
  // (ieml-badgedesk backend/services/email_templates.py). Keep the two in step.
  const subject = cleanEnv(process.env.MAIL_SUBJECT) || `Registration Confirmed — ${ed.event_name} (${v.edition})`;
  const esc = (x) => String(x == null ? "" : x).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" }[c]));
  const useTemplate = !!mandrillTemplate();
  if (useTemplate) {
    if (cleanEnv(process.env.MAIL_SUBJECT)) message.subject = subject;
  } else {
    let pdf;
    try {
      pdf = await fetchBadgePdf(urn);
    } catch (err) {
      // The mail says the badge is attached, so don't send without it; Retry picks it up.
      return { ok: false, error: `e-badge PDF not available (${err.message})` };
    }
    const note = esc(ed.email_note || "").replace(/\n/g, "<br>");
    message.subject = subject;
    message.html = `<div style="font-family: Arial, Helvetica, sans-serif; color: #1a1d24; max-width: 600px; margin: 0 auto; line-height: 1.6;">
      <p>Dear ${esc(String(fullName || "").trim() || "Guest")},</p>
      <p>You are a registered participant for the <strong>${esc(v.edition)} of ${esc(ed.event_name)}</strong>,
        scheduled to be held on <strong>${esc(v.dates)}</strong>${v.timing ? `, <strong>${esc(v.timing)}</strong>` : ""}, at
        <strong>${esc(v.venue)}</strong>.</p>
      ${v.co_located ? `<p>This edition is co-located with <strong>${esc(v.co_located)}</strong>.</p>` : ""}
      <p style="background:#f2f3f6; border:1px dashed #cfd2da; border-radius:8px; padding:12px 16px;">
        <strong>Your Registration Number (URN): ${esc(urn)}</strong></p>
      <p>Your QR badge is attached with this email as an image. Kindly present this QR Code
        at the Registration Desk to obtain your physical badge.</p>
      <p>You may show the attached QR code directly from your phone or this email at the
        desk — no separate app download is required.</p>
      ${note ? `<p>${note}</p>` : ""}
      <p>We look forward to welcoming you at ${esc(ed.event_name)}.</p>
      <p style="color: #666c7a; font-size: 0.85rem; margin-top: 24px;">
        This is an automated confirmation email. Please do not reply to this email.</p>
    </div>`;
    message.attachments = [{ type: "application/pdf", name: `${urn}-ebadge.pdf`, content: pdf }];
    delete message.merge_language;
    delete message.global_merge_vars;
  }
  try {
    const url = useTemplate
      ? "https://mandrillapp.com/api/1.0/messages/send-template.json"
      : "https://mandrillapp.com/api/1.0/messages/send.json";
    const payload = useTemplate
      ? { key: mandrillKey(), template_name: mandrillTemplate(), template_content: [], message }
      : { key: mandrillKey(), message };
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify(payload),
    });
    const t = await r.text().catch(() => "");
    if (r.status === 401 || /Invalid_Key/i.test(t)) return { ok: false, authError: true, error: "Mandrill rejected the API key (MANDRILL_API_KEY)." };
    if (!r.ok) return { ok: false, error: `Mandrill ${r.status}: ${t.slice(0, 200)}` };
    let arr = [];
    try { arr = JSON.parse(t); } catch (_) {}
    const st = arr[0] && arr[0].status;
    if (st === "sent" || st === "queued" || st === "scheduled") return { ok: true };
    return { ok: false, error: `Mandrill status "${st || "unknown"}"${arr[0] && arr[0].reject_reason ? " (" + arr[0].reject_reason + ")" : ""}` };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function sendMailchimpAudienceAdd({ urn, fullName, email, companyName }, ed) {
  const dc = mcKey().split("-").pop();
  const addr = String(email).trim().toLowerCase();
  const hash = crypto.createHash("md5").update(addr).digest("hex");
  const body = {
    email_address: addr,
    status_if_new: "subscribed",
    merge_fields: {
      FNAME: (fullName || "").trim() || "Guest",
      COMPANY: (companyName || "").trim(),
      URN: urn,
      BADGE_URL: badgePdfUrl(urn),
    },
  };
  if (cleanEnv(process.env.MAILCHIMP_TAG)) body.tags = [cleanEnv(process.env.MAILCHIMP_TAG)];
  try {
    const r = await fetch(`https://${dc}.api.mailchimp.com/3.0/lists/${mcAudience()}/members/${hash}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic " + Buffer.from("anystring:" + mcKey()).toString("base64"),
      },
      signal: AbortSignal.timeout(25000),
      body: JSON.stringify(body),
    });
    if (r.status === 401) return { ok: false, authError: true, error: "Mailchimp rejected the API key (MAILCHIMP_API_KEY)." };
    if (!r.ok) {
      const t = await r.text().catch(() => "");
      return { ok: false, error: `Mailchimp ${r.status}: ${t.slice(0, 200)}` };
    }
    const j = await r.json().catch(() => ({}));
    if (j.status && j.status !== "subscribed" && j.status !== "pending") {
      return { ok: false, error: `contact status is "${j.status}" in Mailchimp (unsubscribed/cleaned contacts can't be mailed)` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function sendWelcomeMail(job, ed) {
  if (!isLikelyEmail(job.email)) return { ok: false, error: "no usable email address" };
  return mailMode() === "transactional" ? sendMandrillWelcome(job, ed) : sendMailchimpAudienceAdd(job, ed);
}

// Mail diagnostics (login required).
//   GET  /api/mail/status -> which mode is active / which env vars are visible (no secrets)
//   POST /api/mail/test   -> body {email, urn (a real URN), fullName?} sends ONE real mail
app.get("/api/mail/status", requireAuth, (req, res) => {
  res.json({
    enabled: mailEnabled(),
    mode: mailMode(),
    MANDRILL_API_KEY: !!mandrillKey(),
    MANDRILL_TEMPLATE_NAME: mandrillTemplate() || null,
    MAIL_FROM_EMAIL: mailFromEmail() || null,
    MAILCHIMP_API_KEY: !!mcKey(),
    MAILCHIMP_AUDIENCE_ID: mcAudience() || null,
    MAILCHIMP_TAG: cleanEnv(process.env.MAILCHIMP_TAG) || null,
  });
});
app.post("/api/mail/test", requireAuth, async (req, res) => {
  if (!mailEnabled()) return res.status(400).json({ error: "Mail env not set on the server (see Mailchimp section in server.js), then redeploy." });
  const b = req.body || {};
  const r = await sendWelcomeMail({ urn: b.urn || "TEST01", fullName: b.fullName || "Test", email: b.email, companyName: b.companyName || "" }, await loadEditionForWhatsApp());
  res.json(r);
});

// WhatsApp diagnostics (login required).
//   GET  /api/whatsapp/status  -> which env vars the server can see (no secrets)
//   POST /api/whatsapp/test    -> body {phone, urn (a real URN), fullName?} sends ONE real
//                                 message and returns AiSensy's raw response
app.get("/api/whatsapp/status", requireAuth, (req, res) => {
  res.json({
    enabled: aisensyEnabled(),
    AISENSY_API_KEY: !!aisensyKey(),
    keyLength: aisensyKey().length,
    keyHadWhitespaceOrQuotes: aisensyKey() !== String(process.env.AISENSY_API_KEY || ""),
    AISENSY_CAMPAIGN_NAME: aisensyCampaign() || null,
    AISENSY_PARAMS: process.env.AISENSY_PARAMS || "name,event,dates,venue,urn (default)",
    attachBadge: String(process.env.AISENSY_ATTACH_BADGE || "true").toLowerCase() !== "false",
    BACKEND_PUBLIC_URL: process.env.BACKEND_PUBLIC_URL || "https://ieml-badgedesk.onrender.com (default)",
  });
});
app.post("/api/whatsapp/test", requireAuth, async (req, res) => {
  if (!aisensyEnabled()) return res.status(400).json({ error: "AISENSY_API_KEY / AISENSY_CAMPAIGN_NAME not set on the server (redeploy after adding them)." });
  const b = req.body || {};
  // urn must be a REAL registration, else the e-badge PDF link 404s and AiSensy rejects it
  const r = await sendAisensyWelcome({ urn: b.urn, fullName: b.fullName || "Test", phone: b.phone }, await loadEditionForWhatsApp());
  res.json(r);
});

// ---------------------------------------------------------------------
// Delivery tracking. Every bulk-uploaded row carries its own e-mail and
// WhatsApp status (pending -> sending -> sent / failed), so the counts come
// from the database and survive timeouts, closed tabs and redeploys.
// ---------------------------------------------------------------------
let notifyColumnsReady = null;
function ensureNotifyColumns() {
  if (!notifyColumnsReady) {
    notifyColumnsReady = pool
      .query(`ALTER TABLE ${buyers_TABLE}
        ADD COLUMN IF NOT EXISTS mail_status TEXT, ADD COLUMN IF NOT EXISTS mail_error TEXT,
        ADD COLUMN IF NOT EXISTS mail_claimed_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS wa_status TEXT, ADD COLUMN IF NOT EXISTS wa_error TEXT,
        ADD COLUMN IF NOT EXISTS wa_claimed_at TIMESTAMPTZ`)
      .catch((err) => { notifyColumnsReady = null; throw err; });
  }
  return notifyColumnsReady;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function batchDelivery(batchId) {
  const count = (p) => ["pending", "sending", "sent", "failed"]
    .map((st) => `COUNT(*) FILTER (WHERE ${p}_status = '${st}')::int AS ${p}_${st}`).join(", ");
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS total, ${count("mail")}, ${count("wa")}
     FROM ${buyers_TABLE} WHERE ${COL.bulkBatchId} = $1`, [batchId]);
  const errors = await pool.query(
    `SELECT ${COL.email} AS email, ${COL.phone} AS phone, mail_status, mail_error, wa_status, wa_error
     FROM ${buyers_TABLE} WHERE ${COL.bulkBatchId} = $1 AND (mail_status = 'failed' OR wa_status = 'failed')
     LIMIT 50`, [batchId]);
  return { ...rows[0], errors: errors.rows };
}

// Claims a few pending rows (SKIP LOCKED: two tabs never send the same one),
// sends them, and records each result.
async function sendPending(batchId, prefix, send, edition) {
  const claimed = await pool.query(
    `UPDATE ${buyers_TABLE} SET ${prefix}_status = 'sending', ${prefix}_claimed_at = now()
     WHERE ${COL.id} IN (SELECT ${COL.id} FROM ${buyers_TABLE}
       WHERE ${COL.bulkBatchId} = $1 AND ${prefix}_status = 'pending'
       LIMIT 5 FOR UPDATE SKIP LOCKED)
     RETURNING ${COL.urn} AS urn, ${COL.fullName} AS "fullName", ${COL.email} AS email,
       ${COL.phone} AS phone, ${COL.companyName} AS "companyName"`, [batchId]);
  let authError = false;
  await Promise.all(claimed.rows.map(async (job) => {
    let r;
    try { r = await send(job, edition); } catch (err) { r = { ok: false, error: err.message }; }
    if (r.authError) authError = true;
    await pool.query(
      `UPDATE ${buyers_TABLE} SET ${prefix}_status = $2, ${prefix}_error = $3 WHERE ${COL.id} = $1`,
      [job.urn, r.ok ? "sent" : "failed", r.ok ? null : String(r.error || "unknown error").slice(0, 300)]);
  }));
  return authError;
}

// One small step per request, so it fits inside any serverless time limit.
app.post("/api/buyers/bulk/:batchId/send", requireAuth, async (req, res) => {
  const { batchId } = req.params;
  if (!UUID_RE.test(batchId)) return res.status(400).json({ error: "Invalid batch id." });
  try {
    await ensureNotifyColumns();
    const mailOn = mailEnabled(), waOn = aisensyEnabled();
    let authError = false;
    if (mailOn || waOn) {
      const edition = await loadEditionForWhatsApp();
      const results = await Promise.all([
        mailOn ? sendPending(batchId, "mail", sendWelcomeMail, edition) : false,
        waOn ? sendPending(batchId, "wa", sendAisensyWelcome, edition) : false,
      ]);
      authError = results.some(Boolean);
    }
    const d = await batchDelivery(batchId);
    const remaining = (mailOn ? d.mail_pending : 0) + (waOn ? d.wa_pending : 0);
    res.json({ mailEnabled: mailOn, whatsappEnabled: waOn, authError, remaining, ...d });
  } catch (err) {
    console.error("bulk send failed:", err.message);
    res.status(500).json({ error: "Could not send.", detail: err.message });
  }
});

// Puts failed rows (and rows stuck in 'sending' for 5+ minutes) back in the queue.
app.post("/api/buyers/bulk/:batchId/retry", requireAuth, async (req, res) => {
  const { batchId } = req.params;
  if (!UUID_RE.test(batchId)) return res.status(400).json({ error: "Invalid batch id." });
  try {
    await ensureNotifyColumns();
    for (const p of ["mail", "wa"]) {
      await pool.query(
        `UPDATE ${buyers_TABLE} SET ${p}_status = 'pending', ${p}_error = NULL
         WHERE ${COL.bulkBatchId} = $1 AND (${p}_status = 'failed'
           OR (${p}_status = 'sending' AND ${p}_claimed_at < now() - interval '5 minutes'))`, [batchId]);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Could not retry.", detail: err.message });
  }
});

app.post("/api/buyers/bulk", requireAuth, async (req, res) => {
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
  const source = req.body && req.body.source;
  if (!BULK_UPLOAD_SOURCES.includes(source)) {
    return res.status(400).json({ error: `source must be one of: ${BULK_UPLOAD_SOURCES.join(", ")}.` });
  }
  if (rows.length === 0) return res.status(400).json({ error: "No rows to import." });
  if (rows.length > BULK_MAX_ROWS) {
    return res.status(400).json({ error: `Too many rows in one upload (max ${BULK_MAX_ROWS}).` });
  }
  // The page uploads large files in pieces that share one batchId.
  const given = req.body.batchId;
  const batchId = UUID_RE.test(String(given || "")) ? given : crypto.randomUUID();
  const rowOffset = Number.isInteger(req.body.rowOffset) && req.body.rowOffset >= 0 ? req.body.rowOffset : 0;
  try {
    await ensureNotifyColumns();
    await pool.query(
      `INSERT INTO bulk_upload_batches (id, source) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
      [batchId, source]);
  } catch (err) {
    return res.status(500).json({ error: "Could not start the upload.", detail: err.message });
  }

  // Pull existing emails/phones once up front so every row in this
  // batch can be checked in memory rather than one query per row.
  const seenEmails = new Set();
  const seenPhones = new Set();
  try {
    const existing = await pool.query(`SELECT ${COL.email} AS email, ${COL.phone} AS phone FROM ${buyers_TABLE}`);
    for (const r of existing.rows) {
      const e = normalizeEmailForDupeCheck(r.email);
      const p = normalizePhoneForDupeCheck(r.phone);
      if (e) seenEmails.add(e);
      if (p) seenPhones.add(p);
    }
  } catch (err) {
    return res.status(500).json({ error: "Could not check existing buyers for duplicates.", detail: err.message });
  }

  let inserted = 0;
  const failed = [];
  const duplicates = [];

  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i] || {};

    const normEmail = normalizeEmailForDupeCheck(raw.email);
    const normPhone = normalizePhoneForDupeCheck(raw.phone);
    const emailDupe = normEmail && seenEmails.has(normEmail);
    const phoneDupe = normPhone && seenPhones.has(normPhone);
    if (emailDupe || phoneDupe) {
      const reason = emailDupe && phoneDupe ? "email and phone already exist"
        : emailDupe ? "email already exists" : "phone number already exists";
      duplicates.push({ row: rowOffset + i + 2, error: reason, email: raw.email || "", phone: raw.phone || "" });
      continue; // skip inserting this row entirely
    }
    // Mark as seen immediately (not just after a successful insert) so
    // a second copy of the same lead later in the same file is also
    // caught as a duplicate, not inserted twice.
    if (normEmail) seenEmails.add(normEmail);
    if (normPhone) seenPhones.add(normPhone);

    const cols = [COL.id, COL.source, COL.bulkBatchId, COL.createdAt];
    const staticValues = [source, batchId, new Date()]; // URN is generated per attempt below, prepended each time
    // Queued for delivery in the same INSERT, so no row can be missed.
    cols.push("mail_status", "wa_status");
    staticValues.push("pending", "pending");

    // NOT NULL columns — always included, blank becomes "" rather than
    // being omitted, so the row is never rejected over a missing value.
    for (const field of BULK_NOT_NULL_FIELDS) {
      const val = raw[field];
      cols.push(COL[field]);
      staticValues.push(val !== undefined && val !== null ? String(val).trim() : "");
    }
    // Every other field — nullable on the live table, so only included
    // when the file actually had a value for it.
    for (const field of BULK_UPLOAD_FIELDS) {
      if (BULK_NOT_NULL_FIELDS.includes(field)) continue;
      const val = raw[field];
      if (val === undefined || val === null || String(val).trim() === "") continue;
      cols.push(COL[field]);
      staticValues.push(String(val).trim());
    }

    const placeholders = cols.map((_, idx) => `$${idx + 1}`);
    let rowInserted = false;
    let lastErr = null;
    // Up to 5 tries: a fresh random URN each attempt, in case of a
    // (very unlikely) collision with an existing 6-character code.
    for (let attempt = 0; attempt < 5 && !rowInserted; attempt++) {
      const values = [generateBulkUrn(), ...staticValues];
      try {
        await pool.query(
          `INSERT INTO ${buyers_TABLE} (${cols.join(", ")}) VALUES (${placeholders.join(", ")})`,
          values
        );
        rowInserted = true;
        inserted++;
      } catch (err) {
        lastErr = err;
        if (err.code !== "23505") break; // only worth retrying on a URN collision
      }
    }
    if (!rowInserted) {
      failed.push({ row: rowOffset + i + 2, error: lastErr ? lastErr.message : "Unknown error while inserting row." });
    }
  }

  // Log the batch itself (even if 0 rows ended up inserted, e.g. every
  // row in the file turned out to be a duplicate) so it still shows up
  // in Bulk Upload History with an accurate picture of what happened.
  try {
    await pool.query(
      `UPDATE bulk_upload_batches SET inserted_count = inserted_count + $2,
         duplicate_count = duplicate_count + $3, failed_count = failed_count + $4 WHERE id = $1`,
      [batchId, inserted, duplicates.length, failed.length]
    );
  } catch (err) {
    console.error("could not log bulk upload batch:", err.message);
    // not fatal — the rows themselves are already inserted successfully
  }

  res.json({
    success: true,
    batchId,
    inserted,
    failedCount: failed.length,
    failed: failed.slice(0, 50),
    duplicateCount: duplicates.length,
    duplicates: duplicates.slice(0, 50),
  });
});

// ---------------------------------------------------------------------
// Bulk Upload History — lists every batch ever imported via Bulk
// Upload, newest first, with a live count of how many of its rows are
// still in the buyers table right now (current_count). That live count
// is what the frontend uses to decide whether "Revert" makes sense for
// a batch — a batch already reverted (or one where every row has since
// been deleted individually) has nothing left to revert.
// ---------------------------------------------------------------------
app.get("/api/buyers/bulk/batches", requireAuth, async (req, res) => {
  try {
    await ensureNotifyColumns();
    const result = await pool.query(`
      SELECT b.id, b.source, b.inserted_count, b.duplicate_count, b.failed_count,
             b.created_at, b.reverted_at, b.reverted_count,
             COUNT(m.${COL.id})::int AS current_count,
             COUNT(*) FILTER (WHERE m.mail_status = 'sent')::int AS mail_sent,
             COUNT(*) FILTER (WHERE m.mail_status = 'failed')::int AS mail_failed,
             COUNT(*) FILTER (WHERE m.mail_status IN ('pending','sending'))::int AS mail_pending,
             COUNT(*) FILTER (WHERE m.wa_status = 'sent')::int AS wa_sent,
             COUNT(*) FILTER (WHERE m.wa_status = 'failed')::int AS wa_failed,
             COUNT(*) FILTER (WHERE m.wa_status IN ('pending','sending'))::int AS wa_pending
      FROM bulk_upload_batches b
      LEFT JOIN ${buyers_TABLE} m ON m.${COL.bulkBatchId} = b.id
      GROUP BY b.id
      ORDER BY b.created_at DESC
      LIMIT 200
    `);
    res.json({ batches: result.rows });
  } catch (err) {
    console.error("list bulk upload batches failed:", err.message);
    res.status(500).json({ error: "Could not load bulk upload history.", detail: err.message });
  }
});

// ---------------------------------------------------------------------
// Revert a Bulk Upload — deletes every buyer row still tagged with this
// batch's id (so if a wrong file gets imported, it can be undone in one
// click instead of finding and deleting rows by hand). Rows from this
// batch that were already individually edited/deleted are simply no
// longer part of the count. Safe to call again on an already-reverted
// batch — it will just report 0 rows removed the second time.
// ---------------------------------------------------------------------
app.post("/api/buyers/bulk/:batchId/revert", requireAuth, async (req, res) => {
  const { batchId } = req.params;
  if (!UUID_RE.test(batchId)) {
    return res.status(400).json({ error: "Invalid batch id." });
  }
  try {
    const batch = await pool.query(`SELECT id FROM bulk_upload_batches WHERE id = $1`, [batchId]);
    if (batch.rows.length === 0) {
      return res.status(404).json({ error: "Bulk upload batch not found." });
    }
    const deleted = await pool.query(
      `DELETE FROM ${buyers_TABLE} WHERE ${COL.bulkBatchId} = $1`,
      [batchId]
    );
    await pool.query(
      `UPDATE bulk_upload_batches SET reverted_at = now(), reverted_count = $2 WHERE id = $1`,
      [batchId, deleted.rowCount]
    );
    res.json({ success: true, deletedCount: deleted.rowCount });
  } catch (err) {
    console.error("revert bulk upload batch failed:", err.message);
    res.status(500).json({ error: "Could not revert this bulk upload.", detail: err.message });
  }
});

// ---------------------------------------------------------------------

// ---------------------------------------------------------------------
// Extra check-ins (guests who walk in with a registered buyer).
// Stored as an APPEND-ONLY log in its own table — buyer rows, attended
// flags and print counts are never touched. The current extra count is
// simply the newest row, so every past value stays on record, and the
// displayed total = real checked-in buyers + extra, which keeps going up
// automatically as more buyers check in. The table is created on first
// use (CREATE TABLE IF NOT EXISTS), so no manual migration is needed.
// ---------------------------------------------------------------------
let checkinExtrasReady = null;
function ensureCheckinExtrasTable() {
  if (!checkinExtrasReady) {
    checkinExtrasReady = pool
      .query(
        `CREATE TABLE IF NOT EXISTS checkin_adjustments (
           id SERIAL PRIMARY KEY,
           extra_total INTEGER NOT NULL CHECK (extra_total >= 0),
           previous_extra INTEGER NOT NULL DEFAULT 0,
           changed_by TEXT,
           created_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`
      )
      .catch((err) => {
        checkinExtrasReady = null; // retry next time instead of caching a failure
        throw err;
      });
  }
  return checkinExtrasReady;
}

async function getExtraCheckins(db = pool) {
  await ensureCheckinExtrasTable();
  const r = await db.query("SELECT extra_total FROM checkin_adjustments ORDER BY id DESC LIMIT 1");
  return r.rows[0] ? r.rows[0].extra_total : 0;
}

async function countRealCheckins(db = pool) {
  const r = await db.query(`SELECT COUNT(*)::int AS n FROM ${buyers_TABLE} WHERE ${COL.attended} = TRUE`);
  return r.rows[0].n;
}

// Used by the "reset check-ins" / "new edition" actions: logs extra = 0
// (does not delete the history). Never lets a failure here break the reset.
async function resetExtraCheckinsLog(db, adminName) {
  try {
    await ensureCheckinExtrasTable();
  } catch (err) {
    console.error("extra check-ins reset skipped (table unavailable):", err.message);
    return;
  }
  const prev = await getExtraCheckins(db);
  if (prev > 0) {
    await db.query(
      "INSERT INTO checkin_adjustments (extra_total, previous_extra, changed_by) VALUES (0, $1, $2)",
      [prev, adminName || null]
    );
  }
}

// PUT /api/checkins/extra  { extra: <whole number >= 0> }
// Sets the number of extra (unregistered) people counted as checked in.
// Absolute value, so retries / double taps are harmless.
app.put("/api/checkins/extra", requireAuth, async (req, res) => {
  const raw = req.body ? req.body.extra : undefined;
  const extra = typeof raw === "number" ? raw : /^\d+$/.test(String(raw ?? "").trim()) ? Number(raw) : NaN;
  if (!Number.isInteger(extra) || extra < 0 || extra > 10000) {
    return res.status(400).json({ error: "Enter a whole number between 0 and 10000." });
  }
  let client;
  try {
    await ensureCheckinExtrasTable();
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(947331)"); // serialise concurrent edits
    const previous = await getExtraCheckins(client);
    if (previous !== extra) {
      await client.query(
        "INSERT INTO checkin_adjustments (extra_total, previous_extra, changed_by) VALUES ($1, $2, $3)",
        [extra, previous, (req.admin && req.admin.username) || null]
      );
    }
    await client.query("COMMIT");
    const attended = await countRealCheckins();
    console.log(`[checkin-extra] ${req.admin && req.admin.username}: ${previous} -> ${extra}`);
    res.json({ success: true, extra, previous, attended, attendedTotal: attended + extra });
  } catch (err) {
    if (client) { try { await client.query("ROLLBACK"); } catch { /* ignore */ } }
    console.error("set extra check-ins failed:", err.message);
    res.status(500).json({ error: "Could not save. Nothing was changed.", detail: err.message });
  } finally {
    if (client) client.release();
  }
});

app.get("/api/analytics/buyers", requireAuth, async (req, res) => {
  try {
    const labels = ["total", "buyerType", "country", "trend", "attended", "status", "state", "knownThrough", "source"];
    const results = await Promise.allSettled([
      pool.query(`SELECT COUNT(*)::int AS count FROM ${buyers_TABLE}`),
      pool.query(
        `SELECT COALESCE(NULLIF(TRIM(${COL.buyerType}), ''), 'Not specified') AS label, COUNT(*)::int AS count
         FROM ${buyers_TABLE} GROUP BY 1 ORDER BY count DESC`
      ),
      pool.query(
        `SELECT COALESCE(NULLIF(TRIM(${COL.country}), ''), 'Not specified') AS label, COUNT(*)::int AS count
         FROM ${buyers_TABLE} GROUP BY 1 ORDER BY count DESC LIMIT 10`
      ),
      pool.query(
        `SELECT TO_CHAR(${COL.createdAt}, 'YYYY-MM-DD') AS label, COUNT(*)::int AS count
         FROM ${buyers_TABLE} GROUP BY 1 ORDER BY 1`
      ),
      pool.query(`SELECT ${COL.attended} AS attended, COUNT(*)::int AS count FROM ${buyers_TABLE} GROUP BY 1`),
      pool.query(
        `SELECT COALESCE(NULLIF(TRIM(${COL.status}), ''), 'Registered') AS label, COUNT(*)::int AS count
         FROM ${buyers_TABLE} GROUP BY 1 ORDER BY count DESC`
      ),
      pool.query(
        `SELECT COALESCE(NULLIF(TRIM(${COL.state}), ''), 'Not specified') AS label, COUNT(*)::int AS count
         FROM ${buyers_TABLE} GROUP BY 1 ORDER BY count DESC LIMIT 10`
      ),
      pool.query(
        `SELECT COALESCE(NULLIF(TRIM(${COL.knownThrough}), ''), 'Not specified') AS label, COUNT(*)::int AS count
         FROM ${buyers_TABLE} GROUP BY 1 ORDER BY count DESC LIMIT 8`
      ),
      pool.query(
        `SELECT COALESCE(NULLIF(TRIM(${COL.source}), ''), 'Website') AS label, COUNT(*)::int AS count
         FROM ${buyers_TABLE} GROUP BY 1 ORDER BY count DESC`
      ),
    ]);
    results.forEach((r, i) => {
      if (r.status === "rejected") console.error(`visitor analytics "${labels[i]}" failed:`, r.reason && r.reason.message);
    });
    const [total, buyerType, country, trend, attended, status, state, knownThrough, source] = results.map((r) =>
      r.status === "fulfilled" ? r.value : { rows: [] }
    );

    let attendedCount = 0;
    let notAttendedCount = 0;
    attended.rows.forEach((r) => {
      if (r.attended === true) attendedCount = r.count;
      else notAttendedCount += r.count;
    });

    // Extra guests counted by hand. If this ever fails, analytics still
    // loads — it just shows the real count (extra = 0).
    let extraCheckins = 0;
    try {
      extraCheckins = await getExtraCheckins();
    } catch (e) {
      console.error("extra check-ins lookup failed:", e.message);
    }

    res.json({
      total: total.rows[0] ? total.rows[0].count : 0,
      attended: attendedCount,
      extraCheckins,
      attendedTotal: attendedCount + extraCheckins,
      notAttended: notAttendedCount,
      byBuyerType: buyerType.rows,
      byCountry: country.rows,
      byStatus: status.rows,
      byState: state.rows,
      byKnownThrough: knownThrough.rows,
      bySource: source.rows,
      trend: trend.rows,
    });
  } catch (err) {
    console.error("visitor analytics failed:", err.message);
    res.status(500).json({ error: "Could not load analytics.", detail: err.message });
  }
});


// ---------------------------------------------------------------------
// Mart Owners — brand-new, blank list this portal owns. Fill it in
// manually (or via CSV import later) whenever the full list is ready.
// ---------------------------------------------------------------------

// The public Mart Owner form (ieml-mart-owner.vercel.app → backend
// /mart-owner/register) stores three answers inside the single `notes`
// column as:
//   "Mart No: A-12 | Open Mart during Mart Sourcing Days: Yes | Interested in Domestic Volume Buyers: Maybe"
// Rather than change that table, we parse those answers back out — in
// SQL for filtering / analytics, in JS for display + export — so the
// portal can show them as proper columns. Manually-added owners (no such
// notes) simply show "—" for those three columns.
const OWNER_SQL = {
  martNo: `NULLIF(TRIM(SUBSTRING(notes FROM 'Mart No:\\s*([^|]*)')), '')`,
  openMart: `NULLIF(TRIM(SUBSTRING(notes FROM 'Open Mart during Mart Sourcing Days:\\s*([^|]*)')), '')`,
  domestic: `NULLIF(TRIM(SUBSTRING(notes FROM 'Interested in Domestic Volume Buyers:\\s*([^|]*)')), '')`,
};

function parseOwnerNotes(notes) {
  const out = { martNo: "", openMart: "", domesticInterest: "", extraNotes: "" };
  if (!notes) return out;
  const extra = [];
  String(notes).split("|").forEach((raw) => {
    const part = raw.trim();
    if (!part) return;
    let m;
    if ((m = part.match(/^Mart No:\s*(.*)$/i))) out.martNo = m[1].trim();
    else if ((m = part.match(/^Open Mart during Mart Sourcing Days:\s*(.*)$/i))) out.openMart = m[1].trim();
    else if ((m = part.match(/^Interested in Domestic Volume Buyers:\s*(.*)$/i))) out.domesticInterest = m[1].trim();
    else extra.push(part);
  });
  out.extraNotes = extra.join(" | ");
  return out;
}
function mapOwnerRow(row) {
  return { ...row, ...parseOwnerNotes(row.notes) };
}
function composeOwnerNotes({ martNo, openMart, domesticInterest, extraNotes }) {
  const parts = [];
  if (martNo) parts.push(`Mart No: ${martNo}`);
  if (openMart) parts.push(`Open Mart during Mart Sourcing Days: ${openMart}`);
  if (domesticInterest) parts.push(`Interested in Domestic Volume Buyers: ${domesticInterest}`);
  if (extraNotes) parts.push(extraNotes);
  return parts.join(" | ");
}

// Each filter is its OWN field — they combine with AND, same pattern as
// buildVisitorWhere() for buyers (no more single combined search box).
function buildOwnerWhere(query) {
  const clauses = [];
  const values = [];

  const addIlike = (col, val) => {
    if (!val || !val.trim()) return;
    values.push(`%${val.trim()}%`);
    clauses.push(`${col} ILIKE $${values.length}`);
  };
  const addExact = (expr, val) => {
    if (!val || !String(val).trim()) return;
    values.push(String(val).trim().toLowerCase());
    clauses.push(`LOWER(${expr}) = $${values.length}`);
  };

  addIlike("urn", query.urn);
  addIlike("full_name", query.fullName);
  addIlike("company_name", query.companyName);
  addIlike("category", query.category);
  addIlike("mobile_number", query.mobile);
  addIlike("email", query.email);
  addIlike(OWNER_SQL.martNo, query.martNo);
  addExact(OWNER_SQL.openMart, query.openMart);
  addExact(OWNER_SQL.domestic, query.domesticInterest);

  // Quick-search box: matches name, company, mart no, mobile or email.
  if (query.q && query.q.trim()) {
    values.push(`%${query.q.trim()}%`);
    const i = values.length;
    clauses.push(
      `(full_name ILIKE $${i} OR company_name ILIKE $${i} OR mobile_number ILIKE $${i} OR email ILIKE $${i} OR ${OWNER_SQL.martNo} ILIKE $${i})`
    );
  }

  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return { where, values };
}

app.get("/api/mart-owners", requireAuth, async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 200);
  const offset = (page - 1) * pageSize;
  const { where, values } = buildOwnerWhere(req.query);

  try {
    const dataValues = [...values, pageSize, offset];
    const dataResult = await pool.query(
      `SELECT *, COUNT(*) OVER() AS full_count
       FROM mart_owners ${where}
       ORDER BY created_at DESC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      dataValues
    );
    const total = dataResult.rows.length ? parseInt(dataResult.rows[0].full_count, 10) : 0;
    const rows = dataResult.rows.map(({ full_count, ...row }) => mapOwnerRow(row));
    res.json({ rows, total, page, pageSize });
  } catch (err) {
    console.error("list mart_owners failed:", err.message);
    res.status(500).json({ error: "Could not load mart owners.", detail: err.message });
  }
});

// Export — ?format=json returns the full filtered list for the browser
// to turn into a formatted .xlsx (SheetJS, already bundled); the default
// is a UTF-8 CSV. Both carry the same columns, in the same order.
const OWNER_EXPORT_COLUMNS = [
  ["urn", "URN"],
  ["martNo", "Mart No."],
  ["full_name", "Full Name"],
  ["company_name", "Company"],
  ["mobile_number", "Mobile"],
  ["email", "Email"],
  ["openMart", "Open Mart During Sourcing Days"],
  ["domesticInterest", "Interested in Domestic Volume Buyers"],
  ["category", "Category"],
  ["extraNotes", "Other Notes"],
  ["created_at", "Registered On"],
];
app.get("/api/mart-owners/export", requireAuth, async (req, res) => {
  const { where, values } = buildOwnerWhere(req.query);
  try {
    const result = await pool.query(`SELECT * FROM mart_owners ${where} ORDER BY created_at DESC`, values);
    const rows = result.rows.map(mapOwnerRow);
    if (req.query.format === "json") {
      return res.json({
        columns: OWNER_EXPORT_COLUMNS.map(([key, label]) => ({ key, label })),
        rows: rows.map((r) => {
          const o = {};
          OWNER_EXPORT_COLUMNS.forEach(([key]) => { o[key] = r[key] instanceof Date ? r[key].toISOString() : r[key] ?? ""; });
          return o;
        }),
      });
    }
    const escape = (val) => {
      if (val === null || val === undefined) return "";
      let str = val instanceof Date ? val.toISOString() : String(val);
      // Neutralise spreadsheet formula injection (=, @, or +/- followed by a
      // non-digit at cell start) — but leave phone numbers like "+91 98…" alone.
      if (/^[=@]/.test(str) || /^[+\-](?![\d\s])/.test(str)) str = "'" + str;
      return `"${str.replace(/"/g, '""')}"`;
    };
    const lines = [OWNER_EXPORT_COLUMNS.map(([, label]) => escape(label)).join(",")];
    for (const row of rows) {
      lines.push(OWNER_EXPORT_COLUMNS.map(([key]) => escape(row[key])).join(","));
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="mart-owners.csv"');
    res.send("﻿" + lines.join("\n"));
  } catch (err) {
    console.error("export mart_owners failed:", err.message);
    res.status(500).json({ error: "Could not export mart owners.", detail: err.message });
  }
});

// Mart Owner analytics — mirrors /api/analytics/buyers.
app.get("/api/analytics/owners", requireAuth, async (req, res) => {
  try {
    const labels = ["total", "openMart", "domestic", "trend", "category", "contact", "today"];
    const results = await Promise.allSettled([
      pool.query(`SELECT COUNT(*)::int AS count FROM mart_owners`),
      pool.query(
        `SELECT COALESCE(${OWNER_SQL.openMart}, 'Not answered') AS label, COUNT(*)::int AS count
         FROM mart_owners GROUP BY 1 ORDER BY count DESC`
      ),
      pool.query(
        `SELECT COALESCE(${OWNER_SQL.domestic}, 'Not answered') AS label, COUNT(*)::int AS count
         FROM mart_owners GROUP BY 1 ORDER BY count DESC`
      ),
      pool.query(
        `SELECT TO_CHAR(created_at, 'YYYY-MM-DD') AS label, COUNT(*)::int AS count
         FROM mart_owners GROUP BY 1 ORDER BY 1`
      ),
      pool.query(
        `SELECT COALESCE(NULLIF(TRIM(category), ''), 'Not specified') AS label, COUNT(*)::int AS count
         FROM mart_owners GROUP BY 1 ORDER BY count DESC LIMIT 10`
      ),
      pool.query(
        `SELECT COUNT(DISTINCT LOWER(NULLIF(TRIM(company_name), '')))::int AS companies,
                COUNT(*) FILTER (WHERE NULLIF(TRIM(email), '') IS NOT NULL)::int AS with_email,
                COUNT(*) FILTER (WHERE NULLIF(TRIM(mobile_number), '') IS NOT NULL)::int AS with_mobile
         FROM mart_owners`
      ),
      pool.query(
        `SELECT COUNT(*)::int AS count FROM mart_owners
         WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date`
      ),
    ]);
    results.forEach((r, i) => {
      if (r.status === "rejected") console.error(`owner analytics "${labels[i]}" failed:`, r.reason && r.reason.message);
    });
    const [total, openMart, domestic, trend, category, contact, today] = results.map((r) =>
      r.status === "fulfilled" ? r.value : { rows: [] }
    );
    const count = (rows, label) => (rows.find((r) => r.label === label) || {}).count || 0;
    const c = contact.rows[0] || {};
    res.json({
      total: total.rows[0] ? total.rows[0].count : 0,
      today: today.rows[0] ? today.rows[0].count : 0,
      openYes: count(openMart.rows, "Yes"),
      openNo: count(openMart.rows, "No"),
      domesticYes: count(domestic.rows, "Yes"),
      domesticMaybe: count(domestic.rows, "Maybe"),
      domesticNo: count(domestic.rows, "No"),
      companies: c.companies || 0,
      withEmail: c.with_email || 0,
      withMobile: c.with_mobile || 0,
      byOpenMart: openMart.rows,
      byDomesticInterest: domestic.rows,
      byCategory: category.rows,
      trend: trend.rows,
    });
  } catch (err) {
    console.error("owner analytics failed:", err.message);
    res.status(500).json({ error: "Could not load owner analytics.", detail: err.message });
  }
});

const MART_OWNER_FIELDS = ["urn", "full_name", "company_name", "category", "mobile_number", "email", "notes"];
// The admin form edits Mart No / Open Mart / Domestic interest as real
// fields; fold them (plus any extra notes) back into the single `notes`
// column in exactly the format the public owner form writes.
function applyOwnerStructuredNotes(body) {
  const keys = ["martNo", "openMart", "domesticInterest", "extraNotes"];
  if (!keys.some((k) => body[k] !== undefined)) return body;
  return { ...body, notes: composeOwnerNotes({
    martNo: String(body.martNo || "").trim(),
    openMart: String(body.openMart || "").trim(),
    domesticInterest: String(body.domesticInterest || "").trim(),
    extraNotes: String(body.extraNotes || "").trim(),
  }) };
}

app.post("/api/mart-owners", requireAuth, async (req, res) => {
  const body = applyOwnerStructuredNotes(req.body || {});
  if (!body.full_name || !String(body.full_name).trim()) {
    return res.status(400).json({ error: "Full name is required." });
  }
  const cols = MART_OWNER_FIELDS.filter((f) => body[f] !== undefined);
  const values = cols.map((f) => (body[f] === "" ? null : body[f]));
  const placeholders = cols.map((_, i) => `$${i + 1}`);
  try {
    const result = await pool.query(
      `INSERT INTO mart_owners (${cols.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING *`,
      values
    );
    res.json({ success: true, row: mapOwnerRow(result.rows[0]) });
  } catch (err) {
    console.error("create mart_owner failed:", err.message);
    res.status(500).json({ error: "Could not save mart owner.", detail: err.message });
  }
});

app.patch("/api/mart-owners/:id", requireAuth, async (req, res) => {
  const body = applyOwnerStructuredNotes(req.body || {});
  const setClauses = [];
  const values = [];
  for (const field of MART_OWNER_FIELDS) {
    if (body[field] === undefined) continue;
    values.push(body[field] === "" ? null : body[field]);
    setClauses.push(`${field} = $${values.length}`);
  }
  if (setClauses.length === 0) return res.status(400).json({ error: "No valid fields to update." });
  values.push(req.params.id);
  try {
    const result = await pool.query(
      `UPDATE mart_owners SET ${setClauses.join(", ")} WHERE id = $${values.length} RETURNING *`,
      values
    );
    if (result.rowCount === 0) return res.status(404).json({ error: "Mart owner not found." });
    res.json({ success: true, row: mapOwnerRow(result.rows[0]) });
  } catch (err) {
    console.error("update mart_owner failed:", err.message);
    res.status(500).json({ error: "Could not update mart owner.", detail: err.message });
  }
});

app.delete("/api/mart-owners/:id", requireAuth, async (req, res) => {
  try {
    const result = await pool.query("DELETE FROM mart_owners WHERE id = $1", [req.params.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: "Mart owner not found." });
    res.json({ success: true });
  } catch (err) {
    console.error("delete mart_owner failed:", err.message);
    res.status(500).json({ error: "Could not delete mart owner.", detail: err.message });
  }
});

// ---------------------------------------------------------------------
// Print history — audit trail of every badge print. Printing itself is
// NOT done from this portal — it happens at the badge kiosk
// (ieml-badgedesk.vercel.app), which writes print_count directly to
// mart_days_registrations. A database trigger (see migrations/schema.sql)
// watches for print_count increasing, regardless of which system caused
// it, and both auto-checks the buyer in and logs the event here — so
// this table stays accurate no matter where a print happens.
// Clearing history only wipes this log table; it never touches
// print_count/attended on the buyer rows themselves.
// ---------------------------------------------------------------------
app.get("/api/print-history", requireAuth, async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 200);
  const offset = (page - 1) * pageSize;
  const day = req.query.day && /^\d{4}-\d{2}-\d{2}$/.test(req.query.day) ? req.query.day : null;
  const where = day ? "WHERE TO_CHAR(l.printed_at, 'YYYY-MM-DD') = $1" : "";
  const values = day ? [day] : [];

  try {
    const dataValues = [...values, pageSize, offset];
    const dataResult = await pool.query(
      `SELECT l.id, l.urn, l.printed_at,
              b.${COL.fullName} AS full_name, b.${COL.companyName} AS company_name,
              COUNT(*) OVER() AS full_count
       FROM badge_print_log l
       LEFT JOIN ${buyers_TABLE} b ON b.${COL.urn} = l.urn
       ${where}
       ORDER BY l.printed_at DESC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      dataValues
    );
    const total = dataResult.rows.length ? parseInt(dataResult.rows[0].full_count, 10) : 0;
    const rows = dataResult.rows.map(({ full_count, ...row }) => row);
    res.json({ rows, total, page, pageSize });
  } catch (err) {
    console.error("list print-history failed:", err.message);
    res.status(500).json({ error: "Could not load print history.", detail: err.message });
  }
});

// GET /api/print-history/export — CSV export of the print history audit
// log, with the FULL buyer record joined in (every field the buyer form
// collects — not just name/company as shown in the on-screen table),
// plus exactly which day/time each print happened. Pass ?day=YYYY-MM-DD
// to export just that day; leave it off (or pass day=all) for a single
// "overall" file covering every day's prints at once.
app.get("/api/print-history/export", requireAuth, async (req, res) => {
  const day = req.query.day && /^\d{4}-\d{2}-\d{2}$/.test(req.query.day) ? req.query.day : null;
  const where = day ? "WHERE TO_CHAR(l.printed_at, 'YYYY-MM-DD') = $1" : "";
  const values = day ? [day] : [];

  try {
    const result = await pool.query(
      `SELECT l.printed_at, l.urn AS log_urn, b.*
       FROM badge_print_log l
       LEFT JOIN ${buyers_TABLE} b ON b.${COL.urn} = l.urn
       ${where}
       ORDER BY l.printed_at DESC`,
      values
    );

    const headers = [
      "printedDay", "printedAt",
      ...VISITOR_LIST_COLUMNS.map((c) => c.key),
      "status", "attended", "attendedAt",
      "printCount", "scanCount", "lastScannedAt", "badgeDownloadCount",
    ];
    const escape = (val) => {
      if (val === null || val === undefined) return "";
      return `"${String(val).replace(/"/g, '""')}"`;
    };
    const lines = [headers.join(",")];
    for (const row of result.rows) {
      const mapped = mapVisitorRow(row);
      if (!mapped.urn) mapped.urn = row.log_urn; // buyer row deleted since — keep the URN anyway
      const printedAt = row.printed_at;
      const record = {
        ...mapped,
        printedAt: printedAt ? new Date(printedAt).toLocaleString("en-IN") : "",
        printedDay: printedAt ? new Date(printedAt).toLocaleDateString("en-CA") : "", // YYYY-MM-DD
      };
      lines.push(headers.map((h) => escape(record[h])).join(","));
    }
    const filename = day ? `print-history-${day}.csv` : "print-history-overall.csv";
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send("\uFEFF" + lines.join("\n"));
  } catch (err) {
    console.error("export print-history failed:", err.message);
    res.status(500).json({ error: "Could not export print history.", detail: err.message });
  }
});

app.get("/api/print-history/summary", requireAuth, async (req, res) => {
  try {
    const [totalRes, todayRes, byDayRes] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS count FROM badge_print_log`),
      pool.query(`SELECT COUNT(*)::int AS count FROM badge_print_log WHERE printed_at::date = now()::date`),
      pool.query(
        `SELECT TO_CHAR(printed_at, 'YYYY-MM-DD') AS day, COUNT(*)::int AS count
         FROM badge_print_log GROUP BY 1 ORDER BY 1 DESC LIMIT 30`
      ),
    ]);
    res.json({
      totalPrints: totalRes.rows[0].count,
      todayPrints: todayRes.rows[0].count,
      byDay: byDayRes.rows,
    });
  } catch (err) {
    console.error("print-history summary failed:", err.message);
    res.status(500).json({ error: "Could not load print history summary.", detail: err.message });
  }
});

// DELETE /api/print-history — wipes the audit log only (see note above).
app.delete("/api/print-history", requireAuth, async (req, res) => {
  try {
    await pool.query("DELETE FROM badge_print_log");
    res.json({ success: true });
  } catch (err) {
    console.error("clear print-history failed:", err.message);
    res.status(500).json({ error: "Could not clear print history.", detail: err.message });
  }
});

// ---------------------------------------------------------------------
// DANGER ZONE — permanently deletes every buyer registration (and, via
// ON DELETE CASCADE, their print history). This is deliberately made
// awkward to trigger by accident:
//   1. The frontend requires the admin to type an exact phrase before
//      the button even becomes clickable.
//   2. The frontend then shows a second "are you absolutely sure" popup
//      naming exactly how many rows will be destroyed.
//   3. This endpoint ALSO independently requires the same exact phrase
//      in the request body — so this can't be triggered by a stray
//      button click, a replayed request, or a frontend bug alone.
// There is no "undo" — this is a genuine, permanent delete.
// ---------------------------------------------------------------------
const DANGER_DELETE_ALL_PHRASE = "DELETE ALL DATA";
app.delete("/api/buyers/danger-zone/delete-all", requireAuth, async (req, res) => {
  const phrase = (req.body && req.body.confirmationPhrase) || "";
  if (phrase !== DANGER_DELETE_ALL_PHRASE) {
    return res.status(400).json({
      error: `Confirmation phrase did not match. You must send exactly: "${DANGER_DELETE_ALL_PHRASE}"`,
    });
  }
  try {
    const result = await pool.query(`DELETE FROM ${buyers_TABLE}`);
    res.json({ success: true, deletedCount: result.rowCount });
  } catch (err) {
    console.error("DANGER ZONE delete-all failed:", err.message);
    res.status(500).json({ error: "Could not delete all data.", detail: err.message });
  }
});

// ---------------------------------------------------------------------
// CLEAR DATA (new-edition reset) — one place to wipe each dataset
// separately, or everything at once when a new edition starts.
//
//   owners        Mart Owner consent-form responses (mart_owners)
//   buyers        every buyer registration (+ their print history, via
//                 ON DELETE CASCADE)
//   printHistory  the badge print audit log only
//   checkins      un-ticks every "attended" box (rows are kept)
//   bulkLog       the Bulk Upload batch log only (rows are kept)
//   all           everything above, in ONE transaction — all or nothing
//
// Same safety model as the buyers Danger Zone: the frontend makes the
// admin type a phrase + confirm in a popup, and THIS endpoint re-checks
// the exact phrase, so a stray click or replayed request can't wipe data.
// There is no undo — the UI offers a backup export first.
// ---------------------------------------------------------------------
const CLEAR_TARGETS = {
  owners: {
    phrase: "CLEAR MART OWNERS",
    run: async (db) => (await db.query("DELETE FROM mart_owners")).rowCount,
  },
  buyers: {
    phrase: "DELETE ALL BUYERS",
    run: async (db) => (await db.query(`DELETE FROM ${buyers_TABLE}`)).rowCount,
  },
  printHistory: {
    phrase: "CLEAR PRINT HISTORY",
    run: async (db) => (await db.query("DELETE FROM badge_print_log")).rowCount,
  },
  checkins: {
    phrase: "RESET CHECK-INS",
    run: async (db) => {
      const n = (await db.query(
        `UPDATE ${buyers_TABLE} SET ${COL.attended} = FALSE, ${COL.attendedAt} = NULL WHERE ${COL.attended} = TRUE`
      )).rowCount;
      await resetExtraCheckinsLog(db, null); // extra guests belong to the same edition's check-ins
      return n;
    },
  },
  bulkLog: {
    phrase: "CLEAR UPLOAD LOG",
    run: async (db) => (await db.query("DELETE FROM bulk_upload_batches")).rowCount,
  },
  all: {
    phrase: "START NEW EDITION",
    // Order matters only for readability: deleting buyers cascades to the
    // print log, but it is cleared explicitly too so the count is honest.
    run: async (db) => {
      const out = {};
      out.owners = (await db.query("DELETE FROM mart_owners")).rowCount;
      out.printHistory = (await db.query("DELETE FROM badge_print_log")).rowCount;
      out.buyers = (await db.query(`DELETE FROM ${buyers_TABLE}`)).rowCount;
      out.bulkLog = (await db.query("DELETE FROM bulk_upload_batches")).rowCount;
      await resetExtraCheckinsLog(db, null);
      return out;
    },
  },
};

app.get("/api/danger-zone/counts", requireAuth, async (req, res) => {
  const q = {
    owners: "SELECT COUNT(*)::int AS n FROM mart_owners",
    buyers: `SELECT COUNT(*)::int AS n FROM ${buyers_TABLE}`,
    printHistory: "SELECT COUNT(*)::int AS n FROM badge_print_log",
    checkins: `SELECT COUNT(*)::int AS n FROM ${buyers_TABLE} WHERE ${COL.attended} = TRUE`,
    bulkLog: "SELECT COUNT(*)::int AS n FROM bulk_upload_batches",
  };
  const keys = Object.keys(q);
  const results = await Promise.allSettled(keys.map((k) => pool.query(q[k])));
  const counts = {};
  results.forEach((r, i) => {
    counts[keys[i]] = r.status === "fulfilled" ? r.value.rows[0].n : 0;
    if (r.status === "rejected") console.error(`danger-zone count "${keys[i]}" failed:`, r.reason && r.reason.message);
  });
  res.json({ counts, phrases: Object.fromEntries(Object.entries(CLEAR_TARGETS).map(([k, v]) => [k, v.phrase])) });
});

app.post("/api/danger-zone/clear", requireAuth, async (req, res) => {
  const { target, confirmationPhrase } = req.body || {};
  const t = Object.prototype.hasOwnProperty.call(CLEAR_TARGETS, target) ? CLEAR_TARGETS[target] : null;
  if (!t) return res.status(400).json({ error: "Unknown clear target." });
  if (confirmationPhrase !== t.phrase) {
    return res.status(400).json({ error: `Confirmation phrase did not match. You must send exactly: "${t.phrase}"` });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await t.run(client);
    await client.query("COMMIT");
    console.warn(`[danger-zone] ${req.admin && req.admin.username} cleared "${target}":`, JSON.stringify(result));
    const deleted = typeof result === "number" ? { [target]: result } : result;
    res.json({ success: true, target, deleted, deletedCount: Object.values(deleted).reduce((a, b) => a + b, 0) });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    console.error(`danger-zone clear "${target}" failed:`, err.message);
    res.status(500).json({ error: "Could not clear data. Nothing was changed.", detail: err.message });
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------
// Schema check — a safe, read-only way to confirm the column-name
// mapping above actually matches your live Neon table, without needing
// to open a DB client. Sign in, then visit /api/schema-check.
// ---------------------------------------------------------------------
app.get("/api/schema-check", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT table_name, column_name, data_type
       FROM information_schema.columns
       WHERE table_name IN ($1, 'mart_owners', 'bulk_upload_batches')
       ORDER BY table_name, ordinal_position`,
      [buyers_TABLE]
    );
    res.json({
      configuredbuyersTable: buyers_TABLE,
      configuredColumnMap: COL,
      liveColumns: result.rows,
    });
  } catch (err) {
    res.status(500).json({ error: "Could not read schema.", detail: err.message });
  }
});

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, db: "connected" });
  } catch (err) {
    res.status(500).json({ ok: false, db: "not connected", error: err.message });
  }
});

if (require.main === module) {
  if (IS_PROD && !CONFIGURED_JWT_SECRET) {
    console.error("[fatal] Refusing to start: JWT_SECRET is required in production.");
    process.exit(1);
  }
  app.listen(PORT, () => {
    console.log(`IEML Mart Sourcing Days admin portal running at http://localhost:${PORT}`);
  });
}

module.exports = app;