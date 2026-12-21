// The money change moves from 1 January to 1 February 2027 (#426,
// James, 2026-12-21): the delivery minimum rises to $50 and the $5
// off $50 tier ends on 2027-02-01 instead. Only the date moves. The
// criteria tests, written before the change from that decision
// alone, one test per criterion. Held out of `npm test` by its name;
// the change that meets it turns it on with
//
//   git mv test/money-change-date.criteria.mjs \
//     test/money-change-date.test.mjs
//
// Every customer word is on hold (#426), so the delivery policy test
// pins only the date its coming-change sentence prints, not the rest
// of the sentence. The seams are the ones test/money-change.test.mjs
// uses: moneyOn, computeTotals, validateOrder, the launch facts,
// runJobs's rebuild step and remindersOn. The page's own figures by
// day are e2e's (support/money-day.mjs reads the data's date).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import catalog from "../data/catalog.json" with { type: "json" };
import terms from "../netlify/functions/lib/terms.mjs";
import { indexCatalog } from "../assets/scripts/order/lib/catalog.mjs";
import { moneyOn } from "../assets/scripts/order/lib/money-on.mjs";
import {
  computeTotals, meetsMinimum,
} from "../assets/scripts/order/lib/totals.mjs";
import { validateOrder } from "../assets/scripts/order/lib/validate.mjs";
import { instant, label } from "../assets/scripts/order/lib/zoned.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { facts } from "../netlify/functions/lib/launch.mjs";
import {
  KEEP_DAYS, LEAD_DAYS, remindersOn,
} from "../netlify/functions/lib/reminders.mjs";

const ZONE = "America/New_York";
const DAY = "2027-02-01";
const OLD_DAY = "2027-01-01";
const ny = (iso, h, m = 0) => instant(iso, h, m, ZONE);
const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`)
  + n * 86_400_000).toISOString().slice(0, 10);

const index = indexCatalog(catalog);
const EGG = "NFF-CHK-EGG-LG"; // $7
const CHICKEN = "NFF-CHK-WHL-35-39"; // $30

// Every day from 1 January through 31 January 2027.
const JANUARY = Array.from({ length: 31 },
  (_, i) => `2027-01-${String(i + 1).padStart(2, "0")}`);

const thresholds = (money) => money.bulkTiers.map((t) => t.threshold);

// $60 of chicken, delivered, on the prices of `day`.
const sixty = (day) => computeTotals({
  lines: [{ sku: CHICKEN, qty: 2 }], method: "delivery", index,
  money: moneyOn(terms.money, day),
});

// A $42 delivery order (six dozen eggs) for the Thursday `date`,
// checked as the server checks it at `now`.
const fortyTwo = (now, date) => validateOrder({
  customer: {
    firstName: "Pat", lastName: "Example", email: "pat@example.com",
    phone: "401-555-0100", contact: "text",
  },
  lines: [{ sku: EGG, qty: 6 }],
  fulfilment: {
    method: "delivery", date,
    delivery: {
      address1: "1 Main St", town: "Foster", zip: "02825",
      cooler: "Side porch",
    },
  },
}, { index, terms, now });

describe("the money change's date in the site's data", () => {
  it("takes effect on 2027-02-01 and on no earlier day", () => {
    const changes = terms.money.changes || [];

    assert.deepEqual(changes, [
      { from: DAY, deliveryMinimum: 50, dropTiers: [50] },
    ], "only the date moves");
    assert.ok(changes.every((c) => c.from >= DAY), "no earlier change");
  });
});

describe("the prices through January 2027", () => {
  it("keep the $40 minimum and the $5 off $50 tier from 1 to 31 January",
    () => {
      for (const day of JANUARY) {
        const money = moneyOn(terms.money, day);

        assert.equal(money.deliveryMinimum, 40, day);
        assert.deepEqual(thresholds(money), [50, 100, 150, 200], day);
        assert.equal(sixty(day).discountAmount, 500, `$5 off $60 on ${day}`);
      }

      const eggs = (qty, day) => computeTotals({
        lines: [{ sku: EGG, qty }], method: "delivery", index,
        money: moneyOn(terms.money, day),
      });

      assert.ok(meetsMinimum(eggs(6, OLD_DAY), moneyOn(terms.money, OLD_DAY)),
        "$42 meets the minimum on 1 January");

      // The server, at the first and the last minute of January.
      assert.ok(fortyTwo(ny(OLD_DAY, 0, 10), "2027-01-07").ok,
        "$42 taken on 1 January");
      assert.ok(fortyTwo(ny("2027-01-31", 23, 59), "2027-02-04").ok,
        "$42 taken late on 31 January");

      assert.equal(facts(ny(OLD_DAY, 9)).minimum, "$40");
      assert.equal(facts(ny("2027-01-31", 23, 59)).minimum, "$40");
      assert.equal(facts(ny("2027-01-31", 23, 59)).bulkFirstAt, "$50");
    });
});

describe("the prices from February 2027", () => {
  it("raise the minimum to $50 and end the $50 tier from 1 February", () => {
    for (const day of [DAY, "2027-02-02", "2027-03-01", "2030-06-01"]) {
      const money = moneyOn(terms.money, day);

      assert.equal(money.deliveryMinimum, 50, day);
      assert.deepEqual(thresholds(money), [100, 150, 200], day);
      assert.equal(money.changes, undefined, day);
      assert.equal(sixty(day).discountAmount, 0, `nothing off $60 on ${day}`);
    }

    const late = fortyTwo(ny(DAY, 0, 0), "2027-02-04");

    assert.equal(late.status, 422, "$42 refused from midnight");
    assert.match(late.errors["delivery.minimum"], /\$50/);

    assert.equal(facts(ny(DAY, 0, 0)).minimum, "$50");
    assert.equal(facts(ny(DAY, 0, 0)).bulkFirstAt, "$100");
  });
});

// Built as home-ways.test.mjs builds, with the build's real clock: on
// a day before 2027-02-01 the sentence is there. Where Hugo is not
// installed (CI's test job) this is skipped.
const root = join(import.meta.dirname, "..");
const hasHugo = spawnSync("hugo", ["version"]).status === 0;
const buildDay = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE })
  .format(new Date());
const text = (html) => html
  .replace(/<[^>]+>/g, " ")
  .replaceAll(String.fromCharCode(0xa0), " ")
  .replaceAll(String.fromCharCode(0x2060), "")
  .replace(/\s+/g, " ");

describe("the built delivery policy page", {
  skip: !hasHugo || buildDay >= DAY,
}, () => {
  let out;
  let page;

  before(() => {
    out = mkdtempSync(join(tmpdir(), "nff-change-date-"));

    const run = spawnSync("hugo", ["--gc", "--quiet", "--environment",
      "production", "-d", out], { cwd: root, encoding: "utf8" });

    assert.equal(run.status, 0, run.stderr);
    page = text(readFileSync(join(out, "delivery-policy", "index.html"),
      "utf8"));
  });

  after(() => rmSync(out, { recursive: true, force: true }));

  it("names February 1, 2027 for the coming change and not January 1",
    () => {
      const said = page.match(/From [A-Z][a-z]+ \d+, \d{4}, /g) || [];

      assert.deepEqual(said, ["From February 1, 2027, "]);
      assert.ok(!page.includes("January 1, 2027"), "no January 1, 2027");
    });
});

describe("the jobs on the change's day", () => {
  const HOOK = "https://api.netlify.com/build_hooks/abc";
  const run = async (stores, when) => {
    const posts = [];
    const fetchImpl = async (url, init) => {
      posts.push([url, init.method]);

      return { ok: true, status: 200 };
    };
    const report = await runJobs(stores, {
      env: { PICKUP_SCHEDULE_HOOK: HOOK },
      mail: async () => ({ id: "m" }), fetchImpl,
      now: when, realNow: when,
    });

    return { report, posts };
  };

  it("start the day's rebuild on 2027-02-01 and not on 2027-01-01",
    async () => {
      const stores = testStores();

      for (const when of [ny(OLD_DAY, 0, 10), ny(OLD_DAY, 9),
        ny("2027-01-08", 9), ny("2027-01-31", 23, 50)]) {
        const quiet = await run(stores, when);

        assert.deepEqual(quiet.posts, [], when.toISOString());
        assert.deepEqual(quiet.report.rebuilt, [], when.toISOString());
      }

      const day = await run(stores, ny(DAY, 0, 10));

      assert.deepEqual(day.posts, [[HOOK, "POST"]]);
      assert.deepEqual(day.report.rebuilt, [DAY]);
    });

  it("show the morning reminder around 2027-02-01 and not for 1 January",
    () => {
      const first = addDays(DAY, -LEAD_DAYS);
      const last = addDays(DAY, KEEP_DAYS);

      assert.deepEqual(remindersOn(OLD_DAY), [], "nothing on 1 January");
      assert.deepEqual(remindersOn(addDays(OLD_DAY, -LEAD_DAYS)), [],
        "nothing ahead of 1 January");
      assert.deepEqual(remindersOn(addDays(first, -1)), []);
      assert.equal(remindersOn(first).length, 1, first);
      assert.equal(remindersOn(DAY).length, 1, DAY);
      assert.equal(remindersOn(last).length, 1, last);
      assert.deepEqual(remindersOn(addDays(last, 1)), []);

      const [reminder] = remindersOn(DAY);

      assert.ok(reminder.includes(label(DAY)), "names 1 February");
      assert.ok(!reminder.includes(label(OLD_DAY)), "not 1 January");
    });
});
