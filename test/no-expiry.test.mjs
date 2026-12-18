// Criteria tests for the owner's decision of 2026-12-15: store credit
// never expires, like gift card money ("treat credit balances the same
// way we treat gift card balances in terms of they don't expire"). The
// two stay separate balances with separate names, store credit still
// pays products only and goes first, gift card money also pays fees.
// One test per criterion, numbered as the decision lists them. What
// the browser shows is in e2e/giftcards-checkout.spec.mjs, "No expiry
// 5".
//
// Later the same day the owner gave the customer one balance, "credit",
// and let store credit pay fees: criteria 5 and 7 here read the new
// words (test/one-credit.test.mjs).
//
// Written before the implementation, by a different agent. What each
// test expects is the contract.
//
// Readings where the criteria are silent:
// - The farm's log line of a grant names no expiry when it carries no
//   `expiresAt`, or carries it as null.
// - "Oldest" is the grant's `grantedAt`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  balancesUsed,
} from "../assets/scripts/order/lib/balances.mjs";
import * as words from "../assets/scripts/order/lib/balance-words.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { grantCommand } from "../bin/credit-grant.mjs";
import { handle as authHandle } from "../netlify/functions/auth.mjs";
import {
  mergeCustomer, refundOrder,
} from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import * as credit from "../netlify/functions/lib/credit.mjs";
import { tellGrants } from "../netlify/functions/lib/credit-notice.mjs";
import { groupOf, setGroupHost } from "../netlify/functions/lib/groups.mjs";
import * as sample from "../netlify/functions/lib/library.mjs";
import {
  saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import {
  closeRound, settleReward,
} from "../netlify/functions/lib/rounds.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { orderConfirmed } from "../netlify/functions/lib/templates.mjs";
import terms from "../netlify/functions/lib/terms.mjs";
import { groupsCredit } from "./groups-credit-run.mjs";
import { capture } from "./merge-rerun-setup.mjs";

const TZ = terms.timeZone;
const at = (iso, h = 9, m = 0) => instant(iso, h, m, TZ);
const PAT = "pat@example.com";
const SAM = "sam@example.com";
const FROM = { group: "vff", round: "2026-11-08", kind: "host" };
// Any word that names an expiry, in the farm's text or the customer's.
const EXPIRY = /expir/i;
// A date written out: "December 31, 2026".
const WRITTEN = new RegExp("\\b(?:January|February|March|April|May|June|" +
  "July|August|September|October|November|December) \\d{1,2}, \\d{4}\\b");

// A grant of store credit as an earlier version stored it, with the
// expiry it recorded: a string, null, or none at all (`undefined`).
const oldGrant = (id, amount, grantedAt, expiresAt) => ({
  id, amount, from: { group: "vff", round: id.split("/")[1], kind: "share" },
  grantedAt: at(grantedAt).toISOString(),
  ...(expiresAt === undefined ? {} : { expiresAt }),
  spent: [],
});

// A ledger stored as it was, under the address's key.
const storeLedger = (stores, email, entries) =>
  stores.customers.set(credit.creditKey(email), { email, entries });

const worth = (stores, email, when) =>
  credit.creditBalance(stores, email, when);

// What one order took from each grant, by grant id.
const takenBy = (ledger, orderId) => Object.fromEntries(ledger.entries
  .map((e) => [e.id, (e.spent || []).filter((x) => x.orderId === orderId)
    .reduce((sum, x) => sum + x.amount, 0)]));

// An order paid wholly with store credit, recorded as checkout does.
const paidByCredit = (stores, id, cents, when) => saveOrder(stores, {
  id, status: "paid", submittedAt: when.toISOString(),
  customer: { email: PAT, name: "Pat" }, creditFrom: PAT, lines: [],
  totals: { total: cents, credit: cents },
  payments: [{ amount: cents, via: "credit" }], refunds: [],
}, when);

// `bin/nff credit grant PAT --amount 12 --reason late`, as bin/nff
// runs it, on `stores`, its console kept. -> what it printed and the
// console's lines.
const farmGrant = async (t, stores) => {
  const lines = capture(t);
  const printed = [];

  await grantCommand([PAT], {
    stores, flags: { amount: "12", reason: "late" },
    out: (line) => printed.push(String(line)),
  });

  return { printed, lines };
};

// `/api/me` for `email`, signed in, at `when`.
const meAt = async (stores, email, when) => {
  const { id } = await createSession(stores, email, { now: when });
  const request = new Request("http://x/api/me", {
    headers: { cookie: `nff_session=${id}` },
  });
  const res = await authHandle(request,
    { stores, env: { URL: "https://x" }, now: when });

  return res.json();
};

test("1. Store credit never expires. A grant can be spent on any later " +
  "date, in any later year, and counts in the balance until it is spent " +
  "or voided. A grant made before this change, whatever expiry it " +
  "recorded, counts and spends the same.", async () => {
  const stores = testStores();

  // A new grant, in November 2026.
  await credit.grantCredit(stores, PAT, {
    amount: 1_000, from: FROM, now: at("2026-11-09"), timeZone: TZ,
  });
  for (const when of [
    at("2026-12-31", 23, 59), at("2027-01-01", 0, 1),
    at("2028-01-01", 0, 1), at("2036-11-09"),
  ]) {
    assert.equal(await worth(stores, PAT, when), 1_000,
      `counts at ${when.toISOString()}`);
  }
  await credit.spendCredit(stores, PAT, {
    orderId: "NFF-3107-NEW1", amount: 400, now: at("2031-07-04"),
  });
  assert.equal(await worth(stores, PAT, at("2031-07-05")), 600);
  await credit.spendCredit(stores, PAT, {
    orderId: "NFF-3107-NEW2", amount: 600, now: at("2031-07-06"),
  });
  assert.equal(await worth(stores, PAT, at("2031-07-07")), 0, "spent");

  // Grants stored before this change: one whose recorded expiry has
  // passed, one recorded as null, one with no expiry at all.
  await storeLedger(stores, SAM, [
    oldGrant("vff/2025-06-01/share", 500, "2025-06-02",
      "2026-01-01T04:59:00.000Z"),
    oldGrant("vff/2026-02-01/share", 300, "2026-02-02", null),
    oldGrant("vff/2026-03-01/share", 200, "2026-03-02", undefined),
  ]);
  assert.equal(await worth(stores, SAM, at("2026-12-15")), 1_000);
  assert.equal(await worth(stores, SAM, at("2030-01-02")), 1_000);
  await credit.spendCredit(stores, SAM, {
    orderId: "NFF-3001-OLD1", amount: 700, now: at("2030-01-02"),
  });
  assert.equal(await worth(stores, SAM, at("2030-01-03")), 300);

  // What is left counts until the farm voids it.
  const { voided } = await credit.voidCredit(stores, SAM, {
    now: at("2031-01-02"), reason: "farm",
  });

  assert.equal(voided, 300);
  assert.equal(await worth(stores, SAM, at("2031-01-03")), 0, "voided");
});

test("2. A new grant records no expiry. Every way store credit is " +
  "granted (a round's settlement, the farm's `credit grant`, a refund's " +
  "return) writes `expiresAt: null`.", async (t) => {
  // The farm's `credit grant`.
  const farm = testStores();

  await farmGrant(t, farm);

  const [granted] = (await credit.getLedger(farm, PAT)).entries;

  assert.equal(granted.expiresAt, null, "the farm's grant");

  // A round's settlement: $400 in the round of November 22 earns the
  // host $40, kept and granted when the round of December 6 closes.
  const group = groupOf("vff");
  const rounds = testStores();
  const round = (id, email, cents, key) => saveOrder(rounds, {
    id, status: "paid", submittedAt: "2026-11-01T12:00:00.000Z",
    customer: { email, name: "Sam" }, lines: [], totals: { total: cents },
    payments: [{ amount: cents, via: "square" }], refunds: [],
    group: { key: "vff", round: key, viaCode: true },
  }, at("2026-11-01"));

  await round("NFF-2611-RONE01", SAM, 40_000, "2026-11-22");
  await round("NFF-2612-RTWO01", SAM, 5_000, "2026-12-06");
  await setGroupHost(rounds, "vff", PAT, { now: at("2026-11-01") });

  const closed = [];

  for (const key of ["2026-11-22", "2026-12-06"]) {
    closed.push((await closeRound(rounds, group, key, {
      now: at(key, 0, 1), terms,
    })).round);
  }
  await settleReward(rounds, group, ...closed, {
    now: at("2026-12-06", 0, 2), terms,
  });

  const settled = (await credit.getLedger(rounds, PAT)).entries;

  assert.equal(settled.length, 1, "the round settled");
  assert.equal(settled[0].expiresAt, null, "the settlement's grant");

  // A refund's return: nothing it writes carries an expiry.
  const refunds = testStores();
  const id = "NFF-2611-K3WM";

  await credit.grantCredit(refunds, PAT, {
    amount: 1_500, from: FROM, now: at("2026-11-09"), timeZone: TZ,
  });
  await credit.spendCredit(refunds, PAT, {
    orderId: id, amount: 1_500, now: at("2026-11-10"),
  });
  await paidByCredit(refunds, id, 1_500, at("2026-11-10"));
  await refundOrder(refunds, id, { now: at("2027-02-01"), env: {} });

  for (const entry of (await credit.getLedger(refunds, PAT)).entries) {
    assert.equal(entry.expiresAt, null, `after the refund: ${entry.id}`);
  }
});

test("3. Store credit is spent oldest grant first.", async () => {
  // A ledger stored before this change, its grants out of order and
  // the newer one recorded as expiring sooner.
  const stored = testStores();

  await storeLedger(stored, PAT, [
    oldGrant("vff/2026-02-22/share", 800, "2026-03-01",
      "2026-06-30T04:00:00.000Z"),
    oldGrant("vff/2025-12-07/share", 600, "2025-12-08",
      "2028-01-01T04:59:00.000Z"),
  ]);

  const first = await credit.spendCredit(stored, PAT, {
    orderId: "NFF-2605-AAAA", amount: 900, now: at("2026-05-01"),
  });

  assert.deepEqual(takenBy(first, "NFF-2605-AAAA"),
    { "vff/2026-02-22/share": 300, "vff/2025-12-07/share": 600 });

  // A merge puts the older grant after the newer one on the ledger.
  const merged = testStores();

  await credit.grantCredit(merged, PAT, {
    amount: 1_000, from: { ...FROM, round: "2026-11-15" },
    now: at("2026-11-16"), timeZone: TZ,
  });
  await credit.grantCredit(merged, SAM, {
    amount: 1_000, from: { ...FROM, round: "2026-09-27" },
    now: at("2026-09-28"), timeZone: TZ,
  });
  // The farm's merge (2026-12-16: mergeLedger, which the merge's
  // criterion 38 removes).
  await saveCustomer(merged, { email: PAT, name: "Pat" });
  await saveCustomer(merged, { email: SAM, name: "Sam" });
  await mergeCustomer(merged, SAM, PAT, {
    apply: true, now: at("2026-11-20"), by: "tester",
    env: { SQUARE_ENV: "fake", SITE_CONTEXT: "dev", MAIL_DRIVER: "log" },
  });

  const spent = await credit.spendCredit(merged, PAT, {
    orderId: "NFF-2611-BBBB", amount: 1_200, now: at("2026-11-25"),
  });

  assert.deepEqual(takenBy(spent, "NFF-2611-BBBB"),
    { "vff/2026-11-15/host": 200, "vff/2026-09-27/host": 1_000 });
});

test("4. A refund returns store credit that can be spent, whatever the " +
  "age of the grant it was spent from.", async () => {
  const stores = testStores();
  const old = "NFF-2506-K3WM";
  const recent = "NFF-2611-P7QD";

  // A grant from before this change, spent in 2025 while its recorded
  // expiry was ahead, and a grant from this change on.
  await storeLedger(stores, PAT, [
    oldGrant("vff/2025-06-01/share", 1_500, "2025-06-02",
      "2026-01-01T04:59:00.000Z"),
  ]);
  await credit.spendCredit(stores, PAT, {
    orderId: old, amount: 1_500, now: at("2025-06-10"),
  });
  await paidByCredit(stores, old, 1_500, at("2025-06-10"));
  await credit.grantCredit(stores, PAT, {
    amount: 700, from: FROM, now: at("2026-11-09"), timeZone: TZ,
  });
  await credit.spendCredit(stores, PAT, {
    orderId: recent, amount: 700, now: at("2026-11-10"),
  });
  await paidByCredit(stores, recent, 700, at("2026-11-10"));
  assert.equal(await worth(stores, PAT, at("2026-11-11")), 0);

  // Both refunded years later: all of it counts, and all of it spends.
  await refundOrder(stores, old, { now: at("2029-03-01"), env: {} });
  await refundOrder(stores, recent, { now: at("2029-03-01", 10), env: {} });
  assert.equal(await worth(stores, PAT, at("2029-03-02")), 2_200);
  await credit.spendCredit(stores, PAT, {
    orderId: "NFF-2903-CCCC", amount: 2_200, now: at("2029-03-02"),
  });
  assert.equal(await worth(stores, PAT, at("2029-03-03")), 0);
});

test("5. Nothing the customer sees names an expiry for store credit. The " +
  "box on the order page reads \"Use store credit ($N)\", the account head " +
  "reads \"Store credit: $N\" with nothing after it, and the cart, the " +
  "Membership tab, the order confirmation, the email for a grant from " +
  "the farm and the email for a round's settlement carry no expiry date " +
  "or expiry wording for store credit. `/api/me` no longer sends " +
  "`creditExpires`. (Later on 2026-12-15: the box reads \"Use credit " +
  "($N)\" and the head \"Credit: $N\".)", async () => {
  // What the pages print, given what /api/me sent before this change.
  const grants = [{ amount: 1_200, expiresAt: "2027-01-01T04:59:00.000Z" }];
  const head = words.creditHead(4_500, grants, TZ);

  assert.equal(words.useCreditLabel(1_200, grants, TZ),
    "Use credit ($12)");
  assert.equal(typeof head === "string" ? head
    : Object.values(head).join(""), "Credit: $45");

  // The two grant emails: the farm's and a round's settlement's.
  const stores = testStores();
  const sent = [];
  const mail = async (message) => {
    sent.push(message);

    return { id: `m${sent.length}`, driver: "test" };
  };
  const now = at("2026-12-15");

  for (const from of [{ kind: "farm", reason: "late" }, FROM]) {
    await credit.grantCredit(stores, PAT, {
      amount: 1_200, from, now, timeZone: TZ,
    });
  }
  assert.equal(await tellGrants(stores, PAT, { now, mail }), 2);
  for (const message of sent) {
    for (const body of [message.subject, message.text, message.html]) {
      assert.doesNotMatch(body, EXPIRY, body);
      assert.doesNotMatch(body, WRITTEN, body);
    }
  }

  // The order confirmation of an order store credit paid part of.
  const order = sample.order({
    totals: { ...sample.order().totals, credit: 1_200, total: 8_200 },
  });
  const confirmed = orderConfirmed(order, { links: {} });

  assert.doesNotMatch(`${confirmed.text}\n${confirmed.html}`, EXPIRY);

  // /api/me: the balance, and no expiry anywhere in the answer.
  const me = await meAt(stores, PAT, now);

  assert.equal(me.credit, 2_400);
  assert.doesNotMatch(JSON.stringify(me), /creditExpires|expiresAt/);
});

test("6. Nothing the farm sees names an expiry for store credit: the " +
  "output and the log line of `bin/nff credit grant`, and any listing of " +
  "a customer's credit.", async (t) => {
  const stores = testStores();
  const { printed, lines } = await farmGrant(t, stores);
  const logged = lines.filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line))
    .filter((line) => line.event === "credit.grant");

  assert.ok(printed.length > 0, "the command said what it did");
  for (const line of printed) {
    assert.doesNotMatch(line, EXPIRY, line);
    assert.doesNotMatch(line, WRITTEN, line);
  }
  assert.equal(logged.length, 1);
  assert.equal(logged[0].expiresAt ?? null, null, JSON.stringify(logged[0]));

  // `bin/nff groups credit`, with a grant from before this change whose
  // recorded expiry has passed beside the new one, and gift card money,
  // whose lines may say it never expires.
  const { entries } = await credit.getLedger(stores, PAT);

  await storeLedger(stores, PAT, [...entries,
    oldGrant("vff/2025-06-01/share", 500, "2025-06-02",
      "2026-01-01T04:59:00.000Z")]);
  await credit.grantGiftCard(stores, PAT, {
    amount: 2_500, card: "GC-4M7Q-2K9D", now: at("2026-12-01"),
  });

  const listed = await groupsCredit(stores, PAT, at("2027-06-01"));
  const storeLines = listed.filter((line) => !/gift card/i.test(line));

  assert.ok(storeLines.some((line) => /\$5(?![\d.])/.test(line)),
    listed.join("\n"));
  for (const line of storeLines) assert.doesNotMatch(line, EXPIRY, line);
});

test("7. Gift card money is untouched: its balance, its spending and its " +
  "line \"Your gift card balance has no expiration date and carries no " +
  "fees.\" are as before. (Later on 2026-12-15: the line reads \"Your " +
  "credit has no expiration date and carries no fees.\")", async () => {
  const stores = testStores();
  const kind = credit.GIFT_CARD;

  await credit.grantGiftCard(stores, PAT, {
    amount: 5_000, card: "GC-8T3V-6H1P", now: at("2026-12-10"),
  });
  assert.equal((await credit.getLedger(stores, PAT)).entries[0].expiresAt,
    null);
  assert.equal(await credit.creditBalance(stores, PAT, at("2036-12-10"),
    kind), 5_000);
  await credit.spendCredit(stores, PAT, {
    orderId: "NFF-3612-GIFT", amount: 1_800, now: at("2036-12-10"), kind,
  });
  assert.equal(await credit.creditBalance(stores, PAT, at("2036-12-11"),
    kind), 3_200);
  assert.equal((await meAt(stores, PAT, at("2036-12-11"))).giftCard, 3_200);

  // Store credit first, then gift card money, the fees included.
  assert.deepEqual(balancesUsed({
    products: 3_000, fees: 500, credit: 1_000, giftCard: 4_000,
    use: { credit: true, giftCard: true },
  }), { credit: 1_000, giftCard: 2_500, fee: 500 });

  const page = readFileSync(new URL("../layouts/account/single.html",
    import.meta.url), "utf8");

  assert.ok(page.includes("Your credit has no expiration date and carries " +
    "no fees."));
});
