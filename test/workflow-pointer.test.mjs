// Criteria tests for the workflow pointer: agents' workflow rules move
// to north-foster-farm/nff-agentic-workflow, this repository keeps a
// pointer to them, and docs/cloud-lanes.md is retired, the site's own
// tooling in it moving to docs/release.md. Written by a test agent from
// the criteria alone, before any implementation (2026-12-21). One test
// per criterion, numbered and named for it. The implementer may change
// how a test runs, never what it expects (~/.claude/CLAUDE.md, "Tests
// and implementation come from different agents").
//
// Held out of `npm test` until the change exists: `npm test` runs
// test/**/*.test.mjs and this file is *.criteria.mjs. Turn it on by
// renaming it to test/workflow-pointer.test.mjs.
//
// Readings where a criterion leaves room:
// - 1: the three names sit in the section's own text, between its
//   heading and the next `## ` heading, and the section speaks of a
//   GitHub runner and of James's Mac.
// - 2: the system prompt is the run's --append-system-prompt (or
//   --system-prompt) argument in claude_args, or a prompt input of the
//   action step. The checkout and the action are in the same job.
// - 5: binary tracked files are searched as bytes, and a tracked file
//   deleted from the working tree is skipped.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parseYaml } from "./workflow-yaml.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFileSync(join(ROOT, file), "utf8");
const squash = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

const CLAUDE_YML = ".github/workflows/claude.yml";
const ACTION = /^anthropics\/claude-code-action@/;
const CHECKOUT = /^actions\/checkout@/;
const RULES_REPO = "north-foster-farm/nff-agentic-workflow";

const jobWithAction = () => {
  const wf = parseYaml(read(CLAUDE_YML));
  const job = Object.values(wf.jobs).find((j) =>
    (j.steps || []).some((s) => ACTION.test(s.uses || "")));

  assert.ok(job, `${CLAUDE_YML} has a claude-code-action step`);

  return job.steps;
};

const actionStep = (steps) => steps.find((s) => ACTION.test(s.uses || ""));

// The value of a quoted --flag "..." argument in claude_args.
const flagValue = (args, flag) => {
  const match = String(args ?? "")
    .match(new RegExp(`--${flag}\\s+"((?:[^"\\\\]|\\\\.)*)"`));

  return match ? match[1] : null;
};

const systemPrompts = (step) => {
  const inputs = step.with || {};
  const args = inputs.claude_args;

  return [
    flagValue(args, "append-system-prompt"),
    flagValue(args, "system-prompt"),
    inputs.prompt,
    inputs.system_prompt,
    inputs.append_system_prompt,
  ].filter((p) => typeof p === "string");
};

const trackedFiles = () => {
  const run = spawnSync("git", ["-C", ROOT, "ls-files", "-z"],
    { encoding: "utf8" });

  assert.equal(run.status, 0, run.stderr);

  return run.stdout.split("\0").filter(Boolean);
};

const EXEMPT = (file) => file.startsWith("test/fixtures/")
  || file === "test/workflow-pointer.criteria.mjs"
  || file === "test/workflow-pointer.test.mjs";

describe("the workflow pointer", () => {
  it("1. CLAUDE.md carries the workflow pointer: a section headed "
    + "`## Workflow: read this first` that names the path "
    + "`<root>/dist/<place>/<role>.md`, `.workflow` as the root on a "
    + "GitHub runner, and `~/Code/nff/nff-agentic-workflow` as the root "
    + "on James's Mac", () => {
    const text = read("CLAUDE.md");
    const section = text.split(/^(?=## )/m)
      .find((s) => /^## Workflow: read this first\s*$/m
        .test(s.split("\n")[0]));

    assert.ok(section, "CLAUDE.md has `## Workflow: read this first`");
    const flat = squash(section);

    assert.ok(flat.includes("<root>/dist/<place>/<role>.md"),
      "the section names <root>/dist/<place>/<role>.md");
    assert.match(flat, /(^|[^\w/])\.workflow\b/,
      "the section names .workflow");
    assert.match(flat, /GitHub runner/i,
      "the section names the GitHub runner");
    assert.ok(flat.includes("~/Code/nff/nff-agentic-workflow"),
      "the section names ~/Code/nff/nff-agentic-workflow");
    assert.match(flat, /\bMac\b/, "the section names James's Mac");
  });

  it("2. The cloud run gets the rules where the pointer says: claude.yml "
    + "checks out north-foster-farm/nff-agentic-workflow at .workflow "
    + "with persist-credentials false, before the claude-code-action "
    + "step, and the system prompt names .workflow/dist/cloud/", () => {
    const steps = jobWithAction();
    const at = steps.findIndex((s) => ACTION.test(s.uses || ""));
    const checkout = steps.findIndex((s) => CHECKOUT.test(s.uses || "")
      && s.with?.repository === RULES_REPO);

    assert.ok(checkout >= 0, `an actions/checkout step of ${RULES_REPO}`);
    const inputs = steps[checkout].with;

    assert.equal(inputs.path, ".workflow");
    assert.equal(inputs["persist-credentials"], "false");
    assert.ok(checkout < at, "the checkout comes before the action");

    const prompts = systemPrompts(steps[at]);

    assert.ok(prompts.some((p) => p.includes(".workflow/dist/cloud/")),
      "the run's system prompt names .workflow/dist/cloud/");
  });

  it("3. A cloud run cannot change the rules: --disallowedTools holds "
    + "Write(.workflow/**) and Edit(.workflow/**)", () => {
    const step = actionStep(jobWithAction());
    const list = flagValue(step.with?.claude_args, "disallowedTools");

    assert.ok(list !== null, "claude_args has a --disallowedTools list");
    const tools = list.split(",").map((t) => t.trim());

    assert.ok(tools.includes("Write(.workflow/**)"), tools.join(","));
    assert.ok(tools.includes("Edit(.workflow/**)"), tools.join(","));
  });

  it("4. Git ignores the checkout: .gitignore has a line .workflow/",
    () => {
      const lines = read(".gitignore").split(/\r?\n/)
        .map((l) => l.trim());

      assert.ok(lines.includes(".workflow/"), ".gitignore has .workflow/");
    });

  it("5. docs/cloud-lanes.md is gone and nothing refers to it: the file "
    + "does not exist, and no tracked file outside test/fixtures/ and "
    + "this file contains cloud-lanes", () => {
    assert.ok(!existsSync(join(ROOT, "docs/cloud-lanes.md")),
      "docs/cloud-lanes.md does not exist");

    const naming = trackedFiles()
      .filter((file) => !EXEMPT(file))
      .filter((file) => existsSync(join(ROOT, file)))
      .filter((file) => readFileSync(join(ROOT, file))
        .includes("cloud-lanes"));

    assert.deepEqual(naming, [], "no tracked file names cloud-lanes");
  });

  it("6. The site's own runbook is docs/release.md: it exists", () => {
    assert.ok(existsSync(join(ROOT, "docs/release.md")),
      "docs/release.md exists");
  });
});
