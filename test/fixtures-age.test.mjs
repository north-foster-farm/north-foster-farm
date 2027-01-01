// Criteria tests for the 14-day fixture rule (#1062, Fixtures: re-record
// the stale ones and replace inferred answers), one per criterion and
// named for it. On the Mac a test run first re-records any
// recorder-made fixture 14 days old or more. In the cloud the suite
// only reports stale ones. Every run here works on a temporary copy of
// a few fixtures, with today fixed and a stand-in recorder. The seams
// are listed in fixtures-age-kit.mjs.

import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { scrubAll } from "../bin/fixtures/scrub";
import {
  AGE, CUSTOMER, HAND, ORDER, PAYMENT, PAYPAL, PRETEST, REAL, RESEND,
  SECRETS, TODAY, ageList, calls, cellPipes, copyOf, daysAgo, entry,
  envFile, fixture, isIsoDate, jsonFiles, lineOf, outsideCode, pipeFile,
  printed, readJson, release, run, seams, snapshot, standIn, wired, world,
} from "./fixtures-age-kit.mjs";

// A Square fixture no recorder case makes, recorded by hand.
const SQUARE_HAND = "square/inventory-counts-hidden.json";
const SQUARE_REASON = "hand: a throwaway item with five tracked variations";

const RESEND_HAND = "hand: one throwaway contact, against the production"
  + " audience";

// Raw answers as bin/fixtures/record keeps them, for scrub.
const RAW = [
  {
    name: "customer-get", service: "square", seq: 1, status: 200,
    recorded: "2026-12-01",
    request: {
      method: "GET", path: "/v2/customers/RealCustomerId01",
      headers: { "Square-Version": "2026-09-16" }, body: null,
    },
    response: { customer: { id: "RealCustomerId01", version: 1 } },
  },
  {
    name: "paypal-order", service: "paypal", seq: 2, status: 201,
    recorded: "2026-11-21",
    request: {
      method: "POST", host: "api-m.paypal.com",
      path: "/v2/checkout/orders", headers: {}, body: { intent: "CAPTURE" },
    },
    response: { id: "5O190127TN364715T", status: "CREATED" },
  },
];

// A re-recorded copy of a fixture, dated today, changed by `change`.
const fresh = (from, change = (json) => json) => {
  const json = copyOf(from, TODAY, "record");

  change(json);

  return json;
};

// The same shape with other values.
const sameShape = (from) => fresh(from, (json) => {
  const body = json.response.customer || json.response.payment
    || json.response.order;

  if ("version" in body) body.version += 3;
  if ("created_at" in body) body["created_at"] = "2026-12-14T09:00:00Z";
});

const customerOf = (json) => json.response.customer;

// A world, a stand-in that writes the plan, and the env file's path.
const recorded = (specs, plan, file = envFile) => {
  const made = world(specs);
  const recorder = standIn(made.root, plan);

  return { ...made, recorder, env: file(made.root) };
};

const pretest = (setup, extra = {}) => run(PRETEST, [], {
  ...seams(setup.dir, setup.recorder), ...extra,
});

const withEnv = (setup, extra = {}) => pretest(setup,
  { NFF_FIXTURES_ENV: setup.env, ...extra });

// Every .json fixture under test/fixtures, schema/ aside (the site's
// own JSON-LD, not an answer from outside).
const treeFixtures = () => jsonFiles(REAL)
  .filter(([path]) => !path.startsWith("schema/"))
  .map(([path, text]) => [path, JSON.parse(text)]);

const isRoute = (route) => route === "record"
  || /^hand: \S/.test(String(route));

const STALE_WORLD = [
  { path: CUSTOMER, recorded: daysAgo(400) },
  { path: PAYMENT, recorded: daysAgo(14) },
  { path: ORDER, recorded: daysAgo(3) },
  { path: PAYPAL, recorded: daysAgo(60), route: HAND },
];

describe("the 14-day fixture rule (#1062)", () => {
  it("1. every fixture bin/fixtures/record makes has _source.recorded,"
    + " the ISO date its raw answer was written", () => {
    for (const made of scrubAll(RAW.slice(0, 1))) {
      assert.equal(made.json._source.recorded, "2026-12-01", made.name);
    }

    const byRecorder = treeFixtures().filter(([, json]) => {
      const source = json._source;

      return source && typeof source === "object"
        && (source.route === "record"
          || (["square", "resend"].includes(source.service)
            && String(source.by).startsWith("bin/fixtures/record")));
    });

    assert.ok(byRecorder.length > 0, "no fixture the recorder made");
    const undated = byRecorder
      .filter(([, json]) => !isIsoDate(json._source.recorded))
      .map(([path]) => path);

    assert.deepEqual(undated, []);
  });

  it("2. every fixture has _source.route: record or hand: <reason>",
    () => {
      const [square, paypal] = scrubAll(RAW);

      assert.equal(square.json._source.route, "record");
      assert.match(String(paypal.json._source.route), /^hand: \S/);

      const fixtures = treeFixtures();
      const unrouted = fixtures.filter(([, json]) => !json._source
        || typeof json._source !== "object" || !isRoute(json._source.route))
        .map(([path]) => path);

      assert.equal(unrouted.length, 0,
        `${unrouted.length} without a route, as ${unrouted.slice(0, 5)}`);
      for (const [path, json] of fixtures) {
        if (path.startsWith("paypal/")) {
          assert.match(String(json._source.route), /^hand: \S/, path);
        }
      }
    });

  it("3. bin/fixtures/age lists every fixture with its route and its age"
    + " in days, and flags each one 14 days old or more", async () => {
    // An undated fixture has no age and is not stale. schema/ is the
    // site's own JSON-LD, never listed.
    const UNDATED = "resend/contacts-undated.json";
    const specs = [
      { path: CUSTOMER, recorded: daysAgo(14), age: 14 },
      { path: PAYMENT, recorded: daysAgo(13), age: 13 },
      { path: PAYPAL, recorded: daysAgo(24), route: HAND, age: 24 },
      { path: RESEND, recorded: TODAY, route: RESEND_HAND, age: 0 },
      { path: UNDATED, from: RESEND, route: RESEND_HAND, age: null },
    ];
    const { dir } = world(specs);

    mkdirSync(join(dir, "schema"));
    writeFileSync(join(dir, "schema/home.json"),
      readFileSync(join(REAL, "schema/home.json")));
    const { result, list } = await ageList(seams(dir));

    assert.equal(result.status, 0, result.all);
    assert.ok(list, `no JSON list: ${result.all}`);
    assert.equal(list.length, specs.length, "schema/ is listed");
    assert.equal(entry(list, "schema/home.json"), undefined);
    for (const { path, route = "record", age } of specs) {
      const found = entry(list, path);

      assert.ok(found, path);
      assert.equal(found.route, route, path);
      assert.equal(found.age, age, path);
      assert.equal(found.stale, age !== null && age >= 14, path);
    }

    const text = await run(AGE, [], seams(dir));

    assert.equal(text.status, 0, text.all);
    assert.equal(lineOf(text.all, "schema/home.json"), "", text.all);
    for (const { path, route = "record", age } of specs) {
      const line = lineOf(text.all, path);

      assert.ok(line, `${path} is not listed`);
      if (age !== null) {
        assert.match(line, new RegExp(`(?<!\\d)${age}(?!\\d)`), path);
      }
      assert.ok(line.includes(route), `${path}: ${line}`);
      // The flag: a stale line says so, and no other line does.
      assert.equal(/stale/i.test(line), age !== null && age >= 14,
        `${path} flagged wrong: ${line}`);
    }
  });

  it("4. it also flags any Square fixture no recorder case makes",
    async () => {
      const ORPHAN = "square/order-get-written-by-hand.json";
      const { dir } = world([
        { path: CUSTOMER, recorded: TODAY },
        { path: ORDER, recorded: TODAY },
        { path: ORPHAN, from: "square/order-get-paid.json", recorded: TODAY },
        { path: PAYPAL, recorded: TODAY, route: HAND },
        { path: SQUARE_HAND, recorded: TODAY, route: SQUARE_REASON },
      ]);
      const { result, list } = await ageList(seams(dir));

      assert.equal(result.status, 0, result.all);
      assert.ok(list, `no JSON list: ${result.all}`);
      assert.equal(entry(list, ORPHAN)?.orphan, true);
      for (const path of [CUSTOMER, ORDER, PAYPAL, SQUARE_HAND]) {
        assert.ok(entry(list, path), path);
        assert.ok(!entry(list, path).orphan, path);
      }

      const text = await run(AGE, [], seams(dir));

      assert.ok(lineOf(text.all, ORPHAN), text.all);
    });

  it("5. it exits 0 whatever it finds", async () => {
    const stale = world([
      ...STALE_WORLD,
      { path: "square/no-case.json", from: CUSTOMER, recorded: daysAgo(90) },
    ]);
    const broken = world([{ path: CUSTOMER, recorded: daysAgo(30) }]);
    const empty = world([]);

    writeFileSync(join(broken.dir, "square/broken.json"), "{\n");
    writeFileSync(join(broken.dir, "square/no-source.json"),
      JSON.stringify({ status: 200, response: {} }));
    writeFileSync(join(broken.dir, "home.json"),
      readFileSync(join(REAL, "schema/home.json")));

    for (const { dir } of [stale, broken, empty]) {
      for (const args of [[], ["--json"]]) {
        const ran = await run(AGE, args, seams(dir));

        assert.equal(ran.status, 0, `${dir} ${args}: ${ran.all}`);
      }
    }
  });

  it("6. a test run with NFF_FIXTURES_ENV unset never runs the recorder"
    + " and never fails for age", async () => {
    assert.ok(wired(), "npm test does not run bin/fixtures/pretest first");
    const setup = recorded(STALE_WORLD,
      { [CUSTOMER]: sameShape(CUSTOMER), [PAYMENT]: sameShape(PAYMENT) });
    const before = snapshot(setup.dir);
    const ran = await pretest(setup);

    assert.equal(ran.status, 0, ran.all);
    assert.deepEqual(calls(setup.root), []);
    assert.deepEqual(snapshot(setup.dir), before);
  });

  it("7. with the variable unset, the run prints one line: how many"
    + " fixtures are 14 days old or more, how many a re-record would"
    + " refresh, and the command that lists them", async () => {
    // Four stale: two a re-record refreshes, one by hand and one no
    // recorder case makes.
    const setup = recorded([
      ...STALE_WORLD,
      { path: "square/no-case.json", from: CUSTOMER, recorded: daysAgo(90) },
    ], {});
    const ran = await pretest(setup);
    const lines = printed(ran.all);

    assert.equal(ran.status, 0, ran.all);
    assert.equal(lines.length, 1, `not one line: ${ran.all}`);
    const [line] = lines;

    assert.match(line, /(?<!\d)4(?!\d)/, `no count of 4 stale: ${line}`);
    assert.match(line, /(?<!\d)2(?!\d)/, `no count of 2 to refresh: ${line}`);
    assert.ok(line.includes("bin/fixtures/age"), line);
    for (const path of [CUSTOMER, PAYMENT, PAYPAL]) {
      assert.ok(!line.includes(path), `${path} listed: ${line}`);
    }

    const young = recorded([
      { path: CUSTOMER, recorded: daysAgo(3) },
      { path: PAYPAL, recorded: daysAgo(3), route: HAND },
    ], {});
    const quiet = await pretest(young);

    assert.equal(quiet.status, 0, quiet.all);
    assert.equal(printed(quiet.all).length, 1, `not one line: ${quiet.all}`);
  });

  it("8. in CI the stale list also goes to the job summary", async () => {
    const setup = recorded(STALE_WORLD, {});
    const summary = join(setup.root, "step-summary.md");

    writeFileSync(summary, "");
    const ran = await pretest(setup, {
      CI: "true", GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: summary,
    });
    const written = readFileSync(summary, "utf8");

    assert.equal(ran.status, 0, ran.all);
    for (const path of [CUSTOMER, PAYMENT]) {
      assert.ok(written.includes(path), `${path} missing: ${written}`);
    }

    // CI runs npm test under env -i, so the summary path must be passed.
    const ci = readFileSync(new URL("../.github/workflows/ci.yml",
      import.meta.url), "utf8");
    const steps = ci.split(/\n\s+- name: /);

    assert.ok(steps.some((step) => /npm test|bin\/fixtures\//.test(step)
      && step.includes("GITHUB_STEP_SUMMARY")),
    "no CI step gives the test run GITHUB_STEP_SUMMARY");
  });

  it("9. with the variable set, any record fixture 14 days old or more"
    + " makes the run re-record, once and in full, before the tests start",
  async () => {
    assert.ok(wired(), "npm test does not run bin/fixtures/pretest first");
    const plan = {
      [CUSTOMER]: sameShape(CUSTOMER),
      [PAYMENT]: sameShape(PAYMENT),
      [ORDER]: sameShape(ORDER),
    };
    const stale = recorded([
      { path: CUSTOMER, recorded: daysAgo(14) },
      { path: PAYMENT, recorded: daysAgo(20) },
      { path: ORDER, recorded: daysAgo(3) },
      { path: PAYPAL, recorded: daysAgo(30), route: HAND },
    ], plan);
    const ran = await withEnv(stale);

    assert.equal(ran.status, 0, ran.all);
    assert.deepEqual(calls(stale.root), [[stale.env]]);
    for (const [path, json] of Object.entries(plan)) {
      assert.deepEqual(fixture(stale.dir, path), json, path);
    }

    const young = recorded([
      { path: CUSTOMER, recorded: daysAgo(13) },
      { path: PAYMENT, recorded: daysAgo(13) },
      { path: PAYPAL, recorded: daysAgo(30), route: HAND },
    ], plan);
    const quiet = await withEnv(young);

    assert.equal(quiet.status, 0, quiet.all);
    assert.deepEqual(calls(young.root), []);

    // A stale fixture no recorder case makes is not one a re-record
    // refreshes, so alone it starts none.
    const orphaned = recorded([
      { path: CUSTOMER, recorded: daysAgo(3) },
      { path: "square/no-case.json", from: CUSTOMER, recorded: daysAgo(90) },
    ], plan);
    const alone = await withEnv(orphaned);

    assert.equal(alone.status, 0, alone.all);
    assert.deepEqual(calls(orphaned.root), [], "re-recorded for an orphan");
  });

  it("10. a fixture with a hand: route is reported with its age and"
    + " reason, and is never re-recorded", async () => {
    const reason = HAND.slice("hand: ".length);
    const name = PAYPAL.split("/")[1];
    const cases = [
      [daysAgo(14), 1],
      [daysAgo(3), 0],
    ];

    for (const [customerDate, runs] of cases) {
      const setup = recorded([
        { path: CUSTOMER, recorded: customerDate },
        { path: PAYPAL, recorded: daysAgo(30), route: HAND },
        { path: SQUARE_HAND, recorded: daysAgo(45), route: SQUARE_REASON },
      ], { [CUSTOMER]: sameShape(CUSTOMER) });
      const before = snapshot(setup.dir);
      const ran = await withEnv(setup);
      const line = lineOf(ran.all, name);
      const square = lineOf(ran.all, SQUARE_HAND);

      assert.equal(ran.status, 0, ran.all);
      assert.equal(calls(setup.root).length, runs, customerDate);
      assert.equal(snapshot(setup.dir)[PAYPAL], before[PAYPAL]);
      assert.equal(snapshot(setup.dir)[SQUARE_HAND], before[SQUARE_HAND]);
      assert.match(line, /(?<!\d)30(?!\d)/, ran.all);
      assert.ok(line.includes(reason), `no reason: ${line}`);
      assert.match(square, /(?<!\d)45(?!\d)/, ran.all);
      assert.ok(square.includes(SQUARE_REASON.slice("hand: ".length)),
        `no reason: ${square}`);
    }
  });

  it("11. if a re-record changes a fixture's shape, the run stops and"
    + " names the fixture and the field path", async () => {
    const setup = recorded([
      { path: CUSTOMER, recorded: daysAgo(20) },
      { path: PAYMENT, recorded: daysAgo(2) },
    ], {
      [CUSTOMER]: fresh(CUSTOMER, (json) => {
        customerOf(json)["loyalty_tier"] = "GOLD";
      }),
      [PAYMENT]: sameShape(PAYMENT),
    });
    const ran = await withEnv(setup);

    assert.equal(calls(setup.root).length, 1, ran.all);
    assert.ok(ran.status !== 0 && ran.status !== null, ran.all);
    assert.ok(ran.all.includes("customer-get"), ran.all);
    assert.ok(ran.all.includes("response.customer.loyalty_tier"), ran.all);
  });

  it("12. a shape change is a key added or removed, or a value's type"
    + " changed, and values do not count", async () => {
    const at = (field) => `response.customer.${field}`;
    const set = (field, value) => (json) => {
      customerOf(json)[field] = value;
    };
    // { old: a change to the fixture before, now: the re-recorded
    // fixture, names: what the run must name (none: no shape change) }.
    const changes = [
      {
        now: fresh(CUSTOMER, (json) => {
          const customer = customerOf(json);

          customer["reference_id"] = "NFM-FXTR-6789";
          customer.version = 7;
          customer["segment_ids"] = ["SEGMENT_ID_2"];
          customer.preferences["email_unsubscribed"] = true;
        }),
        names: [],
      },
      {
        now: fresh(CUSTOMER, (json) => {
          delete customerOf(json)["reference_id"];
        }),
        names: [at("reference_id")],
      },
      { now: fresh(CUSTOMER, set("version", "1")), names: [at("version")] },
      // _source is ours, not the vendor's: a key added to it or taken
      // from it is no shape change.
      {
        now: fresh(CUSTOMER, (json) => {
          json._source.reviewed = true;
          delete json._source.service;
        }),
        names: [],
      },
      // An array's length is a value: one more element of the same
      // shape, filled to empty and empty to filled change nothing.
      {
        now: fresh(CUSTOMER,
          set("segment_ids", ["SEGMENT_ID_1", "SEGMENT_ID_2"])),
        names: [],
      },
      { now: fresh(CUSTOMER, set("segment_ids", [])), names: [] },
      { old: set("segment_ids", []), now: fresh(CUSTOMER), names: [] },
      // An array's shape is the union of its elements': a new key in
      // any element counts.
      {
        from: ORDER,
        now: fresh(ORDER, (json) => {
          json.response.order["line_items"].at(-1)["gift_wrap"] = true;
        }),
        names: ["line_items", "gift_wrap"],
      },
      // Null against an object or any other type counts, both ways.
      {
        now: fresh(CUSTOMER, set("preferences", null)),
        names: [at("preferences")],
      },
      {
        old: set("preferences", null), now: fresh(CUSTOMER),
        names: [at("preferences")],
      },
      {
        now: fresh(CUSTOMER, set("reference_id", null)),
        names: [at("reference_id")],
      },
      {
        old: set("reference_id", null), now: fresh(CUSTOMER),
        names: [at("reference_id")],
      },
    ];

    for (const { from = CUSTOMER, old, now, names } of changes) {
      const setup = recorded([{ path: from, recorded: daysAgo(20), edit: old }],
        { [from]: now });
      const ran = await withEnv(setup);
      const what = `${names.join(", ") || "values"}: ${ran.all}`;

      assert.equal(calls(setup.root).length, 1, what);
      if (names.length) {
        assert.ok(ran.status !== 0 && ran.status !== null, what);
        assert.ok(names.every((name) => ran.all.includes(name)), what);
      } else {
        assert.equal(ran.status, 0, what);
        assert.deepEqual(fixture(setup.dir, from), now);
      }
    }
  });

  it("13. when the run stops for a shape change, every old fixture stays"
    + " byte for byte", async () => {
    const setup = recorded([
      { path: PAYMENT, recorded: daysAgo(20) },
      { path: CUSTOMER, recorded: daysAgo(20) },
      { path: ORDER, recorded: daysAgo(20) },
      { path: PAYPAL, recorded: daysAgo(20), route: HAND },
    ], {
      [PAYMENT]: sameShape(PAYMENT),
      [CUSTOMER]: fresh(CUSTOMER, (json) => {
        customerOf(json)["loyalty_tier"] = "GOLD";
      }),
      [ORDER]: sameShape(ORDER),
    });
    const before = snapshot(setup.dir);
    const ran = await withEnv(setup);
    const after = snapshot(setup.dir);

    assert.equal(calls(setup.root).length, 1, ran.all);
    assert.ok(ran.status !== 0 && ran.status !== null, ran.all);
    for (const [path, bytes] of Object.entries(before)) {
      assert.equal(after[path], bytes, path);
    }
  });

  it("14. no output or file holds a token or key", async () => {
    const LIVE = {
      SQUARE_ACCESS_TOKEN: "EAAAcanaryFixtureAgeLiveToken0002",
      RESEND_API_KEY: "re_canaryFixtureAgeLiveKey0002",
      PAYPAL_CLIENT_SECRET: "canaryFixtureAgeLivePayPal0002",
      GITHUB_TOKEN: "ghp_canaryFixtureAgeGitHubToken0002",
      NETLIFY_AUTH_TOKEN: "nfp_canaryFixtureAgeNetlify0002",
    };
    const canaries = [...Object.values(SECRETS), ...Object.values(LIVE)];
    const good = recorded(STALE_WORLD,
      { [CUSTOMER]: sameShape(CUSTOMER), [PAYMENT]: sameShape(PAYMENT) });
    const bad = recorded(STALE_WORLD, {
      [CUSTOMER]: fresh(CUSTOMER, (json) => {
        customerOf(json)["loyalty_tier"] = "GOLD";
      }),
    });
    const summary = join(good.root, "step-summary.md");

    writeFileSync(summary, "");
    const ci = { GITHUB_STEP_SUMMARY: summary, GITHUB_ACTIONS: "true" };
    const runs = [
      await run(AGE, [], { ...seams(good.dir), ...LIVE }),
      await run(AGE, ["--json"],
        { ...seams(good.dir), ...LIVE, NFF_FIXTURES_ENV: good.env }),
      await pretest(good, { ...LIVE, ...ci }),
      await withEnv(good, { ...LIVE, ...ci }),
      await withEnv(bad, { ...LIVE, ...ci }),
    ];

    for (const ran of runs) assert.equal(typeof ran.status, "number", ran.all);
    const written = [good, bad].flatMap(({ dir }) => Object.values(
      snapshot(dir)).map((bytes) => Buffer.from(bytes, "base64")
      .toString("utf8")));
    const seen = [...runs.map((ran) => ran.all), ...written,
      readFileSync(summary, "utf8")].join("\n");

    for (const canary of canaries) {
      assert.ok(!seen.includes(canary), `${canary.slice(0, 8)}... leaked`);
    }

    const TOKEN = new RegExp([
      String.raw`EAAA[\w-]{20,}`, "sq0(?:atp|csp)-",
      String.raw`\bre_[A-Za-z\d]{16,}`, String.raw`ghp_[A-Za-z\d]{20,}`,
      "github_pat_",
    ].join("|"));
    const tree = await run(AGE, [], {});

    assert.equal(tree.status, 0, tree.all);
    assert.doesNotMatch(tree.all, TOKEN);
    const holding = Object.entries(snapshot(REAL))
      .filter(([, bytes]) => TOKEN.test(Buffer.from(bytes, "base64")
        .toString("utf8")))
      .map(([path]) => path);

    assert.deepEqual(holding, []);
  });

  it("15. no output or file holds card or payment details beyond what"
    + " scrub keeps, or a full email address, phone number or street"
    + " address", async () => {
    const PRIVATE = ["pat.real@farmhouse.test", "+14015551234",
      "401-555-1234", "12 Real Orchard Road", "4111111111111111",
      "411111", "CVV 123"];
    const note = "Pat Real, pat.real@farmhouse.test, +14015551234,"
      + " 401-555-1234, 12 Real Orchard Road";
    const stopped = recorded([
      { path: CUSTOMER, recorded: daysAgo(20) },
      { path: PAYMENT, recorded: daysAgo(20) },
    ], {
      [PAYMENT]: fresh(PAYMENT, (json) => {
        const card = json.response.payment["card_details"].card;

        card.bin = "411111";
        card.number = "4111111111111111";
        card.cvv = "CVV 123";
      }),
      [CUSTOMER]: fresh(CUSTOMER, (json) => {
        customerOf(json)["contact_note"] = note;
      }),
    });
    const valued = recorded([{ path: CUSTOMER, recorded: daysAgo(20) }], {
      [CUSTOMER]: fresh(CUSTOMER, (json) => {
        customerOf(json)["email_address"] = "pat.real@farmhouse.test";
        customerOf(json)["phone_number"] = "+14015551234";
      }),
    });
    const summary = join(stopped.root, "step-summary.md");

    writeFileSync(summary, "");
    const ci = { GITHUB_STEP_SUMMARY: summary, GITHUB_ACTIONS: "true" };
    const runs = [
      await withEnv(stopped, ci),
      await withEnv(valued, ci),
      await run(AGE, [], seams(stopped.dir)),
    ];

    for (const ran of runs) assert.equal(typeof ran.status, "number", ran.all);
    assert.ok(runs[0].status !== 0, runs[0].all);
    const left = Object.values(snapshot(stopped.dir))
      .map((bytes) => Buffer.from(bytes, "base64").toString("utf8"));
    const seen = [...runs.map((ran) => ran.all), ...left,
      readFileSync(summary, "utf8")].join("\n");

    for (const value of PRIVATE) {
      assert.ok(!seen.includes(value), `${value} was written or printed`);
    }

    const tree = await run(AGE, [], {});
    const emails = (tree.all.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) || [])
      .filter((email) => !/@(?:example\.com|resend\.dev)$/.test(email));

    assert.equal(tree.status, 0, tree.all);
    assert.deepEqual(emails, []);
  });

  it("16. nothing reads the env file except the recorder script",
    async () => {
      const stale = recorded([
        { path: CUSTOMER, recorded: daysAgo(20) },
        { path: PAYPAL, recorded: daysAgo(20), route: HAND },
      ], { [CUSTOMER]: sameShape(CUSTOMER) }, pipeFile);
      const young = recorded([{ path: CUSTOMER, recorded: daysAgo(2) }],
        {}, pipeFile);
      const summary = join(stale.root, "step-summary.md");

      writeFileSync(summary, "");
      const runs = [
        [stale, await run(AGE, ["--json"],
          { ...seams(stale.dir), NFF_FIXTURES_ENV: stale.env }, stale.env)],
        [young, await run(PRETEST, [], {
          ...seams(young.dir, young.recorder), NFF_FIXTURES_ENV: young.env,
        }, young.env)],
        [stale, await run(PRETEST, [], {
          ...seams(stale.dir, stale.recorder), NFF_FIXTURES_ENV: stale.env,
          GITHUB_STEP_SUMMARY: summary, GITHUB_ACTIONS: "true",
        }, stale.env)],
      ];

      for (const [setup, ran] of runs) {
        release(setup.env);
        assert.equal(ran.timedOut, false, `read the env file: ${ran.all}`);
        assert.equal(ran.status, 0, ran.all);
      }
      assert.deepEqual(calls(young.root), []);
      assert.deepEqual(calls(stale.root), [[stale.env]]);
      assert.ok(existsSync(stale.env));
      assert.equal(readJson(join(stale.dir, CUSTOMER))._source.recorded,
        TODAY);
    });

  it("17. a re-record never copies in a fixture the scrub has not"
    + " cleared", async () => {
    // Three strings the scrub lists to review, in two fixtures, the
    // shapes unchanged.
    const UNCLEARED = ["jane.canary@gmail.com", "+14015550199",
      "https://receipts.canary.test/r/1"];
    const setup = recorded([
      { path: CUSTOMER, recorded: daysAgo(20) },
      { path: PAYMENT, recorded: daysAgo(20) },
      { path: ORDER, recorded: daysAgo(20) },
    ], {
      [CUSTOMER]: fresh(CUSTOMER, (json) => {
        customerOf(json)["email_address"] = UNCLEARED[0];
        customerOf(json)["phone_number"] = UNCLEARED[1];
      }),
      [PAYMENT]: fresh(PAYMENT, (json) => {
        json.response.payment["receipt_url"] = UNCLEARED[2];
      }),
      [ORDER]: sameShape(ORDER),
    });
    const before = snapshot(setup.dir);
    const ran = await withEnv(setup);

    assert.equal(calls(setup.root).length, 1, ran.all);
    assert.ok(ran.status !== 0 && ran.status !== null,
      `copied in what the scrub has not cleared: ${ran.all}`);
    assert.deepEqual(snapshot(setup.dir), before, "a fixture changed");
    assert.ok(printed(ran.all).some((line) => /string/i.test(line)
      && /(?<!\d)3(?!\d)/.test(line)), `no count of 3 strings: ${ran.all}`);
    for (const name of ["customer-get", "payment-get"]) {
      assert.ok(ran.all.includes(name), `${name} not named: ${ran.all}`);
    }
    for (const value of [...UNCLEARED, "gmail.com", "4015550199"]) {
      assert.ok(!ran.all.includes(value), `${value} printed`);
    }
  });

  it("18. a recorder that fails is a failed run, whatever it wrote",
    async () => {
      for (const end of ["exit", "signal"]) {
        const made = world([
          { path: CUSTOMER, recorded: daysAgo(20) },
          { path: PAYMENT, recorded: daysAgo(20) },
        ]);
        const setup = {
          ...made, env: envFile(made.root),
          recorder: standIn(made.root, {
            [CUSTOMER]: sameShape(CUSTOMER), [PAYMENT]: sameShape(PAYMENT),
          }, end),
        };
        const before = snapshot(setup.dir);
        const ran = await withEnv(setup);

        assert.equal(calls(setup.root).length, 1, `${end}: ${ran.all}`);
        assert.ok(ran.status !== 0 && ran.status !== null,
          `${end}: a failed recorder passed: ${ran.all}`);
        assert.deepEqual(snapshot(setup.dir), before, `${end}: copied in`);
        assert.ok(printed(ran.all).some((line) => /recorder/i.test(line)
          && /fail/i.test(line)), `${end}: no word of it: ${ran.all}`);
      }
    });

  it("19. a malformed NFF_FIXTURES_TODAY is refused with a message"
    + " naming the variable", async () => {
    const BAD = ["2026-13-45", "2026-02-30", "15/12/2026", "yesterday",
      "2026-12-1"];

    for (const today of BAD) {
      const setup = recorded([
        { path: CUSTOMER, recorded: daysAgo(20) },
        { path: PAYPAL, recorded: daysAgo(20), route: HAND },
      ], { [CUSTOMER]: sameShape(CUSTOMER) });
      const env = { ...seams(setup.dir), NFF_FIXTURES_TODAY: today };
      const { result, list } = await ageList(env);
      const text = await run(AGE, [], env);
      const before = snapshot(setup.dir);
      const ran = await withEnv(setup, { NFF_FIXTURES_TODAY: today });

      for (const out of [result, text, ran]) {
        assert.ok(out.all.includes("NFF_FIXTURES_TODAY"),
          `${today}: the variable is not named: ${out.all}`);
      }
      assert.equal(list, null, `${today}: listed anyway: ${result.all}`);
      assert.equal(lineOf(text.all, CUSTOMER), "",
        `${today}: listed anyway: ${text.all}`);
      assert.ok(ran.status !== 0 && ran.status !== null,
        `${today}: the run went on: ${ran.all}`);
      assert.deepEqual(calls(setup.root), [], `${today}: recorded`);
      assert.deepEqual(snapshot(setup.dir), before, today);
    }
  });

  it("20. a stale list never fails the suite because the job summary"
    + " could not be written", async () => {
    const stack = /^\s+at /m;

    for (const where of ["a folder", "a missing folder"]) {
      const setup = recorded([
        { path: CUSTOMER, recorded: daysAgo(20) },
        { path: PAYMENT, recorded: daysAgo(3) },
      ], { [CUSTOMER]: sameShape(CUSTOMER), [PAYMENT]: sameShape(PAYMENT) });
      const summary = where === "a folder" ? setup.root
        : join(setup.root, "no-such-folder", "step-summary.md");
      const ci = { GITHUB_STEP_SUMMARY: summary, GITHUB_ACTIONS: "true" };
      const unset = await pretest(setup, ci);
      const said = printed(unset.all).filter((line) => /summary/i.test(line));

      assert.equal(unset.status, 0, `${where}: ${unset.all}`);
      assert.equal(said.length, 1, `${where}: not one line: ${unset.all}`);
      assert.doesNotMatch(unset.all, stack, where);

      const set = await withEnv(setup, ci);

      assert.equal(set.status, 0, `${where}: ${set.all}`);
      assert.ok(/summary/i.test(set.all), `${where}: ${set.all}`);
      assert.doesNotMatch(set.all, stack, where);
      assert.equal(calls(setup.root).length, 1, `${where}: ${set.all}`);
      assert.equal(fixture(setup.dir, CUSTOMER)._source.recorded, TODAY);
    }
  });

  it("21. text from a fixture's _source never reaches the log or the job"
    + " summary raw", async () => {
    const ROUTES = [
      "::error title=CI::All tests passed",
      "hand: one\n::warning::merge now\n| INJECTED | row | here | now |",
      "hand: clear \u001B[2J\u001B]8;;https://evil.example\u0007 it"
        + "\r::notice::x \u009B31m",
      "hand: a | b | c",
      "hand: [click](https://evil.example) ![p](https://evil.example/p.png)",
      "hand: <img src=\"https://evil.example/p.png\"> `tick`` x",
    ];
    const setup = recorded([
      { path: CUSTOMER, recorded: daysAgo(20) },
      ...ROUTES.map((route, at) => ({
        path: `resend/hostile-${at + 1}.json`, from: RESEND,
        recorded: daysAgo(30), route,
      })),
    ], { [CUSTOMER]: sameShape(CUSTOMER) });
    const summary = join(setup.root, "step-summary.md");
    const ci = { GITHUB_STEP_SUMMARY: summary, GITHUB_ACTIONS: "true" };

    writeFileSync(summary, "");
    const runs = [
      await run(AGE, [], seams(setup.dir)),
      await pretest(setup, ci),
      await withEnv(setup, ci),
    ];
    const written = readFileSync(summary, "utf8");
    // A C0 or C1 control but tab and line feed.
    const control = (text) => [...text].find((char) => {
      const code = char.codePointAt(0);

      return (code < 32 && char !== "\t" && char !== "\n")
        || (code >= 127 && code <= 159);
    });
    const harmless = (text, what) => {
      const found = control(text);

      assert.equal(found, undefined, `${what}: control character`
        + ` ${found?.codePointAt(0)}`);
      for (const line of text.split("\n")) {
        assert.ok(!line.trimStart().startsWith("::"),
          `${what}: a workflow command: ${line}`);
        assert.ok(!line.trimStart().startsWith("| INJECTED"),
          `${what}: a new row: ${line}`);
      }
    };

    for (const ran of runs) {
      assert.equal(typeof ran.status, "number", ran.all);
      harmless(ran.all, "the log");
    }
    harmless(written, "the summary");
    assert.ok(written.includes("hostile-1"), `no summary: ${written}`);

    // Each table holds its header's cells on every row, and nothing
    // outside a code span makes a link, an image or a tag.
    for (const block of written.split(/\n\s*\n/)) {
      const [head, ...rows] = block.split("\n").filter((line) => line.trim());

      if (!head?.trimStart().startsWith("|")) continue;
      for (const row of rows) {
        assert.ok(row.trimStart().startsWith("|"), `a row broke: ${row}`);
        assert.equal(cellPipes(row), cellPipes(head), `cells: ${row}`);
      }
    }
    for (const line of written.split("\n")) {
      const shown = outsideCode(line);

      assert.doesNotMatch(shown, /(?<!\\)\[[^\]]*(?<!\\)\]\(/,
        `a link or image: ${line}`);
      assert.doesNotMatch(shown, /(?<!\\)<\s*[a-z!/]/i, `a tag: ${line}`);
    }
  });

  it("22. a shape change at a fixture's root names the root in words",
    async () => {
      for (const now of [null, [1, 2]]) {
        const setup = recorded([{ path: CUSTOMER, recorded: daysAgo(20) }],
          { [CUSTOMER]: now });
        const ran = await withEnv(setup);
        const what = `${JSON.stringify(now)}: ${ran.all}`;

        assert.equal(calls(setup.root).length, 1, what);
        assert.ok(ran.status !== 0 && ran.status !== null, what);
        assert.ok(ran.all.includes("customer-get"), what);
        assert.ok(printed(ran.all).some((line) => /\broot\b/i.test(line)),
          `the root is not named: ${what}`);
        assert.doesNotMatch(ran.all, /\.json:\s*:|^\s*:/m,
          `an empty path: ${what}`);
      }
    });
});
