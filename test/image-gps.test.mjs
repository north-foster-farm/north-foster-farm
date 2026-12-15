// No location in the photos this public repository tracks (James,
// 2026-12-15). Six originals carried GPS until then: Hugo strips it
// from what it serves, but anyone can download the originals.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { hasGps, jpegSize, jpegWhole } from "./image-meta.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const IMAGE = /\.(jpe?g|png|webp|heic|tiff?|avif)$/i;

const tracked = () => execFileSync("git", ["ls-files", "-z"], {
  cwd: ROOT, encoding: "utf8",
}).split("\0").filter((path) => IMAGE.test(path));

const bytes = (path) => readFileSync(join(ROOT, path));

// The six that held GPS, at the size each had on 2026-12-15, as
// exiftool read them (ImageWidth, ImageHeight).
const STRIPPED = {
  "assets/images/chicks.jpg": { width: 4028, height: 2265 },
  "assets/images/ivy-sniffs-chick.jpg": { width: 2664, height: 1499 },
  "assets/images/photogenic-hen.jpg": { width: 3851, height: 2166 },
  "assets/images/tilted-market.jpg": { width: 3744, height: 2106 },
  "assets/images/winter-tunnel.jpg": { width: 3913, height: 2201 },
  "assets/images/egg-basket.jpg": { width: 675, height: 800 },
};

describe("tracked images", () => {
  it("carry no GPS data", () => {
    const files = tracked();

    assert.ok(files.length > 0, "git lists no images");
    assert.deepEqual(files.filter((path) => hasGps(bytes(path), path)), []);
  });

  it("are the same pictures once stripped: each of the six has its size " +
    "and still decodes", () => {
    for (const [path, size] of Object.entries(STRIPPED)) {
      const file = bytes(path);

      assert.deepEqual(jpegSize(file), size, path);
      assert.ok(jpegWhole(file), `${path} does not decode`);
    }
  });
});

describe("docs/media-provenance.md", () => {
  // The tracked photos come before the list of those kept outside the
  // repository, whose backups hold GPS on purpose.
  const doc = readFileSync(join(ROOT, "docs/media-provenance.md"), "utf8");
  const tracked = doc.split("Photos in `~/Code/nff/`, not in the " +
    "repository")[0];
  const DENIES = /\b(no|not|none|never|without|drops?|stripped|removed)\b/i;

  it("no longer says any tracked original holds location data", () => {
    const claims = tracked.replace(/\s+/g, " ").split(/[.;|]/)
      .filter((clause) => /\b(GPS|location)\b/i.test(clause)
        && !DENIES.test(clause))
      .map((clause) => clause.trim());

    assert.deepEqual(claims, []);
  });
});
