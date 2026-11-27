"use strict";

/*
 * Tags an MP3 without ffmpeg (the iPhone app has none): an ID3v2.3 tag, the
 * version every player reads, goes in front of the audio, which is copied as
 * it is. On desktop ffmpeg turns these MP3s into tagged M4As instead; here they
 * stay MP3s, and this gives them the same title, artist, album and cover.
 */
const fs = require("node:fs/promises");
const { LocalImportError } = require("./local-import-core.cjs");

const COPY_CHUNK = 1024 * 1024;
/** ID3 sizes are 28-bit "syncsafe" numbers (7 bits a byte), so a tag holds at most this much. */
const MAX_TAG_BYTES = 0x0fffffff;

const notTaggable = (message) => new LocalImportError("processing", "ID3_TAG_FAILED", `The download couldn't be tagged: ${message}`);

/** Text as an ID3 string: Latin-1 when it fits (encoding 0), otherwise UTF-16 with a byte-order mark (encoding 1). */
function encoded(value) {
  if (/^[\u0000-ÿ]*$/.test(value)) return { encoding: 0, bytes: Buffer.from(value, "latin1"), end: Buffer.alloc(1) };
  return { encoding: 1, bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(value, "utf16le")]), end: Buffer.alloc(2) };
}

function frame(id, body) {
  const head = Buffer.alloc(10);
  head.write(id, 0, "latin1");
  // ID3v2.3 frame sizes are plain 32-bit numbers (only v2.4 makes them syncsafe); the two flag bytes stay 0.
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

function textFrame(id, value) {
  const text = encoded(value);
  return frame(id, Buffer.concat([Buffer.from([text.encoding]), text.bytes]));
}

/** A comment: language, an empty description, then the text. A UTF-16 empty description still needs its byte-order mark. */
function commentFrame(value) {
  const text = encoded(value);
  const description = text.encoding ? Buffer.from([0xff, 0xfe, 0, 0]) : Buffer.alloc(1);
  return frame("COMM", Buffer.concat([Buffer.from([text.encoding]), Buffer.from("eng", "latin1"), description, text.bytes]));
}

/** The front cover: Latin-1 MIME type, picture type 3 ("front cover"), an empty description, then the image. */
function pictureFrame(cover) {
  const mime = cover.kind === "png" ? "image/png" : "image/jpeg";
  return frame("APIC", Buffer.concat([Buffer.from([0]), Buffer.from(mime, "latin1"), Buffer.from([0, 3, 0]), cover.data]));
}

const syncsafe = (value) => Buffer.from([(value >> 21) & 0x7f, (value >> 14) & 0x7f, (value >> 7) & 0x7f, value & 0x7f]);

/**
 * An ID3v2.3 tag for `tags` (as for mp4-join's metadataBox: title, artist, album, year, comment, cover),
 * or null when there's nothing to write.
 */
function id3Tag(tags) {
  if (!tags) return null;
  const frames = [];
  const text = (id, value) => {
    if (typeof value === "string" && value) frames.push(textFrame(id, value));
  };
  text("TIT2", tags.title);
  text("TPE1", tags.artist);
  text("TALB", tags.album);
  if (typeof tags.year === "string" && /^\d{4}$/.test(tags.year)) text("TYER", tags.year);
  if (typeof tags.comment === "string" && tags.comment) frames.push(commentFrame(tags.comment));
  const cover = tags.cover;
  if (cover?.data?.length && (cover.kind === "jpeg" || cover.kind === "png")) frames.push(pictureFrame(cover));
  if (!frames.length) return null;
  const body = Buffer.concat(frames);
  if (body.length > MAX_TAG_BYTES) throw notTaggable("its details are too large.");
  // "ID3", version 3.0, no flags (so no unsynchronisation: players read past the tag by its size).
  return Buffer.concat([Buffer.from("ID3\u0003\u0000\u0000", "latin1"), syncsafe(body.length), body]);
}

/** Where the audio starts: past any ID3v2 tags already in front of it, which the new tag replaces. */
async function audioStart(handle, total) {
  const head = Buffer.alloc(10);
  let at = 0;
  while (at + 10 <= total) {
    await handle.read(head, 0, 10, at);
    if (head.toString("latin1", 0, 3) !== "ID3" || head[3] > 4 || head.subarray(6, 10).some((byte) => byte & 0x80)) break;
    const size = (head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9];
    // A v2.4 tag may end with a 10-byte footer.
    at += 10 + size + (head[3] === 4 && head[5] & 0x10 ? 10 : 0);
  }
  if (at >= total) throw notTaggable("it holds no audio.");
  return at;
}

/** Writes `output`: the MP3 at `input` with `tags` in an ID3v2.3 tag in place of any it had. */
async function tagMP3(input, output, tags, signal) {
  const tag = id3Tag(tags);
  const from = await fs.open(input, "r");
  let to = null;
  try {
    const { size } = await from.stat();
    const start = await audioStart(from, size);
    // An old ID3v1 tag (the last 128 bytes, "TAG" first) goes too: some players fill gaps in the new tag from it.
    const tail = Buffer.alloc(3);
    if (size - start >= 128) await from.read(tail, 0, 3, size - 128);
    const total = tail.toString("latin1") === "TAG" ? size - 128 : size;
    to = await fs.open(output, "w");
    if (tag) await to.write(tag);
    const chunk = Buffer.alloc(Math.max(1, Math.min(COPY_CHUNK, total - start)));
    for (let at = start; at < total;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("This operation was aborted", "AbortError");
      const { bytesRead } = await from.read(chunk, 0, Math.min(chunk.length, total - at), at);
      if (!bytesRead) throw notTaggable("the file ended early.");
      await to.write(chunk, 0, bytesRead);
      at += bytesRead;
    }
  } finally {
    await from.close().catch(() => undefined);
    await to?.close().catch(() => undefined);
  }
}

module.exports = { id3Tag, tagMP3 };
