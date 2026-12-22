// What the handlers share: the seed, the fields the service derives, the drafts of Orders and OrderItems, and a
// few helpers. The mock server `require`s the handlers, so this is CommonJS.
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const read = (file) => JSON.parse(readFileSync(join(__dirname, file), "utf8"));
const names = (file) => new Map(read(file).map((row) => [row.code, row.name]));
const countries = names("Countries.json");
const regions = names("Regions.json");
/** Each region's country: a coffee's region lies in its origin. */
const regionCountry = new Map(read("Regions.json").map((row) => [row.code, row.country_code]));
const processes = names("Processes.json");
const statuses = names("OrderStatuses.json");

const now = () => new Date().toISOString();
/** A new version token, as the mock writes one. */
const newToken = () => `W/\\"${now()}\\"`;
const round2 = (n) => Math.round(n * 100) / 100;
/** An order's total: the sum of its items' amounts. */
const totalOf = (items) => round2(items.reduce((sum, item) => sum + (item.amount ?? 0), 0));

/** An order's status with its text and the actions it allows (Core.OperationAvailable). The actions run on the saved
 *  order, so a draft allows none. */
const status = (code, saved = true) => ({
  status_code: code,
  statusName: statuses.get(code) ?? null,
  canConfirm: saved && code === "N",
  canShip: saved && code === "C",
  canCancel: saved && (code === "N" || code === "C"),
});

/**
 * The fields that always hold a value, and the value a write that leaves one out (or sends null) stores: their
 * DefaultValue in the EDMX. The mock fills those in too, but `created` sets what was not sent to null.
 */
const DEFAULTS = {
  coffee: { roastLevel: 3, stockKg: 0, active: true, notes: "" },
  cafe: { city: "" },
  order: { city: "", note: "" },
};
const withDefaults = (row, defaults) => {
  for (const [name, value] of Object.entries(defaults)) row[name] ??= value;
};

/** The fields the service computes, set again on every write: texts next to codes, amounts, the stamp, the defaults.
 *  A draft gets them too, from what it holds so far. */
const derive = {
  coffee(row) {
    withDefaults(row, DEFAULTS.coffee);
    for (const name of ["price", "costPrice", "score"]) if (row[name] != null) row[name] = Number(row[name]);
    row.originName = countries.get(row.origin_code) ?? null;
    row.regionName = regions.get(row.region_code) ?? null;
    row.processName = processes.get(row.process_code) ?? null;
    row.currency_code = "EUR";
    row.modifiedAt = now();
  },
  cafe(row) {
    withDefaults(row, DEFAULTS.cafe);
    row.countryName = countries.get(row.country_code) ?? null;
    row.modifiedAt = now();
  },
  order(row, cafe) {
    withDefaults(row, DEFAULTS.order);
    Object.assign(row, status(row.status_code, row.IsActiveEntity !== false));
    row.cafeName = cafe?.name ?? null;
    row.countryName = countries.get(row.country_code) ?? null;
    row.orderMonth = row.orderDate?.slice(0, 7) ?? null;
    row.currency_code = "EUR";
    row.modifiedAt = now();
  },
  item(row, coffee) {
    row.coffeeName = coffee?.name ?? null;
    const price = row.unitPrice ?? coffee?.price;
    row.unitPrice = price == null ? null : Number(price);
    row.amount = row.unitPrice == null || row.quantityKg == null ? null : round2(row.unitPrice * row.quantityKg);
    row.currency_code = "EUR";
    row.modifiedAt = now();
  },
};

/** The draft fields of a saved row of Orders and OrderItems, as SAP CAP keeps them. */
const SAVED = { IsActiveEntity: true, HasActiveEntity: false, HasDraftEntity: false };

/**
 * The four writable sets as of now: `seed/*.json` holds codes only, dated as of 29 Nov 2026; the
 * dates move to today and everything else is derived. Read at start and at every reset, which drops the drafts.
 */
function seed() {
  const days = Math.round((Date.parse(now().slice(0, 10)) - Date.UTC(2026, 10, 29)) / 86_400_000);
  const shift = (date) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
  const Coffees = read("seed/coffees.json");
  const Cafes = read("seed/cafes.json");
  // A saved row answers no DraftMessages (tidy), but keeps an empty list: the mock reads every row's complex values.
  const OrderItems = read("seed/items.json").map((row) => ({ ...row, ...SAVED, DraftMessages: [] }));
  const Orders = read("seed/orders.json").map((row) => ({ ...row, ...SAVED, DraftMessages: [] }));
  const coffee = new Map(Coffees.map((row) => [row.ID, row]));
  const cafe = new Map(Cafes.map((row) => [row.ID, row]));
  Coffees.forEach(derive.coffee);
  Cafes.forEach(derive.cafe);
  OrderItems.forEach((row) => derive.item(row, coffee.get(row.coffee_ID)));
  for (const order of Orders) {
    const shipTo = cafe.get(order.cafe_ID);
    Object.assign(order, { country_code: shipTo.country_code, city: shipTo.city });
    for (const date of ["orderDate", "deliveryDate"]) order[date] = shift(order[date]);
    derive.order(order, shipTo);
    order.total = totalOf(OrderItems.filter((item) => item.order_ID === order.ID));
  }
  return { Coffees, Cafes, Orders, OrderItems };
}

/** A set's rows in the store, to read and write from a handler. */
const table = (mock, name) => mock.base.getEntityInterface(name);
/** The sets with drafts: each row is a saved one (IsActiveEntity true) or a draft. Keys without IsActiveEntity name
 *  the saved row (draftStore's fetchEntries). */
const DRAFTED = new Set(["Orders", "OrderItems"]);
const rowOf = async (mock, name, keys, req) => (await (await table(mock, name)).fetchEntries(keys, req))[0];
/** A set's saved rows, as stored. */
const rowsOf = async (mock, name, req) => {
  const set = await table(mock, name);
  return DRAFTED.has(name) ? set.fetchEntries({ IsActiveEntity: true }, req) : set.getAllEntries(req, true);
};
/** An order's saved items, or its draft's. */
const itemsOf = async (mock, orderID, req, saved = true) =>
  (await table(mock, "OrderItems")).fetchEntries({ order_ID: Number(orderID), IsActiveEntity: saved }, req);

/** An OData error as SAP CAP writes it: the message, a code, the field it is about, the errors it holds (`details`),
 *  and its severity, 4 for an error. */
const odataError = (code, message, target, details) => ({
  message,
  code,
  ...(target && { target }),
  ...(details && { details }),
  "@Common.numericSeverity": 4,
});

/** A refusal as OData clients read it: the status, a code, the message and the field it is about. */
function fail(mock, status, code, message, target) {
  mock.throwError(message, status, { error: odataError(code, message, target) });
}

/** The row a request is about, or a 404 when the set has none with these keys. */
async function existing(mock, name, keys, req) {
  const row = await rowOf(mock, name, keys, req);
  if (!row) fail(mock, 404, "NOT_FOUND", `There is no ${name}(${Object.entries(keys).map((key) => key.join("=")).join(",")})`);
  return row;
}

/** Whether `req` is a DELETE of a row of the set `name` itself, not of a row it takes along. */
const deletes = (req, name) => req?.method === "DELETE" && req.queryPath?.[0]?.path === name;

/** A message for the caller about what was done, in the `sap-messages` header. */
const info = (req, code, message) => req.addMessage(code, message, 2);

/**
 * The version token the caller sent must still be the row's. The mock checks it too, but answers
 * in a shape it then cannot put into a $batch changeset (a 500 instead of the 412).
 */
function checkToken(mock, row, req) {
  const token = req.etagReference;
  if (token && token !== "*" && token !== row["@odata.etag"]) {
    // `details`, empty, as the mock reads them to combine the 412s of a changeset
    const error = odataError("PRECONDITION_FAILED", "Changed by someone else since it was read", undefined, []);
    mock.throwError(error.message, 412, { error });
  }
}

/** A draft's steps need a version token, as SAP CAP wants one on a row that has one: none is a 428, a stale one 412. */
function requireToken(mock, row, req) {
  if (!req.etagReference) {
    const error = odataError("428", "Precondition Required");
    mock.throwError(error.message, 428, { error });
  }
  checkToken(mock, row, req);
}

/** What the mock sets on a new row before the handlers see it, and keeps: its key, its draft fields. */
const KEPT = ["ID", "IsActiveEntity", "HasActiveEntity", "HasDraftEntity", "DraftAdministrativeData"];

/**
 * A row created over OData: what the caller did not send is null (the mock fills in "", 0 and today), but the keys
 * the URL gives (`keys`, an item's order), and the row gets its version token at once (the mock gives one only on the
 * first update).
 */
function created(row, req, keys = {}) {
  const sent = req.requestContent.body ?? {};
  for (const name of Object.keys(row)) if (!(name in sent) && !KEPT.includes(name) && !(name in keys)) row[name] = null;
  // a new row of a set with drafts is a new draft, whatever the body says
  if ("IsActiveEntity" in row) Object.assign(row, { HasActiveEntity: false, HasDraftEntity: false, DraftMessages: [] });
  row["@odata.etag"] = newToken();
}

/**
 * Writes `patch` into a row as the service itself. The mock checks the request's If-Match on every
 * write, also on the rows an action changes besides its own, so the row's own token stands in.
 */
async function writeRow(mock, name, keys, patch, req) {
  const set = await table(mock, name);
  const [row] = await set.fetchEntries(keys, req);
  const token = req.etagReference;
  req.etagReference = row["@odata.etag"];
  try {
    await set.updateEntry(keys, Object.assign(row, patch, { modifiedAt: now() }), patch, req);
  } finally {
    req.etagReference = token;
  }
  return row;
}

/** `$search` in a set, for its handler file: upper and lower case are alike, and so are a letter with an accent and one
 *  without (`narino` finds Nariño). The mock's own search tells them apart. */
const plain = (value) => String(value ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const search = { checkSearchQuery: (value, query) => plain(value).includes(plain(query)) };

// ── Drafts ─────────────────────────────────────────────────────────────────────────────────────
//
// fe-mockserver runs the drafts of Orders and OrderItems itself (its DraftMockEntitySet, for Common.DraftRoot and
// DraftNode): Edit copies an order and its items into drafts, Save copies them back and deletes them, Discard deletes
// them. What it leaves to the handlers, and these do as SAP CAP does: a draft row's fields, the reads, the checks.

/** DraftAdministrativeData as SAP CAP serves it. The service has no users, so every draft is anonymous's and its
 *  own: DraftIsCreatedByMe is true for everyone. */
const ADMIN = ["DraftUUID", "CreationDateTime", "CreatedByUser", "DraftIsCreatedByMe", "LastChangeDateTime", "LastChangedByUser", "InProcessByUser", "DraftIsProcessedByMe"];
function asCapAdmin(admin) {
  for (const name of Object.keys(admin)) if (!ADMIN.includes(name)) delete admin[name];
  Object.assign(admin, { CreatedByUser: "anonymous", LastChangedByUser: "anonymous", InProcessByUser: "anonymous" });
}

/** A drafted row as it is stored: DraftMessages a list (empty on a saved row), the mock's own mark of a Save
 *  (`Processed`) gone, and DraftAdministrativeData only while there is a draft: the mock answers a read of
 *  `Orders(…)/DraftAdministrativeData` from it, and without one that read is a 404, as SAP CAP answers it. */
function asStored(row) {
  delete row.Processed;
  if (row.IsActiveEntity || !Array.isArray(row.DraftMessages)) row.DraftMessages = [];
  withoutDraft(row);
  if (!row.IsActiveEntity && row.DraftAdministrativeData) asCapAdmin(row.DraftAdministrativeData);
}
function withoutDraft(row) {
  if (row.IsActiveEntity && !row.HasDraftEntity) delete row.DraftAdministrativeData;
}

/** A drafted row as SAP CAP answers it: no DraftMessages on a saved row, DraftAdministrativeData only when expanded
 *  (null without a draft). */
function tidy(data, expand = {}) {
  for (const row of [data].flat()) {
    if (row === null || typeof row !== "object" || !("IsActiveEntity" in row)) continue;
    delete row.Processed;
    if (row.IsActiveEntity) delete row.DraftMessages;
    if (!expand.DraftAdministrativeData) delete row.DraftAdministrativeData;
    else row.DraftAdministrativeData ??= null;
    for (const nav of ["items", "order", "SiblingEntity"]) if (row[nav]) tidy(row[nav], expand[nav]?.expand);
  }
}

/**
 * How Orders and OrderItems store and read their rows, for their handler files. `normalize` sets what a set derives
 * from a row's state (an order's actions). The handlers check the version tokens (requireToken), so a write here does
 * not: the mock's own check refuses `If-Match: *`, and a Save's copy of a draft over its saved row.
 */
const draftStore = (normalize = () => {}) => ({
  async addEntry(row, req) {
    asStored(row);
    normalize(row);
    if (row.IsActiveEntity) row["@odata.etag"] = newToken(); // a new order's first Save
    return this.base.addEntry(row, req);
  },
  /** Keys without IsActiveEntity name the saved row, as SAP CAP reads `Orders(1091)`. And the mock clears a saved
   *  row's DraftAdministrativeData as it discards its draft, without a write: this catches up as the row is read. */
  async fetchEntries(keys, req) {
    const rows = await this.base.fetchEntries("IsActiveEntity" in keys ? keys : { ...keys, IsActiveEntity: true }, req);
    rows.forEach(withoutDraft);
    return rows;
  },
  async updateEntry(keys, row, _patch, req) {
    const [stored] = await this.base.fetchEntries(keys, req);
    asStored(row);
    normalize(row);
    row["@odata.etag"] = newToken();
    for (const name of Object.keys(stored)) if (!(name in row)) delete stored[name];
    Object.assign(stored, row);
  },
  /** As SAP CAP reads a set with drafts: the saved rows, unless the query names IsActiveEntity. A read gets copies,
   *  which the mock changes ($expand); the room check (server.mjs, without a request) counts every row. */
  async getAllEntries(req) {
    const rows = await this.base.getAllEntries(req, !req);
    return !req || req.url?.includes("IsActiveEntity") ? rows : rows.filter((row) => row.IsActiveEntity);
  },
  onAfterRead(data, req) {
    tidy(data, req?.expandProperties);
    return data;
  },
});

/** A draft order's path from the service root, as DraftMessages name their targets. */
const draftPath = (orderID) => `/Orders(ID=${orderID},IsActiveEntity=false)`;

/** Keeps the errors of a failed Save in the draft's DraftMessages, as SAP CAP does, each target from the service root. */
function keepMessages(draft, errors) {
  draft.DraftMessages = errors.map(({ code, message, target }) => ({
    code,
    message,
    ...(target && { target: target.replace(/^in(?=\/|$)/, draftPath(draft.ID)) }),
    numericSeverity: 4,
  }));
}

/** Drops the draft's messages about what a write changes: rows or fields, by their paths from the service root. */
function dropMessages(draft, paths) {
  const about = (target) => paths.some((path) => target === path || target?.startsWith(`${path}/`));
  draft.DraftMessages = (draft.DraftMessages ?? []).filter((message) => !about(message.target));
}

/** fe-mockserver's own draft-enabled set of `name` (DraftMockEntitySet), to run its draft steps. */
function draftSet(mock, name) {
  const registry = mock.base.getServiceRegistry();
  return registry.getService(registry.getServiceNames()[0]).getMockEntitySet(name);
}

module.exports = {
  seed, derive, regionCountry, status, now, round2, totalOf, rowOf, rowsOf, itemsOf, existing, odataError, fail, info,
  checkToken, requireToken, created, writeRow, deletes, draftStore, tidy, draftPath, keepMessages, dropMessages, draftSet,
  search,
};
