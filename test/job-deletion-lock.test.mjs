// The deletion's part of the party lock (docs/resumable-jobs.md,
// "Merge", criterion 27, and "Account deletion", step 1): its `start`
// takes `move-party/<hash>` for the address, a parked deletion keeps
// it, a move's `start` meeting it is refused `closing`, and the job's
// end lets it go. The implementer's own tests, beside the criteria
// tests in test/job-deletion*.test.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { renameCustomer } from "../netlify/functions/lib/admin.mjs";
import { takeParty } from "../netlify/functions/lib/move-party.mjs";
import { logsOf, quiet } from "./giftcard-sales.mjs";
import { NO_SECRET, cliEnv } from "./job-cardsend-kit.mjs";
import {
  NOW, PAT, ROBIN, asCustomer, pathOf, recordOf, world,
} from "./job-deletion-kit.mjs";

const lockOf = (w, email = PAT.email) => w.stores.jobs.data
  .get(`move-party/${addressHash(email)}`) ?? null;

// A rename record of Pat's address to Robin's, made at `NOW`, with its
// run's claim until `until` and its `start` saved or not.
const renameRecord = ({ until, state = null }) => ({
  v: 1, name: "rename", key: addressHash(PAT.email),
  subject: { from: addressHash(PAT.email), to: addressHash(ROBIN.email) },
  terms: {}, state, steps: {}, createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(), parked: null, end: null,
  claim: { run: "r1", n: 0, by: "farmhand", until, ended: false },
});

// That rename's record and its two locks written, and the deletion's
// record beside it. -> the rename's path
const renameHolding = async (w, record) => {
  const path = `job/rename/${record.key}`;

  await w.stores.jobs.set(path, record);
  for (const [email, role] of [[PAT.email, "from"], [ROBIN.email, "to"]]) {
    await w.stores.jobs.set(`move-party/${addressHash(email)}`, {
      path, createdAt: record.createdAt, job: "rename", role,
    });
  }

  return path;
};

const DELETION = { name: "deletion", key: addressHash(PAT.email),
  createdAt: NOW.toISOString() };
const later = (ms) => () => new Date(NOW.getTime() + ms);

test("a deletion parked `no-secret` at `start` holds the address's lock, " +
  "and a rename from it is refused as closing", async (t) => {
  quiet(t);

  const w = await world(t, { amount: 4_000 });

  await asCustomer(w, { env: NO_SECRET }).catch(() => null);
  assert.equal(recordOf(w.stores)?.parked?.reason, "no-secret",
    "set up: parked");
  assert.equal(lockOf(w)?.path, pathOf(), "the deletion holds the lock");

  const said = await renameCustomer(w.stores, PAT.email, ROBIN.email, {
    apply: true, by: "farmhand", runner: "cli", env: cliEnv, now: NOW,
    clock: () => NOW, mail: w.box.mail,
  }).then(() => null, (error) => error.message);

  assert.match(String(said), /closing with its account/,
    "the rename refused as closing");
  assert.equal(lockOf(w)?.path, pathOf(), "the lock still the deletion's");
});

test("a deletion run to its end leaves no lock", async (t) => {
  quiet(t);

  const w = await world(t);

  await asCustomer(w);
  assert.equal(recordOf(w.stores)?.end?.status, "done", "set up: done");
  assert.equal(lockOf(w), null, "no lock left");
});

test("a holder still inside its `start`, its lease lapsed by the " +
  "taker's clock, is ended `unstarted`, logged, and loses every lock",
async (t) => {
  const logged = logsOf(t);
  const w = await world(t);
  const path = await renameHolding(w, renameRecord({
    until: new Date(NOW.getTime() + 60_000).toISOString(),
  }));

  const met = await takeParty(w.stores, DELETION, [[PAT.email, "from"]],
    { clock: later(5 * 60_000) });
  const ended = w.stores.jobs.data.get(path);

  assert.equal(met, null, "the lock taken");
  assert.equal(lockOf(w)?.path, pathOf(), "the deletion holds Pat's");
  assert.deepEqual([ended.end?.status, ended.end?.reason, ended.claim.ended],
    ["ended", "unstarted", true], "the rename ended unstarted");
  assert.equal(lockOf(w, ROBIN.email), null, "its other lock deleted");
  assert.ok(logged.some((line) => line.includes('"job.ended"')
    && line.includes('"unstarted"') && !line.includes("@")),
  "the end logged, with no address");
});

test("a holder whose `start` is saved holds, whatever its lease says",
  async (t) => {
    quiet(t);

    const w = await world(t);
    const path = await renameHolding(w, renameRecord({
      until: new Date(NOW.getTime() + 60_000).toISOString(), state: {},
    }));

    const met = await takeParty(w.stores, DELETION, [[PAT.email, "from"]],
      { clock: later(60 * 60_000) });

    assert.deepEqual(met, { side: 0, job: "rename", role: "from" },
      "the rename met as the holder");
    assert.equal(lockOf(w)?.path, path, "the lock still the rename's");
    assert.equal(w.stores.jobs.data.get(path).end, null, "the rename live");
  });
