#!/usr/bin/env node
// Every fact the site repeats has one source, in data/, and every page,
// email and script reads it from there (Q21b, #233). This check derives
// the known values from those files and finds any literal copy of one
// elsewhere, so a fee, a day or an address can't change in one place
// and not another. test/facts.test.mjs runs it with the suite, which
// CI runs as lint-and-test. `node bin/facts/check.mjs` prints what it
// finds.
//
// Comments may name a value to explain the code; only what a reader
// could see is checked. Dated news posts keep the facts of their day
// and are not checked.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildModel, whenOf,
} from "../../assets/scripts/order/lib/events.mjs";
import { dayName } from "../../assets/scripts/order/lib/zoned.mjs";
import { TTL as sessionCacheTtl } from "../../assets/scripts/session/cache.js";
import { span } from "../../netlify/functions/lib/launch.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const json = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));

// The files that show a customer something.
const SCOPE = [
  /^content\/(?!news\/).*\.md$/,
  /^layouts\/.*\.(html|md|txt|xml|json)$/,
  /^assets\/scripts\/.*\.m?js$/,
  /^netlify\/.*\.mjs$/,
  /^data\/emails\/.*\.json$/,
];

// Where a known value belongs, with the reason: a whole file, or only
// its lines that hold `text`.
const ALLOWED = [
  { file: "layouts/partials/weekday.html",
    why: "the weekday names themselves" },
  { file: "netlify/functions/lib/review.mjs",
    why: "a pattern that matches any weekday a farmer types" },
  { file: "netlify/functions/lib/library.mjs",
    why: "sample records for the email previews, not facts" },
  { file: "content/privacy.md", text: "deletes log lines",
    why: "Axiom's own retention, not ours" },
  { file: "content/privacy.md", text: "encrypted backups",
    why: "how long a backup is kept (D-189), not the session length" },
  { file: "netlify/functions/lib/templates.mjs", text: "Jobs runs",
    why: "the jobs schedule in netlify.toml, not a customer fact" },
  { file: "content/about.md", text: "giant chicken suit",
    why: "where a photo was taken" },
];

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const word = (s) => new RegExp(`(?<![\\w$])${escape(s)}(?![\\w])`);
// A weekday, "Thursday" or "Thursdays".
const days = (s) => new RegExp(`(?<!\\w)${s}s?(?!\\w)`);
// Templates and code, which can read data/. Content can't in its
// front matter, and its copy names the farm as prose.
const CODE = /^(layouts|assets|netlify)\//;

// A quote as a copy might write it: straight, escaped, curly or an
// HTML entity, by name, decimal or hex.
const ENTITY = "&(?:quot|apos|[lr][ds]quo|#3[49]|#x2[27]);";
const QUOTE = `(?:\\\\?["'“”‘’]|${ENTITY})`;

// The credit email's sentence, which every email that gives credit
// reads (James, 2026-12-21: an approved wording holds everywhere),
// found in any case and any quotes in every file but its source.
const useCreditFact = () => {
  const source = "data/emails/credit.json";

  return { fact: "use credit", source, value: json(source).useCredit,
    pattern: new RegExp(`select ${QUOTE}Use credit${QUOTE}`, "i"),
    only: new RegExp(`^(?!${escape(source)}$)`) };
};

// What to look for, derived from the sources, each with where it
// belongs.
export const knownFacts = () => {
  const company = json("data/company.json");
  const terms = json("data/delivery.json");
  const { series } = json("data/series.json");
  const { locations } = json("data/locations.json");
  const markets = buildModel(locations, series).series
    .filter((s) => s.kind === "market").map((s) => {
      const loc = locations.find((l) => l.code === s.location);

      return {
        name: s.name, when: whenOf(s),
        where: [loc.name !== loc.street && loc.name, loc.street, loc.city]
          .filter(Boolean).join(", "),
      };
    });
  const facts = [];
  // `only`, when given, limits the files the value is looked for in.
  const add = (fact, source, value, pattern = word(value), only) =>
    facts.push({ fact, source, value: String(value), pattern, only });

  const c = "data/company.json";
  add("farm name", c, company.name, word(company.name), CODE);
  const [area, exchange, line] =
    company.phone.plain.replace(/^\+1/, "").match(/(\d{3})(\d{3})(\d{4})/)
      .slice(1);
  add("phone", c, company.phone.display,
    new RegExp(`\\(?${area}\\)?[-. ]?${exchange}[-. ]${line}`));
  add("phone", c, company.phone.plain);
  add("email", c, company.email);
  const domain = company.email.split("@")[1];
  add("email", c, `@${domain}`, new RegExp(`\\w@${escape(domain)}`));
  add("farm address", c, company.address.street);
  add("farm address", c, company.address.short);
  add("Venmo", c, `venmo.com/u/${company.venmo}`);

  const d = "data/delivery.json";
  const { money } = terms;
  const dollars = new Set([
    money.deliveryMinimum, money.deliveryFee, money.outsideAreaFee,
    money.feeWaivedAt,
    ...money.bulkTiers.flatMap((t) => [t.threshold, t.off]),
  ]);
  for (const n of dollars) add("money", d, `$${n}`);
  for (const g of Object.values(money.discountGroups)) {
    add("discount", d, `${g.percent}% off`);
  }
  const t = terms.delivery;
  add("delivery day", d, dayName(t.weekday), days(dayName(t.weekday)));
  add("delivery cutoff", d, dayName(t.cutoffWeekday),
    days(dayName(t.cutoffWeekday)));
  add("delivery window", d, t.window);
  add("delivery window", d, t.window.replace(" – ", " to "));
  const hold = terms.delivery.holdDays;
  add("hold", d, `${hold} days`);
  add("hold", d, `${hold}-day`);
  add("on-farm pickup", d, terms.onfarm.when);
  const drop = series.find((s) => s.kind === "drop-site");
  const dropModel = buildModel(locations, series).series
    .find((s) => s.kind === "drop-site");
  const dropWindow = dropModel.window;
  const sd = "data/series.json";
  const [site, street] = drop.place.split(", ");
  add("drop site", sd, site);
  add("drop site", sd, street);
  // The short address is the location's (a series may override it).
  add("drop site", drop.short ? sd : "data/locations.json", dropModel.short);
  add("drop site window", sd, dropWindow);
  add("drop site window", sd, dropWindow.replace(" – ", " to "));
  const start = new Date(`${drop.start}T12:00:00Z`);
  add("drop site start", sd, drop.start);
  add("drop site start", sd, start.toLocaleDateString("en-US",
    { month: "long", day: "numeric", timeZone: "UTC" }));

  const a = "data/accounts.json";
  const accounts = json(a);
  add("sign-in link", a, `${accounts.signInLinkMinutes} minutes`);
  add("session", a, `${accounts.sessionDays} days`);
  add("session cache", a, `${accounts.sessionCacheMinutes} minutes`);
  add("news invite", a, `${accounts.newsInviteDays} days`);
  add("news invite", a, `within ${span(accounts.newsInviteDays)}`);

  const m = "data/series.json";
  for (const market of markets) {
    add("market", m, market.name);
    add("market hours", m, market.when);
    add("market place", m, market.where.split(", ").slice(0, 2).join(", "));
  }

  return [...facts, useCreditFact()];
};

// Comments out, strings and markup kept, line numbers kept.
const blank = (s) => s.replace(/[^\n]/g, " ");
const visible = (file, text) => {
  let s = text
    .replace(/\{\{-?\s*\/\*[\s\S]*?\*\/\s*-?\}\}/g, blank)
    .replace(/<!--[\s\S]*?-->/g, blank);
  if (/\.m?js$/.test(file)) {
    s = s.replace(/\/\*[\s\S]*?\*\//g, blank)
      .replace(/(^|\s)\/\/.*$/gm, (all, lead) => lead + blank(all.slice(1)));
  }

  return s;
};

const trackedFiles = () => execFileSync("git", ["ls-files"],
  { cwd: ROOT, encoding: "utf8" }).split("\n")
  .filter((f) => SCOPE.some((r) => r.test(f)))
  .filter((f) => !ALLOWED.some((a) => a.file === f && !a.text));

const allowed = (file, text) =>
  ALLOWED.some((a) => a.file === file && a.text && text.includes(a.text));

// The known values in one file's text.
// -> [{ file, line, fact, source, value, text }]
export const scan = (file, source, facts = knownFacts()) => {
  const found = [];
  const here = facts.filter((f) => !f.only || f.only.test(file));
  visible(file, source).split("\n").forEach((text, i) => {
    if (allowed(file, text)) return;
    for (const f of here) {
      if (f.pattern.test(text)) {
        found.push({ file, line: i + 1, fact: f.fact, source: f.source,
          value: f.value, text: text.trim() });
      }
    }
  });

  return found;
};

export const findCopies = (files = trackedFiles()) => {
  const facts = knownFacts();

  return files.flatMap((file) =>
    scan(file, readFileSync(join(ROOT, file), "utf8"), facts));
};

// Three copies can't read data/, so they are held to it: the Netlify
// config, the site's title and the browser bundle.
export const configDrift = () => {
  const company = json("data/company.json");
  const accounts = json("data/accounts.json");
  const toml = readFileSync(join(ROOT, "netlify.toml"), "utf8");
  const hugo = readFileSync(join(ROOT, "config/production/hugo.toml"),
    "utf8");
  const drift = [];
  if (!hugo.includes(`title = "${company.name}"`)) {
    drift.push("config/production/hugo.toml: the title isn't " +
      "company.name");
  }
  if (!toml.includes(`venmo.com/u/${company.venmo}"`)) {
    drift.push("netlify.toml: the /venmo redirect isn't company.venmo");
  }
  if (sessionCacheTtl !== accounts.sessionCacheMinutes * 60_000) {
    drift.push("assets/scripts/session/cache.js: TTL isn't " +
      "accounts.sessionCacheMinutes");
  }

  return drift;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = findCopies();
  for (const f of found) {
    console.log(`${f.file}:${f.line}: ${f.fact} "${f.value}" (${f.source})` +
      `\n    ${f.text.slice(0, 120)}`);
  }
  for (const d of configDrift()) console.log(d);
  process.exitCode = found.length || configDrift().length ? 1 : 0;
}
