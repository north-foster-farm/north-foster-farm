// Criteria tests for the merge on the job base (docs/resumable-jobs.md,
// "Merge", phase 4): criterion 30, every alert naming both addresses
// masked from the plan's `shown` for the merge's whole life, with
// criterion 14's rule that no record, line or alert holds an address,
// and criterion 31, a merge that `recall` ends `unstarted` leaving no
// lock of its own. Criteria 1 to 29 are test/job-merge.test.mjs to -9.
//
// Written from the document by an agent that does not build it. The
// world is test/job-merge-kit.mjs. Seams beyond the document's words
// and those files':
// - The house rule's masked form is lib/mask.mjs `maskEmail`.
// - An alert is what the farm's developer is mailed (`Site alert:
//   <kind>`) and its row in the jobs store's `health/`.
// - The source removed outside the merge is its customer record
//   deleted from the store while the merge is cut short, as in -8,
//   and its notice reaches the farm as an alert does.
// - A lock is the jobs store's `move-party/<hash>`, naming its holder
//   by the holder's path.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { renameCustomer } from "../netlify/functions/lib/admin.mjs";
import { creditKey, getLedger } from "../netlify/functions/lib/credit.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { customerKey } from "../netlify/functions/lib/records.mjs";
import { interleaved } from "./job-kit.mjs";
import {
  BY, DEAD, ENV, FROM, INTO, LATER, PATH, SOON, STEPS, cutShort, jobOf,
  lapse, listen, lostAt, merge, world,
} from "./job-merge-kit.mjs";
import { cutAt } from "./job-steps.mjs";

const SLOW = { timeout: 600_000 };
const OTHER = "sam.other@example.com";
const NEXT = "pat.next@example.com";
const PARTIES = [FROM, INTO];

const unreached = async () => {
  throw new TypeError("fetch failed");
};

// --- Alerts ----------------------------------------------------------

const mailedOf = (w, kind) => w.box.sent.filter((m) => [m.to].flat()
  .map(String).includes(ENV.DEV_NOTIFICATIONS_EMAIL)
  && String(m.subject) === `Site alert: ${kind}`)
  .map((m) => `${m.subject}\n${m.text || ""}\n${m.html || ""}`);
const storedOf = (w, kind) => [...w.stores.jobs.data]
  .filter(([key, value]) => key.startsWith("health/")
    && JSON.stringify(value).includes(kind))
  .map(([, value]) => JSON.stringify(value));
// Whether `text` holds a party's whole address, as typed or encoded.
const holdsAddress = (text) => PARTIES.some((email) => [email,
  encodeURIComponent(email)].some((form) => text.toLowerCase()
  .includes(form)));

// The source's record removed while the merge is cut after `prev`, and
// the farm's rerun.
const sourceMissingAfter = async (w, prev) => {
  await cutShort(w, { step: prev, mode: "lose" });
  await w.stores.customers.delete(customerKey(FROM));
  await lapse(w, DEAD);
  await merge(w).catch(() => null);
};

// The source frozen by another move after `start` read it clear.
const parkedRefused = async (w) => {
  const customers = interleaved(w.stores.customers,
    (_method, key) => key === creditKey(FROM), async () => {
      await w.stores.customers.set(creditKey(FROM), {
        ...await getLedger(w.stores, FROM), movingTo: OTHER,
        movingSince: LATER.toISOString(),
      });
    });

  await merge(w, { stores: { ...w.stores, customers } }).catch(() => null);
};

// A step that fails on every run until the base's tries park it.
const parkedTries = async (w) => {
  for (let i = 0; i < 8 && (await jobOf(w))?.parked?.reason !== "tries";
    i++) {
    await lapse(w, DEAD);
    await merge(w, { stores: cutAt(w.stores, PATH, "copy", "throw") })
      .catch(() => null);
  }
};

// Each alert of the merge, the world that raises it and where that
// leaves the record (its park, its end's reason, or `done`): the
// `source-missing` notice with the source's record gone before
// `freeze` (criterion 31) and after each step before `log` (33), and
// the parks.
const ALERTS = [
  { name: "source-missing, gone before `freeze`", kind: "source-missing",
    leaves: "unstarted", raise: async (w) => {
      await unstartedIn(w);
      await jobsRun(w.stores, w);
    } },
  ...STEPS.slice(0, STEPS.indexOf("log")).map((prev) => ({
    name: `source-missing, gone after \`${prev}\``, kind: "source-missing",
    leaves: "done", raise: (w) => sourceMissingAfter(w, prev),
  })),
  { name: "move-refused", kind: "move-refused", leaves: "move-refused",
    raise: parkedRefused },
  { name: "tries", kind: "tries", leaves: "tries", raise: parkedTries },
];

// --- Locks -----------------------------------------------------------

const lockKey = (email) => `move-party/${addressHash(email)}`;
const locks = (w) => [...w.stores.jobs.data]
  .filter(([key]) => key.startsWith("move-party/"));
const holds = (lock, path) => JSON.stringify(lock ?? null).includes(path);

// The merge cut once its record holds a state, before any step began,
// and its source's record removed: the next `recall` ends it
// `unstarted` (criterion 31).
const unstartedIn = async (w) => {
  await merge(w, { stores: lostAt(w.stores, (_m, key, value) =>
    key === PATH && Boolean(value?.state)) }).catch(() => null);
  assert.ok((await jobOf(w))?.state, "set up: past its start");
  assert.equal(Object.values((await jobOf(w)).steps ?? {})
    .some((s) => s.startedAt), false, "set up: no step begun");
  await w.stores.customers.delete(customerKey(FROM));
  await lapse(w, DEAD);
};
const unstartedWorld = async () => {
  const w = await world();

  await unstartedIn(w);

  return w;
};
const jobsRun = (stores, w) => runJobs(stores, { now: SOON, realNow: SOON,
  env: ENV, mail: w.box.mail });

describe("30. Every alert of a merge names both addresses masked, from"
  + " `start` to its end, and none holds an address", SLOW, () => {
  it("30. The `source-missing` notice, the source's record gone after"
    + " each step, and every park's alert carry both masked forms, and no"
    + " alert, record or log line holds a whole address (criterion 14)",
  async (t) => {
    const lines = listen(t);

    assert.ok(PARTIES.every((email) => maskEmail(email) !== email),
      "set up: the masked forms are not the addresses");
    for (const { name, kind: cause, leaves, raise } of ALERTS) {
      await t.test(name, async () => {
        const w = await world();

        lines.splice(0);
        await raise(w);

        const record = await jobOf(w);

        assert.equal(record?.parked?.reason ?? record?.end?.reason
          ?? record?.end?.status, leaves, "set up: where the record stands");

        const kind = `job.merge.${cause}`;
        const alerts = [...mailedOf(w, kind), ...storedOf(w, kind)];

        assert.ok(mailedOf(w, kind).length, "an alert mailed");
        for (const alert of alerts) {
          for (const email of PARTIES) {
            assert.ok(alert.includes(maskEmail(email)),
              `${maskEmail(email)} in the alert`);
          }
        }
        for (const text of [...alerts, JSON.stringify(await jobOf(w)),
          ...lines]) {
          assert.equal(holdsAddress(text), false, "no whole address");
        }
      });
    }
  });
});

describe("31. A merge that `recall` ends `unstarted` leaves no lock of"
  + " its own", SLOW, () => {
  it("31. A source record gone before `freeze` began: the jobs run ends the"
    + " merge `unstarted`, nothing frozen or moved, and the farm gets one"
    + " `source-missing` notice", async (t) => {
    listen(t);

    const w = await world();
    const ledgers = JSON.stringify([await getLedger(w.stores, FROM),
      await getLedger(w.stores, INTO)]);

    await unstartedIn(w);
    await jobsRun(w.stores, w);
    assert.equal((await jobOf(w))?.end?.reason, "unstarted");
    assert.equal(JSON.stringify([await getLedger(w.stores, FROM),
      await getLedger(w.stores, INTO)]), ledgers, "both ledgers as they were");
    assert.equal(mailedOf(w, "job.merge.source-missing").length, 1,
      "one notice");
  });

  it("31. A holder that began no step and ends `unstarted` leaves no"
    + " `move-party/` record", async (t) => {
    listen(t);

    const w = await unstartedWorld();

    assert.ok(PARTIES.every((email) => holds(w.stores.jobs.data
      .get(lockKey(email)), PATH)), "set up: both locked by the merge");
    await jobsRun(w.stores, w);
    assert.equal((await jobOf(w))?.end?.reason, "unstarted",
      "set up: ended `unstarted`");
    assert.deepEqual(locks(w), [], "no lock left");
  });

  it("31. A cut while `recall` deletes its locks leaves at most one small"
    + " record per address, holding its hash and the job's path, and the"
    + " next `start` on that address takes it over", async (t) => {
    listen(t);

    const w = await unstartedWorld();

    await jobsRun(lostAt(w.stores, (method, key) => method === "delete"
      && key.startsWith("move-party/")), w).catch(() => null);
    assert.equal((await jobOf(w))?.end ?? null, null,
      "set up: the run cut at its first lock delete, before its end");

    const left = locks(w);

    assert.ok(left.length <= PARTIES.length, "at most one per address");
    for (const [key, lock] of left) {
      assert.ok(PARTIES.some((email) => key === lockKey(email)),
        `${key} is a party's`);
      assert.ok(holds(lock, PATH), `${key} holds the job's path`);
      assert.equal(holdsAddress(JSON.stringify(lock)), false,
        `${key} holds no address`);
    }
    await lapse(w, DEAD);
    await jobsRun(w.stores, w);

    const next = `job/rename/${addressHash(INTO)}`;

    await renameCustomer(lostAt(w.stores, (_m, key, value) => key === next
      && Boolean(value?.state)), INTO, NEXT, { apply: true, by: BY,
      env: ENV, now: SOON, clock: () => SOON, fetchImpl: unreached,
      mail: w.box.mail }).catch(() => null);
    assert.ok((await w.stores.jobs.get(next))?.state,
      "the next move on the address passed its start");
    assert.ok(holds(w.stores.jobs.data.get(lockKey(INTO)), next),
      "and holds its lock");
  });
});
