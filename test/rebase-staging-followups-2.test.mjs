// The criteria tests of #1056's record items (Release tools: a
// workflow's token can forge the gate, and dead ends after a timeout),
// criteria 5 and 6, written from them before any implementation
// (2026-12-15). The implementer may change how a test runs, never what
// it expects (~/.claude/CLAUDE.md, "Tests and implementation come from
// different agents"). The harness is test/hotfix-world.mjs, with
// test/rebase-staging-world.mjs.
//
// Criterion 6 keeps whatever the record names its process by, as the
// first run wrote it, and changes only that: the number made the
// parent's, a live process that is not this run (the test runner), or
// the number kept as this process's and every other field of it made
// different (a time a day later, any other text another), so the
// process it names is alive and is not the one that wrote it.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";

import { readRecord, recordPath } from "../bin/rebase-staging/common.mjs";
import { PLAIN, head, ok, refs, refused } from "./hotfix-world.mjs";
import { go, mainMoved } from "./rebase-staging-world.mjs";

const KEPT_NEXT = "rebase-staging/next";
const DAY = 86_400_000;

// Run one done. -> { t, file, record }.
const ranOnce = async () => {
  const t = await mainMoved(PLAIN);
  const file = await recordPath(t.w);

  ok(await go(t), "run one");

  return { t, file, record: readRecord(file) };
};

// The record's own JSON, as `change` makes it.
const rewrite = (file, change) => {
  const raw = JSON.parse(readFileSync(file, "utf8"));

  writeFileSync(file, JSON.stringify(change(raw)));
};

// A value of the record's process other than it is: a number or a time
// a day on, any other text with more to it.
const other = (value) => {
  if (typeof value === "number") return value + DAY;
  if (typeof value !== "string") return value;

  const at = Date.parse(value);

  return Number.isNaN(at) ? `${value}-other`
    : new Date(at + DAY).toISOString();
};

// Every field of the process the record names but the number, other.
const othered = (owner) => Object.fromEntries(Object.entries(owner)
  .map(([key, value]) => [key, key === "pid" ? value : other(value)]));

// The key under which the record names its process: the one object
// field holding this process's number.
const ownerKey = (raw) => Object.keys(raw).find((key) => raw[key]
  && typeof raw[key] === "object" && raw[key].pid === process.pid);

describe("rebase-staging's record (#1056)", () => {
  it("5. rebase-staging --abort checks its record as the finishing run "
    + "does before it pushes: a record whose rebuilt next does not "
    + "descend from its rebuilt staging is refused with nothing pushed",
  async () => {
    const { t, file, record } = await ranOnce();

    // The record and the spare branch both hold a next that is not
    // built on the rebuilt staging: the old next.
    await t.o(["update-ref", `refs/heads/${KEPT_NEXT}`, t.c.N2]);
    rewrite(file, (raw) => ({ ...raw, rebuiltNext: t.c.N2 }));

    const before = await refs(t.o);
    const r = await go(t, { abort: true });

    refused(r);
    assert.deepEqual(t.pushes().filter((p) => p.ref === "refs/heads/next"
      && p.now === record.next), [], "next is not put back");
    assert.deepEqual(await refs(t.o), before, "nothing is pushed");
  });

  it("6. A reused process number does not read as a live run. The record "
    + "names its process by number and start time, and a record whose "
    + "process number now belongs to another program is treated as a "
    + "dead run's", async () => {
    for (const [what, change] of [
      ["the parent's number", (owner) => ({ ...owner, pid: process.ppid })],
      ["this process's number, all else other", othered],
    ]) {
      const { t, file, record } = await ranOnce();

      rewrite(file, (raw) => {
        const key = ownerKey(raw);

        assert.ok(key, "the record names the process that wrote it");

        return { ...raw, [key]: change(raw[key]) };
      });

      const r = await go(t);

      ok(r, `a record naming ${what} is a dead run's`);
      assert.equal(await head(t.o, "staging"), record.rebuiltStaging,
        `so the run goes on, with ${what}`);
    }
  });
});
