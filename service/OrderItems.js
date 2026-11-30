// Order items: the coffee's name and price on save, no more than the stock, at most 20 to an order,
// no changes once the order is confirmed, and the order's total follows its items.
const { seed, derive, round2, rowOf, rowsOf, fail, checkToken, created, writeRow } = require("./lib");

/** An order's items, at most: this also keeps an order expanded with its items small. */
const MAX_ITEMS = 20;

/** An order's items change only while it is new. */
async function openOrder(mock, ID, req) {
  const order = await rowOf(mock, "Orders", { ID }, req);
  if (!order) fail(mock, 400, "NO_ORDER", `There is no order ${ID}`, "order_ID");
  const state = order.statusName.toLowerCase();
  if (!order.canConfirm) fail(mock, 400, "ORDER_LOCKED", `Order ${ID} is ${state}; its items are locked`);
}

async function check(mock, row, req) {
  await openOrder(mock, row.order_ID, req);
  const coffee = await rowOf(mock, "Coffees", { ID: row.coffee_ID }, req);
  if (!coffee) fail(mock, 400, "NO_COFFEE", `There is no coffee ${row.coffee_ID}`, "coffee_ID");
  if (!(row.quantityKg >= 1)) fail(mock, 400, "NO_QUANTITY", "Order at least 1 kg", "quantityKg");
  if (row.quantityKg > coffee.stockKg) {
    fail(mock, 400, "NOT_IN_STOCK", `Only ${coffee.stockKg} kg of ${coffee.name} in stock`, "quantityKg");
  }
  derive.item(row, coffee);
}

/** The order's total is the sum of its items, so the order's version token changes with them. */
async function retotal(mock, ID, req) {
  const items = (await rowsOf(mock, "OrderItems", req)).filter((item) => item.order_ID === ID);
  await writeRow(mock, "Orders", { ID }, { total: round2(items.reduce((sum, item) => sum + item.amount, 0)) }, req);
}

function afterWrite(_keys, row, req) {
  return retotal(this, row.order_ID, req);
}

module.exports = {
  getInitialDataSet: () => seed().OrderItems,

  async onBeforeAddEntry(_keys, row, req) {
    created(row, req);
    await check(this, row, req);
    const items = (await rowsOf(this, "OrderItems", req)).filter((item) => item.order_ID === row.order_ID).length;
    if (items >= MAX_ITEMS) fail(this, 400, "ORDER_FULL", `Order ${row.order_ID} has ${items} items, the most an order holds`);
  },

  async onBeforeUpdateEntry(keys, row, req) {
    checkToken(this, row, req);
    row.order_ID = (await rowOf(this, "OrderItems", keys, req)).order_ID; // an item stays in its order
    await check(this, row, req);
  },

  onAfterAddEntry: afterWrite,
  onAfterUpdateEntry: afterWrite,

  async removeEntry(keys, req) {
    const item = await rowOf(this, "OrderItems", keys, req);
    if (!item) return;
    await openOrder(this, item.order_ID, req);
    await this.base.removeEntry(keys, req);
    await retotal(this, item.order_ID, req);
  },
};
