// Checks saving media where there's no ffmpeg (the iPhone app): node --test scripts/test-no-ffmpeg-media.mjs
// SoundCloud HLS joined from its segments, and downloads tagged in JavaScript (mp4-join, id3-tag). The fixtures are
// built here byte by byte, so the samples' exact bytes are known; the bundled ffmpeg (ffmpeg-static) only makes real
// AAC/MP3/H.264 to check the results decode and show their tags, as the app's code never runs it in these tests.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const require = createRequire(import.meta.url);
const ffmpeg = require("ffmpeg-static");

// The app's code finds no ffmpeg, as on the iPhone: ffmpeg-static resolves to nothing. Its own temporary folder too,
// so the HLS cache (os.tmpdir()/slopify-soundcloud) is this test's and can be checked for leftovers.
require.cache[require.resolve("ffmpeg-static")].exports = null;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slopify-no-ffmpeg-"));
process.env.TMPDIR = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { joinMP4, mp4Duration, tagMP4 } = require("../server/providers/mp4-join.cjs");
const { tagMP3 } = require("../server/providers/id3-tag.cjs");
const { resolveSoundCloudAudio } = require("../server/providers/local-soundcloud.cjs");
const { hasFFmpeg, importConfirmedSource } = require("../server/providers/local-import-platform.cjs");
const HLS_DIRECTORY = path.join(os.tmpdir(), "slopify-soundcloud");

const file = (name) => path.join(dir, name);
let nextName = 0;
const fresh = (extension) => file(`f${++nextName}${extension}`);

/* ───────────────────────── writing boxes ───────────────────────── */

const u32 = (...values) => {
  const buf = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => buf.writeUInt32BE(value, i * 4));
  return buf;
};
function box(type, ...parts) {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
}
const fullBox = (type, version, flags, ...parts) => box(type, u32(((version & 0xff) << 24) | flags), ...parts);
const matrix = u32(0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000);

/** A fragmented MP4's init segment: ftyp and a moov with one track, its samples left to the fragments. */
function initSegment({ timescale = 44100, handler = "soun" } = {}) {
  const mvhd = fullBox("mvhd", 0, 0, u32(0, 0, 1000, 0, 0x00010000), Buffer.from([1, 0, 0, 0]), Buffer.alloc(8), matrix, Buffer.alloc(24), u32(2));
  const tkhd = fullBox("tkhd", 0, 3, u32(0, 0, 1, 0, 0), Buffer.alloc(8), Buffer.from([0, 0, 0, 0, 1, 0, 0, 0]), matrix, u32(0, 0));
  const mdhd = fullBox("mdhd", 0, 0, u32(0, 0, timescale, 0), Buffer.from([0x55, 0xc4, 0, 0]));
  const hdlr = fullBox("hdlr", 0, 0, u32(0), Buffer.from(handler, "latin1"), u32(0, 0, 0), Buffer.from("Track\0", "latin1"));
  const entry = box(handler === "soun" ? "mp4a" : "avc1", Buffer.alloc(6), Buffer.from([0, 1]), Buffer.alloc(8), Buffer.from([0, 2, 0, 16]), Buffer.alloc(4), u32(timescale * 65536));
  const stbl = box("stbl", fullBox("stsd", 0, 0, u32(1), entry), fullBox("stts", 0, 0, u32(0)), fullBox("stsc", 0, 0, u32(0)), fullBox("stsz", 0, 0, u32(0, 0)), fullBox("stco", 0, 0, u32(0)));
  const minf = box("minf", fullBox("smhd", 0, 0, u32(0)), box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1))), stbl);
  const trak = box("trak", tkhd, box("mdia", mdhd, hdlr, minf));
  const mvex = box("mvex", fullBox("trex", 0, 0, u32(1, 1, 1024, 0, 0)));
  return Buffer.concat([box("ftyp", Buffer.from("iso5", "latin1"), u32(512), Buffer.from("iso5iso6mp41", "latin1")), box("moov", mvhd, trak, mvex)]);
}

/** One fragment: a moof whose trun lists each sample's length and size, then an mdat with their bytes. */
function mediaSegment(sequence, decodeTime, samples) {
  const moof = (dataOffset) => box("moof", fullBox("mfhd", 0, 0, u32(sequence)), box("traf",
    fullBox("tfhd", 0, 0x020000, u32(1)),
    fullBox("tfdt", 1, 0, u32(Math.floor(decodeTime / 2 ** 32), decodeTime >>> 0)),
    fullBox("trun", 0, 0x000301, u32(samples.length, dataOffset), ...samples.map((sample) => u32(sample.duration, sample.data.length)))));
  const size = moof(0).length;
  return Buffer.concat([moof(size + 8), box("mdat", ...samples.map((sample) => sample.data))]);
}

/** A made-up song: `count` samples of random bytes and sizes, 1024 ticks each, in segments of `perSegment`. */
function fragmentedSong(count = 40, perSegment = 10) {
  const samples = Array.from({ length: count }, (_, i) => ({ duration: 1024, data: randomBytes(100 + ((i * 37) % 300)) }));
  const segments = [];
  for (let i = 0; i < count; i += perSegment) segments.push(mediaSegment(i / perSegment + 1, i * 1024, samples.slice(i, i + perSegment)));
  return { init: initSegment(), segments, samples, seconds: (count * 1024) / 44100 };
}

/* ───────────────────────── reading boxes ───────────────────────── */

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "udta", "ilst", "edts", "dinf", "mvex", "moof", "traf"]);
function parse(buf, start = 0, end = buf.length, parent = null) {
  const boxes = [];
  for (let at = start; at + 8 <= end;) {
    let size = buf.readUInt32BE(at);
    let header = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(at + 8)); header = 16; }
    assert.ok(size >= header && at + size <= end, `box at ${at} fits`);
    const type = buf.toString("latin1", at + 4, at + 8);
    const entry = { type, at, size, header, body: at + header, end: at + size };
    // meta is a full box: its children start after its version and flags. ilst items each hold a data box.
    if (CONTAINERS.has(type) || type === "meta" || parent === "ilst") {
      entry.children = parse(buf, entry.body + (type === "meta" ? 4 : 0), entry.end, type);
    }
    boxes.push(entry);
    at += size;
  }
  return boxes;
}
const find = (boxes, ...types) => types.reduce((found, type) => found?.children?.find((entry) => entry.type === type) ?? null, { children: boxes });

/** Every sample's bytes, in order, read through the plain file's stsz, stsc and stco/co64 tables. */
function samplesOf(buf, trackIndex = 0) {
  const top = parse(buf);
  const trak = find(top, "moov").children.filter((entry) => entry.type === "trak")[trackIndex];
  const stbl = find([trak], "trak", "mdia", "minf", "stbl");
  const table = (type) => stbl.children.find((entry) => entry.type === type);
  const stsz = table("stsz");
  const fixed = buf.readUInt32BE(stsz.body + 4);
  const count = buf.readUInt32BE(stsz.body + 8);
  const sizes = Array.from({ length: count }, (_, i) => fixed || buf.readUInt32BE(stsz.body + 12 + i * 4));
  const co = table("stco") || table("co64");
  const offsets = Array.from({ length: buf.readUInt32BE(co.body + 4) }, (_, i) => (co.type === "co64" ? Number(buf.readBigUInt64BE(co.body + 8 + i * 8)) : buf.readUInt32BE(co.body + 8 + i * 4)));
  const stsc = table("stsc");
  const rows = Array.from({ length: buf.readUInt32BE(stsc.body + 4) }, (_, i) => [buf.readUInt32BE(stsc.body + 8 + i * 12), buf.readUInt32BE(stsc.body + 12 + i * 12)]);
  const samples = [];
  let sample = 0;
  offsets.forEach((offset, chunk) => {
    const perChunk = rows.filter((row) => row[0] <= chunk + 1).at(-1)[1];
    for (let i = 0, at = offset; i < perChunk; i++, sample++) {
      samples.push(buf.subarray(at, at + sizes[sample]));
      at += sizes[sample];
    }
  });
  assert.equal(samples.length, count, "the chunks hold every sample");
  return samples;
}

/** The ilst items of a file, as { type: [dataType, value] }, and the meta's handler. */
function ilstOf(buf) {
  const top = parse(buf);
  const meta = find(top, "moov", "udta", "meta");
  if (!meta) return null;
  const hdlr = meta.children.find((entry) => entry.type === "hdlr");
  const items = {};
  for (const item of meta.children.find((entry) => entry.type === "ilst").children) {
    const data = item.children.find((entry) => entry.type === "data");
    items[item.type] = [buf.readUInt32BE(data.body), buf.subarray(data.body + 8, data.end)];
  }
  return { handler: buf.toString("latin1", hdlr.body + 8, hdlr.body + 16), items, udtaCount: find(top, "moov").children.filter((entry) => entry.type === "udta").length };
}

function assertPlain(buf) {
  const top = parse(buf);
  assert.deepEqual(top.map((entry) => entry.type), ["ftyp", "moov", "mdat"], "ftyp, moov first, then one mdat");
  assert.equal(find(top, "moov", "mvex"), null, "not fragmented");
}

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(500), Buffer.from([0xff, 0xd9])]);
const TAGS = { title: "Night Drive", artist: "The Testers", album: "Offline", year: "2021", comment: "Matched from https://example.test", cover: { kind: "jpeg", data: JPEG } };

/* ───────────────────────── a fake SoundCloud ───────────────────────── */

let nextTrack = 1000;
/**
 * A SoundCloud whose one track offers only AAC HLS. `routes` maps a media file's name to what to answer: a Buffer,
 * a string, a Response, or a function returning one. The playlist is `playlist`, its addresses relative.
 */
function fakeSoundCloud(playlist, routes) {
  const trackID = ++nextTrack;
  const permalink = `https://soundcloud.com/testers/song-${trackID}`;
  const hydration = [
    { hydratable: "apiClient", data: { id: "abcdefghijklmnopqrstuvwxyz012345" } },
    { hydratable: "sound", data: {
      kind: "track", id: trackID, title: "Night Drive", user: { username: "The Testers" }, permalink_url: permalink, full_duration: 1000,
      track_authorization: "authorization",
      media: { transcodings: [{ url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${trackID}/x/stream/hls`, preset: "aac_160k", snipped: false, format: { protocol: "hls", mime_type: 'audio/mp4; codecs="mp4a.40.2"' } }] },
    } },
  ];
  const playlistURL = `https://playback.media-streaming.soundcloud.cloud/${trackID}/aac_160k/playlist.m3u8?sig=1`;
  const requested = [];
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
    requested.push(url.toString());
    if (url.toString().startsWith(permalink)) return new Response(`<script>window.__sc_hydration = ${JSON.stringify(hydration)};</script>`);
    if (url.hostname === "api-v2.soundcloud.com") return new Response(JSON.stringify({ url: playlistURL }));
    if (url.toString() === playlistURL) return new Response(playlist);
    const name = path.posix.basename(url.pathname);
    const answer = routes[name];
    if (answer === undefined) return new Response("missing", { status: 404 });
    const value = typeof answer === "function" ? await answer(options) : answer;
    return value instanceof Response ? value : new Response(value);
  };
  return { trackID, permalink, fetchImpl, requested };
}

function hlsPlaylist(segmentNames, { map = 'URI="init.mp4"', extra = [] } = {}) {
  return ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:3", "#EXT-X-PLAYLIST-TYPE:VOD", ...extra,
    ...(map ? [`#EXT-X-MAP:${map}`] : []), ...segmentNames.flatMap((name) => ["#EXTINF:2.0,", name]), "#EXT-X-ENDLIST", ""].join("\n");
}

const leftovers = (trackID) => (fs.existsSync(HLS_DIRECTORY) ? fs.readdirSync(HLS_DIRECTORY) : []).filter((name) => name.startsWith(`${trackID}-`));

/* ───────────────────────── HLS without ffmpeg ───────────────────────── */

test("the app's code sees no ffmpeg here, as on the iPhone", () => {
  assert.equal(hasFFmpeg(), false);
});

test("an HLS-only SoundCloud track is joined into a plain M4A with its exact samples and length", async () => {
  const song = fragmentedSong(40, 10);
  const names = song.segments.map((_, i) => `segment-${i}.m4s`);
  const routes = Object.fromEntries([["init.mp4", song.init], ...song.segments.map((segment, i) => [names[i], segment])]);
  const sc = fakeSoundCloud(hlsPlaylist(names), routes);
  const resolved = await resolveSoundCloudAudio(sc.permalink, new AbortController().signal, sc.fetchImpl);
  assert.equal(resolved.format, "m4a");
  assert.equal(resolved.contentType, "audio/mp4");
  const buf = fs.readFileSync(resolved.localFile);
  assert.equal(resolved.contentLength, buf.length);
  assertPlain(buf);
  assert.deepEqual(samplesOf(buf), song.samples.map((sample) => sample.data));
  assert.ok(Math.abs((await mp4Duration(resolved.localFile)) - song.seconds) < 0.002, "its length is the samples' length");
  // Fetched in playlist order, each from the playlist's own (absolute, checked) address.
  const media = sc.requested.filter((url) => url.includes("media-streaming") && !url.endsWith("playlist.m3u8?sig=1"));
  assert.deepEqual(media.map((url) => path.posix.basename(new URL(url).pathname)), ["init.mp4", ...names]);
  assert.deepEqual(leftovers(sc.trackID), [path.basename(resolved.localFile)], "only the joined file is kept");
  // Asked again, the cached file is reused without fetching anything from the media hosts.
  const before = sc.requested.length;
  const again = await resolveSoundCloudAudio(sc.permalink, new AbortController().signal, sc.fetchImpl);
  assert.equal(again.localFile, resolved.localFile);
  assert.equal(sc.requested.slice(before).filter((url) => url.includes("media-streaming")).length, 0, "nothing is fetched from the media hosts again");
});

test("a segment answered with a server error is tried once more", async () => {
  const song = fragmentedSong(20, 10);
  let tries = 0;
  const sc = fakeSoundCloud(hlsPlaylist(["a.m4s", "b.m4s"]), {
    "init.mp4": song.init, "a.m4s": song.segments[0],
    "b.m4s": () => (++tries === 1 ? new Response("busy", { status: 503 }) : new Response(song.segments[1])),
  });
  const resolved = await resolveSoundCloudAudio(sc.permalink, new AbortController().signal, sc.fetchImpl);
  assert.equal(tries, 2);
  assert.deepEqual(samplesOf(fs.readFileSync(resolved.localFile)), song.samples.map((sample) => sample.data));
});

/** A response whose connection drops after its first bytes. */
const dropped = (bytes) => new Response(new ReadableStream({
  pull(controller) { controller.enqueue(bytes.subarray(0, 16)); controller.error(new TypeError("terminated")); },
}));

test("a segment whose connection drops partway is fetched again once, then fails as unreachable", async () => {
  const song = fragmentedSong(20, 10);
  let tries = 0;
  const once = fakeSoundCloud(hlsPlaylist(["a.m4s", "b.m4s"]), {
    "init.mp4": song.init, "a.m4s": song.segments[0],
    "b.m4s": () => (++tries === 1 ? dropped(song.segments[1]) : new Response(song.segments[1])),
  });
  const resolved = await resolveSoundCloudAudio(once.permalink, new AbortController().signal, once.fetchImpl);
  assert.equal(tries, 2);
  assert.deepEqual(samplesOf(fs.readFileSync(resolved.localFile)), song.samples.map((sample) => sample.data));
  await rejects(hlsPlaylist(["a.m4s", "b.m4s"]), { "init.mp4": song.init, "a.m4s": song.segments[0], "b.m4s": () => dropped(song.segments[1]) }, { code: "SOUNDCLOUD_UNREACHABLE" });
});

test("a segment placing its samples by absolute offset is turned down rather than joined wrongly", async () => {
  const song = fragmentedSong(10, 5);
  const absolute = Buffer.from(song.segments[1]);
  // The tfhd sits after moof(8) + mfhd(16) + traf header(8); its flags word follows its own 8-byte header.
  assert.equal(absolute.toString("latin1", 36, 40), "tfhd");
  absolute.writeUInt32BE(absolute.readUInt32BE(40) | 0x01, 40);
  await rejects(hlsPlaylist(["a.m4s", "b.m4s"]), { "init.mp4": song.init, "a.m4s": song.segments[0], "b.m4s": absolute }, { message: /local media processor/ });
});

async function rejects(playlist, routes, expected) {
  const sc = fakeSoundCloud(playlist, routes);
  await assert.rejects(resolveSoundCloudAudio(sc.permalink, new AbortController().signal, sc.fetchImpl), expected);
  assert.deepEqual(leftovers(sc.trackID), [], "a failed join leaves nothing behind");
  return sc;
}

test("encrypted, MPEG-TS, byte-range and changing-format streams are turned down with a clear reason", async () => {
  const song = fragmentedSong(10, 5);
  const routes = { "init.mp4": song.init, "a.m4s": song.segments[0], "b.m4s": song.segments[1] };
  const encrypted = await rejects(hlsPlaylist(["a.m4s"], { extra: ['#EXT-X-KEY:METHOD=AES-128,URI="key.bin"'] }), routes, { code: "SOUNDCLOUD_STREAM_UNAVAILABLE", message: /encrypted/ });
  assert.ok(!encrypted.requested.some((url) => url.endsWith(".m4s") || url.endsWith("init.mp4")), "nothing is fetched for an encrypted stream");
  await rejects(hlsPlaylist(["a.m4s"], { extra: ["#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"key.bin\""] }), routes, { message: /encrypted/ });
  // No init segment: MPEG-TS (or bare AAC) segments.
  await rejects(hlsPlaylist(["a.ts"], { map: null }), { "a.ts": Buffer.alloc(376, 0x47) }, { code: "SOUNDCLOUD_STREAM_UNAVAILABLE", message: /local media processor/ });
  // An init segment, but a segment that is MPEG-TS anyway.
  await rejects(hlsPlaylist(["a.m4s", "b.ts"]), { ...routes, "b.ts": Buffer.alloc(376, 0x47) }, { message: /local media processor/ });
  await rejects(hlsPlaylist(["a.m4s"], { map: 'URI="init.mp4",BYTERANGE="800@0"' }), routes, { message: /local media processor/ });
  await rejects(hlsPlaylist(["a.m4s"], { extra: ['#EXT-X-MAP:URI="other.mp4"'] }), routes, { message: /local media processor/ });
  // An adaptive (master) playlist names other playlists, not segments.
  await rejects("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvariant.m3u8\n", routes, { message: /adaptive/ });
  // METHOD=NONE is no encryption at all.
  const sc = fakeSoundCloud(hlsPlaylist(["a.m4s", "b.m4s"], { extra: ["#EXT-X-KEY:METHOD=NONE"] }), routes);
  const resolved = await resolveSoundCloudAudio(sc.permalink, new AbortController().signal, sc.fetchImpl);
  assert.deepEqual(samplesOf(fs.readFileSync(resolved.localFile)), song.samples.map((sample) => sample.data));
});

test("unsafe addresses, missing segments and oversized answers fail the join and leave nothing behind", async () => {
  const song = fragmentedSong(10, 5);
  const routes = { "init.mp4": song.init, "a.m4s": song.segments[0], "b.m4s": song.segments[1] };
  await rejects(hlsPlaylist(["a.m4s", "http://evil.test/b.m4s"]), routes, { code: "SOUNDCLOUD_UNSAFE_STREAM" });
  await rejects(hlsPlaylist(["a.m4s", "https://evil.test/b.m4s"]), routes, { code: "SOUNDCLOUD_UNSAFE_STREAM" });
  // A redirect off SoundCloud's media hosts.
  await rejects(hlsPlaylist(["a.m4s", "b.m4s"]), { ...routes, "b.m4s": new Response(null, { status: 302, headers: { location: "https://evil.test/b.m4s" } }) }, { code: "SOUNDCLOUD_UNSAFE_REDIRECT" });
  await rejects(hlsPlaylist(["a.m4s", "gone.m4s"]), routes, { code: "SOUNDCLOUD_NOT_FOUND" });
  await rejects(hlsPlaylist(["a.m4s", "b.m4s"]), { ...routes, "b.m4s": new Response(song.segments[1], { headers: { "content-length": String(64 * 1024 * 1024) } }) }, { code: "SOUNDCLOUD_RESPONSE_TOO_LARGE" });
  // Segments that don't describe the init's track (a broken stream) are refused by the join.
  await rejects(hlsPlaylist(["a.m4s"]), { ...routes, "init.mp4": box("ftyp", Buffer.from("iso5", "latin1"), u32(0)) }, { code: "MP4_JOIN_UNSUPPORTED" });
});

test("stopping a join partway stops its fetches and leaves nothing behind", async () => {
  const song = fragmentedSong(30, 10);
  const controller = new AbortController();
  let fetchedAfterStop = 0;
  const routes = {
    "init.mp4": song.init, "a.m4s": song.segments[0],
    "b.m4s": () => { controller.abort(); return new Response(song.segments[1]); },
    "c.m4s": () => { fetchedAfterStop++; return new Response(song.segments[2]); },
  };
  const sc = fakeSoundCloud(hlsPlaylist(["a.m4s", "b.m4s", "c.m4s"]), routes);
  await assert.rejects(resolveSoundCloudAudio(sc.permalink, controller.signal, sc.fetchImpl), { name: "AbortError" });
  assert.equal(fetchedAfterStop, 0);
  assert.deepEqual(leftovers(sc.trackID), []);
});

/* ───────────────────────── MP4 tags ───────────────────────── */

function writeFragmented(song) {
  const input = fresh(".m4a");
  fs.writeFileSync(input, Buffer.concat([song.init, ...song.segments]));
  return input;
}

function assertTags(buf, { cover = true, year = true } = {}) {
  const ilst = ilstOf(buf);
  assert.ok(ilst, "the moov has udta/meta");
  assert.equal(ilst.handler, "mdirappl", "an iTunes metadata handler");
  assert.equal(ilst.udtaCount, 1);
  const text = (type) => (ilst.items[type] ? [ilst.items[type][0], ilst.items[type][1].toString("utf8")] : undefined);
  assert.deepEqual(text("©nam"), [1, TAGS.title]);
  assert.deepEqual(text("©ART"), [1, TAGS.artist]);
  assert.deepEqual(text("©alb"), [1, TAGS.album]);
  assert.deepEqual(text("©day"), year ? [1, TAGS.year] : undefined);
  if (cover) {
    assert.equal(ilst.items.covr[0], 13, "a JPEG cover");
    assert.ok(ilst.items.covr[1].equals(JPEG));
  } else assert.equal(ilst.items.covr, undefined);
  return ilst;
}

test("joinMP4 tags the plain file it writes, the chunk offsets counting the bigger moov", async () => {
  const song = fragmentedSong(50, 7);
  const input = writeFragmented(song);
  const plain = fresh(".m4a");
  const tagged = fresh(".m4a");
  await joinMP4([input], plain);
  await joinMP4([input], tagged, undefined, { tags: TAGS });
  const plainBuf = fs.readFileSync(plain);
  const buf = fs.readFileSync(tagged);
  assertPlain(buf);
  assertTags(buf);
  assert.equal(ilstOf(plainBuf), null, "untagged when no tags are given");
  assert.ok(buf.length > plainBuf.length + JPEG.length);
  assert.deepEqual(samplesOf(buf), song.samples.map((sample) => sample.data));
  assert.equal(await mp4Duration(tagged), await mp4Duration(plain));
});

test("tagMP4 tags a plain MP4 in place of its old details, and makes a fragmented one plain", async () => {
  const song = fragmentedSong(30, 10);
  const input = writeFragmented(song);
  const plain = fresh(".m4a");
  await joinMP4([input], plain, undefined, { tags: { ...TAGS, title: "Old title" } });
  const retagged = fresh(".m4a");
  await tagMP4(plain, retagged, TAGS);
  const buf = fs.readFileSync(retagged);
  assertPlain(buf);
  assertTags(buf);
  assert.deepEqual(samplesOf(buf), song.samples.map((sample) => sample.data));
  // Tagged again without a cover or year: the moov shrinks and the offsets move back.
  const smaller = fresh(".m4a");
  await tagMP4(retagged, smaller, { ...TAGS, cover: null, year: null });
  const smallerBuf = fs.readFileSync(smaller);
  assertTags(smallerBuf, { cover: false, year: false });
  assert.deepEqual(samplesOf(smallerBuf), song.samples.map((sample) => sample.data));
  // A fragmented input is joined as well as tagged.
  const fromFragmented = fresh(".m4a");
  await tagMP4(input, fromFragmented, TAGS);
  assertPlain(fs.readFileSync(fromFragmented));
  assertTags(fs.readFileSync(fromFragmented));
  assert.deepEqual(samplesOf(fs.readFileSync(fromFragmented)), song.samples.map((sample) => sample.data));
});

test("a PNG cover is marked as one, and text in any script is kept as UTF-8", async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)]);
  const output = fresh(".m4a");
  await joinMP4([writeFragmented(fragmentedSong(5, 5))], output, undefined, { tags: { title: "Café ☕ 東京", artist: "Ñandú", cover: { kind: "png", data: png } } });
  const { items } = ilstOf(fs.readFileSync(output));
  assert.equal(items["©nam"][1].toString("utf8"), "Café ☕ 東京");
  assert.equal(items["©alb"], undefined, "no album, no album item");
  assert.equal(items.covr[0], 14);
  assert.ok(items.covr[1].equals(png));
});

/* ───────────────────────── ID3 ───────────────────────── */

/** An ID3v2 tag's frames as { id: body }. */
function id3Frames(buf) {
  assert.equal(buf.toString("latin1", 0, 3), "ID3");
  assert.equal(buf[3], 3, "ID3v2.3");
  const size = (buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9];
  const frames = {};
  for (let at = 10; at + 10 <= 10 + size;) {
    const id = buf.toString("latin1", at, at + 4);
    const length = buf.readUInt32BE(at + 4);
    frames[id] = buf.subarray(at + 10, at + 10 + length);
    at += 10 + length;
  }
  return { frames, end: 10 + size };
}
const id3Text = (body) => (body[0] === 1 ? body.subarray(3).toString("utf16le") : body.subarray(1).toString("latin1"));

test("tagMP3 puts an ID3v2.3 tag in front of the audio, replacing the one it had", async () => {
  const audio = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), randomBytes(5000)]);
  // An ID3v2.4 tag already there (with a footer), as encoders write.
  const oldBody = Buffer.concat([Buffer.from("TSSE", "latin1"), u32(6), Buffer.alloc(2), Buffer.from("\u0003Lavf\0", "latin1")]);
  const old = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0x10, 0, 0, 0, oldBody.length]), oldBody, Buffer.from([0x33, 0x44, 0x49, 4, 0, 0x10, 0, 0, 0, oldBody.length])]);
  const input = fresh(".mp3");
  const v1 = Buffer.concat([Buffer.from("TAGOld v1 title", "latin1"), Buffer.alloc(128 - 15)]);
  fs.writeFileSync(input, Buffer.concat([old, audio, v1]));
  const output = fresh(".mp3");
  await tagMP3(input, output, { ...TAGS, title: "Café ☕" });
  const buf = fs.readFileSync(output);
  const { frames, end } = id3Frames(buf);
  assert.deepEqual(Object.keys(frames).sort(), ["APIC", "COMM", "TALB", "TIT2", "TPE1", "TYER"]);
  assert.equal(frames.TIT2[0], 1, "UTF-16 for text beyond Latin-1");
  assert.equal(id3Text(frames.TIT2), "Café ☕");
  assert.equal(frames.TPE1[0], 0, "Latin-1 when it fits");
  assert.equal(id3Text(frames.TPE1), TAGS.artist);
  assert.equal(id3Text(frames.TALB), TAGS.album);
  assert.equal(id3Text(frames.TYER), "2021");
  assert.equal(frames.COMM.toString("latin1", 1, 4), "eng");
  assert.equal(frames.COMM.subarray(5).toString("latin1"), TAGS.comment);
  const apic = frames.APIC;
  assert.equal(apic.toString("latin1", 1, 11), "image/jpeg");
  assert.equal(apic[12], 3, "the front cover");
  assert.ok(apic.subarray(14).equals(JPEG));
  assert.ok(buf.subarray(end).equals(audio), "the audio follows, as it was, without the old ID3v2 and ID3v1 tags");
});

/* ───────────────────────── importing without ffmpeg ───────────────────────── */

const fakeArtwork = (bytes) => async (_url, directory) => {
  const cover = path.join(directory, "cover.jpg");
  fs.writeFileSync(cover, bytes);
  return cover;
};
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const importInput = (sourceURL, mediaKind = "audio") => ({
  sourceURL, mediaKind, existing: [], destinationDirectory: fresh(""), temporaryRoot: dir,
  metadata: { title: TAGS.title, artist: TAGS.artist, album: TAGS.album, releaseDate: "2021-05-04", artworkURL: "https://i.scdn.co/image/x", sourceURL },
});

test("a YouTube M4A saved without ffmpeg is made plain and tagged with its details and cover", async () => {
  const song = fragmentedSong(30, 10);
  const bytes = Buffer.concat([song.init, ...song.segments]);
  const result = await importConfirmedSource(importInput("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), new AbortController().signal, () => {}, {
    async downloadYouTubeAudio(_source, destination) {
      fs.writeFileSync(destination, bytes);
      return { preview: { title: "x", author: "y", sourceURL: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }, download: { sha256: sha256(bytes) } };
    },
    fetchArtwork: fakeArtwork(JPEG),
  });
  assert.equal(result.kind, "created");
  assert.equal(path.extname(result.filePath), ".m4a");
  const buf = fs.readFileSync(result.filePath);
  assertPlain(buf);
  const { items } = assertTags(buf);
  assert.equal(items["©cmt"][1].toString("utf8"), "Matched from https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.deepEqual(samplesOf(buf), song.samples.map((sample) => sample.data));
  assert.equal(result.contentSha256, sha256(buf));
  assert.equal(result.sourceSha256, sha256(bytes));
});

test("a SoundCloud MP3 saved without ffmpeg stays an MP3 with an ID3 tag; a WebP cover is left out", async () => {
  const audio = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), randomBytes(3000)]);
  const webp = Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBP", "latin1"), randomBytes(32)]);
  const download = (cover) => importConfirmedSource(importInput("https://soundcloud.com/testers/night-drive"), new AbortController().signal, () => {}, {
    async downloadSoundCloudAudio(_source, destination) {
      fs.writeFileSync(destination, audio);
      return { preview: { title: "x", author: "y", sourceURL: "https://soundcloud.com/testers/night-drive" }, download: { sha256: sha256(audio), format: "mp3" } };
    },
    fetchArtwork: fakeArtwork(cover),
  });
  const result = await download(JPEG);
  assert.equal(path.extname(result.filePath), ".mp3");
  const buf = fs.readFileSync(result.filePath);
  const { frames, end } = id3Frames(buf);
  assert.equal(id3Text(frames.TIT2), TAGS.title);
  assert.equal(id3Text(frames.TYER), "2021", "the year from the release date");
  assert.ok(frames.APIC.subarray(14).equals(JPEG));
  assert.ok(buf.subarray(end).equals(audio));
  const withWebP = id3Frames(fs.readFileSync((await download(webp)).filePath));
  assert.equal(withWebP.frames.APIC, undefined);
  assert.equal(id3Text(withWebP.frames.TIT2), TAGS.title);
});

test("an HLS-only SoundCloud track saved without ffmpeg is the joined M4A, tagged", async () => {
  const song = fragmentedSong(30, 10);
  const names = song.segments.map((_, i) => `s${i}.m4s`);
  const sc = fakeSoundCloud(hlsPlaylist(names), Object.fromEntries([["init.mp4", song.init], ...song.segments.map((segment, i) => [names[i], segment])]));
  const result = await importConfirmedSource(importInput(sc.permalink), new AbortController().signal, () => {}, {
    async downloadSoundCloudAudio(source, destination, signal) {
      const resolved = await resolveSoundCloudAudio(source, signal, sc.fetchImpl);
      fs.copyFileSync(resolved.localFile, destination);
      return { preview: { title: "x", author: "y", sourceURL: sc.permalink }, download: { sha256: sha256(fs.readFileSync(destination)), format: "m4a" } };
    },
    fetchArtwork: fakeArtwork(JPEG),
  });
  assert.equal(path.extname(result.filePath), ".m4a");
  const buf = fs.readFileSync(result.filePath);
  assertPlain(buf);
  assertTags(buf);
  assert.deepEqual(samplesOf(buf), song.samples.map((sample) => sample.data));
});

test("a YouTube video joined without ffmpeg carries the details ffmpeg's mux writes", async () => {
  const picture = fragmentedSong(20, 10);
  const sound = fragmentedSong(30, 10);
  const pictureInit = initSegment({ timescale: 44100, handler: "vide" });
  const result = await importConfirmedSource(importInput("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "video"), new AbortController().signal, () => {}, {
    async downloadYouTubeVideo(_source, destination) {
      const video = `${destination}.video.mp4`;
      const audio = `${destination}.audio.m4a`;
      fs.writeFileSync(video, Buffer.concat([pictureInit, ...picture.segments]));
      fs.writeFileSync(audio, Buffer.concat([sound.init, ...sound.segments]));
      return { preview: { title: "x", author: "y", sourceURL: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }, separateStreams: { video: { path: video }, audio: { path: audio } } };
    },
    fetchArtwork: fakeArtwork(JPEG),
  });
  const buf = fs.readFileSync(result.filePath);
  assertPlain(buf);
  const { items } = assertTags(buf, { cover: false });
  assert.equal(items["©cmt"][1].toString("utf8"), "Downloaded from https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.deepEqual(samplesOf(buf, 0), picture.samples.map((sample) => sample.data));
  assert.deepEqual(samplesOf(buf, 1), sound.samples.map((sample) => sample.data));
  assert.equal(result.sourceSha256, sha256(buf));
});

/* ───────────────────────── checked by the real ffmpeg ───────────────────────── */

function run(...args) {
  const done = spawnSync(ffmpeg, ["-hide_banner", "-y", ...args], { encoding: "utf8" });
  if (done.status !== 0) throw new Error(`ffmpeg ${args.join(" ")}: ${done.stderr}`);
}
/** That ffmpeg decodes the whole file without a complaint. */
function assertDecodes(filePath) {
  const done = spawnSync(ffmpeg, ["-hide_banner", "-v", "error", "-i", filePath, "-f", "null", "-"], { encoding: "utf8" });
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stderr.trim(), "", "decodes without errors");
}
/** What `ffmpeg -i` says about a file (it exits 1, having no output). */
const described = (filePath) => spawnSync(ffmpeg, ["-hide_banner", "-i", filePath], { encoding: "utf8" }).stderr;
function assertDescribed(info, { cover = true, year = true } = {}) {
  assert.match(info, /title\s+: Night Drive/);
  assert.match(info, /artist\s+: The Testers/);
  assert.match(info, /album\s+: Offline/);
  if (year) assert.match(info, /date\s+: 2021/);
  if (cover) assert.match(info, /Video: (mjpeg|png).*\(attached pic\)/);
}

test("ffmpeg decodes a real HLS track joined and tagged without it, and reads its tags and cover", async () => {
  const hls = path.join(dir, "real-hls");
  fs.mkdirSync(hls);
  run("-f", "lavfi", "-i", "sine=frequency=440:duration=7", "-c:a", "aac", "-b:a", "128k", "-f", "hls", "-hls_time", "2",
    "-hls_segment_type", "fmp4", "-hls_playlist_type", "vod", "-hls_fmp4_init_filename", "init.mp4",
    "-hls_segment_filename", path.join(hls, "seg%d.m4s"), path.join(hls, "list.m3u8"));
  run("-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", file("cover.jpg"));
  const playlist = fs.readFileSync(path.join(hls, "list.m3u8"), "utf8");
  const routes = Object.fromEntries(fs.readdirSync(hls).filter((name) => name !== "list.m3u8").map((name) => [name, fs.readFileSync(path.join(hls, name))]));
  const sc = fakeSoundCloud(playlist, routes);
  const resolved = await resolveSoundCloudAudio(sc.permalink, new AbortController().signal, sc.fetchImpl);
  assertPlain(fs.readFileSync(resolved.localFile));
  assertDecodes(resolved.localFile);
  assert.match(described(resolved.localFile), /Duration: 00:00:07\.0/);
  const tagged = fresh(".m4a");
  await tagMP4(resolved.localFile, tagged, { ...TAGS, cover: { kind: "jpeg", data: fs.readFileSync(file("cover.jpg")) } });
  assertDecodes(tagged);
  const info = described(tagged);
  assertDescribed(info);
  assert.match(info, /Duration: 00:00:07\.0/);
});

test("ffmpeg decodes and reads an MP3, a plain moov-last M4A and a joined video tagged without it", async () => {
  run("-f", "lavfi", "-i", "color=c=blue:s=48x48", "-frames:v", "1", file("cover.png"));
  const cover = { kind: "png", data: fs.readFileSync(file("cover.png")) };

  run("-f", "lavfi", "-i", "sine=frequency=330:duration=4", "-c:a", "libmp3lame", "-b:a", "128k", "-metadata", "title=Encoder title", file("real.mp3"));
  const mp3 = fresh(".mp3");
  await tagMP3(file("real.mp3"), mp3, { ...TAGS, cover });
  assertDecodes(mp3);
  const mp3Info = described(mp3);
  assertDescribed(mp3Info);
  assert.doesNotMatch(mp3Info, /Encoder title/, "the old tag is gone");
  assert.match(mp3Info, /comment\s+: Matched from https:\/\/example\.test/);

  // ffmpeg writes its moov last unless told otherwise: the chunk offsets before it don't move.
  run("-f", "lavfi", "-i", "sine=frequency=550:duration=3", "-c:a", "aac", file("moov-last.m4a"));
  const moovLast = parse(fs.readFileSync(file("moov-last.m4a"))).map((entry) => entry.type);
  assert.ok(moovLast.indexOf("moov") > moovLast.indexOf("mdat"), "the fixture has its moov last");
  const m4a = fresh(".m4a");
  await tagMP4(file("moov-last.m4a"), m4a, { ...TAGS, cover });
  assertDecodes(m4a);
  assertDescribed(described(m4a));

  const fragmented = ["-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4"];
  run("-f", "lavfi", "-i", "testsrc=s=160x120:r=25:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "25", ...fragmented, file("video.mp4"));
  run("-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "aac", ...fragmented, file("audio.m4a"));
  const video = fresh(".mp4");
  await joinMP4([file("video.mp4"), file("audio.m4a")], video, undefined, { tags: { ...TAGS, cover: null } });
  assertDecodes(video);
  const videoInfo = described(video);
  assertDescribed(videoInfo, { cover: false });
  assert.match(videoInfo, /Video: h264/);
  assert.match(videoInfo, /Audio: aac/);
});
