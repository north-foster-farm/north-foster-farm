// The implementer's own tests for round 2 of checkout on the job base
// (docs/resumable-jobs.md, "Checkout"): the helpers the criteria tests
// reach only through a whole checkout.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fakePaymentId } from "../netlify/functions/lib/fake.mjs";
import {
  exposed, maskEmail, maskText,
} from "../netlify/functions/lib/mask.mjs";
import { farmAlert } from "../netlify/functions/lib/templates.mjs";

describe("exposed: what a job's facts may not show", () => {
  it("passes an address both of whose parts are masked", () => {
    for (const address of ["pat@example.com", "patricia.example@mail.net",
      "a@b.co"]) {
      assert.equal(exposed(maskEmail(address)), false, address);
    }
  });

  it("finds an address with a part unmasked, or a code", () => {
    assert.equal(exposed("pat@example.com"), true);
    assert.equal(exposed("pat*****ple@example.com"), true);
    assert.equal(exposed("patricia@exa*****com"), true);
    assert.equal(exposed("card ABCD EFGH JKMN PQRS"), true);
    assert.equal(exposed("card ABCDEFGHJKMNPQRS"), true);
  });

  it("passes ids and amounts", () => {
    assert.equal(exposed(JSON.stringify({ order: "NFF-2610-ZVRP5A",
      total: 2000, payment: "KkAkhdMsgzn59SZrRNI0Pd4BCPc" })), false);
  });
});

describe("a farm alert shows a masked address as it is", () => {
  it("in its text and its HTML", () => {
    const account = maskEmail("pat@example.com");
    const mail = farmAlert("job.checkout.unrecorded", { account },
      { at: new Date("2026-12-16T12:00:00Z") });

    assert.ok(mail.text.includes(account), mail.text);
    assert.ok(mail.html.includes(account));
  });

  it("still reads two stars as bold", () => {
    const mail = farmAlert("job.checkout.unrecorded", {},
      { at: new Date("2026-12-16T12:00:00Z") });

    assert.ok(mail.html.includes("<strong>job.checkout.unrecorded</strong>"));
    assert.ok(!mail.text.includes("**"));
  });
});

describe("fakePaymentId", () => {
  it("is never read as a gift card code", () => {
    for (let i = 0; i < 200; i += 1) {
      const id = fakePaymentId(`key-${i}`);

      assert.equal(maskText(id), id, id);
    }
  });
});
