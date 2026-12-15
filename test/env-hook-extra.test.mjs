// The hook stays optional: a file and a Netlify context that both lack
// it pass env check and env push, and a hook in the file alone is one
// for env push to set.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { checkEnv, planPush, remoteFor } from "../bin/env/netlify.mjs";
import { parseSample, readSample, sampleFile } from "../bin/env/sample.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = "PICKUP_SCHEDULE_HOOK";

const sampleText = (env) => readFileSync(join(root, sampleFile(env)), "utf8");

// Every key with a made-up value, the hook with the one given (null
// leaves it out).
const localWith = (env, hook) => {
  const values = new Map(parseSample(sampleText(env)).entries
    .map((e) => [e.name, `made-up-${e.name.toLowerCase()}`]));

  if (hook === null) values.delete(HOOK);
  else values.set(HOOK, hook);

  return { values, errors: [] };
};

const hookLines = (env, hook) => checkEnv({
  env, sample: readSample(sampleText(env), env), local: localWith(env, hook),
  remote: remoteFor([], env), file: `.env.${env}`,
}).problems.filter((p) => p.includes(HOOK));

describe("PICKUP_SCHEDULE_HOOK stays optional", () => {
  for (const env of ["staging", "production"]) {
    it(`${env}: absent from the file and Netlify, nothing to say`, () => {
      assert.deepEqual(hookLines(env, null), []);
      assert.deepEqual(hookLines(env, ""), []);

      const sample = readSample(sampleText(env), env);
      const plan = planPush(sample, localWith(env, null), `.env.${env}`);

      assert.deepEqual(plan.errors, []);
      assert.ok(plan.skipped.includes(HOOK));
    });

    it(`${env}: in the file only, env push sets it`, () => {
      assert.deepEqual(hookLines(env, "https://hook.invalid/x"), [
        `${HOOK}: not on Netlify's ${
          env === "production" ? "production" : "branch:staging"
        } (env push).`,
      ]);
    });
  }
});
