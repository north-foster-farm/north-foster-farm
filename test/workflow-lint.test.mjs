// Criteria tests for "Linters read the workflow checkout and block
// every cloud commit": a cloud run checks the workflow rules out at
// .workflow/, which .gitignore ignores, and no linter or gate that
// `npm run lint` runs may read it. Written by a test agent from the
// criteria alone, before any implementation (2026-12-21). One test per
// criterion, named for it. The implementer may change how a test runs,
// never what it expects (~/.claude/CLAUDE.md, "Tests and
// implementation come from different agents").
//
// The first "Done when" box, the survey, is the implementer's and has
// no test here.
//
// The fixture never touches this worktree. Each run copies the tracked
// and untracked, unignored files into a temporary folder (so a real
// .workflow/, being ignored, is neither copied nor changed), links
// node_modules, makes the copy a git repository with every copied file
// staged, plants the fixture at .workflow/ inside the copy, runs the
// npm scripts there, and deletes the copy.
//
// Readings where a criterion leaves room:
// - "a script" is an ES module like the workflow repository's own
//   bin/build.mjs, plus a shell script; "a stylesheet" is SCSS. Each
//   is first shown to break this site's rules when it sits in a folder
//   the site lints.
// - "reports nothing from it": no output of `npm run lint:code`, the
//   half of `npm run lint` that walks the tree, names a fixture file,
//   and the run passes. Passing is required so that a step failing
//   early cannot hide the steps after it.
// - "does not change what Knip or jscpd report": every script `npm run
//   lint` reaches that runs knip or jscpd prints the same output (ANSI
//   colors and timings aside) and exits the same with the folder as
//   without it. The folder holds what each tool would report if it
//   read it: copies of site code for jscpd, and for Knip an unused
//   file that imports an unlisted package.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { ESLint } from "eslint";
import stylelint from "stylelint";

import { root, tag, toolScripts } from "./quality-gate.mjs";

const FIXTURE = ".workflow";

// Breaks the rule the first cloud run hit ("Strings must use
// doublequote") and eqeqeq.
const SCRIPT_SEED = `import { readFileSync } from 'node:fs';
export const same = (a) => a == readFileSync('x', 'utf8');
`;

// Stylelint's color-no-invalid-hex.
const STYLE_SEED = `.zz-criteria-seed {
  color: #ggg;
}
`;

// SC2086, an unquoted expansion.
const SHELL_SEED = `#!/bin/bash
echo $1
`;

// An unused file importing a package no package.json lists.
const KNIP_SEED = `import pad from "zz-criteria-unlisted-package";
export const padded = pad("x");
`;

const git = (cwd, args) => execFileSync("git", args, {
  cwd, "encoding": "utf8", "maxBuffer": 64 * 1024 * 1024,
});

const listed = (cwd) => git(cwd, [
  "ls-files", "-z", "--cached", "--others", "--exclude-standard",
]).split("\0").filter(Boolean);

// The text of the largest listed file under `prefix` ending `ext`.
const largest = (copy, prefix, ext) => {
  const sized = listed(copy)
    .filter((f) => f.startsWith(prefix) && f.endsWith(ext))
    .map((f) => ({ f, "size": lstatSync(join(copy, f)).size }))
    .sort((a, b) => b.size - a.size);
  assert.ok(sized.length > 0, `a ${ext} file under ${prefix}`);
  return readFileSync(join(copy, sized[0].f), "utf8");
};

const fixtureFiles = (copy) => ({
  [`bin/${tag}-build.mjs`]: SCRIPT_SEED,
  [`bin/${tag}-setup.sh`]: SHELL_SEED,
  [`bin/${tag}-unused.mjs`]: KNIP_SEED,
  [`styles/${tag}-site.scss`]: STYLE_SEED,
  [`bin/${tag}-copied.js`]: largest(copy, "assets/scripts/", ".js"),
  [`styles/${tag}-copied.scss`]: largest(copy, "assets/styles/", ".scss"),
  [`dist/${tag}-copied.html`]: largest(copy, "layouts/", ".html"),
  "package.json": JSON.stringify({
    "name": "zz-criteria-workflow",
    "type": "module",
    "dependencies": { "zz-criteria-listed-package": "1.0.0" },
  }, null, 2),
});

const present = (file) => {
  try {
    lstatSync(join(root, file));
    return true;
  } catch {
    return false;
  }
};

const makeCopy = () => {
  const copy = mkdtempSync(join(tmpdir(), "workflow-lint-"));
  for (const file of listed(root).filter(present)) {
    mkdirSync(dirname(join(copy, file)), { "recursive": true });
    cpSync(join(root, file), join(copy, file), { "verbatimSymlinks": true });
  }
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"));
  git(copy, ["init", "-q"]);
  git(copy, ["add", "-A"]);
  return copy;
};

const plant = (copy) => {
  for (const [file, text] of Object.entries(fixtureFiles(copy))) {
    const abs = join(copy, FIXTURE, file);
    mkdirSync(dirname(abs), { "recursive": true });
    writeFileSync(abs, text);
  }
};


// Run an npm script in the copy, on this Node. The script shell is
// plain sh so a nested run is not recorded as one of the Mac's own.
const npm = (copy, args) => spawnSync("npm", args, {
  "cwd": copy,
  "encoding": "utf8",
  "env": {
    ...process.env,
    "PATH": `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
    "npm_config_script_shell": "/bin/sh",
  },
  "maxBuffer": 64 * 1024 * 1024,
});

const output = (result) => `${result.stdout}\n${result.stderr}`;
const tail = (result) =>
  `exit ${result.status}\n${output(result)}`.slice(-4000);

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const normalize = (text) => text
  .replace(ANSI, "")
  .replace(/\b\d+(\.\d+)?\s?m?s\b/g, "TIME");

const reports = (copy, names) => names.map((name) => {
  const result = npm(copy, ["run", "--silent", name]);
  return { name, "status": result.status, "said": normalize(output(result)) };
});

const eslintErrors = async (text) => {
  const eslint = new ESLint({ "cwd": root });
  const [result] = await eslint.lintText(text, {
    "filePath": join(root, "bin", `${tag}-build.mjs`),
  });
  return result.errorCount;
};

const stylelintErrors = async (text) => {
  const { results } = await stylelint.lint({
    "code": text,
    "codeFilename": join(root, "assets", "styles", `${tag}-site.scss`),
    "cwd": root,
  });
  return results[0].warnings.length;
};

const shellcheckFails = (copy) => spawnSync("shellcheck",
  ["--", join(copy, FIXTURE, "bin", `${tag}-setup.sh`)]).status !== 0;

describe("Linters read the workflow checkout", () => {
  const knip = toolScripts(["knip"]);
  const jscpd = toolScripts(["jscpd"]);
  let copy;
  let without;

  // The Knip and jscpd baseline comes from the copy before the fixture
  // is planted, never from this worktree: on a cloud runner the
  // worktree holds the real .workflow/, so a baseline taken there
  // would already include whatever the tools read from it.
  before(() => {
    copy = makeCopy();
    without = reports(copy, [...knip, ...jscpd]);
    plant(copy);
  });

  after(() => {
    if (copy) rmSync(copy, { "force": true, "recursive": true });
  });

  // `npm run lint` is lint:code, then test:gates and test:analysis.
  // Only lint:code runs here. The other two choose their files with
  // `git ls-files`, which never lists the ignored .workflow/, or rerun
  // lint:code's own scripts on seeded tracked files, so any tree walk
  // they make is one lint:code already makes in this run. Running them
  // too would add some 25 seconds to every commit hook and prove
  // nothing more about .workflow/.
  it("with a .workflow/ folder that holds a script and a stylesheet " +
    "breaking this site's lint rules, npm run lint reports nothing " +
    "from it", async () => {
    assert.ok(await eslintErrors(SCRIPT_SEED) > 0,
      "the fixture's script breaks this site's ESLint rules");
    assert.ok(await stylelintErrors(STYLE_SEED) > 0,
      "the fixture's stylesheet breaks this site's Stylelint rules");
    assert.ok(shellcheckFails(copy),
      "the fixture's shell script breaks ShellCheck");
    const lint = npm(copy, ["run", "lint:code"]);
    assert.ok(!output(lint).includes(tag),
      `npm run lint names a file in .workflow/\n${tail(lint)}`);
    assert.equal(lint.status, 0,
      `npm run lint fails with .workflow/ in place\n${tail(lint)}`);
  });

  it("the same folder does not change what Knip or jscpd report", () => {
    assert.ok(knip.length > 0, "a script npm run lint reaches runs knip");
    assert.ok(jscpd.length > 0, "a script npm run lint reaches runs jscpd");
    assert.deepEqual(reports(copy, [...knip, ...jscpd]), without,
      "Knip and jscpd report the same with .workflow/ as without it");
  });
});
