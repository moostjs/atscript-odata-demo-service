// Orders: the café and the dates are checked on save, an order stays with the café that placed it (Core.Immutable,
// in checkInput), a shipped, delivered or cancelled order no longer changes, and the order's actions: confirm, ship
// (the beans leave the stock) and cancel.
const { seed, derive, status, now, rowOf, itemsOf, existing, fail, info, checkToken, created, writeRow } = require("./lib");
const { checkInput } = require("./input");

async function check(mock, row, req) {
  const cafe = await rowOf(mock, "Cafes", { ID: row.cafe_ID }, req);
  if (!cafe) fail(mock, 400, "NO_CAFE", `There is no café ${row.cafe_ID}`, "cafe_ID");
  if (row.deliveryDate && row.orderDate && row.deliveryDate < row.orderDate) {
    const date = new Date(row.orderDate).toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" });
    fail(mock, 400, "DELIVERY_BEFORE_ORDER", `Must be on or after the order date, ${date}`, "deliveryDate");
  }
  derive.order(row, cafe);
}

const isNow = (order) => `Order ${order.ID} is ${order.statusName.toLowerCase()}`;

module.exports = {
  getInitialDataSet: () => seed().Orders,

  async onBeforeAddEntry(_keys, row, req) {
    created(row, req);
    const cafe = await rowOf(this, "Cafes", { ID: row.cafe_ID }, req);
    row.country_code ??= cafe?.country_code;
    row.city ||= cafe?.city; // the café's, unless one is given
    row.orderDate ??= now().slice(0, 10);
    Object.assign(row, { status_code: "N", total: 0 });
    await checkInput(this, "Orders", row, req); // after the fill-ins: the café's country is the order's
    await check(this, row, req);
  },

  async onBeforeUpdateEntry(keys, row, req) {
    checkToken(this, row, req);
    await checkInput(this, "Orders", row, req, keys); // the status, the total and the café stay, whatever was sent
    const stored = await rowOf(this, "Orders", keys, req);
    if (!stored.canCancel) fail(this, 400, "ORDER_CLOSED", `${isNow(stored)} and can no longer change`);
    await check(this, row, req);
  },

  removeEntry() {
    fail(this, 405, "NOT_DELETABLE", "Orders are cancelled, not deleted");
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
