// The implementer's own tests for bin/promote-release.mjs (#902), for
// what the criteria tests in promote-release-branch.test.mjs do not
// reach: a merge deep in the range, the kinds of staging activity, a
// deletion that fails after main has moved, a local branch that holds
// something else, and the lines that record the move and the cleanup.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { promote } from "../bin/promote.mjs";
import {
  Refusal, closeRelease, heldOnStaging, linearRelease, logMove,
} from "../bin/promote-release.mjs";
import { flush } from "../netlify/functions/lib/log.mjs";
import { ciAnswer, without } from "./promote-world.mjs";

const RELEASE = "release/spring";
const HEAD = "a1".repeat(20);
const MAIN = "b2".repeat(20);
const OTHER = "c3".repeat(20);

// Git as a table of answers by subcommand; a function answer may throw.
// Every call is kept in `calls`.
const gitOf = (answers = {}) => {
  const calls = [];
  const sh = async (args) => {
    calls.push(args);

    const got = answers[args[0]];

    return typeof got === "function" ? got(args) : got ?? "";
  };

  return { sh, calls };
};
const fail = (said = "exit 1") => () => {
  throw new Error(said);
};

// The lines logged since the last flush, as the store would get them.
const logged = async () => {
  const sent = [];

  await flush({
    env: { AXIOM_TOKEN: "t", AXIOM_DATASET: "d" },
    fetchImpl: async (url, init) => {
      sent.push(...JSON.parse(init.body));

      return { ok: true };
    },
  });

  return sent.map((l) => ({ ...l, ...l.data }));
};

const stagingMove = (type, after, ref = "refs/heads/staging") => ({
  "activity_type": type, ref, after, timestamp: "2026-12-01T10:00:00Z",
});

describe("bin/promote-release.mjs", () => {
  it("refuses a merge commit anywhere between main and the head",
    async () => {
      const { sh } = gitOf({
        "rev-list": `${HEAD} ${OTHER}\n${OTHER} ${MAIN} ${"d4".repeat(20)}`,
      });

      await assert.rejects(linearRelease(sh, {
        release: RELEASE, head: HEAD, main: MAIN,
      }), (e) => e instanceof Refusal
        && e.message.includes(`holds the merge commit ${OTHER}`));
    });

  it("reads every page of staging's activity, and counts only a push or "
    + "force-push of staging to the head", async () => {
    const asked = [];
    const answering = (activity) => async (path, opts) => {
      asked.push({ path, opts });

      return activity;
    };
    const ask = (activity) => heldOnStaging(answering(activity),
      { repo: "o/r", release: RELEASE, head: HEAD });

    await ask([stagingMove("push", OTHER), stagingMove("force_push", HEAD)]);
    assert.match(asked[0].path, /activity\?ref=refs\/heads\/staging&/);
    assert.equal(asked[0].opts.all, true);
    for (const activity of [
      [stagingMove("branch_creation", HEAD)],
      [stagingMove("push", HEAD, "refs/heads/next")],
    ]) {
      await assert.rejects(ask(activity), /staging never stood at/);
    }
  });

  it("prints a refusal as its own sentence", () => {
    assert.equal(String(new Refusal("Refused: no.")), "Refused: no.");
  });

  it("says, never throws, when the branch cannot be deleted", async () => {
    const lines = [];
    const { sh } = gitOf({
      push: fail("remote: HTTP 500"), "rev-parse": HEAD, branch: fail(),
    });
    const done = await closeRelease(sh, {
      release: RELEASE, head: HEAD, out: (l) => lines.push(l),
    });

    assert.deepEqual(done, { remote: false, local: false });
    assert.ok(lines.some((l) => l.startsWith(`Could not delete ${RELEASE} `
      + "on origin (remote: HTTP 500)")), lines.join("\n"));
    assert.ok(lines.some((l) => l.includes("git branch -D")));
    assert.deepEqual((await logged())
      .filter((l) => l.event === "promote.release_deleted"), [],
    "nothing deleted, nothing logged");
  });

  it("keeps a local branch that is not at the released commit",
    async () => {
      const lines = [];
      const { sh, calls } = gitOf({ "rev-parse": OTHER });

      await closeRelease(sh, {
        release: RELEASE, head: HEAD, out: (l) => lines.push(l),
      });

      assert.ok(!calls.some((a) => a[0] === "branch"));
      assert.ok(lines.some((l) => l.startsWith(`Kept the local ${RELEASE}`)));
      await logged();
    });

  it("deletes nothing locally when there is no local branch", async () => {
    const { sh, calls } = gitOf({ "rev-parse": fail() });

    const done = await closeRelease(sh, {
      release: RELEASE, head: HEAD, out: () => {},
    });

    assert.deepEqual(done, { remote: true, local: false });
    assert.ok(!calls.some((a) => a[0] === "branch"));
    await logged();
  });

  it("logs the move with the release branch's name and head, and then "
    + "what was deleted", async () => {
    await logged();
    logMove({ release: RELEASE, head: HEAD, before: MAIN });
    await closeRelease(gitOf({ "rev-parse": HEAD }).sh, {
      release: RELEASE, head: HEAD, out: () => {},
    });

    const [move, cleanup, ...more] = await logged();

    assert.deepEqual(more, []);
    assert.deepEqual(
      ["event", "by", "target", "before", "after", "release", "releaseHead"]
        .map((k) => move[k]),
      ["promote.release", "cli", "main", MAIN, HEAD, RELEASE, HEAD]);
    assert.deepEqual([cleanup.event, cleanup.release, cleanup.releaseHead,
      cleanup.deleted], ["promote.release_deleted", RELEASE, HEAD,
      { remote: true, local: true }]);
  });
});

// A whole promotion where origin's release branch is at HEAD and the
// local one at OTHER: what is promoted and deleted is origin's.
const E2E = JSON.parse(readFileSync(
  new URL("fixtures/github/e2e-staging-runs.json", import.meta.url), "utf8"));
// Every required check green, from its workflow's own run (#1056).
const GREEN = without();

const githubAt = (head) => [
  [/check-runs/, () => ({ "check_runs": GREEN })],
  [/\/pulls\?/, () => [{
    number: 4, state: "open", draft: false, labels: [{ name: "LGTM" }],
    head: { sha: head, ref: RELEASE, repo: {
      "full_name": "north-foster-farm/north-foster-farm" } },
  }]],
  [/\/timeline/, () => [{ event: "labeled", label: { name: "LGTM" },
    "created_at": "2026-12-02T10:00:00Z", actor: { type: "User" } }]],
  [/activity\?ref=refs\/heads\/staging/, () => [stagingMove("push", head)]],
  [/activity\?ref=refs\/heads\/release/, () => [{
    "activity_type": "branch_creation", ref: `refs/heads/${RELEASE}`,
    after: head, timestamp: "2026-12-01T12:00:00Z" }]],
  [/workflows\/e2e-staging\.yml\/runs/, () => ({ "workflow_runs": E2E.runs
    .workflow_runs.map((r) => ({ ...r, "head_sha": head })) })],
  [/runs\/(\d+)\/jobs/, (m) => E2E.jobs[m[1]]],
];

const deletes = (args) => args[0] === "push" && args.includes("--delete");

// Runs the promotion with `ship` as the log's send. `onDelete` is told
// when the remote deletion is asked for. -> { calls, lines }.
const promoteFromOrigin = async ({ ship, onDelete = () => {} } = {}) => {
  const lines = [];
  const refs = { [`origin/${RELEASE}`]: HEAD, "origin/main": MAIN,
    [`refs/heads/${RELEASE}`]: OTHER };
  const git = gitOf({
    "rev-parse": (args) => refs[args.at(-1)] ?? "",
    "rev-list": `${HEAD} ${MAIN}`,
  });
  const sh = (args) => {
    if (deletes(args)) onDelete();

    return git.sh(args);
  };
  const routes = githubAt(HEAD);
  const api = async (path) => {
    const ci = ciAnswer(path);

    if (ci) return ci;
    for (const [pattern, answer] of routes) {
      const m = path.match(pattern);

      if (m) return answer(m);
    }
    throw new Error(`no answer for ${path}`);
  };
  const show = async (sha, path, list) => {
    if (list) return "";

    return path === "security/exceptions.json" ? "[]" : "{}";
  };

  await promote("main", { out: (l) => lines.push(l), release: RELEASE },
    { sh, api, show, ship, audit: async () => ({ vulnerabilities: {} }) });
  await logged();

  return { calls: git.calls, lines };
};

describe("promote main release/<name>, end to end", () => {
  it("sends the log, and waits for it, before the branch is deleted",
    async () => {
      const order = [];
      const ship = async () => {
        order.push("send asked");
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
        order.push("send settled");

        return 1;
      };

      await promoteFromOrigin({ ship, onDelete: () => order.push("delete") });
      assert.deepEqual(order, ["send asked", "send settled", "delete"]);
    });

  it("says a failed send and still deletes the branch", async () => {
    const ship = async () => {
      throw new Error("HTTP 503");
    };
    const { calls, lines } = await promoteFromOrigin({ ship });

    assert.ok(lines.some((l) => l.startsWith("Could not send the log of "
      + "this move to the log store (HTTP 503)")), lines.join("\n"));
    assert.ok(lines.includes(`main is now at ${HEAD}.`));
    assert.ok(calls.some(deletes), "the deletion still runs");
  });

  it("promotes and deletes origin's branch, and keeps the local one",
    async () => {
      const { calls, lines } = await promoteFromOrigin();
      const pushes = calls.filter((a) => a[0] === "push");

      assert.deepEqual(pushes[0], ["push", "origin",
        `${HEAD}:refs/heads/main`]);
      assert.ok(pushes[1].includes(`--force-with-lease=refs/heads/${
        RELEASE}:${HEAD}`), JSON.stringify(pushes[1]));
      assert.ok(!calls.some((a) => a[0] === "branch"), "local kept");
      assert.ok(lines.includes(`Kept the local ${RELEASE}: it is at ${
        OTHER}, not ${HEAD}.`), lines.join("\n"));
      await logged();
    });
});
