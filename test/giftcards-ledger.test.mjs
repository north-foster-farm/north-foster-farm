// Criteria tests for gift cards, step 1: gift card money and farm
// credit as two balances on the one ledger lib/credit.mjs keeps. The
// criteria come word for word from docs/gift-cards.md, "Build order",
// step 1, and issue #1029 (Gift cards and one account balance beside
// farm credit). One test per criterion, numbered as there.
//
// Written before the implementation, by a different agent, as
// giftcards-ledger.criteria.mjs, and renamed to run in `npm test`
// once the feature was built. What each test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import { dollars } from "../assets/scripts/order/lib/totals.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { handle as authHandle } from "../netlify/functions/auth.mjs";
import {
  mergeCustomer, renameCustomer,
} from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import * as credit from "../netlify/functions/lib/credit.mjs";
import {
  finishEmailChange,
} from "../netlify/functions/lib/email-change.mjs";
import { joinGroup, setGroupCode } from "../netlify/functions/lib/groups.mjs";
import { saveCustomer } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { groupsCredit } from "./groups-credit-run.mjs";

const TZ = "America/New_York";
const ny = (iso, h = 9, m = 0) => instant(iso, h, m, TZ);
const PAT = "pat@example.com";
const SAM = "sam@example.com";
const CARD = "GC-4M7Q-2K9D";
const OTHER_CARD = "GC-8T3V-6H1P";
const HOST = { group: "vff", round: "2026-11-08", kind: "host" };
const SHARE = { group: "vff", round: "2026-11-22", kind: "share" };

// Farm credit of $10 and a $25 gift card, both granted in November.
const seed = async (stores, email = PAT) => {
  await credit.grantCredit(stores, email, {
    amount: 1_000, from: HOST, now: ny("2026-11-09"), timeZone: TZ,
  });
  await credit.grantGiftCard(stores, email, {
    amount: 2_500, card: CARD, now: ny("2026-11-10"),
  });
};

// The repo's own Square fake, and Resend unconfigured: nothing leaves.
const OFFLINE = { SQUARE_ENV: "fake", SITE_CONTEXT: "dev", MAIL_DRIVER: "log" };

const entryOf = (ledger, id) => ledger.entries.find((e) => e.id === id);

const balances = async (stores, email, now) => ({
  credit: await credit.creditBalance(stores, email, now),
  giftCard: await credit.creditBalance(stores, email, now, "giftcard"),
});

test("1. A ledger entry whose `from.kind` is \"giftcard\" is gift card " +
  "money. Every other entry, one written before this change included, " +
  "is farm credit.", async () => {
  const stores = testStores();
  const now = ny("2026-11-24");

  // As grantCredit writes an entry today.
  await credit.grantCredit(stores, PAT, {
    amount: 1_000, from: HOST, now: ny("2026-11-09"), timeZone: TZ,
  });

  const stored = await credit.getLedger(stores, PAT);
  const ledger = {
    ...stored,
    entries: [
      ...stored.entries,
      // An older entry whose `from` names no kind at all.
      {
        id: "vff/2026-10-25", amount: 500,
        from: { group: "vff", round: "2026-10-25" },
        grantedAt: ny("2026-10-26").toISOString(),
        expiresAt: "2027-01-01T04:59:00.000Z", spent: [],
      },
      {
        id: `giftcard/${CARD}`, amount: 2_500,
        from: { kind: "giftcard", card: CARD },
        grantedAt: ny("2026-11-10").toISOString(),
        expiresAt: null, spent: [],
      },
    ],
  };

  assert.equal(credit.balanceOf(ledger, now), 1_500);
  assert.equal(credit.balanceOf(ledger, now, "credit"), 1_500);
  assert.equal(credit.balanceOf(ledger, now, "giftcard"), 2_500);
});

test("2. `grantGiftCard` adds an entry with `expiresAt: null` and the id " +
  "`giftcard/<card>`, refuses an amount that is not a whole number of " +
  "dollars in cents above zero, and adds nothing the second time for " +
  "the same card.", async () => {
  const stores = testStores();
  const now = ny("2026-11-10");

  for (const amount of [2_550, 0, -2_500, 25.5, 99]) {
    await assert.rejects(async () => credit.grantGiftCard(stores, PAT, {
      amount, card: CARD, now,
    }), `refuses ${amount}`);
  }
  assert.deepEqual((await credit.getLedger(stores, PAT)).entries, []);

  const first = await credit.grantGiftCard(stores, PAT, {
    amount: 2_500, card: CARD, now,
  });
  const entry = entryOf(first, `giftcard/${CARD}`);

  assert.equal(first.entries.length, 1);
  assert.equal(entry.amount, 2_500);
  assert.equal(entry.expiresAt, null);
  assert.deepEqual(entry.from, { kind: "giftcard", card: CARD });

  await credit.grantGiftCard(stores, PAT, {
    amount: 5_000, card: CARD, now: ny("2026-11-11"),
  });

  const again = await credit.getLedger(stores, PAT);

  assert.equal(again.entries.length, 1);
  assert.deepEqual(again.entries, first.entries);
});

test("3. A gift card entry is live at any date, a year-end and ten years " +
  "on included.", async () => {
  const stores = testStores();

  // Granted in December.
  await credit.grantGiftCard(stores, PAT, {
    amount: 2_500, card: CARD, now: ny("2026-12-10"),
  });

  const entry = entryOf(await credit.getLedger(stores, PAT),
    `giftcard/${CARD}`);

  for (const at of [
    ny("2026-12-10"),
    ny("2026-12-31", 23, 59),
    ny("2027-01-01", 0, 1),
    ny("2027-12-31", 23, 59),
    ny("2028-01-01", 0, 1),
    ny("2036-12-10"),
  ]) {
    assert.equal(credit.live(entry, at), true, `live at ${at.toISOString()}`);
  }
});

test("4. `balanceOf` and `creditBalance` report farm credit by default " +
  "and gift card money with `kind: \"giftcard\"`. Neither includes the " +
  "other.", async () => {
  const stores = testStores();
  const now = ny("2026-11-24");

  await seed(stores);

  const ledger = await credit.getLedger(stores, PAT);

  assert.equal(credit.balanceOf(ledger, now), 1_000);
  assert.equal(credit.balanceOf(ledger, now, "credit"), 1_000);
  assert.equal(credit.balanceOf(ledger, now, "giftcard"), 2_500);
  assert.equal(await credit.creditBalance(stores, PAT, now), 1_000);
  assert.equal(await credit.creditBalance(stores, PAT, now, "credit"),
    1_000);
  assert.equal(await credit.creditBalance(stores, PAT, now, "giftcard"),
    2_500);
});

test("5. `spendCredit` with a `kind` spends only entries of that kind and " +
  "throws when that kind's balance is short, whatever the other holds.",
async () => {
  const stores = testStores();
  const now = ny("2026-11-24");

  await seed(stores);

  await credit.spendCredit(stores, PAT, {
    orderId: "NFF-2611-GIFT", amount: 1_500, now, kind: "giftcard",
  });
  assert.deepEqual(await balances(stores, PAT, now),
    { credit: 1_000, giftCard: 1_000 });

  await credit.spendCredit(stores, PAT, {
    orderId: "NFF-2611-CRED", amount: 400, now, kind: "credit",
  });
  assert.deepEqual(await balances(stores, PAT, now),
    { credit: 600, giftCard: 1_000 });

  // Short of farm credit, with gift card money enough to cover it.
  await assert.rejects(async () => credit.spendCredit(stores, PAT, {
    orderId: "NFF-2611-OVER", amount: 700, now, kind: "credit",
  }));
  // Short of gift card money, with both together enough to cover it.
  await assert.rejects(async () => credit.spendCredit(stores, PAT, {
    orderId: "NFF-2611-MORE", amount: 1_100, now, kind: "giftcard",
  }));
  assert.deepEqual(await balances(stores, PAT, now),
    { credit: 600, giftCard: 1_000 });
});

test("6. `heldBy` and `restoreCredit` with a `kind` read and restore only " +
  "that kind. A restore of gift card money returns to the gift card " +
  "entries the order spent.", async () => {
  const stores = testStores();
  const now = ny("2026-11-25");
  const ORDER = "NFF-2611-K3WM";
  const held = async (kind) => credit.heldBy(
    await credit.getLedger(stores, PAT), ORDER, kind);

  await seed(stores);
  // One order paid in part with each.
  await credit.spendCredit(stores, PAT, {
    orderId: ORDER, amount: 1_500, now: ny("2026-11-24"), kind: "giftcard",
  });
  await credit.spendCredit(stores, PAT, {
    orderId: ORDER, amount: 600, now: ny("2026-11-24"), kind: "credit",
  });

  assert.equal(credit.heldBy(await credit.getLedger(stores, PAT), ORDER),
    600);
  assert.equal(await held("credit"), 600);
  assert.equal(await held("giftcard"), 1_500);

  const gift = await credit.restoreCredit(stores, PAT, {
    orderId: ORDER, amount: 1_000, refundId: "r-1", now, kind: "giftcard",
  });

  assert.equal(gift.restored, 1_000);
  assert.equal(credit.leftOf(entryOf(gift.ledger, `giftcard/${CARD}`)),
    2_000);
  assert.equal(credit.leftOf(entryOf(gift.ledger, "vff/2026-11-08/host")),
    400);
  assert.equal(await held("giftcard"), 500);
  assert.equal(await held("credit"), 600);

  // The same refund puts farm credit back too, kept apart by its kind,
  // and asked for more than the order holds of it: only that goes.
  const farm = await credit.restoreCredit(stores, PAT, {
    orderId: ORDER, amount: 5_000, refundId: "r-1", now, kind: "credit",
  });

  assert.equal(farm.restored, 600);
  assert.equal(await held("credit"), 0);
  assert.equal(await held("giftcard"), 500);
  assert.deepEqual(await balances(stores, PAT, now),
    { credit: 1_000, giftCard: 2_000 });
});

test("7. `voidCredit` voids farm credit and leaves every gift card entry " +
  "as it was.", async () => {
  const stores = testStores();
  const now = ny("2026-11-25");

  await seed(stores);
  await credit.grantGiftCard(stores, PAT, {
    amount: 1_000, card: OTHER_CARD, now: ny("2026-11-11"),
  });
  await credit.spendCredit(stores, PAT, {
    orderId: "NFF-2611-GIFT", amount: 500, now: ny("2026-11-24"),
    kind: "giftcard",
  });

  const gifts = (ledger) => ledger.entries
    .filter((e) => e.from.kind === "giftcard");
  const before = gifts(await credit.getLedger(stores, PAT));
  const { voided } = await credit.voidCredit(stores, PAT, {
    now, reason: "farm",
  });

  assert.equal(voided, 1_000);
  assert.equal(before.length, 2);
  assert.deepEqual(gifts(await credit.getLedger(stores, PAT)), before);
  assert.deepEqual(await balances(stores, PAT, now),
    { credit: 0, giftCard: 3_000 });
});

test("8. `sweepStrandedCredit` returns a day-old hold of either kind " +
  "whose order never appeared.", async () => {
  const stores = testStores();
  const spentAt = ny("2026-11-24", 10);

  await seed(stores);
  await credit.spendCredit(stores, PAT, {
    orderId: "NFF-2611-AAAA", amount: 400, now: spentAt, kind: "credit",
  });
  await credit.spendCredit(stores, PAT, {
    orderId: "NFF-2611-BBBB", amount: 700, now: spentAt, kind: "giftcard",
  });
  // One order holding some of each.
  await credit.spendCredit(stores, PAT, {
    orderId: "NFF-2611-CCCC", amount: 300, now: spentAt, kind: "credit",
  });
  await credit.spendCredit(stores, PAT, {
    orderId: "NFF-2611-CCCC", amount: 200, now: spentAt, kind: "giftcard",
  });

  assert.deepEqual(await credit.sweepStrandedCredit(stores, {
    now: ny("2026-11-25", 9),
  }), [], "not a day old yet");

  const later = ny("2026-11-25", 11);
  const swept = (await credit.sweepStrandedCredit(stores, { now: later }))
    .map(({ email, orderId, restored }) => ({ email, orderId, restored }))
    .sort((a, b) => a.orderId.localeCompare(b.orderId));
  const both = swept.filter((s) => s.orderId === "NFF-2611-CCCC");

  assert.deepEqual(swept.filter((s) => s.orderId !== "NFF-2611-CCCC"), [
    { email: PAT, orderId: "NFF-2611-AAAA", restored: 400 },
    { email: PAT, orderId: "NFF-2611-BBBB", restored: 700 },
  ]);
  assert.ok(both.length > 0, "the order holding both kinds is swept");
  assert.ok(both.every((s) => s.email === PAT));
  assert.equal(both.reduce((sum, s) => sum + s.restored, 0), 500);
  assert.deepEqual(await balances(stores, PAT, later),
    { credit: 1_000, giftCard: 2_500 });
});

// (2026-12-16: this test drove mergeLedger, which the merge's
// criterion 38 removes. The ledger moves now through the farm's merge.)
test("9. A ledger move, the farm's merge, moves entries of both " +
  "kinds.", async () => {
  const stores = testStores();
  const now = ny("2026-11-25");

  await saveCustomer(stores, { email: PAT, name: "Pat" });
  await saveCustomer(stores, { email: SAM, name: "Sam" });
  await seed(stores, PAT);
  await credit.grantCredit(stores, SAM, {
    amount: 300, from: SHARE, now: ny("2026-11-23"), timeZone: TZ,
  });
  await mergeCustomer(stores, PAT, SAM, {
    apply: true, env: OFFLINE, now, by: "tester",
  });

  const into = await credit.getLedger(stores, SAM);

  assert.deepEqual(into.entries.map((e) => e.id).sort(), [
    `giftcard/${CARD}`, "vff/2026-11-08/host", "vff/2026-11-22/share",
  ]);
  assert.equal(entryOf(into, `giftcard/${CARD}`).expiresAt, null);
  assert.deepEqual(await balances(stores, SAM, now),
    { credit: 1_300, giftCard: 2_500 });
  assert.deepEqual((await credit.getLedger(stores, PAT)).entries, []);
});

test("10. A customer's email change and the farm's rename move the " +
  "ledger to the new address, with both kinds, and leave none at the " +
  "old.", async () => {
  const now = ny("2026-11-25");
  // The repo's own Square fake, and Resend unconfigured: nothing leaves.
  const env = { SQUARE_ENV: "fake", SITE_CONTEXT: "dev", MAIL_DRIVER: "log" };
  const NEW = "pat.new@example.com";
  const moved = async (stores) => {
    assert.deepEqual((await credit.getLedger(stores, PAT)).entries, []);
    assert.deepEqual((await credit.getLedger(stores, NEW)).entries
      .map((e) => e.id).sort(), [`giftcard/${CARD}`, "vff/2026-11-08/host"]);
    assert.deepEqual(await balances(stores, NEW, now),
      { credit: 1_000, giftCard: 2_500 });
    assert.deepEqual(await balances(stores, PAT, now),
      { credit: 0, giftCard: 0 });
  };

  // The customer's change, as the followed link finishes it.
  const changed = testStores();

  await saveCustomer(changed, { email: PAT, name: "Pat" });
  await seed(changed);

  const done = await finishEmailChange(changed,
    { email: NEW, changeFrom: PAT }, { now, env });

  assert.deepEqual(done, { ok: true, email: NEW });
  await moved(changed);

  // The farm's rename, from the CLI.
  const renamed = testStores();

  await saveCustomer(renamed, { email: PAT, name: "Pat" });
  await seed(renamed);
  await renameCustomer(renamed, PAT, NEW, { apply: true, env, now });
  await moved(renamed);
});

test("11. `/api/me` reports `giftCard` (cents) beside `credit`. A " +
  "member's is on `member` as today's `credit` is. (2026-12-15: " +
  "store credit never expires, so `creditExpires` is gone.)",
async () => {
  const stores = testStores();
  const now = ny("2026-12-15");
  const env = { URL: "https://x" };
  const grants = async (email) => {
    await credit.grantCredit(stores, email, {
      amount: 700, from: { group: "vff", round: "2026-12-06", kind: "host" },
      now: ny("2026-12-07"), timeZone: TZ,
    });
    await credit.grantCredit(stores, email, {
      amount: 1_000, from: HOST, now: ny("2026-11-09"), timeZone: TZ,
    });
    // Granted in 2025: it counts all the same.
    await credit.grantCredit(stores, email, {
      amount: 300, from: { group: "vff", round: "2025-06-01", kind: "host" },
      now: ny("2025-06-02"), timeZone: TZ,
    });
    await credit.grantGiftCard(stores, email, {
      amount: 2_500, card: `${CARD}-${email[0]}`, now: ny("2026-12-08"),
    });
  };
  const me = async (email) => {
    const session = await createSession(stores, email, { now });

    return (await authHandle(new Request("http://x/api/me", {
      headers: { cookie: `nff_session=${session.id}` },
    }), { stores, env, now })).json();
  };
  await setGroupCode(stores, "vff", { code: "GYM-2026", now });
  for (const [email, name] of [[PAT, "Pat"], [SAM, "Sam"]]) {
    await saveCustomer(stores, { email, name });
    await grants(email);
  }
  await joinGroup(stores, PAT, "vff", { now, via: "farm" });

  const stranger = await me(SAM);

  assert.equal(stranger.member, undefined);
  assert.equal(stranger.credit, 2_000);
  assert.equal(stranger.giftCard, 2_500);
  assert.equal(stranger.creditExpires, undefined);

  const member = await me(PAT);

  assert.equal(member.member.credit, 2_000);
  assert.equal(member.member.giftCard, 2_500);
  assert.equal(member.member.creditExpires, undefined);
  assert.equal(member.giftCard, undefined);
  assert.equal(member.creditExpires, undefined);
});

test("12. `bin/nff groups credit <email>` prints each entry's kind and " +
  "both balances.", async () => {
  const stores = testStores();
  const now = ny("2026-11-25");

  await credit.grantCredit(stores, PAT, {
    amount: 1_200, from: HOST, now: ny("2026-11-09"), timeZone: TZ,
  });
  await credit.grantCredit(stores, PAT, {
    amount: 500, from: SHARE, now: ny("2026-11-23"), timeZone: TZ,
  });
  await credit.grantGiftCard(stores, PAT, {
    amount: 2_500, card: CARD, now: ny("2026-11-10"),
  });
  await credit.grantGiftCard(stores, PAT, {
    amount: 1_500, card: OTHER_CARD, now: ny("2026-11-11"),
  });

  const lines = await groupsCredit(stores, PAT, now);
  const text = lines.join("\n");
  const money = (cents) => new RegExp(`(^|[^\\d])${
    dollars(cents).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?!\\d)`);
  const lineFor = (cents) => {
    const line = lines.find((l) => money(cents).test(l));

    assert.ok(line, `a line shows the entry of ${dollars(cents)}`);

    return line;
  };

  for (const cents of [1_200, 500]) {
    assert.match(lineFor(cents), /credit/i);
    assert.doesNotMatch(lineFor(cents), /gift card/i);
  }
  for (const cents of [2_500, 1_500]) {
    assert.match(lineFor(cents), /gift card/i);
  }
  assert.match(text, money(1_700), "the farm credit balance");
  assert.match(text, money(4_000), "the gift card balance");
});
