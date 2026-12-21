// Criteria tests for north-foster-farm#1128 (Local commit hooks fail
// under Dart Sass 2), written from its "Done when" list before any of
// it was built. Each test is named for its box, word for word.
//
// Nothing here knows the build's names. The tests find each thing by
// what it does:
// - the pin file is the one tracked file, outside test/, e2e/, docs/
//   and Markdown, that names Sass (in its path or its text) and holds
//   two or more SHA-256 checksums;
// - the pinned version is the one x.y.z in that file that is not
//   Hugo's (netlify.toml's HUGO_VERSION);
// - the local setup is what package.json runs after npm install and
//   npm ci (preinstall, install, postinstall or prepare), followed
//   through `npm run`, that names Sass;
// - the CI setup action is each .github/actions/*/action.yml that
//   names Sass.
//
// Two seams are assumed. Both are how the tests run, which the
// implementer may change, and neither is an expectation:
// - DOWNLOAD_SEAM, an environment variable holding the base URL that
//   the setup and bin/prod fetch Dart Sass from, in place of
//   https://github.com/sass/dart-sass/releases/download. The tests
//   point it at a server on 127.0.0.1 that answers every request with
//   a tiny archive built here in the layout of a Dart Sass release
//   (dart-sass/sass, dart-sass/src/). It is no recording of GitHub's
//   response, only bytes of a known shape. Every child also gets a
//   dead proxy, so a download that ignores the seam fails instead of
//   reaching the network.
// - The setup and bin/prod run from a copy of the repository (bin/,
//   the setup's own folder, the pin file, package.json, .npmrc and
//   .nvmrc, with node_modules linked in entry by entry, all but .bin)
//   and install into that copy's node_modules/.bin. On Netlify that is
//   /opt/build/repo/node_modules/.bin, where bin/prod installs today.
//
// Held out of runs as dart-sass-pin.criteria.mjs until the implementer
// renames it to dart-sass-pin.test.mjs.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

const root = join(import.meta.dirname, "..");

// The environment variable the setup and bin/prod read for the base
// URL of Dart Sass's releases (see the seams above).
const DOWNLOAD_SEAM = "DART_SASS_BASE_URL";
const DEAD_PROXY = "http://127.0.0.1:9";
const LOCAL = "127.0.0.1,localhost";

// Every child's downloads go through a proxy that refuses them, but for
// this machine's own addresses.
const DEAD_NETWORK = Object.fromEntries([
  ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]
    .flatMap((name) => [name, name.toLowerCase()])
    .map((name) => [name, DEAD_PROXY]),
  ["NO_PROXY", LOCAL], ["no_proxy", LOCAL], ["NODE_USE_ENV_PROXY", "1"],
]);

// Runs npm with no shell from the user's config and no update check.
const NPM_QUIET = {
  "npm_config_script_shell": "/bin/sh",
  "npm_config_update_notifier": "false",
};

// The npm scripts that npm install and npm ci run in the project.
const LIFECYCLE = ["preinstall", "install", "postinstall", "prepare"];

const nodeDir = dirname(process.execPath);
const npm = join(nodeDir, "npm");

// A SHA-256 in hex, but not a container digest (`@sha256:...`).
const HEX = /(?<!@sha256:)(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/g;
const ONLY_HEX = /^\s*["']?[0-9a-f]{64}["']?,?\s*$/;
const VERSION = /(?<![\d.])\d+\.\d+\.\d+(?![\d.])/g;

// The two archives the spec names: Linux x64 (Netlify and CI) and
// macOS arm64 (the Mac).
const PLATFORM_WORDS = [
  /linux/i, /x64|x86_64|amd64/i, /macos|darwin/i, /arm64|aarch64/i,
];
const CHECKSUM_WORDS = /checksum|sha-?256|hash/i;
const MISMATCH_WORDS = /match|expected|differ/i;

// --- What the repository holds -------------------------------------

const tracked = spawnSync("git", ["-C", root, "ls-files", "-z"],
  { encoding: "utf8" }).stdout.split("\0").filter(Boolean);
const trackedSet = new Set(tracked);

const textOf = (file) => {
  const path = join(root, file);

  if (!existsSync(path) || statSync(path).size > 256 * 1024) return null;
  const text = readFileSync(path, "utf8");

  return text.includes("\0") ? null : text;
};

const namesSass = (file) => /sass/i.test(file) ||
  /sass/i.test(textOf(file) ?? "");
const hexesIn = (text) => new Set(text.match(HEX) ?? []);
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const scripts = pkg.scripts ?? {};

const hugoVersion = () => readFileSync(join(root, "netlify.toml"), "utf8")
  .match(/HUGO_VERSION\s*=\s*"([^"]+)"/)?.[1];

const pinnedVersion = (file, text) => {
  const versions = new Set(text.match(VERSION) ?? []);

  versions.delete(hugoVersion());
  assert.equal(versions.size, 1, `${file} names one Dart Sass version; ` +
    `found: ${[...versions].join(", ") || "none"}`);

  return [...versions][0];
};

const OUTSIDE_PIN =
  /^(test|e2e|docs|node_modules)\/|\.md$|^package-lock\.json$/;

// The one file that holds the version and the checksums.
const findPin = () => {
  const found = tracked.filter((file) => !OUTSIDE_PIN.test(file))
    .filter((file) => namesSass(file) &&
      hexesIn(textOf(file) ?? "").size >= 2);

  assert.equal(found.length, 1, "one tracked file holds the Dart Sass " +
    `version and its checksums; found ${found.length}: ${found.join(", ")}`);
  const [file] = found;
  const text = textOf(file);

  return { file, text, version: pinnedVersion(file, text),
    hexes: hexesIn(text) };
};

const wordsOf = (command) => command.split(/[\s;&|()]+/)
  .map((word) => word.replace(/^["']|["']$/g, "").replace(/^\.\//, ""));

// The tracked files an npm script runs, through any `npm run` in it.
const filesRun = (name, seen = new Set()) => {
  seen.add(name);
  const words = wordsOf(scripts[name]);
  const viaNpm = words.some((w) => ["run", "run-script", "--run"].includes(w));
  const nested = viaNpm
    ? words.filter((w) => Object.hasOwn(scripts, w) && !seen.has(w))
    : [];

  return [...words.filter((word) => trackedSet.has(word)),
    ...nested.flatMap((next) => filesRun(next, seen))];
};

const setups = LIFECYCLE.filter((event) => Object.hasOwn(scripts, event))
  .map((event) => ({ event, files: filesRun(event).filter(namesSass) }))
  .filter((setup) => setup.files.length > 0);

const localSetup = () => {
  assert.ok(setups.length > 0, "package.json runs a Dart Sass setup after " +
    `npm install and npm ci (${LIFECYCLE.join(", ")})`);

  return setups[0];
};

const ciActions = tracked
  .filter((file) => /^\.github\/actions\/[^/]+\/action\.ya?ml$/.test(file))
  .filter((file) => /sass/i.test(textOf(file) ?? ""));

// --- A version or checksum of a consumer's own ----------------------

const tokenOf = (version) =>
  new RegExp(`(?<![\\d.])${version.replaceAll(".", "\\.")}(?![\\d.])`);

// The line that labels a checksum: its own, or for a checksum alone on
// its line (a YAML folded scalar), the nearest one above it.
const labelOf = (lines, index) => {
  let at = index;

  while (at > 0 && (ONLY_HEX.test(lines[at]) || !lines[at].trim())) at -= 1;

  return lines[at];
};

// Checksums a consumer holds. Only the CI action may hold one, Hugo's.
const strayHexes = (file, text) => {
  const lines = text.split("\n");
  const hugoMayPin = file.startsWith(".github/actions/");

  return lines.flatMap((line, index) => (line.match(HEX) ?? [])
    .filter(() => !hugoMayPin || !/hugo/i.test(labelOf(lines, index))));
};

const OWN_PIN = [
  ["names the pinned version", (text, pin) => tokenOf(pin.version).test(text)],
  ["copies a checksum from the pin file",
    (text, pin) => [...pin.hexes].some((hex) => text.includes(hex))],
  ["names a Dart Sass archive by its version",
    (text) => /dart-sass-\d+\.\d+\.\d+/i.test(text)],
  ["sets a Sass version of its own",
    (text) => /\w*sass\w*\s*[:=]\s*["']?\d+\.\d+\.\d+/i.test(text)],
  ["sets a Sass checksum of its own",
    (text) => /\w*sass\w*\s*[:=]\s*(?:>-?\s*)?["']?[0-9a-f]{64}/i.test(text)],
  ["holds a checksum that is not Hugo's",
    (text, pin, file) => strayHexes(file, text).length > 0],
];

const ownPins = (file, pin) => {
  const text = textOf(file) ?? "";

  return OWN_PIN.filter(([, holds]) => holds(text, pin, file))
    .map(([what]) => `${file} ${what}`);
};

const mentions = (file, name) => (textOf(file) ?? "").includes(name);

// A consumer reads the pin file itself, or runs one that does.
const reachesPin = (file, pin, consumers) => {
  const name = basename(pin.file);

  return mentions(file, name) || consumers.some((other) => other !== file &&
    mentions(file, other) && mentions(other, name));
};

// --- Running the setup and bin/prod in a copy -----------------------

const sandbox = (t) => {
  const box = mkdtempSync(join(tmpdir(), "nff-sass-pin-"));

  for (const dir of ["home", "tmp", "wrong-sass"]) {
    mkdirSync(join(box, dir));
  }
  t.after(() => rmSync(box, { recursive: true, force: true }));

  return box;
};

const executable = (path, text) => writeFileSync(path, text, { mode: 0o755 });

const versionJson = (version) => [
  "    echo '{'",
  "    echo '  \"protocolVersion\": \"3.4.0\",'",
  `    echo '  "compilerVersion": "${version}",'`,
  `    echo '  "implementationVersion": "${version}",'`,
  "    echo '  \"implementationName\": \"dart-sass\",'",
  "    echo '  \"id\": 0'",
  "    echo '}' ;;",
].join("\n");

// Answers Dart Sass's two version questions and refuses everything
// else, so a build that runs it fails.
const versionAnswers = (version, refusal) => `case "$*" in
  *--embedded*--version*)
${versionJson(version)}
  *--version*) echo ${version} ;;
  *) echo "${refusal}" >&2; exit 64 ;;
esac
`;

// A different Dart Sass first on PATH, as Homebrew's 2.2.0 is.
const wrongSass = (box) => executable(join(box, "wrong-sass", "sass"),
  `#!/bin/sh
# A test's stand-in for a Dart Sass other than the pinned one.
${versionAnswers("2.2.0", "the wrong sass ran: $0")}`);

const LAUNCHER = `#!/bin/sh
# A test archive's stand-in for Dart Sass's launcher: runs src/dart on
# src/sass.snapshot beside it, as the real one does.
self=$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")
here=$(dirname "$self")
exec "$here/src/dart" "$here/src/sass.snapshot" "$@"
`;

// A well-formed archive in a Dart Sass release's layout, reporting the
// pinned version. Its checksum is its own, never the pin's.
const fixtureArchive = (box, version) => {
  const stage = join(box, "stage");
  const top = join(stage, "dart-sass");

  mkdirSync(join(top, "src"), { recursive: true });
  executable(join(top, "sass"), LAUNCHER);
  executable(join(top, "src", "dart"), `#!/bin/sh
# A test archive's stand-in for the Dart VM.
shift
${versionAnswers(version, `a test stand-in for Dart Sass ${version}`)}`);
  writeFileSync(join(top, "src", "sass.snapshot"), "stand-in\n");
  writeFileSync(join(top, "src", "LICENSE"), "stand-in\n");
  const file = join(box, "archive.tar.gz");
  const made = spawnSync("tar", ["-czf", file, "-C", stage, "dart-sass"],
    { env: { ...process.env, COPYFILE_DISABLE: "1" }, encoding: "utf8" });

  assert.equal(made.status, 0, made.stderr);
  rmSync(stage, { recursive: true });
  const bytes = readFileSync(file);

  return { bytes, sha: createHash("sha256").update(bytes).digest("hex") };
};

const copiedFiles = (pin, setupFiles) => {
  const dirs = setupFiles.map(dirname).filter((dir) => dir !== ".");
  const named = new Set([pin.file, "package.json", ".npmrc", ".nvmrc",
    ...setupFiles]);

  return tracked.filter((file) => named.has(file) ||
    file.startsWith("bin/") || dirs.some((dir) => file.startsWith(`${dir}/`)));
};

const linkModules = (repo) => {
  const modules = join(repo, "node_modules");

  mkdirSync(join(modules, ".bin"), { recursive: true });
  for (const entry of readdirSync(join(root, "node_modules"))
    .filter((name) => !name.startsWith("."))) {
    symlinkSync(join(root, "node_modules", entry), join(modules, entry));
  }
};

const makeCopy = (box, files) => {
  const repo = join(box, "repo");

  for (const file of files) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    cpSync(join(root, file), join(repo, file));
  }
  linkModules(repo);

  return repo;
};

const serve = async (t, bytes) => {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    response.writeHead(200, { "content-type": "application/gzip",
      "content-length": bytes.length });
    response.end(bytes);
  });

  await new Promise((ready) => {
    server.listen(0, "127.0.0.1", ready);
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  return { url: `http://127.0.0.1:${server.address().port}`, requests };
};

// The PATH a shell has, without the node_modules/.bin npm adds.
const ambientPath = () => (process.env.PATH ?? "").split(":")
  .filter((dir) => dir && !dir.includes("node_modules/.bin"));

const childEnv = (box, extra = {}, front = []) => ({
  PATH: [...front, join(box, "wrong-sass"), nodeDir, ...ambientPath()]
    .join(":"),
  HOME: join(box, "home"),
  TMPDIR: join(box, "tmp"),
  ...DEAD_NETWORK,
  ...NPM_QUIET,
  ...extra,
});

// Async, so the server in this process can answer while it runs.
const run = (command, args, options) => new Promise((resolve) => {
  const child = spawn(command, args, { ...options, stdio: "pipe" });
  let out = "";
  const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);

  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  child.on("error", (error) => { out += error.message; });
  child.on("close", (status) => {
    clearTimeout(timer);
    resolve({ status, out });
  });
});

const runSetup = (repo, setup, env) =>
  run(npm, ["run", "--silent", setup.event], { cwd: repo, env });

const walk = (dir, base = dir) => readdirSync(dir, { withFileTypes: true })
  .flatMap((entry) => {
    const path = join(dir, entry.name);
    const relative = path.slice(base.length + 1);

    return entry.isDirectory() ? [relative, ...walk(path, base)] : [relative];
  });

const tree = (box) => new Set(["repo", "home", "tmp"]
  .flatMap((dir) => walk(join(box, dir)).map((path) => `${dir}/${path}`)));

const sassLeft = (box, before) => [...tree(box)]
  .filter((path) => !before.has(path) && /sass/i.test(path));

const installed = (repo) => join(repo, "node_modules", ".bin", "sass");

const versionOf = (sass) => spawnSync(sass, ["--version"],
  { encoding: "utf8" }).stdout?.trim();

// A sass that answers --version, wherever it came from.
const runs = (sass) => spawnSync(sass, ["--version"]).status === 0;

// The release after this one, for a pin that has moved on.
const nextVersion = (version) =>
  version.replace(/\d+$/, (patch) => String(Number(patch) + 1));

// A checksum no archive served here has.
const OTHER_SHA = createHash("sha256").update("another archive")
  .digest("hex");

// Makes a process report an Intel Mac, for which the pin has no archive.
const INTEL_MAC = `import os from "node:os";
import { syncBuiltinESMExports } from "node:module";

Object.defineProperty(process, "platform", { value: "darwin" });
Object.defineProperty(process, "arch", { value: "x64" });
os.platform = () => "darwin";
os.arch = () => "x64";
os.machine = () => "x86_64";
os.type = () => "Darwin";
syncBuiltinESMExports();
`;

const INTEL_UNAME = `#!/bin/sh
# A test's stand-in for uname on an Intel Mac.
case "$*" in
  *-a*) echo "Darwin stand-in 24.0.0 Darwin Kernel x86_64" ;;
  *-s*m*|*-m*s*) echo "Darwin x86_64" ;;
  *-m*) echo x86_64 ;;
  *-p*) echo i386 ;;
  *) echo Darwin ;;
esac
`;

const intelMac = (box) => {
  const dir = join(box, "intel-mac");

  mkdirSync(dir);
  executable(join(dir, "uname"), INTEL_UNAME);
  writeFileSync(join(dir, "platform.mjs"), INTEL_MAC);

  return { dir, preload: pathToFileURL(join(dir, "platform.mjs")).href };
};

// --- Building the site the way an npm script does -------------------

const hasHugo = spawnSync("hugo", ["version"]).status === 0;

// The PATH npm gives a script run in this repository.
const npmScriptPath = (env) => {
  const shown = spawnSync(npm, ["run", "--silent", "env"],
    { cwd: root, env, encoding: "utf8" });

  assert.equal(shown.status, 0, shown.stderr);

  return shown.stdout.match(/^PATH=(.*)$/m)[1];
};

// The Dart Sass version Hugo finds on a PATH.
const hugoSass = (path) => spawnSync("hugo", ["env"],
  { env: { PATH: path, HOME: process.env.HOME }, encoding: "utf8" })
  .stdout.match(/dart-sass\/implementation="([^"]+)"/)?.[1];

const buildSite = (box, path) => spawnSync("hugo", ["--gc", "--quiet",
  "--environment", "production", "-d", join(box, "public")], {
  cwd: root, encoding: "utf8",
  env: { PATH: path, HOME: process.env.HOME,
    HUGO_RESOURCEDIR: join(box, "resources"),
    HUGO_CACHEDIR: join(box, "cache") },
});

// Homebrew's Dart Sass 2 is the sass a shell on this Mac finds.
const brewSass2 = () => {
  if (process.platform !== "darwin") return false;
  const found = spawnSync("sass", ["--version"],
    { env: { PATH: ambientPath().join(":") }, encoding: "utf8" });

  return found.status === 0 && Number(found.stdout.split(".")[0]) >= 2;
};

// --- The criteria ---------------------------------------------------

describe("#1128: one pinned Dart Sass for the Mac, CI and Netlify",
  { timeout: 300_000 }, () => {
    it("The Dart Sass version and its checksums are in one file, and a " +
      "test fails when `bin/prod`, the CI setup action or the local " +
      "setup names a version or checksum of its own", () => {
      const pin = findPin();

      assert.ok(PLATFORM_WORDS.every((words) => words.test(pin.text)),
        `${pin.file} holds the checksums of the Linux x64 and macOS ` +
        "arm64 archives");
      const consumers = ["bin/prod", ...ciActions, ...localSetup().files]
        .filter((file) => file !== pin.file);

      assert.deepEqual(consumers.flatMap((file) => ownPins(file, pin)), []);
      assert.deepEqual(consumers
        .filter((file) => mentions(file, "dart-sass"))
        .filter((file) => !reachesPin(file, pin, consumers)), [],
      `each of these that fetches Dart Sass reads ${pin.file}`);
    });

    it("After `npm ci` on a Mac with a different `sass` on `PATH`, a " +
      "site build started by an npm script uses the pinned version", {
      skip: !hasHugo && "Hugo is not installed here",
    }, (t) => {
      const pin = findPin();
      const box = sandbox(t);

      wrongSass(box);
      const path = npmScriptPath({
        PATH: [join(box, "wrong-sass"), nodeDir, ...ambientPath()].join(":"),
        HOME: process.env.HOME, ...NPM_QUIET,
      });

      assert.equal(hugoSass(path), pin.version,
        `Hugo, on an npm script's PATH, finds Dart Sass ${pin.version}`);
      const built = buildSite(box, path);

      assert.equal(built.status, 0, built.stderr);
    });

    it("A tampered or wrong archive is refused: the setup exits non-zero, " +
      "names the mismatch, and leaves no `sass` behind", async (t) => {
      const pin = findPin();
      const setup = localSetup();
      const box = sandbox(t);
      const archive = fixtureArchive(box, pin.version);

      assert.ok(!pin.hexes.has(archive.sha));
      wrongSass(box);
      const repo = makeCopy(box, copiedFiles(pin, setup.files));
      const server = await serve(t, archive.bytes);
      const before = tree(box);
      const result = await runSetup(repo, setup,
        childEnv(box, { [DOWNLOAD_SEAM]: server.url }));

      assert.ok(server.requests.length > 0,
        `the setup fetched the archive from ${DOWNLOAD_SEAM}\n${result.out}`);
      assert.notEqual(result.status, 0, result.out);
      assert.match(result.out, CHECKSUM_WORDS);
      assert.match(result.out, MISMATCH_WORDS);
      assert.deepEqual(sassLeft(box, before), [], result.out);
    });

    it("A tampered or wrong archive is refused: the setup exits non-zero, " +
      "names the mismatch, and leaves no `sass` behind, also over an " +
      "older Dart Sass already unpacked", async (t) => {
      const pin = findPin();
      const setup = localSetup();
      const box = sandbox(t);
      const archive = fixtureArchive(box, pin.version);

      wrongSass(box);
      const repo = makeCopy(box, copiedFiles(pin, setup.files));
      const pinFile = join(repo, pin.file);

      // First the pinned release, unpacked from this archive.
      writeFileSync(pinFile, pin.text.replaceAll(HEX, archive.sha));
      const server = await serve(t, archive.bytes);
      const env = childEnv(box, { [DOWNLOAD_SEAM]: server.url });
      const first = await runSetup(repo, setup, env);

      assert.equal(versionOf(installed(repo)), pin.version, first.out);
      // Then the pin moves on to a release this archive is not.
      writeFileSync(pinFile, pin.text
        .replaceAll(pin.version, nextVersion(pin.version))
        .replaceAll(HEX, OTHER_SHA));
      server.requests.length = 0;
      const result = await runSetup(repo, setup, env);

      assert.ok(server.requests.length > 0,
        `the setup fetched the archive from ${DOWNLOAD_SEAM}\n${result.out}`);
      assert.notEqual(result.status, 0, result.out);
      assert.match(result.out, CHECKSUM_WORDS);
      assert.match(result.out, MISMATCH_WORDS);
      assert.equal(runs(installed(repo)), false, "no runnable sass is left " +
        `in node_modules/.bin\n${result.out}`);
    });

    it("The setup is a no-op, with no download, when the pinned version " +
      "is already unpacked", async (t) => {
      const pin = findPin();
      const setup = localSetup();
      const box = sandbox(t);
      const archive = fixtureArchive(box, pin.version);

      wrongSass(box);
      const repo = makeCopy(box, copiedFiles(pin, setup.files));

      // The copy's pin names this archive, so the first run takes it.
      writeFileSync(join(repo, pin.file),
        pin.text.replaceAll(HEX, archive.sha));
      const server = await serve(t, archive.bytes);
      const env = childEnv(box, { [DOWNLOAD_SEAM]: server.url });
      const first = await runSetup(repo, setup, env);

      assert.equal(first.status, 0, first.out);
      assert.ok(server.requests.length > 0, first.out);
      assert.equal(versionOf(installed(repo)), pin.version, first.out);
      server.requests.length = 0;
      const second = await runSetup(repo, setup, env);

      assert.equal(second.status, 0, second.out);
      assert.deepEqual(server.requests, [], second.out);
      assert.equal(versionOf(installed(repo)), pin.version, second.out);
    });

    it("An unsupported platform gets a clear refusal that names the " +
      "platform", async (t) => {
      const pin = findPin();
      const setup = localSetup();
      const box = sandbox(t);
      const archive = fixtureArchive(box, pin.version);

      wrongSass(box);
      const repo = makeCopy(box, copiedFiles(pin, setup.files));
      const server = await serve(t, archive.bytes);
      const mac = intelMac(box);
      const result = await runSetup(repo, setup, childEnv(box, {
        [DOWNLOAD_SEAM]: server.url, NODE_OPTIONS: `--import=${mac.preload}`,
      }, [mac.dir]));

      assert.notEqual(result.status, 0, result.out);
      assert.match(result.out, /darwin|macos/i);
      assert.match(result.out, /x64|x86_64|amd64|intel/i);
      assert.equal(existsSync(installed(repo)), false, result.out);
    });

    it("`bin/prod` refuses an archive whose checksum does not match",
      async (t) => {
        const pin = findPin();
        const box = sandbox(t);
        const archive = fixtureArchive(box, pin.version);

        assert.ok(!pin.hexes.has(archive.sha));
        wrongSass(box);
        const repo = makeCopy(box,
          copiedFiles(pin, setups[0]?.files ?? []));
        const server = await serve(t, archive.bytes);
        const result = await run(join(repo, "bin", "prod"), [], {
          cwd: repo, env: childEnv(box, { [DOWNLOAD_SEAM]: server.url }),
        });

        assert.ok(server.requests.length > 0,
          `bin/prod fetched the archive from ${DOWNLOAD_SEAM}\n${result.out}`);
        assert.notEqual(result.status, 0, result.out);
        assert.match(result.out, CHECKSUM_WORDS);
        assert.doesNotMatch(result.out, /command not found/i);
        assert.equal(existsSync(installed(repo)), false, result.out);
      });

    // The spec: "Every place that builds the site outside an npm script
    // (tests that start Hugo, bin/dev) finds the pinned sass first."
    // Netlify's build runs `bin/prod && hugo --gc` in one shell, so the
    // sass bin/prod finds on its PATH is the one Hugo will run.
    it("Every place that builds the site outside an npm script finds the " +
      "pinned `sass` first: `bin/prod` refuses another `sass` ahead of " +
      "it on PATH", async (t) => {
      const pin = findPin();
      const box = sandbox(t);
      const archive = fixtureArchive(box, pin.version);

      wrongSass(box);
      const repo = makeCopy(box, copiedFiles(pin, setups[0]?.files ?? []));

      writeFileSync(join(repo, pin.file),
        pin.text.replaceAll(HEX, archive.sha));
      const server = await serve(t, archive.bytes);
      const pinned = join(repo, "node_modules", ".bin");
      const prod = (front) => run(join(repo, "bin", "prod"), [], {
        cwd: repo,
        env: childEnv(box, { [DOWNLOAD_SEAM]: server.url }, front),
      });
      const first = await prod([pinned]);

      assert.equal(first.status, 0,
        `bin/prod passes with the pinned sass first\n${first.out}`);
      assert.equal(versionOf(installed(repo)), pin.version, first.out);
      // The stand-in reports 2.2.0, as Homebrew's Dart Sass does.
      const result = await prod([join(box, "wrong-sass"), pinned]);

      assert.notEqual(result.status, 0, result.out);
      assert.ok(result.out.includes("2.2.0"),
        `bin/prod names the sass ahead on PATH, 2.2.0\n${result.out}`);
      assert.ok(result.out.includes(pin.version),
        `bin/prod names the pinned ${pin.version}\n${result.out}`);
    });

    // The hook runs `env -i PATH="$PATH" HOME="$HOME" npm run --silent
    // check`, whose tests build the site on the PATH npm gives them.
    // This builds the site that way, on the PATH a shell on this Mac
    // has, with Homebrew's Dart Sass 2 left where it is. Only Node's
    // folder goes first, as mise's shims put it in the repository. The
    // hook itself is not run: it runs this suite. The lead confirms the
    // box by committing on the Mac with no PATH change.
    it("The commit hook on the Mac passes with Homebrew's Dart Sass 2 " +
      "installed and no `PATH` change by hand", {
      skip: !(hasHugo && brewSass2()) &&
        "needs Hugo and Homebrew's Dart Sass 2 on a Mac's PATH",
    }, (t) => {
      const pin = findPin();
      const box = sandbox(t);
      const path = npmScriptPath({
        PATH: [nodeDir, ...ambientPath()].join(":"),
        HOME: process.env.HOME, ...NPM_QUIET,
      });

      assert.equal(hugoSass(path), pin.version,
        `Hugo, under the hook's npm, finds Dart Sass ${pin.version}`);
      const built = buildSite(box, path);

      assert.equal(built.status, 0, built.stderr);
    });

    it("`CLAUDE.md` says where local Dart Sass comes from", () => {
      const pin = findPin();
      const setup = localSetup();
      const namesSetup = (block) => /npm (ci|install)/.test(block) ||
        block.includes(`\`${setup.event}\``) ||
        setup.files.some((file) => block.includes(basename(file)));
      const blocks = readFileSync(join(root, "CLAUDE.md"), "utf8")
        .split(/\n\s*\n/)
        .filter((block) => /dart sass/i.test(block) && namesSetup(block) &&
          block.includes(basename(pin.file)));

      assert.ok(blocks.length > 0, "a paragraph of CLAUDE.md names Dart " +
        `Sass, the local setup and ${pin.file}`);
    });
  });
