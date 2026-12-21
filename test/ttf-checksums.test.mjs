// The TrueType file readWoff builds keeps its checksums true once the
// hinting is gone (#1122): each table's in the directory, and head's
// checkSumAdjustment over the whole file.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { readWoff } from "../netlify/functions/lib/ttf.mjs";

const FONTS = join(import.meta.dirname, "..", "static/fonts");
const FACES = ["aller-regular.woff", "aller-bold.woff",
  "montserrat-semibold.woff", "montserrat-black-italic.woff"];

const sum = (bytes) => {
  const words = Buffer.concat([bytes,
    Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
  let total = 0;

  for (let at = 0; at < words.length; at += 4) {
    total = (total + words.readUInt32BE(at)) >>> 0;
  }

  return total;
};

// Each table as { tag, checksum, data }, from the file's directory.
const tablesOf = (file) => Array.from({ length: file.readUInt16BE(4) },
  (_, i) => {
    const at = 12 + i * 16;
    const offset = file.readUInt32BE(at + 8);

    return {
      tag: file.toString("latin1", at, at + 4),
      checksum: file.readUInt32BE(at + 4),
      data: Buffer.from(file.subarray(offset,
        offset + file.readUInt32BE(at + 12))),
    };
  });

describe("the embedded font file's checksums", () => {
  for (const face of FACES) {
    it(`hold for ${face}`, () => {
      const { file } = readWoff(readFileSync(join(FONTS, face)));

      assert.equal(sum(file), 0xb1b0afba, "the whole file");
      for (const { tag, checksum, data } of tablesOf(file)) {
        if (tag === "head") data.writeUInt32BE(0, 8);
        assert.equal(checksum, sum(data), `the ${tag} table`);
      }
    });
  }
});
