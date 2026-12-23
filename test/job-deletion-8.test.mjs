// Criteria tests for Account deletion's share of the base's property 38
// as it reads from QA's fifth look, 2026-12-16 (docs/resumable-jobs.md:
// "A call that cannot be undone is always recorded" and "The cost is
// accepted"), and for what the farm's `customers forget` prints after a
// follow (Account deletion, criterion 29). Written from the document by
// an agent that does not build the job. The seams, beyond the
// document's words:
// - The deletion's outside calls are Square's customer delete and
//   Resend's contact removal (through its fetch) and its emails. A run
//   "fenced between a call's success and its record" stalls just after
//   the call answers, while the jobs, from an hour on, take the deletion
//   over and finish it. The world is every store but the jobs store, its
//   times and ids left out. An email counts once per idempotency key,
//   which Resend holds for a day, and a Square customer once however
//   often its delete is asked, since a deleted id answers as done.
// - "The same flow with `fence: false`" is the deletion job made again
//   by `defineJob` with `fence: false` and run by `runJob` with the
//   options lib/forget.mjs `forgetCustomer` gives it. A read is a
//   store's `get`, `getTagged` or `list`, and a lost swap one that
//   answers false.
// - `customers forget` is bin/nff run as the farm runs it, on its
//   memory stores (no context flag), every key of .env.development.sample
//   given in its environment so that no env file is read for one, and
//   those stores holding, before it starts, Pat's account cut short in
//   a rename to Robin's address (test/job-deletion-moves.mjs), with
//   Square and Resend answered from their recordings.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { WAIT } from "../netlify/functions/lib/forget.mjs";
import { defineJob, runJob } from "../netlify/functions/lib/job-base.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  NOW, PAT, ROBIN, deletionJob, lettersTo, recordOf, reissued,
} from "./job-deletion-kit.mjs";
import {
  MOVE_ENV, askDeletion, netted, moveWorld, untilEnded,
} from "./job-deletion-moves.mjs";
import { snapshot } from "./job-kit.mjs";
import { tallied } from "./job-steps.mjs";

const ROOT = new URL("../", import.meta.url);

// The kind of an outside call, or null: "square" for a customer delete,
// "resend" for a contact removal.
const kindOf = (url, init = {}) => {
  const { hostname, pathname } = new URL(String(url));

  if (init.method !== "DELETE") return null;
  if (hostname === "api.resend.com") return "resend";

  return pathname.startsWith("/v2/customers/") ? "square" : null;
};

// `w`'s calls kept: each removal and delete asked, `after(kind)` awaited
// once a call has answered, "mail" for an email. -> the deletes asked
const calling = (w, after = async () => {}) => {
  const asked = [];
  const fetchOf = w.net.fetchImpl;
  const mailOf = w.box.mail;

  w.net.fetchImpl = async (url, init = {}) => {
    const answer = await fetchOf(url, init);
    const kind = kindOf(url, init);

    if (kind) {
      asked.push(`${kind} ${new URL(String(url)).pathname}`);
      await after(kind);
    }

    return answer;
  };
  w.box.mail = async (message) => {
    const answer = await mailOf(message);

    await after("mail");

    return answer;
  };

  return asked;
};

// One record as a rerun rebuilds it: its times, ids and the hashes of
// its codes, which each deletion draws afresh, left out.
const plainOf = (entry) => JSON.stringify(entry)
  .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "<time>")
  .replace(/\b1\d{12}\b/g, "<ms>")
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
    "<id>")
  .replace(/\b[0-9a-f]{64}\b/g, "<hash>");

// The world as a rerun rebuilds it: every record of every store but the
// jobs store, each as `plainOf` gives it, in order.
const worldOf = (w) => JSON.stringify(JSON.parse(snapshot(Object.fromEntries(
  Object.entries(w.stores).filter(([name]) => name !== "jobs"))))
  .map(([name, entries]) => [name, entries.map(plainOf).sort()]));

// What a deletion left: its world, the deletes it asked, once each, its
// emails to Pat and the cards it made for Pat's money.
const leftBy = async (w, asked) => ({
  world: worldOf(w),
  deletes: [...new Set(asked)].sort(),
  letters: lettersTo(w),
  cards: (await reissued(w.stores)).length,
});

test("38 (the base's, a call that cannot be undone), as the deletion has " +
  "it: a deletion fenced just after Square, Resend or its email " +
  "answered, then taken over, ends in the uncut deletion's world with " +
  "no call's effect doubled: one email, one card for the money, one " +
  "Square customer deleted.", async (t) => {
  for (const kind of ["square", "resend", "mail"]) {
    await t.test(`stopped after ${kind} answered`, async (s) => {
      quiet(s);

      const wire = netted(s);
      const plain = wire(await moveWorld(s, "rename"));
      const plainAsked = calling(plain);

      plain.time(NOW);
      await askDeletion(plain, PAT.email);
      assert.ok(await untilEnded(plain, PAT.email), "the uncut deletion");

      const uncut = await leftBy(plain, plainAsked);

      assert.deepEqual([uncut.letters, uncut.cards > 0, ["resend", "square"]
        .every((k) => uncut.deletes.some((d) => d.startsWith(k)))],
      [1, true, true], "the uncut deletion's one email, cards and deletes");

      const w = wire(await moveWorld(s, "rename"));
      let woke = false;
      const asked = calling(w, async (what) => {
        if (what !== kind || woke) return;
        woke = true;
        await untilEnded(w, PAT.email);
      });

      w.time(NOW);
      await askDeletion(w, PAT.email);
      assert.ok(woke, `the run was stopped after ${kind}`);
      await untilEnded(w, PAT.email);
      assert.equal(recordOf(w.stores, PAT.email)?.end?.status ?? "done",
        "done", "the takeover finished the deletion");
      assert.deepEqual(await leftBy(w, asked), uncut,
        "the uncut deletion's world, emails, cards and deletes");
    });
  }
});

// One deletion of Pat's account by `job`, as lib/forget.mjs runs it
// for the farm, counted.
const countedRun = async (s, wire, job) => {
  const w = wire(await moveWorld(s, "rename"));
  const count = { reads: 0, writes: 0, lost: 0, calls: 0 };

  calling(w, async () => {
    count.calls += 1;
  });
  w.time(NOW);

  const result = await runJob(tallied(w.stores, count), job,
    { email: PAT.email, by: "farm" }, {
      runner: "cli", resume: false, env: MOVE_ENV, mail: w.box.mail,
      by: "farmhand", now: () => NOW,
      drivers: { fetchImpl: w.net.fetchImpl },
    });

  assert.equal(result.status, "done", `${job.name} runs`);

  return { count, world: worldOf(w) };
};

test("38 (the base's, the cost), as the deletion has it: a deletion's " +
  "reads, fenced, are at most the same deletion's reads with `fence: " +
  "false`, plus twice its writes outside the jobs store, plus its outside " +
  "calls, plus twice its lost swaps.", async (t) => {
  quiet(t);

  const wire = netted(t);
  const job = await deletionJob();
  const fenced = await countedRun(t, wire, job);
  const bare = await countedRun(t, wire, defineJob({ ...job, fence: false }));
  const { reads, writes, calls, lost } = fenced.count;
  const ceiling = bare.count.reads + 2 * writes + calls + 2 * lost;

  assert.equal(fenced.world, bare.world, "the same deletion either way");
  assert.ok(writes > 0 && calls > 0, "the deletion writes and calls out");
  assert.ok(reads <= ceiling, `${reads} fenced reads, at most ${ceiling} ` +
    `(${bare.count.reads} unfenced, ${writes} writes, ${calls} calls, ` +
    `${lost} lost swaps)`);
});

// The memory stores bin/nff opens, filled before it starts with Pat's
// account cut short at `freeze` in a rename to Robin's address, and
// Square and Resend answering from their recordings. `kind` sets where
// the followed deletion of Robin's address stands when the request
// ends: "done"; "refused", an open order at Robin's address; "parked",
// no code secret given (`env`); "running", another run holding its
// claim, one that stops at its first write after claiming; "stopped",
// Square's customer delete failing; or "renamed", the rename finished,
// for an unfollowed `customers forget` of Robin's address.
const seedOf = (kind) => `
const at = (path) => new URL(path, ${JSON.stringify(ROOT.href)}).href;
const kind = ${JSON.stringify(kind)};
const { stores } = await import(at("netlify/functions/lib/store.mjs"));
const { addressHash } = await import(
  at("netlify/functions/lib/address-key.mjs"));
const { forgetCustomer } = await import(at("netlify/functions/lib/forget.mjs"));
const { saveOrder } = await import(at("netlify/functions/lib/records.mjs"));
const { MOVES, moveWorld } = await import(at("test/job-deletion-moves.mjs"));
const { ROBIN, patOrder } = await import(at("test/job-deletion-kit.mjs"));
const { cutAt } = await import(at("test/job-steps.mjs"));
const w = await moveWorld(null, "rename");
await MOVES.rename.run(w, kind === "renamed" ? w.stores : cutAt(w.stores,
  MOVES.rename.path, "freeze", "throw")).catch(() => null);
if (kind === "refused") {
  await saveOrder(w.stores, { ...patOrder("NFF-2610-ROBN", { status: "paid" }),
    customer: { name: "Robin", email: ROBIN.email } }, new Date());
}
const live = stores(process.env);
for (const [name, store] of Object.entries(w.stores)) {
  if (!(store?.data instanceof Map)) continue;
  for (const [key, value] of store.data) live[name].data.set(key, value);
}
const net = w.net.fetchImpl;
globalThis.fetch = kind !== "stopped" ? net : async (url, init = {}) => {
  if (init.method === "DELETE"
    && new URL(String(url)).pathname.startsWith("/v2/customers/")) {
    throw new TypeError("fetch failed");
  }
  return net(url, init);
};
if (kind === "running") {
  const robin = "job/deletion/" + addressHash(ROBIN.email);
  const never = () => new Promise(() => {});
  const hung = Object.fromEntries(Object.entries(live).map(([name, s]) => [
    name, name === "jobs" || !(s?.data instanceof Map) ? s
      : { ...s, set: never, create: never, swap: never, delete: never }]));
  const own = live.jobs.create;
  let started = false;
  live.jobs.create = async (key, ...rest) => {
    if (key === robin && !started) {
      started = true;
      forgetCustomer(hung, ROBIN.email, { apply: true, by: "farmhand",
        runner: "cli", env: process.env }).catch(() => null);
      for (let n = 0; n < 10000 && !live.jobs.data.has(robin); n += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    return own(key, ...rest);
  };
}
`;

// Every key .env.development.sample names, given: MOVE_ENV's value, or
// empty, then `env`.
const envOf = (env = {}) => ({
  ...Object.fromEntries(readFileSync(new URL(".env.development.sample",
    ROOT), "utf8").split("\n")
    .map((line) => line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1])
    .filter(Boolean)
    .map((key) => [key, MOVE_ENV[key] ?? ""])),
  ...env,
});

// `bin/nff customers forget <email> --apply` on the world `kind` seeds.
// -> its stdout's lines
const forgetIn = (kind, email, env = {}) => {
  const run = spawnSync(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(seedOf(kind))}`,
    fileURLToPath(new URL("bin/nff", ROOT)),
    "customers", "forget", email, "--apply",
  ], {
    cwd: fileURLToPath(ROOT), encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH, HOME: tmpdir(), ...envOf(env) },
  });

  assert.equal(run.status, 0, `bin/nff ran: ${run.stderr.slice(-400)}`);

  return run.stdout.split("\n");
};

const FOLLOWED = `Followed the account to ${maskEmail(ROBIN.email)}, ` +
  "where it was renamed.";

// What `customers forget` prints after the follow line. -> the text
const afterFollow = (lines, kind) => {
  const at = lines.indexOf(FOLLOWED);

  assert.deepEqual([at >= 0, lines.filter((l) => l === FOLLOWED).length],
    [true, 1], `${kind}: the follow, said once`);

  return lines.slice(at + 1).join("\n").trim();
};

// The last JSON object printed, past the log lines before it, its
// times and ids left out.
const reportOf = (text) => {
  const lines = text.split("\n");

  return plainOf(JSON.parse(lines.slice(lines.lastIndexOf("{")).join("\n")));
};

test("29, the farm's `customers forget` after a follow: it prints " +
  "\"Followed the account to <new address masked>, where it was " +
  "renamed.\" and then that deletion's own result, by where it stands " +
  "when the request ends.", async (t) => {
  await t.test("done: the report an unfollowed `customers forget` prints",
    () => {
      const unfollowed = forgetIn("renamed", ROBIN.email).join("\n");

      assert.equal(reportOf(afterFollow(forgetIn("done", PAT.email), "done")),
        reportOf(unfollowed), "the unfollowed deletion's report");
    });
  await t.test("refused, or dropped by `recheck`: `{ ok: false, wait, " +
    "message }`, as an unfollowed one prints it", () => {
    assert.equal(afterFollow(forgetIn("refused", PAT.email), "refused"),
      JSON.stringify({ ok: false, wait: "open", message: WAIT.open }, null,
        2));
  });
  await t.test("parked", () => {
    assert.equal(afterFollow(forgetIn("parked", PAT.email,
      { GIFT_CARD_CODE_SECRET: "" }), "parked"), "That deletion is parked " +
      "(no-secret). Its alert says what to do, and bin/nff jobs stuck " +
      "lists it.");
  });
  await t.test("already being deleted, its claim held by another run",
    () => {
      assert.match(afterFollow(forgetIn("running", PAT.email), "running"),
        new RegExp("^That deletion is running elsewhere until \\S.*\\. " +
          "Try again after that\\.$"));
    });
  await t.test("live with no run on it", () => {
    assert.equal(afterFollow(forgetIn("stopped", PAT.email), "stopped"),
      "That deletion stopped partway. The next jobs run finishes it.");
  });
});
