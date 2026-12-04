# Roastery OData service

The OData v4 service of the [Atscript OData](https://odata.atscript.dev) demo apps: the wholesale desk of a coffee
roaster, with coffees, cafés, orders and their items, five code lists and a few operations.

It is the open-source mock server [`@sap-ux/fe-mockserver-core`](https://www.npmjs.com/package/@sap-ux/fe-mockserver-core)
(Apache-2.0) serving one EDMX file, [`service/roastery.xml`](service/roastery.xml), with seed data, handlers for the
service's operations and rules, and a guard that admits the requests the apps send and caps what they cost. The data
is shared by every client and goes back to the seed every 30 minutes, with its dates moved to today.

## Run it

You need Node 22.12 or newer and pnpm 10 (`corepack enable` picks the version the repo pins).

```sh
pnpm install
pnpm start      # or: pnpm dev, which restarts when a file changes
```

Then open <http://localhost:4010/>, a page with sample requests, or the service's
<http://localhost:4010/odata/v4/roastery/$metadata>. If port 4010 is taken, set another: `PORT=4011 pnpm start`.

Both apps read the service's URL from `ODATA_URL`, in the shell or in their `.env.local`:

- [atscript-odata-demo-browser](https://github.com/moostjs/atscript-odata-demo-browser), where the page talks OData to
  the service: `ODATA_URL=http://localhost:4010/odata/v4/roastery pnpm dev`
- [atscript-odata-demo-moost](https://github.com/moostjs/atscript-odata-demo-moost), where a Moost server talks OData to
  it: `ODATA_URL=http://localhost:4010/odata/v4/roastery pnpm dev`

The service sends no CORS headers, so a page reaches it through a proxy on the page's own origin, as the browser app's
dev server does.

## What it serves

The service root is `/odata/v4/roastery/`. The four writable sets carry a version token (`@odata.etag`), and a write
with a stale `If-Match` is refused with 412. The service fills in the names next to codes, amounts, totals and
`modifiedAt` on every write. A field that always holds a value has a default (`DefaultValue` in the EDMX), which a
write that leaves it out or sends null gets: a new coffee is on sale, at roast 3, with no stock and no tasting notes,
and a new order ships to its café's city. An order stays with the café that placed it: `cafe_ID` is set on create only
(`Core.Immutable`), and an update keeps it, whatever it sends. The service speaks English: `sap-language` is accepted on
every read and ignored, as an SAP system falls back to its default language.

| Entity set   | Seed rows | Holds                                                                              | Navigations       |
| ------------ | --------: | ---------------------------------------------------------------------------------- | ----------------- |
| `Coffees`    |        36 | name, origin, region, process, roast, score, price and cost per kg, stock, on sale |                   |
| `Cafes`      |        24 | the customers: name, country, city, email                                          |                   |
| `Orders`     |        96 | a café's order: order and delivery dates, status, total, note                      | `items`, `cafe`   |
| `OrderItems` |       269 | kg of a coffee in an order, its unit price and amount                              | `order`, `coffee` |

`Coffees`, `Orders` and `OrderItems` also take `$apply` (`groupby`, `aggregate`, `filter`).

| Code list (read-only) | Rows | Value help of                                      |
| --------------------- | ---: | -------------------------------------------------- |
| `Countries`           |   24 | a coffee's origin, a café's and an order's country |
| `Regions`             |   30 | a coffee's region, narrowed to its origin          |
| `Processes`           |    4 | a coffee's process                                 |
| `OrderStatuses`       |    5 | an order's status                                  |
| `Currencies`          |    3 | the currency of prices and amounts                 |

| Operation                   | Kind             | Called on                | Does                                                      |
| --------------------------- | ---------------- | ------------------------ | --------------------------------------------------------- |
| `Roastery.retire(reason)`   | bound action     | a coffee                 | takes it off sale                                         |
| `Roastery.stockValue()`     | bound function   | a coffee                 | its stock at cost                                         |
| `Roastery.reprice(percent)` | bound action     | `Coffees`                | changes the price of every coffee on sale by −10 to +10 % |
| `Roastery.confirm`          | bound action     | a new order              | confirms it                                               |
| `Roastery.ship`             | bound action     | a confirmed order        | ships it: the beans leave the stock                       |
| `Roastery.cancel(reason)`   | bound action     | a new or confirmed order | cancels it                                                |
| `receiveBeans(coffee, kg)`  | unbound action   |                          | adds 1 to 500 kg to a coffee's stock                      |
| `bestsellers(weeks, count)` | unbound function |                          | the coffees ordered most in the last weeks                |

An order says which of its actions are available (`Core.OperationAvailable`, from `canConfirm`, `canShip` and
`canCancel`). A refusal is an OData error with a code, and the field it is about as its `target`:

| Set          | Rule                                                      | Refused with                |
| ------------ | --------------------------------------------------------- | --------------------------- |
| `Coffees`    | the price covers the cost per kg                          | 400 `PRICE_BELOW_COST`      |
| `Coffees`    | the region lies in the origin country                     | 400 `REGION_NOT_IN_ORIGIN`  |
| `Coffees`    | a coffee in an order is retired, not deleted              | 409 `COFFEE_ORDERED`        |
| `Cafes`      | a café with orders is not deleted                         | 409 `CAFE_HAS_ORDERS`       |
| `Orders`     | delivery is on or after the order date                    | 400 `DELIVERY_BEFORE_ORDER` |
| `Orders`     | a shipped, delivered or cancelled order no longer changes | 400 `ORDER_CLOSED`          |
| `Orders`     | an order is cancelled, not deleted                        | 405 `NOT_DELETABLE`         |
| `OrderItems` | no more kg than the stock holds                           | 400 `NOT_IN_STOCK`          |
| `OrderItems` | at most 20 items to an order                              | 400 `ORDER_FULL`            |
| `OrderItems` | items change only while their order is new                | 400 `ORDER_LOCKED`          |

Every write is also checked against the `$metadata` as SAP CAP checks it ([`service/input.js`](service/input.js)),
with CAP's codes and error shape: a field that always holds a value (`Nullable="false"`, no default) left out, null or
blank is 400 `ASSERT_MANDATORY`; a value of another type, over its `MaxLength` or beyond its `Precision` and `Scale` is
400 `ASSERT_DATA_TYPE`; several are one 400 `MULTIPLE_ERRORS` with each in `details`, on its field; a property the type
does not have is a 400 of its own. Computed fields, a key in a PATCH and an order's café are ignored, as CAP ignores
them.

The handlers are in [`service/`](service/): one file per set, `EntityContainer.js` for the unbound operations, and
`lib.js` for the seed and what they share.

## The guard

The mock is a development tool: it routes case-insensitively, stores whatever a write sends and runs any query it can
parse, whatever that costs. So [`guard.mjs`](guard.mjs) does not look for bad requests. It lets through the requests
the apps send, in one canonical form, and refuses the rest before the mock sees them:

- **One canonical URL:** no `.` or `..`, backslash, empty segment or trailing slash (but the service root's), and no
  `%25` (double encoding) or broken percent-encoding.
- **Allowlists read from the EDMX**, matched case-sensitively: the paths (sets, a row by its key, a set's own
  navigations, each operation on its own set), the methods each takes, the query options, and JSON bodies: an
  operation's parameters, each of its type and within its `MaxLength`. A row's values are the service's input check's
  (above); the guard refuses only what the mock acts on before it: a key in a new row, a navigation (a deep write) and
  an annotation such as `cafe@odata.bind`.
- **Caps on what a request costs:** the length of the query, how deep parentheses nest, lambdas, path segments,
  `$expand` levels, navigations, `$top` (on every list but a read of rows by their keys), `$search`, the functions an
  expression may call, and a strictly parsed `$batch` whose parts are each checked as a request.
- **Room:** each writable set holds a fixed number of rows until the next reset; a new row beyond that is a 507.
- **Rate limits** for each client (an IPv4 address, or an IPv6 /64): requests a second, request lines and writes a
  minute, and writes a minute for all clients together.

Every limit is in the three tables at the top of [`guard.mjs`](guard.mjs): `CAPS`, `ROWS` and `RATES`.
[`server.mjs`](server.mjs) puts a request through them in order, then hands it to the mock.

```sh
pnpm test
```

runs the regression suite, [`guard.test.mjs`](guard.test.mjs): it starts the service on a free port, checks that each
hostile request is refused within 200 ms, and that the requests the apps send still work.

## License

[MIT](LICENSE). The mock server it runs, [`@sap-ux/fe-mockserver-core`](https://www.npmjs.com/package/@sap-ux/fe-mockserver-core),
is Apache-2.0.

SAP, SAP S/4HANA, SAP Fiori, SAPUI5, SAP BTP and other SAP products and services mentioned herein, as well as their
respective logos, are trademarks or registered trademarks of SAP SE (or an SAP affiliate company) in Germany and other
countries. Atscript OData is an independent open-source project and is not affiliated with, sponsored or endorsed by
SAP SE.
