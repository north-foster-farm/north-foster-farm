// What the tests of the 14-day fixture rule (#1062) share: a temporary
// copy of a few fixtures with chosen dates and routes, a stand-in for
// bin/fixtures/record, and a way to run bin/fixtures/age and
// bin/fixtures/pretest against them.
//
// The seams these tests assume (the implementer provides them):
//
// - NFF_FIXTURES_DIR: the fixtures folder to read and refresh, in place
//   of test/fixtures.
// - NFF_FIXTURES_TODAY: today, as YYYY-MM-DD, in place of the clock.
// - NFF_FIXTURES_RECORDER: the recorder to run, in place of
//   bin/fixtures/record. It is executed directly with the env file's
//   path as its one argument, and writes its fixtures into the
//   NFF_FIXTURES_DIR it is given, as scrub writes test/fixtures.
// - bin/fixtures/age --json: the listing as a JSON array of
//   { path, route, age, stale, orphan }, path relative to the folder.
// - bin/fixtures/pretest: what npm test runs before the tests.
// - GITHUB_STEP_SUMMARY: the job summary file, as GitHub sets it.

import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

export const AGE = new URL("../bin/fixtures/age", import.meta.url).pathname;
export const PRETEST = new URL("../bin/fixtures/pretest", import.meta.url)
  .pathname;
export const REAL = new URL("fixtures", import.meta.url).pathname;
export const TODAY = "2026-12-15";

// Long enough for a script that starts node a few times.
const LIMIT = 20_000;
const DAY = 86_400_000;

export const HAND = "hand: README, Still to record by hand, step 1"
  + " (a buyer approves in a browser)";

// Real fixtures the copies start from.
export const CUSTOMER = "square/customer-get.json";
export const PAYMENT = "square/payment-get.json";
export const ORDER = "square/order-create-pickup.json";
export const PAYPAL = "paypal/"
  + "paypal-20261121T085516211Z-post-v2-checkout-orders-294603.json";
export const RESEND = "resend/contacts-create.json";

// The date `days` before TODAY.
export const daysAgo = (days) => new Date(
  Date.parse(`${TODAY}T00:00:00Z`) - days * DAY,
).toISOString().slice(0, 10);

const writeJson = (path, json) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(json, null, 2)}\n`);
};

export const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

// A real fixture as a new object, its _source given the date and route.
export const copyOf = (from, recorded, route) => {
  const json = readJson(join(REAL, from));
  const source = typeof json._source === "object" ? json._source
    : { service: from.split("/")[0] };

  return { ...json, _source: { ...source, recorded, route } };
};

// A temporary root holding fixtures/, a copy of each spec:
// { path, from (defaults to path), recorded, route (defaults to record),
// edit (a change made to the copy before it is written) }.
export const world = (specs) => {
  const root = mkdtempSync(join(tmpdir(), "fixtures-age-"));
  const dir = join(root, "fixtures");

  mkdirSync(dir);
  for (const { path, from = path, recorded, route = "record", edit } of specs) {
    const json = copyOf(from, recorded, route);

    if (edit) edit(json);
    writeJson(join(dir, path), json);
  }

  return { root, dir };
};

// The fixture at path as it stands in a world.
export const fixture = (dir, path) => readJson(join(dir, path));

const STAND_IN = (log, plan, guard, end) => `#!/usr/bin/env node
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

appendFileSync(${JSON.stringify(log)},
  JSON.stringify(process.argv.slice(2)) + "\\n");
const out = resolve(process.env.NFF_FIXTURES_DIR || "");
const real = existsSync(out) ? realpathSync(out) : out;

if (!process.env.NFF_FIXTURES_DIR || real.startsWith(${
  JSON.stringify(guard)})) {
  console.error("stand-in: refusing to write the real test/fixtures");
  process.exit(2);
}
const plan = JSON.parse(readFileSync(${JSON.stringify(plan)}, "utf8"));

for (const [path, json] of Object.entries(plan)) {
  mkdirSync(dirname(join(out, path)), { recursive: true });
  writeFileSync(join(out, path), JSON.stringify(json, null, 2) + "\\n");
}
console.log("stand-in recorded " + Object.keys(plan).length + " fixtures");
${end}
`;

// How the stand-in ends once it has written its plan.
const ENDS = {
  ok: "",
  exit: "console.error(\"stand-in: failing on purpose\");\nprocess.exit(3);",
  signal: "process.kill(process.pid, \"SIGKILL\");",
};

// A stand-in for bin/fixtures/record. It logs its arguments to
// calls.log, then writes each fixture of the plan ({ path: json }) into
// the NFF_FIXTURES_DIR it is given. It never opens the env file, and it
// refuses to write into the real test/fixtures. With end "exit" it then
// exits 3, and with "signal" it kills itself, as a recorder that fails
// after writing.
export const standIn = (root, plan, end = "ok") => {
  const script = join(root, "recorder.mjs");
  const planFile = join(root, "plan.json");

  writeFileSync(planFile, JSON.stringify(plan));
  writeFileSync(script, STAND_IN(join(root, "calls.log"), planFile,
    realpathSync(REAL), ENDS[end]));
  chmodSync(script, 0o755);

  return script;
};

// Each run of the stand-in: the arguments it was given.
export const calls = (root) => {
  const log = join(root, "calls.log");

  if (!existsSync(log)) return [];

  return readFileSync(log, "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line));
};

// A made-up env file for the recorder, never one a person keeps. It
// does not say SQUARE_ENV=sandbox, so the real recorder would refuse it.
export const SECRETS = {
  SQUARE_ACCESS_TOKEN: "EAAAcanaryFixtureAgeSquareToken0001",
  RESEND_API_KEY: "re_canaryFixtureAgeResendKey0001",
  PAYPAL_CLIENT_SECRET: "canaryFixtureAgePayPalSecret0001",
};

export const envFile = (root) => {
  const path = join(root, "made-up-recorder-env");
  const lines = Object.entries(SECRETS).map(([k, v]) => `${k}=${v}`);

  writeFileSync(path, `SQUARE_ENV=stand-in\n${lines.join("\n")}\n`);

  return path;
};

// A named pipe in place of the env file: whatever opens it to read
// blocks until the test lets it go, so a read shows as a timeout.
export const pipeFile = (root) => {
  const path = join(root, "made-up-recorder-pipe");
  if (spawnSync("mkfifo", [path]).status !== 0) {
    throw new Error("mkfifo failed");
  }

  return path;
};

// Lets go of anything blocked opening or reading the pipe.
export const release = (pipe) => {
  if (!pipe) return;
  try {
    const fd = openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK);

    writeSync(fd, "\n");
    closeSync(fd);
  } catch {
    // Nothing had it open.
  }
};

const stop = (child, pipe) => {
  release(pipe);
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
};

// Runs a command with only the variables given (and PATH, HOME, TMPDIR).
// -> { status, timedOut, stdout, stderr, all }. pipe, if given, is let
// go when the run takes too long.
export const run = (command, args, env, pipe) => new Promise((done) => {
  const base = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR || tmpdir(),
  };
  const child = spawn(command, args,
    { env: { ...base, ...env }, detached: true });
  const got = { status: null, timedOut: false, stdout: "", stderr: "" };
  let ended = false;
  const end = (status) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    done({ ...got, status, all: got.stdout + got.stderr });
  };
  const timer = setTimeout(() => {
    got.timedOut = true;
    stop(child, pipe);
  }, LIMIT);

  child.stdout.on("data", (data) => { got.stdout += data; });
  child.stderr.on("data", (data) => { got.stderr += data; });
  child.on("error", (error) => {
    got.stderr += String(error);
    end(null);
  });
  child.on("close", (status) => end(status));
});

// The variables every run of a world gets.
export const seams = (dir, recorder) => ({
  NFF_FIXTURES_DIR: dir,
  NFF_FIXTURES_TODAY: TODAY,
  ...(recorder ? { NFF_FIXTURES_RECORDER: recorder } : {}),
});

// The listing of bin/fixtures/age --json -> { result, list }, list null
// when the output is no JSON array.
export const ageList = async (env) => {
  const result = await run(AGE, ["--json"], env);
  let list;

  try {
    list = JSON.parse(result.stdout);
  } catch {
    list = null;
  }

  return { result, list: Array.isArray(list) ? list : null };
};

// The entry for a path in age's list.
export const entry = (list, path) => (list || [])
  .find((e) => e.path === path || String(e.path).endsWith(`/${path}`));

// Every file under a folder -> { relative path: its bytes, base64 }.
export const snapshot = (dir) => {
  const files = {};
  const walk = (at) => {
    for (const item of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, item.name);

      if (item.isDirectory()) walk(path);
      else files[relative(dir, path)] = readFileSync(path).toString("base64");
    }
  };

  walk(dir);

  return files;
};

// Every .json file under a folder, as [relative path, text].
export const jsonFiles = (dir) => Object.entries(snapshot(dir))
  .filter(([path]) => path.endsWith(".json"))
  .map(([path, bytes]) => [path, Buffer.from(bytes, "base64")
    .toString("utf8")]);

// The line of text that names path, or "".
export const lineOf = (text, path) => text.split("\n")
  .find((line) => line.includes(path)) || "";

export const isIsoDate = (value) => typeof value === "string"
  && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

// Whether npm test runs bin/fixtures/pretest before the tests.
export const wired = () => {
  const { scripts } = readJson(new URL("../package.json", import.meta.url)
    .pathname);
  const head = String(scripts.test || "").split("node ")[0];

  return String(scripts.pretest || "").includes("bin/fixtures/pretest")
    || head.includes("bin/fixtures/pretest");
};

// The lines of a run's output that hold more than white space.
export const printed = (text) => text.split("\n")
  .filter((line) => line.trim());

// A line of Markdown with each code span (a run of backticks to the
// next run of the same length) put as `C`, which nothing inside renders.
export const outsideCode = (line) => line
  .replaceAll(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, "C");

// The cell pipes of a Markdown table line: unescaped, code spans
// included, as GitHub splits a row on a pipe inside a code span too.
export const cellPipes = (line) => (line.match(/(?<!\\)\|/g) || []).length;
