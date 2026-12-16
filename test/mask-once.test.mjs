// The masking rule's test (James, #496: never log or send a full email
// address, and mask each part keeping its first three and last three
// characters): an address is masked exactly once, whatever surrounds
// it. Written by an agent that does not build the mask, from the rule
// as lib/mask.mjs documents it, never from what it prints today.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { exposed, maskText } from "../netlify/functions/lib/mask.mjs";

// The standard form, from the documented rule: the part before the @
// and the domain are masked apart, each keeping its first three and
// last three characters with an asterisk for every one between, and a
// part of six or fewer is all asterisks (abcdefgh@example.com becomes
// abc**fgh@exa*****com).
const KEEP = 3;
const part = (s) => (s.length <= 2 * KEEP ? "*".repeat(s.length)
  : `${s.slice(0, KEEP)}${"*".repeat(s.length - 2 * KEEP)}${s.slice(-KEEP)}`);
const standard = (address) => {
  const at = address.lastIndexOf("@");

  return `${part(address.slice(0, at))}@${part(address.slice(at + 1))}`;
};

// Addresses short and long, with parts of three characters or fewer,
// of six, and of more.
const ADDRESSES = [
  "a@b.co", "ab@cd.io", "abc@def.com", "pat@example.com",
  "victim@example.com", "abcdef@ghijkl.org", "abcdefg@hijklmn.org",
  "abcdefgh@example.com", "pat.example@gmail.com", "pat.longer@example.com",
];
const OTHER = "sam.other@example.org";

// Each way a whole address may sit in text: `wrap(address)`.
const SURROUNDS = {
  "between single stars": (a) => `note *${a}* here`,
  "after a star": (a) => `note *${a} here`,
  "before a star": (a) => `note ${a}* here`,
  "between double stars": (a) => `**${a}**`,
  "between underscores with stars": (a) => `see _*${a}*_ now`,
  "at the start of the text": (a) => `*${a}* asked`,
  "at the end of the text": (a) => `asked by *${a}*`,
  "inside a bold span": (a) => `**the order of ${a} failed**`,
  "beside another masked address": (a) => `${standard(OTHER)}*${a}*`,
  "beside another, starred": (a) => `*${standard(OTHER)}* and *${a}*`,
};

describe("masking", () => {
  it("An address is masked exactly once, whatever surrounds it", async (t) => {
    await t.test("a whole address, in the standard form", () => {
      for (const [where, wrap] of Object.entries(SURROUNDS)) {
        for (const address of ADDRESSES) {
          const out = maskText(wrap(address));

          assert.equal(out, wrap(address).replace(address, standard(address)),
            `${where}: ${address}`);
          assert.ok(!out.includes(address), `${where}: ${address} whole`);
          assert.equal(exposed(wrap(address)), true,
            `${where}: ${address} seen as exposed`);
          assert.equal(exposed(out), false, `${where}: ${address} masked`);
        }
      }
    });

    await t.test("an address masked already is left as it is", () => {
      for (const address of ADDRESSES) {
        const once = maskText(address);

        assert.equal(once, standard(address), `${address}: masked`);
        assert.equal(maskText(once), once, `${address}: masked again`);
        assert.equal(maskText(standard(address)), standard(address),
          `${address}: the standard form`);
        assert.equal(exposed(standard(address)), false,
          `${address}: the standard form, not exposed`);
      }
    });

    await t.test("one masked and one whole: only the whole one", () => {
      for (const address of ADDRESSES) {
        const text = `${standard(OTHER)} and ${address}`;

        assert.equal(maskText(text),
          `${standard(OTHER)} and ${standard(address)}`, address);
        assert.equal(exposed(text), true, `${address}: exposed`);
      }
    });
  });
});
