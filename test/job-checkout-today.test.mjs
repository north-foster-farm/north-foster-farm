// Checkout's answers stay what they were before phase 5
// (docs/resumable-jobs.md, "Checkout": every answer the customer gets is
// the one today's code gives, byte for byte). Each case's status and
// body were captured from today's code into test/job-checkout-today.json;
// these pass before the build and must pass after it.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { CASES, TODAY } from "./job-checkout-cases.mjs";
import { answerOf } from "./job-checkout-kit.mjs";

const WHAT = {
  card: "a paid card order",
  wallet: "a paid wallet order",
  cashapp: "a paid Cash App order",
  covered: "an order gift card money covers",
  family: "a family order",
  venmoCreate: "Venmo's create",
  venmoCapture: "Venmo's capture",
  declined: "a declined card",
  changedTotal: "a total changed since the page priced it",
  balanceChanged: "a balance moved since the page priced it",
  closedDate: "a date no longer offered",
  inFlight: "a retry while the first is still paying",
  alreadyPaid: "a submission already paid",
  unreachable: "Square that cannot be reached",
  notRetryable: "a failure that will not be retried",
  unknownPaypal: "a Venmo capture of a PayPal order not this one's",
  choose: "store credit that does not cover the order",
  missingPaypal: "a Venmo capture with no PayPal order",
  venmoStage: "a Venmo stage the page never sends",
  noCard: "a card payment with no card",
  closing: "a ledger closing at the spend",
  moving: "a ledger moving at the spend",
  short: "a balance short at the spend",
  found: "a later attempt finding attempt 1's payment",
  foundOther: "a later attempt finding a payment for another amount",
  sameAgain: "the same attempt again after its record was lost",
  passRefused: "a pass nobody issued",
};

describe("checkout answers as before phase 5", () => {
  beforeEach((t) => {
    for (const level of ["log", "info", "warn", "error"]) {
      t.mock.method(console, level, () => {});
    }
  });

  for (const [name, what] of Object.entries(WHAT)) {
    it(`today's answer: ${what}`, async () => {
      const { answer } = await CASES[name]();

      assert.deepEqual(answerOf(answer), TODAY[name]);
    });
  }

  it("covers every case", () => {
    assert.deepEqual(Object.keys(WHAT).sort(), Object.keys(CASES).sort());
  });
});
