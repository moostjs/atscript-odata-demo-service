// Regression tests for the guard (guard.mjs) and the server around it: `pnpm test`.
// Starts the service on a free port. Every hostile request must be refused before the mock sees it,
// each within 200 ms, a write its $metadata does not allow is refused as SAP CAP refuses it
// (service/input.js), and the requests the apps send must still work.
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
import { addressList, clientOf, visitorOf } from "./visitor.mjs";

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
  "DELETE of an order": ["DELETE", R + "Orders(1001)", {}, 405],
  "POST to a code list": post("Countries", '{"code":"XX"}', 405),
  "PATCH of a code list row": write("PATCH", "Countries('CO')", '{"name":"X"}', 405),
  "PUT": write("PUT", "Cafes(1)", "{}", 405),
  // a row's values are the service's input check's (below); these the mock acts on before it
  "a key in a new row": post("Cafes", '{"ID":1,"name":"x","country_code":"CH"}', 400),
  "a part with a key in a new row": parts([[["POST", "Cafes", '{"ID":null,"name":"x","country_code":"CH"}']]], 400),
  "a navigation in a row (a deep write)": post("Orders", '{"cafe_ID":1,"items":[{"coffee_ID":3,"quantityKg":1}]}', 400),
  "an @odata.bind in a row": write("PATCH", "Orders(1079)", '{"cafe@odata.bind":"Cafes(2)"}', 400),
  "an instance annotation in a row": post("Cafes", '{"name":"x","country_code":"CH","@odata.etag":"W/\\"x\\""}', 400),
  "an object for an action's string": post("Orders(1079)/Roastery.cancel", '{"reason":{"a":1}}', 400),
  "a string for an action's integer": post("receiveBeans", '{"coffee":"3","kg":10}', 400),
  "an array body": post("Cafes", "[]", 400),
  "broken JSON": post("Cafes", '{"name":', 400),
  "a text/plain body": ["POST", R + "Cafes", { headers: { "content-type": "text/plain" }, body: "abc" }, 415],
  "a PATCH without a body": ["PATCH", R + "Cafes(1)", {}, 400],
  "a body over 256 KB": post("Cafes", JSON.stringify({ name: "x".repeat(300_000) }), 413),
  "an action parameter over its MaxLength": post("Orders(1079)/Roastery.cancel", JSON.stringify({ reason: "x".repeat(81) }), 400),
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
  "a query option on a bound action": post("Orders(1079)/Roastery.confirm?$select=ID", "", 400),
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
  "an order's items without $top": get("Orders(1091)/items", 400),
  "a list by more than its keys, without $top": get(`Orders?$filter=${q("(ID eq 1076 or status_code eq 'C')")}`, 400),
  "a part that reads a list without $top": parts([["GET", "OrderItems"]], 400),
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
    ["POST", "Orders(9999)/Roastery.confirm", "", 404],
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
  assert.equal((await send("GET", R + "Orders(1091)/items?$top=20")).status, 200); // a list
  assert.equal((await send("GET", R + "OrderItems(1)/order")).status, 200); // one row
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

test("reads a row by key, an order with its items and the Sold column's or-chain", async () => {
  assert.equal((await json("GET", "Coffees(3)?$select=ID,name")).data.ID, 3);
  assert.equal((await json("GET", "Coffees(ID=3)")).data.ID, 3); // the form the clients send
  assert.ok((await json("GET", "Orders(1091)?$expand=items")).data.items.length > 0);
  const sold = await json("GET", SOLD);
  assert.equal(sold.status, 200);
  assert.ok(sold.data.value.length > 0);
});

test("answers the overview's three $apply reads", async () => {
  for (const path of OVERVIEW) {
    const { status, data } = await json("GET", path);
    assert.equal(status, 200, path);
    assert.ok(data.value.length > 0, path);
  }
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
  assert.equal((await json("POST", "Orders(ID=1079)/Roastery.confirm")).data.status_code, "C");
  assert.equal((await json("POST", "Orders(1076)/Roastery.ship")).data.status_code, "S");
  assert.equal((await json("POST", "Orders(1082)/Roastery.cancel", { reason: "test" })).data.status_code, "X");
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
  const order = (await json("POST", "Orders", { cafe_ID: 3, city: "" })).data;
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
  assert.equal((await json("POST", "Orders", { cafe_ID: 3 })).status, 201);
});

test("refuses a value of the wrong type, on its field (ASSERT_DATA_TYPE)", async () => {
  const number = "a number with at most 7 digits before the point and 2 after";
  const cases = [
    ["POST", "Coffees", { ...COFFEE, price: "abc" }, "price", `Value abc is not ${number}`],
    ["POST", "Coffees", { ...COFFEE, stockKg: "abc" }, "stockKg", "Value abc is not a whole number"],
    ["POST", "Coffees", { ...COFFEE, name: 5 }, "name", "Value 5 is not a text of at most 60 characters"],
    ["POST", "Coffees", { ...COFFEE, name: { a: 1 } }, "name", 'Value {"a":1} is not a text of at most 60 characters'],
    ["POST", "Coffees", { ...COFFEE, active: "yes" }, "active", "Value yes is not true or false"],
    ["POST", "Orders", { cafe_ID: 1, orderDate: "2026-13-45" }, "orderDate", "Value 2026-13-45 is not a date (YYYY-MM-DD)"],
    ["POST", "OrderItems", { order_ID: "1084", coffee_ID: 3, quantityKg: 1 }, "order_ID", "Value 1084 is not a whole number"],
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
  const order = (await json("POST", "Orders", { cafe_ID: 3, status_code: "S", total: 99 })).data;
  assert.deepEqual([order.status_code, order.total], ["N", 0]);
  const patch = { status_code: "S", total: 99, canShip: true, cafeName: "Elsewhere", note: "Computed test" };
  const res = await json("PATCH", `Orders(${order.ID})`, patch, { "If-Match": order["@odata.etag"] });
  assert.equal(res.status, 200, res.text);
  const after = (await json("GET", `Orders(${order.ID})`)).data;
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
  let order = (await json("POST", "Orders", { cafe_ID: 3 })).data;
  for (const patch of [{ cafe_ID: 4, note: "Ring twice" }, { cafe_ID: null }]) {
    const res = await json("PATCH", `Orders(${order.ID})`, patch, { "If-Match": order["@odata.etag"] });
    assert.equal(res.status, 200, res.text);
    order = res.data;
  }
  const after = (await json("GET", `Orders(${order.ID})`)).data;
  assert.deepEqual([after.cafe_ID, after.cafeName, after.note], [3, order.cafeName, "Ring twice"]);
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

test("holds an order to 20 items", async () => {
  const item = { order_ID: 1084, coffee_ID: 3, quantityKg: 1 }; // 1084 is a new order
  const items = (await json("GET", "OrderItems?$top=1&$filter=order_ID%20eq%201084&$count=true")).data["@odata.count"];
  for (let i = items; i < 20; i++) assert.equal((await json("POST", "OrderItems", item)).status, 201);
  const refused = await json("POST", "OrderItems", item);
  assert.equal(refused.status, 400);
  assert.equal(refused.data.error.code, "ORDER_FULL");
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

test("counts an IPv6 visitor by its /64, an IPv4 one by its address", async () => {
  assert.equal(visitorOf("203.0.113.7"), "203.0.113.7");
  assert.equal(visitorOf("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(visitorOf("2001:db8:1:2::7"), "2001:db8:1:2::/64");
  assert.equal(visitorOf("2001:0DB8:0001:0002:00ab:cd:ef:1"), "2001:db8:1:2::/64");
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
  assert.equal(visitorOf("1::2:3:4:5:1.2.3.4"), "1:0:2:3::/64"); // an IPv4 tail is two groups
  assert.equal(visitorOf("1:0:2:3:4:5:102:304"), "1:0:2:3::/64");
  assert.equal(visitorOf("2001:DB8:0:0:0::1"), "2001:db8:0:0::/64");
  assert.equal(visitorOf("fe80::1%eth0"), "fe80:0:0:0::/64");
  assert.equal(visitorOf("::FFFF:203.0.113.7"), "203.0.113.7");
  assert.equal(visitorOf("::ffff:cb00:7107"), "203.0.113.7"); // the same IPv4-mapped address, in hex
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
    ["::1", undefined, visitorOf("::1")],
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
    await spend("writes", visitorOf(`2001:db8:${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}::1`));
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

test("resets the data with the token", async () => {
  assert.equal((await send("POST", R + "$metadata/reload", { headers: { "x-reset-token": TOKEN } })).status, 200);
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
