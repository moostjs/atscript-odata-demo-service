// The input check of every write to the four sets, read from the $metadata (roastery.xml) once, and answered as SAP
// CAP, a real OData v4 server, answers (its input validation: https://cap.cloud.sap/docs/guides/providing-services):
//
// - a property the type does not have is refused at once, alone: 400, code "400", the entity set as its target;
// - what the service sets is ignored, as CAP drops it: on an update, a key (the URL's stands), a computed property
//   (Core.Computed), a draft's own field (IsActiveEntity, HasActiveEntity, HasDraftEntity) and one set on create only
//   (Core.Immutable) keep their stored values; on a create, the service fills in the computed ones itself (derive, in
//   lib.js);
// - a property that always holds a value (Nullable="false") and has no DefaultValue needs one: on a create, once the
//   service has filled in what it fills in (an order's country, from its café), and on an update, when it is sent.
//   null and blank text are missing: ASSERT_MANDATORY;
// - each value sent is of its property's type, within its MaxLength, Precision and Scale: ASSERT_DATA_TYPE.
//
// The last two are collected: one is the error, several are MULTIPLE_ERRORS with each in `details`, on its field.
//
// A draft takes what it is sent with the type checks only, as SAP CAP's draft does: a value may be missing until Save
// (missingIn), and a new order's draft may still change its café (Core.Immutable holds once it is saved).
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { odataError, rowOf } = require("./lib");

const edmx = readFileSync(join(__dirname, "roastery.xml"), "utf8");
const NS = /<Schema Namespace="([\w.]+)"/.exec(edmx)[1];
const attr = (tag, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
const marked = (xml, term) => new RegExp(`<Annotation Term="${term}"(?! Bool="false")`).test(xml);

/** Whether `day` (YYYY-MM-DD) is a day of the calendar: 2026-02-30 is not. */
const isDay = (day) => {
  const date = new Date(`${day}T00:00:00Z`);
  return !isNaN(date) && date.toISOString().startsWith(day);
};
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Each Edm type, with a property's facets: what its value is, in words, and whether a JSON value is one. */
const TYPES = {
  "Edm.String": ({ MaxLength: max }) => ({
    what: max ? `a text of at most ${max} character${max === 1 ? "" : "s"}` : "a text",
    valid: (value) => typeof value === "string" && !(value.length > max),
  }),
  "Edm.Int32": () => ({
    what: "a whole number",
    valid: (value) => Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31,
  }),
  // A number, or a numeric string as IEEE754Compatible clients send it: at most Precision digits, Scale of them decimals.
  "Edm.Decimal": ({ Precision: digits, Scale: scale = 0 }) => {
    const whole = digits - scale;
    const decimals = scale ? String.raw`(?:\.\d{1,${scale}})?` : "";
    const re = new RegExp(`^[+-]?${digits ? String.raw`\d{1,${whole}}${decimals}` : String.raw`\d+(?:\.\d+)?`}$`);
    const what = !digits
      ? "a number"
      : scale
        ? `a number with at most ${whole} digits before the point and ${scale} after`
        : `a whole number of at most ${digits} digits`;
    return { what, valid: (value) => ["number", "string"].includes(typeof value) && re.test(String(value)) };
  },
  "Edm.Boolean": () => ({ what: "true or false", valid: (value) => typeof value === "boolean" }),
  "Edm.Date": () => ({
    what: "a date (YYYY-MM-DD)",
    valid: (value) => typeof value === "string" && DAY.test(value) && isDay(value),
  }),
  "Edm.DateTimeOffset": () => ({
    what: "a date and time",
    valid: (value) => typeof value === "string" && MOMENT.test(value) && !isNaN(Date.parse(value)),
  }),
};

/** A draft's own fields, which the service keeps (DraftMessages is Core.Computed). */
const DRAFT_FIELDS = ["IsActiveEntity", "HasActiveEntity", "HasDraftEntity"];

/** A property of an entity type: who sets it, whether it needs a value, and what it takes. */
function propertyOf(tag, annotations, keys) {
  const name = attr(tag, "Name");
  const number = (facet) => attr(tag, facet) && Number(attr(tag, facet));
  const facets = { MaxLength: number("MaxLength"), Precision: number("Precision"), Scale: number("Scale") };
  const computed = keys.includes(name) || DRAFT_FIELDS.includes(name) || marked(annotations, "Core.Computed");
  const by = computed ? "service" : marked(annotations, "Core.Immutable") ? "create" : "client";
  const required = by !== "service" && attr(tag, "Nullable") === "false" && attr(tag, "DefaultValue") === undefined;
  const type = TYPES[attr(tag, "Type")] ?? (() => ({ what: "a value", valid: () => false })); // DraftMessages
  return [name, { by, required, ...type(facets) }];
}

/** Each entity set: its name as CAP names it (the target of an unknown property), its type's label, its properties. */
const SETS = new Map(
  [...edmx.matchAll(/<EntitySet Name="(\w+)" EntityType="[\w.]+\.(\w+)"/g)].map(([, set, type]) => {
    const xml = new RegExp(`<EntityType Name="${type}">([\\s\\S]*?)</EntityType>`).exec(edmx)[1];
    const keys = [...xml.matchAll(/<PropertyRef Name="(\w+)"/g)].map(([, key]) => key);
    const properties = [...xml.matchAll(/<Property ([^>]*?)(?:\/>|>([\s\S]*?)<\/Property>)/g)].map(([, tag, body = ""]) =>
      propertyOf(tag, body, keys),
    );
    const label = /<Annotation Term="Common\.Label" String="([^"]*)"/.exec(xml.split("<Key>")[0])?.[1] ?? type;
    return [set, { name: `${NS}.${set}`, label, properties: new Map(properties) }];
  }),
);

/** A value as a message shows it: as sent, at most 40 characters of it. */
const shown = (value) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
};
const missing = (value) => value == null || (typeof value === "string" && value.trim() === "");
const mandatory = (target) => odataError("ASSERT_MANDATORY", "Provide the missing value.", target);
const refuse = (mock, error) => mock.throwError(error.message, 400, { error });

/**
 * Checks a write to the set `name` against the $metadata: `row` as the service is about to store it, after its own
 * fill-ins, and `req.requestContent.body` as it was sent. `keys` are the URL's keys of an update (a replace takes the
 * same path in the mock), none on a create. A write to a draft (`row.IsActiveEntity` false) has its types checked
 * only. Throws the refusal; puts back what the service sets.
 */
async function checkInput(mock, name, row, req, keys) {
  const { name: entity, label, properties } = SETS.get(name);
  // A new draft's body gets its DraftAdministrativeData from the mock, which the guard refuses in a body sent.
  const { DraftAdministrativeData, ...sent } = req.requestContent.body ?? {};
  const unknown = Object.keys(sent).find((property) => !properties.has(property));
  if (unknown) refuse(mock, odataError("400", `${label} has no property "${unknown}"`, entity));

  const stored = keys && (await rowOf(mock, name, keys, req));
  const draft = row.IsActiveEntity === false;
  // a saved row's draft keeps what is set on create; a new row's draft is still being created
  const created = keys && (!draft || row.HasActiveEntity);
  const errors = [];
  // On a create, first the required properties neither sent nor filled in by the service, as CAP lists them.
  if (!keys && !draft) {
    for (const [property, { required }] of properties) {
      if (required && !(property in sent) && missing(row[property])) errors.push(mandatory(property));
    }
  }
  for (const [property, value] of Object.entries(sent)) {
    const { by, required, what, valid } = properties.get(property);
    if (by === "service" || (created && by === "create")) {
      if (keys) row[property] = stored[property]; // ignored, as CAP ignores it
    } else if (required && !draft && missing(row[property])) {
      errors.push(mandatory(property));
    } else if (value != null && !valid(value)) {
      errors.push(odataError("ASSERT_DATA_TYPE", `Value ${shown(value)} is not ${what}`, property));
    }
  }
  if (errors.length > 1) {
    refuse(mock, odataError("MULTIPLE_ERRORS", "Multiple errors occurred, see details below.", undefined, errors));
  }
  if (errors.length) refuse(mock, errors[0]);
}

/** The properties of a row of `name` that need a value and have none: what a draft must have before it is saved. */
const missingIn = (name, row) =>
  [...SETS.get(name).properties].filter(([property, { required }]) => required && missing(row[property])).map(([property]) => property);

module.exports = { checkInput, missingIn, mandatory };
