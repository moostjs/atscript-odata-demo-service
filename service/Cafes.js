// Cafés: the country's name on save, and a café with orders cannot be deleted.
const { seed, derive, rowOf, rowsOf, fail, checkToken, created, search } = require("./lib");
const { checkInput } = require("./input");

module.exports = {
  getInitialDataSet: () => seed().Cafes,

  ...search,

  async onBeforeAddEntry(_keys, row, req) {
    created(row, req);
    await checkInput(this, "Cafes", row, req);
    derive.cafe(row);
  },

  async onBeforeUpdateEntry(keys, row, req) {
    checkToken(this, row, req);
    await checkInput(this, "Cafes", row, req, keys);
    derive.cafe(row);
  },

  async removeEntry(keys, req) {
    const cafe = await rowOf(this, "Cafes", keys, req);
    const orders = (await rowsOf(this, "Orders", req)).filter((order) => order.cafe_ID === cafe?.ID).length;
    if (orders) fail(this, 409, "CAFE_HAS_ORDERS", `${cafe.name} has ${orders} orders and cannot be deleted`);
    return this.base.removeEntry(keys, req);
  },
};
