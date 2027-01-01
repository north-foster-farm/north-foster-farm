// Criteria tests for the merge's criterion 38 and criterion 36 as
// changed on 2026-12-16 (docs/resumable-jobs.md, "Merge"): `landMove`,
// which a deletion's `land` calls for each ledger frozen into its
// address, never copies or deletes outside the guarded paths, and
// `jobs heal` finishes a move from the ledgers as it does. One test per
// state of the frozen source, named for the criterion.
//
// Written from the document by an agent that does not build it. The
// world is test/job-merge-kit.mjs: FROM holds $10 of credit and $10 of
// gift card money, INTO nothing. Seams beyond the document's words:
// - The landing is reached as the deletion of INTO reaches it
//   (lib/giftcard-reissue.mjs `landMoves`): each ledger listed with
//   `movingTo` INTO goes to `landMove(stores, ledger, [RENAME, MERGE],
//   { now, by, env, mail })`. A landing that throws is the deletion's
//   step failing, which resumes: it is run once more, unraced.
// - The four states, each from a merge cut short by test/job-merge-kit
//   `cutShort`: a live job is one cut at `copy` with its lease lapsed;
//   a job over with nothing copied is one cut at `freeze`, its record
//   then ended `dropped`; one over with its entries copied is cut at
//   `copy` and ended so (the partial copy, one entry taken back off the
//   target by hand, stands for any entry there); a freeze from before
//   the base is the source's ledger marked `movingTo` and
//   `movingSince` alone, with no job record.
// - A spend, a grant and a claim at the source race each write of the
//   landing, made just before it. The money is conserved when what
//   both addresses can spend after, plus what the spend took, is what
//   the world held plus what the grant and the claim added; a spend's
//   record is kept when the order holds that much on one of the two
//   ledgers.
// - "Its money moved" is every entry the source held before the
//   landing standing at the target (`mergedFrom` the source, by
//   `mergedId`), none at the source.
// - A second merge of the same address into the same target (from
//   security's seventh look): the first merge finished, a new account
//   at the address, its money, then the second merge. A grant keyed on
//   its group, round and kind is the id that recurs. A rename cannot
//   meet this: its target has no account, and a ledger holding an
//   earlier move's copies is that move's target's, ended with it.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { jobsCommand } from "../bin/jobs.mjs";
import { landMove } from "../netlify/functions/lib/account-move.mjs";
import {
  addressHash, listLatest,
} from "../netlify/functions/lib/address-key.mjs";
import {
  CREDIT, GIFT_CARD, creditBalance, creditKey, getLedger, grantCredit,
  heldBy, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import { claimCard } from "../netlify/functions/lib/giftcard-claims.mjs";
import { issueCard } from "../netlify/functions/lib/giftcards.mjs";
import { refOf } from "../netlify/functions/lib/group-log.mjs";
import { MERGE } from "../netlify/functions/lib/merge-job.mjs";
import { saveCustomer } from "../netlify/functions/lib/records.mjs";
import { RENAME } from "../netlify/functions/lib/rename-job.mjs";
import {
  BALANCE, BY, DEAD, ENV, FROM, HOUR, INTO, LATER, NOW, PATH, cutShort,
  jobOf, lapse, listen, merge, tombstoned, world,
} from "./job-merge-kit.mjs";
import { beforeWrite, counted } from "./job-steps.mjs";

const SLOW = { timeout: 600_000 };
const KEY = addressHash(FROM);
const OTHER = "sam.other@example.com";
// The deletion's landing, an hour after the merge.
const LAND_AT = new Date(LATER.getTime() + HOUR);
// What the world holds: FROM's credit and gift card money.
const HELD = 2 * BALANCE;
const SPEND = 500;
const GRANT = 700;
const CARD = 2_000;
const ORDER = "NFF-2610-RACE";

// The deletion of INTO landing each move into it.
const land = async (w, stores = w.stores) => {
  for (const { value } of await listLatest(stores.customers, "credit")) {
    if (value?.movingTo === INTO) {
      await landMove(stores, value, [RENAME, MERGE], {
        now: LAND_AT, by: "deletion", env: ENV, mail: w.box.mail,
      });
    }
  }
};

// The landing, raced or not, then resumed once if it threw.
const landed = async (w, stores) => {
  await land(w, stores).catch(() => land(w)).catch(() => null);
};

// The merge's record ended as one whose job is over.
const dropped = async (w) => {
  const record = await jobOf(w);

  await w.stores.jobs.set(PATH, { ...record,
    end: { status: "dropped", at: LATER.toISOString() } });
};

// One of the source's copies taken back off the target: a partial
// copy.
const partial = async (w) => {
  const into = await getLedger(w.stores, INTO);
  const copies = into.entries.filter((e) => e.mergedFrom === refOf(FROM));

  assert.ok(copies.length > 1, "set up: more than one entry copied");
  await w.stores.customers.set(creditKey(INTO), { ...into,
    entries: into.entries.filter((e) => e !== copies[0]) });
};

// A card for FROM to claim, unclaimed, in `w.card`.
const withCard = async (w) => {
  w.card = (await issueCard(w.stores, {
    amount: CARD, buyer: { name: "Bea Buyer", email: OTHER },
    recipient: { name: "Pat Example", email: FROM },
    message: "For you", deliverOn: null, origin: "farm", now: NOW,
  })).card.number;

  return w;
};

// Each state of the frozen source, as a world, and whether the money
// moves to the target.
const STATES = {
  "a live job": {
    moves: true,
    make: async (w) => {
      await cutShort(w, { step: "copy", mode: "throw" });
      await lapse(w, DEAD);
    },
  },
  "a job over with nothing copied": {
    moves: false,
    make: async (w) => {
      await cutShort(w, { step: "freeze", mode: "throw" });
      await dropped(w);
    },
  },
  "a job over with its entries copied": {
    moves: true,
    make: async (w) => {
      await cutShort(w, { step: "copy", mode: "throw" });
      await dropped(w);
    },
  },
  "a job over with part of its entries copied": {
    moves: true,
    make: async (w) => {
      await cutShort(w, { step: "copy", mode: "throw" });
      await dropped(w);
      await partial(w);
    },
  },
  "a freeze from before the base": {
    moves: true,
    make: async (w) => {
      const ledger = await getLedger(w.stores, FROM);

      await w.stores.customers.set(creditKey(FROM), { ...ledger,
        movingTo: INTO, movingSince: NOW.toISOString() });
    },
  },
};

// The world of `state`, with the source's entries before the landing in
// `w.before`, its ids.
const stateWorld = async (state) => {
  const w = await withCard(await world());

  await STATES[state].make(w);

  const source = w.stores.customers.data.get(creditKey(FROM));

  assert.equal(source?.movingTo, INTO, `set up: ${state}, FROM frozen`);
  w.before = source.entries.map((e) => e.id).sort();

  return w;
};

// What the source and the target can spend now, both kinds, both read.
const spendable = async (w, email) =>
  await creditBalance(w.stores, email, LAND_AT, CREDIT)
  + await creditBalance(w.stores, email, LAND_AT, GIFT_CARD);

// The writes at the source raced against the landing. Each answers
// what it took or added, 0 when refused (a claim refused answers a
// status other than `added`).
const tried = async (write) => {
  try {
    return await write();
  } catch {
    return 0;
  }
};
const ACTORS = {
  "a spend": async (w) => {
    w.spent = await tried(async () => {
      await spendCredit(w.stores, FROM, { orderId: ORDER, amount: SPEND,
        now: LAND_AT, kind: CREDIT });

      return SPEND;
    });
  },
  "a grant": async (w) => {
    w.added = await tried(async () => {
      await grantCredit(w.stores, FROM, { amount: GRANT, now: LAND_AT,
        from: { group: "vff", round: "2026-10-04", kind: "share" } });

      return GRANT;
    });
  },
  "a claim": async (w) => {
    w.added = await tried(async () => ((await claimCard(w.stores, w.card,
      { email: FROM, now: LAND_AT })).status === "added" ? CARD : 0));
  },
};

// Where the source's entries stand: at the target as copies, at the
// source, by id.
const placed = async (w) => {
  const into = await getLedger(w.stores, INTO);
  const from = await getLedger(w.stores, FROM);

  return {
    there: into.entries.filter((e) => e.mergedFrom === refOf(FROM))
      .map((e) => e.mergedId).sort(),
    here: from.entries.map((e) => e.id).filter((id) => w.before.includes(id))
      .sort(),
  };
};

// The checks every landed world meets, raced or not.
const conserved = async (w, state, where) => {
  const into = await getLedger(w.stores, INTO);
  const from = await getLedger(w.stores, FROM);
  const after = await spendable(w, FROM) + await spendable(w, INTO);
  const { there, here } = await placed(w);
  const moved = JSON.stringify(there) === JSON.stringify(w.before)
    && here.length === 0;
  const stayed = JSON.stringify(here) === JSON.stringify(w.before)
    && there.length === 0;

  assert.equal(after + w.spent, HELD + w.added,
    `${where}: the money conserved`);
  assert.equal(heldBy(from, ORDER) + heldBy(into, ORDER), w.spent,
    `${where}: the spend's record kept`);
  assert.deepEqual([moved, stayed], [STATES[state].moves,
    !STATES[state].moves], `${where}: the money ${STATES[state].moves
    ? "moved" : "stayed"} (${JSON.stringify({ there, here })})`);
  assert.equal(tombstoned(w.stores.customers.data.get(creditKey(FROM)))
    && !moved, false, `${where}: a tombstone only when the money moved`);
  assert.deepEqual([from.movingTo ?? null, into.movingFrom ?? null],
    [null, null], `${where}: landed, no mark left`);
};

// The landing's writes in `state`, uncut. -> the count
const landingWrites = async (state) => {
  const w = await stateWorld(state);
  const { stores, count } = counted(w.stores);

  await land(w, stores).catch(() => null);

  return count.n;
};

// `state` landed with `actor` made just before write `n` of it.
const racedAt = async (state, actor, n) => {
  const w = await stateWorld(state);

  w.spent = 0;
  w.added = 0;
  await landed(w, beforeWrite(w.stores, n, () => ACTORS[actor](w)));

  return w;
};

const holds = (state) => async (t) => {
  listen(t);

  await t.test("unraced", async () => {
    const quiet = await stateWorld(state);

    quiet.spent = 0;
    quiet.added = 0;
    await landed(quiet);
    await conserved(quiet, state, "unraced");
    assert.equal(tombstoned(quiet.stores.customers.data.get(
      creditKey(FROM))), STATES[state].moves,
    "unraced: the source a tombstone when it moved");
  });

  const writes = await landingWrites(state);

  assert.ok(writes > 0, "set up: the landing writes");
  for (const actor of Object.keys(ACTORS)) {
    for (let n = 1; n <= writes; n += 1) {
      await t.test(`${actor} before write ${n} of ${writes}`, async () => {
        const w = await racedAt(state, actor, n);

        await conserved(w, state, `${actor} before write ${n}`);
      });
    }
  }
};

describe("38. `landMove` never copies or deletes outside the guarded"
  + " paths", SLOW, () => {
  it("38. A live job runs on through its own job: the money moves, the"
    + " source a tombstone, conserved with a spend, a grant or a claim"
    + " raced at every write", holds("a live job"));

  it("38. A job that is over with nothing copied is healed: the source"
    + " thawed, the money stays there and nothing is copied, conserved"
    + " with a spend, a grant or a claim raced at every write",
  holds("a job over with nothing copied"));

  it("38. A job that is over with its entries copied is finished from"
    + " the ledgers: the rest copied, the source a tombstone, the target's"
    + " mark cleared, conserved with a spend, a grant or a claim raced at"
    + " every write", async (t) => {
    for (const state of ["a job over with its entries copied",
      "a job over with part of its entries copied"]) {
      await t.test(state, holds(state));
    }
  });

  it("38. A freeze from before the base is followed through the same"
    + " finish: the money moves, the source a tombstone, conserved with a"
    + " spend, a grant or a claim raced at every write",
  holds("a freeze from before the base"));
});

// Both ledgers as a test compares two worlds: what each can spend, the
// source's entries' places, the source a tombstone, the marks.
const ledgersOf = async (w) => ({
  spendable: [await spendable(w, FROM), await spendable(w, INTO)],
  placed: await placed(w),
  tombstone: tombstoned(w.stores.customers.data.get(creditKey(FROM))),
  marks: [(await getLedger(w.stores, FROM)).movingTo ?? null,
    (await getLedger(w.stores, INTO)).movingFrom ?? null],
});

describe("36. `jobs heal` finishes a move as `landMove` does", SLOW, () => {
  it("36 and 38. On a merge that is over, whatever it copied, `jobs heal`"
    + " leaves both ledgers as the landing does", async (t) => {
    listen(t);

    for (const state of ["a job over with nothing copied",
      "a job over with its entries copied",
      "a job over with part of its entries copied"]) {
      await t.test(state, async () => {
        const landing = await stateWorld(state);
        const healing = await stateWorld(state);
        const lines = [];

        await landed(landing);
        await jobsCommand("heal", ["merge", KEY], { stores: healing.stores,
          out: (line) => lines.push(String(line)), by: BY, env: ENV,
          mail: healing.box.mail, now: LAND_AT, clock: () => LAND_AT,
          confirm: async () => true });
        assert.deepEqual(await ledgersOf(healing), await ledgersOf(landing),
          lines.join("\n"));
      });
    }
  });
});

// A merge of FROM into INTO finished, then a new account at FROM's
// address given $7 of credit, and a second merge of FROM into INTO cut
// at `freeze` and its record ended `dropped`: nothing of the second
// merge copied, though INTO holds the first merge's copies from the
// same address. -> the world, `w.first` the first merge's entry ids
const SECOND_GRANT = 700;
// The second move's own time: after the first finished and the new
// account was made, before the landing.
const SECOND_AT = new Date(LATER.getTime() + HOUR / 2);
const remergedWorld = async () => {
  const w = await world();

  w.first = (await getLedger(w.stores, FROM)).entries.map((e) => e.id).sort();
  await merge(w);
  assert.equal((await jobOf(w))?.end?.status, "done", "set up: merged");
  await saveCustomer(w.stores, { email: FROM, name: "Pat Again" });
  await grantCredit(w.stores, FROM, { amount: SECOND_GRANT, now: LATER,
    from: { group: "vff", round: "2026-10-04", kind: "share" } });
  await lapse(w, DEAD);
  await cutShort(w, { step: "freeze", mode: "throw", now: SECOND_AT });
  assert.equal(w.stores.customers.data.get(creditKey(FROM))?.movingTo,
    INTO, "set up: the second merge froze FROM");
  await dropped(w);
  w.before = (await getLedger(w.stores, FROM)).entries.map((e) => e.id)
    .sort();

  return w;
};

// Where the money of `w` stands, as the test compares it.
const remergedOf = async (w) => {
  const into = await getLedger(w.stores, INTO);

  return {
    spendable: [await spendable(w, FROM), await spendable(w, INTO)],
    copied: into.entries.filter((e) => e.mergedFrom === refOf(FROM))
      .map((e) => e.mergedId).sort(),
    source: (await getLedger(w.stores, FROM)).entries.map((e) => e.id)
      .sort(),
    marks: [(await getLedger(w.stores, FROM)).movingTo ?? null,
      (await getLedger(w.stores, INTO)).movingFrom ?? null],
  };
};

describe("38. Nothing copied means nothing of this merge", SLOW, () => {
  it("38 and 36. A second merge of an address into the same target, over"
    + " with nothing copied, is healed by `landMove` and by `jobs heal`"
    + " alike, though the target holds an earlier merge's copies from that"
    + " address: the money stays at the source, spendable there, the"
    + " target holds only the first merge's entries, nothing doubled",
  async (t) => {
    listen(t);

    const ways = {
      "`landMove`": (w) => landed(w),
      "`jobs heal`": (w) => jobsCommand("heal", ["merge", KEY], {
        stores: w.stores, out: () => {}, by: BY, env: ENV,
        mail: w.box.mail, now: LAND_AT, clock: () => LAND_AT,
        confirm: async () => true }),
    };

    for (const [name, way] of Object.entries(ways)) {
      await t.test(name, async () => {
        const w = await remergedWorld();

        await way(w);
        assert.deepEqual(await remergedOf(w), {
          spendable: [SECOND_GRANT, HELD], copied: w.first,
          source: w.before, marks: [null, null],
        });
      });
    }
  });
});

// The grant the kit's world gives FROM, as a group's credit round
// issues it: keyed on its group, round and kind, so the same id recurs
// for anyone the round credits again.
const HOST_ROUND = { group: "vff", round: "2026-09-27", kind: "host" };
const RECUR = 600;
const FRESH = 400;

// A merge of FROM into INTO finished, then a new account at FROM's
// address given the same round's grant again (the id the first merge
// copied) and a grant of its own. -> the world, `w.first` the first
// merge's entry ids, `w.second` the new account's, `w.total` what both
// addresses can spend now
const recurWorld = async () => {
  const w = await world();

  w.first = (await getLedger(w.stores, FROM)).entries.map((e) => e.id).sort();
  await merge(w);
  assert.equal((await jobOf(w))?.end?.status, "done", "set up: merged");
  await saveCustomer(w.stores, { email: FROM, name: "Pat Again" });
  await grantCredit(w.stores, FROM, { amount: RECUR, now: LATER,
    from: HOST_ROUND });
  await grantCredit(w.stores, FROM, { amount: FRESH, now: LATER,
    from: { group: "vff", round: "2026-10-04", kind: "share" } });
  w.second = (await getLedger(w.stores, FROM)).entries.map((e) => e.id)
    .sort();
  assert.ok(w.first.includes(`vff/${HOST_ROUND.round}/host`)
    && w.second.includes(`vff/${HOST_ROUND.round}/host`),
  "set up: the same id at both merges");
  w.total = await spendable(w, FROM) + await spendable(w, INTO);
  await lapse(w, DEAD);

  return w;
};

// The second move of FROM into INTO, each way it can be finished.
const SECOND_MOVES = {
  "the merge job": async (w) => {
    await merge(w, { now: LAND_AT });
  },
  "`landMove` on a freeze from before the base": async (w) => {
    const ledger = await getLedger(w.stores, FROM);

    await w.stores.customers.set(creditKey(FROM), { ...ledger,
      movingTo: INTO, movingSince: SECOND_AT.toISOString() });
    await landed(w);
  },
  "`jobs heal` on a partial copy": async (w) => {
    await cutShort(w, { step: "copy", mode: "throw", now: SECOND_AT });
    await dropped(w);

    const into = await getLedger(w.stores, INTO);
    const fresh = `vff/2026-10-04/share`;

    // The copy of the new account's own grant taken back off INTO.
    await w.stores.customers.set(creditKey(INTO), { ...into,
      entries: into.entries.filter((e) => e.mergedId !== fresh) });
    await jobsCommand("heal", ["merge", KEY], {
      stores: w.stores, out: () => {}, by: BY, env: ENV,
      mail: w.box.mail, now: LAND_AT, clock: () => LAND_AT,
      confirm: async () => true });
  },
};

describe("38. A move's copy is told apart from an earlier move's copy"
  + " from the same address", SLOW, () => {
  it("38. A second merge of an address into the same target, whose source"
    + " holds an id the first merge copied, moves all of its money: the"
    + " target holds both entries, the second's spendable there, the total"
    + " unchanged, the source a tombstone", async (t) => {
    listen(t);

    for (const [name, move] of Object.entries(SECOND_MOVES)) {
      await t.test(name, async () => {
        const w = await recurWorld();

        await move(w);

        const into = await getLedger(w.stores, INTO);

        assert.deepEqual(into.entries.filter((e) => e.mergedFrom
          === refOf(FROM)).map((e) => e.mergedId).sort(),
        [...w.first, ...w.second].sort(), "both merges' entries at INTO");
        assert.deepEqual([await spendable(w, FROM),
          await spendable(w, INTO)], [0, w.total],
        "the second's money spendable at INTO, the total unchanged");
        assert.ok(tombstoned(w.stores.customers.data.get(creditKey(FROM))),
          "the source a tombstone, all its money moved");
      });
    }
  });
});
