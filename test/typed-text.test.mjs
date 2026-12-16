// Typed digits in lib/typed-text.mjs, broken where the criteria tests
// of #1066 do not look: an unbroken run, a line break between digits.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  typed, unmarked,
} from "../netlify/functions/lib/typed-text.mjs";

const ZW = String.fromCharCode(0x200b);
const PRIVATE = /[\ue000-\uf8ff]/u;
const made = (s) => unmarked({ text: typed(s), html: typed(s) });

test("a run of digits with nothing between is broken every four",
  () => {
    const { text, html } = made("12345678901");

    assert.equal(text, `1234${ZW}5678${ZW}901`);
    assert.equal(html, "123<span>4</span>567<span>8</span>901");
  });

test("a line break between digits is left alone, and no mark is left",
  () => {
    const { text, html } = made("401\n555");

    assert.equal(text, "401\n555");
    assert.ok(!PRIVATE.test(html), html);
  });

test("a year and a short number are left whole", () => {
  assert.equal(made("Room 2025").text, "Room 2025");
});
