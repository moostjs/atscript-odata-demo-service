// What the handlers share: the seed, the fields the service derives, and a few helpers.
// The mock server `require`s the handlers, so this is CommonJS.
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
const round2 = (n) => Math.round(n * 100) / 100;
/** An order's total: the sum of its items' amounts. */
const totalOf = (items) => round2(items.reduce((sum, item) => sum + item.amount, 0));

/** An order's status with its text and the actions it allows (Core.OperationAvailable). */
const status = (code) => ({
  status_code: code,
  statusName: statuses.get(code),
  canConfirm: code === "N",
  canShip: code === "C",
  canCancel: code === "N" || code === "C",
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

/** The fields the service computes, set again on every write: texts next to codes, totals, the stamp, the defaults. */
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
    Object.assign(row, status(row.status_code));
    row.cafeName = cafe.name;
    row.countryName = countries.get(row.country_code) ?? null;
    row.orderMonth = row.orderDate?.slice(0, 7) ?? null;
    row.currency_code = "EUR";
    row.modifiedAt = now();
  },
  item(row, coffee) {
    row.coffeeName = coffee.name;
    row.unitPrice = Number(row.unitPrice ?? coffee.price);
    row.amount = round2(row.unitPrice * row.quantityKg);
    row.currency_code = "EUR";
    row.modifiedAt = now();
  },
};

/**
 * The four writable sets as of now: `seed/*.json` holds codes only, dated as of 29 Nov 2026; the
 * dates move to today and everything else is derived. Read at start and at every reset.
 */
function seed() {
  const days = Math.round((Date.parse(now().slice(0, 10)) - Date.UTC(2026, 10, 29)) / 86_400_000);
  const shift = (date) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
  const Coffees = read("seed/coffees.json");
  const Cafes = read("seed/cafes.json");
  const OrderItems = read("seed/items.json");
  const Orders = read("seed/orders.json");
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
const rowOf = async (mock, name, keys, req) => (await (await table(mock, name)).fetchEntries(keys, req))[0];
const rowsOf = async (mock, name, req) => (await table(mock, name)).getAllEntries(req, true);
const itemsOf = async (mock, orderID, req) => (await rowsOf(mock, "OrderItems", req)).filter((item) => item.order_ID === orderID);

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

/** The row an operation is called on, or a 404 when the set has none with these keys. */
async function existing(mock, name, keys, req) {
  const row = await rowOf(mock, name, keys, req);
  if (!row) fail(mock, 404, "NOT_FOUND", `There is no ${name}(${Object.values(keys).join(",")})`);
  return row;
}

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

/**
 * A row created over OData: what the caller did not send is null (the mock fills in "", 0 and
 * today), and the row gets its version token at once (the mock gives one only on the first update).
 */
function created(row, req) {
  const sent = req.requestContent.body ?? {};
  for (const name of Object.keys(row)) if (!(name in sent) && name !== "ID") row[name] = null;
  row["@odata.etag"] = `W/\\"${now()}\\"`;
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

module.exports = {
  seed, derive, regionCountry, status, now, round2, totalOf, rowOf, rowsOf, itemsOf, existing, odataError, fail, info,
  checkToken, created, writeRow,
};
