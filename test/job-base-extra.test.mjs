// The implementer's own tests of the resumable jobs base, for what the
// criteria tests (test/job-base.test.mjs, test/job-base-2.test.mjs) do
// not reach: the guide's generic entries, their commands and the
// runbook, a job's definition, start's state, a dropped detail and the
// alert's email key.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { jobsCommand } from "../bin/jobs.mjs";
import { confirmation } from "../bin/confirm.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { GUIDE } from "../netlify/functions/lib/alerts-guide.mjs";
import {
  Park, Refuse, claimJob, defineJob, resumeStalled, runJob,
} from "../netlify/functions/lib/job-base.mjs";
import { guideFor } from "../netlify/functions/lib/job-guide.mjs";
import { maskText, unmasked } from "../netlify/functions/lib/mask.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { capture } from "./merge-rerun-setup.mjs";

const root = new URL("../", import.meta.url);
const runbook = readFileSync(new URL("docs/monitoring.md", root), "utf8");
const nff = readFileSync(new URL("bin/nff", root), "utf8");
const REASONS = ["stuck", "tries", "refused-late", "recall-mismatch",
  "unknown-job"];
const NOW = new Date("2026-12-15T15:00:00.000Z");
const ENV = { MAIL_DRIVER: "log", DEV_NOTIFICATIONS_EMAIL: "dev@x.com" };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (ms) => () => new Date(NOW.getTime() + ms);
const times = (ms = 0) => ({ clock: at(ms), now: at(ms) });
const down = { fail: true };

const job = (over = {}) => defineJob({
  name: "extra", key: ({ id }) => id, rerun: "bin/nff extra redo <key>",
  recall: async (stores, record) => ({ id: record.key }),
  steps: [{ name: "call", outside: true, run: async () => {
    if (down.fail) throw new Error("the service is down");
  } }],
  ...over,
});

const mailbox = () => {
  const sent = [];

  return { sent, mail: async (message) => {
    sent.push(message);

    return { id: `m${sent.length}` };
  } };
};

describe("the guide's entries for a resumable job", () => {
  it("gives every reason its numbered entry, the last step a way out",
    () => {
      for (const reason of REASONS) {
        const entry = guideFor(`job.any-job.${reason}`);

        assert.ok(entry && entry.means, reason);
        assert.match(entry.action, /^1\. .* 2\. /, reason);
        assert.match(entry.action.split(/ \d\. /).at(-1), /jobs drop/, reason);
      }
      assert.equal(guideFor("job.extra.constructor"), undefined);
      assert.equal(guideFor("no.such_kind"), undefined);
    });

  it("names only commands bin/nff has, and both ways to run a job again",
    () => {
      for (const reason of REASONS) {
        const { action } = guideFor(`job.any-job.${reason}`);

        for (const [, verb] of action.matchAll(/bin\/nff jobs ([a-z]+)/g)) {
          assert.ok(nff.includes(`case "jobs ${verb}"`), `${reason}: ${verb}`);
        }
      }
      // A step that runs the job again names the rerun with --resume,
      // which gets out a job that resume cannot rebuild (The alert).
      for (const reason of REASONS) {
        const steps = guideFor(`job.any-job.${reason}`).action
          .split(/(?=\b\d\. )/);

        for (const step of steps.filter((s) => /jobs resume/.test(s))) {
          assert.match(step, /--resume/, reason);
        }
        assert.ok(steps.some((s) => /--resume/.test(s)), reason);
      }
    });

  it("is repeated word for word in the runbook, and only there", () => {
    const entries = [...runbook.matchAll(
      /^\*\*`job\.<name>\.([a-z-]+)`\.\*\* ([\s\S]+?)\n\n/gm)];

    assert.deepEqual(entries.map((m) => m[1]).sort(), [...REASONS].sort());
    for (const [, reason, text] of entries) {
      const { means, action } = guideFor(`job.any-job.${reason}`);

      assert.equal(text.replace(/`/g, "").replace(/\s+/g, " "),
        `${means} ${action}`, reason);
    }
  });
});

describe("each command the guide names, on a job of its reason", () => {
  // A job whose money moves before it finds it should not go on.
  const late = () => job({ steps: [
    { name: "pay", money: true, run: async () => {} },
    { name: "call", run: async () => {
      if (down.fail) throw new Refuse("late");
    } },
  ] });
  const lost = () => job({ recall: null });
  const wrong = () => job({ recall: async () => ({ id: "other" }) });
  // Each reason's job, and what its record shows once the jobs run an
  // hour on has looked at it.
  const standing = {
    stuck: [lost, "told"],
    tries: [() => job({ tries: 1 }), "tries"],
    "refused-late": [late, "refused-late"],
    "recall-mismatch": [wrong, "recall-mismatch"],
    "unknown-job": [() => job({ name: "extra-old" }), "told"],
  };
  const verbsOf = (reason) => [...guideFor(`job.extra.${reason}`).action
    .matchAll(/bin\/nff jobs ([a-z]+)/g)].map((m) => m[1]);
  const options = (ms, over = {}) => ({ ...times(ms), env: ENV,
    mail: mailbox().mail, out: () => {}, ...over });
  // The job as the site defines it once the farm has put the cause
  // right: the same, or the one that rebuilds its input.
  const fixed = (made) => (made.name === "extra" && made.recall ? job()
    : made);

  for (const [reason, [make, shows]] of Object.entries(standing)) {
    it(`works for ${reason}`, async () => {
      const stores = testStores();
      const made = make();
      const swept = reason === "unknown-job" ? [] : [made];

      down.fail = true;
      await runJob(stores, made, { id: "k1" }, options(0));
      await resumeStalled(stores, swept, options(2 * HOUR));
      down.fail = false;

      const record = stores.jobs.data.get(`job/${made.name}/k1`);

      assert.equal(record.parked?.reason || (record.toldAt && "told"), shows);
      for (const verb of verbsOf(reason)) {
        await jobsCommand(verb, verb === "stuck" ? [] : [made.name, "k1"],
          options(2 * HOUR, { stores, jobs: [fixed(made)] }))
          // Resume says when it cannot rebuild the input, and changes
          // nothing: the next step gets the farm out.
          .catch((error) => assert.match(error.message, /--resume/));
      }
      assert.deepEqual([...stores.jobs.data].filter(([key, left]) =>
        key.startsWith("job/") && !left.end), [], "the farm is out of it");
    });
  }
});

describe("masking for a job's records", () => {
  it("never finds a code in an address hash", () => {
    for (let i = 0; i < 2_000; i += 1) {
      const hash = addressHash(`someone.${i}@example.com`);

      assert.equal(unmasked(`credit/${hash}`), false, hash);
    }
  });

  it("masks every address and hides every code", () => {
    assert.equal(maskText("to pat.jobs@example.com and kim@farm.org"),
      "to pat**obs@exa*****com and ***@far**org");
    assert.equal(maskText("code ABCD EFGH JKMN PQRS sent"),
      "code [code] sent");
    assert.ok(!unmasked("2612-0001, NFF-2611-K3WM"));
  });
});

describe("a job's definition", () => {
  it("refuses a definition the base could not run", () => {
    const refused = {
      "a name not a word": { name: "Extra Job" },
      "no steps": { steps: [] },
      "a step twice": { steps: [{ name: "a" }, { name: "a" }] },
      "a key that is not a function": { key: "id" },
      "neither rerun nor abandon": { rerun: null },
      "a park with no guide entry": { parks: ["unheard-of"] },
      "a park the base itself makes": { parks: ["tries"] },
      "an abandon with no time": { abandon: { run: async () => {} } },
    };

    for (const [what, over] of Object.entries(refused)) {
      assert.throws(() => job(over), TypeError, what);
    }
  });

  it("rejects a call it cannot make before any write", async () => {
    const stores = testStores();
    const bad = {
      "an unknown runner": [job(), { ...times(), runner: "cron" }],
      "a clock that is a time": [job(), { clock: NOW }],
      "a job not made by defineJob": [{ ...job() }, times()],
    };

    for (const [what, [given, opts]] of Object.entries(bad)) {
      await assert.rejects(claimJob(stores, given, { id: "1" }, opts),
        TypeError, what);
    }
    assert.deepEqual([...stores.jobs.data.keys()], []);
  });

  it("is a TypeError where a reason that is not a word is thrown", () => {
    assert.throws(() => new Park("Not A Word"), TypeError);
  });
});

describe("what a run keeps", () => {
  it("never saves a start's state that holds an address", async () => {
    const stores = testStores();
    const leaky = job({ start: async () => ({ out: { who: "pat@x.org" } }) });
    const result = await runJob(stores, leaky, { id: "k2" },
      { ...times(), env: ENV });

    assert.deepEqual([result.status, result.step], ["failed", "start"]);
    assert.doesNotMatch(JSON.stringify([...stores.jobs.data]), /pat@x\.org/);
  });

  it("parks with its reason, the detail dropped and said so", async (t) => {
    const lines = capture(t);
    const stores = testStores();
    const box = mailbox();

    GUIDE["job.extra.held-up"] = { means: "Held up.",
      action: "1. Run bin/nff jobs stuck. 2. Run bin/nff jobs drop." };
    t.after(() => {
      delete GUIDE["job.extra.held-up"];
    });

    const parking = job({ parks: ["held-up"], steps: [{ name: "call",
      run: async () => {
        throw new Park("held-up", { note: "pat@x.org" });
      } }] });
    const result = await runJob(stores, parking, { id: "k3" },
      { ...times(), env: ENV, mail: box.mail });

    assert.deepEqual([result.status, result.reason], ["parked", "held-up"]);
    assert.equal(lines.filter((l) => l.includes("job.detail_dropped"))
      .length, 1);
    assert.doesNotMatch(lines.join("\n"), /pat@x\.org/, "no content logged");
    assert.equal(box.sent.length, 1);
  });
});

describe("a job's alert", () => {
  it("is its own email for each job parked in one sweep", async () => {
    const stores = testStores();
    const box = mailbox();
    const extra = job({ tries: 2 });

    down.fail = true;
    for (const id of ["1", "2"]) {
      await runJob(stores, extra, { id }, { ...times(), env: ENV,
        mail: box.mail });
    }
    await resumeStalled(stores, [extra], { ...times(MINUTE), env: ENV,
      mail: box.mail });

    const keys = box.sent.map((m) => m.idempotencyKey);

    assert.equal(keys.length, 2, "two alerts");
    assert.notEqual(keys[0], keys[1], "under two idempotency keys");
    for (const key of keys) {
      assert.match(key, /^alert-job\.extra\.tries-[0-9a-f]{16}-\d+$/);
    }
  });
});

describe("bin/nff jobs", () => {
  it("says so when nothing is unfinished", async () => {
    const said = [];

    await jobsCommand("stuck", [], { stores: testStores(), jobs: [],
      out: (line) => said.push(line), ...times() });
    assert.deepEqual(said, ["No unfinished jobs."]);
  });

  it("refuses a verb it does not have, and a missing key", async () => {
    const stores = testStores();

    await assert.rejects(jobsCommand("list", [], { stores }), /Usage/);
    await assert.rejects(jobsCommand("drop", ["extra"], { stores }), /Usage/);
  });

  // A job parked at its tries, and the command that resumes it.
  const parked = async () => {
    const stores = testStores();
    const extra = job({ tries: 1 });

    down.fail = true;
    await runJob(stores, extra, { id: "k4" }, { ...times(), env: ENV });

    return { stores, resume: (confirm) => jobsCommand("resume",
      ["extra", "k4"], { stores, jobs: [job({ tries: 3 })], confirm,
        out: () => {}, ...times(MINUTE), env: ENV, mail: mailbox().mail }) };
  };

  it("asks before a resume, and changes nothing when told no", async () => {
    const { stores, resume } = await parked();
    const before = JSON.stringify([...stores.jobs.data]);
    const asked = [];

    await resume(async (command) => asked.push(command) && false);
    assert.deepEqual(asked, [{ group: "jobs", action: "resume",
      rest: ["extra", "k4"] }]);
    assert.equal(JSON.stringify([...stores.jobs.data]), before);
  });

  it("clears the park and the tries in the resume's own claim", async () => {
    const { stores, resume } = await parked();

    await resume(async () => true);

    const record = stores.jobs.data.get("job/extra/k4");

    assert.deepEqual([record.parked, record.tries], [null, 1],
      "failed once more, counted afresh, and not parked");
  });

  it("asks for the job's key, on every context for a drop", () => {
    for (const action of ["resume", "drop"]) {
      const asked = confirmation({ group: "jobs", action,
        rest: ["extra", "key-1"] });

      assert.equal(asked.phrase, "key-1", action);
      assert.match(asked.does, /extra/, action);
      assert.equal(Boolean(asked.always), action === "drop", action);
    }
    assert.equal(confirmation({ group: "jobs", action: "stuck",
      rest: [] }), null);
  });
});
