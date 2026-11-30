// The unbound operations: receiveBeans (an action import) and bestsellers (a function import).
const { rowOf, rowsOf, fail, info, writeRow } = require("./lib");

module.exports = {
  async executeAction(action, data, _keys, req) {
    switch (action.name) {
      case "receiveBeans": {
        const kg = Number(data.kg);
        if (!(Number.isInteger(kg) && kg >= 1 && kg <= 500)) {
          fail(this, 400, "KG_OUT_OF_RANGE", "Receive 1 to 500 kg", "kg");
        }
        const coffee = await rowOf(this, "Coffees", { ID: Number(data.coffee) }, req);
        if (!coffee) fail(this, 404, "NO_COFFEE", `There is no coffee ${data.coffee}`, "coffee");
        info(req, "RECEIVED", `${kg} kg of ${coffee.name} received`);
        return writeRow(this, "Coffees", { ID: coffee.ID }, { stockKg: coffee.stockKg + kg }, req);
      }
      case "bestsellers": {
        // The coffees with the most kg ordered in the last `weeks` weeks, cancelled orders left out.
        const weeks = Math.min(52, Math.max(1, Number(data.weeks) || 12));
        const count = Math.min(10, Math.max(1, Number(data.count) || 5));
        const since = new Date(Date.now() - weeks * 7 * 86_400_000).toISOString().slice(0, 10);
        const orders = await rowsOf(this, "Orders", req);
        const counted = new Set(orders.filter((o) => o.status_code !== "X" && o.orderDate >= since).map((o) => o.ID));
        const kg = new Map();
        for (const item of await rowsOf(this, "OrderItems", req)) {
          if (counted.has(item.order_ID)) kg.set(item.coffee_ID, (kg.get(item.coffee_ID) ?? 0) + item.quantityKg);
        }
        const top = [...kg].sort((a, b) => b[1] - a[1]).slice(0, count);
        return Promise.all(top.map(([ID]) => rowOf(this, "Coffees", { ID }, req)));
      }
    }
  },
};
