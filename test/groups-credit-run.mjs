// `bin/nff groups credit <email>`, run from its own source: its `case`
// in bin/nff's switch, given the CLI's modules, a fixed clock and an
// `out` that keeps each printed line. For giftcards-ledger.test.mjs
// and no-expiry.test.mjs.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { dollars } from "../assets/scripts/order/lib/totals.mjs";
import * as credit from "../netlify/functions/lib/credit.mjs";
import * as membership from "../netlify/functions/lib/membership.mjs";

// -> the lines the command printed.
export const groupsCredit = async (stores, email, now) => {
  const source = readFileSync(new URL("../bin/nff", import.meta.url),
    "utf8");
  const label = "case \"groups credit\":";
  const start = source.indexOf(label);

  assert.ok(start >= 0, "bin/nff has a case for groups credit");

  const end = source.indexOf("\n  case \"", start + 1);
  const body = source.slice(start + label.length, end < 0 ? undefined : end);
  const lines = [];
  const out = (value) => {
    lines.push(typeof value === "string" ? value : JSON.stringify(value));
  };
  // The command reads the clock with `new Date()`.
  class Clock extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now.getTime()]));
    }
  }
  const AsyncFunction = (async () => {}).constructor;
  const run = new AsyncFunction("rest", "flags", "stores", "credit",
    "membership", "out", "dollars", "FARM", "Date", body);

  await run([email], {}, stores, credit, membership, out, dollars,
    { role: "farm" }, Clock);

  return lines;
};
