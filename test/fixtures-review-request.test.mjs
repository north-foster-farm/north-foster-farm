// The implementer's own test beside criteria 23 and 24
// (test/fixtures-review.test.mjs): the same source_id rule holds on the
// request side, which our code sends with the recorder's Venmo stand-in.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { toReview } from "../bin/fixtures/scrub";

const PAYMENT = new URL("fixtures/square/payment-external.json",
  import.meta.url);
const PATH = "request.body.external_details.source_id";

const listed = (value) => {
  const json = JSON.parse(readFileSync(PAYMENT, "utf8"));

  json.request.body["external_details"]["source_id"] = value;
  json.response.payment["external_details"]["source_id"] = "FIXTURE-VENMO-1";

  return toReview(json).includes(PATH);
};

test("a request's FIXTURE- source_id is cleared, any other is listed",
  () => {
    assert.equal(listed("FIXTURE-VENMO-7"), false);
    for (const value of ["VENMO-7", "X-FIXTURE-VENMO-7", "Venmo4Hk9xPq2"]) {
      assert.equal(listed(value), true, value);
    }
  });
