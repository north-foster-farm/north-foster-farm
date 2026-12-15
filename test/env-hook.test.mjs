// PICKUP_SCHEDULE_HOOK, a build hook URL, is read by bin/nff schedule
// set from the env file and by the scheduled jobs on Netlify for the
// dated rebuild. These are the criteria tests for treating it as an
// ordinary secret: one test per criterion, each named for it. They run
// on the two real samples, with a made-up env file and a fake of
// Netlify's variable list. Nothing here reaches Netlify.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkEnv, planPush, pushEnv, remoteFor, TARGETS,
} from "../bin/env/netlify.mjs";
import { parseSample, readSample, sampleFile } from "../bin/env/sample.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = "PICKUP_SCHEDULE_HOOK";
const HOOK_URL = "https://api.example.com/build_hooks/fake-hook-0001";
const SITE = "fake-site-id-0001";
const ENVS = ["staging", "production"];

const text = (env) => readFileSync(join(root, sampleFile(env)), "utf8");
const sampleOf = (env) => readSample(text(env), env);
const entryOf = (env, name) => parseSample(text(env)).entries
  .find((e) => e.name === name);
const fileName = (env) => `.env.${env}`;

// The owner's env file: every key the sample lists, each with a
// made-up value, the hook with its fake URL, then the changes (null
// leaves a key out of the file).
const fileFor = (env, changes = {}) => {
  const values = new Map(parseSample(text(env)).entries
    .map((e) => [e.name, `fake-${e.name.toLowerCase()}`]));

  values.set(HOOK, HOOK_URL);
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) values.delete(name);
    else values.set(name, value);
  }

  return { values, errors: [] };
};

// Netlify's variable list, as remoteVars returns it, with the hook set
// as a secret on the context's own value. Netlify returns no secret's
// value.
const hookOnNetlify = (env) => [{
  name: HOOK,
  secret: true,
  scopes: ["builds", "functions", "runtime"],
  values: [{ context: TARGETS[env].context, value: undefined }],
}];

const check = (env, local) => checkEnv({
  env, sample: sampleOf(env), local, file: fileName(env),
  remote: remoteFor(hookOnNetlify(env), env),
});

// What env check says of the hook alone: the samples list many keys
// this fake Netlify lacks.
const aboutHook = (found) => ({
  problems: found.problems.filter((p) => p.includes(HOOK)),
  unset: found.unset.filter((u) => u.includes(HOOK)),
});

// A Netlify CLI that records each call and answers every one empty.
const recorder = () => {
  const calls = [];
  const run = async (args) => {
    calls.push(args);

    return "";
  };

  return { calls, run };
};

const push = async (env, local) => {
  const plan = planPush(sampleOf(env), local, fileName(env));
  const cli = recorder();

  await pushEnv(cli.run, plan, TARGETS[env].context, SITE);

  return { plan, sets: cli.calls.filter((c) => c[0] === "env:set") };
};

// A value from the fake env file or the fake hook URL, in any line.
// The domain comes from the URL, as "example.com", so CodeQL does not
// read the check as a URL sanitizer.
const DOMAIN = new URL(HOOK_URL).hostname.split(".").slice(-2).join(".");
const holdsValue = (lines) => lines.some((l) => l.includes("fake-")
  || l.includes(DOMAIN));

describe("PICKUP_SCHEDULE_HOOK, an ordinary secret", () => {
  it("1. PICKUP_SCHEDULE_HOOK is an ordinary secret in both samples",
    () => {
      for (const env of ENVS) {
        const where = sampleFile(env);
        const sample = sampleOf(env);
        const said = entryOf(env, HOOK).purpose.join(" ");

        assert.equal(entryOf(env, HOOK).local, false,
          `${where} marks ${HOOK} local only`);
        assert.ok(sample.keys.includes(HOOK), `${where} pushes ${HOOK}`);
        assert.ok(sample.secrets.includes(HOOK), `${HOOK} secret in ${where}`);
        assert.ok(!sample.local.includes(HOOK), `${HOOK} local in ${where}`);
        assert.match(said, /\bjobs\b/i, `${where}: the jobs read ${HOOK}`);
        assert.match(said, /\bNetlify\b/, `${where}: on Netlify`);
        assert.doesNotMatch(said, /never set on Netlify/i, where);
        assert.equal(entryOf(env, "NETLIFY_SITE_ID").local, true, where);
        assert.ok(sample.local.includes("NETLIFY_SITE_ID"), where);
      }
    });

  it("2. env check accepts the hook on Netlify", () => {
    for (const env of ENVS) {
      const filled = aboutHook(check(env, fileFor(env)));
      const lacking = aboutHook(check(env, fileFor(env, { [HOOK]: null })));

      assert.deepEqual(filled, { problems: [], unset: [] }, env);
      assert.ok(!lacking.problems.some((p) => /local only/i.test(p)), env);
      assert.deepEqual(lacking.unset, [], env);
    }
  });

  it("3. env push sends the hook like any other secret when the env "
    + "file has a value for it", async () => {
    for (const env of ENVS) {
      const { context } = TARGETS[env];
      const { plan, sets } = await push(env, fileFor(env));

      assert.deepEqual(plan.errors, [], env);
      assert.deepEqual(sets.find((c) => c[1] === HOOK), [
        "env:set", HOOK, HOOK_URL, "--context", context, "--secret",
        "--force", "--site", SITE,
      ], env);
    }
  });

  it("4. env push never replaces a value on Netlify with a blank",
    async () => {
      for (const env of ENVS) {
        const [empty, absent] = sampleOf(env).secrets
          .filter((n) => n !== HOOK);
        const noValue = [HOOK, empty, absent];
        const { plan, sets } = await push(env, fileFor(env, {
          [HOOK]: null, [empty]: "", [absent]: null,
        }));
        // Everything the push has to say, apart from what it sets.
        const said = JSON.stringify({ ...plan, sets: undefined });

        assert.ok(sets.every((c) => c[2]), `${env}: a blank was sent`);
        assert.deepEqual(sets.filter((c) => noValue.includes(c[1])), [], env);
        assert.deepEqual(noValue.filter((n) => !said.includes(n)), [],
          `${env}: names the keys left alone for want of a value`);
      }
    });

  it("5. env check says so when the hook is on Netlify and missing "
    + "from the env file", () => {
    for (const env of ENVS) {
      const lacking = check(env, fileFor(env, { [HOOK]: null }));
      const empty = check(env, fileFor(env, { [HOOK]: "" }));

      for (const found of [lacking, empty]) {
        const said = aboutHook(found).problems.join(" ");

        assert.match(said, /\bpaste\b/i, env);
        assert.match(said, /build hook/i, env);
        assert.match(said, /\bURL\b/, env);
        assert.match(said, /\bNetlify\b/, env);
        assert.ok(said.includes(fileName(env)), `${env}: names the file`);
        assert.ok(!holdsValue([...found.problems, ...found.unset]), env);
      }
    }
  });
});
