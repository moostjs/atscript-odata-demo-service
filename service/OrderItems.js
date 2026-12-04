// Order items, drafted with their order (Common.DraftNode): an item is added to an order's draft (POST
// Orders(ID=…,IsActiveEntity=false)/items), changed and deleted there, and saved with it. A draft item takes any value
// of the right type and gets the coffee's name and price and its amount as it can; the draft order's total follows
// its items. The rules of an item (the coffee, the stock, items locked once the order is confirmed) are checked when
// the order is saved (Orders.js); at most 20 items to an order is checked at once, as it also bounds the draft.
const { seed, derive, totalOf, rowOf, itemsOf, existing, fail, requireToken, created, deletes, draftStore, draftPath, tidy, dropMessages } =
  require("./lib");
const { checkInput } = require("./input");

/** An order's items, at most: this also keeps an order expanded with its items small. */
const MAX_ITEMS = 20;

/** The draft order's total follows its draft items. The draft keeps its version token: the service, not the caller,
 *  changed it. The draft's messages about the item go too. */
async function afterChange(mock, item, req) {
  const order = await rowOf(mock, "Orders", { ID: item.order_ID, IsActiveEntity: false }, req);
  if (!order) return;
  order.total = totalOf(await itemsOf(mock, item.order_ID, req, false));
  dropMessages(order, [`${draftPath(order.ID)}/items(ID=${item.ID},IsActiveEntity=false)`]);
}

async function deriveItem(mock, row, req) {
  const coffee = row.coffee_ID == null ? undefined : await rowOf(mock, "Coffees", { ID: row.coffee_ID }, req);
  derive.item(row, coffee);
}

module.exports = {
  getInitialDataSet: () => seed().OrderItems,

  ...draftStore(),

  /** A new item in an order's draft: the URL names its order. */
  async onBeforeAddEntry(keys, row, req) {
    if (row.IsActiveEntity) fail(this, 405, "405", "An item is added to its order's draft: Edit the order first");
    created(row, req, keys);
    row.order_ID = Number(keys.order_ID); // its order is the one in the URL, whatever the body says
    await checkInput(this, "OrderItems", row, req);
    const items = (await itemsOf(this, row.order_ID, req, false)).length;
    if (items >= MAX_ITEMS) fail(this, 400, "ORDER_FULL", `Order ${row.order_ID} has ${items} items, the most an order holds`);
    await deriveItem(this, row, req);
  },

  async onAfterAddEntry(_keys, row, req) {
    await afterChange(this, row, req);
    tidy(row);
  },

  async onBeforeUpdateEntry(keys, row, req) {
    if (row.IsActiveEntity) fail(this, 405, "405", "A saved item changes in its order's draft: Edit the order first");
    requireToken(this, row, req);
    await checkInput(this, "OrderItems", row, req, keys);
    row.order_ID = (await rowOf(this, "OrderItems", keys, req)).order_ID; // an item stays in its order
    await deriveItem(this, row, req);
  },

  async onAfterUpdateEntry(_keys, row, req) {
    await afterChange(this, row, req);
    tidy(row);
  },

  /** A DELETE of a draft item; the mock also removes items as it saves or discards their order's draft. */
  async removeEntry(keys, req) {
    const item = deletes(req, "OrderItems") && (await existing(this, "OrderItems", keys, req));
    if (item) requireToken(this, item, req); // a saved item is the guard's to refuse
    await this.base.removeEntry(keys, req);
    if (item) await afterChange(this, item, req);
  },

  /** draftPrepare on an item answers the item, as SAP CAP does. */
  async executeAction(_action, _data, keys, req) {
    const item = await existing(this, "OrderItems", keys, req);
    requireToken(this, item, req);
    const answer = structuredClone(item);
    tidy(answer);
    return answer;
  },
};
