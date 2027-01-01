// Account deletion, criterion 29 (docs/resumable-jobs.md): a deletion
// naming an address in a live rename or merge acts only on what stands
// at the address once `land` has finished that move, and when the move
// took the account away, the request follows the person who made it.
// Each case runs at every cut of the move that leaves it live with its
// `start` saved and begun to move the account, so that `land` lands
// it, then the jobs until the deletion ends or parks, asked by the
// farm's `customers forget` and by the customer's request alike.
// - The deletion a rename's old address follows to is the record keyed
//   on the new address, its terms' `by` the first one's: "farm" from
//   the farm's command, "customer" from the account page.
// - The farm's alert for the park is "Site alert:
//   job.deletion.merged-away", each address in it masked as
//   lib/mask.mjs masks one.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  GIFT_CARD, creditBalance,
} from "../netlify/functions/lib/credit.mjs";
import { getGroupRecord } from "../netlify/functions/lib/groups.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { getCustomer } from "../netlify/functions/lib/records.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  FINAL, HOUR, NOW, PAT, ROBIN, alertsOf, codesTo, cutWrite,
  deletionLettersTo, holdsNone, keyOf, later, moneyKept, pathOf, recordOf,
  numberedWrites, reissued, textOf,
} from "./job-deletion-kit.mjs";
import {
  AMOUNT, ASKERS, MOVES, PAT_PROFILE, SAM, SAM_AMOUNT, SAM_PROFILE,
  askDeletion, deletesOf, followedTo, inMoveWindows, nettedWorlds,
  untilEnded,
} from "./job-deletion-moves.mjs";
import { cutAt as cutMoveAt } from "./job-steps.mjs";

// The address named, how the move leaves the account (taken away from
// it by a rename to `follows` or a merge into `kept`, or kept or
// brought in there), and the Square customers deleted and left.
const CASES = [
  { name: "a rename's old address", kind: "rename", named: PAT.email,
    follows: ROBIN.email, deletes: [PAT_PROFILE], keeps: [] },
  { name: "a rename's new address", kind: "rename", named: ROBIN.email,
    deletes: [PAT_PROFILE], keeps: [] },
  { name: "a merge's source", kind: "merge", named: SAM.email,
    kept: PAT.email, deletes: [], keeps: [PAT_PROFILE, SAM_PROFILE] },
  { name: "a merge's target", kind: "merge", named: PAT.email,
    deletes: [PAT_PROFILE, SAM_PROFILE], keeps: [] },
];

// All the gift card money of the move's accounts.
const moneyOf = (kind) => AMOUNT + (kind === "merge" ? SAM_AMOUNT : 0);

// What the move brought to `deleted` deleted with the rest: its Square
// customers deleted once, its Farm News contact gone, and vff left
// with no host.
const restGone = async (w, where, { deletes }, deleted) => {
  for (const id of deletes) {
    assert.equal(deletesOf(w, id), 1,
      `${where}: Square customer ${id} deleted once`);
  }
  assert.ok(!w.net.resend.contacts.some((x) => x.email === deleted),
    `${where}: no contact at the address deleted`);
  assert.equal((await getGroupRecord(w.stores, "vff"))?.host ?? null, null,
    `${where}: vff with no host`);
};

// The account at the address named deleted, with what the move brought
// in: every dollar on the deletion's new cards, their codes in its one
// email there.
const takenWhole = async (w, where, c) => {
  assert.equal(recordOf(w.stores, c.named)?.end?.status, "done",
    `${where}: done`);
  assert.equal(await getCustomer(w.stores, c.named), null,
    `${where}: no account at the address`);
  w.amount = moneyOf(c.kind);
  await moneyKept(w, where, { codes: codesTo(w, c.named) });
  assert.equal(deletionLettersTo(w, c.named), 1,
    `${where}: one deletion email, to the address named`);
  await restGone(w, where, c, c.named);
};

// A rename out of the address named: this deletion ended `moved`, and
// the deletion of the new address, by the same `by`, deleted the
// account there.
const followed = async (w, where, c, who) => {
  assert.ok(await untilEnded(w, c.follows),
    `${where}: the new address's deletion ended`);
  await followedTo(w, where, { from: c.named, to: c.follows,
    by: ASKERS[who].by, amount: moneyOf(c.kind) });
  await restGone(w, where, c, c.follows);
};

// A merge out of the address named: the deletion parked `merged-away`
// at `land`, the address closed, nothing of its own written or sent,
// the account kept whole inside the target, and one alert naming the
// key and both addresses masked.
const parkedAway = async (w, where, c) => {
  const record = recordOf(w.stores, c.named);
  const alerts = alertsOf(w, "job.deletion.merged-away");
  const text = alerts.map(textOf).join("\n");

  assert.deepEqual([record?.parked?.reason, record?.parked?.step],
    ["merged-away", "land"], `${where}: parked \`merged-away\` at \`land\``);
  assert.ok(!record.end && (record.state ?? null) !== null,
    `${where}: the address closed`);
  assert.ok(await getCustomer(w.stores, c.kept), `${where}: the kept account`);
  assert.equal(await creditBalance(w.stores, c.kept, later(9 * HOUR),
    GIFT_CARD), moneyOf(c.kind), `${where}: its money on its ledger`);
  assert.deepEqual(await reissued(w.stores), [],
    `${where}: no card made`);
  for (const email of [c.named, c.kept]) {
    assert.equal(deletionLettersTo(w, email), 0,
      `${where}: no deletion email to ${maskEmail(email)}`);
  }
  for (const id of c.keeps) {
    assert.equal(deletesOf(w, id), 0,
      `${where}: Square customer ${id} left alone`);
  }
  assert.ok(w.net.resend.contacts.some((x) => x.email === c.kept),
    `${where}: the kept account's Farm News contact`);
  assert.equal((await getGroupRecord(w.stores, "vff"))?.host, c.kept,
    `${where}: vff hosted from the kept account`);
  assert.equal(alerts.length, 1, `${where}: one alert`);
  assert.ok(text.includes(keyOf(c.named)), `${where}: the alert names the key`);
  for (const email of [c.named, c.kept]) {
    assert.ok(text.includes(maskEmail(email)),
      `${where}: the alert names ${maskEmail(email)}`);
  }
  holdsNone(text, { emails: [c.named, c.kept] }, `${where}: the alert`);
};

// The customer who pressed delete after a rename away gets the
// followed deletion's answer: done when it finished in the same
// request, otherwise James's final message.
const followedAnswer = (w, where, c, answer) => {
  const done = recordOf(w.stores, c.follows)?.end?.status === "done";

  if (done) {
    assert.equal(answer?.ok, true, `${where}: answered done`);
  } else {
    assert.equal(answer?.message, FINAL, `${where}: the final message`);
  }
};

test("29. A deletion naming an address in a live rename or merge acts " +
  "only on what stands at the address once `land` has finished that " +
  "move. A rename out of it is followed to the new address, and a " +
  "merge out of it parks `merged-away`.", async (t) => {
  for (const who of Object.keys(ASKERS)) {
    for (const c of CASES) {
      await t.test(`naming ${c.name}, asked by the ${who}`, (s) => {
        quiet(s);

        return inMoveWindows(s, c.kind, async (w, base) => {
          const where = `${c.name}, by the ${who}, ${base}`;
          const answer = await askDeletion(w, c.named, { who });

          if (c.follows && who === "customer") {
            followedAnswer(w, where, c, answer);
          }

          const ended = await untilEnded(w, c.named);

          if (c.follows) {
            assert.ok(ended, `${where}: the deletion ended`);
            await followed(w, where, c, who);
          } else if (c.kept) {
            assert.ok(!ended, `${where}: the deletion live`);
            await parkedAway(w, where, c);
          } else {
            assert.ok(ended, `${where}: the deletion ended`);
            await takenWhole(w, where, c);
          }
        }, { make: nettedWorlds(s) });
      });
    }
  }
});

// The writes of the farm's deletion of `named` inside `land`, with the
// move cut as its freeze is marked done: from the write after `start`'s
// answer is saved to the one that marks `land` done, ends the record
// or parks it. -> their numbers
const landWrites = async (make, s, c) => {
  const w = await make(s, c.kind);
  const marks = [];
  const stores = numberedWrites(w.stores, (n, key, value) => {
    if (key === pathOf(c.named)) marks.push({ n, value });
  });

  await MOVES[c.kind].run(w, cutMoveAt(w.stores, MOVES[c.kind].path,
    "freeze", "throw")).catch(() => null);
  await askDeletion(w, c.named, { stores });

  const begun = marks.find((m) => (m.value?.state ?? null) !== null)?.n ?? 0;
  const out = marks.find((m) => m.n > begun && (m.value?.steps?.land?.doneAt
    || m.value?.end || m.value?.parked))?.n ?? 0;

  assert.ok(begun > 0 && out > begun, "`start` passes, then `land` ends");

  return Array.from({ length: out - begun }, (_, i) => begun + 1 + i);
};

test("29, a rerun after a cut inside `land`: the rename away still " +
  "followed, the merge away still parked `merged-away`.", async (t) => {
  for (const c of CASES.filter((x) => x.follows || x.kept)) {
    await t.test(`naming ${c.name}`, async (s) => {
      quiet(s);

      const make = nettedWorlds(s);
      const writes = await landWrites(make, s, c);

      for (const n of writes) {
        for (const mode of ["throw", "lose"]) {
          const where = `${c.name}, the deletion cut at write ${n} (${mode})`;
          const w = await make(s, c.kind);

          w.time(NOW);
          await MOVES[c.kind].run(w, cutMoveAt(w.stores, MOVES[c.kind].path,
            "freeze", "throw")).catch(() => null);
          await askDeletion(w, c.named, {
            stores: cutWrite(w.stores, n, mode),
          });

          const ended = await untilEnded(w, c.named);

          if (c.follows) {
            assert.ok(ended, `${where}: the deletion ended`);
            await followed(w, where, c, "farm");
          } else {
            assert.ok(!ended, `${where}: the deletion live`);
            await parkedAway(w, where, c);
          }
        }
      }
    });
  }
});
