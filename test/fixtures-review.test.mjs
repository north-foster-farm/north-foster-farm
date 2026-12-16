// Criteria tests 23 to 26 for the 14-day fixture rule (pull request
// #1074, Re-record fixtures once they are 14 days old), beside
// test/fixtures-age.test.mjs, which holds 1 to 22, and
// test/fixtures-age-2.test.mjs, 27 and 28. One test per criterion,
// named for it, written from the criteria and not from how a fix might
// be built.
//
// The seams: bin/fixtures/scrub `toReview(json)`, the paths of a
// scrubbed fixture's strings still to review, which bin/fixtures/pretest
// holds a re-recording to. A case is a real fixture with every string
// at one path set to the value under test. Criterion 25 drives the
// stop itself: bin/fixtures/pretest with a stand-in recorder, as
// test/fixtures-age.test.mjs criterion 17 does.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { toReview } from "../bin/fixtures/scrub";
import {
  PRETEST, TODAY, calls, copyOf, daysAgo, envFile, printed, run, seams,
  snapshot, standIn, world,
} from "./fixtures-age-kit.mjs";

const FIXTURES = new URL("fixtures/", import.meta.url).pathname;
const GROUPS = JSON.parse(readFileSync(new URL("../data/groups.json",
  import.meta.url), "utf8")).groups.map((g) => g.key);

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

// Every fixture the recorder makes: its `_source` names
// bin/fixtures/record. -> [{ file, json }]
const recorded = () => readdirSync(FIXTURES, { recursive: true })
  .filter((file) => file.endsWith(".json"))
  .map((file) => ({ file, json: readJson(join(FIXTURES, file)) }))
  .filter(({ json }) => /bin\/fixtures\/record/
    .test(String(json?._source?.by || "")));

test("23. The scrub leaves nothing to review in any fixture the " +
  "recorder makes today.", () => {
  const made = recorded();
  const left = made.map(({ file, json }) => [file, toReview(json)])
    .filter(([, paths]) => paths.length > 0);

  assert.ok(made.length > 100, `set up: the recorder's fixtures (${
    made.length})`);
  assert.deepEqual(Object.fromEntries(left), {},
    `${left.reduce((n, [, p]) => n + p.length, 0)} strings to review ` +
    `in ${left.length} fixtures`);
});

// `json` with every string at `path` (keys only, no array indexes, as
// the review list names it) set to `value`. -> how many it set
const setAll = (json, path, value) => {
  const [head, ...rest] = path.split(".");
  const at = (node, keys) => {
    if (Array.isArray(node)) {
      return node.reduce((n, item) => n + at(item, keys), 0);
    }
    if (!node || typeof node !== "object" || !(keys[0] in node)) return 0;
    if (keys.length > 1) return at(node[keys[0]], keys.slice(1));
    if (typeof node[keys[0]] !== "string") return 0;
    node[keys[0]] = value;

    return 1;
  };

  return at(json, [head, ...rest]);
};

// A path as the review list may give it: a response's without its
// "response." (as toReview lists them today), a request's with it.
const bare = (path) => path.replace(/^response\./, "");

// A real fixture, `path` in it set to `value`, and whether the scrub
// lists that path to review.
const listed = (file, path, value) => {
  const json = readJson(join(FIXTURES, file));

  assert.ok(setAll(json, path, value) > 0, `set up: ${file} has ${path}`);

  return toReview(json).map(bare).includes(bare(path));
};

const TENDER = ["square/order-get-paid-external.json",
  "response.order.tenders.other_details.source_id"];
const EXTERNAL = ["square/payment-external.json",
  "response.payment.external_details.source_id"];
const SEARCH = ["square/customers-search-email-refused.json",
  "request.body.query.filter.email_address.exact"];
const GROUP = ["square/orders-search-open.json",
  "response.orders.metadata.group"];
const VARIATION = ["square/order-get-catalog.json",
  "response.order.line_items.variation_name"];

// [kind, where, value, whether it still goes to review]
const CASES = [
  ...["VENMO-1", "fixture-venmo-1", "X-FIXTURE-VENMO-1", "Venmo4Hk9xPq2"]
    .flatMap((id) => [
      ["a tender source_id not starting FIXTURE-", TENDER, id, true],
      ["an external source_id not starting FIXTURE-", EXTERNAL, id, true],
    ]),
  ...["fixture..1797393254@farmhouse.test",
    "fixture..1797393254@example.com.farmhouse.test",
    "fixture..1797393254@notexample.com"].map((email) => [
    "an email address not at example.com", SEARCH, email, true]),
  ["a metadata.group that is not a group's key", GROUP,
    `${GROUPS[0]}-not-a-group`, true],
  ...["each pat.real@farmhouse.test", "each (401) 555-0123",
    "each +14015551234", "each 7783320001234567"].map((name) => [
    "a variation_name with an email, phone or long digit run", VARIATION,
    name, true]),
  ...["FIXTURE-VENMO-1", "FIXTURE-VENMO-4", "FIXTURE-VENMO-58",
    "FIXTURE-VENMO-9071"].flatMap((id) => [
    ["a FIXTURE- tender id, any number", TENDER, id, false],
    ["a FIXTURE- external id, any number", EXTERNAL, id, false],
  ]),
  ...["fixture..1@example.com", "fixture..1797393254@example.com",
    "fixture..20991231235959@example.com", "fixture-42@example.com"]
    .map((email) => [
      "an example.com address, any run number", SEARCH, email, false]),
  ...GROUPS.map((key) => ["a key in data/groups.json", GROUP, key, false]),
];

test("24. What clears them is narrow, by kind and not by exact value: " +
  "a tender source_id not starting FIXTURE-, an email address not at " +
  "example.com, a metadata.group not a key in data/groups.json, and a " +
  "catalog variation_name holding an email address, a phone number or " +
  "a long digit run each still go to review, while a FIXTURE- id with " +
  "any number, an example.com address with any run number in it, and " +
  "every key in data/groups.json are cleared.", async (t) => {
  assert.ok(GROUPS.length > 0, "set up: the groups' keys");
  for (const [kind, [file, path], value, review] of CASES) {
    await t.test(`${kind}: ${value}`, () => {
      assert.equal(listed(file, path, value), review,
        `${value} at ${path} ${review ? "goes to" : "is cleared from"} ` +
        "review");
    });
  }
});

// --- 25: the stop's review holds notes as the recorder's scrub does ----

// What a customer typed into a note, and the same text cut short.
const TYPED = "Leave the eggs by the red barn";
const CUT = "Leave the eggs by the red";
const ECHO = "square/order-get-paid.json";

// Each kind of note: the fixture that holds it, where, and the text
// that comes back in another fixture of the same recording, and where.
const NOTES = [
  ["a fulfillment note, back whole",
    ["square/order-create-pickup.json",
      "response.order.fulfillments.pickup_details.note"],
    [ECHO, "response.order.line_items.name"], TYPED],
  ["a delivery note, back cut short",
    ["square/order-create-delivery.json",
      "response.order.fulfillments.delivery_details.note"],
    [ECHO, "response.order.source.name"], CUT],
  ["an order's note, back cut short",
    ["square/payment-already-paid.json", "response.payment.note"],
    [ECHO, "response.order.line_items.name"], "eggs by the red barn"],
];

// A fixture as the recorder makes it today, `path` in it set to
// `value` when given.
const remade = (file, path, value) => {
  const json = copyOf(file, TODAY, "record");

  if (path) {
    assert.ok(setAll(json, path, value) > 0, `set up: ${file} has ${path}`);
  }

  return json;
};

// A world of the two fixtures, stale, and a stand-in recorder that
// remakes them, each changed by its [path, value]. -> the run
const rerecord = async (changes) => {
  const files = Object.keys(changes);
  const made = world(files.map((path) => ({ path, recorded: daysAgo(20) })));
  const recorder = standIn(made.root, Object.fromEntries(files.map(
    (file) => [file, remade(file, ...changes[file])])));
  const before = snapshot(made.dir);
  const ran = await run(PRETEST, [], {
    ...seams(made.dir, recorder), NFF_FIXTURES_ENV: envFile(made.root),
  });

  return { ...made, before, ran };
};

test("25. The check that stops a re-record applies everything the " +
  "recorder's own scrub review applies, the note check included: text " +
  "a customer or the farm typed into a note (an order note, a delivery " +
  "note, a fulfillment note) that comes back under any key, whole or " +
  "cut short, goes to review.", async (t) => {
  // Set up: the same two fixtures, remade unchanged, are copied in.
  const plain = await rerecord({
    [NOTES[0][1][0]]: [], [ECHO]: [],
  });

  assert.equal(plain.ran.status, 0, `set up: a clean re-record runs: ${
    plain.ran.all}`);

  for (const [kind, [noted, at], [echo, back], text] of NOTES) {
    await t.test(kind, async () => {
      const { dir, root, before, ran } = await rerecord({
        [noted]: [at, TYPED], [echo]: [back, text],
      });

      assert.equal(calls(root).length, 1, ran.all);
      assert.ok(ran.status !== 0 && ran.status !== null,
        `copied in a note that came back: ${ran.all}`);
      assert.deepEqual(snapshot(dir), before, "a fixture changed");
      assert.ok(printed(ran.all).some((line) => /string/i.test(line)
        && line.includes(echo.replace(/^square\/|\.json$/g, ""))),
      `${echo} not named: ${ran.all}`);
      assert.ok(!ran.all.includes(text), "the note's words printed");
    });
  }
});

// --- 26: a variation_name is cleared only as one plain word -----------

test("26. A catalog `variation_name` is cleared only when it is one " +
  "plain word of letters, as the sandbox's are (`each`). A value with a " +
  "space, a digit, or a capital letter goes to review, so a person's " +
  "name or a street does.", async (t) => {
  const [file, path] = VARIATION;
  const cases = [
    ...["each", "dozen", "half"].map((value) => [value, false]),
    ...["Jane Doe", "12 Elm St", "elm street", "each2", "Each", "Robin",
      "jane doe"].map((value) => [value, true]),
  ];

  for (const [value, review] of cases) {
    await t.test(value, () => {
      assert.equal(listed(file, path, value), review,
        `${value} ${review ? "goes to" : "is cleared from"} review`);
    });
  }
});
