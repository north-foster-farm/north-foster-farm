// Criteria tests for the shared base of resumable jobs: properties 1 to
// 10 of the 28 that docs/resumable-jobs.md, "Testing", lists, one test
// each, named for it; 11 to 17 are test/job-base-2.test.mjs, 18 to 24
// test/job-base-3.test.mjs and 25 to 28 test/job-base-4.test.mjs.
// Written from the doc, before the base
// was read, by an agent that did not write the base. What each test
// expects is the contract.
//
// The seam, beyond the doc's own API:
// - `jobsCommand` (bin/jobs.mjs) takes `confirm(command)`, which
//   resolves false to change nothing, and `jobs`, the definitions.
// - Leases: 12 s for `request`, 40 s for `jobs`, 2 min for `cli`.
//
// The toy job and the helpers are test/job-toy.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";

import { GUIDE } from "../netlify/functions/lib/alerts-guide.mjs";
import { faultyStore, interleaved, snapshot } from "./job-kit.mjs";
import {
  base, NOW, SECOND, MINUTE, HOUR, LEASE, at, ENV, PAT, SAM, CARD, KEY, PATH,
  INPUT, inputOf, STEPS, ONE, world, toyJob, run, recordOf, endOf, gate,
  failing, parsed, textOf, alertsOf, alertLines, holdsNeither, rerunOf,
  takenBy, sweepOf, commandOf,
} from "./job-toy.mjs";
import { capture } from "./merge-rerun-setup.mjs";

test("1. A first run creates the record with its claim.", ONE,
  async () => {
    const w = await world();
    const job = await toyJob();
    const g = gate();

    w.hooks["before:hold"] = g.wait;

    const running = run(w, job);

    await g.arrived;

    const record = recordOf(w);

    assert.ok(record, "the record is job/toy/<key> in the jobs store");
    assert.equal(record.v, 1);
    assert.equal(record.name, "toy");
    assert.equal(record.key, KEY);
    assert.deepEqual(record.subject, { to: "farm" });
    assert.deepEqual(record.state, { amount: 500 });
    assert.equal(record.createdAt, NOW.toISOString());
    assert.equal(record.tries, 0);
    assert.equal(record.parked, null);
    assert.equal(record.ending, null);
    assert.equal(record.end, null);
    assert.equal(record.clearing, null);
    assert.ok(record.claim && record.claim.run, "a claim with its run's id");
    assert.equal(typeof record.claim.n, "number");
    assert.equal(record.claim.ended, false);
    assert.equal(new Date(record.claim.until).getTime(),
      at(LEASE.request).getTime(), "held for the request's lease");
    assert.ok(!JSON.stringify(record).includes(PAT), "the input is not saved");
    g.free();
    assert.equal((await running).status, "done");
  });

test("2. A second run while the claim is live returns `busy`, writes " +
  "nothing and waits no real time.", ONE, async (t) => {
  let during = false;
  let timers = 0;
  const timeout = globalThis.setTimeout;

  t.mock.method(globalThis, "setTimeout", (fn, ms, ...rest) => {
    if (during && ms >= 50) timers += 1;

    return timeout(fn, ms, ...rest);
  });

  for (const runner of Object.keys(LEASE)) {
    const w = await world();
    const job = await toyJob();
    const g = gate();

    w.hooks["before:hold"] = g.wait;

    const first = run(w, job, { runner });

    await g.arrived;

    const before = snapshot(w.stores);
    const started = performance.now();

    during = true;

    const second = await run(w, job, { now: at(LEASE[runner] - SECOND) });

    during = false;
    assert.equal(second.status, "busy", runner);
    assert.equal(new Date(second.until).getTime(),
      at(LEASE[runner]).getTime(), `${runner}: until the lease ends`);
    assert.equal(snapshot(w.stores), before, `${runner}: nothing written`);
    assert.ok(performance.now() - started < 100, `${runner}: no wait`);
    assert.equal(timers, 0, `${runner}: no timer set`);
    assert.equal(w.ran.hold, 1, `${runner}: the second ran no step`);
    g.free();
    assert.equal((await first).status, "done", runner);
  }
});

test("3. A run after `until` takes over, and the dead run, at its next " +
  "write, stops and changes nothing more: no step, no `release`, no " +
  "alert, no mark.", ONE, async (t) => {
  const { Park, Refuse } = await base();
  const lines = capture(t);
  // How the dead run A goes on once B has taken over, moved the money
  // and waits in its outside step: its step's write, or an ending.
  const endings = {
    write: () => {},
    refuse: () => {
      throw new Refuse("taken");
    },
    park: () => {
      throw new Park("unreachable");
    },
    fail: failing("the service is down"),
  };

  for (const [ending, end] of Object.entries(endings)) {
    const w = await world();
    const job = await toyJob();
    const a = gate();
    const b = gate();
    const from = lines.length;

    w.hooks["before:hold"] = async () => {
      if (w.ran.hold !== 1) return;
      await a.wait();
      end();
    };
    w.hooks["before:notify"] = b.wait;

    const dead = run(w, job);

    await a.arrived;

    const next = run(w, job, { now: at(LEASE.request + SECOND) });

    await b.arrived;

    const held = JSON.stringify(recordOf(w));

    a.free();
    assert.equal((await dead).status, "busy", `${ending}: A stops`);
    assert.equal(w.released, 0, `${ending}: no release`);
    assert.equal(JSON.stringify(recordOf(w)), held,
      `${ending}: B's record is untouched`);
    assert.deepEqual(alertLines(lines.slice(from)), [], `${ending}: no alert`);
    assert.equal(w.box.sent.length, 0, `${ending}: none mailed`);
    b.free();
    assert.equal((await next).status, "done", `${ending}: B finishes`);
    assert.deepEqual(w.ran, { hold: 2, charge: 1, notify: 1 },
      `${ending}: the dead run's step repeated, and no step after it`);
    assert.deepEqual(await w.stores.customers.get("toy/wallet"),
      { balance: 1_500, lines: [KEY] }, ending);
    assert.equal(w.sent.size, 1, ending);

    const taken = parsed(lines.slice(from))
      .filter((l) => l.event === "job.taken_over");

    assert.equal(taken.length, 1, `${ending}: the takeover is logged`);
    assert.ok(Object.values(taken[0]).includes("hold"),
      `${ending}: with the step the dead run was on`);
    assert.ok(!Object.values(taken[0]).includes("[removed]"),
      `${ending}: no field of it is one the log removes`);
    holdsNeither(JSON.stringify(taken[0]), "the takeover's log line");
  }

  // Another run takes the record just as A goes to end it: A must not
  // delete the other's.
  const w = await world();
  const job = await toyJob();
  let theirs = null;
  const jobs = interleaved(w.stores.jobs,
    (method, key) => key === PATH
      && Boolean(w.stores.jobs.data.get(PATH)?.steps?.notify?.doneAt),
    async () => {
      theirs = await takenBy(w.stores.jobs, PATH);
    });

  await run(w, job, { stores: { ...w.stores, jobs } });
  assert.ok(theirs, "the other run took the record");
  assert.deepEqual(recordOf(w), theirs, "no mark: the other's stays");
});

test("4. A long run's lease is renewed from the clock at every write.", ONE,
  async () => {
    const w = await world();
    const job = await toyJob();
    const time = { t: NOW.getTime() };
    const clock = () => new Date(time.t);
    // Each step takes 100 s of the clock.
    const WORK = 100 * SECOND;
    const left = [];
    const b = { result: null };

    for (const name of STEPS) {
      w.hooks[`before:${name}`] = async () => {
        if (b.result) return;
        left.push([name, Date.parse(recordOf(w).claim.until) - time.t]);
        time.t += WORK;
        if (name !== "notify") return;
        b.result = "running";
        // A jobs run arrives 300 s in, while this run is alive.
        b.result = await run(w, job, { clock, now: NOW, runner: "jobs" });
      };
    }

    const result = await run(w, job, { clock, now: NOW, runner: "cli" });

    assert.deepEqual(left, STEPS.map((name) => [name, LEASE.cli]),
      "every write set the lease from the clock read at that write");
    assert.equal(b.result.status, "busy", "a live run is never taken over");
    assert.equal(result.status, "done");
    assert.deepEqual(w.ran, { hold: 1, charge: 1, notify: 1 });
  });

test("5. A rerun runs only what is not done, and an `outside` or `money` " +
  "step started and not done runs with `again`.", ONE, async () => {
  // Cut after the step's work, before its done mark.
  for (const [name, ran] of [["notify", { hold: 1, charge: 1, notify: 2 }],
    ["charge", { hold: 1, charge: 2, notify: 1 }]]) {
    const w = await world();
    const job = await toyJob();

    w.hooks[`after:${name}`] = async () => {
      if (w.ran[name] === 1) throw new Error("cut after the call");
    };

    const first = await run(w, job);

    assert.equal(first.status, "failed", name);
    assert.equal(first.step, name);

    const second = await run(w, job, { now: at(SECOND) });

    assert.equal(second.status, "done", name);
    assert.deepEqual(w.ran, ran, `${name}: only the step not done ran again`);
    assert.deepEqual(w.again[name], [false, true], `${name}: again`);
    assert.equal(w.sent.size, 1, `${name}: one message`);
    assert.deepEqual(await w.stores.customers.get("toy/wallet"),
      { balance: 1_500, lines: [KEY] }, `${name}: one charge`);
  }
});

test("6. A write whose answer is lost counts as made, once.", ONE,
  async () => {
    // The record's create, and the write that marks `hold` done.
    const cases = {
      create: () => (method, key) => method === "create"
        && key.startsWith("job/"),
      "done mark": (w) => (method, key) => key.startsWith("job/")
        && method !== "delete" && w.ran.hold === 1,
    };

    for (const [name, pick] of Object.entries(cases)) {
      const w = await world();
      const job = await toyJob();
      const when = pick(w);
      let lost = 0;
      const jobs = faultyStore(w.stores.jobs, (method, key) => {
        if (lost || !when(method, key)) return null;
        lost += 1;

        return "lose";
      });
      const result = await run(w, job, { stores: { ...w.stores, jobs } });

      assert.equal(lost, 1, `${name}: an answer was lost`);
      assert.equal(result.status, "done", `${name}: the run went on`);
      assert.deepEqual(w.ran, { hold: 1, charge: 1, notify: 1 },
        `${name}: no step ran twice`);
      assert.equal(endOf(w), "done", `${name}: the end mark`);
    }
  });

test("7. A transient failure lets the claim go and counts a try. At " +
  "`tries` the job parks. `runJob` returns, never rejects, for a store " +
  "that fails, and rejects with a `TypeError` for a bad key.", ONE,
async () => {
  const w = await world();
  const job = await toyJob({ tries: 4 });

  w.hooks["before:notify"] = failing("the service is down");

  for (let n = 1; n <= 3; n += 1) {
    const result = await run(w, job);
    const record = recordOf(w);

    assert.equal(result.status, "failed", `try ${n}`);
    assert.equal(result.step, "notify");
    assert.equal(result.tries, n);
    assert.equal(record.tries, n);
    assert.ok(new Date(record.claim.until).getTime() <= NOW.getTime(),
      `try ${n}: the claim is let go, so a run now is not busy`);
    assert.equal(record.parked, null);
  }

  const fourth = await run(w, job);
  const record = recordOf(w);

  assert.deepEqual([fourth.status, fourth.reason], ["parked", "tries"]);
  assert.equal(record.parked.step, "notify");
  assert.equal(record.parked.reason, "tries");
  assert.ok(record.errors.length <= 3, "the last three errors are kept");
  assert.equal((await run(w, job)).status, "parked");
  assert.equal(w.ran.notify, 4, "a parked job runs no step");

  // A store that fails before the claim is held.
  const v = await world();
  const refusing = faultyStore(v.stores.jobs,
    (method) => (method === "create" ? "throw" : null));
  const claim = await run(v, await toyJob(),
    { stores: { ...v.stores, jobs: refusing } });

  assert.deepEqual([claim.status, claim.step, claim.tries],
    ["failed", "claim", null]);

  // A failure whose own recording write fails.
  const u = await world();
  const silent = faultyStore(u.stores.jobs,
    (method, key) => (key.startsWith("job/") && u.ran.notify > 0
      ? "throw" : null));

  u.hooks["before:notify"] = failing("the service is down");

  const unrecorded = await run(u, await toyJob(),
    { stores: { ...u.stores, jobs: silent } });

  assert.deepEqual([unrecorded.status, unrecorded.recorded],
    ["failed", false]);

  // A key that is not a word: a fault in the call.
  await assert.rejects(run(await world(), await toyJob({ key: () => "a/b" })),
    TypeError);
});

test("8. `Refuse` writes `ending`, runs `release`, and writes the end " +
  "mark. After a `money` step has started, it parks `refused-late` and " +
  "`release` does not run.", ONE, async (t) => {
  const { Refuse } = await base();
  const lines = capture(t);
  const refusing = (reason) => () => {
    throw new Refuse(reason, { card: CARD });
  };

  for (const [where, reason] of [["start", "closed"], ["hold", "taken"]]) {
    const w = await world();
    const ending = [];
    const job = await toyJob({ release: async () => {
      w.released += 1;
      ending.push(recordOf(w)?.ending?.by ?? null);
      await w.stores.customers.delete(`toy/hold/${KEY}`);
    } });

    w.hooks[`before:${where}`] = refusing(reason);

    const result = await run(w, job);

    assert.equal(result.status, "refused", where);
    assert.equal(result.reason, reason);
    assert.deepEqual(result.detail, { card: CARD });
    assert.deepEqual(ending, ["refuse"], `${where}: ending, then release`);
    assert.equal(endOf(w), "refused", `${where}: the end mark`);
    assert.equal(await w.stores.customers.get(`toy/hold/${KEY}`), null);
    assert.deepEqual(await w.stores.customers.get("toy/wallet"),
      { balance: 2_000, lines: [] }, `${where}: no money moved`);
    assert.equal(w.box.sent.length, 0, `${where}: nothing alerted`);
  }

  // After the money step, done or only started (cut after the charge
  // went through and before its done mark): it parks, the record and
  // the money stay, and the farm is told once.
  const cases = {
    done: (w) => {
      w.hooks["before:notify"] = refusing("late");
    },
    started: (w) => {
      w.hooks["before:charge"] = () => {
        if (w.ran.charge > 1) refusing("cannot-tell")();
      };
      w.hooks["after:charge"] = failing("cut after the charge");
    },
  };

  for (const [name, setup] of Object.entries(cases)) {
    const w = await world();
    const job = await toyJob();

    setup(w);

    let result = await run(w, job);

    if (result.status === "failed") {
      result = await run(w, job, { now: at(SECOND) });
    }

    assert.equal(w.released, 0, `${name}: release does not run`);
    assert.deepEqual([result.status, result.reason],
      ["parked", "refused-late"], name);
    assert.equal(recordOf(w).parked.reason, "refused-late");
    assert.equal(recordOf(w).end, null, `${name}: no end mark`);
    assert.equal((await run(w, job, { now: at(HOUR / 2) })).status, "parked");
    assert.equal(alertsOf(lines, w.box.sent, "job.toy.refused-late").mailed
      .length, 1, `${name}: the farm is told once`);
    assert.deepEqual(await w.stores.customers.get("toy/wallet"),
      { balance: 1_500, lines: [KEY] }, `${name}: the money stays`);
  }
});

test("9. `End` before a `money` step has started does as `Refuse` does, " +
  "result `ended`. After one, it writes the end mark and gives nothing " +
  "back.", ONE, async (t) => {
  const { End } = await base();
  const lines = capture(t);

  // Before: `ending`, `release`, the end mark.
  const v = await world();
  const ending = [];
  const before = await toyJob({ release: async () => {
    v.released += 1;
    ending.push(recordOf(v)?.ending?.by ?? null);
    await v.stores.customers.delete(`toy/hold/${KEY}`);
  } });

  v.hooks["after:hold"] = () => {
    throw new End("already", { card: CARD });
  };

  const early = await run(v, before);

  assert.deepEqual([early.status, early.reason], ["ended", "already"]);
  assert.deepEqual(early.detail, { card: CARD });
  assert.deepEqual(ending, ["end"], "ending, then release");
  assert.equal(endOf(v), "ended", "the end mark");
  assert.equal(await v.stores.customers.get(`toy/hold/${KEY}`), null,
    "the hold given back");
  assert.equal(v.ran.charge, 0, "no step after it");

  // After: the end mark, and nothing given back.
  const w = await world();
  const job = await toyJob();

  w.hooks["before:notify"] = () => {
    throw new End("already", { card: CARD });
  };

  const result = await run(w, job);

  assert.equal(result.status, "ended");
  assert.equal(result.reason, "already");
  assert.deepEqual(result.detail, { card: CARD });
  assert.deepEqual(result.state, { amount: 500, charged: true });
  assert.equal(endOf(w), "ended", "the end mark");
  assert.equal(w.released, 0, "release does not run");
  assert.deepEqual(await w.stores.customers.get("toy/wallet"),
    { balance: 1_500, lines: [KEY] }, "the money stays where it went");
  assert.ok(await w.stores.customers.get(`toy/hold/${KEY}`), "and the hold");
  assert.deepEqual(alertLines(lines), [], "nothing alerted");
  assert.equal(w.ran.notify, 1);
});

// A park's guide followed as written, the farm's own work between its
// steps done first: `jobs stuck`, then `jobs resume`, then the rerun
// with `--resume`, whichever its steps name, until the job is done.
const followed = async (w, job, text, input) => {
  const { readJob, runJob } = await base();
  const command = commandOf(w, [job]);
  const steps = text.split(/(?:^|\s)(?=\d+[.)]\s)/).filter((s) =>
    /^\d+[.)]\s/.test(s));
  const done = async () => !await readJob(w.stores, job.name, job.key(input))
    && endOf(w, input.email, job.name) === "done";
  const tried = [];

  for (const step of steps) {
    if (await done()) break;
    if (/jobs stuck/.test(step)) {
      tried.push("stuck");
      await command("stuck", []);
    }
    if (/jobs resume/.test(step) && !await done()) {
      tried.push("resume");
      await command("resume", [job.name, job.key(input)]).catch(() => null);
    }
    if (/--resume/.test(step) && !await done()) {
      tried.push("rerun");
      await runJob(w.stores, job, input, { clock: () => at(2 * HOUR),
        now: () => at(2 * HOUR), by: "farmhand", runner: "cli",
        resume: true, env: ENV, mail: w.box.mail });
    }
  }

  return { done: await done(), tried, steps: steps.length };
};

test("10. A park raises one `job.<name>.<reason>` alert with the guide's " +
  "numbered steps and the job's `rerun`, and no error text. Two keys " +
  "parked in one hour are two alerts.", ONE, async (t) => {
  const { Park, Refuse } = await base();
  const kind = "job.toy.unreachable";
  const action = "1. Run bin/nff jobs stuck and find the job. 2. Once " +
    "the service answers, run bin/nff jobs resume toy with its key, or " +
    "the rerun the alert names with --resume.";

  GUIDE[kind] = { means: "The toy job could not reach its service.", action };
  t.after(() => {
    delete GUIDE[kind];
  });

  const lines = capture(t);
  const w = await world([PAT, SAM]);
  const job = await toyJob();

  w.hooks["before:notify"] = () => {
    throw new Park("unreachable", { card: CARD });
  };

  const parked = await run(w, job);

  assert.deepEqual([parked.status, parked.reason], ["parked", "unreachable"]);
  assert.equal(recordOf(w).parked.step, "notify");
  assert.equal((await run(w, job, { now: at(HOUR / 2) })).status, "parked");

  const one = alertsOf(lines, w.box.sent, kind);

  assert.equal(one.logged.length, 1, "one alert, however often it is run");
  assert.equal(one.mailed.length, 1, "mailed to the farm once");

  const text = textOf(one.mailed[0]);

  assert.ok(text.includes("1. Run bin/nff jobs stuck"), "the guide's steps");
  for (const named of ["toy", KEY, "notify", CARD, rerunOf("toy")]) {
    assert.ok(text.includes(named), `the alert names ${named}`);
  }
  assert.doesNotMatch(text.replace(action, ""),
    /\b(?:lease|etag|lock|claim)/i, "nothing of the claim's workings");

  // Another key parked in the same hour is an alert of its own.
  await run(w, job, { input: inputOf(SAM), now: at(HOUR / 2) });
  assert.equal(alertsOf(lines, w.box.sent, kind).mailed.length, 2);

  // A job with no entry of its own gets the generic one for its reason,
  // and no alert carries error text.
  const bare = await toyJob({ name: "toy-bare", tries: 1 });

  w.hooks["before:notify"] = failing("the service is down");
  await run(w, bare, { input: inputOf(SAM) });

  const generic = alertsOf(lines, w.box.sent, "job.toy-bare.tries");
  const said = generic.mailed[0] ? textOf(generic.mailed[0]) : "";
  const verbs = [...said.matchAll(/bin\/nff jobs ([a-z]+)/g)].map((m) => m[1]);

  assert.ok(said, "the farm is told");
  assert.doesNotMatch(said, /no entry in the runbook/, "a guide entry");
  assert.match(said, /(?:^|[\s>])1[.)]\s+\S[\s\S]*(?:^|[\s>])2[.)]\s+\S/,
    "numbered steps");
  assert.ok(said.includes(rerunOf("toy-bare")), "and the job's rerun");
  assert.ok(verbs.some((v) => ["stuck", "resume", "drop"].includes(v)),
    "that use the jobs commands");
  for (const verb of verbs) {
    assert.ok(["stuck", "resume", "drop", "run", "history"].includes(verb),
      `bin/nff jobs ${verb} is a real command`);
  }
  for (const alert of [...generic.logged.map(JSON.stringify), said]) {
    assert.ok(!alert.includes("the service is down"), "no error text");
  }

  // Every kind of park, its guide followed as written, on a job with
  // `recall` and one without, ends with the job done. Each case parks
  // the job, and its fix is the farm's own work the guide asks for.
  const kinds = {
    unreachable: (v) => {
      v.hooks["before:notify"] = () => {
        if (v.down) throw new Park("unreachable");
      };
    },
    tries: (v) => {
      v.hooks["before:notify"] = () => {
        if (v.down) throw new Error("the service is down");
      };
    },
    "refused-late": (v) => {
      v.hooks["before:notify"] = () => {
        if (v.down) throw new Refuse("late");
      };
    },
    "recall-mismatch": null,
  };

  for (const recalls of [true, false]) {
    for (const [reason, setup] of Object.entries(kinds)) {
      if (reason === "recall-mismatch" && !recalls) continue;

      const name = recalls ? "toy-guided" : "toy-unguided";
      const v = await world([PAT, SAM]);
      const wrong = { on: true };
      const recall = async (stores, record) => (reason === "recall-mismatch"
        && wrong.on ? inputOf(SAM) : stores.customers.get(`toy/${record.key}`));
      const guided = await toyJob({ name, tries: reason === "tries" ? 1 : 3,
        ...(recalls ? { recall } : { recall: undefined }) });
      const where = `${name}, ${reason}`;

      v.down = true;
      if (setup) {
        setup(v);
      } else {
        v.hooks["before:notify"] = () => {
          if (v.down) throw new Error("the service is down");
        };
      }

      await run(v, guided).catch(() => null);
      if (!setup) await sweepOf(v, [guided])(at(30 * MINUTE));
      assert.equal(recordOf(v, PAT, name)?.parked?.reason, reason,
        `${where}: parked`);

      const [mailed] = alertsOf(lines, v.box.sent, `job.${name}.${reason}`)
        .mailed;

      assert.ok(mailed, `${where}: told`);
      v.down = false;
      wrong.on = false;

      const seen = await followed(v, guided, mailed.text || textOf(mailed),
        INPUT);

      assert.ok(seen.steps >= 2, `${where}: numbered steps`);
      assert.ok(seen.done, `${where}: the guide's steps finish the job ` +
        `(${seen.tried.join(", ")})`);
      assert.deepEqual(await v.stores.customers.get("toy/wallet"),
        { balance: 1_500, lines: [KEY] }, `${where}: charged once`);
    }
  }
});
