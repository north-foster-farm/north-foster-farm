// A TrueType font's tables without its hinting (#1122): the three
// tables that hold only hinting dropped, and every glyph's
// instructions cut to none. A printer's font engine ran the bold
// comma's instructions in Aller Bold and drew a spike, and hinting is
// for low-resolution screens, which a printed slip or card never meets.
// The outlines, the glyph order and every other table stay as they are.
//
// It takes and returns a Map of tag to { data }. Its one caller is
// embeddable in ttf.mjs, which readWoff uses for every face it embeds:
//
//   const embeddable = (tables) => sfnt(unhinted(tables));

// The tables that hold nothing but TrueType hinting.
const HINTING = ["fpgm", "prep", "cvt "];

// A composite glyph component's WE_HAVE_INSTRUCTIONS and
// MORE_COMPONENTS flags.
const INSTRUCTIONS = 0x0100;
const MORE = 0x0020;

// Each glyph's bytes in glyf, by glyph id; an empty glyph is empty.
const glyphsOf = (tables, long) => {
  const loca = tables.get("loca").data;
  const glyf = tables.get("glyf").data;
  const count = tables.get("maxp").data.readUInt16BE(4);
  const at = (i) => (long ? loca.readUInt32BE(i * 4)
    : loca.readUInt16BE(i * 2) * 2);

  return Array.from({ length: count },
    (_, i) => glyf.subarray(at(i), at(i + 1)));
};

// A simple glyph with an instruction length of zero and no
// instructions after it.
const simple = (g) => {
  const at = 10 + g.readInt16BE(0) * 2;

  return Buffer.concat([g.subarray(0, at), Buffer.alloc(2),
    g.subarray(at + 2 + g.readUInt16BE(at))]);
};

// The bytes one composite component takes after its flags: glyph id,
// arguments and transform.
const componentSize = (flags) => 2 + (flags & 0x01 ? 4 : 2)
  + (flags & 0x08 ? 2 : 0) + (flags & 0x40 ? 4 : 0) + (flags & 0x80 ? 8 : 0);

// A composite glyph with WE_HAVE_INSTRUCTIONS clear on every component
// and the instructions after the last one dropped.
const composite = (g) => {
  const out = Buffer.from(g);
  let at = 10;
  let flags = MORE;

  while (flags & MORE) {
    flags = out.readUInt16BE(at);
    out.writeUInt16BE(flags & ~INSTRUCTIONS, at);
    at += 2 + componentSize(flags);
  }

  return out.subarray(0, at);
};

// One glyph without instructions, padded to an even length so a short
// loca can point past it.
const glyphUnhinted = (g) => {
  if (!g.length) return g;

  const out = g.readInt16BE(0) >= 0 ? simple(g) : composite(g);

  return Buffer.concat([out, Buffer.alloc(out.length % 2)]);
};

// The glyf and loca tables from the glyphs, in the loca format head names.
const glyphTables = (glyphs, long) => {
  const loca = Buffer.alloc((glyphs.length + 1) * (long ? 4 : 2));
  const write = (offset, i) => (long ? loca.writeUInt32BE(offset, i * 4)
    : loca.writeUInt16BE(offset / 2, i * 2));
  let offset = 0;

  glyphs.forEach((g, i) => {
    write(offset, i);
    offset += g.length;
  });
  write(offset, glyphs.length);

  return { glyf: Buffer.concat(glyphs), loca };
};

// The tables, by tag, as { data }, with no hinting left in them.
export const unhinted = (tables) => {
  const long = tables.get("head").data.readInt16BE(50) === 1;
  const { glyf, loca } = glyphTables(
    glyphsOf(tables, long).map(glyphUnhinted), long);
  const kept = [...tables].filter(([t]) => !HINTING.includes(t));

  return new Map([...kept, ["glyf", { data: glyf }],
    ["loca", { data: loca }]]);
};
