// Criteria tests for the merge on the job base, phase 4 of #1044
// (docs/resumable-jobs.md, "Merge", "Phase 4's criteria"), one test per
// criterion, named with its number. Written from the design before any
// of it was built, by an agent that does not build it. The world is
// test/job-merge-kit.mjs. Criterion 2 holds answers pinned from
// today's code (test/job-merge-today.json, by test/job-merge-cases.mjs).
//
// Seams assumed beyond the section's words, besides the kit's:
//
// - `migrate stranded-credit` is `migrateStrandedCredit(stores, { apply,
//   by, now })` in lib/migrate.mjs, as `migrateScheduledPickup` sits
//   there, answering `{ changes: [{ id, from, to }], unresolved: [{ id,
//   from }] }` (the section, as settled);
// - a rerun that meets the first's live claim hands back the base's
//   `{ status: "busy", until }`, `until` the first's claim's (the
//   section, "Where it lives");
// - a park is the record's `parked.reason`, as the base writes it.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  creditKey, deleteLedger, getLedger,
} from "../netlify/functions/lib/credit.mjs";
import {
  finishEmailChange,
} from "../netlify/functions/lib/email-change.mjs";
import { refOf } from "../netlify/functions/lib/group-log.mjs";
import { readJob } from "../netlify/functions/lib/job-base.mjs";
import * as migrate from "../netlify/functions/lib/migrate.mjs";
import {
  getCustomer, getOrder, saveCustomer, saveOrder, supportKey,
} from "../netlify/functions/lib/records.mjs";
import { CASES, TODAY } from "./job-merge-cases.mjs";
import {
  everyWriteCut, interleaved, snapshot, watched,
} from "./job-kit.mjs";
import {
  BY, CREDIT, ENV, FROM, GIFT_CARD, GIFT_CODE, INTO, LATER, PRICE,
  auditCounts, balanceOf, cancel, jobOf, lapse, listen, merge, merged,
  parsed, place, refund, refundedIn, rename, sessionOf, world,
} from "./job-merge-kit.mjs";

const SLOW = { timeout: 600_000 };
const NEW = "pat.new@example.com";
const OTHER = "pat.other@example.com";
const asSeen = (value) => JSON.parse(JSON.stringify(value));

// What a run gave: its value, or the error it threw.
const outcome = (run) => run().then((value) => ({ value }),
  (error) => ({ error }));

// Every store but the jobs', for "changes neither account".
const accounts = (w) => snapshot(Object.fromEntries(Object.entries(w.stores)
  .filter(([name]) => name !== "jobs")));

// A world with an order paid by card beside both balances and one by
// card alone.
const ordered = async () => {
  const w = await world();

  await place(w, { credit: true, gift: true });
  await place(w);

  return w;
};

// What an uncut merge of `ordered` leaves.
const uncut = async () => {
  const w = await ordered();

  await merge(w);

  return merged(w);
};

// The stores with their `n`th write, counted over every store, failing.
// hit() is true once it was reached, count() the writes so far.
const cutAt = (w, n) => {
  const seen = { n: 0, hit: false };
  const stores = { ...w.stores };

  for (const [name, store] of Object.entries(w.stores)) {
    if (!store || typeof store.get !== "function") continue;
    stores[name] = { ...store };
    for (const method of ["set", "create", "swap", "delete"]) {
      stores[name][method] = (...args) => {
        seen.n += 1;
        if (seen.n === n) {
          seen.hit = true;
          throw new Error("cut");
        }

        return store[method](...args);
      };
    }
  }

  return Object.assign(stores, { hit: () => seen.hit, count: () => seen.n });
};

// The source's or the target's ledger frozen toward OTHER, as another
// move cut short after its freeze leaves it.
const frozenToward = async (w, email) => {
  const ledger = await getLedger(w.stores, email);

  await w.stores.customers.set(creditKey(email), {
    ...ledger, movingTo: OTHER, movingSince: LATER.toISOString(),
  });
};

// An order of FROM's, paid by card beside $10 of store credit, its
// ledger moved to INTO and FROM's deleted by an earlier merge that did
// not move the order's `creditFrom`, as merges before this phase left
// them (R2). `shape`: "moved", the grants marked with when they moved;
// "before #1042", marked with no time (Gift cards 1 set no
// `mergedAt`); "gone", moved nowhere. -> { w, id }.
const stranded = async (shape) => {
  const w = await world();
  const id = await place(w, { credit: true });
  const { entries } = await getLedger(w.stores, FROM);

  if (shape !== "gone") {
    await w.stores.customers.set(creditKey(INTO), {
      email: INTO,
      entries: entries.map((e) => ({
        ...e, mergedFrom: refOf(FROM), mergedId: e.id,
        ...(shape === "moved" ? { mergedAt: LATER.toISOString() } : {}),
      })),
    });
  }
  await deleteLedger(w.stores, FROM);

  const order = await getOrder(w.stores, id);

  await saveOrder(w.stores, {
    ...order, customer: { ...order.customer, email: INTO }, creditFrom: FROM,
  });

  return { w, id };
};

// No full address in any of these texts.
const holdsNoAddress = (texts) => {
  for (const text of texts) {
    for (const address of [FROM, INTO, encodeURIComponent(FROM)]) {
      assert.ok(!text.includes(address), text);
    }
  }
};

describe("the merge on the job base, criteria 1 to 14", () => {
  it("1. The existing merge tests pass with no expectation changed", () => {
    // They run in the suite as they stand. What this test holds is that
    // each is there and none of it is skipped.
    for (const file of ["merge.test.mjs", "merge-edges.test.mjs",
      "merge-perk-rerun.test.mjs", "giftcards-ledger.test.mjs",
      "giftcards-ledger-extra.test.mjs", "giftcards-ledger-moves.test.mjs"]) {
      const path = new URL(file, import.meta.url);

      assert.ok(existsSync(path), file);
      assert.doesNotMatch(readFileSync(path, "utf8"),
        /\b(?:it|describe|test)\.(?:skip|todo)\(|\{ skip: true \}/, file);
    }
  });

  it("2. The CLI's report, prompt and every refusal's words are today's",
    async (t) => {
      listen(t);

      for (const [name, run] of Object.entries(CASES)) {
        const { seen } = await run();

        assert.deepEqual(asSeen(seen), TODAY[name], name);
      }
    });

  it("3. A merge moves perks, group, hosts, ledger, orders, help messages,"
    + " links and cart onto the target, ends the source's sessions and"
    + " sign-in links as today's `moveAuth` does, deletes the source, and"
    + " logs one `customer.merged` line", async (t) => {
    const lines = listen(t);
    const w = await world();

    await place(w, { credit: true });
    await merge(w);

    const left = await merged(w);

    assert.equal(left.from, null, "the source deleted");
    assert.deepEqual(left.perks, ["free-delivery"]);
    assert.equal(left.group, "vff");
    assert.equal(left.host, INTO);
    assert.deepEqual(left.credit, [0, 0], "spent on the order");
    assert.deepEqual(left.gift, [0, 1_000]);
    assert.deepEqual(left.orders, [0, 1]);
    assert.deepEqual(left.named, [[INTO, INTO]]);
    assert.ok(await w.stores.customers.get(supportKey(INTO, "m1")),
      "the help message");
    assert.deepEqual(left.links, [INTO, INTO, null], "the links");
    assert.equal(await sessionOf(w, w.cookie), null,
      "the source's session ended, never moved");
    assert.deepEqual(left.cart, [false, true]);
    assert.equal(parsed(lines).filter((l) => l.event === "customer.merged")
      .length, 1);
  });

  it("4. A refused freeze changes neither account", async (t) => {
    listen(t);

    await t.test("read ahead by `start`", async () => {
      const w = await ordered();

      await frozenToward(w, INTO);

      const before = accounts(w);

      await assert.rejects(merge(w));
      assert.equal(accounts(w), before);
    });

    await t.test("refused at the freeze, after `start` read it clear",
      async () => {
        const w = await ordered();
        const seen = {};
        const customers = interleaved(w.stores.customers,
          (method, key) => key === creditKey(FROM), async () => {
            await frozenToward(w, FROM);
            seen.before = accounts(w);
          });

        await merge(w, { stores: { ...w.stores, customers } })
          .catch(() => null);
        assert.ok(seen.before, "the freeze was reached");
        assert.equal(accounts(w), seen.before, "neither account changed");
        assert.equal((await jobOf(w))?.parked?.reason, "move-refused");
      });
  });

  it("5. Cut at every write and rerun, a merge ends as an uncut one does,"
    + " with each audit line once, `member.add` included", SLOW,
  async (t) => {
    listen(t);

    const want = await uncut();

    assert.equal(want.audit["member.add"], 1);

    const rerun = async (w) => {
      await lapse(w);
      await merge(w).catch(() => null);
    };

    await t.test("cut once at every write", () => everyWriteCut(ordered,
      (w, stores) => merge(w, { stores }),
      async (w, { cut, mode }) => {
        if (cut !== null) await rerun(w);
        assert.deepEqual(await merged(w), want, `cut ${cut} (${mode})`);
      }));

    await t.test("cut again on the rerun", async () => {
      const probe = await ordered();
      const counting = cutAt(probe, 0);

      await merge(probe, { stores: counting });
      for (let first = 1; first <= counting.count(); first += 1) {
        for (let second = 1; ; second += 1) {
          const w = await ordered();

          await merge(w, { stores: cutAt(w, first) }).catch(() => null);
          await lapse(w);

          const again = cutAt(w, second);

          await merge(w, { stores: again }).catch(() => null);
          if (!again.hit()) break;
          await rerun(w);
          assert.deepEqual(await merged(w), want,
            `cut at ${first}, then at ${second}`);
        }
      }
    });
  });

  it("6. A merge cut short under today's code after its perks moved is"
    + " finished by the rerun with its `member.add` line written",
  async (t) => {
    listen(t);

    const want = await uncut();
    const w = await ordered();
    const source = await getCustomer(w.stores, FROM);
    const target = await getCustomer(w.stores, INTO);

    // Today's first write: the target saved with the source's perks,
    // marked, and its group. Nothing else had moved.
    await saveCustomer(w.stores, {
      ...target, memberGroup: source.memberGroup,
      perks: source.perks.map((p) => ({ ...p, mergedFrom: refOf(FROM) })),
    });
    await merge(w);
    assert.deepEqual(await auditCounts(w),
      { "member.remove": 1, "member.add": 1, "host.set": 1 });
    assert.deepEqual(await merged(w), want);
  });

  it("7. Every order whose balance came from the source's ledger names the"
    + " target in `creditFrom` after the merge, and its refund puts the"
    + " balance back on the target's ledger and refunds the card part",
  async (t) => {
    listen(t);

    const w = await world();
    const ids = [
      await place(w, { credit: true }),
      // Typed under another address, signed in as the source: found by
      // the spends the moved grants hold.
      await place(w, { gift: true, email: "pat.typed@example.com" }),
    ];

    await merge(w);
    for (const id of ids) {
      assert.equal((await getOrder(w.stores, id)).creditFrom, INTO, id);
    }
    for (const id of ids) await refund(w, id);
    for (const id of ids) assert.equal(await refundedIn(w, id), PRICE, id);
    assert.equal(await balanceOf(w, INTO, CREDIT), 1_000);
    assert.equal(await balanceOf(w, INTO, GIFT_CARD), 1_000);
    assert.deepEqual((await getLedger(w.stores, FROM)).entries, []);
    assert.deepEqual(w.asked.map((a) => a.amount), [2_000, 2_000],
      "each card part once");
  });

  it("8. An order whose checkout began at the source, or at the old"
    + " address of an email change, and was recorded while the move ran,"
    + " carries the address it moved to, and is refunded and cancelled"
    + " from the ledger at that address", async (t) => {
    listen(t);

    // What moves the account while the order's card payment is taken,
    // and the address it then lives at.
    const MOVES = {
      "the merge": { now: INTO, run: (w) => merge(w) },
      // The customer follows the link to NEW (R7's shape).
      "an email change": { now: NEW, run: (w) => finishEmailChange(
        w.stores, { email: NEW, changeFrom: FROM }, { now: LATER, env: ENV,
          mail: w.box.mail }) },
    };
    const UNDO = { refunded: refund, cancelled: cancel };

    for (const [move, { now: current, run }] of Object.entries(MOVES)) {
      for (const [how, undo] of Object.entries(UNDO)) {
        await t.test(`${move}, ${how}`, async () => {
          const w = await world();

          w.paying = () => run(w);

          const id = await place(w, { credit: true, gift: true });

          assert.equal((await getLedger(w.stores, current)).entries.length,
            2, "the ledger moved meanwhile");
          const order = await getOrder(w.stores, id);

          assert.deepEqual([order.customer.email, order.creditFrom],
            [current, current], "carries the address it moved to");
          await undo(w, id);
          assert.equal(await refundedIn(w, id), PRICE);
          assert.equal(await balanceOf(w, current, CREDIT), 1_000);
          assert.equal(await balanceOf(w, current, GIFT_CARD), 1_000);
          assert.deepEqual((await getLedger(w.stores, FROM)).entries, [],
            "nothing made at the old address");
          assert.deepEqual(w.asked.map((a) => a.amount), [1_000]);
        });
      }
    }
  });

  it("9. An order whose `creditFrom` names a ledger an earlier merge"
    + " deleted is refunded through `resolveLedger`, and with no ledger"
    + " holding its spend the balance part is refused and no processor is"
    + " asked", async (t) => {
    listen(t);

    for (const shape of ["moved", "before #1042"]) {
      await t.test(shape, async () => {
        const { w, id } = await stranded(shape);

        await refund(w, id);
        assert.equal(await refundedIn(w, id), PRICE);
        assert.equal(await balanceOf(w, INTO, CREDIT), 1_000);
        assert.deepEqual((await getLedger(w.stores, FROM)).entries, []);
        assert.deepEqual(w.asked.map((a) => a.amount), [PRICE - 1_000]);
      });
    }

    await t.test("no ledger holds its spend", async () => {
      const { w, id } = await stranded("gone");

      await assert.rejects(refund(w, id));
      assert.equal(await refundedIn(w, id), 0, "nothing recorded");
      assert.deepEqual(w.asked, [], "no processor asked");
    });
  });

  for (const shape of ["moved", "before #1042"]) {
    it(`10. \`migrate stranded-credit\`, an order stranded ${shape}: a dry`
      + " run lists it and changes nothing, `--apply` amends it once with"
      + " one masked line before and after, and a second run changes"
      + " nothing", async (t) => {
      const lines = listen(t);
      const { w, id } = await stranded(shape);
      const run = (apply) => migrate.migrateStrandedCredit(w.stores,
        { apply, by: BY, now: LATER });
      const before = snapshot(w.stores);
      const dry = await run(false);

      assert.deepEqual(dry.changes.map((c) => c.id), [id], "listed");
      assert.deepEqual(dry.unresolved, [], "none unresolved");
      assert.equal(snapshot(w.stores), before, "the dry run changes nothing");

      const applied = await run(true);

      assert.deepEqual(applied.changes.map((c) => c.id), [id]);
      assert.deepEqual(applied.unresolved, [], "none unresolved");
      assert.equal((await getOrder(w.stores, id)).creditFrom, INTO);

      const told = parsed(lines).filter((l) => l.event === "order.readdressed");

      assert.equal(told.length, 1, "one line");
      assert.equal(told[0].id, id);
      assert.ok("before" in told[0] && "after" in told[0], "before, after");
      holdsNoAddress([JSON.stringify(told[0])]);

      const after = snapshot(w.stores);
      const second = await run(true);

      assert.deepEqual(second.changes, [], "the second run lists none");
      assert.equal(snapshot(w.stores), after, "and changes nothing");
      assert.equal(parsed(lines).filter((l) => l.event === "order.readdressed")
        .length, 1, "and logs nothing");
    });
  }

  it("10. `migrate stranded-credit`, an order no ledger holds the spend"
    + " of: listed as unresolved on both runs, never amended or logged",
  async (t) => {
    const lines = listen(t);
    const { w, id } = await stranded("gone");
    const run = (apply) => migrate.migrateStrandedCredit(w.stores,
      { apply, by: BY, now: LATER });
    const before = snapshot(w.stores);

    for (const apply of [false, true, true]) {
      const answer = await run(apply);

      assert.deepEqual(answer.changes, [], `apply ${apply}: no change`);
      assert.deepEqual(answer.unresolved, [{ id, from: FROM }],
        `apply ${apply}: unresolved`);
      assert.equal(snapshot(w.stores), before, `apply ${apply}: unwritten`);
    }
    assert.equal(parsed(lines).filter((l) => l.event === "order.readdressed")
      .length, 0, "never logged");
  });

  it("10. `migrate stranded-credit`, an order no ledger holds the spend"
    + " of: the command prints its NO LEDGER line and the closing count, on"
    + " a dry run and with --apply", async (t) => {
    listen(t);

    // The command module, bin/migrate.mjs, is new in this phase, so a
    // missing one fails this test alone (and is no unresolved import
    // for Knip).
    const command = new URL("../bin/migrate.mjs", import.meta.url);
    const { migrateCommand } = await import(command.href);
    const { w, id } = await stranded("gone");

    for (const flags of [{}, { apply: true }]) {
      const lines = [];

      await migrateCommand("stranded-credit", [], {
        stores: w.stores, flags, by: BY, now: LATER,
        out: (value) => lines.push(String(value)),
      });
      assert.ok(lines.includes(`NO LEDGER  ${id}: no ledger holds this`
        + " order's spend. Left as it is."), JSON.stringify(lines));
      assert.equal(lines.at(-1), "1 order(s) where no ledger holds the"
        + " spend were left as they are, for the farm to look at.");
    }
  });

  it("11. A merge and a rename of one source, run at once, leave the"
    + " ledger whole at one address and the second refused or parked",
  async (t) => {
    listen(t);

    // The grants, and whether exactly one address holds them all.
    const wholeAtOne = async (w) => {
      const held = [];

      for (const email of [FROM, INTO, NEW]) {
        const { entries } = await getLedger(w.stores, email);

        if (entries.length) {
          held.push({ email, credit: await balanceOf(w, email, CREDIT),
            gift: await balanceOf(w, email, GIFT_CARD) });
        }
      }
      assert.equal(held.length, 1, JSON.stringify(held));
      assert.deepEqual([held[0].credit, held[0].gift], [1_000, 1_000]);
    };
    const RENAME = `job/rename/${addressHash(FROM)}`;
    const atFreeze = (key) => key === creditKey(FROM);

    await t.test("the rename while the merge freezes", async () => {
      const w = await world();
      const second = {};
      const customers = interleaved(w.stores.customers,
        (method, key) => atFreeze(key), async () => {
          Object.assign(second, await outcome(() => rename(w, NEW)));
        });

      await merge(w, { stores: { ...w.stores, customers } })
        .catch(() => null);
      assert.ok(second.error || (await w.stores.jobs.get(RENAME))
        ?.parked?.reason === "move-refused", "the rename refused or parked");
      await wholeAtOne(w);
    });

    await t.test("the merge while the rename freezes", async () => {
      const w = await world();
      const second = {};
      const customers = interleaved(w.stores.customers,
        (method, key) => atFreeze(key), async () => {
          Object.assign(second, await outcome(() => merge(w)));
        });

      await rename(w, NEW, { stores: { ...w.stores, customers } })
        .catch(() => null);
      assert.ok(second.error || (await jobOf(w))?.parked?.reason
        === "move-refused", "the merge refused or parked");
      await wholeAtOne(w);
    });
  });

  it("12. A second rerun while the first holds the claim answers busy and"
    + " changes nothing", async (t) => {
    listen(t);

    const w = await ordered();
    const seen = {};
    const customers = interleaved(w.stores.customers,
      (method, key) => key === creditKey(INTO), async () => {
        const before = snapshot(w.stores);

        seen.until = (await jobOf(w))?.claim?.until;
        seen.second = await outcome(() => merge(w));
        seen.changed = snapshot(w.stores) !== before;
      });

    await merge(w, { stores: { ...w.stores, customers } });
    assert.ok(seen.second, "the second ran while the first held the claim");

    assert.ok(seen.until, "the first held a claim");
    assert.deepEqual(seen.second, { value: { status: "busy",
      until: seen.until } }, "answered busy");
    assert.equal(seen.changed, false, "changed nothing");
  });

  it("13. Resend or Square failing leaves the merge `done` with"
    + " `\"not reached\"`", async (t) => {
    listen(t);

    const w = await ordered();
    const report = await merge(w, { env: {
      ...ENV, SQUARE_ENV: "sandbox", SQUARE_ACCESS_TOKEN: "token",
      SQUARE_LOCATION_ID: "LOCATION_ID_1", RESEND_API_KEY: "key",
      RESEND_AUDIENCE_ID: "audience", SITE_CONTEXT: "production",
    } });

    assert.match(report.resend, /^not reached: /);
    assert.match(report.square, /^not reached: /);
    assert.equal(await getCustomer(w.stores, FROM), null, "merged");
    assert.equal(await readJob(w.stores, "merge", addressHash(FROM)), null,
      "the job done");
  });

  it("14. No record, log line or alert of the job holds an address",
    async (t) => {
      const lines = listen(t);
      const w = await ordered();
      const jobs = watched(w.stores.jobs);
      const stores = { ...w.stores, jobs };

      // Cut short at the copy, then rerun, and a merge parked.
      await merge(w, { stores: cutAtKey(stores, creditKey(INTO)) })
        .catch(() => null);
      await lapse(w);
      await merge(w, { stores });

      const parked = await ordered();
      const parkedJobs = watched(parked.stores.jobs);
      const customers = interleaved(parked.stores.customers,
        (method, key) => key === creditKey(FROM),
        () => frozenToward(parked, FROM));

      await merge(parked, { stores: { ...parked.stores, jobs: parkedJobs,
        customers } }).catch(() => null);

      const records = [...jobs.writes, ...parkedJobs.writes]
        .map((write) => JSON.stringify(write));
      const ours = lines.filter((l) => /"(event|kind)":"job\./.test(l));

      assert.ok(records.length > 0, "the job wrote its record");
      assert.ok(ours.length > 0, "the job logged");
      holdsNoAddress([...records, ...ours]);
      assert.ok(!records.some((r) => r.includes(GIFT_CODE)));
    });
});

// The stores with the first write to `at` failing.
const cutAtKey = (stores, at) => {
  const customers = { ...stores.customers };
  const cut = { armed: true };

  for (const method of ["set", "create", "swap"]) {
    customers[method] = (key, ...rest) => {
      if (cut.armed && key === at) {
        cut.armed = false;
        throw new Error("cut");
      }

      return stores.customers[method](key, ...rest);
    };
  }

  return { ...stores, customers };
};
