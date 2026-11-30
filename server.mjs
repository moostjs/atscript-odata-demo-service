// The Roastery OData v4 service: the open-source mock server @sap-ux/fe-mockserver-core (Apache-2.0)
// serving ./service, behind the guard in guard.mjs. ./service holds the $metadata the mock serves as
// it is (roastery.xml, which guard.mjs also reads its allowlists from), the rows of the code lists
// (*.json), the seed of the four writable sets (seed/*.json) and the handlers (*.js).
//
//   pnpm start    env: PORT (4010), HOST (127.0.0.1), RESET_MINUTES (30), RESET_TOKEN (random),
//                      TRUSTED_CLIENTS (none; see clientOf below)
//
// A request goes through, in this order (admit), with the limits in guard.mjs:
//  1. the guard's check of its URL and headers, and no body on GET, HEAD or DELETE;
//  2. the rate limits per client (RATES, with aooth's RateLimiter in memory), on the headers alone;
//  3. its body, read here (at most CAPS.body) and checked by the guard; each part of a $batch is
//     checked as a request and charged as one;
//  4. room in the set for a new row (ROWS), then the mock.
// The shared data goes back to the seed every RESET_MINUTES on the clock, and on
// `POST /odata/v4/roastery/$metadata/reload` with the header `x-reset-token: <RESET_TOKEN>`.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { RateLimiter, RateLimitStoreMemory } from "@aooth/auth";

import { BODYLESS, CAPS, RATE_STORE, RATES, ROOT, ROWS, Refusal, check, checkBody } from "./guard.mjs";
import { lineLogger } from "./log.mjs";
import { visitorOf } from "./visitor.mjs";

// One short line an entry, a few a minute (log.mjs): the mock's parsers log whole error objects.
console.error = console.warn = lineLogger(process.stderr);
console.log = console.info = lineLogger(process.stdout);

const require = createRequire(import.meta.url);
const FEMockserver = require("@sap-ux/fe-mockserver-core").default;
const FileSystemLoader = require("@sap-ux/fe-mockserver-core/dist/plugins/fileSystemLoader.js").default;

/** The mock's file loader, but it loads each handler file once. The mock's own loads the file afresh at
 *  every reset and at every call of an unbound operation (EntityContainer.js), and Node keeps every copy. */
class LoadOnce extends FileSystemLoader {
  async loadJS(path) {
    const loaded = require(path);
    return loaded.default ?? loaded;
  }
}

const PORT = Number(process.env.PORT ?? 4010);
const HOST = process.env.HOST ?? "127.0.0.1";
const RESET_MINUTES = Number(process.env.RESET_MINUTES ?? 30);
const RESET_TOKEN = process.env.RESET_TOKEN || randomUUID();

const file = (path) => fileURLToPath(new URL(path, import.meta.url));
const silent = () => {};
const logger = { info: silent, warn: silent, error: silent, debug: silent, verbose: silent, silly: silent, perf: silent };
const mock = new FEMockserver({
  services: [
    { urlPath: ROOT, metadataPath: file("service/roastery.xml"), mockdataPath: file("service"), validateETag: true, logger },
  ],
  logger,
  watch: false,
  fileLoader: LoadOnce,
});
await mock.isReady;
const router = mock.getRouter();
const service = mock.getServiceRegistry().getService(ROOT);
// The mock looks up each literal of a $filter as a property, again for every row, and the EDMX converter
// keeps each miss in `diagnostics`, which nothing reads or clears, a reset neither: one read of the Sold
// column kept 3.6 MB, and a long session ran out of memory. The misses are dropped.
service.getMetadata().metadata.diagnostics.push = () => 0;
const landing = readFileSync(file("landing.html"), "utf8").replaceAll("{{RESET_MINUTES}}", String(RESET_MINUTES));

function fail(res, status, message, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ error: { code: String(status), message } }));
}

/** The mock answers some failures in plain text (a filter it cannot parse, a key it does not have, an
 *  exception in a handler): those go out as short JSON errors too. Its OData errors, JSON already, pass. */
function errorsAsJson(res) {
  const { write, end } = res;
  const plain = () => res.statusCode >= 400 && !res.headersSent && !/json/.test(String(res.getHeader("content-type")));
  const answer = (text) => {
    res.removeHeader("content-length"); // the mock's, for its own text
    fail(res, res.statusCode, text ? String(text).slice(0, 200) : "Not found");
  };
  res.write = (chunk, ...rest) => {
    if (!plain()) return write.call(res, chunk, ...rest);
    answer(chunk);
    return true;
  };
  res.end = (chunk, ...rest) => {
    if (!plain()) return end.call(res, chunk, ...rest);
    answer(chunk);
    return res;
  };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > CAPS.body) throw new Refusal(413, "Request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Whom the rate limits count. A client on this host (a reverse proxy) or a trusted one may name the
// visitor as the right-most X-Forwarded-For entry; from any other, the client is the peer.
// TRUSTED_CLIENTS lists, comma-separated, the addresses of clients that limit each visitor themselves,
// such as an app server in front of the service: a request of their own, naming no visitor, spends
// only the budgets all clients share. An IPv6 visitor is counted by its /64 (visitor.mjs).
const LOOPBACK = new Set(["127.0.0.1", "::1"]);
const TRUSTED = new Set((process.env.TRUSTED_CLIENTS ?? "").split(",").map((address) => address.trim()).filter(Boolean));
/** The client a request counts against, or undefined for a trusted client's own request. */
const clientOf = (req) => {
  const peer = (req.socket.remoteAddress ?? "").replace(/^::ffff:(?=[\d.]+$)/, ""); // an IPv4 peer on an IPv6 socket
  const trusted = TRUSTED.has(peer);
  const header = String(req.headers["x-forwarded-for"] ?? "");
  const forwarded = (trusted || LOOPBACK.has(peer)) && header.split(",").pop().trim();
  if (forwarded) return visitorOf(forwarded);
  return trusted ? undefined : visitorOf(peer);
};

const limiter = new RateLimiter({ store: new RateLimitStoreMemory(RATE_STORE) });

/** Spends a client's budgets (RATES), or throws a 429: the burst cap counts HTTP requests, the minute
 *  budgets count request lines (the parts of a $batch). The first refusal stops the count, so a
 *  refused client spends no more of the budget all clients share. A trusted client's own request
 *  (`client` undefined) spends only that one. */
async function charge(client, { burst = 0, requests = 0, writes = 0, resets = 0 }) {
  const spends = [
    ["burst", client, burst],
    ["requests", client, requests],
    ["writes", client, writes],
    ["all-writes", "all", writes],
    ["resets", client, resets],
  ];
  for (const [scope, subject, count] of spends) {
    if (subject === undefined) continue;
    for (let i = 0; i < count; i++) {
      const decision = await limiter.check(scope, subject, [RATES[scope]]);
      if (decision.allowed) continue;
      const wait = String(Math.ceil(decision.retryAfterMs / 1000));
      throw new Refusal(429, `Too many requests; try again in ${wait} s`, { "retry-after": wait });
    }
  }
}

/** A new row needs room in its set. 507 (Insufficient Storage), not 429: waiting a second does not
 *  help, only the next reset does, and the apps read a 429 as "slow down". */
async function checkRoom(requests) {
  const adds = new Map();
  for (const { addsTo } of requests) if (addsTo) adds.set(addsTo, (adds.get(addsTo) ?? 0) + 1);
  for (const [set, count] of adds) {
    const store = (await service.getMockEntitySet(set)).getMockData("tenant-default");
    if ((await store.getAllEntries(undefined, true)).length + count > (ROWS[set] ?? 0)) {
      const message = `The demo data is full: at most ${ROWS[set]} ${set} until it resets, every ${RESET_MINUTES} minutes`;
      throw new Refusal(507, message);
    }
  }
}

const WRITES = new Set(["POST", "PATCH", "PUT", "DELETE"]);

/** Steps 1 to 4 above, for a request to the service: throws a Refusal, or leaves `req` ready for the mock. */
async function admit(req) {
  const { method, url, headers } = req;
  const request = check(method, url.slice(ROOT.length + 1), headers);
  // The guard reads no body on these, so the mock's own body parser would read one nothing checked.
  const hasBody = Number(headers["content-length"] ?? 0) > 0 || headers["transfer-encoding"] !== undefined;
  if (BODYLESS.has(method) && hasBody) throw new Refusal(400, `A ${method} request has no body`);
  const client = clientOf(req);
  const batch = request.path === "$batch";
  await charge(client, { burst: 1, requests: 1, writes: WRITES.has(method) && !batch ? 1 : 0 });

  let requests = [request];
  if (!BODYLESS.has(method)) {
    const body = await readBody(req);
    requests = checkBody(request, body.toString("utf8"), headers["content-type"] ?? "");
    if (batch) {
      // The $batch itself was charged above as its first request line.
      await charge(client, { requests: requests.length - 1, writes: requests.filter((r) => WRITES.has(r.method)).length });
    }
    // A bodyless POST (an action without parameters) must still read as JSON to the mock.
    if (method === "POST" && body.length === 0) req.headers["content-type"] = "application/json";
    // The mock takes the body as it is: its body parser skips a request already read (`_body`).
    req.body = body.length ? body : null;
    req._body = true;
  }
  await checkRoom(requests);
}

const reset = () => service.reloadData();
const digest = (token) => createHash("sha256").update(String(token ?? "")).digest();
const RESET_DIGEST = digest(RESET_TOKEN);

const server = createServer(async (req, res) => {
  try {
    const { method, url, headers } = req;
    if (url === "/" && (method === "GET" || method === "HEAD")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(method === "GET" ? landing : undefined);
    }
    // The guard answers the reset itself, for this one path and the token (compared in constant
    // time, after the visitor's reset budget is charged, so guesses are slow); the mock's own reload
    // route is never reached.
    if (url === `${ROOT}/$metadata/reload` && method === "POST") {
      await charge(clientOf(req), { resets: 1 });
      if (!timingSafeEqual(digest(headers["x-reset-token"]), RESET_DIGEST)) throw new Refusal(404, "Not found");
      reset();
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ message: "The data is back to the seed" }));
    }
    if (!url.startsWith(`${ROOT}/`)) throw new Refusal(404, "Not found");

    await admit(req);
    errorsAsJson(res);
    router(req, res, (err) => {
      if (res.headersSent) return res.end();
      fail(res, err ? 500 : 404, err ? "Internal error" : "Not found");
    });
  } catch (err) {
    if (res.headersSent) return res.end();
    if (err instanceof Refusal) return fail(res, err.status, err.message, err.headers);
    console.error("request failed:", err?.message ?? err);
    fail(res, 500, "Internal error");
  }
});

// The data goes back to the seed every RESET_MINUTES on the clock (:00, :30).
const period = RESET_MINUTES * 60_000;
const scheduleReset = () => {
  setTimeout(() => {
    reset();
    scheduleReset();
  }, period - (Date.now() % period)).unref();
};
scheduleReset();

// Last resort: an exception nothing caught may leave a request unanswered and the mock half-alive,
// so log one line and exit. Run the service under a process manager that starts it again, with the
// seed data.
process.on("uncaughtException", (err) => {
  console.error("uncaughtException:", err?.message ?? err);
  process.exit(1);
});
process.on("unhandledRejection", (err) => console.error("unhandledRejection:", err?.message ?? err));

// A slow client (slowloris) holds a socket at most this long.
server.headersTimeout = 10_000;
server.requestTimeout = 20_000;
server.listen(PORT, HOST, () => console.log(`Roastery service on http://${HOST}:${PORT}${ROOT}/`));
