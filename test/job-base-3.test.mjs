// Criteria tests for the shared base of resumable jobs: properties 18
// to 24 of the 28 that docs/resumable-jobs.md, "Testing", lists, one
// test each, named for it; 1 to 10 are test/job-base.test.mjs, 11 to
// 17 test/job-base-2.test.mjs and 25 to 28 test/job-base-4.test.mjs.
// Written from the doc, before the base
// was read, by an agent that did not write the base. What each test
// expects is the contract.
//
// The seam, beyond the doc's own API:
// - `jobsCommand` (bin/jobs.mjs) takes `confirm(command)`, which
//   resolves false to change nothing, and `jobs`, the definitions;
//   bin/confirm.mjs `confirmation` and `confirmed` ask for what is
//   typed.
// - `runJobs` (lib/jobs.mjs) sweeps the definitions in `JOBS`, which a
//   test fills and empties again.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { JOBS, runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { everyCut, interleaved, snapshot, watched } from "./job-kit.mjs";
import {
  base, NOW, SECOND, MINUTE, HOUR, DAY, LEASE, at, ENV, PAT, SAM, KIM, LEE,
  keyOf, KEY, PATH, inputOf, INPUT, ONE, live, world, toyJob, run, times,
  recordOf, jobKeys, endOf, gate, failing, parsed, textOf, alertLines,
  holdsNeither, rerunOf, takenBy, commandOf, frozenAt,
} from "./job-toy.mjs";
import { capture } from "./merge-rerun-setup.mjs";

test("18. The sweep's errors reach `runJobs`'s `report.errors`.", ONE,
  async (t) => {
    const w = await world();
    const job = await toyJob();

    JOBS.push(job);
    t.after(() => {
      JOBS.splice(JOBS.indexOf(job), 1);
    });
    w.hooks["before:notify"] = failing("the service is down");
    await run(w, job);

    // The record cannot be read: a fault of that record alone.
    const unreadable = async (key) => {
      if (key === PATH) throw new Error("the store is down");

      return null;
    };
    const jobs = {
      ...w.stores.jobs,
      get: async (key) => (key === PATH ? unreadable(key)
        : w.stores.jobs.get(key)),
      getTagged: async (key) => (key === PATH ? unreadable(key)
        : w.stores.jobs.getTagged(key)),
    };
    const report = await runJobs({ ...w.stores, jobs }, {
      now: at(HOUR), realNow: at(HOUR), env: ENV, mail: w.box.mail,
    });
    const id = `toy/${KEY}`;

    assert.ok(report.jobs?.errors?.some((e) => JSON.stringify(e)
      .includes(KEY)), "in the sweep's own report");
    assert.ok(report.errors.some((e) => e.id === id && e.step === "jobs"
      && typeof e.error === "string"), JSON.stringify(report.errors));
  });

test("19. `jobs resume` parks a mismatched recall as the sweep does, " +
  "and with no input changes nothing and names the rerun with " +
  "`--resume`. A rerun given `--resume` passes a park with its own " +
  "input, and clearing a park sets `tries` to 0. On a job not parked, " +
  "`--resume` leaves `tries` as it was. `jobs drop` refuses a live " +
  "job, lists its started steps and writes the end mark.", ONE,
async (t) => {
  const { Park, claimJob, dropJob, readJob } = await base();
  const { confirmation, confirmed } = await import("../bin/confirm.mjs");
  const source = readFileSync(new URL("../bin/nff", import.meta.url), "utf8");

  for (const verb of ["stuck", "resume", "drop"]) {
    assert.ok(source.includes(`case "jobs ${verb}"`), `bin/nff jobs ${verb}`);
  }

  const lines = capture(t);
  const w = await world([PAT, SAM, KIM, LEE]);
  const toy = await toyJob();
  const lost = await toyJob({ name: "toy-lost", recall: undefined });
  const mixed = await toyJob({ name: "toy-mixed",
    recall: async () => inputOf(SAM) });
  const jobs = [toy, lost, mixed];
  const down = new Set([PAT, SAM, KIM, LEE]);

  w.hooks["before:notify"] = ({ input }) => {
    if (input.email === PAT) throw new Error(`Resend refused ${PAT}`);
    if (down.has(input.email)) throw new Park("unreachable");
  };
  await run(w, toy);
  for (const email of [SAM, KIM, LEE]) {
    await run(w, toy, { input: inputOf(email) });
  }
  await run(w, lost, { input: inputOf(KIM) });
  await run(w, mixed);

  const said = [];
  const command = commandOf(w, jobs,
    { out: (line) => said.push(String(line)) });

  // `jobs stuck`: what each waits on, its last error masked.
  await command("stuck", []);

  const listed = said.join("\n");

  for (const named of ["toy", "toy-lost", KEY, keyOf(SAM), "notify",
    "unreachable", maskEmail(PAT)]) {
    assert.ok(listed.includes(named), `jobs stuck names ${named}`);
  }
  assert.ok(!listed.includes(PAT), "and no full address");

  // Its age is from when the job was made, never from its last write.
  const v = await world([PAT, SAM]);

  v.hooks["before:notify"] = failing("the service is down");
  await run(v, toy);
  await run(v, toy, { input: inputOf(SAM) });

  const sam = `job/toy/${keyOf(SAM)}`;

  await v.stores.jobs.set(sam, { ...await v.stores.jobs.get(sam),
    updatedAt: at(175 * MINUTE).toISOString() });

  const aged = [];

  await commandOf(v, [toy], { ...times(at(3 * HOUR)),
    out: (line) => aged.push(String(line)) })("stuck", []);

  const lineOf = (key) => (aged.join("\n").split("\n")
    .find((line) => line.includes(key)) || "").replace(key, "<key>");

  assert.ok(lineOf(KEY), "jobs stuck lists it");
  assert.equal(lineOf(keyOf(SAM)), lineOf(KEY), "the same age for both");

  // The toy job works on `w` again, not on `v`.
  live.w = w;

  // `jobs resume` on a mismatched recall: parked, nothing run.
  const ran = { ...w.ran };

  await command("resume", ["toy-mixed", KEY]).catch(() => null);
  assert.equal(recordOf(w, PAT, "toy-mixed")?.parked?.reason,
    "recall-mismatch", "parked as the sweep would");
  assert.deepEqual(w.ran, ran, "no step ran");
  assert.equal(recordOf(w, SAM, "toy-mixed"), null, "for no other key");

  // `jobs resume`, logged with who acted.
  down.delete(SAM);

  const from = lines.length;

  await command("resume", ["toy", keyOf(SAM)]);
  assert.equal(endOf(w, SAM), "done", "resumed to its end");
  assert.ok(parsed(lines.slice(from)).some((l) => /resum/.test(l.event)
    && JSON.stringify(l).includes("farmhand")
    && JSON.stringify(l).includes(keyOf(SAM))),
  "the resume logged, with who acted");

  // Ended, it is no such job to `jobs drop`, which writes nothing.
  const ended = snapshot(w.stores);

  await command("drop", ["toy", keyOf(SAM)]).catch(() => null);
  await dropJob(w.stores, "toy", keyOf(SAM),
    { by: "farmhand", clock: () => at(HOUR) }).catch(() => null);
  assert.equal(snapshot(w.stores), ended, "drop over a mark writes nothing");
  assert.equal(endOf(w, SAM), "done", "the end mark stays");

  // With no input: nothing changes, and the rerun and drop are named.
  const before = snapshot(w.stores);
  const told = [];
  let failure = null;

  await commandOf(w, jobs, { out: (line) => told.push(String(line)) })(
    "resume", ["toy-lost", keyOf(KIM)]).catch((error) => {
    failure = error;
  });
  assert.ok(failure, "it exits with an error");

  const ways = `${told.join("\n")}\n${failure?.message}`;

  assert.ok(ways.includes(rerunOf("toy-lost")), "it names the rerun");
  assert.match(ways, /--resume/, "with --resume");
  assert.match(ways, /jobs drop/, "and jobs drop");
  assert.equal(snapshot(w.stores), before, "nothing changed");

  // A rerun given `--resume` passes a park with its own input, and the
  // claim that clears it sets `tries` to 0 and keeps the errors.
  const u = await world([KIM]);
  const tried = await toyJob({ name: "toy-lost", recall: undefined,
    tries: 2 });
  const seen = [];

  u.hooks["before:notify"] = (ctx) => {
    if (u.down) throw new Error("the service is down");

    const record = u.stores.jobs.data.get(`job/toy-lost/${keyOf(KIM)}`);

    seen.push([record.parked, record.tries, record.errors.length > 0,
      ctx.resumed]);
  };
  u.down = true;
  await run(u, tried, { input: inputOf(KIM) });
  await run(u, tried, { input: inputOf(KIM), now: at(SECOND) });
  assert.equal(recordOf(u, KIM, "toy-lost").parked?.reason, "tries");
  u.down = false;
  assert.equal((await run(u, tried, { input: inputOf(KIM),
    now: at(2 * SECOND) })).status, "parked", "a plain run stops at it");

  const rerun = await run(u, tried, { input: inputOf(KIM), runner: "cli",
    resume: true, now: at(3 * SECOND) });

  assert.equal(rerun.status, "done", "the rerun passes the park");
  assert.deepEqual(seen, [[null, 0, true, true]],
    "parked cleared, tries 0, errors kept, by the run that claimed");

  // On a job not parked, `--resume` leaves `tries`, so a job that keeps
  // failing still parks.
  const z = await world([KIM]);
  const failingAgain = await toyJob({ name: "toy-lost", recall: undefined,
    tries: 3 });
  const counted = [];
  const fromZ = lines.length;

  z.hooks["before:notify"] = failing("the service is down");
  for (let n = 0; n < 3; n += 1) {
    await run(z, failingAgain, { input: inputOf(KIM), runner: "cli",
      resume: n > 0, now: at(n * SECOND) });

    const record = recordOf(z, KIM, "toy-lost");

    counted.push(record.parked?.reason ?? record.tries);
  }
  assert.deepEqual(counted, [1, 2, "tries"],
    "tries kept by --resume, and parked at `tries`");

  // Its log says what changed: on a job not parked, nothing was reset.
  for (const line of parsed(lines.slice(fromZ))) {
    if (/resum/.test(line.event) && line.after !== undefined) {
      assert.deepEqual(line.after, line.before,
        "a resume of a job not parked logs no reset");
    }
  }

  // And again, not on `u`.
  live.w = w;

  // A resume whose claim is lost leaves the park as it was.
  down.delete(LEE);

  const parked = JSON.stringify(recordOf(w, LEE));
  const lee = `job/toy/${keyOf(LEE)}`;

  await commandOf(w, [toy], { stores: frozenAt(w, lee) })("resume",
    ["toy", keyOf(LEE)]).catch(() => null);
  assert.equal(JSON.stringify(recordOf(w, LEE)), parked, "still parked");

  // `jobs drop` refuses a live job, by its own check.
  await claimJob(w.stores, toy, inputOf(LEE), { ...times(at(HOUR - SECOND)),
    by: "farm", runner: "cli", resume: true });

  const held = JSON.stringify(recordOf(w, LEE));

  await command("drop", ["toy", keyOf(LEE)]).catch(() => null);
  await dropJob(w.stores, "toy", keyOf(LEE),
    { by: "farmhand", clock: () => at(HOUR) }).catch(() => null);
  assert.equal(JSON.stringify(recordOf(w, LEE)), held, "live: kept");

  // It lists every step with its marks and what stays, then asks, and
  // writes the end mark, never a delete.
  const record = recordOf(w, KIM);
  const shown = [];
  const watching = watched(w.stores.jobs);
  let asked = null;

  await commandOf(w, jobs, {
    stores: { ...w.stores, jobs: watching },
    out: (line) => shown.push(String(line)),
    confirm: async (asking) => {
      asked = `${shown.join("\n")}\n${JSON.stringify(asking)}`;

      return true;
    },
  })("drop", ["toy", keyOf(KIM)]);
  assert.ok(asked, "the operator is asked");
  for (const step of ["hold", "charge", "notify"]) {
    assert.ok(asked.includes(step), `before asking, it lists ${step}`);
  }
  assert.match(asked, /stays where it went/i, "what stays");
  assert.ok(asked.includes("500"), "and the state");
  assert.equal(endOf(w, KIM), "dropped", "the end mark");
  assert.equal(await readJob(w.stores, "toy", keyOf(KIM)), null, "gone");
  assert.deepEqual(watching.writes.filter((x) => x.method === "delete"), [],
    "no delete");

  const [dropped] = parsed(lines).filter((l) => l.event === "job.dropped");

  assert.equal(dropped?.by, "farmhand", "logged with who acted");
  assert.deepEqual(dropped.steps, record.steps, "the steps");
  assert.deepEqual(dropped.state, record.state, "and the state");

  // On the etag it read: a record that changed meanwhile is kept.
  const pat = await world();

  pat.hooks["before:notify"] = () => {
    throw new Park("unreachable");
  };
  await run(pat, toy);

  let theirs = null;
  const changing = interleaved(pat.stores.jobs, (method, key) => key === PATH,
    async () => {
      theirs = await takenBy(pat.stores.jobs, PATH);
    });

  await commandOf(pat, [toy], { stores: { ...pat.stores, jobs: changing } })(
    "drop", ["toy", KEY]).catch(() => null);
  assert.ok(theirs, "another run took the record");
  assert.deepEqual(recordOf(pat), theirs, "the other run's record stays");

  // The key is typed back, on every context (choice G).
  const asking = { group: "jobs", action: "drop", rest: ["toy", KEY] };

  assert.equal(confirmation(asking)?.phrase, KEY, "the key, not the kind");
  for (const context of ["production", "staging", "development"]) {
    const questions = [];
    const ask = (answer) => async (question) => {
      questions.push(question);

      return answer;
    };

    assert.equal(await confirmed(asking, { context, ask: ask("toy"),
      say: () => {} }), false, `${context}: the kind is not enough`);
    assert.equal(await confirmed(asking, { context, ask: ask(KEY),
      say: () => {} }), true, `${context}: the key goes ahead`);
    assert.equal(questions.length, 2, `${context}: asked each time`);
  }
});

test("20. A name, key or reason that is not a word is refused before " +
  "any write.", ONE, async (t) => {
  const { End, Park, Refuse, claimJob, defineJob } = await base();
  const BAD = [`bounced ${PAT}`, "Unreachable", "", "a".repeat(41), "x/y",
    "two\nwords", "under_score", "a.b"];
  const steps = [{ name: "one", run: async () => {} }];
  const define = (over) => defineJob({ name: "toy-words", key: () => "k",
    steps, rerun: rerunOf("toy-words"), ...over });

  // A name, a step's name, a reason the job parks with.
  for (const bad of BAD) {
    const said = JSON.stringify(bad);

    assert.throws(() => define({ name: bad }), `name ${said}`);
    assert.throws(() => define({ steps: [{ name: bad, run: async () => {} }] }),
      `step ${said}`);
    assert.throws(() => define({ parks: [bad] }), `park ${said}`);
  }

  // Where a stop is made, with a reason that is not a word.
  for (const Stop of [Park, Refuse, End]) {
    for (const bad of BAD) {
      assert.throws(() => new Stop(bad), TypeError,
        `${Stop.name}(${JSON.stringify(bad)})`);
    }
  }

  // A job's own parks list no generic reason.
  for (const generic of ["stuck", "tries", "refused-late",
    "recall-mismatch", "unknown-job"]) {
    assert.throws(() => define({ parks: [generic] }), `parks ${generic}`);
  }

  // A reason thrown that is not a word, or not one the job parks with:
  // a fault, never a park or an alert.
  const lines = capture(t);

  for (const reason of [`bounced ${PAT}`, "not-listed"]) {
    const w = await world();
    const job = await toyJob({ tries: 2 });

    w.hooks["before:notify"] = () => {
      throw new Park(reason);
    };

    const first = await run(w, job);

    assert.equal(first.status, "failed", reason);
    assert.equal(recordOf(w).parked, null, `${reason}: not parked`);
    assert.deepEqual(alertLines(lines), [], `${reason}: no alert`);
    assert.deepEqual([...w.stores.jobs.data.keys()]
      .filter((k) => k.startsWith("health/")), [], `${reason}: no mark`);
    holdsNeither(JSON.stringify(recordOf(w)), `${reason}: the record`);

    const second = await run(w, job, { now: at(SECOND) });

    assert.deepEqual([second.status, second.reason], ["parked", "tries"],
      `${reason}: parked at its tries`);
    holdsNeither(w.box.sent.map(textOf).join("\n"), `${reason}: the alert`);
    lines.length = 0;
  }

  // A key, or a subject that is not record-safe, before any write.
  const BAD_KEYS = ["../../../site:orders/order/NFF-2611-K3WM", "a.b",
    "a b", "", "a".repeat(121), "x/y", "café", PAT];
  const faults = [
    ...BAD_KEYS.map((bad) => [`key ${JSON.stringify(bad)}`,
      { key: () => bad }]),
    ["a subject holding an address", { subject: () => ({ to: PAT }) }],
  ];

  for (const [name, over] of faults) {
    const v = await world();
    const job = await toyJob(over);
    const before = snapshot(v.stores);

    await assert.rejects(run(v, job), TypeError, `runJob, ${name}`);
    await assert.rejects(claimJob(v.stores, job, INPUT, times(NOW)),
      TypeError, `claimJob, ${name}`);
    assert.equal(snapshot(v.stores), before, `${name}: nothing written`);
    assert.deepEqual(v.box.sent, [], `${name}: no alert`);
    assert.deepEqual(alertLines(lines), [], `${name}: none logged`);
  }
  for (const good of ["a".repeat(120), KEY, "A-z_09", "NFF-2611-K3WM"]) {
    const v = await world();

    assert.equal((await run(v, await toyJob({ key: () => good }))).status,
      "done", good);
  }
});

test("21. Cut at every write in turn and run again, a toy job ends as an " +
  "unbroken run ends.", ONE, async () => {
  const job = await toyJob();
  let whole = null;
  const setup = async () => {
    const w = await world();

    return { ...w, input: INPUT, options: {
      ...times(NOW), by: "tester", env: ENV, mail: w.box.mail,
    } };
  };
  // A record by its end mark's status alone (Testing).
  const records = (w) => jobKeys(w).map((key) =>
    [key, w.stores.jobs.data.get(key).end?.status ?? "open"]);
  const check = async (w, { cut, mode, ended }) => {
    const where = cut === null ? "unbroken" : `cut at write ${cut} (${mode})`;
    const end = {
      customers: snapshot({ customers: w.stores.customers }),
      sent: [...live.w.sent.values()],
      records: records(w),
    };

    assert.ok(["done", "ended", "refused"].includes(ended.status), where);
    if (cut === null) {
      whole = end;
      assert.deepEqual(end.sent, [KEY]);
      assert.deepEqual(end.records, [[PATH, "done"]]);

      return;
    }
    assert.deepEqual(end, whole, `${where}: ends as the unbroken run`);
  };
  const writes = await everyCut(job, setup, check);

  assert.ok(writes >= 3, "every step's writes were cut");
});

test("22. Once `ending` is written, no run runs a step of the record: a " +
  "takeover mid-`release` or mid-abandon runs the hook again and writes " +
  "the end mark, and a hook that fails at every try parks with `ending` " +
  "kept.", ONE, async () => {
  const { Refuse, claimJob, defineJob, endJob, resumeStalled } =
    await base();
  const refuse = () => {
    throw new Refuse("taken");
  };

  // A takeover mid-`release`.
  const w = await world();
  const g = gate();
  const job = await toyJob({ release: async ({ stores }) => {
    w.released += 1;
    if (w.released === 1) await g.wait();
    await stores.customers.delete(`toy/hold/${KEY}`);
  } });

  w.hooks["after:hold"] = refuse;

  const dead = run(w, job);

  await g.arrived;
  delete w.hooks["after:hold"];

  const next = await run(w, job, { now: at(LEASE.request + SECOND) });

  assert.equal(next.status, "refused", "the ending's result");
  assert.equal(w.released, 2, "the hook run again");
  assert.equal(endOf(w), "refused", "and the end mark");
  assert.deepEqual(w.ran, { hold: 1, charge: 0, notify: 0 },
    "no step ran after `ending`");
  g.free();
  await dead;
  assert.equal(endOf(w), "refused");
  assert.deepEqual(w.ran, { hold: 1, charge: 0, notify: 0 });
  assert.deepEqual(await w.stores.customers.get("toy/wallet"),
    { balance: 2_000, lines: [] }, "no money moved");

  // A takeover mid-abandon, by a later sweep.
  const v = await world();
  const h = gate();
  const gone = await toyJob({ name: "toy-gone", recall: undefined,
    abandon: { after: DAY, run: async () => {
      v.abandoned += 1;
      if (v.abandoned === 1) await h.wait();
    } } });
  const sweep = (now) => resumeStalled(v.stores, [gone],
    { ...times(now), by: "jobs", env: ENV, mail: v.box.mail });

  // It fails before its money step: one past it is never abandoned
  // (property 29).
  v.hooks["before:hold"] = failing("the ledger is down");
  await run(v, gone);
  delete v.hooks["before:hold"];

  const first = sweep(at(2 * DAY));

  await h.arrived;
  await sweep(at(LEASE.jobs + SECOND, at(2 * DAY)));
  assert.equal(v.abandoned, 2, "the hook run again");
  assert.equal(endOf(v, PAT, "toy-gone"), "abandoned", "and the end mark");
  h.free();
  await first;
  assert.deepEqual(v.ran, { hold: 1, charge: 0, notify: 0 },
    "no step ran after `ending`");

  // An `ending` a `Refuse` wrote, due for abandon: the sweep runs the
  // ending's own hook, never `abandon.run`.
  const q = await world();
  const refusedHook = { on: true };
  const both = await toyJob({ name: "toy-gone", recall: undefined,
    release: async () => {
      q.released += 1;
      if (refusedHook.on) throw new Error("the ledger is down");
    },
    abandon: { after: DAY, run: async () => {
      q.abandoned += 1;
    } } });

  q.hooks["after:hold"] = refuse;
  await run(q, both);
  delete q.hooks["after:hold"];
  assert.equal(recordOf(q, PAT, "toy-gone")?.ending?.by, "refuse");
  refusedHook.on = false;
  await resumeStalled(q.stores, [both],
    { ...times(at(2 * DAY)), by: "jobs", env: ENV, mail: q.box.mail });
  assert.equal(q.abandoned, 0, "`abandon.run` never runs over `ending`");
  assert.equal(q.released, 2, "the ending's hook ran again");
  assert.equal(endOf(q, PAT, "toy-gone"), "refused", "as the ending names");

  // A hook that fails at every try: parked at `tries`, `ending` kept,
  // and a resumed run runs the hook, never a step.
  const u = await world();
  const broken = { on: true };
  const failingRelease = await toyJob({ tries: 2, release: async () => {
    u.released += 1;
    if (broken.on) throw new Error("the ledger is down");
  } });

  u.hooks["after:hold"] = refuse;

  const once = await run(u, failingRelease);

  delete u.hooks["after:hold"];
  assert.deepEqual([once.status, once.step], ["failed", "release"]);

  const twice = await run(u, failingRelease, { now: at(SECOND) });

  assert.deepEqual([twice.status, twice.reason], ["parked", "tries"]);
  assert.equal(recordOf(u).ending?.by, "refuse", "`ending` kept");
  broken.on = false;

  const resumed = await run(u, failingRelease, { now: at(2 * SECOND),
    runner: "cli", resume: true });

  assert.equal(resumed.status, "refused");
  assert.equal(endOf(u), "refused");
  assert.equal(u.released, 3);
  assert.deepEqual(u.ran, { hold: 1, charge: 0, notify: 0 },
    "never a step after `ending`");

  // The same by `jobs resume`, for a job with no `recall`: a record
  // with `ending` needs no input.
  const r = await world();
  const stuckHook = { on: true };
  const noRecall = await toyJob({ name: "toy-lost", recall: undefined,
    tries: 2, release: async () => {
      r.released += 1;
      if (stuckHook.on) throw new Error("the ledger is down");
    } });

  r.hooks["after:hold"] = refuse;
  await run(r, noRecall);
  delete r.hooks["after:hold"];
  await run(r, noRecall, { now: at(SECOND) });
  assert.equal(recordOf(r, PAT, "toy-lost")?.parked?.reason, "tries");
  stuckHook.on = false;
  await commandOf(r, [noRecall])("resume", ["toy-lost", KEY]);
  assert.equal(endOf(r, PAT, "toy-lost"), "refused", "jobs resume ends it");
  assert.equal(r.released, 3, "by the hook");
  assert.deepEqual(r.ran, { hold: 1, charge: 0, notify: 0 },
    "never a step after `ending`, by `jobs resume`");

  // And by `claimJob`: a record with `ending` gives no claim to run
  // steps on. Its hook runs again and the end mark is written.
  const s = await world();
  let hooked = 0;
  const claim = defineJob({ name: "toy-claim", key: ({ email }) =>
    keyOf(email), steps: [], abandon: { after: DAY, run: async () => {
    hooked += 1;
    if (hooked === 1) throw new Error("the ledger is down");
  } } });
  const opts = (now) => ({ ...times(now), by: "tester", env: ENV,
    mail: s.box.mail });
  const held = await claimJob(s.stores, claim, INPUT, opts(NOW));

  await endJob(held.held, { keep: true });
  await resumeStalled(s.stores, [claim], { ...opts(at(2 * DAY)),
    by: "jobs" });
  assert.equal(recordOf(s, PAT, "toy-claim")?.ending?.by, "abandon",
    "`ending` written, its hook failed");

  const after = await claimJob(s.stores, claim, INPUT,
    opts(at(HOUR, at(2 * DAY))));

  assert.equal(after?.held, undefined, "no claim to run steps on");
  assert.equal(hooked, 2, "the hook run again");
  assert.ok(recordOf(s, PAT, "toy-claim")?.end, "and the end mark");
});

test("23. A job without steps is refused by `runJob` with a `TypeError` " +
  "and runs through `claimJob`, `saveJob` and `endJob`.", ONE, async () => {
  const { claimJob, defineJob, endJob, readJob, runJob, saveJob } =
    await base();
  const define = (over = {}) => defineJob({ name: "toy-claim",
    key: ({ email }) => keyOf(email), steps: [],
    abandon: { after: DAY, run: async () => {} }, ...over });

  assert.throws(() => define({ abandon: undefined }), "abandon is needed");
  for (const [field, value] of [["rerun", rerunOf("toy-claim")],
    ["recall", async () => null], ["release", async () => {}]]) {
    assert.throws(() => define({ [field]: value }), `no ${field}`);
  }

  const job = define();
  const w = await world([PAT, SAM]);
  const opts = { ...times(NOW), by: "tester", env: ENV, mail: w.box.mail };
  const path = `job/toy-claim/${KEY}`;

  await assert.rejects(runJob(w.stores, job, INPUT, opts), TypeError);

  const claimed = await claimJob(w.stores, job, INPUT, opts);

  assert.ok(claimed.held, "the claim alone");

  const saved = await saveJob(claimed.held, { holder: keyOf(PAT) });

  assert.ok(saved, "saved under the claim");
  assert.equal(w.stores.jobs.data.get(path).state.holder, keyOf(PAT));
  await endJob(saved);
  assert.ok(w.stores.jobs.data.get(path).end, "the end mark");
  assert.equal(await readJob(w.stores, "toy-claim", KEY), null);

  // Kept: the claim let go and the record stays.
  const other = await claimJob(w.stores, job, inputOf(SAM), opts);

  await endJob(other.held, { keep: true });

  const kept = await readJob(w.stores, "toy-claim", keyOf(SAM));

  assert.ok(kept, "kept");
  assert.equal(kept.end, null);
  assert.ok(kept.claim.ended
    || Date.parse(kept.claim.until) <= NOW.getTime(), "and let go");
});

test("24. A job run from a step with `ctx.opts` runs on the outer run's " +
  "`clock` and `now`.", ONE, async () => {
  const { defineJob, runJob } = await base();
  const clock = () => at(5 * MINUTE);
  const now = () => at(3 * DAY);
  const seen = {};
  const inner = defineJob({
    name: "toy-inner", key: () => "inner-1", rerun: rerunOf("toy-inner"),
    start: async (ctx) => {
      seen.now = ctx.now.getTime();
      seen.clock = ctx.clock().getTime();
      seen.runner = ctx.runner;

      return { out: {} };
    },
    steps: [{ name: "one", run: async ({ record }) => {
      seen.createdAt = record.createdAt;
      seen.until = record.claim.until;
    } }],
  });
  const outer = await toyJob({ name: "toy-outer", steps: [
    { name: "nest", run: async (ctx) => {
      seen.inner = (await runJob(ctx.stores, inner, {}, ctx.opts)).status;
    } },
  ] });
  const w = await world();
  const result = await runJob(w.stores, outer, INPUT, { clock, now,
    by: "tester", env: ENV, mail: w.box.mail, runner: "cli" });

  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(seen.inner, "done");
  assert.equal(seen.now, at(3 * DAY).getTime(), "the outer `now`");
  assert.equal(seen.clock, at(5 * MINUTE).getTime(), "the outer `clock`");
  assert.equal(seen.runner, "cli", "and runner");
  assert.equal(seen.createdAt, at(5 * MINUTE).toISOString(),
    "its record's times from the outer clock");
  assert.equal(Date.parse(seen.until), at(5 * MINUTE).getTime()
    + LEASE.cli, "its lease too");
});
