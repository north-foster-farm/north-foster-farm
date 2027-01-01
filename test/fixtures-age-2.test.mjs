// Criteria tests 27 and 28 for the 14-day fixture rule (pull request
// #1074, Re-record fixtures once they are 14 days old), from its second
// reviews: test/fixtures-age.test.mjs holds 1 to 22 and
// test/fixtures-review.test.mjs 23 to 26. One test per criterion, named
// for it, written from the criteria and not from how a fix might be
// built. Every run is bin/fixtures/pretest on a temporary world, with
// NFF_FIXTURES_ENV unset, so no recorder runs. The seams are listed in
// fixtures-age-kit.mjs.

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  CUSTOMER, HAND, ORDER, PAYMENT, PAYPAL, PRETEST, TODAY, daysAgo, printed,
  run, seams, world,
} from "./fixtures-age-kit.mjs";

const ORPHAN = "square/order-get-written-by-hand.json";

// The run in CI, its job summary at `summary` (made empty first when
// `made`). -> { ran, line, lines, summary: its text or null }
const ci = async (specs, { made = true } = {}) => {
  const { root, dir } = world(specs);
  const file = join(root, "step-summary.md");

  if (made) writeFileSync(file, "");

  const ran = await run(PRETEST, [], {
    ...seams(dir), CI: "true", GITHUB_ACTIONS: "true",
    GITHUB_STEP_SUMMARY: file,
  });
  const lines = printed(ran.all);

  return {
    ran, lines, line: lines.join(" "),
    summary: existsSync(file) ? readFileSync(file, "utf8") : null,
  };
};

// Words that are wrong next to a count of one.
const ONE_WRONG = /(?<!\d)1 (?:are|fixtures|days|have|were)\b/;

test("27. The one line a test run prints is true and grammatical at " +
  "every count: at 1 it says \"1 is\" and \"1 day\", and a Square " +
  "fixture no recorder case makes is counted in the line whenever the " +
  "CI summary lists it, so the line never says none while the summary " +
  "lists one.", async (t) => {
  await t.test("one stale fixture", async () => {
    const { ran, lines, line } = await ci([
      { path: CUSTOMER, recorded: daysAgo(30) },
      { path: ORDER, recorded: TODAY },
    ]);

    assert.equal(ran.status, 0, ran.all);
    assert.equal(lines.length, 1, `not one line: ${ran.all}`);
    assert.match(line, /(?<!\d)1 is\b/, `"1 is": ${line}`);
    assert.doesNotMatch(line, ONE_WRONG, `wrong at 1: ${line}`);
  });

  await t.test("two stale fixtures", async () => {
    const { lines, line } = await ci([
      { path: CUSTOMER, recorded: daysAgo(30) },
      { path: PAYMENT, recorded: daysAgo(14) },
    ]);

    assert.equal(lines.length, 1, `not one line: ${line}`);
    assert.match(line, /(?<!\d)2 are\b/, `"2 are": ${line}`);
  });

  // An orphan recorded today: the summary lists it, though nothing is
  // stale.
  await t.test("a Square fixture no recorder case makes", async () => {
    const { ran, lines, line, summary } = await ci([
      { path: CUSTOMER, recorded: TODAY },
      { path: ORPHAN, from: "square/order-get-paid.json", recorded: TODAY },
    ]);

    assert.equal(ran.status, 0, ran.all);
    assert.ok(String(summary).includes(ORPHAN),
      `set up: the summary lists it: ${summary}`);
    assert.equal(lines.length, 1, `not one line: ${ran.all}`);
    assert.doesNotMatch(line, /\bnone\b/i,
      `says none while the summary lists one: ${line}`);
    assert.match(line, /(?<!\d)1(?!\d)/, `counts it: ${line}`);
    assert.doesNotMatch(line, ONE_WRONG, `wrong at 1: ${line}`);
  });
});

test("28. When nothing is stale and nothing is orphaned, no job " +
  "summary is written at all.", async (t) => {
  const YOUNG = [
    { path: CUSTOMER, recorded: daysAgo(3) },
    { path: ORDER, recorded: TODAY },
    { path: PAYPAL, recorded: daysAgo(13), route: HAND },
  ];

  await t.test("no summary file before the run", async () => {
    const { ran, summary } = await ci(YOUNG, { made: false });

    assert.equal(ran.status, 0, ran.all);
    assert.equal(summary, null, `a summary was written: ${summary}`);
  });

  await t.test("an empty summary file before the run", async () => {
    const { ran, summary } = await ci(YOUNG);

    assert.equal(ran.status, 0, ran.all);
    assert.equal(summary, "", `the summary was written to: ${summary}`);
  });
});
