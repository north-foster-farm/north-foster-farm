#!/usr/bin/env node
// Installs the Dart Sass release that dart-sass.json pins into this
// repository's node_modules/.bin (#1128), so npm scripts, the commit
// hook, the tests and bin/dev find it ahead of any other sass. npm
// install and npm ci run it (the postinstall script), bin/prod runs it
// on Netlify, and .github/actions/setup-hugo runs it in CI.
//
// It does nothing when that archive is already unpacked. Otherwise it
// removes any other sass it installed, so a failed update leaves none,
// downloads the archive for this machine, refuses one whose SHA-256
// differs from the pin before writing anything, and unpacks it beside
// node_modules/.dart-sass before renaming it into place.
// DART_SASS_BASE_URL replaces the releases URL, for the tests.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const PIN = join(ROOT, "dart-sass.json");
const MODULES = join(ROOT, "node_modules");
const UNPACKED = join(MODULES, ".dart-sass");
const MARKER = join(UNPACKED, "archive.sha256");
const LINK = join(MODULES, ".bin", "sass");
const RELEASES = "https://github.com/sass/dart-sass/releases/download";
// The system's tar, never one a PATH puts first.
const TAR = "/usr/bin/tar";
const TIMEOUT = 120_000;

// Dart Sass names its archives for macOS "macos", where Node says
// "darwin".
const OS_NAMES = { "darwin": "macos" };

const fail = (message) => {
  throw new Error(`Dart Sass setup: ${message}`);
};

// The pinned archive for this machine, or a refusal naming it.
const archiveFor = (pin) => {
  const { platform, arch } = process;
  const name = `${OS_NAMES[platform] ?? platform}-${arch}`;
  const sha = pin.sha256[name];

  if (!sha) {
    fail(`dart-sass.json pins no archive for this machine (${platform} ` +
      `${arch}, Dart Sass's ${name}). It pins: ` +
      `${Object.keys(pin.sha256).join(", ")}.`);
  }

  return { file: `dart-sass-${pin.version}-${name}.tar.gz`, sha };
};

const versionOf = (sass) => {
  if (!existsSync(sass)) return null;
  const run = spawnSync(sass, ["--version"], { encoding: "utf8" });

  return run.status === 0 ? run.stdout.trim() : null;
};

const isUnpacked = (pin, archive) => existsSync(MARKER) &&
  readFileSync(MARKER, "utf8").trim() === archive.sha &&
  versionOf(LINK) === pin.version;

const download = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) })
    .catch((error) => fail(`could not download ${url}: ` +
      `${error.cause?.message ?? error.message}.`));

  if (!response.ok) fail(`${url} answered ${response.status}.`);

  return Buffer.from(await response.arrayBuffer());
};

const verify = (bytes, archive, url) => {
  const sha = createHash("sha256").update(bytes).digest("hex");

  if (sha !== archive.sha) {
    fail(`the SHA-256 checksum of ${url} does not match dart-sass.json: ` +
      `expected ${archive.sha}, got ${sha}. Nothing was installed.`);
  }
};

// Any sass this script installed before, which is not the pinned one.
const remove = () => {
  rmSync(LINK, { force: true });
  rmSync(UNPACKED, { recursive: true, force: true });
};

// The archive holds one folder, dart-sass/, whose launcher runs the
// Dart VM and snapshot in src/ beside it, through any symlink. It is
// unpacked and checked in a folder beside node_modules/.dart-sass, then
// renamed into place with its marker, so a half-unpacked one never is.
const unpack = (bytes, pin, archive) => {
  mkdirSync(join(MODULES, ".bin"), { recursive: true });
  const staged = mkdtempSync(`${UNPACKED}-`);
  const tar = spawnSync(TAR,
    ["-xzf", "-", "--strip-components=1", "-C", staged],
    { input: bytes, encoding: "utf8" });
  const version = versionOf(join(staged, "sass"));

  if (tar.status !== 0 || version !== pin.version) {
    const found = version ? `Dart Sass ${version}` : "a sass that won't run";
    const message = `the archive unpacked to ${found}, not Dart Sass ` +
      `${pin.version}. ${tar.stderr ?? tar.error?.message ?? ""}`;

    rmSync(staged, { recursive: true, force: true });
    fail(message.trim());
  }
  writeFileSync(join(staged, "archive.sha256"), `${archive.sha}\n`);
  renameSync(staged, UNPACKED);
  symlinkSync(join("..", ".dart-sass", "sass"), LINK);
};

const install = async () => {
  const pin = JSON.parse(readFileSync(PIN, "utf8"));
  const archive = archiveFor(pin);

  if (isUnpacked(pin, archive)) {
    return `Dart Sass ${pin.version} is already in node_modules/.bin.`;
  }
  remove();
  const base = process.env.DART_SASS_BASE_URL || RELEASES;
  const url = `${base.replace(/\/+$/, "")}/${pin.version}/${archive.file}`;
  const bytes = await download(url);

  verify(bytes, archive, url);
  unpack(bytes, pin, archive);

  return `Dart Sass ${pin.version} installed in node_modules/.bin, its ` +
    "checksum matching dart-sass.json.";
};

try {
  console.log(await install());
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
