// The gift card code's hold while its visitor signs in (#1095,
// assets/scripts/gift-cards/kept.mjs): the implementer's own tests of
// the holder, beside the criteria tests in giftcards-new-tab.test.mjs
// and e2e/giftcards-new-tab.spec.mjs.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  KEY, dropCode, keepCode, keptCode,
} from "../assets/scripts/gift-cards/kept.mjs";

const CODE = "ABCD-EFGH-JKLM-NPQR";
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

const read = (file) =>
  readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

// A browser's localStorage, shared by its tabs.
const browser = () => {
  const items = new Map();

  return {
    items,
    storage: () => ({
      getItem: (k) => (items.has(k) ? items.get(k) : null),
      setItem: (k, v) => items.set(k, String(v)),
      removeItem: (k) => items.delete(k),
    }),
  };
};

describe("the gift card code's hold", () => {
  it("gives the code back before the link's lifetime ends", () => {
    const { storage } = browser();

    keepCode({ storage, now: NOW, minutes: 15 }, CODE);

    assert.equal(keptCode({ storage, now: NOW + 15 * MINUTE - 1 }), CODE);
  });

  it("drops the code once the lifetime ends", () => {
    const { items, storage } = browser();

    keepCode({ storage, now: NOW, minutes: 15 }, CODE);

    assert.equal(keptCode({ storage, now: NOW + 15 * MINUTE }), "");
    assert.equal(items.has(KEY), false);
  });

  it("starts the lifetime again when kept again", () => {
    const { storage } = browser();

    keepCode({ storage, now: NOW, minutes: 15 }, CODE);
    keepCode({ storage, now: NOW + 10 * MINUTE, minutes: 15 }, CODE);

    assert.equal(keptCode({ storage, now: NOW + 20 * MINUTE }), CODE);
  });

  it("drops the hold for an empty code", () => {
    const { items, storage } = browser();

    keepCode({ storage, now: NOW, minutes: 15 }, CODE);
    keepCode({ storage, now: NOW, minutes: 15 }, "");

    assert.equal(items.has(KEY), false);
  });

  it("drops the hold when told to, and minds nothing kept", () => {
    const { items, storage } = browser();

    keepCode({ storage, now: NOW, minutes: 15 }, CODE);
    dropCode({ storage });

    assert.equal(items.has(KEY), false);
    assert.doesNotThrow(() => dropCode({ storage }));
  });

  it("keeps nothing without a positive lifetime", () => {
    for (const minutes of [0, -1, Number.NaN, undefined]) {
      const { items, storage } = browser();

      keepCode({ storage, now: NOW, minutes }, CODE);

      assert.equal(items.has(KEY), false, String(minutes));
    }
  });

  it("drops a malformed hold", () => {
    for (const raw of ["not json", "42", '{"code":""}', '{"code":"A"}',
      '{"code":7,"until":9e15}']) {
      const { items, storage } = browser();

      items.set(KEY, raw);

      assert.equal(keptCode({ storage, now: NOW }), "", raw);
      assert.equal(items.has(KEY), false, raw);
    }
  });

  it("answers with nothing when storage is blocked", () => {
    const blocked = () => {
      throw new Error("SecurityError");
    };

    assert.equal(keptCode({ storage: blocked, now: NOW }), "");
    assert.doesNotThrow(() =>
      keepCode({ storage: blocked, now: NOW, minutes: 15 }, CODE));
    assert.doesNotThrow(() => dropCode({ storage: blocked }));
  });

  it("the redeem page carries the sign-in link's lifetime", () => {
    assert.ok(read("layouts/gift-cards/single.html").includes(
      "data-gift-keep-minutes=\"{{ hugo.Data.accounts.signInLinkMinutes }}\""));
  });

  it("the redeem script keeps the code in localStorage only", () => {
    const script = read("assets/scripts/gift-cards/main.js");

    assert.match(script, /window\.localStorage/);
    assert.doesNotMatch(script, /sessionStorage/);
  });
});
