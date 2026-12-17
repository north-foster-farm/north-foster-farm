// What the PDF writer (lib/pdf.mjs) learned for the gift card (#1029):
// letter spacing, the two Montserrat faces and a placed JPEG. And the
// card's embedded files, held to the files they come from. The
// implementer's own tests of its helpers: the card's criteria are in
// test/giftcards-card-signoff.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { render } from "../bin/card-assets.mjs";
import { pdf, widthOf } from "../netlify/functions/lib/pdf.mjs";

const root = join(import.meta.dirname, "..");

// A JPEG two pixels wide and one tall, cut from a corner of the farm's
// own certificate of 2026-12-12 with `sips`, its metadata removed.
const TINY = Buffer.from([
  "/9j/wAARCAABAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL",
  "/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAk",
  "M2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4",
  "eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ",
  "2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL",
  "/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAV",
  "YnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3",
  "eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX",
  "2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwAGBgYGBgYKBgYKDgoKCg4SDg4ODhIXEhISEhIX",
  "HBcXFxcXFxwcHBwcHBwcIiIiIiIiJycnJycsLCwsLCwsLCws/9sAQwEHBwcLCgsTCgoTLh8a",
  "Hy4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4u/90A",
  "BAAB/9oADAMBAAIRAxEAPwD6pooooA//2Q==",
].join(""), "base64");

const written = (draw) => {
  const doc = pdf({ title: "T" });

  doc.page();
  draw(doc);

  return doc.bytes().toString("latin1");
};

test("letter spacing widens a line by the space between its letters, " +
  "and is set back to none after it", () => {
  const plain = widthOf("ABC", { size: 10, font: "montserrat" });

  assert.equal(widthOf("ABC", { size: 10, font: "montserrat", track: 2 }),
    plain + 4, "two gaps of two points");
  assert.equal(widthOf("", { track: 2 }), 0, "nothing has no gaps");

  const out = written((doc) => doc.text("ABC", 54, 72, {
    font: "montserrat", track: 2,
  }));

  assert.match(out, /2 Tc [\d.]+ [\d.]+ Td \(ABC\) Tj 0 Tc ET/);
  assert.doesNotMatch(written((doc) => doc.text("ABC", 54, 72)), / Tc /,
    "a line with none says nothing of it");
});

test("the Montserrat faces are embedded by name, only when used", () => {
  const out = written((doc) => {
    doc.text("NO. 2026-010", 54, 72, { font: "montserrat" });
    doc.text("$25", 54, 90, { font: "montserrat-black-italic" });
  });

  assert.match(out, /\/BaseFont \/Montserrat-SemiBold\b/);
  assert.match(out, /\/BaseFont \/Montserrat-BlackItalic\b/);
  assert.doesNotMatch(written((doc) => doc.text("A", 54, 72)), /Montserrat/);
  assert.throws(() => written((doc) => doc.text("A", 54, 72, {
    font: "comic",
  })), /no font comic/);
});

test("a JPEG is placed as the file is, at the width asked and its own " +
  "proportions", () => {
  let height = 0;
  const out = written((doc) => {
    height = doc.image(TINY, 54, 72, { width: 100 });
    doc.image(TINY, 54, 300, { width: 10 });
  });

  assert.equal(height, 50, "two wide and one tall");
  assert.match(out, /\/Subtype \/Image \/Width 2 \/Height 1 \/ColorSpace /);
  assert.equal(TINY.length, 619);
  assert.ok(out.includes("/Filter /DCTDecode /Length 619 "));
  assert.ok(out.includes(TINY.toString("latin1")), "the file's own bytes");
  assert.match(out, /\/XObject << \/Im1 \d+ 0 R >>/, "held once, drawn twice");
  assert.equal(out.match(/\/Im1 Do/g).length, 2);
  assert.match(out, /q 100 0 0 50 54 670 cm \/Im1 Do Q/);
  assert.doesNotMatch(written((doc) => doc.text("A", 54, 72)), /XObject/,
    "a page with no picture is as it was");
  assert.throws(() => written((doc) => doc.image(Buffer.from("GIF89a"), 0, 0, {
    width: 10,
  })), /not a JPEG/);
});

test("the card's embedded files match the fonts they come from", () => {
  assert.equal(readFileSync(
    join(root, "netlify/functions/lib/card-assets.mjs"), "utf8"), render(),
  "run node bin/card-assets.mjs: the fonts or the signature changed");
});
