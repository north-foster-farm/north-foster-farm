// The implementer's own tests of rebase-staging's record owner (#1049,
// Release tools: check gate by app and latest run, hotfix's spare
// branch, window timeouts): when a record counts as in use by the run
// one that wrote it, which the criteria tests reach only within one
// process. Additions only (2026-12-15).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, it } from "node:test";

import { holding, inUse } from "../bin/rebase-staging/common.mjs";

// The number of a process that has ended.
const endedPid = async () => {
  const child = spawn(process.execPath, ["-e", ""]);

  await once(child, "exit");

  return child.pid;
};

describe("a record's owner (#1049)", () => {
  it("is no run's with no owner or a bad one", () => {
    assert.equal(inUse({}), false);
    assert.equal(inUse({ owner: { pid: "1" } }), false);
    assert.equal(inUse({ owner: { pid: -3 } }), false);
  });

  it("is in use while its run in this process is under way", async () => {
    let record;

    await holding(async (owner) => {
      record = { owner };
      assert.equal(inUse(record), true, "while it runs");
    });
    assert.equal(inUse(record), false, "once it ends");
  });

  it("is in use while another process that wrote it lives", async () => {
    assert.equal(inUse({ owner: { pid: process.ppid } }), true);
    assert.equal(inUse({ owner: { pid: await endedPid() } }), false);
  });
});
