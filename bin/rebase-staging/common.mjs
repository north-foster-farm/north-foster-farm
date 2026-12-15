// What the parts of `bin/nff rebase-staging` (#890) share: its names,
// the checks `staging` waits for, and run one's record, which run two
// and --abort trust in place of origin's spare branches.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  linkSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { printable } from "../e2e/dispatch.mjs";
import { isAncestor, listed, said, short, stepsIn } from "../hotfix.mjs";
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

// The sections of docs/rollback.md that a refusal needing a person
// names (#1056).
export const LOST = "A lost or unreadable rebase-staging record";
export const STAGING_MOVED = "Staging moved during a rebase";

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
  + "need a person, who moves the file aside and writes the record again "
  + `from origin's branches. ${stepsIn(LOST)} Nothing changed.`);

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

// The record written again, whole, as `record` has it: written beside
// it, then renamed over it, so a cut-off write tears nothing. Only the
// run that wrote the record calls it (#1056).
export const markRecord = (file, record) => {
  const part = `${file}.${process.pid}.part`;

  writeFileSync(part, `${JSON.stringify(record, null, 2)}\n`,
    { flag: "wx", mode: 0o600 });
  renameSync(part, file);
};

export const dropRecord = (file) => rmSync(file, { force: true });

// What `ps` says of process `pid`: when it started and its command line,
// read in UTC and the C locale so every run reads them alike (#1056).
// -> { started, command }, or undefined when ps cannot say.
const processOf = (pid) => {
  const read = (field) => execFileSync("ps", ["-o", `${field}=`, "-p",
    String(pid)], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
  }).trim();

  try {
    const started = read("lstart");
    const command = read("args");

    return started && command ? { started, command } : undefined;
  } catch {
    return undefined;
  }
};

// The tokens of the run ones under way in this process.
const HELD = new Set();

// `work(owner)` as a run one that holds a record: `owner` goes into the
// record it writes, and marks it in use until `work` ends. It names the
// process by number, start time and command line, so a number another
// program has since been given is no longer this run's (#1056).
export const holding = async (work) => {
  const owner = {
    pid: process.pid, token: randomUUID(), ...processOf(process.pid),
  };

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

// Whether the live process `pid` is the one `owner` names: the same
// start time and command line (#1056). An owner written before the
// record named them (#1049) names only the number, so a live process
// of that number counts as its run, as it did then. So does one ps
// cannot read.
const isOwner = (pid, { started, command }) => {
  if (started === undefined && command === undefined) return true;

  const now = processOf(pid);

  return !now || (now.started === started && now.command === command);
};

// Whether the run one that wrote a record is still under way, in this
// process or another on this machine (#1049). A record with no owner, or
// one whose run has ended, is no run's, and so is one whose process
// number another program now has (#1056).
export const inUse = (record) => {
  const owner = record?.owner ?? {};
  const { pid, token } = owner;

  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return HELD.has(token);

  return alive(pid) && isOwner(pid, owner);
};

// Refused while the run one that wrote the record is under way: every
// run but that one leaves it as it is.
export const refuseInUse = (file, record) => {
  if (!inUse(record)) return;
  throw new Error(`Refused: ${printable(file)} records a first run of ${
    NAME} that is still under way (process ${record.owner.pid}), so this `
    + "run leaves it as it is. Once that run ends, run "
    + `${COMMAND} --dry-run to see where things stand. If no run of it is `
    + "under way, the record needs a person, who checks that process and "
    + "takes its owner out of the record. "
    + `${stepsIn("A rebase-staging record held by a run that ended")} `
    + "Nothing changed.");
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
      + "made from it, so the branches need a person, who moves the file "
      + `aside and writes the record again from origin's branches. ${
        stepsIn(LOST)} Nothing changed.`);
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
