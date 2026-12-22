// Coffees: the price must cover the cost, the region lies in the origin, an ordered coffee is retired rather
// than deleted, and the coffee's operations: retire (bound action), stockValue (bound function), reprice (on the set).
const { seed, derive, regionCountry, round2, rowOf, rowsOf, existing, fail, info, checkToken, created, writeRow, search } =
  require("./lib");
const { checkInput } = require("./input");

function check(mock, row) {
  derive.coffee(row);
  const message = `Price must cover the cost per kg (${row.costPrice?.toFixed(2)} EUR)`;
  if (row.price < row.costPrice) fail(mock, 400, "PRICE_BELOW_COST", message, "price");
  if (row.region_code && regionCountry.get(row.region_code) !== row.origin_code) {
    const where = `${row.regionName ?? row.region_code} is not a region of ${row.originName ?? "the origin"}`;
    fail(mock, 400, "REGION_NOT_IN_ORIGIN", where, "region_code");
  }
}

module.exports = {
  getInitialDataSet: () => seed().Coffees,

  ...search,

  async onBeforeAddEntry(_keys, row, req) {
    created(row, req);
    await checkInput(this, "Coffees", row, req);
    check(this, row);
  },

  async onBeforeUpdateEntry(keys, row, req) {
    checkToken(this, row, req);
    await checkInput(this, "Coffees", row, req, keys);
    check(this, row);
  },

  async removeEntry(keys, req) {
    const coffee = await rowOf(this, "Coffees", keys, req);
    const items = (await rowsOf(this, "OrderItems", req)).filter((item) => item.coffee_ID === coffee?.ID);
    const orders = new Set(items.map((item) => item.order_ID)).size;
    if (orders) fail(this, 409, "COFFEE_ORDERED", `${coffee.name} is in ${orders} orders; retire it instead`);
    return this.base.removeEntry(keys, req);
  },

  async executeAction(action, data, keys, req) {
    switch (action.name) {
      case "retire": {
        const coffee = await existing(this, "Coffees", keys, req);
        checkToken(this, coffee, req);
        if (!coffee.active) fail(this, 400, "OFF_SALE", `${coffee.name} is already off sale`, "_it/active");
        info(req, "RETIRED", `${coffee.name} is off sale${data.reason ? `: ${data.reason}` : ""}`);
        return writeRow(this, "Coffees", keys, { active: false }, req);
      }
      case "stockValue": {
        const coffee = await existing(this, "Coffees", keys, req);
        const value = round2(coffee.stockKg * coffee.costPrice);
        info(req, "STOCK_VALUE", `${coffee.stockKg} kg of ${coffee.name} in stock, ${value.toFixed(2)} EUR at cost`);
        return { value }; // a primitive result goes back as { value }: the mock spreads whatever it gets
      }
      case "reprice": {
        const percent = Number(data.percent);
        if (!(percent >= -10 && percent <= 10 && percent !== 0)) {
          fail(this, 400, "PERCENT_OUT_OF_RANGE", "Change prices by −10 to +10 %, not by 0", "percent");
        }
        const onSale = (await rowsOf(this, "Coffees", req)).filter((coffee) => coffee.active);
        const prices = onSale.map(({ price }) => round2(price * (1 + percent / 100)));
        // Every new price must cover the cost, checked before any is written: a refusal changes none.
        const short = onSale.find(({ costPrice }, i) => prices[i] < costPrice);
        if (short) {
          const message = `The price of ${short.name} must cover the cost per kg (${short.costPrice.toFixed(2)} EUR)`;
          fail(this, 400, "PRICE_BELOW_COST", message, "percent");
        }
        for (const [i, { ID }] of onSale.entries()) await writeRow(this, "Coffees", { ID }, { price: prices[i] }, req);
        info(req, "REPRICED", `${onSale.length} prices changed by ${percent > 0 ? "+" : ""}${percent} %`);
        return { value: onSale.length };
      }
    }
  },
};
