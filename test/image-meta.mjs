// What an image file says about itself, read from its own bytes: for
// test/image-gps.test.mjs, which holds the tracked photos to carrying
// no location. No dependency (#303): JPEG segments, PNG chunks, WebP's
// RIFF chunks and TIFF's directories are short to walk. HEIC and AVIF
// keep Exif as an item behind an "Exif\0\0" header, so their bytes are
// searched for it.

import { inflateSync } from "node:zlib";

const EXIF = Buffer.from("Exif\0\0", "latin1");
const XMP_JPEG = "http://ns.adobe.com/xap/1.0/\0";
const XMP_EXTENDED = "http://ns.adobe.com/xmp/extension/\0";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// The GPS IFD pointer in a TIFF's IFD0 (Exif 2.3, 4.6.3).
const GPS_POINTER = 0x8825;
// An XMP packet's GPS properties, in the exif namespace.
const XMP_GPS = /exif:GPS[A-Za-z]/;

const startsWith = (bytes, at, text) =>
  bytes.subarray(at, at + text.length).toString("latin1") === text;

// Whether a TIFF block (an Exif payload) points IFD0 at a GPS IFD that
// holds at least one entry, in either byte order. A pointer that leads
// outside the block holds nothing.
const tiffHasGps = (tiff) => {
  if (tiff.length < 8) return false;

  const order = tiff.subarray(0, 2).toString("latin1");

  if (order !== "II" && order !== "MM") return false;

  const le = order === "II";
  const u16 = (at) => (le ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at) => (le ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const fits = (at, size) => at >= 0 && at + size <= tiff.length;
  const ifd0 = u32(4);

  if (u16(2) !== 42 || !fits(ifd0, 2)) return false;

  for (let i = 0; i < u16(ifd0); i++) {
    const entry = ifd0 + 2 + i * 12;

    if (!fits(entry, 12)) return false;
    if (u16(entry) === GPS_POINTER) {
      const gps = u32(entry + 8);

      return fits(gps, 2) && u16(gps) > 0;
    }
  }

  return false;
};

const xmpHasGps = (text) => XMP_GPS.test(text);

// A JPEG's segments up to its first scan: [{ marker, data }].
const jpegSegments = (bytes) => {
  const out = [];
  let at = 2;

  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1];

    if (marker === 0xff) {
      at++;
      continue;
    }

    const size = bytes.readUInt16BE(at + 2);

    out.push({ marker, data: bytes.subarray(at + 4, at + 2 + size) });
    if (marker === 0xda) break;
    at += 2 + size;
  }

  return out;
};

const jpegGps = (bytes) => jpegSegments(bytes).some(({ marker, data }) => {
  if (marker !== 0xe1) return false;
  if (startsWith(data, 0, EXIF.toString("latin1"))) {
    return tiffHasGps(data.subarray(EXIF.length));
  }

  return (startsWith(data, 0, XMP_JPEG) || startsWith(data, 0, XMP_EXTENDED))
    && xmpHasGps(data.toString("utf8"));
});

// An iTXt chunk's text, inflated when its flag says so.
const itxtText = (data) => {
  const keyEnd = data.indexOf(0);
  const compressed = data[keyEnd + 1] === 1;
  const langEnd = data.indexOf(0, keyEnd + 3);
  const textAt = data.indexOf(0, langEnd + 1) + 1;
  const body = data.subarray(textAt);

  return {
    keyword: data.subarray(0, keyEnd).toString("latin1"),
    text: (compressed ? inflateSync(body) : body).toString("utf8"),
  };
};

const pngGps = (bytes) => {
  let at = PNG.length;

  while (at + 8 <= bytes.length) {
    const size = bytes.readUInt32BE(at);
    const type = bytes.subarray(at + 4, at + 8).toString("latin1");
    const data = bytes.subarray(at + 8, at + 8 + size);

    if (type === "eXIf" && tiffHasGps(data)) return true;
    if (type === "iTXt") {
      const { keyword, text } = itxtText(data);

      if (keyword === "XML:com.adobe.xmp" && xmpHasGps(text)) return true;
    }
    at += 12 + size;
  }

  return false;
};

const webpGps = (bytes) => {
  let at = 12;

  while (at + 8 <= bytes.length) {
    const type = bytes.subarray(at, at + 4).toString("latin1");
    const size = bytes.readUInt32LE(at + 4);
    const data = bytes.subarray(at + 8, at + 8 + size);

    if (type === "EXIF") {
      const tiff = data.subarray(0, EXIF.length).equals(EXIF)
        ? data.subarray(EXIF.length) : data;

      if (tiffHasGps(tiff)) return true;
    }
    if (type === "XMP " && xmpHasGps(data.toString("utf8"))) return true;
    at += 8 + size + (size % 2);
  }

  return false;
};

// HEIC and AVIF: every Exif payload behind its header, and any XMP.
const isoGps = (bytes) => {
  for (let at = bytes.indexOf(EXIF); at >= 0;
    at = bytes.indexOf(EXIF, at + 1)) {
    if (tiffHasGps(bytes.subarray(at + EXIF.length))) return true;
  }

  return xmpHasGps(bytes.toString("latin1"));
};

// Whether the file's bytes hold GPS data. `name` gives the format by its
// extension, as git lists it.
export const hasGps = (bytes, name) => {
  const ext = name.toLowerCase().split(".").pop();

  if (ext === "jpg" || ext === "jpeg") return jpegGps(bytes);
  if (ext === "png") return pngGps(bytes);
  if (ext === "webp") return webpGps(bytes);
  if (ext === "tif" || ext === "tiff") return tiffHasGps(bytes);
  if (ext === "heic" || ext === "avif") return isoGps(bytes);
  throw new Error(`${name}: no reader for .${ext}`);
};

// Start-of-frame markers: every one but DHT (C4), JPG (C8) and DAC
// (CC).
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9,
  0xca, 0xcb, 0xcd, 0xce, 0xcf]);
// Markers that stand alone, with no length: TEM and RST0 to RST7.
const BARE = new Set([0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6,
  0xd7]);

// The frame's size from its start-of-frame segment. -> { width,
// height } or null.
export const jpegSize = (bytes) => {
  const frame = jpegSegments(bytes).find(({ marker }) => SOF.has(marker));

  return frame
    ? { width: frame.data.readUInt16BE(3), height: frame.data.readUInt16BE(1) }
    : null;
};

// Past a scan's entropy-coded data, to the next marker that is not a
// stuffed byte or a restart. -> its offset, or -1.
const pastScan = (bytes, from) => {
  for (let at = from; at + 1 < bytes.length; at++) {
    const next = bytes[at + 1];

    if (bytes[at] === 0xff && next !== 0 && !(next >= 0xd0 && next <= 0xd7)) {
      return at;
    }
  }

  return -1;
};

// Whether the file is a whole JPEG: start of image, quantization and
// Huffman tables, a frame of some size, at least one scan whose data
// runs to a marker, every segment's length inside the file, and the end
// of image. A structural read: it decodes no pixels.
export const jpegWhole = (bytes) => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return false;
  }

  const seen = new Set();
  let at = 2;

  while (at + 2 <= bytes.length) {
    if (bytes[at] !== 0xff) return false;

    const marker = bytes[at + 1];

    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xd9) {
      const size = jpegSize(bytes);

      return seen.has(0xda) && seen.has(0xdb)
        && (seen.has(0xc4) || seen.has(0xcc))
        && !!size && size.width > 0 && size.height > 0;
    }
    if (BARE.has(marker)) {
      at += 2;
      continue;
    }
    if (at + 4 > bytes.length) return false;

    const end = at + 2 + bytes.readUInt16BE(at + 2);

    if (end > bytes.length) return false;
    seen.add(marker);
    at = marker === 0xda ? pastScan(bytes, end) : end;
    if (at < 0) return false;
  }

  return false;
};
