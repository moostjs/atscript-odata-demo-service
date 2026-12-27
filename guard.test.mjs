// Regression tests for the guard (guard.mjs) and the server around it: `pnpm test`.
// Starts the service on a free port. Every hostile request must be refused before the mock sees it,
// each within 200 ms, a write its $metadata does not allow is refused as SAP CAP refuses it
// (service/input.js), the drafts of Orders and OrderItems behave as SAP CAP's do (service/Orders.js),
// and the requests the apps send must still work.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { RateLimiter, RateLimitStoreMemory } from "@aooth/auth";

import { CAPS, RATE_STORE, RATES, ROWS, batchRequests } from "./guard.mjs";
import { LOG, lineLogger } from "./log.mjs";
import { addressList, clientOf } from "./visitor.mjs";

const TOKEN = "test-token";
const MEMORY_PROBE = 'data:text/javascript,process.on("message",()=>{gc();gc();process.send(process.memoryUsage().heapUsed)})';
const R = "/odata/v4/roastery/";
const q = encodeURIComponent;
const JSON_TYPE = { "content-type": "application/json" };
const BATCH_TYPE = { "content-type": "multipart/mixed; boundary=batch_t" };
let port;
let child;
let visitor = 0;

/** Starts the service on a free port, with `env` on top of the tests' own. */
async function start(env = {}) {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  // MEMORY_PROBE answers a message with the memory in use after a full GC, for the memory test.
  const service = spawn(process.execPath, ["--expose-gc", "--import", MEMORY_PROBE, "server.mjs"], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    env: { ...process.env, PORT: String(port), RESET_TOKEN: TOKEN, RESET_MINUTES: "45", TRUSTED_CLIENTS: "", ...env },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let errors = ""; // the mock's parser logs what it cannot parse: shown only if the service exits
  service.stderr.on("data", (data) => (errors = (errors + data).slice(-4000)));
  await new Promise((resolve, reject) => {
    service.stdout.on("data", (data) => String(data).includes("Roastery service on") && resolve());
    service.on("exit", (code) => reject(new Error(`the service exited with ${code}:\n${errors}`)));
  });
  return { service, port };
}

before(async () => {
  ({ service: child, port } = await start());
  await send("GET", R + "$metadata"); // warm up, so the first timed answer is not the first one
});
after(() => child.kill());

/** A new visitor's address, so each request has rate limits of its own. */
const newVisitor = () => `10.${(++visitor >> 16) & 255}.${(visitor >> 8) & 255}.${visitor & 255}`;

/** Sends a request with its path exactly as given, as a new visitor unless `ip` says who (null: no
 *  X-Forwarded-For), to the service on `to`. */
function send(method, path, { headers = {}, body, to = port } = {}, ip = newVisitor()) {
  const length = body === undefined ? {} : { "content-length": Buffer.byteLength(body) };
  const forwarded = ip === null ? {} : { "x-forwarded-for": ip };
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const options = { host: "127.0.0.1", port: to, method, path, headers: { ...forwarded, ...length, ...headers } };
    const req = request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, headers: res.headers, text, ms: performance.now() - started });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
const json = async (method, path, body, headers = {}) => {
  const res = await send(method, R + path, { headers: { ...JSON_TYPE, ...headers }, body: body && JSON.stringify(body) });
  return { ...res, data: res.text ? JSON.parse(res.text) : undefined };
};
/** A $batch that sends its headers and stalls in its body, as `ip` (null: no X-Forwarded-For). It
 *  resolves once the service admits it (100 Continue, with `expect`) or answers. */
const stall = ({ expect = true, ip = newVisitor(), to = port } = {}) =>
  new Promise((resolve, reject) => {
    const socket = connect(to, "127.0.0.1");
    socket.on("error", reject);
    socket.once("data", (data) => resolve({ socket, answer: String(data) }));
    const forwarded = ip === null ? "" : `X-Forwarded-For: ${ip}\r\n`;
    socket.write(
      `POST ${R}$batch HTTP/1.1\r\nHost: x\r\n${forwarded}Content-Type: ${BATCH_TYPE["content-type"]}\r\n` +
        `Content-Length: 1000\r\n${expect ? "Expect: 100-continue\r\n" : ""}\r\n`,
    );
  });
/** The service's JSON 503 and 429, as their raw answers start. */
const BUSY = /^HTTP\/1\.1 503 [^]*application\/json/;
const TOO_MANY = /^HTTP\/1\.1 429 [^]*application\/json/;

/** A $batch body as the clients write it. An item is [method, target, body?, headers?]; an array of items is a changeset. */
function batchBody(items) {
  const part = ([method, target, body = "", headers = {}], contentId = "") => {
    const head = { Accept: "application/json", ...(body && JSON_TYPE), ...headers };
    const lines = Object.entries(head).map(([name, value]) => `${name}: ${value}\r\n`);
    return `Content-Type: application/http\r\n${contentId}\r\n${method} ${target} HTTP/1.1\r\n${lines.join("")}\r\n${body}\r\n`;
  };
  let text = "";
  for (const item of items) {
    text += "--batch_t\r\n";
    if (!Array.isArray(item[0])) text += part(item);
    else {
      text += "Content-Type: multipart/mixed; boundary=changeset_t\r\n\r\n";
      text += item.map((one, i) => `--changeset_t\r\n${part(one, `Content-ID: ${i + 1}\r\n`)}`).join("");
      text += "--changeset_t--\r\n\r\n";
    }
  }
  return `${text}--batch_t--\r\n`;
}
const batch = (body) => send("POST", R + "$batch", { headers: BATCH_TYPE, body });
/** The status codes of a $batch answer's parts. */
const partStatuses = (text) => [...text.matchAll(/^HTTP\/1\.1 (\d{3})/gm)].map((m) => Number(m[1]));

/** The overview's reads, as the clients write them. */
const month = new Date(Date.now() - 150 * 86_400_000).toISOString().slice(0, 7);
const OVERVIEW = [
  "Orders?$apply=groupby((status_code,statusName),aggregate($count as orders))",
  `Orders?$apply=filter(status_code ne 'X' and orderMonth ge '${month}')/groupby((orderMonth,currency_code),aggregate(total with sum as revenue))`,
  "Coffees?$apply=filter(active eq true)/groupby((origin_code,originName),aggregate(stockKg with sum as kg))",
].map(encodeURI);
/** The Sold column's read: the kg sold of 40 coffees, an or-chain of 40 literals. */
const SOLD_IDS = Array.from({ length: 40 }, (_, i) => `coffee_ID eq ${i + 1}`).join(" or ");
const SOLD = `OrderItems?$apply=${q(`filter(${SOLD_IDS})/groupby((coffee_ID),aggregate(quantityKg with sum as kg))`)}`;

// ── Hostile requests: each refused, fast ───────────────────────────────────────────────────────────

const get = (path, status) => ["GET", R + path, {}, status];
const post = (path, body, status, headers = {}) => ["POST", R + path, { headers: { ...JSON_TYPE, ...headers }, body }, status];
const write = (method, path, body, status) => [method, R + path, { headers: JSON_TYPE, body }, status];
const parts = (items, status, path = "$batch") => {
  const body = typeof items === "string" ? items : batchBody(items);
  return ["POST", R + path, { headers: BATCH_TYPE, body }, status];
};
const one = batchBody([["GET", "Currencies"]]);
const deepPath = `items${"/order/items".repeat(9)}/ID eq 1`;
const deepExpand = `${"items($expand=order(".repeat(12)}$select=ID${"))".repeat(12)}`;
const nestedChangesets =
  "--batch_t\r\nContent-Type: multipart/mixed; boundary=cs1\r\n\r\n--cs1\r\nContent-Type: multipart/mixed; boundary=cs2\r\n\r\n" +
  "--cs2\r\nContent-Type: application/http\r\n\r\nGET Currencies HTTP/1.1\r\n\r\n\r\n--cs2--\r\n\r\n--cs1--\r\n\r\n--batch_t--\r\n";

const HOSTILE = {
  // 1. Nested lambdas, long navigation paths and costly functions
  "nested any() in $filter": get(`Orders?$filter=${q("items/any(i:i/order/items/any(j:j/order/items/any(k:k/ID eq 1)))")}`, 400),
  "two any() in one request": get(`Orders?$filter=${q("items/any(i:i/ID eq 1) or items/any(j:j/ID eq 2)")}`, 400),
  "a 20-segment navigation path in $filter": get(`Orders?$filter=${q(deepPath)}`, 400),
  "a 3-segment path in $orderby": get(`OrderItems?$orderby=${q("order/cafe/name")}`, 400),
  "matchesPattern() (a client's RegExp)": get(`Coffees?$filter=${q("matchesPattern(name,'^(a+)+$')")}`, 400),
  "concat() in $apply": get(`OrderItems?$apply=${q("concat(identity,identity)")}`, 400),
  "$apply on a set without it": get(`Cafes?$apply=${q("groupby((city))")}`, 400),
  "parentheses 9 deep": get(`Coffees?$filter=${q(`${"(".repeat(9)}ID eq 1${")".repeat(9)}`)}`, 400),
  "unbalanced parentheses": get(`Coffees?$filter=${q("(ID eq 1")}`, 400),
  "6 navigations": get(`Orders?$expand=items,cafe&$filter=${q("cafe/ID eq 1 and cafe/ID eq 2 and cafe/ID eq 3 and cafe/ID eq 4")}`, 400),
  // 2. $batch path variants and malformed bodies
  "$Batch": parts(one, 404, "$Batch"),
  "$BATCH": parts(one, 404, "$BATCH"),
  "$batch/": parts(one, 400, "$batch/"),
  "2,000 parts": parts(Array.from({ length: 2000 }, () => ["GET", "Currencies"]), 400),
  "a part line without HTTP/1.1": parts(one.replace(" HTTP/1.1", ""), 400),
  "a part with an absolute URL": parts([["GET", "/odata/v4/roastery/Currencies"]], 400),
  "a part with another host": parts([["GET", "http://elsewhere/Currencies"]], 400),
  "a part with X-HTTP-Method": parts([[["POST", "Coffees", "{}", { "X-HTTP-Method": "DELETE" }]]], 400),
  "a part that deletes a whole set": parts([[["DELETE", "Coffees"]]], 405),
  "a part with a body of two lines": parts([[["PATCH", "Cafes(1)", '{"city":"x"}\r\n{"name":"y"}']]], 400),
  "a GET part with a body": parts([["GET", "Currencies", "{}"]], 400),
  "a part with a %2524 option": parts([["GET", "Orders?$expand=items(%2524expand=order)"]], 400),
  "a changeset in a changeset": parts(nestedChangesets, 400),
  "a line that only starts with the boundary": parts(one.replace("--batch_t--", "--batch_tX\r\n--batch_t--"), 400),
  "text before the first boundary": parts(`GET Coffees HTTP/1.1\r\n${one}`, 400),
  "navigations over 5 across parts": parts([1, 2, 3].map(() => ["GET", "Orders?$expand=items,cafe"]), 400),
  "a $batch that is JSON": write("POST", "$batch", '{"requests":[]}', 415),
  // 3. Double encoding and $expand depth
  "%2524expand": get("Orders(1001)?$expand=items(%2524expand=order)", 400),
  "%25 anywhere": get("Coffees?$filter=name%20eq%20'50%2525'", 400),
  "broken percent-encoding": get("Coffees?$filter=%zz", 400),
  "bytes that are no UTF-8": get("Coffees?$top=1&$filter=name%20eq%20'%FF%FF'", 400),
  "bytes that are no UTF-8 in $search": get("Coffees?$top=1&$search=%C3", 400),
  "a part with bytes that are no UTF-8": parts([["GET", "Coffees?$top=1&$filter=name%20eq%20'%FF%FF'"]], 400),
  "$expand 3 levels": get(`Orders?$expand=${q("items($expand=order($expand=items))")}`, 400),
  "$expand 12 levels": get(`Orders?$expand=${q(deepExpand)}`, 400),
  // 4. Reset path variants and tokens
  "$metadata/reload/": ["POST", R + "$metadata/reload/", { headers: { "x-reset-token": TOKEN } }, 400],
  "$Metadata/Reload": ["POST", R + "$Metadata/Reload", { headers: { "x-reset-token": TOKEN } }, 404],
  "reload without the token": ["POST", R + "$metadata/reload", {}, 404],
  "reload with a wrong token": ["POST", R + "$metadata/reload", { headers: { "x-reset-token": "guess" } }, 404],
  "reload in a $batch": parts([[["POST", "$metadata/reload", "{}"]]], 404),
  // Methods, headers and bodies
  "X-HTTP-Method on a POST": post("Coffees", "{}", 400, { "x-http-method": "DELETE" }),
  "X-HTTP-Method-Override on a POST": post("Coffees", "{}", 400, { "x-http-method-override": "DELETE" }),
  "a GET with a broken JSON body": write("GET", "Coffees", "{broken", 400),
  "a DELETE with a body": write("DELETE", "Cafes(1)", "{}", 400),
  "DELETE on a whole set": ["DELETE", R + "Coffees", {}, 405],
  "DELETE of an order": ["DELETE", R + "Orders(ID=1001,IsActiveEntity=true)", {}, 405],
  "POST to a code list": post("Countries", '{"code":"XX"}', 405),
  "PATCH of a code list row": write("PATCH", "Countries('CO')", '{"name":"X"}', 405),
  "PUT": write("PUT", "Cafes(1)", "{}", 405),
  // a row's values are the service's input check's (below); these the mock acts on before it
  "a key in a new row": post("Cafes", '{"ID":1,"name":"x","country_code":"CH"}', 400),
  "a part with a key in a new row": parts([[["POST", "Cafes", '{"ID":null,"name":"x","country_code":"CH"}']]], 400),
  "a navigation in a row (a deep write)": post("Orders", '{"cafe_ID":1,"items":[{"coffee_ID":3,"quantityKg":1}]}', 400),
  "an @odata.bind in a row": write("PATCH", "Orders(ID=1079,IsActiveEntity=false)", '{"cafe@odata.bind":"Cafes(2)"}', 400),
  "an instance annotation in a row": post("Cafes", '{"name":"x","country_code":"CH","@odata.etag":"W/\\"x\\""}', 400),
  "an object for an action's string": post("Orders(ID=1079,IsActiveEntity=true)/Roastery.cancel", '{"reason":{"a":1}}', 400),
  "a string for an action's integer": post("receiveBeans", '{"coffee":"3","kg":10}', 400),
  "an array body": post("Cafes", "[]", 400),
  "broken JSON": post("Cafes", '{"name":', 400),
  "a text/plain body": ["POST", R + "Cafes", { headers: { "content-type": "text/plain" }, body: "abc" }, 415],
  "a PATCH without a body": ["PATCH", R + "Cafes(1)", {}, 400],
  "a body over 256 KB": post("Cafes", JSON.stringify({ name: "x".repeat(300_000) }), 413),
  "an action parameter over its MaxLength": post("Orders(ID=1079,IsActiveEntity=true)/Roastery.cancel", JSON.stringify({ reason: "x".repeat(81) }), 400),
  "an action bound to another set": post("Cafes(1)/Roastery.confirm", "{}", 404),
  "an empty POST to a set": post("Cafes", "", 400),
  "a part that POSTs nothing to a set": parts([[["POST", "Cafes"]]], 400),
  // Query options
  "sap-client": get("Coffees?sap-client=100", 400),
  "sap-client in a value": get(`Coffees?$filter=${q("name eq 'sap-client'")}`, 400),
  "sap-language on an action, which reads nothing": post("receiveBeans?sap-language=EN", '{"coffee":3,"kg":10}', 400),
  "logs": get("Coffees?logs=1", 400),
  "$format": get("Coffees?$format=json", 400),
  "$skiptoken": get("Coffees?$skiptoken=1", 400),
  "a parameter twice": get("Coffees?$top=1&$top=2", 400),
  "$top over 201": get("Coffees?$top=202", 400),
  "$skip over 10,000": get("Coffees?$skip=10001", 400),
  "$count=yes": get("Coffees?$count=yes", 400),
  "a query over 4 KB": get(`Coffees?$filter=${q(`name eq '${"x".repeat(4100)}'`)}`, 414),
  "a $search over 100 characters": get(`Coffees?$top=1&$search=${q(`"${"x".repeat(100)}"`)}`, 400),
  "a $search of 11 words": get(`Coffees?$top=1&$search=${q(`"${Array(11).fill("a").join(" ")}"`)}`, 400),
  "parentheses in $search": get(`Coffees?$top=1&$search=${q("(a OR b) AND c")}`, 400),
  "a lambda in $search": get(`Orders?$top=1&$search=${q("items/any(i:i/ID eq 1)")}`, 400),
  "a query option on a bound action": post("Coffees(1)/Roastery.retire?$select=ID", "", 400),
  "a query option on an unbound action": post("receiveBeans?$top=1", JSON.stringify({ coffee: 3, kg: 1 }), 400),
  // Paths
  "an empty segment": get("Coffees//", 400),
  "a dot segment": get("Coffees/../$batch", 400),
  "a backslash": ["GET", R + "Coffees\\..\\$metadata", {}, 400],
  "a lower-case set": get("coffees", 404),
  "the root without its slash": ["GET", R.slice(0, -1), {}, 404],
  "a path outside the service": ["GET", "/odata/v4/other/", {}, 404],
  "a key with a nested path": get("Orders(1001)/items(1)/order", 404),
  "a URL that does not parse": get("//[x", 400),
  "a part with a URL that does not parse": parts([["GET", "//[x"]], 400),
  "a row by another property than its key": get("Cafes(country_code='FR')", 404),
  "a write to a row by another property": write("PATCH", "Cafes(country_code='FR')", '{"city":"x"}', 404),
  "an action on a row by another property": post("Orders(status_code='C')/Roastery.confirm", "", 404),
  "a navigation of another type": get("Coffees(1)/order", 404),
  // Lists
  "a list without $top": get("OrderItems", 400),
  "an order's items without $top": get("Orders(ID=1091,IsActiveEntity=true)/items", 400),
  "a list by more than its keys, without $top": get(`Orders?$filter=${q("(ID eq 1076 or status_code eq 'C')")}`, 400),
  "a part that reads a list without $top": parts([["GET", "OrderItems"]], 400),
  // Drafts: a row of Orders or OrderItems is named by both its keys, and changes in a draft only
  "a PATCH of an order by its ID alone": write("PATCH", "Orders(ID=1079)", '{"note":"x"}', 400),
  "a DELETE of an item by its ID alone": ["DELETE", R + "OrderItems(224)", {}, 400],
  "an action on an order by its ID alone": post("Orders(1079)/Roastery.confirm", "", 400),
  "IsActiveEntity on a set without drafts": get("Coffees(ID=3,IsActiveEntity=true)", 404),
  "a PATCH of a saved order": write("PATCH", "Orders(ID=1079,IsActiveEntity=true)", '{"note":"x"}', 405),
  "a DELETE of a saved item": ["DELETE", R + "OrderItems(ID=224,IsActiveEntity=true)", {}, 405],
  "a POST to OrderItems, not to an order's draft": post("OrderItems", '{"order_ID":1084,"coffee_ID":3,"quantityKg":1}', 422),
  "a new item in a saved order": post("Orders(ID=1084,IsActiveEntity=true)/items", '{"coffee_ID":3}', 405),
  "a POST to an order's café": post("Orders(ID=1084,IsActiveEntity=false)/cafe", '{"name":"x"}', 405),
  "Edit on a draft": post("Orders(ID=1084,IsActiveEntity=false)/Roastery.draftEdit", '{"PreserveChanges":true}', 400),
  "Save on a saved order": post("Orders(ID=1084,IsActiveEntity=true)/Roastery.draftActivate", "{}", 400),
  "an order's action on its draft": post("Orders(ID=1084,IsActiveEntity=false)/Roastery.confirm", "", 400),
  "IsActiveEntity in a new row": post("Orders", '{"cafe_ID":3,"IsActiveEntity":true}', 400),
  "DraftAdministrativeData in a row": write("PATCH", "Orders(ID=1084,IsActiveEntity=false)", '{"DraftAdministrativeData":{}}', 400),
  "a draft's parameter that Edit does not take": post("Orders(ID=1084,IsActiveEntity=true)/Roastery.draftEdit", '{"Force":true}', 400),
  "an item by an unnamed key after a navigation": get("Orders(ID=1084,IsActiveEntity=false)/items(236)", 404),
  "a single navigation by key": get("Orders(ID=1084,IsActiveEntity=false)/cafe(8)", 404),
  "a path past an item by key": get("Orders(ID=1084,IsActiveEntity=false)/items(ID=236,IsActiveEntity=false)/order", 404),
  "a PATCH through a navigation": write("PATCH", "Orders(ID=1084,IsActiveEntity=false)/items(ID=236,IsActiveEntity=false)", '{"quantityKg":1}', 405),
  // Calls hidden from the allowlist: the mock skips a character it has no token for
  "matchesPattern+(": get(`Coffees?$top=1&$filter=matchesPattern%2B(name,'a')`, 400),
  "matchesPattern~(": get(`Coffees?$top=1&$filter=matchesPattern%7E(name,'a')`, 400),
  "a nested any() behind a +": get(`Orders?$top=1&$filter=${q("items/any+(i:i/order/items/any(j:j/ID eq 1))")}`, 400),
};

for (const [name, [method, path, options, status]] of Object.entries(HOSTILE)) {
  test(`refuses ${name}`, async () => {
    const res = await send(method, path, options);
    assert.equal(res.status, status, `${res.status} ${res.text.slice(0, 200)}`);
    assert.ok(res.ms < 200, `answered in ${Math.round(res.ms)} ms`);
    assert.match(res.headers["content-type"], /application\/json/);
    assert.doesNotMatch(res.text, /\n\s+at /); // no stack trace
  });
}

test("is still serving after all of that", async () => {
  assert.equal((await send("GET", R + "$metadata")).status, 200);
});

test("answers the mock's own failures as short JSON errors", async () => {
  for (const [path, status] of [["Coffees(999)", 404], [`Coffees?$top=1&$filter=${q("name eq")}`, 500]]) {
    const res = await send("GET", R + path);
    assert.equal(res.status, status, path);
    assert.match(res.headers["content-type"], /application\/json/, path);
    assert.ok(JSON.parse(res.text).error.message.length <= 200, path);
  }
});

test("answers every failure as JSON, a missing row's operation as a 404", async () => {
  const cases = [
    ["GET", `Coffees?$top=1&$filter=${q("ID in ()")}`, undefined, 500], // the mock answered in plain text
    ["PATCH", "Cafes(9999)", '{"city":"x"}', 404],
    ["GET", "Coffees(999)/Roastery.stockValue()", undefined, 404],
    ["POST", "Coffees(999)/Roastery.retire", "{}", 404],
    ["POST", "Orders(ID=9999,IsActiveEntity=true)/Roastery.confirm", "", 404],
  ];
  for (const [method, path, body, status] of cases) {
    const res = await send(method, R + path, { headers: JSON_TYPE, body });
    assert.equal(res.status, status, `${method} ${path}: ${res.text.slice(0, 200)}`);
    assert.match(res.headers["content-type"], /application\/json/, path);
    assert.ok(JSON.parse(res.text).error.message.length <= 200, path);
  }
});

test("logs one short line an entry, and at most 60 lines a minute", async () => {
  let text = "";
  const listen = (data) => (text += data);
  child.stderr.on("data", listen);
  // each malformed $filter makes the mock's parser log a whole error object (~7 KB)
  for (let i = 0; i < 150; i++) assert.equal((await send("GET", R + `Coffees?$top=1&$filter=${q("name eq")}`)).status, 500);
  await new Promise((resolve) => setTimeout(resolve, 200));
  child.stderr.off("data", listen);
  const lines = text.split("\n").filter(Boolean);
  assert.ok(lines.every((line) => line.length <= LOG.length), lines.find((line) => line.length > LOG.length));
  // at least one entry a request, but at most LOG.lines and a note a minute (the flood may span two)
  assert.ok(lines.length <= 2 * (LOG.lines + 2), `${lines.length} lines`);
});

test("writes an error as one line without its stack, and at most LOG.lines lines a minute", async () => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 1000) await new Promise((resolve) => setTimeout(resolve, left)); // all in one minute
  const written = [];
  const log = lineLogger({ write: (line) => written.push(line) });
  const tokens = Array.from({ length: 500 }, (_, i) => ({ i, image: "x".repeat(20) }));
  log("The data service failed:", new Error("The query is longer\nthan 4096 characters"), { tokens });
  assert.match(written[0], /^The data service failed: Error: The query is longer than 4096 characters \{/);
  assert.ok(written[0].length <= LOG.length + 1, `${written[0].length} characters`);
  assert.doesNotMatch(written[0], /\bat /);
  for (let i = 0; i < LOG.lines + 10; i++) log("again");
  assert.equal(written.length, LOG.lines + 1); // the minute's lines, and one that says the rest is left out
  assert.match(written.at(-1), /left out/);
});

// ── The requests the apps send ─────────────────────────────────────────────────────────────────────

test("reads the rows of a multi-row action by key without $top, up to 201 keys", async () => {
  const keys = (n) => `(${Array.from({ length: n }, (_, i) => `ID+eq+${1001 + i}`).join("+or+")})`; // + reads as a space
  const read = await json("GET", `Orders?$filter=${q("(ID eq 1076 or ID eq 1078)")}&$select=ID`);
  assert.equal(read.status, 200);
  assert.deepEqual(read.data.value.map((order) => order.ID).sort(), [1076, 1078]);
  assert.equal((await json("GET", "Orders?$filter=ID%20eq%201076&$select=ID,canShip")).status, 200);
  assert.equal((await send("GET", R + `Orders?$filter=${keys(201)}&$select=ID`)).status, 200);
  assert.equal((await send("GET", R + `Orders?$filter=${keys(202)}&$select=ID`)).status, 400);
  assert.equal((await send("GET", R + `Orders?$filter=${keys(202)}+and+IsActiveEntity+eq+true&$select=ID`)).status, 400);
  assert.equal((await send("GET", R + "Orders(ID=1091,IsActiveEntity=true)/items?$top=20")).status, 200); // a list
  assert.equal((await send("GET", R + "OrderItems(ID=1,IsActiveEntity=true)/order")).status, 200); // one row
  // a row of a set with drafts by its key alone is its saved row, as SAP CAP reads it
  for (const path of ["Orders(1091)", "Orders(ID=1091)", "Orders(ID=1091)/items?$top=5", "OrderItems(ID=255)/order", "OrderItems(255)"]) {
    const res = await json("GET", path);
    assert.equal(res.status, 200, `${path}: ${res.text.slice(0, 200)}`);
    assert.ok([res.data, ...(res.data.value ?? [])].every((row) => row.IsActiveEntity !== false), path);
  }
  // the saved rows or the drafts named with the keys, as a client of drafts reads a multi-row action's rows
  // (Atscript OData puts the whole condition in parentheses when it reads an action's rows: Confirm, Ship, Cancel)
  for (const filter of [
    "(ID eq 1076 or ID eq 1078) and IsActiveEntity eq true",
    "IsActiveEntity eq true and ID eq 1076",
    "(ID eq 1076 and IsActiveEntity eq true)",
    "((ID eq 1076 or ID eq 1078) and IsActiveEntity eq true)",
    // further conditions, as a server adds them for the rows its user may see
    "ID eq 1094 and country_code eq 'DE'",
    "((ID eq 1094 and country_code eq 'DE') and IsActiveEntity eq true)",
    "(((ID eq 1078 or ID eq 1076) and country_code eq 'DE') and IsActiveEntity eq true)",
    "ID eq 1094 and (status_code eq 'N' or status_code eq 'C')",
    "(ID eq 1094) and not (country_code eq 'FR')",
  ]) {
    const { status, data } = await json("GET", `Orders?$filter=${q(filter)}&$select=ID`);
    assert.equal(status, 200, filter);
    assert.ok(data.value.length > 0, filter);
  }
  // what widens the list still needs $top: an `or` beside the keys, a `not` around them, keys named in a text only
  for (const filter of [
    "(ID eq 1076 and IsActiveEntity eq true) or ID gt 0",
    "ID eq 1076 and status_code eq 'N' or ID gt 0",
    "ID gt 0 or ID eq 1076 and status_code eq 'N'",
    "(ID eq 1076 and status_code eq 'N') or (ID gt 0 and status_code eq 'N')",
    "((ID eq 1076 or ID gt 0) and IsActiveEntity eq true)",
    "(status_code eq 'N' or ID eq 1076) and IsActiveEntity eq true",
    "status_code eq 'N'\tor\tID gt 0 and ID eq 1076",
    "status_code eq 'N' or(ID gt 0) and ID eq 1076",
    "not (ID eq 1076 and status_code eq 'N')",
    "not (ID eq 1076) and IsActiveEntity eq true",
    "note ne 'x) and ID eq 1076 and (y' and IsActiveEntity eq true",
    "note ne 'it''s and ID eq 1076 and x' and IsActiveEntity eq true",
    "ID ne 1076 and IsActiveEntity eq true",
  ]) {
    assert.equal((await send("GET", R + `Orders?$filter=${q(filter)}&$select=ID`)).status, 400, filter);
  }
});

test("serves the landing page, the service document, a CSRF token fetch and $metadata", async () => {
  assert.match((await send("GET", "/")).text, /resets every 45 minutes/); // RESET_MINUTES
  assert.equal((await send("GET", R)).status, 200);
  assert.equal((await send("HEAD", R, { headers: { "x-csrf-token": "fetch" } })).status, 200);
  assert.match((await send("GET", R + "$metadata")).text, /<edmx:Edmx/);
  assert.equal((await send("GET", R + "$metadata?sap-language=EN")).status, 200);
});

test("takes any sap-language on a read, as a hint, and answers in English", async () => {
  const english = (await send("GET", R + "$metadata")).text;
  // SAP's language keys, as OpenUI5 sends them (6N for en-GB), a tag, junk, and a value far too long
  for (const value of ["6N", "ZF", "1Q", "DE", "xx-junk", q("<script>"), "123", "x".repeat(200)]) {
    const metadata = await send("GET", R + `$metadata?sap-language=${value}`);
    assert.equal(metadata.status, 200, value);
    assert.equal(metadata.text, english, value);
    assert.equal((await send("GET", R + `Coffees?$top=1&sap-language=${value}`)).status, 200, value);
  }
  assert.equal((await send("GET", R + "?sap-language=DE")).status, 200);
  assert.equal((await send("HEAD", R + "$metadata?sap-language=DE")).status, 200);
  assert.equal((await send("GET", R + "Coffees(1)?sap-language=DE")).status, 200);
  assert.equal((await send("GET", R + "Coffees/$count?sap-language=DE")).status, 200);
  const { status, text } = await batch(batchBody([["GET", "Coffees?$top=1&sap-language=DE"]]));
  assert.equal(status, 200);
  assert.deepEqual(partStatuses(text), [200]);
});

test("answers every sample link on the landing page", async () => {
  const html = readFileSync(new URL("landing.html", import.meta.url), "utf8");
  const links = [...html.matchAll(/href="(\/odata\/[^"]+)"/g)].map(([, href]) => new URL(href, "http://x"));
  assert.ok(links.length >= 5);
  for (const link of links) assert.equal((await send("GET", link.pathname + link.search)).status, 200, link.href);
});

test("reads a list with $filter, $orderby, $top and $count", async () => {
  assert.equal((await send("GET", R + "Countries?$top=201&$filter=isOrigin%20eq%20true&$select=code,name")).status, 200); // a value help
  const filter = q("active eq true and contains(tolower(name),'a')");
  const { status, data } = await json("GET", `Coffees?$filter=${filter}&$orderby=${q("score desc")}&$top=5&$skip=1&$count=true`);
  assert.equal(status, 200);
  assert.equal(data.value.length, 5);
  assert.ok(data["@odata.count"] > 5);
});

test("searches as the apps do: a quoted word, or a phrase of up to 10 words", async () => {
  assert.equal((await send("GET", R + "Coffees?$top=40&$search=%22Geisha%22&$count=true")).status, 200);
  assert.equal((await send("GET", R + `Coffees?$top=1&$search=${q(`"${Array(10).fill("a").join(" ")}"`)}`)).status, 200);
});

test("searches without regard to case or accents", async () => {
  const found = async (path) => (await json("GET", path)).data.value.map((row) => row.name);
  const geishas = await found("Coffees?$top=40&$search=%22Geisha%22");
  assert.ok(geishas.length > 0);
  assert.deepEqual(await found("Coffees?$top=40&$search=%22geisha%22"), geishas);
  assert.ok((await found("Coffees?$top=40&$search=%22narino%22")).some((name) => name.includes("Nariño")));
  assert.deepEqual(await found("Regions?$top=40&$search=%22narino%22"), ["Nariño"]);
  assert.deepEqual(await found("Regions?$top=40&$filter=name%20eq%20'Nari%C3%B1o'"), ["Nariño"]);
  assert.ok((await found("Cafes?$top=40&$search=%22ALPENBLICK%22")).length > 0);
  assert.equal((await json("GET", "Orders?$top=1&$count=true&$search=%22alpenblick%22")).data.value.length, 1);
});

test("refuses an item's price below 0, on its field", async () => {
  assert.equal((await editOrder(1095)).status, 201);
  const { data } = await json("POST", `${draftOf(1095)}/items`, { coffee_ID: 3, quantityKg: 1, unitPrice: -5 });
  const refused = await json("POST", `${draftOf(1095)}/Roastery.draftActivate`, {}, ANY);
  assert.deepEqual([refused.data.error.code, refused.data.error.target], ["NEGATIVE_PRICE", `in/items(ID=${data.ID},IsActiveEntity=false)/unitPrice`]);
  assert.equal((await send("DELETE", R + draftOf(1095), { headers: ANY })).status, 204);
});

test("reads a row by key, an order with its items and the Sold column's or-chain", async () => {
  assert.equal((await json("GET", "Coffees(3)?$select=ID,name")).data.ID, 3);
  assert.equal((await json("GET", "Coffees(ID=3)")).data.ID, 3); // the form the clients send
  assert.ok((await json("GET", "Orders(ID=1091,IsActiveEntity=true)?$expand=items")).data.items.length > 0);
  const sold = await json("GET", SOLD);
  assert.equal(sold.status, 200);
  assert.ok(sold.data.value.length > 0);
});

test("filters by a related row inside parentheses, in $filter and in $apply", async () => {
  const count = async (filter) => Number((await send("GET", R + `OrderItems/$count?$filter=${q(filter)}`)).text);
  const [all, cancelled, german] = [await count("ID gt 0"), await count("order/status_code eq 'X'"), await count("order/country_code eq 'DE'")];
  assert.ok(cancelled > 0 && german > 0 && cancelled + german < all);
  // as Atscript OData sends them: the condition guarded by the related row's presence, with the saved rows named
  assert.equal(await count("(order ne null and order/status_code ne 'X') and IsActiveEntity eq true"), all - cancelled);
  assert.equal(await count("((order ne null and order/country_code eq 'DE') and IsActiveEntity eq true)"), german);
  const apply = `filter(((order ne null and order/status_code ne 'X') and IsActiveEntity eq true))/aggregate($count as n)`;
  assert.equal((await json("GET", `OrderItems?$apply=${q(apply)}`)).data.value[0].n, all - cancelled);
});

test("answers the overview's three $apply reads", async () => {
  for (const path of OVERVIEW) {
    const { status, data } = await json("GET", path);
    assert.equal(status, 200, path);
    assert.ok(data.value.length > 0, path);
  }
});

const seedOf = (name) => JSON.parse(readFileSync(new URL(`service/seed/${name}.json`, import.meta.url), "utf8"));
/** The rows a set's $apply answers. */
const applied = async (set, apply) => {
  const { status, data, text } = await json("GET", `${set}?$apply=${q(apply)}`);
  assert.equal(status, 200, `${apply}: ${text}`);
  return data.value;
};
const countOf = async (set, filter) => Number((await send("GET", R + `${set}/$count?$filter=${q(filter)}`)).text);
/** What `use` does while there are two more coffees, without a score and a region. */
async function withTwoUnscored(use) {
  const added = [await newCoffee(), await newCoffee()];
  try {
    await use(added.map(({ coffee }) => coffee.ID));
  } finally {
    for (const { path, etag } of added) assert.equal((await json("DELETE", path, undefined, etag)).status, 204);
  }
}

test("counts distinct values and takes min and max of dates and texts in $apply", async () => {
  await send("POST", `${R}$metadata/reload`, { headers: { "x-reset-token": TOKEN } }); // the seed's own rows
  const [orders, cafes] = [seedOf("orders"), new Map(seedOf("cafes").map((cafe) => [cafe.ID, cafe]))];
  const stored = (await json("GET", `Orders(ID=${orders[0].ID},IsActiveEntity=true)`)).data.orderDate;
  const days = Date.parse(stored) - Date.parse(orders[0].orderDate); // the service moves the seed's dates to today
  const moved = (date) => new Date(Date.parse(date) + days).toISOString().slice(0, 10);
  const expected = Object.entries(Object.groupBy(orders, (order) => cafes.get(order.cafe_ID).country_code)).map(([country_code, own]) => {
    const dates = own.map((order) => moved(order.orderDate)).sort();
    const names = own.map((order) => cafes.get(order.cafe_ID).name).sort();
    return { country_code, cafes: new Set(names).size, first: dates[0], last: dates.at(-1), nameA: names[0], nameZ: names.at(-1) };
  });
  const methods =
    "cafe_ID with countdistinct as cafes,orderDate with min as first,orderDate with max as last,cafeName with min as nameA,cafeName with max as nameZ";
  const byCountry = (rows) => rows.sort((a, b) => (a.country_code < b.country_code ? -1 : 1));
  assert.deepEqual(byCountry(await applied("Orders", `groupby((country_code),aggregate(${methods}))`)), byCountry(expected));
  const [all] = await applied("Orders", "aggregate(cafe_ID with countdistinct as n)");
  assert.equal(all.n, new Set(orders.map((order) => order.cafe_ID)).size);
});

test("leaves empty values out of min, max, average, sum and countdistinct in $apply", async () => {
  const methods = "score with min as low,score with max as high,score with average as mean,score with sum as added,score with countdistinct as kinds";
  await withTwoUnscored(async () => {
    const scores = seedOf("coffees").map((coffee) => coffee.score);
    const sum = scores.reduce((a, b) => a + b);
    const [{ mean, added, ...others }] = await applied("Coffees", `aggregate(${methods},$count as n)`);
    assert.deepEqual(others, {
      low: Math.min(...scores),
      high: Math.max(...scores),
      kinds: new Set(scores).size,
      n: scores.length + 2,
    });
    assert.ok(Math.abs(added - sum) < 1e-6 && Math.abs(mean - sum / scores.length) < 1e-6);
    // no value at all: nothing to add up or compare, and 0 to count; the same for no rows
    const nothing = { low: null, high: null, mean: null, added: null, kinds: 0 };
    assert.deepEqual(await applied("Coffees", `filter(score eq null)/aggregate(${methods},$count as n)`), [{ ...nothing, n: 2 }]);
    assert.deepEqual(await applied("Coffees", `filter(ID eq 0)/aggregate(${methods},$count as n)`), [{ ...nothing, n: 0 }]);
  });
});

test("groups by a field of a related row in $apply", async () => {
  const [orders, items] = [new Map(seedOf("orders").map((order) => [order.ID, order])), seedOf("items")];
  const expected = Object.entries(Object.groupBy(items, (item) => orders.get(item.order_ID).cafe_ID)).map(([id, own]) => [Number(id), own.length]);
  const rows = await applied("OrderItems", "filter(IsActiveEntity eq true)/groupby((order/cafe_ID),aggregate($count as n))");
  assert.deepEqual(new Map(rows.map((row) => [row.order.cafe_ID, row.n])), new Map(expected));
});

test("finds empty values with eq null and ne null, in $filter and in $apply, also with not", async () => {
  await withTwoUnscored(async () => {
    const all = seedOf("coffees").length + 2;
    const washed = seedOf("coffees").filter((coffee) => coffee.process_code === "W").length; // the two are washed too
    const cases = {
      "score eq null": 2, // a number
      "score ne null": all - 2,
      "region_code eq null": 2, // a text
      "region_code ne null": all - 2,
      "active eq null": 0, // true or false
      "active ne null": all,
      "modifiedAt eq null": 0, // a date and time
      "region_code eq 'null'": 0,
      "not (score eq null)": all - 2,
      "not (score ne null)": 2,
      "not (score eq null) and process_code eq 'W'": washed,
      "process_code eq 'W' and not (score ne null or region_code ne null)": 2,
      "(score eq null or process_code eq 'W')": washed + 2,
    };
    for (const [filter, count] of Object.entries(cases)) {
      assert.equal(await countOf("Coffees", filter), count, filter);
      assert.deepEqual(await applied("Coffees", `filter(${filter})/aggregate($count as n)`), [{ n: count }], filter);
    }
  });
  // a related row: every item has its order
  const items = seedOf("items").length;
  assert.deepEqual([await countOf("OrderItems", "order eq null"), await countOf("OrderItems", "order ne null")], [0, items]);
});

test("sorts empty values first in asc and last in desc", async () => {
  await withTwoUnscored(async (unscored) => {
    const sorted = async (order) => (await json("GET", `Coffees?$top=40&$select=ID,score&$orderby=${q(order)}`)).data.value;
    const scores = seedOf("coffees").map((coffee) => coffee.score).sort((a, b) => a - b);
    const [asc, desc] = [await sorted("score,ID desc"), await sorted("score desc,ID")];
    assert.deepEqual(asc.map((row) => row.score), [null, null, ...scores]);
    assert.deepEqual(desc.map((row) => row.score), [...scores.reverse(), null, null]);
    // two empty values are equal: the next field decides
    assert.deepEqual([asc.slice(0, 2), desc.slice(-2)].map((rows) => rows.map((row) => row.ID)), [unscored.toReversed(), unscored]);
  });
});

test("keeps a path that $apply groups by off the prototype all objects share", async () => {
  await applied("Orders", "groupby((__proto__/email),aggregate($count as n))");
  const { data } = await json("POST", "Cafes", { name: "Prototype Test", country_code: "DE" });
  assert.equal(data.email, null); // with `email` on every object it would count as sent
  assert.equal((await json("DELETE", `Cafes(${data.ID})`, undefined, { "If-Match": data["@odata.etag"] })).status, 204);
});

test("answers a $batch of 4 GET parts", async () => {
  const res = await batch(batchBody([...OVERVIEW, "bestsellers(weeks=12,count=5)"].map((path) => ["GET", path])));
  assert.equal(res.status, 200, res.text.slice(0, 300));
  assert.deepEqual(partStatuses(res.text), [200, 200, 200, 200]);
});

/** A $batch as OpenUI5's OData V4 model writes it (from a Fiori elements list report): headers without
 *  a space, and the epilogue it always ends with, a line naming the batch's group. */
const UI5_BATCH = [
  "--batch_id-1796387160393-151",
  "Content-Type:application/http",
  "Content-Transfer-Encoding:binary",
  "",
  "GET Coffees?$count=true&$select=ID,name,price&$skip=0&$top=30 HTTP/1.1",
  "Accept:application/json;odata.metadata=minimal;IEEE754Compatible=true",
  "Accept-Language:en-US",
  "X-CSRF-Token:0504-71383",
  "Content-Type:application/json;charset=UTF-8;IEEE754Compatible=true",
  "",
  "",
  "--batch_id-1796387160393-151--",
  "Group ID: $auto.Workers",
].join("\r\n");

test("answers the $batch OpenUI5 sends, with an epilogue after its closing boundary", async () => {
  const headers = { "content-type": "multipart/mixed; boundary=batch_id-1796387160393-151" };
  const res = await send("POST", R + "$batch", { headers, body: UI5_BATCH });
  assert.equal(res.status, 200, res.text.slice(0, 300));
  assert.deepEqual(partStatuses(res.text), [200]);
  const data = JSON.parse(res.text.match(/^\{.*\}$/m)[0]);
  assert.ok(data.value.length > 0 && data["@odata.count"] >= data.value.length, JSON.stringify(data).slice(0, 300));
});

test("runs nothing in a $batch epilogue, not even a DELETE part after the closing boundary", async () => {
  const created = await json("POST", "Cafes", { name: "Epilogue Test", country_code: "CH", city: "Bern" });
  assert.equal(created.status, 201);
  const { ID, "@odata.etag": etag } = created.data;
  const remove = batchBody([[["DELETE", `Cafes(${ID})`, "", { "If-Match": etag }]]]);
  const res = await batch(batchBody([["GET", "Coffees?$top=1"]]) + remove);
  assert.equal(res.status, 200, res.text.slice(0, 300));
  assert.deepEqual(partStatuses(res.text), [200]); // the GET, nothing more
  assert.equal((await json("GET", `Cafes(${ID})`)).status, 200);
  // the same part, before the closing boundary, deletes the café
  assert.deepEqual(partStatuses((await batch(remove)).text), [204]);
  assert.equal((await json("GET", `Cafes(${ID})`)).status, 404);
});

test("applies a changeset with one PATCH and If-Match", async () => {
  const etag = (await json("GET", "Cafes(2)")).data["@odata.etag"];
  const res = await batch(batchBody([[["PATCH", "Cafes(2)", JSON.stringify({ city: "Basel" }), { "If-Match": etag }]]]));
  assert.equal(res.status, 200);
  assert.ok(partStatuses(res.text).every((status) => status < 300), res.text.slice(0, 400));
  assert.equal((await json("GET", "Cafes(2)")).data.city, "Basel");
});

test("runs each bound and unbound operation", async () => {
  const etag = (await json("GET", "Coffees(5)")).data["@odata.etag"];
  assert.equal((await json("POST", "Coffees(5)/Roastery.retire", { reason: "test" }, { "If-Match": etag })).data.active, false);
  assert.ok((await json("GET", "Coffees(ID=3)/Roastery.stockValue()")).data.value > 0);
  assert.ok((await json("POST", "Coffees/Roastery.reprice", { percent: 1 })).data.value > 0);
  assert.equal((await json("POST", "Orders(ID=1079,IsActiveEntity=true)/Roastery.confirm")).data.status_code, "C");
  assert.equal((await json("POST", "Orders(ID=1076,IsActiveEntity=true)/Roastery.ship")).data.status_code, "S");
  const cancelled = await json("POST", "Orders(ID=1082,IsActiveEntity=true)/Roastery.cancel", { reason: "test" });
  assert.equal(cancelled.data.status_code, "X");
  assert.equal((await json("POST", "receiveBeans", { coffee: 3, kg: 10 })).data.ID, 3);
  assert.equal((await json("GET", "bestsellers(weeks=12,count=3)")).data.value.length, 3);
});

test("takes a Decimal as a number or as a numeric string, and null for a value", async () => {
  const coffee = (await json("GET", "Coffees(1)")).data;
  const patch = { price: (coffee.price + 1).toFixed(2), score: null }; // IEEE754Compatible clients send a string
  assert.equal((await json("PATCH", "Coffees(1)", patch, { "If-Match": coffee["@odata.etag"] })).status, 200);
  const after = (await json("GET", "Coffees(1)")).data;
  assert.equal(after.price, Number(patch.price));
  assert.equal(after.score, null); // not cupped yet: a nullable field keeps the null
  assert.equal((await json("POST", "Coffees/Roastery.reprice", { percent: "1" })).status, 200);
});

test("gives a field that always holds a value its default when a write leaves it out or sends null", async () => {
  const coffee = { name: "Default Test", origin_code: "ET", process_code: "W", price: 20, costPrice: 10 };
  const created = await json("POST", "Coffees", coffee);
  assert.equal(created.status, 201, created.text);
  const pick = ({ roastLevel, stockKg, active, notes, score }) => ({ roastLevel, stockKg, active, notes, score });
  assert.deepEqual(pick(created.data), { roastLevel: 3, stockKg: 0, active: true, notes: "", score: null });
  const nulls = { roastLevel: null, stockKg: null, active: null, notes: null };
  const etag = { "If-Match": created.data["@odata.etag"] };
  assert.equal((await json("PATCH", `Coffees(${created.data.ID})`, nulls, etag)).status, 200);
  assert.deepEqual(pick((await json("GET", `Coffees(${created.data.ID})`)).data), pick(created.data));
  const cafe = (await json("GET", "Cafes(3)")).data;
  const order = (await json("POST", "Orders", { cafe_ID: 3, city: "" })).data; // a new order's draft
  assert.deepEqual([order.city, order.note], [cafe.city, ""]); // the café's city, and no note
});

// ── The input check: a write against the $metadata, refused as SAP CAP refuses it ────────────────

/** An error as SAP CAP writes it, and so the service. */
const refusal = (code, message, target, details) => ({
  message,
  code,
  ...(target && { target }),
  ...(details && { details }),
  "@Common.numericSeverity": 4,
});
const MISSING = "Provide the missing value.";
/** An order's saved row and its draft, by key. */
const savedOf = (id) => `Orders(ID=${id},IsActiveEntity=true)`;
const draftOf = (id) => `Orders(ID=${id},IsActiveEntity=false)`;
const itemOf = (id, saved = false) => `OrderItems(ID=${id},IsActiveEntity=${saved})`;
/** If-Match: *, as Atscript OData sends it on a draft. */
const ANY = { "If-Match": "*" };
/** Edit: a saved order's draft, with the order's version token. */
async function editOrder(id, preserve = true) {
  const { data } = await json("GET", savedOf(id));
  return json("POST", `${savedOf(id)}/Roastery.draftEdit`, { PreserveChanges: preserve }, { "If-Match": data["@odata.etag"] });
}
const COFFEE = { name: "Input Test", origin_code: "CO", process_code: "W", price: 20, costPrice: 10 };
const coffeeCount = async () => Number((await send("GET", R + "Coffees/$count")).text);
/** A new coffee, its path and its If-Match. */
async function newCoffee() {
  const { data } = await json("POST", "Coffees", COFFEE);
  return { coffee: data, path: `Coffees(${data.ID})`, etag: { "If-Match": data["@odata.etag"] } };
}

test("refuses a required field left out, null or blank (ASSERT_MANDATORY)", async () => {
  const before = await coffeeCount();
  const { name, ...noName } = COFFEE;
  for (const body of [noName, { ...COFFEE, name: null }, { ...COFFEE, name: "" }, { ...COFFEE, name: "  " }]) {
    const res = await json("POST", "Coffees", body);
    assert.equal(res.status, 400, res.text);
    assert.deepEqual(res.data.error, refusal("ASSERT_MANDATORY", MISSING, "name"), JSON.stringify(body));
  }
  assert.equal(await coffeeCount(), before); // none was stored
  const { path, etag } = await newCoffee();
  for (const patch of [{ name: null }, { price: null }, { origin_code: " " }]) {
    const res = await json("PATCH", path, patch, etag);
    assert.equal(res.status, 400, res.text);
    assert.deepEqual(res.data.error, refusal("ASSERT_MANDATORY", MISSING, Object.keys(patch)[0]));
  }
  assert.deepEqual((await json("GET", path)).data.name, COFFEE.name);
  // what the service fills in counts: an order's ship-to country is its café's
  const { data } = await json("POST", "Orders", { cafe_ID: 3 });
  assert.equal((await json("POST", `${draftOf(data.ID)}/Roastery.draftActivate`, undefined, ANY)).status, 201);
});

test("refuses a value of the wrong type, on its field (ASSERT_DATA_TYPE)", async () => {
  const number = "a number with at most 7 digits before the point and 2 after";
  const order = (await json("POST", "Orders", { cafe_ID: 1 })).data; // a new order's draft, for its items
  const cases = [
    ["POST", "Coffees", { ...COFFEE, price: "abc" }, "price", `Value abc is not ${number}`],
    ["POST", "Coffees", { ...COFFEE, stockKg: "abc" }, "stockKg", "Value abc is not a whole number"],
    ["POST", "Coffees", { ...COFFEE, name: 5 }, "name", "Value 5 is not a text of at most 60 characters"],
    ["POST", "Coffees", { ...COFFEE, name: { a: 1 } }, "name", 'Value {"a":1} is not a text of at most 60 characters'],
    ["POST", "Coffees", { ...COFFEE, active: "yes" }, "active", "Value yes is not true or false"],
    ["POST", "Orders", { cafe_ID: 1, orderDate: "2026-13-45" }, "orderDate", "Value 2026-13-45 is not a date (YYYY-MM-DD)"],
    ["POST", `${draftOf(order.ID)}/items`, { coffee_ID: "3", quantityKg: 1 }, "coffee_ID", "Value 3 is not a whole number"],
    ["PATCH", "Coffees(1)", { price: "cheap" }, "price", `Value cheap is not ${number}`],
  ];
  for (const [method, path, body, target, message] of cases) {
    const res = await json(method, path, body);
    assert.equal(res.status, 400, `${method} ${path}: ${res.text}`);
    assert.deepEqual(res.data.error, refusal("ASSERT_DATA_TYPE", message, target));
  }
});

test("refuses text over its MaxLength and a decimal beyond its Precision or Scale (ASSERT_DATA_TYPE)", async () => {
  const { path, etag } = await newCoffee();
  const cases = [
    ["POST", "Coffees", { ...COFFEE, name: "x".repeat(61) }, "name"],
    ["POST", "Coffees", { ...COFFEE, name: "x".repeat(200_000) }, "name"],
    ["POST", "Coffees", { ...COFFEE, price: 20.123 }, "price"], // Scale 2
    ["POST", "Coffees", { ...COFFEE, price: 12345678.5 }, "price"], // Precision 9: 7 digits before the point
    ["POST", "Coffees", { ...COFFEE, score: 100.5 }, "score"], // Precision 3, Scale 1
    ["PATCH", path, { notes: "x".repeat(121) }, "notes"],
  ];
  for (const [method, where, body, field] of cases) {
    const res = await json(method, where, body, method === "PATCH" ? etag : {});
    assert.equal(res.status, 400, `${field}: ${res.text.slice(0, 300)}`);
    const { code, target: on, message } = res.data.error;
    assert.deepEqual([code, on], ["ASSERT_DATA_TYPE", field]);
    assert.ok(message.length <= 200, message); // the value shown is cut short
  }
});

test("refuses a property the type does not have, at once and alone, on the entity set", async () => {
  const unknown = refusal("400", 'Café has no property "junk"', "Roastery.Cafes");
  const cafe = { name: "Input Test", country_code: "CH", junk: "x" };
  for (const body of [cafe, { ...cafe, name: null, country_code: 5 }]) {
    const res = await json("POST", "Cafes", body);
    assert.equal(res.status, 400, res.text);
    assert.deepEqual(res.data.error, unknown);
  }
  const etag = (await json("GET", "Cafes(1)")).data["@odata.etag"];
  const changeset = await batch(batchBody([[["PATCH", "Cafes(1)", JSON.stringify({ junk: "x" }), { "If-Match": etag }]]]));
  assert.deepEqual(partStatuses(changeset.text), [400], changeset.text.slice(0, 400));
  assert.match(changeset.text, /"message":"Café has no property \\"junk\\"","code":"400","target":"Roastery.Cafes"/);
});

test("ignores a computed property, as CAP does: the service sets it", async () => {
  const sent = { originName: "Mars", regionName: 5, currency_code: "USD", modifiedAt: "2000-01-01T00:00:00Z" };
  const created = await json("POST", "Coffees", { ...COFFEE, ...sent });
  assert.equal(created.status, 201, created.text);
  const { originName, regionName, currency_code, modifiedAt } = created.data;
  assert.deepEqual([originName, regionName, currency_code], ["Colombia", null, "EUR"]);
  assert.notEqual(modifiedAt, sent.modifiedAt);
  const order = (await json("POST", "Orders", { cafe_ID: 3, status_code: "S", total: 99 })).data; // a draft
  assert.deepEqual([order.status_code, order.total], ["N", 0]);
  const patch = { status_code: "S", total: 99, canShip: true, cafeName: "Elsewhere", note: "Computed test", HasDraftEntity: true };
  const res = await json("PATCH", draftOf(order.ID), patch, { "If-Match": order["@odata.etag"] });
  assert.equal(res.status, 200, res.text);
  const after = (await json("GET", draftOf(order.ID))).data;
  assert.equal(after.HasDraftEntity, false);
  const kept = [after.status_code, after.total, after.canShip, after.cafeName, after.note];
  assert.deepEqual(kept, ["N", 0, false, order.cafeName, "Computed test"]);
});

test("keeps the URL's key over one in a PATCH body, and an order's café (Core.Immutable), as CAP does", async () => {
  const { coffee, path, etag } = await newCoffee();
  const renamed = await json("PATCH", path, { ID: 9999, notes: "Key test" }, etag);
  assert.equal(renamed.status, 200, renamed.text);
  assert.deepEqual([renamed.data.ID, renamed.data.notes], [coffee.ID, "Key test"]);
  assert.equal((await json("GET", path)).data.notes, "Key test");
  assert.equal((await json("GET", "Coffees(9999)")).status, 404);
  // a new order's draft may still change its café, and the ship-to country and city follow it
  const created = (await json("POST", "Orders", { cafe_ID: 3 })).data;
  const cafe = (await json("GET", "Cafes(4)")).data;
  const moved = (await json("PATCH", draftOf(created.ID), { cafe_ID: 4, country_code: null, city: "" }, ANY)).data;
  assert.deepEqual([moved.cafe_ID, moved.country_code, moved.city], [4, cafe.country_code, cafe.city]);
  assert.equal((await json("POST", `${draftOf(created.ID)}/Roastery.draftActivate`, undefined, ANY)).status, 201);
  // once saved, its draft keeps it
  let order = (await editOrder(created.ID)).data;
  for (const patch of [{ cafe_ID: 5, note: "Ring twice" }, { cafe_ID: null }]) {
    const res = await json("PATCH", draftOf(order.ID), patch, { "If-Match": order["@odata.etag"] });
    assert.equal(res.status, 200, res.text);
    order = res.data;
  }
  assert.equal((await json("POST", `${draftOf(order.ID)}/Roastery.draftActivate`, undefined, ANY)).status, 200);
  const after = (await json("GET", savedOf(order.ID))).data;
  assert.deepEqual([after.cafe_ID, after.cafeName, after.note], [4, cafe.name, "Ring twice"]);
});

test("answers several problems at once as MULTIPLE_ERRORS, each in details on its field", async () => {
  const number = "a number with at most 7 digits before the point and 2 after";
  const created = await json("POST", "Coffees", { price: "abc", origin_code: "COL", process_code: "W", costPrice: 10 });
  assert.equal(created.status, 400, created.text);
  const details = [
    refusal("ASSERT_MANDATORY", MISSING, "name"), // a required field not sent comes first
    refusal("ASSERT_DATA_TYPE", `Value abc is not ${number}`, "price"),
    refusal("ASSERT_DATA_TYPE", "Value COL is not a text of at most 2 characters", "origin_code"),
  ];
  const multiple = (list) => refusal("MULTIPLE_ERRORS", "Multiple errors occurred, see details below.", undefined, list);
  assert.deepEqual(created.data.error, multiple(details));
  const { path, etag } = await newCoffee();
  const updated = await json("PATCH", path, { name: null, price: "abc" }, etag);
  assert.equal(updated.status, 400, updated.text);
  assert.deepEqual(updated.data.error, multiple([refusal("ASSERT_MANDATORY", MISSING, "name"), details[1]]));
  const changeset = await batch(batchBody([[["PATCH", path, JSON.stringify({ name: null, price: "abc" }), etag]]]));
  assert.deepEqual(partStatuses(changeset.text), [400], changeset.text.slice(0, 400));
  const part = JSON.parse(changeset.text.match(/^\{.*\}$/m)[0]).error;
  const each = part.details.map(({ code, target }) => [code, target]);
  assert.deepEqual(each, [["ASSERT_MANDATORY", "name"], ["ASSERT_DATA_TYPE", "price"]]);
  assert.equal((await json("GET", path)).data.name, COFFEE.name); // nothing was stored
});

test("refuses a reprice that takes a price below its cost, and changes no price", async () => {
  const coffees = async () => (await json("GET", "Coffees?$top=200&$select=ID,price,costPrice,active")).data.value;
  let before;
  let res;
  for (let i = 0; i < 10 && res?.status !== 400; i++) {
    before = await coffees();
    res = await json("POST", "Coffees/Roastery.reprice", { percent: -10 });
  }
  assert.equal(res.data.error?.code, "PRICE_BELOW_COST", res.text);
  const after = await coffees();
  assert.deepEqual(after, before);
  assert.ok(after.every((coffee) => !coffee.active || coffee.price >= coffee.costPrice));
});

test("refuses a coffee whose region is not in its origin, on the region_code field", async () => {
  const coffee = { name: "Region Test", origin_code: "KE", region_code: "PA-BOQ", process_code: "W", price: 20, costPrice: 10 };
  const refused = await json("POST", "Coffees", coffee);
  assert.equal(refused.status, 400, refused.text);
  assert.deepEqual(refused.data.error, refusal("REGION_NOT_IN_ORIGIN", "Boquete is not a region of Kenya", "region_code"));
  const created = await json("POST", "Coffees", { ...coffee, region_code: "KE-NYE" });
  assert.equal(created.status, 201, created.text);
  const path = `Coffees(${created.data.ID})`;
  const etag = { "If-Match": created.data["@odata.etag"] };
  const moved = await json("PATCH", path, { origin_code: "PA" }, etag); // the region kept is not in the new origin
  assert.equal(moved.status, 400, moved.text);
  assert.deepEqual([moved.data.error.code, moved.data.error.target], ["REGION_NOT_IN_ORIGIN", "region_code"]);
  const changeset = await batch(batchBody([[["PATCH", path, JSON.stringify({ region_code: "PA-BOQ" }), etag]]]));
  assert.deepEqual(partStatuses(changeset.text), [400], changeset.text.slice(0, 400));
  assert.match(changeset.text, /"code":"REGION_NOT_IN_ORIGIN"[^}]*"target":"region_code"/);
  const stored = (await json("GET", path)).data;
  assert.deepEqual([stored.origin_code, stored.region_code], ["KE", "KE-NYE"]); // neither refusal stored anything
  const both = await json("PATCH", path, { origin_code: "PA", region_code: "PA-BOQ" }, etag);
  assert.equal(both.status, 200, both.text);
  assert.deepEqual([both.data.originName, both.data.regionName], ["Panama", "Boquete"]);
  const none = { origin_code: "KE", region_code: null }; // no region is fine
  assert.equal((await json("PATCH", path, none, { "If-Match": both.data["@odata.etag"] })).status, 200);
});

test("holds an order to 20 items, also in its draft", async () => {
  assert.equal((await editOrder(1084)).status, 201); // 1084 is a new order
  const item = { coffee_ID: 3, quantityKg: 1 };
  const items = (await json("GET", `${draftOf(1084)}/items?$top=1&$count=true`)).data["@odata.count"];
  for (let i = items; i < 20; i++) assert.equal((await json("POST", `${draftOf(1084)}/items`, item)).status, 201);
  const refused = await json("POST", `${draftOf(1084)}/items`, item);
  assert.equal(refused.status, 400);
  assert.equal(refused.data.error.code, "ORDER_FULL");
  assert.equal((await send("DELETE", R + draftOf(1084), { headers: ANY })).status, 204);
});

// ── Drafts: Orders and OrderItems change as SAP CAP's draft-enabled entities do ────────────────

/** The draft's messages, as a failed Save keeps them. */
const draftMessages = async (id) => (await json("GET", `${draftOf(id)}?$select=DraftMessages`)).data.DraftMessages;
/** A $batch's JSON answers, in order. */
const partBodies = (text) => [...text.matchAll(/^\{.*\}$/gm)].map(([line]) => JSON.parse(line));

test("edits an order in a draft and saves it: Edit, a changed item, Prepare, Save", async () => {
  const before = (await json("GET", `${savedOf(1086)}?$expand=items`)).data;
  const edit = await editOrder(1086);
  assert.equal(edit.status, 201, edit.text);
  assert.equal(edit.headers.location, "../Orders(ID=1086,IsActiveEntity=false)");
  const draft = edit.data;
  assert.deepEqual([draft.IsActiveEntity, draft.HasActiveEntity, draft.HasDraftEntity], [false, true, false]);
  assert.deepEqual(draft.DraftMessages, []);
  assert.equal(draft.canConfirm, false); // the actions run on the saved order
  assert.equal("DraftAdministrativeData" in draft, false); // only when expanded
  const admin = await json("GET", `${savedOf(1086)}/DraftAdministrativeData`);
  assert.equal(admin.status, 200);
  assert.deepEqual([admin.data.DraftIsCreatedByMe, admin.data.InProcessByUser], [true, "anonymous"]);
  // the draft's items, and a change to one: its amount and the draft's total follow, its token is the item's own
  const items = (await json("GET", `${draftOf(1086)}/items?$top=20`)).data.value;
  assert.equal(items.length, before.items.length);
  const [item] = items;
  const kg = item.quantityKg + 1;
  const changed = await json("PATCH", itemOf(item.ID), { quantityKg: kg }, { "If-Match": item["@odata.etag"] });
  assert.equal(changed.status, 200, changed.text);
  const amount = Math.round(item.unitPrice * kg * 100) / 100;
  assert.equal(changed.data.amount, amount);
  const total = Math.round((before.total - item.amount + amount) * 100) / 100;
  const order = (await json("GET", draftOf(1086))).data;
  assert.equal(order.total, total);
  assert.equal(order["@odata.etag"], draft["@odata.etag"]); // the service's total is not the caller's change
  // a read that does not name IsActiveEntity reads the saved rows, as SAP CAP reads them
  const ids = (await json("GET", "Orders?$top=200&$select=ID")).data.value.map((one) => one.ID);
  assert.equal(ids.filter((id) => id === 1086).length, 1);
  const drafts = (await json("GET", "Orders?$filter=IsActiveEntity%20eq%20false&$top=50&$select=ID")).data.value;
  assert.ok(drafts.some((one) => one.ID === 1086));
  assert.equal(Number((await send("GET", R + "Orders/$count")).text), ids.length);
  // Prepare and Save, as Fiori elements sends them
  const prepared = await json("POST", `${draftOf(1086)}/Roastery.draftPrepare`, { SideEffectsQualifier: "" }, { "If-Match": order["@odata.etag"] });
  assert.equal(prepared.status, 200, prepared.text);
  const saved = await json("POST", `${draftOf(1086)}/Roastery.draftActivate?$select=ID,total`, {}, ANY);
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.headers.location, "../Orders(ID=1086,IsActiveEntity=true)");
  const after = (await json("GET", `${savedOf(1086)}?$expand=items`)).data;
  assert.deepEqual([after.total, after.HasDraftEntity, after.status_code], [total, false, "N"]);
  assert.equal(after.items.find((one) => one.ID === item.ID).amount, amount);
  assert.notEqual(after["@odata.etag"], before["@odata.etag"]);
  assert.equal((await json("GET", draftOf(1086))).status, 404);
  assert.equal((await json("GET", `${savedOf(1086)}/DraftAdministrativeData`)).status, 404); // no draft
});

test("takes Atscript OData's one-save sequence, If-Match: * on the draft", async () => {
  // an item's order, whether it has a draft, Edit with the caller's token
  const { data: order } = await json("GET", `${itemOf(261, true)}/order?$select=ID`);
  assert.equal(order.ID, 1093);
  assert.equal((await json("GET", `${savedOf(1093)}/DraftAdministrativeData`)).status, 404);
  const { data: saved } = await json("GET", savedOf(1093));
  const edit = await json("POST", `${savedOf(1093)}/Roastery.draftEdit`, { PreserveChanges: true }, { "If-Match": saved["@odata.etag"] });
  assert.equal(edit.status, 201, edit.text);
  // the order's and its items' changes, each with If-Match: *
  assert.equal((await json("PATCH", draftOf(1093), { note: "One save" }, ANY)).status, 200);
  assert.equal((await json("PATCH", itemOf(261), { quantityKg: 6 }, ANY)).status, 200);
  const added = await json("POST", `${draftOf(1093)}/items`, { coffee_ID: 3, quantityKg: 2 });
  assert.equal(added.status, 201, added.text);
  assert.equal(added.data.order_ID, 1093);
  assert.equal((await send("DELETE", R + itemOf(262), { headers: ANY })).status, 204);
  // Prepare and Save, without a body
  assert.equal((await send("POST", R + `${draftOf(1093)}/Roastery.draftPrepare`, { headers: ANY })).status, 200);
  const done = await send("POST", R + `${draftOf(1093)}/Roastery.draftActivate`, { headers: ANY });
  assert.equal(done.status, 200, done.text);
  const after = (await json("GET", `${savedOf(1093)}?$expand=items($select=ID,quantityKg)`)).data;
  assert.equal(after.note, "One save");
  assert.deepEqual(after.items.map(({ ID, quantityKg }) => [ID, quantityKg]).sort(), [[261, 6], [263, 10], [added.data.ID, 2]].sort());
  // the saved rows, read by key with IsActiveEntity
  const filter = q("(ID eq 1093 or ID eq 1094) and IsActiveEntity eq true");
  assert.equal((await json("GET", `Orders?$filter=${filter}&$select=ID`)).data.value.length, 2);
  // and a discard, on a draft's key
  assert.equal((await editOrder(1093)).status, 201);
  assert.equal((await send("DELETE", R + draftOf(1093), { headers: ANY })).status, 204);
});

test("refuses Edit without If-Match (428), with a stale one (412), and twice while keeping changes (409)", async () => {
  const edit = (headers, body = { PreserveChanges: true }) => json("POST", `${savedOf(1089)}/Roastery.draftEdit`, body, headers);
  const none = await edit({});
  assert.equal(none.status, 428);
  assert.deepEqual(none.data.error, refusal("428", "Precondition Required"));
  assert.equal((await edit({ "If-Match": 'W/"stale"' })).status, 412);
  const { data } = await json("GET", savedOf(1089));
  const token = { "If-Match": data["@odata.etag"] };
  assert.equal((await edit(token)).status, 201);
  const again = await edit(token);
  assert.equal(again.status, 409);
  assert.deepEqual(again.data.error, refusal("DRAFT_ALREADY_EXISTS", "A draft for this entity already exists"));
  // the draft is shared (the service has no users): PreserveChanges false replaces it
  assert.equal((await json("PATCH", draftOf(1089), { note: "Replaced" }, ANY)).status, 200);
  assert.equal((await edit(token, { PreserveChanges: false })).status, 201);
  assert.equal((await json("GET", draftOf(1089))).data.note, data.note);
  // a closed order is not edited
  const closed = await json("POST", `${savedOf(1001)}/Roastery.draftEdit`, { PreserveChanges: true }, ANY);
  assert.deepEqual([closed.status, closed.data.error.code], [400, "ORDER_CLOSED"]);
  // a draft's own steps want a token too
  assert.equal((await json("PATCH", draftOf(1089), { note: "x" })).status, 428);
  assert.equal((await json("POST", `${draftOf(1089)}/Roastery.draftPrepare`, {})).status, 428);
  assert.equal((await json("POST", `${draftOf(1089)}/Roastery.draftActivate`, {})).status, 428);
  assert.equal((await send("DELETE", R + draftOf(1089))).status, 428);
  assert.equal((await send("DELETE", R + draftOf(1089), { headers: ANY })).status, 204);
});

test("takes any value of the right type in a draft, and checks the whole order on Save, as SAP CAP does", async () => {
  assert.equal((await editOrder(1090)).status, 201);
  // a draft takes incomplete data, but not a value of another type
  assert.equal((await json("PATCH", draftOf(1090), { country_code: null }, ANY)).status, 200);
  const typed = await json("PATCH", draftOf(1090), { deliveryDate: "2026-13-45" }, ANY);
  assert.deepEqual([typed.status, typed.data.error.code, typed.data.error.target], [400, "ASSERT_DATA_TYPE", "deliveryDate"]);
  const added = (await json("POST", `${draftOf(1090)}/items`, { coffee_ID: 3 })).data;
  assert.equal(added.quantityKg, null);
  // Save: first a value missing, each on its field from the action's binding parameter, `in`
  const missing = await json("POST", `${draftOf(1090)}/Roastery.draftActivate`, {}, ANY);
  assert.equal(missing.status, 400);
  const itemKg = `in/items(ID=${added.ID},IsActiveEntity=false)/quantityKg`;
  assert.deepEqual(
    missing.data.error,
    refusal("MULTIPLE_ERRORS", "Multiple errors occurred, see details below.", "in", [
      refusal("ASSERT_MANDATORY", MISSING, "in/country_code"),
      refusal("ASSERT_MANDATORY", MISSING, itemKg),
    ]),
  );
  // the draft keeps them in DraftMessages, each target from the service root, until its field changes
  const path = "/Orders(ID=1090,IsActiveEntity=false)";
  assert.deepEqual((await draftMessages(1090)).map((one) => one.target), [`${path}/country_code`, `${path}${itemKg.slice(2)}`]);
  assert.equal((await json("PATCH", draftOf(1090), { country_code: "DE" }, ANY)).status, 200);
  assert.deepEqual((await draftMessages(1090)).map((one) => one.target), [`${path}${itemKg.slice(2)}`]);
  // then the service's rules, collected the same way
  const coffee = (await json("GET", "Coffees(3)")).data;
  assert.equal((await json("PATCH", itemOf(added.ID), { quantityKg: coffee.stockKg + 1 }, ANY)).status, 200);
  assert.equal((await json("PATCH", draftOf(1090), { deliveryDate: "2020-01-01" }, ANY)).status, 200);
  const rules = await json("POST", `${draftOf(1090)}/Roastery.draftActivate`, {}, ANY);
  assert.equal(rules.status, 400);
  const each = rules.data.error.details.map(({ code, target }) => [code, target]);
  assert.deepEqual(each, [["DELIVERY_BEFORE_ORDER", "in/deliveryDate"], ["NOT_IN_STOCK", itemKg]]);
  // one error alone is the error itself
  assert.equal((await json("PATCH", draftOf(1090), { deliveryDate: null }, ANY)).status, 200);
  const alone = await json("POST", `${draftOf(1090)}/Roastery.draftActivate`, {}, ANY);
  assert.deepEqual([alone.data.error.code, alone.data.error.target], ["NOT_IN_STOCK", itemKg]);
  assert.equal((await json("PATCH", itemOf(added.ID), { quantityKg: 1 }, ANY)).status, 200);
  const done = await json("POST", `${draftOf(1090)}/Roastery.draftActivate`, {}, ANY);
  assert.equal(done.status, 200, done.text);
  assert.equal(done.data.country_code, "DE");
});

test("makes a new order as a draft, with its café's country and city, and saves it with 201", async () => {
  const cafe = (await json("GET", "Cafes(5)")).data;
  const created = await json("POST", "Orders", { cafe_ID: 5, note: "New" });
  assert.equal(created.status, 201, created.text);
  const order = created.data;
  assert.deepEqual([order.IsActiveEntity, order.HasActiveEntity, order.status_code], [false, false, "N"]);
  assert.deepEqual([order.country_code, order.city, order.cafeName], [cafe.country_code, cafe.city, cafe.name]);
  assert.equal((await json("POST", `${draftOf(order.ID)}/items`, { coffee_ID: 3, quantityKg: 2 })).status, 201);
  assert.equal((await json("GET", savedOf(order.ID))).status, 404); // not saved yet
  assert.equal((await json("GET", `Orders(${order.ID})`)).status, 404); // its ID alone names a saved order
  const saved = await json("POST", `${draftOf(order.ID)}/Roastery.draftActivate`, {}, ANY);
  assert.equal(saved.status, 201, saved.text);
  assert.equal(saved.headers.location, `../Orders(ID=${order.ID},IsActiveEntity=true)`);
  const after = (await json("GET", `${savedOf(order.ID)}?$expand=items`)).data;
  assert.deepEqual([after.status_code, after.canConfirm, after.items.length, after.total], ["N", true, 1, after.items[0].amount]);
  // an order without a café is not saved
  const empty = (await json("POST", "Orders", {})).data;
  const refused = await json("POST", `${draftOf(empty.ID)}/Roastery.draftActivate`, {}, ANY);
  assert.deepEqual(refused.data.error.details.map((one) => one.target), ["in/country_code", "in/cafe_ID"]);
  assert.equal((await send("DELETE", R + draftOf(empty.ID), { headers: ANY })).status, 204);
});

test("discards a draft: the saved order and its items are as they were", async () => {
  const before = (await json("GET", `${savedOf(1092)}?$expand=items`)).data;
  assert.equal((await editOrder(1092)).status, 201);
  assert.equal((await json("PATCH", draftOf(1092), { note: "Gone" }, ANY)).status, 200);
  assert.equal((await send("DELETE", R + itemOf(before.items[0].ID), { headers: ANY })).status, 204);
  assert.equal((await json("GET", savedOf(1092))).data.HasDraftEntity, true);
  assert.equal((await send("DELETE", R + draftOf(1092), { headers: ANY })).status, 204);
  const after = (await json("GET", `${savedOf(1092)}?$expand=items`)).data;
  assert.deepEqual([after.note, after.total, after.HasDraftEntity, after.items.length], [before.note, before.total, false, before.items.length]);
  assert.equal((await json("GET", `${draftOf(1092)}/items?$top=20`)).data.value.length, 0);
});

test("runs an order's actions on the saved order while it has a draft; Save keeps its status, and its items once confirmed", async () => {
  assert.equal((await editOrder(1094)).status, 201);
  assert.equal((await json("POST", `${savedOf(1094)}/Roastery.confirm`)).data.status_code, "C");
  assert.equal((await json("PATCH", draftOf(1094), { note: "Confirmed meanwhile" }, ANY)).status, 200);
  const saved = await json("POST", `${draftOf(1094)}/Roastery.draftActivate`, {}, ANY);
  assert.deepEqual([saved.status, saved.data.status_code, saved.data.canShip], [200, "C", true]);
  // a confirmed order changes, but not its items
  assert.equal((await editOrder(1094)).status, 201);
  const [item] = (await json("GET", `${draftOf(1094)}/items?$top=1`)).data.value;
  assert.equal((await json("PATCH", itemOf(item.ID), { quantityKg: 1 }, ANY)).status, 200);
  const locked = await json("POST", `${draftOf(1094)}/Roastery.draftActivate`, {}, ANY);
  assert.deepEqual(
    locked.data.error,
    refusal("ORDER_LOCKED", "Order 1094 is confirmed; its items are locked", `in/items(ID=${item.ID},IsActiveEntity=false)/quantityKg`),
  );
  assert.equal((await send("DELETE", R + draftOf(1094), { headers: ANY })).status, 204);
  // the $apply reads count saved orders only, drafts or not
  const count = async () => (await json("GET", OVERVIEW[0])).data.value.reduce((sum, one) => sum + one.orders, 0);
  const before = await count();
  assert.equal((await editOrder(1095)).status, 201);
  assert.equal(await count(), before);
  assert.equal((await send("DELETE", R + draftOf(1095), { headers: ANY })).status, 204);
});

test("answers Fiori elements' draft requests in a $batch: a change and its side effects, then Prepare and Save", async () => {
  assert.equal((await editOrder(1087)).status, 201);
  const [item] = (await json("GET", `${draftOf(1087)}/items?$top=1`)).data.value;
  const { data: order } = await json("GET", draftOf(1087));
  const select = "$select=DraftMessages,HasActiveEntity,HasDraftEntity,ID,IsActiveEntity,total&$expand=DraftAdministrativeData($select=DraftIsCreatedByMe,DraftUUID,InProcessByUser)";
  const change = await batch(
    batchBody([
      [
        ["PATCH", itemOf(item.ID), JSON.stringify({ quantityKg: item.quantityKg + 1 }), { "If-Match": item["@odata.etag"] }],
        ["GET", `${draftOf(1087)}?$select=total`],
        ["GET", `${draftOf(1087)}/items(ID=${item.ID},IsActiveEntity=false)?$select=amount,coffeeName,unitPrice`],
      ],
    ]),
  );
  assert.deepEqual(partStatuses(change.text), [200, 200, 200], change.text.slice(0, 400));
  const save = await batch(
    batchBody([
      [
        ["POST", `${draftOf(1087)}/Roastery.draftPrepare`, JSON.stringify({ SideEffectsQualifier: "" }), { "If-Match": order["@odata.etag"] }],
        ["POST", `${draftOf(1087)}/Roastery.draftActivate?${select}`, "{}", ANY],
      ],
    ]),
  );
  assert.deepEqual(partStatuses(save.text), [200, 200], save.text.slice(0, 400));
  const answer = partBodies(save.text).at(-1);
  assert.deepEqual([answer.IsActiveEntity, answer.HasDraftEntity, answer.DraftAdministrativeData], [true, false, null]);
  // the list, as Fiori elements reads it: own drafts and the saved orders without one
  const list = `Orders?$count=true&$select=ID,IsActiveEntity&$expand=DraftAdministrativeData($select=DraftUUID,InProcessByUser)&$filter=${q("(IsActiveEntity eq false or SiblingEntity/IsActiveEntity eq null)")}&$top=30`;
  assert.equal((await json("GET", list)).status, 200);
});

test("creates a row, and refuses one beyond its set's cap with 507", async () => {
  assert.equal((await json("POST", "Cafes", { name: "Guard Test", country_code: "CH", city: "Bern" })).status, 201);
  const count = Number((await send("GET", R + "Cafes/$count")).text);
  // fill Cafés up to the cap, 50 a $batch (a visitor writes at most 60 a minute)
  for (let left = ROWS.Cafes - count; left > 0; left -= 50) {
    const cafes = Array.from({ length: Math.min(50, left) }, (_, i) => ({ name: `Filler ${left}-${i}`, country_code: "CH" }));
    assert.equal((await batch(batchBody(cafes.map((cafe) => [["POST", "Cafes", JSON.stringify(cafe)]])))).status, 200);
  }
  assert.equal(Number((await send("GET", R + "Cafes/$count")).text), ROWS.Cafes);
  const refused = await json("POST", "Cafes", { name: "One too many", country_code: "CH" });
  assert.equal(refused.status, 507);
  assert.match(refused.data.error.message, /resets/);
  assert.equal((await batch(batchBody([[["POST", "Cafes", JSON.stringify({ name: "Also one too many" })]]]))).status, 507);
});

/** The client a request straight from `ip` counts against. */
const counted = (ip) => clientOf(ip, undefined, addressList());

test("counts an IPv6 visitor by its /64, an IPv4 one by its address", async () => {
  assert.equal(counted("203.0.113.7"), "203.0.113.7");
  assert.equal(counted("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(counted("2001:db8:1:2::7"), "2001:db8:1:2::/64");
  assert.equal(counted("2001:0DB8:0001:0002:00ab:cd:ef:1"), "2001:db8:1:2::/64");
  // the burst cap is 20 a second: 20 requests from one address of a /64, then the 21st from another
  await new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000))); // at the start of a second
  const from = (ip) => send("GET", R + "Currencies?$top=1", {}, ip);
  const first = await Promise.all(Array.from({ length: 20 }, () => from("2001:db8:1:2::1")));
  assert.ok(first.every((res) => res.status === 200));
  assert.equal((await from("2001:db8:1:2:ffff:ffff:ffff:ffff")).status, 429); // the same /64
  assert.equal((await from("2001:db8:1:3::1")).status, 200); // the next /64
  await Promise.all(Array.from({ length: 20 }, () => from("203.0.113.1")));
  assert.equal((await from("203.0.113.2")).status, 200); // IPv4 neighbours are visitors of their own
});

test("counts an IPv6 visitor alike however its address is spelled", () => {
  assert.equal(counted("1::2:3:4:5:1.2.3.4"), "1:0:2:3::/64"); // an IPv4 tail is two groups
  assert.equal(counted("1:0:2:3:4:5:102:304"), "1:0:2:3::/64");
  assert.equal(counted("2001:DB8:0:0:0::1"), "2001:db8:0:0::/64");
  assert.equal(counted("fe80::1%eth0"), "fe80:0:0:0::/64");
  assert.equal(counted("::FFFF:203.0.113.7"), "203.0.113.7");
  assert.equal(counted("::ffff:cb00:7107"), "203.0.113.7"); // the same IPv4-mapped address, in hex
});

test("counts a client's own requests by its address, unless TRUSTED_CLIENTS lists it", async () => {
  // The tests' service trusts no client; a second one trusts 127.0.0.1, the address the tests send from,
  // listed in another spelling.
  const trusted = await start({ TRUSTED_CLIENTS: "10.9.9.9, ::FFFF:127.0.0.1 " });
  try {
    const from = (to, ip) => send("GET", R + "Currencies?$top=1", { to }, ip);
    await from(trusted.port); // warm up, as a visitor of its own
    // the burst cap is 20 a second: 20 requests at once, then the 21st, all at the start of a second
    const twentyOne = async (to, ip) => {
      const first = await Promise.all(Array.from({ length: 20 }, () => from(to, ip)));
      assert.ok(first.every((res) => res.status === 200));
      return (await from(to, ip)).status;
    };
    await new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000)));
    const [untrusted, own, named] = await Promise.all([
      twentyOne(port, null), // a client that is not trusted, naming no visitor: counted by its address
      twentyOne(trusted.port, null), // a trusted client's own requests: no per-visitor limits
      twentyOne(trusted.port, "203.0.113.9"), // a visitor a trusted client names: counted as that visitor
    ]);
    assert.deepEqual({ untrusted, own, named }, { untrusted: 429, own: 200, named: 429 });
    // the guard still checks a trusted client's requests
    assert.equal((await send("GET", R + "OrderItems", { to: trusted.port }, null)).status, 400);
    // its own requests in progress are not held to CAPS.clientInFlight
    const held = await Promise.all(Array.from({ length: CAPS.clientInFlight }, () => stall({ ip: null, to: trusted.port })));
    try {
      assert.equal((await send("GET", R + "Currencies?$top=1", { to: trusted.port }, null)).status, 200);
    } finally {
      held.forEach(({ socket }) => socket.destroy());
    }
    // and its own calls of the reset route share one budget, so guesses stay slow
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 2000) await new Promise((resolve) => setTimeout(resolve, left)); // all in one minute's window
    const reset = () => send("POST", R + "$metadata/reload", { headers: { "x-reset-token": "guess" }, to: trusted.port }, null);
    for (let i = 0; i < parseInt(RATES.resets, 10); i++) assert.equal((await reset()).status, 404);
    assert.equal((await reset()).status, 429);
  } finally {
    trusted.service.kill();
  }
});

test("counts a request against the visitor a loopback or trusted peer names, else against the peer", () => {
  const trusted = addressList("10.0.0.5");
  const cases = [
    // [peer, X-Forwarded-For, the client counted]
    ["203.0.113.5", undefined, "203.0.113.5"],
    ["203.0.113.5", "198.51.100.7", "203.0.113.5"], // a remote peer names no visitor
    ["::ffff:203.0.113.5", undefined, "203.0.113.5"],
    ["::ffff:203.0.113.5", "198.51.100.7", "203.0.113.5"],
    ["2001:db8:1:2::5", "198.51.100.7", "2001:db8:1:2::/64"],
    ["127.0.0.1", undefined, "127.0.0.1"],
    ["127.0.0.1", "198.51.100.7", "198.51.100.7"],
    ["127.0.0.1", "192.0.2.1, 198.51.100.7", "198.51.100.7"], // the right-most entry, the one the proxy adds
    ["::ffff:127.0.0.1", "198.51.100.7", "198.51.100.7"],
    ["::1", undefined, "0:0:0:0::/64"],
    ["::1", "2001:db8:1:2::7", "2001:db8:1:2::/64"],
    ["10.0.0.5", undefined, undefined], // a trusted client's own request
    ["10.0.0.5", "198.51.100.7", "198.51.100.7"],
    ["::ffff:10.0.0.5", undefined, undefined],
    ["::ffff:10.0.0.5", "198.51.100.7", "198.51.100.7"],
    // an entry that is not an IP address counts against the peer
    ["127.0.0.1", "198.51.100.7,", "127.0.0.1"],
    ["127.0.0.1", "198.51.100.7:5000", "127.0.0.1"],
    ["127.0.0.1", "", "127.0.0.1"],
    ["10.0.0.5", "unknown", "10.0.0.5"],
    ["10.0.0.5", "198.51.100.7, ", "10.0.0.5"],
  ];
  for (const [peer, header, client] of cases) assert.equal(clientOf(peer, header, trusted), client, `${peer} ${header}`);
  // a TRUSTED_CLIENTS entry matches its address in any spelling
  const listed = addressList(" 2001:DB8:0:0::1 , ::FFFF:10.0.0.6,");
  for (const peer of ["2001:db8::1", "10.0.0.6", "::ffff:10.0.0.6"]) assert.equal(clientOf(peer, undefined, listed), undefined, peer);
});

/** Sends a GET as `ip` until it is served, at most 20 times: the service is free again. */
async function servedAgain(ip = newVisitor()) {
  let res;
  for (let i = 0; i < 20 && res?.status !== 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    res = await send("GET", R + "Currencies?$top=1", {}, ip);
  }
  return res.status;
}

test("answers 429 to a client's request past CAPS.clientInFlight in progress, before it reads its body", async () => {
  const ip = newVisitor();
  const held = await Promise.all(Array.from({ length: CAPS.clientInFlight }, () => stall({ ip })));
  try {
    const { socket, answer } = await stall({ expect: false, ip });
    held.push({ socket });
    assert.match(answer, TOO_MANY);
    assert.match(answer, /\r\nretry-after: 1\r\n/i);
    assert.equal((await send("GET", R + "Currencies?$top=1")).status, 200); // another visitor is served
  } finally {
    held.forEach(({ socket }) => socket.destroy());
  }
  assert.equal(await servedAgain(ip), 200);
});

test("answers 503 to one more request while CAPS.inFlight are in progress, before it reads its body", async () => {
  const stalled = [];
  try {
    // in waves of 64, so the connections fit in the listen backlog
    while (stalled.length < CAPS.inFlight) {
      const wave = Math.min(64, CAPS.inFlight - stalled.length);
      stalled.push(...(await Promise.all(Array.from({ length: wave }, () => stall()))));
    }
    const { socket, answer } = await stall({ expect: false });
    stalled.push({ socket });
    assert.match(answer, BUSY);
  } finally {
    stalled.forEach(({ socket }) => socket.destroy());
  }
  assert.equal(await servedAgain(), 200);
});

test("keeps the shared write budget while fresh /64s fill the rate limiter's store", async () => {
  const clock = { now: () => 1_000_000 }; // one window throughout
  const limiter = new RateLimiter({ store: new RateLimitStoreMemory({ ...RATE_STORE, clock }), clock });
  const spend = (scope, subject) => limiter.check(scope, subject, [RATES[scope]]);
  const all = parseInt(RATES["all-writes"], 10);
  for (let i = 0; i < all; i++) assert.ok((await spend("all-writes", "all")).allowed);
  assert.equal((await spend("all-writes", "all")).allowed, false);
  for (let i = 0; i < RATE_STORE.maxEntries; i++) {
    await spend("writes", counted(`2001:db8:${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}::1`));
  }
  assert.equal((await spend("all-writes", "all")).allowed, false); // still spent, not evicted and so reset
});

test("reads every $batch body it accepts as the mock's own parser does", () => {
  const { parseBatch, BatchContent } = createRequire(import.meta.url)("@sap-ux/fe-mockserver-core/dist/router/batchParser.js");
  const theMock = (text) => {
    const requests = [];
    const walk = (batch) => batch.parts.forEach((part) => (part.parts ? walk(part) : requests.push(part)));
    walk(parseBatch(new BatchContent(text), "batch_t"));
    return requests.map(({ method, url, body = "" }) => [method, url.slice(1), body === "" ? "" : JSON.stringify(body)]);
  };
  const json = (text) => (text === "" ? "" : JSON.stringify((() => { try { return JSON.parse(text); } catch { return text; } })()));
  const bases = [
    batchBody([["GET", "Coffees?$top=1"], ["GET", "Cafes"]]),
    batchBody([[["PATCH", "Cafes(1)", '{"city":"x"}'], ["POST", "Cafes", '{"name":"y"}']], ["GET", "Orders"]]),
  ];
  const noise = ["", "--batch_t", "--batch_t--", "--batch_tX", "--changeset_t", "--changeset_t--", "x", "GET Coffees HTTP/1.1",
    "GET Coffees", "Content-Type: application/http", "Content-Type: multipart/mixed; boundary=changeset_t", "--batch_t: x", "{}", " "];
  let seed = 7; // a seeded generator, so a failure repeats
  const random = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
  let accepted = 0;
  for (let i = 0; i < 20_000; i++) {
    const lines = bases[random(2)].split("\r\n");
    for (let edits = 1 + random(3); edits > 0; edits--) {
      const at = random(lines.length + 1);
      const change = random(4);
      if (change === 0) lines.splice(at, 0, noise[random(noise.length)]);
      else if (change === 1) lines.splice(at, 1);
      else if (change === 2 && at < lines.length) lines[at] += noise[random(noise.length)];
      else if (at < lines.length) lines[at] = lines[at].slice(0, random(lines[at].length + 1));
    }
    const text = lines.join(random(5) ? "\r\n" : "\n");
    let guard;
    try {
      guard = batchRequests(text, BATCH_TYPE["content-type"]).map(({ method, target, body }) => [method, target, json(body)]);
    } catch (error) {
      assert.ok(error.status, error); // a refusal, not a crash
      continue;
    }
    accepted++;
    assert.deepEqual(theMock(text), guard, JSON.stringify(text));
  }
  assert.ok(accepted > 1000, `${accepted} accepted`);
});

test("rate-limits the reset route per visitor, before it compares the token", async () => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 2000) await new Promise((resolve) => setTimeout(resolve, left)); // all in one minute's window
  const ip = newVisitor();
  const reset = (token) => send("POST", R + "$metadata/reload", { headers: { "x-reset-token": token } }, ip);
  for (let i = 0; i < parseInt(RATES.resets, 10); i++) assert.equal((await reset("guess")).status, 404);
  const refused = await reset(TOKEN);
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers["retry-after"]) > 0);
});

test("resets the data with the token, drafts and all", async () => {
  assert.equal((await editOrder(1096)).status, 201);
  assert.equal((await json("GET", "Orders?$filter=IsActiveEntity%20eq%20false&$top=1")).data.value.length, 1);
  assert.equal((await send("POST", R + "$metadata/reload", { headers: { "x-reset-token": TOKEN } })).status, 200);
  assert.equal((await json("GET", "Orders?$filter=IsActiveEntity%20eq%20false&$top=1")).data.value.length, 0);
  assert.equal((await json("GET", savedOf(1096))).data.HasDraftEntity, false);
  assert.equal(Number((await send("GET", R + "Cafes/$count")).text), 24);
  assert.equal((await json("GET", "Coffees(5)")).data.active, true);
});

test("keeps its memory flat over filtered reads, operation calls and resets", async () => {
  const used = async () => {
    child.send("gc");
    return (await once(child, "message"))[0];
  };
  const calls = batchBody(Array.from({ length: 100 }, () => ["GET", "bestsellers(weeks=12,count=5)"]));
  const round = async () => {
    for (let i = 0; i < 5; i++) assert.equal((await send("GET", R + SOLD)).status, 200);
    for (let i = 0; i < 2; i++) assert.equal((await batch(calls)).status, 200);
    assert.equal((await send("POST", R + "$metadata/reload", { headers: { "x-reset-token": TOKEN } })).status, 200);
  };
  await round(); // what the first of each keeps for good
  const before = await used();
  for (let i = 0; i < 4; i++) await round();
  // Each read of the Sold column kept 3.6 MB, each operation call and reset a copy of a handler file.
  const grown = (await used()) - before;
  assert.ok(grown < 2 * 2 ** 20, `the memory in use grew by ${(grown / 2 ** 20).toFixed(1)} MB`);
});
