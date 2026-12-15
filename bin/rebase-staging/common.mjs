// What the parts of `bin/nff rebase-staging` (#890) share: its names,
// the checks `staging` waits for, and run one's record, which run two
// and --abort trust in place of origin's spare branches.

import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { printable } from "../e2e/dispatch.mjs";
import { isAncestor, listed, said, short } from "../hotfix.mjs";
import { REQUIRED_CHECKS } from "../promote.mjs";

export const COMMAND = "bin/nff rebase-staging";
export const NAME = "rebase-staging";
export const REQUIRED = REQUIRED_CHECKS.staging;
// Where origin keeps the rebased next and the old next between runs,
// and where --abort keeps what landed on next since run one.
export const KEPT = {
  next: "rebase-staging/next", was: "rebase-staging/was-next",
};
export const LANDED = "rebase-staging/landed";
export const SPARES = listed(Object.values(KEPT));
export const ABORT = `run ${COMMAND} --abort to undo the first run, then `
  + `${COMMAND} again`;

export const lanesLine = (lanes) => lanes.map(printable).join(", ")
  || "none";

// Run one's record, in the git common directory: outside the work
// tree, and found by every worktree of this checkout.
const FILE = "nff-rebase-staging-record.json";
const FIELDS = ["main", "staging", "next", "rebuiltStaging", "rebuiltNext"];
const SHA = /^[0-9a-f]{40}$/;

export const recordPath = async (git) => join(await git(["rev-parse",
  "--path-format=absolute", "--git-common-dir"]), FILE);

// What to do with a record that cannot be read or is not whole SHAs.
const unreadable = (file, why) => new Error("Refused: the record of the "
  + `first run of ${NAME} in ${printable(file)} ${why}, so nothing trusts `
  + `it. If origin has neither ${SPARES} and next is where that run found `
  + `it, delete the file and run ${COMMAND} again. Otherwise the branches `
  + "need a person. Nothing changed.");

const parsed = (file, text) => {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw unreadable(file, `cannot be read (${printable(error.message)})`);
  }
};

// -> the record, or undefined when there is none.
export const readRecord = (file) => {
  let text;

  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw unreadable(file, `cannot be read (${said(error)})`);
  }

  const record = parsed(file, text);

  if (!FIELDS.every((key) => SHA.test(String(record?.[key])))) {
    throw unreadable(file, "is not whole");
  }

  return record;
};

// Written whole beside the record, then linked into place, which fails
// when a record is there: a run one never overwrites one, a second run
// one at once refuses, and one cut off midway leaves no torn record.
export const writeRecord = (file, record) => {
  const part = `${file}.${process.pid}.part`;

  writeFileSync(part, `${JSON.stringify(record, null, 2)}\n`,
    { flag: "wx", mode: 0o600 });
  try {
    linkSync(part, file);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Refused: ${printable(file)} already records a first `
      + `run of ${NAME}, perhaps one running now, and this run leaves it `
      + `as it is. Run ${COMMAND} --dry-run to see where that run stands. `
      + "Nothing changed.", { cause: error });
  } finally {
    rmSync(part, { force: true });
  }
};

export const dropRecord = (file) => rmSync(file, { force: true });

// The tokens of the run ones under way in this process.
const HELD = new Set();

// `work(owner)` as a run one that holds a record: `owner` goes into the
// record it writes, and marks it in use until `work` ends.
export const holding = async (work) => {
  const owner = { pid: process.pid, token: randomUUID() };

  HELD.add(owner.token);
  try {
    return await work(owner);
  } finally {
    HELD.delete(owner.token);
  }
};

const alive = (pid) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

// Whether the run one that wrote a record is still under way, in this
// process or another on this machine (#1049). A record with no owner, or
// one whose run has ended, is no run's.
export const inUse = (record) => {
  const { pid, token } = record?.owner ?? {};

  if (!Number.isSafeInteger(pid) || pid <= 0) return false;

  return pid === process.pid ? HELD.has(token) : alive(pid);
};

// Refused while the run one that wrote the record is under way: every
// run but that one leaves it as it is.
export const refuseInUse = (file, record) => {
  if (!inUse(record)) return;
  throw new Error(`Refused: ${printable(file)} records a first run of ${
    NAME} that is still under way (process ${record.owner.pid}), so this `
    + "run leaves it as it is. Once that run ends, run "
    + `${COMMAND} --dry-run to see where things stand. If no run of it is `
    + "under way, another program now has that process number, and the "
    + "record needs a person. Nothing changed.");
};

// Refused unless the record's commits are one line: the rebuilt staging
// on main and the rebuilt next on the rebuilt staging (#1049). Run two
// and a finishing run push nothing from a record that is not.
export const refuseUnsound = async (git, file, record) => {
  const wrong = [
    ["rebuilt staging", record.rebuiltStaging, "main", record.main],
    ["rebuilt next", record.rebuiltNext, "rebuilt staging",
      record.rebuiltStaging],
  ];
  const off = [];

  for (const [what, sha, on, base] of wrong) {
    if (!await isAncestor(git, base, sha)) {
      off.push(`its ${what} (${short(sha)}) is not built on its ${on} (${
        short(base)})`);
    }
  }
  if (off.length) {
    throw new Error(`Refused: the record of the first run of ${NAME} in ${
      printable(file)} is not one line: ${off.join(", and ")}. No push is `
      + "made from it, so the branches need a person. Nothing changed.");
  }
};

// Where the rebase a record holds stands on origin: "none" when origin
// holds nothing of run one (staging and next where it found them, no
// spare branch), "second" once staging holds the rebuilt staging, so
// run two reached origin, and "first" otherwise.
export const phaseOf = (record, heads) => {
  if (heads.staging === record.staging) {
    return heads.next === record.next
      && !Object.values(KEPT).some((name) => heads[name]) ? "none" : "first";
  }

  return heads.staging === record.rebuiltStaging ? "second" : "first";
};

// The branches on origin that are not as the record has them, each
// with what it is and what it should be.
export const drift = (record, heads) => [
  ["main", record.main], ["staging", record.staging],
  ["next", record.rebuiltStaging], [KEPT.next, record.rebuiltNext],
  [KEPT.was, record.next],
].filter(([name, sha]) => heads[name] !== sha)
  .map(([name, sha]) => `${name} is ${heads[name] ? short(heads[name])
    : "gone"}, not ${short(sha)}`);
