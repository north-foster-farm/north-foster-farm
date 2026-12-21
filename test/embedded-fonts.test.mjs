// Criteria tests for #1122 (Packing slip prints a spike where the bold
// comma belongs), one per "Done when" box that code can check, named
// for it. Held out of npm test as embedded-fonts.criteria.mjs; the
// implementer turns them on by renaming the file
// embedded-fonts.test.mjs.
//
// They read the PDFs as a printer gets them: every document drawn
// through the PDF writer (the packing packet with its slips, a gift
// card, the market sheet of blank cards and the gift card receipt),
// each embedded TrueType file pulled out of its /FontFile2 stream and
// read here, table by table, by code of this file's own. Each is held
// to the WOFF 1.0 file in static/fonts/ whose PostScript name its
// /FontName gives.
//
// The first box (a test print confirms the cause) was checked on
// 2026-12-19 and has no test. The last (a real slip printed on the
// farm's printer) is James's to check by eye; the test named for it
// holds the nearest thing code can see: the slip's bold date line and
// the comma glyph the printer runs.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";

import { cardPdf, sheetPdf } from "../netlify/functions/lib/giftcard-pdf.mjs";
import { receiptPdf } from "../netlify/functions/lib/giftcard-receipt.mjs";
import { samplePacket } from "../netlify/functions/lib/library.mjs";
import { packetPdf } from "../netlify/functions/lib/packing.mjs";

const FONTS = join(import.meta.dirname, "..", "static/fonts");

// The three tables that hold nothing but TrueType hinting.
const HINTING = ["fpgm", "prep", "cvt "];

// --- The documents ---------------------------------------------------

const PAYPAL = { PAYPAL_CLIENT_ID: "id", PAYPAL_CLIENT_SECRET: "secret" };
const SITE = "https://farm.example";
const CODE = "RXYZ-CARD-2345-SAMP";
const SOLD = {
  number: "2026-010", amount: 2500, status: "active", spent: [],
  claimed: null, voided: null,
  buyer: { name: "Bea Buyer", email: "bea.buyer@example.com" },
  recipient: { name: "Robin Recipient", email: "robin.r@example.com" },
  message: "Enjoy the eggs this winter", anonymous: false,
  order: "NFF-2612-K3WM", receipt: "GC-2026-010", price: 2500,
  payment: { brand: "VISA", last4: "1111" },
  soldAt: "2026-12-17T03:30:00.000Z", state: "RI",
};
const BLANKS = Array.from({ length: 9 }, (_, i) => ({
  number: `2026-${String(100 + i).padStart(3, "0")}`, amount: 0,
  status: "blank", spent: [], claimed: null, voided: null,
}));

const slips = () => {
  const { now, entries } = samplePacket();

  return packetPdf({
    entries, now, title: "Packing slips for Tue, Oct 6", day: "2026-10-06",
    env: PAYPAL,
  });
};

const DOCUMENTS = {
  "the packing packet": slips,
  "a gift card": () => cardPdf(SOLD, CODE, { site: SITE }),
  "the market sheet": () => sheetPdf(BLANKS,
    BLANKS.map((_, i) => `RXYZ-CARD-2345-SAM${"ABCDEFGHJ"[i]}`),
    { site: SITE }),
  "the gift card receipt": () => receiptPdf(SOLD),
};

// --- Reading a PDF ---------------------------------------------------

// The body of object `id`, from its "obj" line to its "endobj".
const objectAt = (raw, id) => {
  const found = new RegExp(`(?:^|\\n)${id} 0 obj\\s`).exec(raw);

  assert.ok(found, `object ${id} is in the file`);

  return raw.slice(found.index + found[0].length);
};

// A stream object's data, inflated when its dictionary says so.
const streamOf = (raw, id) => {
  const body = objectAt(raw, id);
  const start = body.indexOf("stream") + "stream".length;
  const dict = body.slice(0, start);
  const from = start + (body[start] === "\r" ? 2 : 1);
  const length = Number(/\/Length (\d+)/.exec(dict)[1]);
  const data = Buffer.from(body.slice(from, from + length), "latin1");

  return /FlateDecode/.test(dict) ? inflateSync(data) : data;
};

// Every font file a PDF embeds, as { name, file }: the descriptor's
// /FontName and the TrueType file its /FontFile2 stream holds.
const embeddedFonts = (bytes) => {
  const raw = bytes.toString("latin1");

  return [...raw.matchAll(/\/FontFile2 (\d+) 0 R/g)].map((m) => {
    const descriptor = raw.slice(raw.lastIndexOf(" 0 obj", m.index),
      m.index);
    const name = /\/FontName \/([^\s/<>[\]]+)/.exec(descriptor);

    assert.ok(name, "each embedded font file has a /FontName");

    return { name: name[1], file: streamOf(raw, m[1]) };
  });
};

// Each font's /BaseFont to the resource name a page draws it by
// ("Aller-Bold" to "F4"), from the pages' /Font dictionaries.
const fontResources = (raw) => {
  const names = {};

  for (const [, inner] of raw.matchAll(/\/Font\s*<<([^>]*)>>/g)) {
    for (const [, name, id] of inner.matchAll(/\/(\w+)\s+(\d+) 0 R/g)) {
      const base = /\/BaseFont\s*\/([^\s/<>[\]]+)/
        .exec(objectAt(raw, id).split("endobj")[0]);

      if (base) names[base[1]] = name;
    }
  }

  return names;
};

// --- Reading a font --------------------------------------------------

const tag = (b, at) => b.toString("latin1", at, at + 4);

// A TrueType file's tables, by tag.
const sfntTables = (file) => {
  assert.equal(file.readUInt32BE(0), 0x00010000, "a TrueType file");

  return new Map(Array.from({ length: file.readUInt16BE(4) }, (_, i) => {
    const at = 12 + i * 16;
    const offset = file.readUInt32BE(at + 8);

    return [tag(file, at),
      file.subarray(offset, offset + file.readUInt32BE(at + 12))];
  }));
};

// A WOFF 1.0 file's tables, by tag, each inflated when stored smaller.
const woffTables = (woff) => {
  assert.equal(tag(woff, 0), "wOFF", "a WOFF 1.0 file");

  return new Map(Array.from({ length: woff.readUInt16BE(12) }, (_, i) => {
    const at = 44 + i * 20;
    const offset = woff.readUInt32BE(at + 4);
    const stored = woff.subarray(offset, offset + woff.readUInt32BE(at + 8));

    return [tag(woff, at), stored.length < woff.readUInt32BE(at + 12)
      ? inflateSync(stored) : stored];
  }));
};

// The PostScript name (name id 6), from its Windows or Mac record.
const postscriptName = (tables) => {
  const name = tables.get("name");
  const strings = name.readUInt16BE(4);
  const records = Array.from({ length: name.readUInt16BE(2) },
    (_, i) => 6 + i * 12).filter((at) => name.readUInt16BE(at + 6) === 6);
  const read = (at) => {
    const start = strings + name.readUInt16BE(at + 10);
    const raw = name.subarray(start, start + name.readUInt16BE(at + 8));

    return name.readUInt16BE(at) === 3
      ? Buffer.from(raw).swap16().toString("utf16le") : raw.toString("latin1");
  };
  const at = records.find((r) => [1, 3].includes(name.readUInt16BE(r)));

  return at === undefined ? null : read(at);
};

const glyphCount = (tables) => tables.get("maxp").readUInt16BE(4);

// Each glyph's bytes in glyf, by glyph id; an empty glyph is empty.
const glyphData = (tables) => {
  const loca = tables.get("loca");
  const glyf = tables.get("glyf");
  const long = tables.get("head").readInt16BE(50) === 1;
  const at = (i) => (long ? loca.readUInt32BE(i * 4)
    : loca.readUInt16BE(i * 2) * 2);

  return Array.from({ length: glyphCount(tables) },
    (_, i) => glyf.subarray(at(i), at(i + 1)));
};

// A simple glyph's flags, one per point, its repeats spelled out.
// -> { flags, at }: `at` is the first byte after them.
const pointFlags = (g, from, count) => {
  const flags = [];
  let at = from;

  while (flags.length < count) {
    const f = g[at];
    const repeats = f & 0x08 ? g[at + 1] : 0;

    flags.push(...Array(1 + repeats).fill(f));
    at += f & 0x08 ? 2 : 1;
  }

  return { flags, at };
};

// One axis of a simple glyph's points, absolute. `short` and `same`
// are that axis's two flag bits. -> { values, at }.
const axis = (g, { flags, at: from }, [short, same]) => {
  const values = [];
  let at = from;
  let v = 0;

  for (const f of flags) {
    if (f & short) v += f & same ? g[at] : -g[at];
    else if (!(f & same)) v += g.readInt16BE(at);
    at += f & short ? 1 : f & same ? 0 : 2;
    values.push(v);
  }

  return { values, at };
};

// A simple glyph: its outline (contours, box, contour ends, points
// with their on-curve bit) and the length of its instructions.
const simpleGlyph = (g) => {
  const contours = g.readInt16BE(0);
  const ends = Array.from({ length: contours },
    (_, i) => g.readUInt16BE(10 + i * 2));
  const lengthAt = 10 + contours * 2;
  const instructions = g.readUInt16BE(lengthAt);
  const count = contours ? ends[contours - 1] + 1 : 0;
  const flags = pointFlags(g, lengthAt + 2 + instructions, count);
  const xs = axis(g, flags, [0x02, 0x10]);
  const ys = axis(g, { ...flags, at: xs.at }, [0x04, 0x20]);

  return {
    instructions,
    outline: {
      contours, box: [2, 4, 6, 8].map((at) => g.readInt16BE(at)), ends,
      points: flags.flags.map((f, i) => [xs.values[i], ys.values[i], f & 1]),
    },
  };
};

// The bytes of one composite component after its flags: glyph id,
// arguments and transform.
const componentSize = (flags) => 2 + (flags & 0x01 ? 4 : 2)
  + (flags & 0x08 ? 2 : 0) + (flags & 0x40 ? 4 : 0) + (flags & 0x80 ? 8 : 0);

// A composite glyph: its outline (box and components, each flag but
// WE_HAVE_INSTRUCTIONS kept) and the length of its instructions.
const compositeGlyph = (g) => {
  const parts = [];
  let at = 10;
  let flags = 0x20;

  while (flags & 0x20) {
    flags = g.readUInt16BE(at);
    parts.push([flags & ~0x0100,
      g.subarray(at + 2, at + 2 + componentSize(flags)).toString("hex")]);
    at += 2 + componentSize(flags);
  }

  return {
    instructions: flags & 0x0100 ? g.readUInt16BE(at) : 0,
    outline: { box: [2, 4, 6, 8].map((b) => g.readInt16BE(b)), parts },
  };
};

const glyphOf = (g) => {
  if (!g.length) return { instructions: 0, outline: null };

  return g.readInt16BE(0) >= 0 ? simpleGlyph(g) : compositeGlyph(g);
};

const glyphsOf = (tables) => glyphData(tables).map(glyphOf);

// Each glyph's advance width, in font units, by glyph id.
const advancesOf = (tables) => {
  const hmtx = tables.get("hmtx");
  const metrics = tables.get("hhea").readUInt16BE(34);

  return Array.from({ length: glyphCount(tables) },
    (_, i) => hmtx.readUInt16BE(Math.min(i, metrics - 1) * 4));
};

// The Windows Unicode cmap's (format 4) glyph id for one character.
const glyphIdOf = (tables, ch) => {
  const cmap = tables.get("cmap");
  const code = ch.codePointAt(0);
  const record = Array.from({ length: cmap.readUInt16BE(2) },
    (_, i) => 4 + i * 8).find((at) => cmap.readUInt16BE(at) === 3
    && cmap.readUInt16BE(at + 2) === 1);
  const sub = cmap.readUInt32BE(record + 4);

  assert.equal(cmap.readUInt16BE(sub), 4, "a format 4 cmap");

  const segs = cmap.readUInt16BE(sub + 6) / 2;
  const field = (n, s) => sub + 14 + n * (segs * 2) + (n ? 2 : 0) + s * 2;
  const s = Array.from({ length: segs }, (_, i) => i)
    .find((i) => cmap.readUInt16BE(field(0, i)) >= code);
  const start = cmap.readUInt16BE(field(1, s));
  const delta = cmap.readInt16BE(field(2, s));
  const range = cmap.readUInt16BE(field(3, s));

  if (code < start) return 0;
  if (!range) return (code + delta) & 0xffff;

  const g = cmap.readUInt16BE(field(3, s) + range + (code - start) * 2);

  return g ? (g + delta) & 0xffff : 0;
};

// --- The fonts the documents embed -----------------------------------

// Every WOFF 1.0 file in static/fonts/, by its PostScript name.
const SOURCES = new Map(readdirSync(FONTS)
  .filter((f) => f.endsWith(".woff")).map((f) => {
    const tables = woffTables(readFileSync(join(FONTS, f)));

    return [postscriptName(tables), { file: f, tables }];
  }));

// Every font every document embeds, as { doc, name, tables, source }.
const EMBEDDED = Object.entries(DOCUMENTS).flatMap(([doc, make]) =>
  embeddedFonts(make()).map(({ name, file }) => ({
    doc, name, tables: sfntTables(file), source: SOURCES.get(name),
  })));

// The four faces the writer embeds: Aller regular and bold, and the
// gift card's Montserrat SemiBold and Black Italic. A test that saw
// fewer would pass on fonts it never read.
const FACES = ["aller-bold.woff", "aller-regular.woff",
  "montserrat-black-italic.woff", "montserrat-semibold.woff"];

const assertEveryFace = () => {
  for (const font of EMBEDDED) {
    assert.ok(font.source, `${font.doc}: ${font.name} is a font in ` +
      "static/fonts/");
  }
  assert.deepEqual([...new Set(EMBEDDED.map((f) => f.source.file))].sort(),
    FACES, "the documents embed all four faces between them");
};

// A glyph's instruction lengths that are not zero, as "id: length".
const instructed = (tables) => glyphsOf(tables)
  .map((g, id) => [id, g.instructions]).filter(([, n]) => n)
  .map(([id, n]) => `${id}: ${n}`);

// --- The criteria ----------------------------------------------------

describe("#1122 criteria", () => {
  it("Every font a slip or gift card PDF embeds carries no TrueType " +
    "instructions: no `fpgm`, `prep` or `cvt ` table, and an instruction " +
    "length of zero on every glyph", () => {
    assertEveryFace();
    for (const { doc, name, tables } of EMBEDDED) {
      const at = `${doc}, ${name}`;
      const glyphs = instructed(tables);

      assert.deepEqual(HINTING.filter((t) => tables.has(t)), [],
        `${at}: no hinting table`);
      assert.deepEqual(glyphs.slice(0, 10), [], `${at}: ${glyphs.length
      } glyphs carry instructions (glyph id: bytes)`);
    }
  });

  it("Each embedded font's glyph outlines and advance widths match its " +
    "file in static/fonts/", () => {
    assertEveryFace();
    for (const { doc, name, tables, source } of EMBEDDED) {
      const at = `${doc}, ${name} against ${source.file}`;
      const ours = glyphsOf(tables);
      const theirs = glyphsOf(source.tables);

      assert.equal(tables.get("head").readUInt16BE(18),
        source.tables.get("head").readUInt16BE(18), `${at}: units per em`);
      assert.equal(ours.length, theirs.length, `${at}: the glyph count`);
      ours.forEach((g, id) => assert.deepEqual(g.outline, theirs[id].outline,
        `${at}: glyph ${id}'s outline`));
      assert.deepEqual(advancesOf(tables), advancesOf(source.tables),
        `${at}: the advance widths`);
    }
  });

  // The print itself is James's. What code can see: the slip draws its
  // bold date line ("Tuesday, October 6") in the embedded Aller Bold,
  // and the comma glyph that face's file holds is Aller Bold's own
  // outline, with no instructions for the printer to run and no
  // hinting tables to run them with.
  it("A real packing slip printed on the farm's printer shows the comma " +
    "in the bold date line", () => {
    const bytes = slips();
    const raw = bytes.toString("latin1");
    const bold = EMBEDDED.find((f) => f.doc === "the packing packet"
      && f.source?.file === "aller-bold.woff");

    assert.ok(bold, "the packet embeds Aller Bold");

    const boldFace = fontResources(raw)[bold.name];

    assert.ok(boldFace, `a font resource names ${bold.name}`);
    const dateLine = String.raw`\([A-Z][a-z]+day, [A-Z][a-z]+ \d{1,2}\) Tj`;

    assert.match(raw, new RegExp(
      `/${boldFace} 12 Tf [\\d.]+ [\\d.]+ Td ${dateLine}`),
    "the date line, with its comma, in bold Aller at 12 pt");

    const comma = glyphIdOf(bold.tables, ",");
    const source = bold.source.tables;

    assert.notEqual(comma, 0, "Aller Bold has a comma");
    assert.equal(comma, glyphIdOf(source, ","), "the same glyph id");
    assert.equal(glyphsOf(bold.tables)[comma].instructions, 0,
      "the comma carries no instructions");
    assert.deepEqual(HINTING.filter((t) => bold.tables.has(t)), [],
      "no hinting tables to run them with");
    assert.deepEqual(glyphsOf(bold.tables)[comma].outline,
      glyphsOf(source)[comma].outline, "the comma's own outline");
    assert.equal(advancesOf(bold.tables)[comma], advancesOf(source)[comma],
      "the comma's own width");
  });
});
