// Criteria tests for the merge on the job base (docs/resumable-jobs.md,
// "Merge", phase 4), criterion 29: a farm write naming a merge's source
// after the merge has ended, while the source has no customer record
// and no ledger, is refused with nothing written. Criteria 1 to 28 are
// test/job-merge.test.mjs to -6.
//
// Written from the document by an agent that does not build it. The
// world is test/job-merge-kit.mjs. Seams beyond the document's words
// and those files':
// - The farm's `credit grant` is bin/credit-grant.mjs `grantCommand`,
//   and its `giftcards claim <number> --to` is bin/giftcards.mjs
//   `giftcardsCommand("claim", ...)`, as test/job-merge-2.test.mjs has
//   them. `--new-address` is the flag `"new-address": true`.
// - The words are the document's draft whole, but for the date, whose
//   form the document leaves open.
// - A new sign-up at the source is a customer record saved there, as
//   the kit's world makes its customers.
// - A deletion's scrub of a `merge-log` record is lib/group-log.mjs
//   `scrubbed(record, target)`, which a deletion applies to the log
//   records it lists, the record then marked `forgotten`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { grantCommand } from "../bin/credit-grant.mjs";
import { giftcardsCommand } from "../bin/giftcards.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  creditKey, grantCredit,
} from "../netlify/functions/lib/credit.mjs";
import { scrubbed } from "../netlify/functions/lib/group-log.mjs";
import { getCard, issueCard } from "../netlify/functions/lib/giftcards.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import {
  customerKey, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { snapshot } from "./job-kit.mjs";
import {
  BALANCE, CREDIT, ENV, FROM, GIFT_CARD, HOUR, INTO, LATER, NOW, STEPS,
  WINDOWS, balanceOf, cutShort, ended, endedAt, finish, jobOf, merge, world,
} from "./job-merge-kit.mjs";

const SLOW = { timeout: 600_000 };
const OTHER = "sam.other@example.com";
const GIFT_ENV = { ...ENV, GIFT_CARD_CODE_SECRET: "test-only-secret" };
const GRANT = 500;
const CARD = 2_000;
const LOG_PREFIX = `merge-log/${addressHash(FROM)}/`;

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Criterion 29's words, both addresses whole, the date in any form.
const REFUSED = new RegExp(`^${escaped(FROM)} was merged into ${
  escaped(INTO)} on .+ and has no account\\. Nothing was granted\\. Run `
  + `it again with ${escaped(INTO)} to grant to that account, or add `
  + `--new-address to grant at ${escaped(FROM)}\\.$`);
// Criterion 29's words for a claim of card `number` (2026-12-16: a claim
// had the grant's words).
const CLAIM_REFUSED = (number) => new RegExp(`^${escaped(FROM)} was `
  + `merged into ${escaped(INTO)} on .+ and has no account\\. Card ${
    escaped(number)} was not claimed, and its code still works\\. Run it `
  + `again with --to ${escaped(INTO)} to add it to that account, or add `
  + `--new-address to add it at ${escaped(FROM)}\\.$`);
// The farm's words for a grant at a ledger a move holds
// (test/job-merge-2.test.mjs `grantMoving`).
const MOVING = `The credit of ${FROM} is moving to another address. `
  + "Nothing changed. Try again in a moment.";

const thrown = (run) => run.then(() => null, (error) => error.message);
// The farm's `credit grant <to> --amount 5`, `flags` added.
// -> null when granted, or the words that refused it
const grant = (w, to, flags = {}) => thrown(grantCommand([to], {
  stores: w.stores, out: () => {},
  flags: { amount: String(GRANT / 100), "reason-text": "A thank-you",
    ...flags },
}));

// A $20 card the farm issued, unclaimed. -> its card
const cardFor = async (w) => (await issueCard(w.stores, {
  amount: CARD, buyer: { name: "Bea Buyer", email: OTHER },
  recipient: { name: "Pat Example", email: FROM },
  message: "For you", deliverOn: null, origin: "farm", now: NOW,
})).card;

// The farm's `giftcards claim <number> --to <to>`, `flags` added.
// -> null when added, or the words that refused it
const claim = (w, number, to, flags = {}) => thrown(giftcardsCommand(
  "claim", [number], {
    stores: w.stores, flags: { to, ...flags }, out: () => {},
    env: GIFT_ENV, mail: w.box.mail, now: LATER,
  }));

// The world with FROM merged into INTO and the job ended, the card
// issued first when `card` is true. -> { w, card }
const mergedWorld = async ({ card = false } = {}) => {
  const w = await world();
  const issued = card ? await cardFor(w) : null;

  await merge(w);
  assert.ok(ended(await jobOf(w)), "set up: the merge ended");
  assert.deepEqual([endedAt(w, customerKey(FROM)),
    endedAt(w, creditKey(FROM))], [true, true],
  "set up: the source's record and ledger ended by tombstones");

  return { w, card: issued };
};

describe("29. A farm write naming a merge's source after the merge has"
  + " ended, while the source has no customer record and no ledger, is"
  + " refused with nothing written", SLOW, () => {
  it("29. `credit grant` at the source is refused in words naming the"
    + " target and `--new-address`, and nothing is written", async () => {
    const { w } = await mergedWorld();
    const before = snapshot(w.stores);

    assert.match(await grant(w, FROM) ?? "granted", REFUSED);
    assert.equal(snapshot(w.stores), before, "nothing written");
  });

  it("29. the farm's `giftcards claim --to` the source is refused in the"
    + " claim's words, the card unclaimed and nothing written",
  async () => {
    const { w, card } = await mergedWorld({ card: true });
    const before = snapshot(w.stores);

    assert.match(await claim(w, card.number, FROM) ?? "added",
      CLAIM_REFUSED(card.number));
    assert.equal(snapshot(w.stores), before, "nothing written");
    assert.equal((await getCard(w.stores, card.number)).claimed ?? null,
      null, "the card unclaimed");
  });

  it("29. the check reads the merge's `merge-log` records: the refusal"
    + " holds once the ended job's record is swept", async () => {
    const { w } = await mergedWorld();
    const swept = new Date(LATER.getTime() + 2 * HOUR);

    await runJobs(w.stores, { now: swept, realNow: swept, env: ENV,
      mail: w.box.mail });
    assert.equal(await jobOf(w), null, "set up: the job's record swept");
    assert.ok((await w.stores.orders.list(LOG_PREFIX)).length,
      "set up: the merge's log record kept");

    const before = snapshot(w.stores);

    assert.match(await grant(w, FROM) ?? "granted", REFUSED);
    assert.equal(snapshot(w.stores), before, "nothing written");
  });

  // Security's probe m6: a grant refused in the band and tried again
  // after the end opened a ledger at the source.
  it("29. a grant at the source refused while the ledgers move, tried"
    + " again after the merge ends, is refused and opens no ledger at the"
    + " source", async (t) => {
    const band = WINDOWS.filter(({ step }) =>
      STEPS.indexOf(step) < STEPS.indexOf("drop-ledger"));

    for (const win of band) {
      await t.test(win.name, async () => {
        const w = await world();

        await cutShort(w, win);
        assert.equal(await grant(w, FROM), MOVING,
          "set up: refused while the ledgers move");
        await finish(w);
        assert.ok(ended(await jobOf(w)), "set up: the merge ended");

        assert.match(await grant(w, FROM) ?? "granted", REFUSED);
        assert.ok(endedAt(w, creditKey(FROM)),
          "no ledger at the source, its tombstone standing");
        assert.equal(await balanceOf(w, INTO, CREDIT), BALANCE,
          "the target's credit as the merge left it");
      });
    }
  });

  it("29. `--new-address` grants at the source on purpose, a grant and a"
    + " claim alike", async () => {
    const { w, card } = await mergedWorld({ card: true });

    assert.equal(await grant(w, FROM, { "new-address": true }), null,
      "granted");
    assert.equal(await claim(w, card.number, FROM, { "new-address": true }),
      null, "added");
    assert.deepEqual([await balanceOf(w, FROM, CREDIT),
      await balanceOf(w, FROM, GIFT_CARD)], [GRANT, CARD], "at the source");
    assert.deepEqual([await balanceOf(w, INTO, CREDIT),
      await balanceOf(w, INTO, GIFT_CARD)], [BALANCE, BALANCE],
    "the target's balances as the merge left them");
  });

  it("29. once the source has an account or a ledger, a farm write there"
    + " lands there as today", async (t) => {
    await t.test("someone has signed up again at the source", async () => {
      const { w, card } = await mergedWorld({ card: true });

      await saveCustomer(w.stores, { email: FROM, name: "Pat New" });
      assert.equal(await grant(w, FROM), null, "granted");
      assert.equal(await claim(w, card.number, FROM), null, "added");
      assert.deepEqual([await balanceOf(w, FROM, CREDIT),
        await balanceOf(w, FROM, GIFT_CARD)], [GRANT, CARD],
      "at the source");
      assert.deepEqual([await balanceOf(w, INTO, CREDIT),
        await balanceOf(w, INTO, GIFT_CARD)], [BALANCE, BALANCE],
      "the target's balances as the merge left them");
    });

    await t.test("a ledger stands at the source", async () => {
      const { w } = await mergedWorld();

      // A host's credit, keyed apart from the farm's grant, whose id is
      // its time to the millisecond.
      await grantCredit(w.stores, FROM, { amount: GRANT, now: NOW,
        from: { group: "vff", round: "2026-10-11", kind: "host" } });
      assert.equal(await grant(w, FROM), null, "granted");
      assert.equal(await balanceOf(w, FROM, CREDIT), 2 * GRANT,
        "both at the source");
      assert.equal(await balanceOf(w, INTO, CREDIT), BALANCE,
        "the target's credit as the merge left it");
    });
  });

  it("29. a `merge-log` record whose target a deletion has scrubbed names"
    + " no target, and a grant at its source lands as today", async () => {
    const { w } = await mergedWorld();
    const logs = await w.stores.orders.list(LOG_PREFIX);

    assert.ok(logs.length, "set up: the merge's log record");
    for (const { key } of logs) {
      await w.stores.orders.set(key,
        scrubbed(await w.stores.orders.get(key), INTO));
    }
    for (const { key } of logs) {
      const kept = await w.stores.orders.get(key);

      assert.equal(kept.forgotten, true, "set up: marked `forgotten`");
      assert.equal(JSON.stringify(kept).includes(addressHash(INTO)), false,
        "set up: the target scrubbed");
    }

    assert.equal(await grant(w, FROM), null, "granted");
    assert.equal(await balanceOf(w, FROM, CREDIT), GRANT, "at the source");
  });
});
