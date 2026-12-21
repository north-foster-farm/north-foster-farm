// A TrueType font read from a WOFF file (#292), for the PDF writer to
// embed: the font file itself and the few numbers a PDF wants about
// it. WOFF 1.0 only, whose tables are each zlib-compressed or stored;
// WOFF2's transformed glyph tables would take far more code. The file
// is embedded without its hinting (unhint.mjs, #1122).
//
//   const font = readWoff(buffer);
//   font.advance(0x41)   // the width of "A", in thousandths of the size

import { inflateSync } from "node:zlib";

import { unhinted } from "./unhint.mjs";

const tag = (b, at) => b.toString("latin1", at, at + 4);

// The sfnt's tables, by tag, from a WOFF 1.0 file.
const woffTables = (woff) => {
  if (tag(woff, 0) !== "wOFF") throw new Error("ttf: not a WOFF 1.0 file");
  if (woff.readUInt32BE(4) !== 0x00010000) {
    throw new Error("ttf: not a TrueType font");
  }

  const tables = new Map();

  for (let i = 0, n = woff.readUInt16BE(12); i < n; i += 1) {
    const at = 44 + i * 20;
    const offset = woff.readUInt32BE(at + 4);
    const stored = woff.subarray(offset, offset + woff.readUInt32BE(at + 8));
    const length = woff.readUInt32BE(at + 12);

    tables.set(tag(woff, at), {
      data: stored.length < length ? inflateSync(stored) : stored,
    });
  }

  return tables;
};

// Bytes padded with zeros to a 4-byte boundary.
const padded = (data) => Buffer.concat([data,
  Buffer.alloc((4 - (data.length % 4)) % 4)]);

// The sum of the bytes' 32-bit words, as the sfnt checksums them.
const checksum = (data) => {
  const words = padded(data);
  let sum = 0;

  for (let at = 0; at < words.length; at += 4) {
    sum = (sum + words.readUInt32BE(at)) >>> 0;
  }

  return sum;
};

// The table directory's header for n tables.
const directory = (n) => {
  const log2 = Math.floor(Math.log2(n));
  const dir = Buffer.alloc(12 + n * 16);

  dir.writeUInt32BE(0x00010000, 0);
  dir.writeUInt16BE(n, 4);
  dir.writeUInt16BE(16 * 2 ** log2, 6);
  dir.writeUInt16BE(log2, 8);
  dir.writeUInt16BE(n * 16 - 16 * 2 ** log2, 10);

  return dir;
};

// The tables back into one TrueType file, each on a 4-byte boundary,
// with every checksum worked out afresh: the head table's
// checkSumAdjustment makes the whole file sum to 0xB1B0AFBA.
const sfnt = (tables) => {
  const tags = [...tables.keys()].sort();
  const dir = directory(tags.length);
  const parts = [dir];
  let offset = dir.length;
  let headAt = 0;

  tags.forEach((t, i) => {
    const data = Buffer.from(tables.get(t).data);
    const at = 12 + i * 16;

    if (t === "head") data.writeUInt32BE(0, 8);
    if (t === "head") headAt = offset;
    dir.write(t, at, "latin1");
    dir.writeUInt32BE(checksum(data), at + 4);
    dir.writeUInt32BE(offset, at + 8);
    dir.writeUInt32BE(data.length, at + 12);
    parts.push(padded(data));
    offset += padded(data).length;
  });

  const file = Buffer.concat(parts);

  file.writeUInt32BE((0xb1b0afba - checksum(file)) >>> 0, headAt + 8);

  return file;
};

// Unicode -> glyph id, from the Windows Unicode cmap (format 4).
const glyphMap = (cmap) => {
  let sub = null;

  for (let i = 0, n = cmap.readUInt16BE(2); i < n; i += 1) {
    const at = 4 + i * 8;

    if (cmap.readUInt16BE(at) === 3 && cmap.readUInt16BE(at + 2) === 1) {
      sub = cmap.readUInt32BE(at + 4);
    }
  }
  if (sub === null || cmap.readUInt16BE(sub) !== 4) {
    throw new Error("ttf: no Windows Unicode cmap");
  }

  const segs = cmap.readUInt16BE(sub + 6) / 2;
  const ends = sub + 14;
  const starts = ends + segs * 2 + 2;
  const deltas = starts + segs * 2;
  const ranges = deltas + segs * 2;

  return (code) => {
    for (let s = 0; s < segs; s += 1) {
      if (code > cmap.readUInt16BE(ends + s * 2)) continue;

      const start = cmap.readUInt16BE(starts + s * 2);

      if (code < start) return 0;

      const delta = cmap.readInt16BE(deltas + s * 2);
      const range = cmap.readUInt16BE(ranges + s * 2);

      if (!range) return (code + delta) & 0xffff;

      const at = ranges + s * 2 + range + (code - start) * 2;
      const glyph = cmap.readUInt16BE(at);

      return glyph ? (glyph + delta) & 0xffff : 0;
    }

    return 0;
  };
};

// The PostScript name (name id 6), from the Windows or Mac record.
const postscriptName = (name) => {
  const count = name.readUInt16BE(2);
  const strings = name.readUInt16BE(4);

  for (let i = 0; i < count; i += 1) {
    const at = 6 + i * 12;

    if (name.readUInt16BE(at + 6) !== 6) continue;

    const platform = name.readUInt16BE(at);
    const length = name.readUInt16BE(at + 8);
    const start = strings + name.readUInt16BE(at + 10);
    const raw = name.subarray(start, start + length);

    if (platform === 3) return Buffer.from(raw).swap16().toString("utf16le");
    if (platform === 1) return raw.toString("latin1");
  }

  return null;
};

// The TrueType file a PDF embeds: the one place that says what an
// embedded font holds. Every table but the hinting, which a printer's
// font engine ran into a spike on the bold comma (#1122).
const embeddable = (tables) => sfnt(unhinted(tables));

// A lookup of one table's data by tag, throwing when it is missing.
const tableOf = (tables) => (t) => {
  if (!tables.has(t)) throw new Error(`ttf: no ${t} table`);

  return tables.get(t).data;
};

// Font units to thousandths of the size.
const scaleOf = (head) => {
  const upm = head.readUInt16BE(18);

  return (v) => Math.round(v * 1000 / upm);
};

// A character's advance width, by its Unicode code.
const advanceOf = (table) => {
  const scale = scaleOf(table("head"));
  const hmtx = table("hmtx");
  const metrics = table("hhea").readUInt16BE(34);
  const glyphOf = glyphMap(table("cmap"));

  return (code) => {
    const g = Math.min(glyphOf(code), metrics - 1);

    return scale(hmtx.readUInt16BE(g * 4));
  };
};

// The font's heights, box, slant and weight.
const metricsOf = (table) => {
  const head = table("head");
  const os2 = table("OS/2");
  const post = table("post");
  const scale = scaleOf(head);

  return {
    ascent: scale(os2.readInt16BE(68)),
    descent: scale(os2.readInt16BE(70)),
    capHeight: scale(os2.readUInt16BE(0) >= 2 ? os2.readInt16BE(88)
      : os2.readInt16BE(68)),
    bbox: [36, 38, 40, 42].map((at) => scale(head.readInt16BE(at))),
    italicAngle: post.readInt16BE(4) + post.readUInt16BE(6) / 65536,
    bold: os2.readUInt16BE(4) >= 600,
  };
};

// -> { name, file, advance(code), ascent, descent, capHeight, bbox,
// italicAngle, bold }: widths and heights in thousandths of the size.
// Throws when the font's licence bits forbid embedding it.
export const readWoff = (woff) => {
  const tables = woffTables(woff);
  const table = tableOf(tables);
  const advance = advanceOf(table);
  const metrics = metricsOf(table);

  // Restricted licence: bit 1 alone, with no looser bit beside it.
  if ((table("OS/2").readUInt16BE(8) & 0x000f) === 0x0002) {
    throw new Error("ttf: the font's licence forbids embedding it");
  }

  return {
    name: postscriptName(table("name")) || "Font",
    file: embeddable(tables),
    advance,
    ...metrics,
  };
};
