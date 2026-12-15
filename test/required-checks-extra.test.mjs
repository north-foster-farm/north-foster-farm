// The implementer's own tests of the check gate and the record's owner
// (#1056, Release tools: a workflow's token can forge the gate, and
// dead ends after a timeout): that WORKFLOW_OF matches the workflow
// files as they are, so a renamed or moved job fails here before it
// stops every landing, how few calls the gate makes for one commit,
// and when a live process is the one a record names. Additions only
// (2026-12-15).

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";

import { REQUIRED_CHECKS } from "../bin/promote.mjs";
import { REQUIRED } from "../bin/hotfix.mjs";
import { inUse } from "../bin/rebase-staging/common.mjs";
import { WORKFLOW_OF, countedRuns } from "../bin/required-checks.mjs";
import { SHA, WORKFLOWS, world } from "./promote-world.mjs";

const DIR = new URL("../.github/workflows/", import.meta.url);
const JOB = /^ {2}([\w-]+):\s*$/;
const NAME = /^ {4}name:\s*["']?([^"'#]+?)["']?\s*$/;

// The check name of each job in a workflow file: its name, or its key.
const jobNames = (text) => {
  const names = [];
  let inJobs = false;

  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) inJobs = /^jobs:/.test(line);

    const key = inJobs && JOB.exec(line);
    const named = inJobs && NAME.exec(line);

    if (key) names.push(key[1]);
    if (named && names.length) names[names.length - 1] = named[1];
  }

  return names;
};

const FILES = Object.fromEntries(readdirSync(DIR)
  .filter((file) => /\.ya?ml$/.test(file))
  .map((file) => [file, jobNames(readFileSync(new URL(file, DIR), "utf8"))]));
const GATED = [...new Set([...Object.values(REQUIRED_CHECKS).flat(),
  ...REQUIRED])];

describe("WORKFLOW_OF (#1056)", () => {
  it("names a file that defines each check as a job", () => {
    for (const [check, file] of Object.entries(WORKFLOW_OF)) {
      assert.ok(FILES[file], `${file} is in .github/workflows/`);
      assert.ok(FILES[file].includes(check), `${file} defines ${check}`);
    }
  });

  it("holds every check a gate requires, defined in that file alone",
    () => {
      for (const check of GATED) {
        assert.ok(WORKFLOW_OF[check], `${check} is in WORKFLOW_OF`);
        assert.deepEqual(Object.keys(FILES)
          .filter((file) => FILES[file].includes(check)), [WORKFLOW_OF[check]],
        `only ${WORKFLOW_OF[check]} defines ${check}`);
      }
    });
});

describe("the gate's calls (#1056)", () => {
  it("reads a commit's check runs and workflow runs once each, and jobs "
    + "only of the runs of the files that define the checks", async () => {
    const w = world();
    const paths = [];
    const api = (path, options) => {
      paths.push(path);

      return w.deps.api(path, options);
    };
    const names = REQUIRED_CHECKS.staging;
    const files = new Set(names
      .map((name) => `.github/workflows/${WORKFLOW_OF[name]}`));
    const runs = WORKFLOWS.workflow_runs.filter((r) => files.has(r.path));

    assert.equal((await countedRuns(api, SHA, names)).length, names.length);
    assert.equal(paths.filter((p) => p.includes("/check-runs")).length, 1);
    assert.equal(paths.filter((p) => /\/actions\/runs\?/.test(p)).length, 1);
    assert.deepEqual(paths.map((p) => /runs\/(\d+)\/jobs/.exec(p)?.[1])
      .filter(Boolean).map(Number).sort(), runs.map((r) => r.id).sort());
    assert.equal(paths.length, 2 + runs.length);
  });
});

const ps = (pid, field) => execFileSync("ps", ["-o", `${field}=`, "-p",
  String(pid)], {
  encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
}).trim();

describe("a record's owner (#1056)", () => {
  it("is a live process only with its start time and command line",
    async () => {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, "
        + "60000)"]);

      try {
        const owner = {
          pid: child.pid, token: "t", started: ps(child.pid, "lstart"),
          command: ps(child.pid, "args"),
        };

        assert.equal(inUse({ owner }), true, "the process it names");
        assert.equal(inUse({ owner: { ...owner, command: "other" } }), false,
          "another program");
        assert.equal(inUse({ owner: { ...owner, started: "then" } }), false,
          "another start");
        assert.equal(inUse({ owner: { pid: child.pid, token: "t" } }), true,
          "a record of the older code, which names only the number");
      } finally {
        child.kill();
        await once(child, "exit");
      }
    });
});
