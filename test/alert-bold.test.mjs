// A regression test for the bold mark in the farm's emails (round 3 of
// phase 5 of #1044, pull request #1078): round 2 made bold need exactly
// two stars, so a masked address's stars show as typed, and a bold
// span whose text ends in a star stopped rendering bold. Written from
// the rule, by an agent that does not build it.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  addressReview, farmAlert,
} from "../netlify/functions/lib/templates.mjs";

const PAT = "pat@example.com";
const links = { site: "https://x", admin: "https://admin.example.com" };

// The text as the HTML escapes it.
const escaped = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;");

describe("the bold mark in the farm's emails", () => {
  it("A bold span renders bold whatever its text holds, stars included,"
    + " and a masked value outside a bold span shows its stars as typed",
  async (t) => {
    // The farm's out-of-area notice puts the address in bold: one whose
    // text ends in a star, or in a masked part.
    for (const street of ["12 Main St *", "12 Main St, Unit ***"]) {
      await t.test(`the out-of-area notice: ${street}`, () => {
        const m = addressReview({ name: "Pat Example", email: PAT,
          address: { address1: street } }, { links });

        assert.ok(m.html.includes(`<strong>${escaped(street)}</strong>`),
          `bold in the HTML: ${m.html.match(/Location:[^\n]{0,80}/)?.[0]}`);
        assert.ok(m.text.includes(`Location: ${street}\n`),
          `plain in the text: ${m.text.match(/Location:[^\n]*/)?.[0]}`);
        assert.ok(!m.text.includes(`**${street}`), "no marks in the text");
      });
    }

    await t.test("a checkout alert's masked account", () => {
      const account = maskEmail(PAT);
      const m = farmAlert("job.checkout.unrecorded", {
        id: "NFF-2610-ABCDEF", account,
      }, { at: new Date("2026-10-01T12:00:00Z"), links });

      assert.ok(account.includes("**"), `a run of stars: ${account}`);
      assert.ok(m.text.includes(account), "as typed in the text");
      assert.ok(m.html.includes(escaped(account)), "as typed in the HTML");
      assert.ok(m.html.includes("<strong>job.checkout.unrecorded</strong>"),
        "the alert's own bold kept");
    });
  });
});
