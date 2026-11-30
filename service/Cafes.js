// Cafés: the country's name on save, and a café with orders cannot be deleted.
const { seed, derive, rowOf, rowsOf, fail, checkToken, created } = require("./lib");

module.exports = {
  getInitialDataSet: () => seed().Cafes,

  onBeforeAddEntry(_keys, row, req) {
    created(row, req);
    derive.cafe(row);
  },

  onBeforeUpdateEntry(_keys, row, req) {
    checkToken(this, row, req);
    derive.cafe(row);
  },

  async removeEntry(keys, req) {
    const cafe = await rowOf(this, "Cafes", keys, req);
    const orders = (await rowsOf(this, "Orders", req)).filter((order) => order.cafe_ID === cafe?.ID).length;
    if (orders) fail(this, 409, "CAFE_HAS_ORDERS", `${cafe.name} has ${orders} orders and cannot be deleted`);
    return this.base.removeEntry(keys, req);
  },
};
