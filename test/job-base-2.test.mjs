// Criteria tests for the shared base of resumable jobs: properties 11
// to 17 of the 28 that docs/resumable-jobs.md, "Testing", lists, one
// test each, named for it; 1 to 10 are test/job-base.test.mjs, 18 to
// 24 test/job-base-3.test.mjs and 25 to 28 test/job-base-4.test.mjs.
// Written from the doc, before the base
// was read, by an agent that did not write the base. What each test
// expects is the contract.

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { normalCode } from "../netlify/functions/lib/giftcard-records.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { ALPHABET } from "../netlify/functions/lib/passes.mjs";
import { interleaved, snapshot, watched } from "./job-kit.mjs";
import {
  base, masks, SECOND, MINUTE, HOUR, DAY, at, ENV, PAT, SAM, KIM,
  LEE, CODE, SHOWN, CARD, keyOf, KEY, PATH, inputOf, INPUT, ONE, live,
  world, toyJob, run, times, recordOf, endOf, failing, textOf, alertsOf,
  holdsNeither, CLEARING, sweepOf, commandOf, frozenAt, seeded, pick, word,
  takenBy,
} from "./job-toy.mjs";
import { capture } from "./merge-rerun-setup.mjs";

const ADDRESS_LOCAL = "abcdefghijkmnpqrstuvwxyz0123456789";
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

test("11. No record, log line or alert holds an address or a code in " +
  "any of the forms Masking lists, and `recordSafe` throws on each, " +
  "while an `addressHash` (those with alphabet runs between dashes " +
  "included), a UUID, a hex seed and an order id pass.", ONE, async (t) => {
  const { Park, recordSafe } = await base();
  const { maskText } = await masks();
  const random = seeded(11);

  // An address: around an @, a fullwidth one or a %40, any domain.
  const forms = {
    plain: (l, d) => `${l}@${d}`,
    uppercase: (l, d) => `${l}@${d}`.toUpperCase(),
    fullwidth: (l, d) => `${l}＠${d}`,
    encoded: (l, d) => `${l}%40${d}`,
    "encoded uppercase": (l, d) => `${l}%40${d}`.toUpperCase(),
    "in a URL": (l, d) => `https://shop.test/c?email=${l}%40${d}&n=1`,
    mailto: (l, d) => `mailto:${l}@${d}`,
    "in angle brackets": (l, d) => `Pat <${l}@${d}>`,
  };
  const domains = {
    dotted: () => `${word(random, 8, ADDRESS_LOCAL)}.com`,
    accented: () => `${word(random, 4, ADDRESS_LOCAL)}ä${
      word(random, 4, ADDRESS_LOCAL)}.com`,
    "non-Latin": () => `例え${word(random, 6, ADDRESS_LOCAL)}.jp`,
    "no dot": () => word(random, 9, ADDRESS_LOCAL),
  };

  for (const [shape, domainOf] of Object.entries(domains)) {
    for (const [name, form] of Object.entries(forms)) {
      for (let i = 0; i < 25; i += 1) {
        const local = `${word(random, 4, ADDRESS_LOCAL)}.${
          word(random, 4, ADDRESS_LOCAL)}`;
        const domain = domainOf();
        const text = `Resend refused ${form(local, domain)} today`;
        const out = maskText(text);
        const said = `${shape}, ${name}: ${text} -> ${out}`;

        assert.throws(() => recordSafe({ note: text }), `recordSafe: ${said}`);
        assert.notEqual(out, text, said);
        assert.ok(!out.toLowerCase().includes(local), `local: ${said}`);
        assert.ok(!out.toLowerCase().includes(domain), `domain: ${said}`);
      }
    }
  }

  // The address alone is masked, each part as `maskEmail` masks it, and
  // the text around it stays: after `mailto:` or `email=`, in a URL's
  // path and query, short local parts included.
  const exact = [
    ["mailto:jo@example.com", ["jo@example.com"]],
    ["email=pat@example.com&n=1", ["pat@example.com"]],
    ["https://shop.test/u/jo@example.com/orders?to=al.b@example.org&n=1",
      ["jo@example.com", "al.b@example.org"]],
    ["Pat <pat.jobs@example.com>, today", ["pat.jobs@example.com"]],
    ["(kim@localhost) said no", ["kim@localhost"]],
    ["FROM PAT.JOBS@EXAMPLE.COM TODAY", ["PAT.JOBS@EXAMPLE.COM"]],
  ];

  for (const [text, addresses] of exact) {
    const expected = addresses.reduce((done, address) =>
      done.replace(address, maskEmail(address)), text);

    assert.throws(() => recordSafe({ note: text }), `recordSafe: ${text}`);
    assert.equal(maskText(text), expected, text);
  }

  // A code: any case, bare or in four groups joined by spaces or
  // dashes, and after a separator.
  const SHAPE = new RegExp(`^[${ALPHABET}]{16}$`);
  const before = ["", "card_", "code ", "code:", "(", "/", "code="];
  const after = ["", ".", ")", "_x", " sent", "-"];

  for (let i = 0; i < 500; i += 1) {
    const code = word(random, 16, ALPHABET);
    const cased = [...code].map((c) => (random() < 0.5 ? c.toLowerCase()
      : c)).join("");
    const form = cased.match(/.{4}/g).join(pick(random, ["", " ", "-"]));
    const text = `${pick(random, before)}${form}${pick(random, after)}`;

    assert.equal(normalCode(form), code, `the site accepts ${form}`);
    assert.match(normalCode(form), SHAPE);
    assert.throws(() => recordSafe({ note: text }), `recordSafe: ${text}`);
    assert.ok(!normalCode(maskText(text)).includes(code),
      `maskText hides ${text}: ${maskText(text)}`);
  }

  // A shown code is a code wherever it sits, inside a 43-character run
  // of base64url characters included.
  for (let i = 0; i < 200; i += 1) {
    const code = word(random, 16, ALPHABET);
    const shown = code.match(/.{4}/g).join("-");
    const left = word(random, i % 22, B64);
    const right = word(random, 22 - (i % 22), B64);
    const hashed = [left, shown, right].filter(Boolean).join("-")
      .padEnd(43, "x");

    assert.throws(() => recordSafe({ key: hashed }), `recordSafe: ${hashed}`);
    assert.ok(!normalCode(maskText(hashed)).includes(code),
      `maskText hides ${hashed}: ${maskText(hashed)}`);
  }

  // What passes: hashes, UUIDs, hex seeds and an order id.
  const RUN_BETWEEN = new RegExp(
    `(?:^|[_-])[${ALPHABET}${ALPHABET.toLowerCase()}]{16}(?:[_-]|$)`);
  const hashes = Array.from({ length: 10_000 }, (_, i) =>
    addressHash(`person${i}.${word(random, 6, "abcdefgh")}@example.com`));
  const ids = [...hashes, "NFF-2611-K3WM",
    ...Array.from({ length: 1_000 }, () => randomUUID()),
    ...Array.from({ length: 1_000 }, () => randomBytes(32).toString("hex"))];

  assert.ok(hashes.some((h) => RUN_BETWEEN.test(h)),
    "some hashes hold alphabet runs between dashes");

  const tripped = ids.filter((id) => {
    try {
      recordSafe({ key: id, subject: { from: id } });

      return maskText(id) !== id;
    } catch {
      return true;
    }
  });

  assert.deepEqual(tripped, [], "no hash or id is taken for one");

  // A run: the error text, a park and a step's out that hold both.
  const lines = capture(t);
  const w = await world();
  const jobs = watched(w.stores.jobs);
  const stores = { ...w.stores, jobs };
  const job = await toyJob();

  w.hooks["before:hold"] = async () => {
    if (w.ran.hold === 1) throw new Error(`Resend refused ${PAT} ${SHOWN}`);
  };
  w.hooks["before:notify"] = () => {
    throw new Park("unreachable", { card: CARD, note: `${PAT} ${SHOWN}` });
  };
  await run(w, job, { stores });

  const errors = JSON.stringify(recordOf(w).errors);

  assert.ok(errors.includes(maskEmail(PAT)), errors);
  holdsNeither(errors, "the errors kept");
  await run(w, job, { stores, now: at(SECOND) });

  const leaky = await toyJob({ name: "toy-leak", steps: [
    { name: "hold", run: async () => ({ out: {
      who: encodeURIComponent(PAT), code: CODE.toLowerCase(),
    } }) },
  ] });

  await run(w, leaky, { stores }).catch(() => null);
  assert.ok(jobs.writes.length > 0);
  holdsNeither(jobs.writes.map((x) => JSON.stringify(x.value)).join("\n"),
    "a record");
  holdsNeither(snapshot({ jobs: w.stores.jobs }), "the jobs store");
  holdsNeither(lines.join("\n"), "the log");
  holdsNeither(w.box.sent.map(textOf).join("\n"), "an alert");
});

test("12. A step that changes `ctx.state` throws, and changes nothing.",
  ONE, async () => {
    const plan = { amount: 500, plan: { parts: [1, 2] } };
    const start = async () => ({ out: structuredClone(plan) });
    const changes = {
      "a field": (ctx) => {
        ctx.state.amount = 1;
      },
      "a nested one": (ctx) => {
        ctx.state.plan.parts.push(3);
      },
      "a new one": (ctx) => {
        ctx.state.who = PAT;
      },
      "the whole": (ctx) => {
        ctx.state = { who: PAT };
      },
    };

    for (const [name, change] of Object.entries(changes)) {
      const w = await world();
      const job = await toyJob({ start });
      const jobs = watched(w.stores.jobs);
      let thrown = null;

      w.hooks["before:hold"] = (ctx) => {
        try {
          change(ctx);
        } catch (error) {
          thrown = error;
        }
      };

      const result = await run(w, job, { stores: { ...w.stores, jobs } });

      assert.ok(thrown instanceof TypeError, `${name}: the change throws`);
      assert.equal(result.status, "done", name);
      assert.deepEqual(result.state, { ...plan, charged: true },
        `${name}: the state is as the outs made it`);
      holdsNeither(jobs.writes.map((x) => JSON.stringify(x.value)).join(""),
        `${name}: a record`);

      // Left to throw, it fails the step and writes nothing of it.
      const v = await world();

      v.hooks["before:hold"] = change;

      const failed = await run(v, await toyJob({ start }));

      assert.deepEqual([failed.status, failed.step], ["failed", "hold"], name);
      assert.deepEqual(recordOf(v).state, plan, `${name}: state unchanged`);
      holdsNeither(JSON.stringify(recordOf(v)), `${name}: the record`);
    }
  });

test("13. `hand` reaches the result and never the record.", ONE,
  async (t) => {
    const lines = capture(t);
    const w = await world();
    const job = await toyJob();
    const jobs = watched(w.stores.jobs);
    const stores = { ...w.stores, jobs };

    w.hooks["before:start"] = () => ({ hand: { session: "s-1" } });
    w.hooks["before:hold"] = () => ({ hand: { email: PAT, code: CODE } });

    const result = await run(w, job, { stores });

    assert.equal(result.status, "done");
    assert.deepEqual(result.hand, { session: "s-1", email: PAT, code: CODE },
      "every hand of the run, merged in order");
    holdsNeither(jobs.writes.map((x) => JSON.stringify(x.value)).join("\n"),
      "a record");
    holdsNeither(lines.join("\n"), "the log");
    holdsNeither(w.box.sent.map(textOf).join("\n"), "an alert");

    // A step skipped as done hands nothing.
    const v = await world([SAM]);

    v.hooks["before:hold"] = () => ({ hand: { email: SAM } });
    v.hooks["after:notify"] = async () => {
      if (v.ran.notify === 1) throw new Error("cut after the call");
    };
    await run(v, job, { input: inputOf(SAM) });

    const again = await run(v, job, { input: inputOf(SAM), now: at(SECOND) });

    assert.equal(again.status, "done");
    assert.equal(again.hand?.email, undefined, "nothing from a skipped step");
  });

test("14. Another subject refuses with reason `other`, nothing written, " +
  "whether or not the record's state is written, and `matches` false " +
  "does the same once it is.", ONE, async () => {
  const notifyDown = (w) => {
    w.hooks["before:notify"] = failing("the service is down");
  };
  const startDown = (w) => {
    w.hooks["before:start"] = failing("the ledger is down");
  };
  const cases = [
    ["another subject, state written", {}, notifyDown,
      inputOf(PAT, "market"), INPUT],
    ["another subject, state null", {}, startDown,
      inputOf(PAT, "market"), INPUT],
    ["matches false", {
      matches: (record, input) => record.state.amount === input.amount,
    }, notifyDown, { ...INPUT, amount: 700 }, INPUT],
  ];

  for (const [name, over, setup, other, fits] of cases) {
    const w = await world();
    const job = await toyJob(over);

    setup(w);
    await run(w, job);
    assert.equal(recordOf(w).state === null, name.endsWith("state null"),
      `${name}: the record as the case needs it`);

    const before = snapshot(w.stores);
    const ran = { ...w.ran };
    const refused = await run(w, job, { input: other, now: at(SECOND) });

    assert.deepEqual([refused.status, refused.reason], ["refused", "other"],
      name);
    assert.equal(snapshot(w.stores), before, `${name}: nothing written`);
    assert.deepEqual(w.ran, ran, `${name}: no step ran`);

    w.hooks = {};
    assert.equal((await run(w, job, { input: fits, now: at(2 * SECOND) }))
      .status, "done", `${name}: what fits carries on`);
  }
});

test("15. `adopt` runs while state is null, writes its marks and state " +
  "in one write, and `start` does not run.", ONE, async () => {
  const calls = [];
  const adopt = async ({ input }) => {
    calls.push(input.email);
    if (input.cut && calls.length === 1) throw new Error("cut in adopt");

    // A money step is marked started, never done (property 27).
    return input.legacy ? {
      out: { amount: 500, charged: true },
      started: ["charge", "notify"], done: ["hold"],
    } : null;
  };

  // On a fresh record, and on one cut before `adopt` wrote state.
  for (const cut of [false, true]) {
    calls.length = 0;

    const w = await world();
    const job = await toyJob({ adopt });
    const jobs = watched(w.stores.jobs);
    const input = { ...INPUT, legacy: true, cut };
    const stores = { ...w.stores, jobs };
    let result = await run(w, job, { input, stores });

    if (cut) {
      assert.equal(result.status, "failed", "the cut run");
      assert.equal(recordOf(w).state, null, "left with state null");
      result = await run(w, job, { input, stores, now: at(SECOND) });
    }

    const first = jobs.writes.find((x) => x.key === PATH && x.value?.state);
    const where = cut ? "after a cut" : "fresh";

    assert.equal(result.status, "done", where);
    assert.equal(calls.length, cut ? 2 : 1, `${where}: adopt ran`);
    assert.equal(w.started, 0, `${where}: start does not run`);
    assert.deepEqual(first?.value.state, { amount: 500, charged: true },
      `${where}: the state`);
    assert.ok(first.value.steps.hold?.doneAt, `${where}: step done, at once`);
    for (const name of ["charge", "notify"]) {
      assert.ok(first.value.steps[name]?.startedAt
        && !first.value.steps[name].doneAt, `${where}: ${name} started`);
      assert.deepEqual(w.again[name], [true], `${where}: ${name} again`);
    }
    assert.deepEqual(w.ran, { hold: 0, charge: 1, notify: 1 }, where);
  }

  // `null`: nothing to take on, and `start` runs.
  const v = await world();

  assert.equal((await run(v, await toyJob({ adopt }))).status, "done");
  assert.equal(v.started, 1);
  assert.deepEqual(v.ran, { hold: 1, charge: 1, notify: 1 });
});

test("16. An end mark reads as gone, and a claim swaps a fresh record " +
  "over it at once. The sweep clears an hour-old mark through " +
  "`clearing`, a claim within `CLEARING_MS` of that is `busy`, a delete " +
  "that lands late removes only the mark, and a `clearing` mark older " +
  "than `CLEARING_MS` is swapped over.", ONE, async () => {
  const { readJob, resumeStalled } = await base();
  const w = await world([PAT, SAM, KIM]);
  const job = await toyJob();
  const jobs = watched(w.stores.jobs);
  const said = [];

  // A run never deletes: done, its record keeps the end mark.
  assert.equal((await run(w, job, { stores: { ...w.stores, jobs } })).status,
    "done");
  assert.deepEqual(jobs.writes.filter((x) => x.method === "delete"), [],
    "a run never deletes");
  assert.equal(endOf(w), "done", "the end mark");
  assert.equal(await readJob(w.stores, "toy", KEY), null, "readJob: gone");
  await commandOf(w, [job], { out: (line) => said.push(String(line)) })(
    "stuck", []);
  assert.ok(!said.join("\n").includes(KEY), "jobs stuck skips it");

  // A claim swaps a fresh record over it at once.
  w.sent.clear();
  assert.equal((await run(w, job, { now: at(SECOND) })).status, "done",
    "at once, never busy");
  assert.equal(recordOf(w).createdAt, at(SECOND).toISOString(),
    "a fresh record");
  assert.equal(w.ran.hold, 2);

  // The sweep, an hour on: `clearing`, then a delete that lands late,
  // after a claim that came between.
  const sam = `job/toy/${keyOf(SAM)}`;
  const sweepAt = at(61 * MINUTE);
  let between = null;

  await run(w, job, { input: inputOf(SAM) });
  await sweepOf(w, [job])(at(30 * MINUTE));
  assert.equal(endOf(w, SAM), "done", "kept within the hour");

  const late = interleaved(w.stores.jobs,
    (method, key) => method === "delete" && key === sam,
    async () => {
      between = {
        mark: w.stores.jobs.data.get(sam)?.clearing ?? null,
        claim: await run(w, job, { input: inputOf(SAM),
          now: at(30 * SECOND, sweepAt) }),
      };
    });

  await resumeStalled({ ...w.stores, jobs: late }, [job],
    { ...times(sweepAt), by: "jobs", env: ENV, mail: w.box.mail });
  assert.ok(between, "the sweep deleted the record");
  assert.ok(between.mark, "behind a clearing mark");
  assert.equal(between.claim.status, "busy", "a claim within it is busy");
  assert.ok(!w.stores.jobs.data.has(sam), "the late delete took the mark");
  w.sent.clear();
  assert.equal((await run(w, job, { input: inputOf(SAM),
    now: at(2 * MINUTE, sweepAt) })).status, "done", "then a fresh job");

  // A delete that never lands: `busy` until the mark's time plus
  // CLEARING_MS, then swapped over.
  const kim = `job/toy/${keyOf(KIM)}`;

  await run(w, job, { input: inputOf(KIM) });
  await resumeStalled(frozenAt(w, kim, ["delete"]), [job],
    { ...times(sweepAt), by: "jobs", env: ENV, mail: w.box.mail });

  const clearing = w.stores.jobs.data.get(kim)?.clearing;

  assert.ok(clearing, "the clearing mark stays");

  // A `clearing` mark reads as gone to every reader but a claim: no
  // such job to resume or drop, and nothing written. So does the mark
  // alone, with no end mark beside it.
  const readers = { ...times(at(10 * SECOND, sweepAt)) };
  const readsAsGone = async (form) => {
    const marked = snapshot(w.stores);
    const heard = { stuck: [], resume: [], drop: [] };

    assert.equal(await readJob(w.stores, "toy", keyOf(KIM)), null,
      `${form}: readJob reads it as gone`);
    for (const [action, rest] of [["stuck", []],
      ["resume", ["toy", keyOf(KIM)]], ["drop", ["toy", keyOf(KIM)]]]) {
      await commandOf(w, [job], { ...readers,
        out: (line) => heard[action].push(String(line)) })(action, rest)
        .catch(() => null);
      assert.equal(snapshot(w.stores), marked, `${form}, ${action}: no write`);
    }
    assert.ok(!heard.stuck.join("\n").includes(keyOf(KIM)),
      `${form}: jobs stuck skips it`);
  };
  const swept = w.stores.jobs.data.get(kim);

  await readsAsGone("as swept");
  w.stores.jobs.data.set(kim, { ...swept, end: null });
  await readsAsGone("the mark alone");
  w.stores.jobs.data.set(kim, swept);

  const busy = await run(w, job, { input: inputOf(KIM),
    now: at(30 * SECOND, sweepAt) });

  assert.equal(busy.status, "busy");
  assert.equal(Date.parse(busy.until), Date.parse(clearing) + CLEARING,
    "until its time plus CLEARING_MS");
  w.sent.clear();
  assert.equal((await run(w, job, { input: inputOf(KIM),
    now: new Date(Date.parse(clearing) + CLEARING + SECOND) })).status,
  "done", "older than CLEARING_MS: swapped over");
  assert.deepEqual(w.box.sent, [], "nothing alerted");
});

test("17. `resumeStalled` resumes by `recall`, parks a mismatched recall, " +
  "counts a throwing one, tells an unknown job once, claims and writes " +
  "`ending` before an abandon and never tells it stuck, tells a job " +
  "with no input once, skips a live one and keeps to its budget by " +
  "`clock`.", ONE, async (t) => {
  const { Park, claimJob, readJob, resumeStalled } = await base();

  await t.test("resumes, abandons, tells, skips", async (tt) => {
    const lines = capture(tt);
    const w = await world([PAT, SAM, KIM, LEE]);
    const toy = await toyJob();
    const lost = await toyJob({ name: "toy-lost", recall: undefined,
      stuckAfter: HOUR });
    const fenced = [];
    const gone = await toyJob({ name: "toy-gone", recall: undefined,
      abandon: { after: DAY, run: async ({ record }) => {
        const stored = live.w.stores.jobs.data.get(
          `job/toy-gone/${record.key}`);

        fenced.push([stored?.ending?.by ?? null, stored?.claim?.by ?? null]);
        live.w.abandoned += 1;
      } } });
    const later = at(2 * DAY);
    const sweep = sweepOf(w, [toy, lost, gone]);

    w.hooks["before:notify"] = ({ input }) => {
      if (input.email === KIM) throw new Park("unreachable");
      if (w.down) throw new Error("the service is down");
    };
    // The jobs to abandon fail before any money step starts: one that
    // started a money step is parked instead (property 29).
    w.hooks["before:hold"] = ({ record }) => {
      if (w.down && record.name === "toy-gone") {
        throw new Error("the ledger is down");
      }
    };
    w.down = true;
    await run(w, toy);
    await run(w, lost, { input: inputOf(SAM) });
    await run(w, gone, { input: inputOf(LEE) });
    await run(w, gone, { input: inputOf(SAM) });
    await run(w, toy, { input: inputOf(KIM) });
    w.down = false;

    const written = recordOf(w, SAM, "toy-lost").updatedAt;

    await sweep(at(2 * HOUR));
    assert.equal(endOf(w), "done", "resumed by recall, to its end");
    assert.ok([...w.sent.values()].includes(keyOf(PAT)));
    assert.ok(recordOf(w, SAM, "toy-lost").toldAt, "no input: told");
    assert.equal(recordOf(w, SAM, "toy-lost").updatedAt, written,
      "telling leaves its last write's time");
    assert.equal(w.abandoned, 0, "nothing abandoned before it is due");

    // Live claims, taken a moment before the next sweep: one new, and
    // one on a record that would be abandoned were it not live.
    for (const [job, email] of [[toy, LEE], [gone, SAM]]) {
      await claimJob(w.stores, job, inputOf(email),
        { ...times(at(-SECOND, later)), by: "farm", runner: "cli" });
    }

    const held = JSON.stringify([recordOf(w, LEE),
      recordOf(w, SAM, "toy-gone")]);
    const parked = JSON.stringify(recordOf(w, KIM));

    await sweep(later);
    assert.equal(w.abandoned, 1, "the due one is abandoned");
    assert.deepEqual(fenced, [["abandon", "jobs"]],
      "claimed, with `ending` written before it");
    assert.equal(await readJob(w.stores, "toy-gone", keyOf(LEE)), null,
      "and its record ends");
    assert.equal(JSON.stringify([recordOf(w, LEE),
      recordOf(w, SAM, "toy-gone")]), held, "live: untouched");
    assert.equal(JSON.stringify(recordOf(w, KIM)), parked, "parked: skipped");
    await sweep(at(2 * HOUR, later));
    assert.equal(w.abandoned, 2, "the live one, once its claim ran out");
    assert.equal(alertsOf(lines, w.box.sent, "job.toy-lost.stuck").mailed
      .length, 1, "told once");
    assert.equal(alertsOf(lines, w.box.sent, "job.toy-gone.stuck").mailed
      .length, 0, "a job with `abandon` is never told stuck");
  });

  await t.test("parks a mismatched recall", async (tt) => {
    const lines = capture(tt);
    // Another key's input (a recall bug), and another subject's.
    const cases = [["toy-key", () => inputOf(SAM)],
      ["toy-subject", () => inputOf(PAT, "market")]];

    for (const [name, recalled] of cases) {
      const w = await world([PAT, SAM]);
      const job = await toyJob({ name, recall: async () => recalled() });

      w.hooks["before:notify"] = () => {
        if (w.down) throw new Error("the service is down");
      };
      w.down = true;
      await run(w, job);
      w.down = false;

      const ran = { ...w.ran };

      await sweepOf(w, [job])(at(30 * MINUTE));
      await sweepOf(w, [job])(at(45 * MINUTE));
      assert.deepEqual(w.ran, ran, `${name}: no step runs`);
      assert.equal(recordOf(w, SAM, name), null, `${name}: no other job`);
      assert.equal(recordOf(w, PAT, name)?.parked?.reason, "recall-mismatch");
      assert.equal(alertsOf(lines, w.box.sent, `job.${name}.recall-mismatch`)
        .mailed.length, 1, `${name}: told once`);
    }
  });

  await t.test("counts a throwing recall", async (tt) => {
    const lines = capture(tt);
    const w = await world();
    const job = await toyJob({ tries: 4, recall: async () => {
      throw new Error("the ledger is unreadable");
    } });

    w.hooks["before:notify"] = failing("the service is down");
    await run(w, job);

    const reports = [];

    for (let n = 1; n <= 5; n += 1) {
      reports.push(await sweepOf(w, [job])(at(n * 10 * MINUTE)));
    }
    assert.equal(recordOf(w).tries, 4, "each sweep counted a try");
    assert.equal(recordOf(w).errors.at(-1).step, "recall");
    assert.equal(recordOf(w).parked?.reason, "tries");
    assert.equal(alertsOf(lines, w.box.sent, "job.toy.tries").mailed.length,
      1, "told once");
    assert.deepEqual(reports.at(-1).errors, [], "and the sweeps stop");
    assert.equal(w.ran.notify, 1, "no step ran");
  });

  // Telling takes no claim: the sweep swaps `toldAt` in on the etag it
  // read, so a job a run claims meanwhile is not told.
  await t.test("tells none a run has just claimed", async (tt) => {
    const lines = capture(tt);
    const w = await world();
    const lost = await toyJob({ name: "toy-lost", recall: undefined,
      stuckAfter: HOUR });
    const path = `job/toy-lost/${KEY}`;
    let theirs = null;

    w.hooks["before:notify"] = failing("the service is down");
    await run(w, lost);

    const claiming = interleaved(w.stores.jobs, (method, key) =>
      key === path, async () => {
      theirs = await takenBy(w.stores.jobs, path);
    });

    await resumeStalled({ ...w.stores, jobs: claiming }, [lost],
      { ...times(at(90 * MINUTE)), by: "jobs", env: ENV, mail: w.box.mail });
    assert.ok(theirs, "a run claimed it between the sweep's read and tell");
    assert.deepEqual(recordOf(w, PAT, "toy-lost"), theirs,
      "the run's claim stays");
    assert.equal(alertsOf(lines, w.box.sent, "job.toy-lost.stuck").mailed
      .length, 0, "nothing told");
  });

  await t.test("tells an unknown job once", async (tt) => {
    const lines = capture(tt);
    const w = await world();
    const old = await toyJob({ name: "toy-old" });
    const toy = await toyJob();

    w.hooks["before:notify"] = failing("the service is down");
    await run(w, old);

    const written = recordOf(w, PAT, "toy-old").updatedAt;
    const first = await sweepOf(w, [toy])(at(2 * HOUR));

    await sweepOf(w, [toy])(at(4 * HOUR));
    assert.ok(first.unknown.some((u) => JSON.stringify(u).includes("toy-old")
      && JSON.stringify(u).includes(KEY)), "reported as unknown");
    assert.ok(recordOf(w, PAT, "toy-old").toldAt, "toldAt set");
    assert.equal(recordOf(w, PAT, "toy-old").updatedAt, written,
      "telling leaves its last write's time");

    const told = alertsOf(lines, w.box.sent, "job.toy-old.unknown-job");

    assert.equal(told.logged.length, 1, "logged once");
    assert.equal(told.mailed.length, 1, "told once");
  });

  await t.test("keeps to its budget by clock", async () => {
    const emails = [PAT, SAM, KIM, LEE];
    const w = await world(emails);
    const toy = await toyJob();
    const time = { t: at(HOUR).getTime() };
    const clock = () => new Date(time.t);

    w.hooks["before:notify"] = failing("the service is down");
    for (const email of emails) await run(w, toy, { input: inputOf(email) });
    // Each resumed job takes four seconds of the clock.
    w.hooks["before:notify"] = () => {
      time.t += 4 * SECOND;
    };

    const left = () => emails.filter((email) => !endOf(w, email));
    const sweep = sweepOf(w, [toy], { clock });
    const report = await sweep(at(HOUR));

    assert.equal(left().length, 1, "no job started after 10 s");
    assert.equal(report.left, 1);
    time.t += 15 * MINUTE;
    await sweep(at(HOUR + 15 * MINUTE));
    assert.equal(left().length, 0, "the next run takes the rest");
  });
});
