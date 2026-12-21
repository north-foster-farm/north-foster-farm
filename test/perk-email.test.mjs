// Criteria tests for #1099 (Email a customer when perks are added,
// once per run of changes), one per box of its "Done when" list,
// numbered as there. Written before the implementation, by a different
// agent, from the issue alone. What each test expects is the contract.
//
// The name keeps this file out of `npm test`, which runs *.test.mjs,
// until the feature is built: the implementer renames it to
// perk-email.test.mjs then.
//
// Every test drives the paths that exist today, `addPerk` and
// `removePerk` (lib/perks.mjs), `runJobs` (lib/jobs.mjs) and
// `bin/nff perks add`, so no new module's name is part of the
// contract. The jobs here stand for "the jobs send what is due, as
// they do for an untold credit grant".
//
// Readings where the issue is silent or a box cannot be tested as
// written:
// - Box 3, "a test covers each line above", is read as each bullet of
//   "What to build": test 3 covers the removal bullets and the one
//   send per run of changes (no second email on the next run).
// - Box 4, James's approval, is his to give in the pull request. Test 4
//   holds the email to the one-off he approved on 2026-12-17: its
//   subject for one perk, "Hi NAME,", "Good news! We added the",
//   "Friends and family" as the friends perk's name, its two buttons,
//   and the benefits as his draft words them.
// - The benefit lines are James's draft words: "Friends and family
//   pricing on all products", "Free delivery" and "No minimum on
//   delivery orders", one list item each in the text body.
// - The perk email is told apart from other mail by its address and
//   by "perk" in its subject, since the subject for several perks is
//   still to decide.
// - The send's log line is `perk.told`, as a credit grant's is
//   `credit.told`, with the address masked and each perk type it told.
// - `--now` is a bare flag on `bin/nff perks add`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync, readFileSync, readdirSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import terms from "../data/delivery.json" with { type: "json" };
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { addPerk, removePerk } from "../netlify/functions/lib/perks.mjs";
import { saveCustomer } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const MINUTE = 60_000;
// 10:00 AM in the farm's zone, so no wait crosses a day.
const t0 = instant("2026-12-22", 10, 0, terms.timeZone);
const at = (minutes) => new Date(t0.getTime() + minutes * MINUTE);
const PAT = "pat.example@example.com";
const env = {
  FARM_NOTIFICATIONS_EMAIL: "farm@x.com",
  DEV_NOTIFICATIONS_EMAIL: "dev@x.com",
  URL: "https://x",
  PICKUP_SCHEDULE: process.env.PICKUP_SCHEDULE,
};

const BENEFITS = {
  friendsPricing: "Friends and family pricing on all products",
  freeDelivery: "Free delivery",
  noMinimum: "No minimum on delivery orders",
};

const pat = () => ({
  email: PAT, firstName: "Pat", lastName: "Example", name: "Pat Example",
  phone: "4015550100", avatar: null, discountGroup: null, address: null,
  marketing: false, marketingAt: null, createdAt: "2026-01-02T12:00:00.000Z",
});

const account = async () => {
  const stores = testStores();

  await saveCustomer(stores, pat());

  return stores;
};

const mailbox = () => {
  const sent = [];

  return {
    sent,
    mail: async (m) => {
      sent.push(m);

      return { id: `m${sent.length}`, driver: "test" };
    },
  };
};

const isPerkMail = (m) => [m.to].flat().includes(PAT)
  && /perk/i.test(m.subject || "");

// One jobs run at `minutes` past t0. -> the perk emails it sent.
const jobsAt = async (stores, minutes) => {
  const { sent, mail } = mailbox();
  const now = at(minutes);

  await runJobs(stores, { env, mail, now, realNow: now });

  return sent.filter(isPerkMail);
};

const add = (stores, type, minutes) => addPerk(stores, PAT, type, {
  by: "james", now: at(minutes),
});

const remove = (stores, type, minutes) => removePerk(stores, PAT, type, {
  by: "james", now: at(minutes),
});

// The text body's list items. -> ["Free delivery", ...]
const items = (message) => String(message.text || "").split("\n")
  .map((l) => l.trim()).filter((l) => l.startsWith("- "))
  .map((l) => l.slice(2).trim());

const count = (list, item) => list.filter((i) => i === item).length;

const capture = (t) => {
  const lines = [];

  for (const level of ["log", "info", "warn", "error"]) {
    t.mock.method(console, level, (...args) => {
      lines.push(args.map(String).join(" "));
    });
  }

  return lines;
};

const logged = (lines, event) => lines.flatMap((l) => {
  try {
    const line = JSON.parse(l);

    return line && line.event === event ? [line] : [];
  } catch {
    return [];
  }
});

// One run of `bin/nff perks add PAT friends ...args` on memory's
// stores. -> its exit, its output and the perk emails it wrote.
const perksAddBy = (args) => {
  const outbox = mkdtempSync(join(tmpdir(), "nff-perk-email-"));

  try {
    const run = spawnSync(process.execPath, [
      join(root, "bin/nff"), "perks", "add", PAT, "friends", ...args,
    ], {
      cwd: root, encoding: "utf8", timeout: 60_000,
      env: { PATH: process.env.PATH, MAIL_DRIVER: "file", MAIL_OUT: outbox },
    });

    return {
      status: run.status, output: `${run.stdout}${run.stderr}`,
      mails: readdirSync(outbox).filter((f) => f.endsWith(".txt"))
        .map((f) => readFileSync(join(outbox, f), "utf8"))
        .filter((m) => m.startsWith(`To: ${PAT}\n`)
          && /^Subject: .*perk/im.test(m)),
    };
  } finally {
    rmSync(outbox, { recursive: true, force: true });
  }
};

test("1. Adding a perk sends the email after the wait, and `--now` " +
  "sends it at once.", async () => {
  const stores = await account();

  await add(stores, "friends", 0);

  assert.deepEqual(await jobsAt(stores, 0), [], "nothing at once");
  assert.deepEqual(await jobsAt(stores, 29), [], "nothing before 30 min");

  const due = await jobsAt(stores, 31);

  assert.equal(due.length, 1, "one email once the 30 minutes are up");

  // The CLI waits by default, and `--now` sends at once.
  const waits = perksAddBy([]);

  assert.equal(waits.status, 0, waits.output);
  assert.equal(waits.mails.length, 0, "no email without --now");

  const now = perksAddBy(["--now"]);

  assert.equal(now.status, 0, now.output);
  assert.equal(now.mails.length, 1, `one email with --now:\n${now.output}`);
  assert.ok(now.mails[0].includes(BENEFITS.friendsPricing), now.mails[0]);
});

test("2. Several perk changes inside the wait send one email that " +
  "lists them all.", async () => {
  const stores = await account();

  await add(stores, "friends", 0);
  await add(stores, "free-delivery", 20);
  await add(stores, "minimum-waived", 25);

  // The wait counts from the latest change, at 25 minutes.
  assert.deepEqual(await jobsAt(stores, 40), [],
    "nothing 15 minutes after the latest change");

  const due = await jobsAt(stores, 56);

  assert.equal(due.length, 1, "one email for the run of changes");

  const [message] = due;
  const listed = items(message);

  assert.ok(message.text.includes("Friends and family"), message.text);
  // Each benefit once, though two perks give free delivery and two
  // lift the minimum.
  for (const benefit of Object.values(BENEFITS)) {
    assert.equal(count(listed, benefit), 1,
      `"${benefit}" listed once:\n${message.text}`);
  }

  assert.deepEqual(await jobsAt(stores, 90), [], "not sent again");
});

test("3. The send is logged, and a test covers each line above: a " +
  "perk removed before the email goes is left out, an email with " +
  "nothing left to say is not sent, and each run of changes is told " +
  "once.", async (t) => {
  // Removed before the send: left out.
  const kept = await account();

  await add(kept, "friends", 0);
  await add(kept, "minimum-waived", 5);
  await remove(kept, "friends", 10);

  const lines = capture(t);
  const due = await jobsAt(kept, 41);

  assert.equal(due.length, 1, "one email for what is left");

  const listed = items(due[0]);

  assert.equal(count(listed, BENEFITS.noMinimum), 1, due[0].text);
  assert.equal(count(listed, BENEFITS.friendsPricing), 0,
    `the removed perk is left out:\n${due[0].text}`);
  assert.equal(count(listed, BENEFITS.freeDelivery), 0, due[0].text);
  assert.ok(!due[0].text.includes("Friends and family"), due[0].text);

  // The send's log line: masked, with what it told.
  const told = logged(lines, "perk.told");

  assert.equal(told.length, 1, lines.join("\n"));
  assert.ok(JSON.stringify(told[0]).includes(maskEmail(PAT)));
  assert.ok(JSON.stringify(told[0]).includes("minimum-waived"));
  assert.ok(!JSON.stringify(told[0]).includes("\"friends\""),
    "the removed perk is not logged as told");
  assert.ok(!lines.some((l) => l.includes(PAT)), "no full address");

  // Told once: the next run sends nothing.
  assert.deepEqual(await jobsAt(kept, 90), [], "not sent again");

  // Everything removed before the send: no email at all.
  const none = await account();

  await add(none, "friends", 0);
  await remove(none, "friends", 10);
  assert.deepEqual(await jobsAt(none, 41), [], "nothing left to say");
  assert.deepEqual(await jobsAt(none, 120), [], "nor later");
});

test("4. The email reads as James approved it: the one-off of " +
  "2026-12-17, \"We added a perk to your account\", with \"Browse our " +
  "catalog\" and \"Go to your account\".", async () => {
  const stores = await account();

  await add(stores, "friends", 0);

  const [message] = await jobsAt(stores, 31);

  assert.ok(message, "the email went");
  assert.equal(message.subject, "We added a perk to your account");

  const { text } = message;

  assert.match(text, /^Hi Pat,$/m);
  assert.match(text, /Good news! We added the \**Friends and family\**/);
  assert.match(text, /This entitles you to:/);
  assert.deepEqual(items(message).filter((i) => Object.values(BENEFITS)
    .includes(i)), [
    BENEFITS.friendsPricing, BENEFITS.freeDelivery, BENEFITS.noMinimum,
  ]);
  assert.match(text, /^Browse our catalog: \S+/m);
  assert.match(text, /^Go to your account: \S+/m);
  assert.match(message.html, />Browse our catalog</);
  assert.match(message.html, />Go to your account</);
});
