// Criteria tests for "Tailwind 0a: one breakpoints module" (#1135),
// written from its "Done when" list before the module exists. One
// test for each box, named for it.
//
// The issue leaves the module's path and export names open, so the
// tests find it by what it holds: the one tracked source file under
// assets/, data/ or config/ with an export (a JS module's, or a JSON
// file's) that maps names to the five standard widths, 576, 768,
// 992, 1200 and 1400, as numbers or as "<n>px" strings. Nested tables
// count, so `export default { breakpoints: { ... } }` is found too.
//
// The last box needs a browser at every width. What a unit test can
// hold is the one query module Node loads, the cart view's: each of
// its queries matches the same sizes as before.
//
// Held out of runs as breakpoints.criteria.mjs until the implementer
// renames it to breakpoints.test.mjs.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const SCRIPTS = "assets/scripts/";
const STANDARD = [576, 768, 992, 1200, 1400];
// The widths the scripts compared on next when the issue was filed:
// 575.98px (sm), 47.99rem (md), 992 (lg) and 1200 and 1199.98px (xl).
const USED = [576, 768, 992, 1200];

const tracked = () => execFileSync("git", ["ls-files"], {
  cwd: ROOT, encoding: "utf8",
}).split("\n").filter(Boolean);

const read = (path) => readFileSync(join(ROOT, path), "utf8");

const isSource = (path) => /^(assets|data|config)\//.test(path)
  && /\.(m?js|json)$/.test(path);

const mentionsAll = (text) => STANDARD.every(
  (width) => new RegExp(`(?<![\\d.])${width}(?![\\d.])`).test(text));

// A width as a number: 992 or "992px".
const widthOf = (value) => {
  if (typeof value === "number") return value;
  const match = typeof value === "string" && /^(\d+)px$/.exec(value.trim());
  return match ? Number(match[1]) : null;
};

const entriesOf = (value) => (value instanceof Map
  ? [...value.entries()] : Object.entries(value));

const asTable = (value) => {
  const table = new Map();
  for (const [name, raw] of entriesOf(value)) {
    const width = widthOf(raw);
    if (width !== null) table.set(name, width);
  }
  const widths = new Set(table.values());
  return STANDARD.every((width) => widths.has(width)) ? table : null;
};

const isObject = (value) => value !== null && typeof value === "object";

// The first name-to-width table in a value, depth first, three deep.
const findTable = (value, depth = 0) => {
  if (!isObject(value) || depth > 3) return null;
  const table = asTable(value);
  if (table) return table;
  for (const [, inner] of entriesOf(value)) {
    const found = findTable(inner, depth + 1);
    if (found) return found;
  }
  return null;
};

const load = async (path) => {
  if (path.endsWith(".json")) return JSON.parse(read(path));
  try {
    return await import(pathToFileURL(join(ROOT, path)).href);
  } catch {
    return null; // A page script that needs a browser to load
  }
};

// Every source file that holds a breakpoint table, with its table.
const findModules = async () => {
  const found = [];
  const candidates = tracked().filter(isSource)
    .filter((path) => mentionsAll(read(path)));
  for (const path of candidates) {
    const table = findTable(await load(path));
    if (table) found.push({ path, table });
  }
  return found;
};

const theModule = async () => {
  const modules = await findModules();
  assert.equal(modules.length, 1,
    "want one source file that maps names to 576, 768, 992, 1200 and " +
    `1400, found: ${modules.map((m) => m.path).join(", ") || "none"}`);
  return modules[0];
};

const pageScripts = () => tracked()
  .filter((path) => path.startsWith(SCRIPTS) && /\.m?js$/.test(path));

// A script reads the module when one of its import specifiers ends in
// the module's file name, with or without its extension.
const readsModule = (text, modulePath) => {
  const stem = basename(modulePath, extname(modulePath));
  const specifiers = [...text.matchAll(
    /(?:\bfrom\s*|\bimport\s*\(?\s*)["'`]([^"'`]+)["'`]/g)].map((m) => m[1]);
  return specifiers.some((spec) => basename(spec, extname(spec)) === stem);
};

// A breakpoint width written as a literal: a number inside a width
// media feature, in either syntax, or a viewport width compared with a
// number. A width read from the module (`${lg}px`) is no literal.
const UNIT = String.raw`\s*(?:px|r?em)?`;
const NUMBER = String.raw`\d*\.?\d+`;
const VIEWPORT = String.raw`(?:inner|outer|client)Width|` +
  String.raw`(?:screen|visualViewport)\.width`;
const LITERALS = [
  new RegExp(String.raw`\(\s*(?:min-|max-)?width\s*(?::|[<>]=?)\s*` +
    NUMBER, "g"),
  new RegExp(String.raw`\(\s*${NUMBER}${UNIT}\s*[<>]=?\s*width\b`, "g"),
  new RegExp(String.raw`\b(?:${VIEWPORT})\s*[<>]=?\s*${NUMBER}`, "g"),
  new RegExp(String.raw`${NUMBER}\s*[<>]=?\s*(?:window\.)?` +
    String.raw`(?:document\.documentElement\.)?(?:${VIEWPORT})\b`, "g"),
];

const widthLiterals = (text) => LITERALS
  .flatMap((pattern) => [...text.matchAll(pattern)].map((m) => m[0]));

// The media queries the cart view uses, as the issue found them, and
// a reader for width and height features good enough to compare them.
const CART_QUERIES = "assets/scripts/order/cart/view/queries.mjs";
const BEFORE = {
  COLUMN: "(min-width: 1200px)",
  SHORT: "(max-height: 500px)",
  SHEET: "(max-width: 575.98px), "
    + "(max-width: 1199.98px) and (max-height: 500px)",
};

const pixels = (amount, unit) => Number(amount) * (unit ? 16 : 1);

const AMOUNT = String.raw`(\d*\.?\d+)\s*(?:px|(r?em))?\s*\)$`;
const FEATURE = new RegExp(
  String.raw`^\(\s*(min-|max-)?(width|height)\s*:\s*${AMOUNT}`);
const RANGE = new RegExp(
  String.raw`^\(\s*(width|height)\s*([<>]=?)\s*${AMOUNT}`);

const COMPARE = {
  "min-": (have, want) => have >= want,
  "max-": (have, want) => have <= want,
  ">=": (have, want) => have >= want,
  "<=": (have, want) => have <= want,
  ">": (have, want) => have > want,
  "<": (have, want) => have < want,
};

const holds = (feature, size) => {
  if (/^(?:only\s+)?(?:all|screen)$/.test(feature)) return true;
  const plain = FEATURE.exec(feature);
  if (plain) {
    const [, side, axis, amount, unit] = plain;
    const have = size[axis];
    const want = pixels(amount, unit);
    return side ? COMPARE[side](have, want) : have === want;
  }
  const range = RANGE.exec(feature);
  assert.ok(range, `cannot read the media feature ${feature}`);
  const [, axis, sign, amount, unit] = range;
  return COMPARE[sign](size[axis], pixels(amount, unit));
};

const matches = (query, size) => query.split(",").some(
  (part) => part.split(/\band\b/).every(
    (feature) => holds(feature.trim(), size)));

const SIZES = [320, 359.5, 360, 414, 480, 575, 575.98, 576, 767, 767.5,
  768, 991, 991.5, 992, 1199, 1199.5, 1200, 1399, 1400, 1600, 1920]
  .flatMap((width) => [400, 500, 500.5, 900]
    .map((height) => ({ width, height })));

describe("#1135: one breakpoints module", () => {
  it("one module holds every breakpoint width that a script uses",
    async () => {
      const { path, table } = await theModule();
      const widths = new Set(table.values());
      for (const width of USED) {
        assert.ok(widths.has(width), `${path} has no breakpoint at ${width}`);
      }
      const readers = pageScripts().filter((script) => script !== path)
        .filter((script) => readsModule(read(script), path));
      assert.notDeepEqual(readers, [],
        `no script under ${SCRIPTS} imports ${path}`);
    });

  it("no script under assets/scripts holds a breakpoint width as a " +
    "literal, and a test fails when one appears", async () => {
    const seeded = [
      "matchMedia(\"(min-width: 992px)\")",
      "\"(max-width: 575.98px), \"",
      "const NARROW = \"(max-width: 47.99rem)\";",
      "matchMedia(\"(width >= 1200px)\")",
      "matchMedia(\"(768px <= width)\")",
      "if (window.innerWidth < 992) close();",
      "if (1400 <= document.documentElement.clientWidth) open();",
    ];
    for (const line of seeded) {
      assert.notDeepEqual(widthLiterals(line), [],
        `the check misses a literal in: ${line}`);
    }
    const clean = [
      "matchMedia(`(min-width: ${lg}px)`)",
      "matchMedia(up(\"lg\"))",
      "matchMedia(\"(prefers-reduced-motion: reduce)\")",
      "export const SHORT = \"(max-height: 500px)\";",
      "const GRAVITY = 1400;",
      "const w = Math.min(BOX.w, window.innerWidth - left);",
    ];
    for (const line of clean) {
      assert.deepEqual(widthLiterals(line), [],
        `the check flags a line with no literal: ${line}`);
    }

    const modules = await findModules();
    const own = new Set(modules.map((m) => m.path));
    const found = pageScripts().filter((path) => !own.has(path))
      .flatMap((path) => widthLiterals(read(path))
        .map((literal) => `${path}: ${literal}`));
    assert.deepEqual(found, [], "breakpoint widths written as literals");
  });

  it("a test fails when the module and Bootstrap's $grid-breakpoints " +
    "differ", async () => {
    const { path, table } = await theModule();
    const bootstrap = gridBreakpoints();
    assert.deepEqual(differences(table, bootstrap), [],
      `${path} and $grid-breakpoints differ`);

    const drifted = new Map(bootstrap).set("lg", 1000);
    assert.notDeepEqual(differences(table, drifted), [],
      "the comparison misses a moved Bootstrap breakpoint");
    const added = new Map(bootstrap).set("xxxl", 1700);
    assert.notDeepEqual(differences(table, added), [],
      "the comparison misses a breakpoint Bootstrap adds");
    const renamed = new Map(table);
    for (const [name, width] of table) {
      if (width === 768) renamed.set(name, 760);
    }
    assert.notDeepEqual(differences(renamed, bootstrap), [],
      "the comparison misses a moved module breakpoint");
  });

  it("no page looks or behaves differently at any width", async () => {
    // The cart view's queries are the one set a test can load without
    // a browser. Each must match the same sizes it matched before.
    const after = await import(pathToFileURL(join(ROOT, CART_QUERIES)).href);
    for (const [name, before] of Object.entries(BEFORE)) {
      assert.equal(typeof after[name], "string",
        `${CART_QUERIES} exports no ${name} query`);
      for (const size of SIZES) {
        assert.equal(matches(after[name], size), matches(before, size),
          `${name} changed at ${size.width} by ${size.height}: ` +
          `${after[name]}`);
      }
    }
  });
});

const BOOTSTRAP_VARIABLES = "node_modules/bootstrap/scss/_variables.scss";

// Bootstrap's $grid-breakpoints as the site's build sees them: a map
// set in the site's own stylesheets, or else Bootstrap's default.
function gridBreakpoints() {
  const own = tracked().filter((path) => path.startsWith("assets/styles/"))
    .map(read).find((text) => /\$grid-breakpoints\s*:/.test(text));
  const text = own ?? read(BOOTSTRAP_VARIABLES);
  const body = /\$grid-breakpoints\s*:\s*\(([^)]*)\)/.exec(text)[1];
  return new Map([...body.matchAll(/([\w-]+)\s*:\s*(\d+)(?:px)?/g)]
    .map(([, name, width]) => [name, Number(width)]));
}

// Tailwind names Bootstrap's xxl 2xl, and either name may be used.
const ALIASES = { xxl: ["xxl", "2xl"] };

// Where the module and Bootstrap disagree: a Bootstrap width the module
// lacks, or a name both use with different widths.
function differences(table, bootstrap) {
  const widths = new Set(table.values());
  return [...bootstrap].filter(([, width]) => width !== 0)
    .flatMap(([name, width]) => [
      ...(widths.has(width) ? [] : [`${name}: ${width} is missing`]),
      ...renamedWidths(table, name, width),
    ]);
}

function renamedWidths(table, name, width) {
  return (ALIASES[name] ?? [name])
    .filter((alias) => table.has(alias) && table.get(alias) !== width)
    .map((alias) => `${alias}: ${table.get(alias)}, ` +
      `Bootstrap's ${name} is ${width}`);
}
