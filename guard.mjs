// The guard in front of the mock OData server: what may reach it, decided before it sees a request.
//
// The mock (@sap-ux/fe-mockserver-core) is a development tool. It routes case-insensitively, takes
// trailing slashes, decodes some values twice, stores whatever a write sends and runs any query it
// can parse, whatever that costs. So the guard does not look for bad requests. It lets through the
// requests the two apps send, in one canonical form, and caps what they may cost.
//
// `check()` takes a request through its canonical form (parseTarget), the allowlists read from the
// EDMX (routeOf, optionsOf) and the caps (checkValues, checkExpressions, checkSearch), in that order;
// the first that fails answers. `checkBody()` then checks a JSON body (checkPayload), or parses a
// $batch strictly (batchRequests) and checks each part as a request of its own. The values of a row
// are the service's to check (service/input.js), as a real OData server checks them.
//
// Every limit is in the three tables below. server.mjs enforces the body size, the requests in flight,
// ROWS and RATES.
import { readFileSync } from "node:fs";

export const ROOT = "/odata/v4/roastery";

// ── Every limit, and what it stops ─────────────────────────────────────────────────────────────

/** What one request may cost the mock, and how many may be in progress at once. The parts of a $batch share `navs`. */
export const CAPS = {
  inFlight: 512, // requests in progress at once, from all clients: 128 MB of bodies at most; one more is a 503
  clientInFlight: 12, // of those, from one client: one more is a 429; a trusted client's own count only in inFlight
  body: 256 * 1024, // bytes of a body: held in memory and parsed first; the apps' largest (an action on 100 rows) is ~65 KB
  query: 4096, // characters of query string; the longest the apps send is ~1.2 KB (the Sold column)
  depth: 8, // how deep parentheses nest in an expression: the mock's parsers recurse once per level
  lambdas: 1, // any() or all(): each nested one multiplies the work (12 s for a 250-byte $filter)
  path: 2, // segments of a path in an expression (`cafe/name`): each joins rows (20 run it out of memory)
  expand: 2, // levels of $expand (`items($expand=coffee)` is 2): nested ones grow the answer exponentially
  navs: 5, // navigations named in $expand, $filter, $orderby, $apply and $select: each reads another set
  search: 100, // characters of $search; the apps send one quoted word or phrase (`"Geisha"`)
  terms: 10, // words in $search: the mock's search parser recurses once per word (about 1,000 overflow its stack)
  top: 201, // the value helps read 200 rows and one more, to tell whether there are more
  skip: 10_000, // far past the largest set (ROWS): only numbers the apps could send
  parts: 100, // requests in a $batch: each is checked and charged as a request of its own
  string: 1000, // characters in an operation's string parameter that has no MaxLength: the mock passes it on
};

/**
 * Rows a set may hold until the next reset (the seed: 36 coffees, 24 cafés, 96 orders, 269 items),
 * and OrderItems.js holds an order to 20 items. With these, CAPS and every field's MaxLength, the
 * largest answer is ~7 MB (all 1,000 items, each with its order, the order's items and the coffee
 * expanded), and the largest $batch ~35 MB (that part, and 99 reads of all 1,000 items). server.mjs
 * counts a set's rows before a request that adds one (checkRoom); a set not named here takes none.
 * The count takes in the drafts of new orders and items; an Edit adds a draft of a saved order and
 * its items, at most one each, so Orders and OrderItems hold at most twice these.
 */
export const ROWS = { Coffees: 100, Cafes: 100, Orders: 300, OrderItems: 1000 };

/**
 * What one client (an IPv4 address or an IPv6 /64, visitor.mjs) may spend, as aooth rate-limit rules
 * keyed by their scope. A request spends one `burst`, and a `requests` for each request line: a
 * $batch one per part. server.mjs charges them (charge) before it reads a body.
 */
export const RATES = {
  burst: "20/1s", // HTTP requests a second: a flood
  requests: "300/1m", // request lines a minute: the mock's time
  writes: "60/1m", // writes a minute: one visitor churning the shared data
  "all-writes": "600/1m", // writes a minute by all clients together: many addresses churning it at once
  resets: "5/1m", // calls of the reset route a minute, with the token or without: guessing RESET_TOKEN
};

/**
 * The rate limiter's counters, in memory: at most 10,000 keys, the oldest evicted first. The keys of
 * the budgets all clients share (`all-…`) go last, so a flood of fresh visitors (IPv6 /64s are plentiful)
 * cannot evict the shared write budget and so reset it.
 */
export const RATE_STORE = { maxEntries: 10_000, evictLast: (key) => key.startsWith("all-") };

export class Refusal extends Error {
  /** `code` is the error's code, as SAP CAP names some refusals; the status by default. */
  constructor(status, message, headers = {}, code = String(status)) {
    super(message);
    Object.assign(this, { status, headers, code });
  }
}
const refuse = (status, message, code) => {
  throw new Refusal(status, message, {}, code);
};

// ── The service as its EDMX declares it ────────────────────────────────────────────────────────

const edmx = readFileSync(new URL("service/roastery.xml", import.meta.url), "utf8");
const each = (re, text = edmx) => [...text.matchAll(re)];
const attr = (tag, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
const NS = attr(edmx.match(/<Schema [^>]*>/)[0], "Namespace");

/** The fields an operation's JSON body may have: each primitive parameter, its type and its longest string. */
const fieldsOf = (xml) =>
  new Map(
    each(/<Parameter\b[^>]*>/g, xml)
      .map(([tag]) => tag)
      .filter((tag) => attr(tag, "Type").startsWith("Edm."))
      .map((tag) => [attr(tag, "Name"), { type: attr(tag, "Type"), longest: Number(attr(tag, "MaxLength") ?? CAPS.string) }]),
  );
/** A type's navigations: true for one to a collection. */
const navsOf = (xml) =>
  new Map(each(/<NavigationProperty Name="(\w+)" Type="(Collection\()?/g, xml).map(([, nav, many]) => [nav, !!many]));
/** Each entity type's key properties and its navigations. */
const TYPES = new Map(
  each(/<EntityType Name="(\w+)">([\s\S]*?)<\/EntityType>/g).map(([, name, xml]) => {
    const keys = each(/<PropertyRef Name="(\w+)"/g, xml).map(([, key]) => key);
    return [`${NS}.${name}`, { keys, navs: navsOf(xml) }];
  }),
);

/** A list of keys in a $filter: `ID eq 1` or `(ID eq 1 or ID eq 2)`. Every set here has one key besides
 *  IsActiveEntity. */
const keyListOf = ([key]) => {
  const term = String.raw`${key} eq (?:\d+|'[\w-]*')`;
  return new RegExp(`^(?:${term}|\\((?:${term} or )*${term}\\))$`);
};

/** The writes the Capabilities annotations take away from a set: the code lists are read-only. */
const RESTRICTIONS = { POST: "Insertable", PATCH: "Updatable", DELETE: "Deletable" };
/** Each set: its type's keys and navigations, the set each navigation leads to, whether it has drafts (a draft root,
 *  as Orders, or a draft node, as OrderItems, which changes with its root), and what it refuses and takes. On a set
 *  with drafts, a key names IsActiveEntity too: the saved row (true) or its draft (false). */
const SETS = new Map(
  each(/<EntitySet Name="(\w+)" EntityType="([\w.]+)">([\s\S]*?)<\/EntitySet>/g).map(([, name, type, inline]) => {
    // its annotations, inline and out of line (as SAP CAP writes a draft root's and node's)
    const xml = inline + (new RegExp(`<Annotations Target="${NS}\\.EntityContainer/${name}">([\\s\\S]*?)</Annotations>`).exec(edmx)?.[1] ?? "");
    const draft = xml.includes('Term="Common.DraftRoot"') ? "root" : xml.includes('Term="Common.DraftNode"') ? "node" : undefined;
    const { keys, navs } = TYPES.get(type);
    return [
      name,
      {
        type,
        keys: keys.filter((key) => key !== "IsActiveEntity"),
        navs,
        bindings: new Map(each(/<NavigationPropertyBinding Path="(\w+)" Target="(\w+)"/g, xml).map(([, nav, set]) => [nav, set])),
        draft,
        keyList: keyListOf(keys),
        refuses: Object.keys(RESTRICTIONS).filter((method) => xml.includes(`"${RESTRICTIONS[method]}" Bool="false"`)),
        apply: xml.includes("Aggregation.ApplySupported"),
      },
    ];
  }),
);
/** The draft steps that run on a draft (Save, Prepare): every other operation of a set with drafts runs on a saved
 *  row, Edit among them. */
const ON_DRAFT = new Set(each(/Property="(?:ActivationAction|PreparationAction)" String="[\w.]+\.(\w+)"/g).map(([, op]) => op));

/** Each operation: its name, its kind, its parameters but the binding one, and the type a bound one binds to. A name
 *  may be bound to several types (draftPrepare, to an order and to an item). */
const OPERATIONS = each(/<(Action|Function) Name="(\w+)" IsBound="(true|false)"[^>]*>([\s\S]*?)<\/\1>/g).map(
  ([, kind, name, bound, xml]) => {
    const binding = bound === "true" ? attr(xml.match(/<Parameter\b[^>]*>/)[0], "Type") : undefined;
    return { name, kind, binding, fields: fieldsOf(xml) };
  },
);
const IMPORTS = new Map(
  each(/<(?:Action|Function)Import Name="(\w+)" (?:Action|Function)="[\w.]+\.(\w+)"/g).map(([, name, op]) => [
    name,
    OPERATIONS.find((one) => one.name === op && !one.binding),
  ]),
);
export const NAVS = new Set(each(/<NavigationProperty Name="(\w+)"/g).map(([, name]) => name));
const NAV_NAMES = [...NAVS].join("|");

// ── Paths ──────────────────────────────────────────────────────────────────────────────────────

/** A pattern for the sets of `type`, or for all sets, that captures the set's name as `set`. */
const setsOf = (type) =>
  `(?<set>${[...SETS].filter(([, set]) => !type || set.type === type).map(([name]) => name).join("|")})`;
const SET = setsOf();
// Coffees(3), Coffees(ID=3), Countries('CO'), and on a set with drafts Orders(ID=1079,IsActiveEntity=true); a
// row's key after a navigation captures its parts as `navKey`, `navDraftKey` and `navActive`.
const keyOf = (prefix = "", name = (group) => (prefix ? `${prefix}${group[0].toUpperCase()}${group.slice(1)}` : group)) =>
  String.raw`\((?:(?:(?<${name("key")}>\w+)=)?(?:\d+|'[\w-]*')|(?<${name("draftKey")}>\w+)=\d+,IsActiveEntity=(?<${name("active")}>true|false))\)`;
const KEY = keyOf();
const OPTIONS = ["$filter", "$select", "$expand", "$orderby", "$top", "$skip", "$count", "$search", "$apply"];
// A hint, as on an SAP system, which falls back to its default language: the service speaks English
// only, so a read takes any value and nothing reads it (nor does the mock, which reads sap-client
// only, refused in parseTarget). CAPS.query bounds its length.
const LANGUAGE = "sap-language";

/**
 * The paths the apps call, relative to the service root, with the methods each takes, the query
 * options it takes (all of OPTIONS unless it says; an action takes none), what a JSON body holds (a
 * row of its set, `rows`, or an action's parameters, `fields`), and whether it lists rows. A path
 * that reads also takes `sap-language` (LANGUAGE). An operation of a set with drafts names whether
 * it runs on a draft (`onDraft`).
 */
const ROUTES = [
  { path: "", methods: "GET HEAD", query: [] }, // the service document; HEAD fetches a CSRF token
  { path: String.raw`\$metadata`, methods: "GET HEAD", query: [] },
  { path: String.raw`\$batch`, methods: "POST", query: [] },
  { path: SET, methods: "GET POST", rows: true, collection: true }, // a list, a new row
  { path: String.raw`${SET}/\$count`, methods: "GET" },
  { path: `${SET}${KEY}`, methods: "GET PATCH DELETE", rows: true }, // one row
  // an order's items, an item's order, a draft's administrative data; a new item in an order's draft
  { path: `${SET}${KEY}/(?<nav>${NAV_NAMES})`, methods: "GET POST" },
  // one of an order's items, as Fiori elements reads a table row's side effects
  { path: `${SET}${KEY}/(?<nav>${NAV_NAMES})${keyOf("nav")}`, methods: "GET", navRow: true },
  // Bound operations, each on its own set: Orders(1079)/Roastery.confirm, Coffees(3)/Roastery.stockValue()
  // and Coffees/Roastery.reprice. Then the unbound ones: receiveBeans and bestsellers(weeks=12,count=3).
  ...OPERATIONS.filter((op) => op.binding).map(({ name, kind, binding, fields }) => {
    const [, collection, type] = /^(Collection\()?([\w.]+)\)?$/.exec(binding);
    const path = `${setsOf(type)}${collection ? "" : KEY}/${NS}\\.${name}`;
    const op = { name, onDraft: ON_DRAFT.has(name) };
    if (kind === "Function") return { path: `${path}\\(\\)`, methods: "GET", op };
    // An action of a set with drafts answers its row, which Fiori elements reads with $select and $expand.
    const drafted = [...SETS.values()].some((set) => set.type === type && set.draft);
    return { path, methods: "POST", query: drafted ? ["$select", "$expand"] : [], fields, op };
  }),
  ...[...IMPORTS].map(([name, { kind, fields }]) =>
    kind === "Action"
      ? { path: name, methods: "POST", query: [], fields }
      : { path: String.raw`${name}\(\w+=\d+(?:,\w+=\d+)*\)`, methods: "GET" },
  ),
].map((route) => {
  const methods = route.methods.split(" ");
  const query = [...(route.query ?? OPTIONS), ...(methods.includes("GET") ? [LANGUAGE] : [])];
  return { ...route, re: new RegExp(`^${route.path}$`), methods, query, keyed: route.path.includes(KEY) };
});

const BASE = new URL(`http://service${ROOT}/`);

const isUtf8 = (encoded) => {
  try {
    return decodeURIComponent(encoded) !== undefined;
  } catch {
    return false;
  }
};

/** The URL and the path of a target (`Coffees(3)?$top=1`), refused unless the mock will read it as checked. */
function parseTarget(target) {
  // Without `%25`, a value the mock decodes once more stays the same: it reads exactly what was checked.
  if (/%25|%(?![\dA-Fa-f]{2})/.test(target)) refuse(400, "Double or broken percent-encoding");
  // Bytes that are no UTF-8 (`%FF`) send the mock's query parser down a path whose time grows with the cube of their number.
  if (!isUtf8(target)) refuse(400, "The percent-encoding is not UTF-8");
  // `sap-client` anywhere in a URL makes the mock keep another copy of the data, one per value.
  if (target.includes("sap-client")) refuse(400, "sap-client is not supported");
  const url = URL.parse(target, BASE) ?? refuse(400, "Malformed URL"); // `//[x`: a host that does not parse
  const [path] = target.split("?", 1);
  if (url.origin !== BASE.origin || url.pathname !== BASE.pathname + path) refuse(400, "The URL is not canonical");
  if (path !== "" && path.split("/").includes("")) refuse(400, "Empty path segment or trailing slash");
  return { url, path };
}

/** Whether a key names a row of `set`: only its key does (`Cafes(country_code='FR')` would act on the
 *  first café in France), and on a set with drafts both its keys, `ID=1079,IsActiveEntity=true`, or
 *  its key alone unless `strict`, which SAP CAP reads as the saved row. */
const keyFits = (set, key, draftKey, strict = false) =>
  draftKey ? Boolean(set?.draft) && set.keys.includes(draftKey) : !(strict && set?.draft) && (!key || set.keys.includes(key));

/** The route a path takes, the set it names, whether it lists rows, its navigation, and on a set with
 *  drafts whether it names a saved row (`saved`) or a draft; a 404 for any other path. */
function routeOf(path) {
  for (const route of ROUTES) {
    const match = route.re.exec(path);
    if (!match) continue;
    const { set: name, key, draftKey, active, nav, navKey, navDraftKey } = match.groups ?? {};
    const set = SETS.get(name);
    if (route.keyed && !keyFits(set, key, draftKey)) return refuse(404, "Not found");
    // Only the set's own navigations follow from a row (`Coffees(1)/order` would read every coffee), and
    // a row after one by its key only through a navigation to a list of rows.
    if (nav && !set.navs.has(nav)) return refuse(404, "Not found");
    if (route.navRow && !(set.navs.get(nav) && keyFits(SETS.get(set.bindings.get(nav)), navKey, navDraftKey, true))) {
      return refuse(404, "Not found");
    }
    // a row of a set with drafts named by its key alone is its saved row, to read only
    const partial = Boolean(route.keyed && set.draft && !draftKey);
    const saved = partial ? true : active === undefined ? undefined : active === "true";
    // Edit and the actions run on a saved row, Save and Prepare on a draft, as SAP CAP's draft steps do.
    if (route.op && set.draft && route.op.onDraft === saved) {
      const which = `${set.draft === "root" ? "root " : ""}${route.op.onDraft ? "draft" : "active"} entity`;
      return refuse(400, `Action "${route.op.name}" can only be called on the ${which}`);
    }
    const collection = Boolean(route.collection || (nav && !route.navRow && set.navs.get(nav)));
    return { route, name, set, nav, saved, partial, collection };
  }
  return refuse(404, "Not found");
}

// ── Query options ──────────────────────────────────────────────────────────────────────────────

/** The query options of `url`: only those `route` takes, each given once. */
function optionsOf(url, route) {
  if (url.search.length > CAPS.query) refuse(414, `The query is longer than ${CAPS.query} characters`);
  const options = new Map();
  for (const [name, value] of url.searchParams) {
    // The mock acts on others too: `logs`, for one, turns on its logging for the request (a log flood).
    if (!route.query.includes(name)) refuse(400, `The query option "${name}" is not supported here`);
    // The mock reads the first of two, and the checks here would see the last.
    if (options.has(name)) refuse(400, `${name} is given twice`);
    options.set(name, value);
  }
  return options;
}

/** Refuses option values the apps never send. */
function checkValues(options) {
  for (const [name, max] of [["$top", CAPS.top], ["$skip", CAPS.skip]]) {
    const value = options.get(name);
    if (value !== undefined && !(/^\d+$/.test(value) && Number(value) <= max)) {
      refuse(400, `${name} is a whole number up to ${max}`);
    }
  }
  if (!["true", "false", undefined].includes(options.get("$count"))) refuse(400, "$count is true or false");
}

/** The names an expression may call: the functions the clients send, lambdas, operators before a `(`,
 *  the transformations of $apply and, in $expand, navigations. matchesPattern() would run a client's RegExp. */
const CALLS = new Set([
  ...["contains", "startswith", "endswith", "tolower", "toupper", "any", "all"],
  ...["and", "or", "not", "in", "eq", "ne", "gt", "ge", "lt", "le", "filter", "groupby", "aggregate"],
  ...NAVS,
]);
const EXPRESSIONS = ["$filter", "$apply", "$expand", "$orderby", "$select"];
// A call is a name, then anything but a word or a parenthesis, then `(`: the mock's parsers skip what
// they have no token for, so `matchesPattern+(` and `matchesPattern!(` run matchesPattern().
// CALL and LONG_PATH match only from the start of a word or a path: a long word costs linear time, not quadratic.
const CALL = /\b(\w+)[^\w()]*\(/g;
const LAMBDA = /(?:any|all)[^\w()]*\(/g;
const LONG_PATH = new RegExp(String.raw`(?<![\w.])[\w.]+(?:/[\w.]+){${CAPS.path}}`);
const NAV = new RegExp(String.raw`\b(?:${NAV_NAMES})\b`, "g");

/** The expressions of a request, as one text. */
const expressionsIn = (options) => EXPRESSIONS.map((name) => options.get(name) ?? "").join(" ");

/** How deep parentheses nest in `text`: Infinity when they do not balance. */
function nesting(text) {
  let depth = 0;
  let deepest = 0;
  for (const char of text) {
    if (char === "(") deepest = Math.max(deepest, ++depth);
    else if (char === ")" && --depth < 0) return Infinity;
  }
  return depth === 0 ? deepest : Infinity;
}

/** Refuses expressions that would cost the mock more than CAPS allows. */
function checkExpressions(options) {
  // String literals count too: the mock splits $expand's options before it reads their literals.
  for (const name of EXPRESSIONS) {
    if (nesting(options.get(name) ?? "") > CAPS.depth) {
      refuse(400, `Parentheses in ${name} nest deeper than ${CAPS.depth} or do not balance`);
    }
  }
  const text = expressionsIn(options);
  for (const [, name] of text.matchAll(CALL)) if (!CALLS.has(name)) refuse(400, `${name}() is not supported`);
  if ((text.match(LAMBDA) ?? []).length > CAPS.lambdas) {
    refuse(400, `At most ${CAPS.lambdas} any() or all() per request`);
  }
  if (LONG_PATH.test(text)) refuse(400, `A path in an expression has at most ${CAPS.path} segments`);
  if (options.has("$expand") && 1 + nesting(options.get("$expand")) > CAPS.expand) {
    refuse(400, `$expand nests at most ${CAPS.expand} levels`);
  }
}

/** Refuses a $search the apps would not send. Its grammar is not one of EXPRESSIONS, so it has caps of its own. */
function checkSearch(options) {
  const search = options.get("$search") ?? "";
  if (search.length > CAPS.search) refuse(400, `$search has at most ${CAPS.search} characters`);
  // No groups, so no nesting and no any() or all(); the mock's search parser logs a stack trace for each.
  if (/[()]/.test(search)) refuse(400, "$search takes no parentheses");
  if (search.split(/\s+/).filter(Boolean).length > CAPS.terms) refuse(400, `$search has at most ${CAPS.terms} words`);
}

/** The conditions a $filter joins with `and`, in its parentheses too: each only narrows the rows. A text with an `or`
 *  beside them stays whole, as does a `not (…)`. */
function conditionsOf(text) {
  const parts = [""];
  let depth = 0;
  let closed = 0; // how often the outermost parentheses close
  for (const token of text.match(/'(?:[^']|'')*'|\w+|[^]/g) ?? []) {
    if (depth === 0 && /^or$/i.test(token)) return [text];
    if (depth === 0 && token === "and") parts.push("");
    else parts[parts.length - 1] += token;
    if (token === "(") depth++;
    if (token === ")" && --depth === 0) closed++;
  }
  if (parts.length > 1) return parts.flatMap((part) => conditionsOf(part.trim()));
  return closed === 1 && /^\([^]*\)$/.test(text) ? [text, ...conditionsOf(text.slice(1, -1))] : [text];
}

/** Whether a $filter names its rows by their keys, at most CAPS.top of them; further conditions only narrow them. */
const listsKeys = (set, filter = "") => conditionsOf(filter).some((part) => set.keyList.test(part) && part.split(" or ").length <= CAPS.top);

/** How many navigations a request's expressions name. */
const navigationsIn = (options) => (expressionsIn(options).match(NAV) ?? []).length;

// ── One request ────────────────────────────────────────────────────────────────────────────────

/**
 * Checks one request: its method, its target relative to the service root (`Coffees?$top=3`) and its
 * headers (lower-case names). Throws a Refusal, or returns what the request is: its method and path,
 * the set whose row its JSON body is or the fields it may have, the set it adds a row to, and how
 * many navigations it names.
 */
export function check(method, target, headers) {
  // The mock runs the method X-HTTP-Method names on a POST, not the one checked here.
  if ("x-http-method" in headers || "x-http-method-override" in headers) refuse(400, "X-HTTP-Method is not supported");
  const { url, path } = parseTarget(target);
  const { route, name, set, nav, saved, partial, collection } = routeOf(path);
  if (!route.methods.includes(method)) refuse(405, `${method} is not allowed here`);
  if (partial && (method !== "GET" || route.op)) refuse(400, `${name} names a row to change by both keys, ID and IsActiveEntity`);
  // A set's Capabilities hold for its saved rows: an order is not deleted, but its draft is discarded.
  if (route.rows && set.refuses.includes(method) && saved !== false) refuse(405, `The service does not allow ${method} on ${name}`);
  const { rowSet, addsTo } = draftRules(method, route, name, set, nav, saved);
  const options = optionsOf(url, route);
  if (options.has("$apply") && !set?.apply) refuse(400, "$apply is not supported here");
  checkValues(options);
  checkExpressions(options);
  checkSearch(options);
  const navs = navigationsIn(options);
  if (navs > CAPS.navs) refuse(400, `At most ${CAPS.navs} navigations per request`);
  // A list names how many rows it reads: else the mock answers with the whole set, up to 1,000 order
  // items. The one list the apps read without $top names its rows by key (a multi-row action's rows, of those the
  // user may see).
  if (method === "GET" && collection && !options.has("$top") && !options.has("$apply")) {
    if (!(route.rows && listsKeys(set, options.get("$filter")))) refuse(400, "A list takes $top or a $filter of keys");
  }
  return { method, path, rowSet, fields: route.fields, addsTo, navs };
}

/**
 * The writes a set with drafts takes, as SAP CAP takes them without its bypass of drafts: its rows change in drafts.
 * A new draft is a POST to the root's set (Orders), a node's new row a POST to its root draft's navigation
 * (Orders(ID=…,IsActiveEntity=false)/items); a PATCH or DELETE names a draft. Returns the set a JSON body is a row of,
 * and the set a POST adds a row to.
 */
function draftRules(method, route, name, set, nav, saved) {
  if (nav && method === "POST") {
    const target = set.bindings.get(nav);
    if (set.draft !== "root" || SETS.get(target)?.draft !== "node") refuse(405, `${method} is not allowed here`);
    if (saved) refuse(405, `A saved ${name} row changes in its draft: call ${NS}.draftEdit first`);
    return { rowSet: SETS.get(target), addsTo: target };
  }
  if (route.rows && set.draft && method !== "GET") {
    if (route.collection && set.draft === "node") {
      refuse(422, "A draft-enabled entity can only be modified via its root entity", "DRAFT_MODIFICATION_ONLY_VIA_ROOT");
    }
    if (saved) refuse(405, `A saved ${name} row changes in its draft (IsActiveEntity=false)`);
  }
  return { rowSet: route.rows ? set : undefined, addsTo: method === "POST" && route.rows ? name : undefined };
}

// ── Bodies ─────────────────────────────────────────────────────────────────────────────────────

/** The methods that send no body. */
export const BODYLESS = new Set(["GET", "HEAD", "DELETE"]);

/** The JSON type of a value of each Edm type. A Decimal may also be a numeric string, as a client that
 *  sends IEEE754Compatible=true writes one. */
const JSON_TYPES = {
  "Edm.String": "string",
  "Edm.Date": "string",
  "Edm.DateTimeOffset": "string",
  "Edm.Int32": "number",
  "Edm.Decimal": "number",
  "Edm.Boolean": "boolean",
};
const DECIMAL = /^-?\d+(?:\.\d+)?$/;

/** A JSON body that is an object, or a refusal. */
function jsonObject(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    refuse(400, "The body is not JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) refuse(400, "The body must be a JSON object");
  return body;
}

/**
 * Checks a row's JSON body for what the mock acts on before the service's input check sees the row:
 * a key in a new row (taken as the row's key, a duplicate or a failure on null), an instance
 * annotation (`cafe@odata.bind` reads any URL) and a navigation (deep writes are not supported).
 * The rest is the service's to check, as a real OData server checks it (service/input.js).
 */
function checkRow(text, set, method) {
  for (const name of Object.keys(jsonObject(text))) {
    if (name.includes("@") || set.navs.has(name)) refuse(400, `${name} is not a field here`);
    const key = set.keys.includes(name) || (set.draft && name === "IsActiveEntity");
    if (method === "POST" && key) refuse(400, `${name} is given by the service`);
  }
}

/** Checks an operation's JSON body against the parameters it takes: the mock passes on whatever it is sent. */
function checkJson(text, fields) {
  for (const [name, value] of Object.entries(jsonObject(text))) {
    const { type, longest } = fields?.get(name) ?? refuse(400, `${name} is not a field here`);
    if (value === null) continue;
    if (typeof value === "object") refuse(400, `${name} takes a single value`);
    const decimal = type === "Edm.Decimal" && typeof value === "string" && DECIMAL.test(value);
    if (typeof value !== JSON_TYPES[type] && !decimal) refuse(400, `${name} takes a ${JSON_TYPES[type]}`);
    if (typeof value === "string" && value.length > longest) refuse(400, `${name} takes at most ${longest} characters`);
  }
}

/**
 * Checks the body of one request or of a $batch part: none on GET and DELETE; on a POST or a PATCH,
 * JSON as its target takes. A POST to an action may also send none, as one without parameters does.
 */
function checkPayload({ method, rowSet, fields, addsTo }, text, contentType) {
  if (BODYLESS.has(method)) {
    if (text !== "") refuse(400, `A ${method} has no body`);
  } else if (text === "") {
    // An empty POST to a set would add a row of defaults to the shared data.
    if (method !== "POST" || addsTo) refuse(400, `A ${method} needs a JSON body`);
  } else {
    // The guard reads JSON only: the mock would read another type its own way.
    if (!/^application\/json(?:;|$)/.test(contentType)) refuse(415, "A body is application/json");
    if (rowSet) checkRow(text, rowSet, method);
    else checkJson(text, fields);
  }
}

/**
 * The requests of a multipart $batch body, read as the mock reads them but strictly: lines end in
 * CRLF or LF, parts follow the boundary the Content-Type names, changesets nest one level, and each
 * request is `METHOD target HTTP/1.1`, headers, an empty line and at most one line of body. Throws
 * a Refusal for anything else, so the guard and the mock always see the same requests (the tests
 * check this against the mock's own parser).
 */
export function batchRequests(text, contentType) {
  const boundaryOf = (type) => /^multipart\/mixed;\s*boundary=([\w.-]{1,70})$/.exec(type ?? "")?.[1];
  const outer = boundaryOf(contentType) ?? refuse(415, "A $batch is multipart/mixed with a boundary");
  const bad = (why) => refuse(400, `Malformed $batch: ${why}`);
  const lines = text.split(/\r?\n/);
  const requests = [];
  let at = 0;
  const headers = () => {
    const found = {};
    for (let line = lines[at++]; line !== ""; line = lines[at++]) {
      const [, name, value] = /^([A-Za-z][\w-]*):(.*)$/.exec(line ?? "") ?? bad("a header line is malformed");
      found[name.toLowerCase()] = value.trim();
    }
    return found;
  };
  const request = (boundary) => {
    const requestLine = /^(GET|POST|PATCH|PUT|DELETE) (\S+) HTTP\/1\.1$/.exec(lines[at++] ?? "");
    const [, method, target] = requestLine ?? bad("a request line is not METHOD url HTTP/1.1");
    const head = headers();
    const body = [];
    while (!lines[at]?.startsWith(`--${boundary}`)) {
      if (at >= lines.length) bad("a part does not end");
      body.push(lines[at++]);
    }
    if (body.slice(1).some(Boolean)) bad("a body is more than one line"); // the mock reads the first only
    requests.push({ method, target, headers: head, body: body[0] ?? "" });
  };
  const multipart = (boundary, changeset) => {
    if (lines[at++] !== `--${boundary}`) bad("it does not start with its boundary");
    for (;;) {
      const part = headers();
      const inner = !changeset && boundaryOf(part["content-type"]);
      if (inner) {
        multipart(inner, true);
        while (lines[at] === "") at++;
      } else if (part["content-type"] === "application/http") request(boundary);
      else bad("a part is neither application/http nor a changeset");
      const line = lines[at++];
      if (line === `--${boundary}--`) return;
      if (line !== `--${boundary}`) bad("a part does not end at its boundary");
    }
  };
  multipart(outer, false);
  // Text after the closing boundary is the epilogue, which a receiver ignores (RFC 2046, 5.1.1), as
  // the mock does: OpenUI5 always sends one, a line naming the batch's group.
  return requests;
}

/**
 * Checks the body of a request `check` let through. Returns the requests it makes: the parts of a
 * $batch, each checked as a request of its own (together they get CAPS.navs), or the request itself.
 */
export function checkBody(request, text, contentType) {
  if (request.path !== "$batch") {
    checkPayload(request, text, contentType);
    return [request];
  }
  const parts = batchRequests(text, contentType);
  if (parts.length > CAPS.parts) refuse(400, `At most ${CAPS.parts} requests per $batch`);
  const checked = parts.map((part) => {
    const one = check(part.method, part.target, part.headers);
    // Its parts would escape CAPS.parts and the navigations the parts share.
    if (one.path === "$batch") refuse(400, "A $batch inside a $batch");
    checkPayload(one, part.body, "application/json"); // the mock reads a part's body as JSON, whatever its type
    return one;
  });
  if (checked.reduce((sum, one) => sum + one.navs, 0) > CAPS.navs) {
    refuse(400, `At most ${CAPS.navs} navigations per $batch`);
  }
  return checked;
}
