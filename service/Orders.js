// Orders, which change in drafts (Common.DraftRoot): fe-mockserver runs the draft's steps, and this file adds what
// SAP CAP adds. Edit needs the order's version token and refuses a closed order; a draft takes any value of the right
// type; Save checks the whole order and its items, as a direct write was checked before: a value missing, the café,
// the dates, a closed order, and the items' rules (NO_COFFEE, NOT_IN_STOCK, items locked once the order is confirmed).
// Its refusals target the fields as SAP CAP's do, from the action's binding parameter (`in/deliveryDate`,
// `in/items(ID=…,IsActiveEntity=false)/quantityKg`), and stay in the draft's DraftMessages until it changes.
// An order stays with the café that placed it (Core.Immutable, in checkInput), and its actions run on the saved
// order: confirm, ship (the beans leave the stock) and cancel.
const {
  seed, derive, status, now, totalOf, rowOf, itemsOf, existing, odataError, fail, info, checkToken, requireToken,
  created, writeRow, deletes, draftStore, draftPath, tidy, keepMessages, dropMessages, draftSet, search,
} = require("./lib");
const { checkInput, missingIn, mandatory } = require("./input");

const isNow = (order) => `Order ${order.ID} is ${order.statusName.toLowerCase()}`;

/** What the service fills in from the café: its name, and the ship-to country and city when the order has none. */
async function fillIn(mock, row, req, fromCafe) {
  const cafe = row.cafe_ID == null ? undefined : await rowOf(mock, "Cafes", { ID: row.cafe_ID }, req);
  if (cafe && fromCafe) {
    row.country_code ??= cafe.country_code;
    row.city ||= cafe.city; // the café's, unless one is given
  }
  derive.order(row, cafe);
}

// ── Save ───────────────────────────────────────────────────────────────────────────────────────

const ITEM_FIELDS = ["coffee_ID", "quantityKg", "unitPrice"];
/** Whether a draft item is new or changed against the saved items. */
const changed = (item, saved) => {
  const was = saved.find((one) => one.ID === item.ID);
  return !was || ITEM_FIELDS.some((field) => was[field] !== item[field]);
};

/**
 * What stops a draft from being saved, as SAP CAP finds it: first a value missing (its input check), then the
 * service's rules (its handlers), each with its field as the target. An item's rules hold for the items the draft
 * adds or changes, as they did on a direct write.
 */
async function saveErrors(mock, draft, items, saved, req) {
  const itemPath = (item) => `in/items(ID=${item.ID},IsActiveEntity=false)`;
  const missing = [
    ...missingIn("Orders", draft).map((name) => mandatory(`in/${name}`)),
    ...items.flatMap((item) => missingIn("OrderItems", item).map((name) => mandatory(`${itemPath(item)}/${name}`))),
  ];
  if (missing.length) return missing;

  const errors = [];
  const error = (code, message, target) => errors.push(odataError(code, message, target));
  if (saved && !saved.canCancel) error("ORDER_CLOSED", `${isNow(saved)} and can no longer change`);
  if (!(await rowOf(mock, "Cafes", { ID: draft.cafe_ID }, req))) error("NO_CAFE", `There is no café ${draft.cafe_ID}`, "in/cafe_ID");
  if (draft.deliveryDate && draft.orderDate && draft.deliveryDate < draft.orderDate) {
    const date = new Date(draft.orderDate).toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" });
    error("DELIVERY_BEFORE_ORDER", `Must be on or after the order date, ${date}`, "in/deliveryDate");
  }
  const savedItems = saved ? await itemsOf(mock, draft.ID, req) : [];
  const changes = items.filter((item) => changed(item, savedItems));
  const removed = savedItems.some((item) => !items.some((one) => one.ID === item.ID));
  if (saved && saved.status_code !== "N" && (changes.length || removed)) {
    const on = changes[0] && `${itemPath(changes[0])}/quantityKg`;
    error("ORDER_LOCKED", `${isNow(saved)}; its items are locked`, on);
  }
  for (const item of changes) {
    const coffee = await rowOf(mock, "Coffees", { ID: item.coffee_ID }, req);
    const at = (field) => `${itemPath(item)}/${field}`;
    if (!coffee) error("NO_COFFEE", `There is no coffee ${item.coffee_ID}`, at("coffee_ID"));
    else if (!(item.quantityKg >= 1)) error("NO_QUANTITY", "Order at least 1 kg", at("quantityKg"));
    else if (item.quantityKg > coffee.stockKg) {
      error("NOT_IN_STOCK", `Only ${coffee.stockKg} kg of ${coffee.name} in stock`, at("quantityKg"));
    }
    if (item.unitPrice < 0) error("NEGATIVE_PRICE", "The price can't be below 0", at("unitPrice"));
  }
  return errors;
}

/** Edit: a draft of a saved order that may still change, with the order's version token. A draft that exists already
 *  is a 409 when the caller keeps changes (PreserveChanges), else it is replaced, as SAP CAP replaces one once its lock
 *  has run out: the service has no users, so it locks nothing. */
async function edit(mock, data, keys, req) {
  const order = await existing(mock, "Orders", keys, req);
  requireToken(mock, order, req);
  if (!order.canCancel) fail(mock, 400, "ORDER_CLOSED", `${isNow(order)} and can no longer change`);
  if (!order.HasDraftEntity) return;
  if (data.PreserveChanges) fail(mock, 409, "DRAFT_ALREADY_EXISTS", "A draft for this entity already exists");
  await (await draftSet(mock, "Orders")).draftDiscard({ ID: order.ID, IsActiveEntity: false }, req.tenantId, req);
}

/** Save: checks the draft, then readies it for the mock to copy over the saved order. */
async function activate(mock, keys, req) {
  const draft = await existing(mock, "Orders", keys, req);
  requireToken(mock, draft, req);
  const saved = draft.HasActiveEntity ? await rowOf(mock, "Orders", { ID: draft.ID }, req) : undefined;
  await fillIn(mock, draft, req, !saved); // a new order's ship-to country and city, from its café
  const items = await itemsOf(mock, draft.ID, req, false);
  const errors = await saveErrors(mock, draft, items, saved, req);
  if (errors.length) {
    keepMessages(draft, errors);
    const error = errors.length === 1 ? errors[0] : odataError("MULTIPLE_ERRORS", "Multiple errors occurred, see details below.", "in", errors);
    mock.throwError(error.message, 400, { error });
  }
  // The saved order's status stands: an action may have changed it since the draft was made.
  draft.status_code = saved?.status_code ?? "N";
  for (const item of items) derive.item(item, await rowOf(mock, "Coffees", { ID: item.coffee_ID }, req));
  draft.total = totalOf(items);
  draft.DraftMessages = [];
  await fillIn(mock, draft, req, false); // its status's name and its stamp
  req.newOrder = !saved;
}

module.exports = {
  getInitialDataSet: () => seed().Orders,

  ...search,

  // a saved order's actions follow its status; a draft's are off
  ...draftStore((row) => Object.assign(row, status(row.status_code, row.IsActiveEntity))),

  /** A new order's draft (POST Orders): today's date, status New, and what was sent, if of the right type. */
  async onBeforeAddEntry(keys, row, req) {
    if (row.IsActiveEntity) fail(this, 405, "405", "An order is created as a draft, then saved");
    created(row, req, keys);
    Object.assign(row, { status_code: "N", total: 0 });
    row.orderDate ??= now().slice(0, 10);
    await checkInput(this, "Orders", row, req);
    await fillIn(this, row, req, true);
  },

  onAfterAddEntry(_keys, row) {
    tidy(row);
  },

  /** A change to a draft: of the right type, and the computed fields follow. */
  async onBeforeUpdateEntry(keys, row, req) {
    if (row.IsActiveEntity) fail(this, 405, "405", "A saved order changes in its draft: Edit it first");
    requireToken(this, row, req);
    await checkInput(this, "Orders", row, req, keys); // the status, the total and a saved order's café stay
    const sent = Object.keys(req.requestContent.body ?? {});
    await fillIn(this, row, req, sent.includes("cafe_ID") && !row.HasActiveEntity); // a new order's café, picked
    dropMessages(row, sent.map((field) => `${draftPath(row.ID)}/${field}`));
  },

  onAfterUpdateEntry(_keys, row) {
    tidy(row);
  },

  /** Discard deletes a draft (DELETE on its key); a saved order is cancelled, not deleted. */
  async removeEntry(keys, req) {
    if (deletes(req, "Orders")) {
      const order = await existing(this, "Orders", keys, req);
      if (order.IsActiveEntity) fail(this, 405, "NOT_DELETABLE", "Orders are cancelled, not deleted");
      requireToken(this, order, req);
    }
    return this.base.removeEntry(keys, req);
  },

  async onBeforeAction(action, data, keys, req) {
    if (action.name === "draftEdit") await edit(this, data, keys, req);
    if (action.name === "draftPrepare") requireToken(this, await existing(this, "Orders", keys, req), req);
    if (action.name === "draftActivate") await activate(this, keys, req);
    return data;
  },

  /** An action answers its order as a read does; Edit and a new order's Save answer 201 with its place, as SAP CAP
   *  does. */
  async onAfterAction(action, _data, keys, response, req) {
    const result = structuredClone(await response); // the stored row itself, from writeRow
    tidy(result, req.expandProperties);
    const saved = action.name === "draftActivate";
    if (action.name === "draftEdit" || (saved && req.newOrder)) req.statusCode = 201;
    if (action.name === "draftEdit" || saved) req.addResponseHeader("Location", `../Orders(ID=${keys.ID},IsActiveEntity=${saved})`);
    return result;
  },

  async executeAction(action, data, keys, req) {
    const order = await existing(this, "Orders", keys, req);
    checkToken(this, order, req);
    const items = await itemsOf(this, order.ID, req);
    switch (action.name) {
      case "confirm":
        if (!order.canConfirm) fail(this, 400, "NOT_NEW", `${isNow(order)}; only a new order is confirmed`);
        if (!items.length) fail(this, 400, "NO_ITEMS", `Add an item before you confirm order ${order.ID}`);
        info(req, "CONFIRMED", `Order ${order.ID} confirmed`);
        return writeRow(this, "Orders", keys, status("C"), req);
      case "ship": {
        if (!order.canShip) fail(this, 400, "NOT_CONFIRMED", `${isNow(order)}; only a confirmed order is shipped`);
        const kg = new Map();
        for (const item of items) kg.set(item.coffee_ID, (kg.get(item.coffee_ID) ?? 0) + item.quantityKg);
        const coffees = await Promise.all([...kg.keys()].map((ID) => rowOf(this, "Coffees", { ID }, req)));
        for (const { ID, name, stockKg } of coffees) {
          const short = `Order ${order.ID}: ${kg.get(ID)} kg of ${name} needed, ${stockKg} kg in stock`;
          if (stockKg < kg.get(ID)) fail(this, 400, "OUT_OF_STOCK", short);
        }
        for (const { ID, stockKg } of coffees) {
          await writeRow(this, "Coffees", { ID }, { stockKg: stockKg - kg.get(ID) }, req);
        }
        info(req, "SHIPPED", `Order ${order.ID} shipped`);
        return writeRow(this, "Orders", keys, status("S"), req);
      }
      case "cancel": {
        if (!order.canCancel) fail(this, 400, "NOT_OPEN", `${isNow(order)} and cannot be cancelled`);
        info(req, "CANCELLED", `Order ${order.ID} cancelled`);
        const note = data.reason ? { note: `Cancelled: ${data.reason}` } : {};
        return writeRow(this, "Orders", keys, { ...status("X"), ...note }, req);
      }
    }
  },
};
