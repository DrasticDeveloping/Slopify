import type { Playlist } from "../data/types";
import { ThisDevice, thisDevice } from "../lib/native";
import { likedPlaylist } from "../data/library";
import type { Listen } from "../recommend/taste";
import { adoptMixes, currentMixes, onMixes, type Mix } from "../recommend/mixes";
import { applyEngineSettings, setSpeed, toast, toggleShuffle } from "./actions";
import { connectLibrarySync, defaultSettings, getState, initialLibrarySync, persistLater, savingLater, setState, subscribe, type AppState, type Settings } from "./store";
import { adoptPlaybackSpot, device, onPlaybackSpot, playbackSpot, type PlaybackSpot } from "./resume";
import { adoptSlipIns, allSlipIns, onSlipIns, type SlipIn } from "./slipins";
import { fromSyncedStream, registerStreams, syncServerLibrary, syncedStream, syncedStreamSong, type StreamSong } from "./importer";
import { flushSongChanges } from "./song-api";
import { CloudError, cloudCall, deleteSignIn, getAccount, onSignedIn, signOut } from "./cloud";
import { leaveRoom } from "./listen";
import { cloudSongsSince, forgetCloudSongs, syncCloudSongs, type CloudSongChanges } from "./cloud-sync";
import { claimSocial, receiveSocial, type Social } from "./social";

/*
 * Library data on the music server: playlists, likes, listening history,
 * settings, slip-ins, today's mixes, shuffle/repeat/speed and the song you were
 * playing, kept in step between every browser that uses this server.
 *
 * The server holds one versioned document. Each browser remembers the version
 * it last agreed on (the base) and merges three ways: anything changed only
 * here or only there is kept, deletions included; something changed on both
 * sides keeps this browser's version. Counters (listening minutes, kept/rejected
 * tallies, slip-in plays) are kept per device instead, and added up (see below).
 *
 * Only songs on the music server (track ids "srv_…") are synced, and the
 * streamed songs of playlists made without downloading (track ids "stream_…",
 * with what's needed to stream each one: `streams`) and of slip-ins (each
 * slip-in keeps its own). Songs added from this computer and other streamed
 * suggestions stay on this device.
 *
 * Signed in to a Slopify account, the same data is also merged, the same way,
 * with the account's copy (cloud/), so it follows the account to other
 * computers. The account's songs are synced first (cloud-sync.ts), so the
 * songs its playlists name exist here under the same ids.
 */

/**
 * Settings that describe this device rather than the listener, or that are kept
 * per device to spare the online service (lyrics timing changes a click at a time).
 */
const DEVICE_SETTINGS = new Set<keyof Settings>(["downloadMode", "lyricsOffsets"]);
const QUICK = 2000;
const SLOW = 30_000;
const POLL = 30_000;
/** The account's copy costs a request to the online service, so it's only checked this often while the window has focus. */
const CLOUD_POLL = 30_000;
/** Listening progress and where you left off reach the account within this long. */
const CLOUD_SLOW = 5 * 60_000;
/** A failed account sync waits this long before an automatic retry. */
const CLOUD_RETRY = 60_000;
/**
 * A first failure to get through to the account (a Wi-Fi blip, say) is retried
 * this soon, unannounced; only a second one in a row is told.
 */
const CLOUD_BLIP_RETRY = 15_000;
/** Coming back to the window checks the account if it hasn't been checked for this long. */
const CLOUD_ON_FOCUS = 30_000;
const MAX_LISTENS = 500;
/** Where the account's agreed copy is kept, per account. */
const CLOUD_BASE = "slopify.cloud-state.v1.";

type Counter = number | number[];
interface LibraryData {
  version: 1;
  playlists: Record<string, Playlist>;
  playlistOrder: string[];
  likes: Record<string, number>;
  saves: Record<string, Record<string, number>>;
  hidden: Record<string, number>;
  hiddenDiscoveries: Record<string, number>;
  reasons: Record<string, Counter>;
  listens: Record<string, Listen>;
  plays: Record<string, { id: string; at: number }>;
  listenLog: Record<string, number>;
  settings: Record<string, unknown>;
  // Added later: a copy saved by an older version lacks these, which counts as unchanged.
  slipIns?: Record<string, SlipIn>;
  mixes?: Record<string, Mix>;
  /** Shuffle, repeat and speed. Volume stays with each device (speakers and headphones differ). */
  playback?: Record<string, unknown>;
  /** Where you left off. */
  spot?: PlaybackSpot | null;
  /** Each device's own counters. `reasons`, `listenLog` and the slip-in counts above are their totals, for older versions. */
  counts?: Record<string, DeviceCounts>;
  /** When recommendations were last reset: kept/rejected counts from before it are forgotten. */
  reasonsResetAt?: number;
  /** Streamed songs in playlists (made without downloading them), by track id: how to stream each one. */
  streams?: Record<string, StreamSong>;
}
interface Base { rev: number; data: LibraryData | null }

const synced = (id: string) => id.startsWith("srv_");
/** A streamed song's track id (see importer.ts streamTrackId): the same on every device, made from its source. */
const streamed = (id: string) => id.startsWith("stream_");
/** Slip-ins that are synced: music-server songs, and streamed songs that keep what's needed to stream them. */
const followed = (records: Record<string, SlipIn>) => pick(records, (id) => synced(id) || (streamed(id) && Boolean(records[id].stream)));
/** JSON with every object's keys in one order, so copies that list the same keys differently still agree (and never re-save each other's order). */
const stable = (value: unknown) => JSON.stringify(value, (_key, v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v);
const same = (a: unknown, b: unknown) => a === b || stable(a) === stable(b);
const pick = <T>(map: Record<string, T>, keep: (key: string) => boolean) => Object.fromEntries(Object.entries(map).filter(([key]) => keep(key))) as Record<string, T>;
/** Liked Songs always has the app's own name, description and art; only its songs are synced. */
const canonical = (p: Playlist) => (p.id === "liked" ? likedPlaylist(p) : p);
const canonicalAll = (list: Record<string, Playlist>) => Object.fromEntries(Object.entries(list).map(([id, p]) => [id, canonical(p)]));
/** The listener's settings (not this device's), limited to settings this version of the app has. */
const listenerSettings = (settings: Record<string, unknown>) => pick(settings, (key) => key in defaultSettings && !DEVICE_SETTINGS.has(key as keyof Settings));
/**
 * Settings from a newer version, which this one doesn't have, and device settings
 * an older version did sync: kept as they are in the copy, so this version never
 * deletes them and the other one never puts them back (the two would otherwise
 * re-save the library at each other endlessly).
 */
const newerSettings = (settings: Record<string, unknown> = {}) => pick(settings, (key) => !(key in defaultSettings) || DEVICE_SETTINGS.has(key as keyof Settings));
/** Shuffle, repeat and speed as a new device starts: the baseline, so its defaults never override yours. */
const PLAYBACK_DEFAULTS: Record<string, unknown> = { shuffle: false, repeat: "off", speed: 1 };
/** Mixes keyed in one order everywhere, so devices listing them differently still agree. */
const byId = <T>(map: Record<string, T>) => Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));

/* ───────────────────────── counters, kept per device ───────────────────────── */

/*
 * Each device publishes only its own counts (`counts[device]`), and the totals
 * are their sum. A device's counts that arrive twice (by the music server and
 * by the account), or late, only replace its older ones (the higher `seq`
 * wins), so nothing is counted twice and nothing is lost.
 *
 * Totals synced before counts were kept per device are one more entry,
 * "legacy". A device's own counts are what it added beyond its `baseline`: its
 * counters when it first ran this version, less anything it hadn't synced yet.
 * Nothing stored is rewritten for that, so it can never happen twice.
 *
 * A copy saved by an older version has totals but no `counts`. Its totals are
 * taken as legacy only while no other device's counts are known (once they
 * are, an older version's totals already include them); that device's later
 * plays reach the others once it updates. Two such copies (the music server's
 * and the account's) usually share most of their plays, so legacy keeps the
 * higher of each count.
 *
 * Kept/rejected counts can also shrink (they're halved as they grow, see
 * countReason), so a device's own may be below its baseline: negative.
 *
 * Resetting recommendations forgets kept/rejected counts from before it: each
 * device's counts say which reset they were written after (`resetAt`), and
 * those written before the latest one (legacy and baseline too) have none.
 *
 * Tabs of one browser are one device. Two tabs counting at once keep the
 * newest tab's counts, as their shared storage already does.
 */
const LEGACY = "legacy";
/** A slip-in's [slipped, finished, skipped]. */
type Slips = [number, number, number];
interface Counts { reasons: Record<string, [number, number]>; listenLog: Record<string, number>; slipIns: Record<string, Slips> }
interface DeviceCounts extends Counts { seq: number; /** The recommendations reset this device had taken in when it wrote these. */ resetAt?: number }
/** This device's counts as last published, what they're measured from, and every other device's as last seen. */
interface Tallies { own: DeviceCounts; baseline: Counts; peers: Record<string, DeviceCounts> }

const noCounts = (): Counts => ({ reasons: {}, listenLog: {}, slipIns: {} });
/** `a` with `b` worked in, key by key (and position by position). */
function combine<T extends number | number[]>(a: Record<string, T>, b: Record<string, T>, f: (x: number, y: number) => number): Record<string, T> {
  const out: Record<string, number | number[]> = { ...a };
  for (const [key, y] of Object.entries(b)) {
    const x = out[key];
    out[key] = typeof y === "number" ? f(typeof x === "number" ? x : 0, y) : y.map((n, i) => f(Array.isArray(x) ? x[i] ?? 0 : 0, n));
  }
  return out as Record<string, T>;
}
/** `a`'s keys only, each worked with `b`'s (zero where `b` has none). */
function within<T extends number | number[]>(a: Record<string, T>, b: Record<string, T>, f: (x: number, y: number) => number): Record<string, T> {
  return pick(combine(a, b, f), (key) => key in a);
}
const plus = (x: number, y: number) => x + y;
const less = (x: number, y: number) => Math.max(0, x - y);
const minus = (x: number, y: number) => x - y;
const eachCount = (a: Counts, b: Counts, f: (x: number, y: number) => number): Counts => ({
  reasons: combine(a.reasons, b.reasons, f), listenLog: combine(a.listenLog, b.listenLog, f), slipIns: combine(a.slipIns, b.slipIns, f),
});
const eachWithin = (a: Counts, b: Counts, f: (x: number, y: number) => number): Counts => ({
  reasons: within(a.reasons, b.reasons, f), listenLog: within(a.listenLog, b.listenLog, f), slipIns: within(a.slipIns, b.slipIns, f),
});

const slipsOf = (records: Record<string, SlipIn> = {}) => Object.fromEntries(Object.entries(records).map(([id, r]) => [id, [r.slipped, r.finished, r.skipped] as Slips]));
const pairs = (reasons: Record<string, Counter> = {}) => pick(reasons, (k) => Array.isArray(reasons[k]) && (reasons[k] as number[]).length === 2) as Record<string, [number, number]>;
/** A copy saved before counts were kept per device: its totals, as one device's. */
const legacyOf = (d: LibraryData): DeviceCounts => ({ seq: 0, reasons: pairs(d.reasons), listenLog: d.listenLog ?? {}, slipIns: slipsOf(pick(d.slipIns ?? {}, synced)) });
/**
 * A copy's per-device counts. One saved by an older version gives its totals as
 * legacy only if `fresh`: no other device's counts are known yet (only this
 * device's own, and legacy). Otherwise it's an older version's rewrite of totals
 * that the known counts already include.
 */
const countsOf = (d: LibraryData | null | undefined, fresh: boolean): Record<string, DeviceCounts> =>
  !d ? {} : d.counts ?? (fresh ? { [LEGACY]: legacyOf(d) } : {});
const noOtherDevices = (known: Record<string, DeviceCounts>) => Object.keys(known).every((id) => id === device || id === LEGACY);

/** Every device's latest counts. The same `seq` with different counts (only legacy totals, from two older copies) keeps the higher of each. */
function mergeCounts(...all: Array<Record<string, DeviceCounts>>) {
  const out: Record<string, DeviceCounts> = {};
  for (const counts of all) {
    for (const [id, c] of Object.entries(counts)) {
      const had = out[id];
      out[id] = !had || c.seq > had.seq ? c : c.seq < had.seq || same(c, had) ? had : { seq: c.seq, ...eachCount(had, c, Math.max) };
    }
  }
  return byId(out);
}

/** Every device's counts added up, keyed in one order everywhere (so every device's copy agrees). Kept/rejected counts from before a reset are left out. */
function allTotal(counts: Record<string, DeviceCounts>, resetAt = 0): Counts {
  let total = noCounts();
  for (const c of Object.values(byId(counts))) total = eachCount(total, (c.resetAt ?? 0) < resetAt ? { ...c, reasons: {} } : c, plus);
  // A device's own kept/rejected counts can be negative (see above), never the total.
  const reasons = Object.fromEntries(Object.entries(total.reasons).map(([k, pair]) => [k, pair.map((n) => Math.max(0, n)) as [number, number]]));
  return { reasons: byId(reasons), listenLog: byId(total.listenLog), slipIns: byId(total.slipIns) };
}

/** This browser's counters as they stand (everything it shows as its own). */
const localCounts = (s: AppState): Counts => ({ reasons: s.taste.reasons as Counts["reasons"], listenLog: s.listenLog, slipIns: slipsOf(followed(allSlipIns())) });
/** The baseline, without kept/rejected counts once recommendations were reset. */
const baselineNow = (s: AppState): Counts => (s.taste.resetAt ? { ...tallies.baseline, reasons: {} } : tallies.baseline);

/** This device's counts as they are now, with a new `seq` when they changed. */
function ownCounts(s: AppState): DeviceCounts {
  const local = localCounts(s);
  const baseline = baselineNow(s);
  const now = { ...eachWithin(local, baseline, less), reasons: within(local.reasons, baseline.reasons, minus), ...(s.taste.resetAt ? { resetAt: s.taste.resetAt } : {}) };
  const { seq, ...was } = tallies.own;
  if (!same(now, was)) tallies.own = { seq: Math.max(seq + 1, Date.now()), ...now };
  return tallies.own;
}

/** Slip-ins with the counts from your other devices set as `elsewhere`. */
function slipInsWith(records: Record<string, SlipIn>, elsewhere: Record<string, Slips>) {
  return Object.fromEntries(Object.entries(records).map(([id, { elsewhere: _old, ...r }]) => [id, elsewhere[id] ? { ...r, elsewhere: elsewhere[id] } : r])) as Record<string, SlipIn>;
}

const nonZero = <T extends number | number[]>(map: Record<string, T>) => pick(map, (k) => [map[k]].flat().some((n) => n !== 0));

/** Shows every device's counts: the totals less this browser's own counters, kept beside them as `elsewhere`. */
function showTotals() {
  const s = getState();
  const total = allTotal({ ...tallies.peers, [device]: ownCounts(s) }, s.taste.resetAt);
  const elsewhere = eachCount(total, localCounts(s), minus);
  const reasons = nonZero(elsewhere.reasons);
  const listenElsewhere = nonZero(elsewhere.listenLog);
  if (!same(reasons, s.taste.elsewhere ?? {}) || !same(listenElsewhere, s.listenElsewhere)) {
    setState((st) => ({ taste: { ...st.taste, rev: st.taste.rev + 1, elsewhere: reasons }, listenElsewhere }));
  }
  adoptSlipIns(slipInsWith(allSlipIns(), nonZero(elsewhere.slipIns)));
}

/** Takes in other devices' counts. A reset on another device forgets this device's kept/rejected counts too. */
function applyOthers(counts: Record<string, DeviceCounts>, resetAt = 0) {
  tallies.peers = pick(counts, (id) => id !== device);
  if (resetAt > (getState().taste.resetAt ?? 0)) {
    setState((s) => ({ taste: { ...s.taste, rev: s.taste.rev + 1, reasons: {}, resetAt } }));
  }
  showTotals();
}

/**
 * This device's counts as published elsewhere, when they're newer than this
 * browser's (saved by another tab, or before this browser's data was cleared):
 * they become this browser's own, on top of the same baseline.
 */
function catchUp(remote: LibraryData | null) {
  const theirs = remote?.counts?.[device];
  if (!theirs || theirs.seq <= tallies.own.seq) return;
  const s = getState();
  // Counted before a reset made here: their kept/rejected counts are forgotten too.
  const latest: DeviceCounts = (theirs.resetAt ?? 0) < (s.taste.resetAt ?? 0) ? { ...theirs, reasons: {}, resetAt: s.taste.resetAt } : theirs;
  tallies.own = latest;
  // Their kept/rejected counts can be below zero (halved, see above). Without the
  // baseline they were measured from (app data cleared), it's raised to match, so
  // this browser's own counters never go negative.
  for (const [kind, pair] of Object.entries(latest.reasons)) {
    const had = tallies.baseline.reasons[kind] ?? [0, 0];
    const raised = had.map((n, i) => Math.max(n, -pair[i])) as [number, number];
    if (raised.some((n, i) => n !== had[i])) tallies.baseline = { ...tallies.baseline, reasons: { ...tallies.baseline.reasons, [kind]: raised } };
  }
  const now = eachCount(baselineNow(s), latest, plus);
  setState((st) => ({ taste: { ...st.taste, rev: st.taste.rev + 1, reasons: now.reasons }, listenLog: now.listenLog }));
  // Including slip-ins this browser hasn't taken in yet (the merge brings in the rest of them).
  const records = allSlipIns();
  const next = { ...records };
  for (const [id, [slipped, finished, skipped]] of Object.entries(now.slipIns)) {
    const record = records[id] ?? remote?.slipIns?.[id];
    if (record) next[id] = { ...record, slipped, finished, skipped };
  }
  adoptSlipIns(next);
}

/**
 * Where this device's counts start. Saved with the app data; the first time
 * this version runs, every synced copy's counts become the peers (an older
 * copy's totals as legacy), and the baseline is what those already include.
 */
function startTallies(): Tallies {
  const saved = (initialLibrarySync() as { tallies?: Tallies } | undefined)?.tallies;
  const valid = (c?: Partial<Counts>) => Boolean(c?.reasons && c.listenLog && c.slipIns);
  if (saved && Number.isFinite(saved.own?.seq) && valid(saved.own) && valid(saved.baseline) && saved.peers) return saved;
  const copies: LibraryData[] = [];
  const add = (d: LibraryData | null | undefined) => {
    if (d?.version === 1) copies.push(d);
  };
  add(agreedBase.data);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(CLOUD_BASE)) add((JSON.parse(localStorage.getItem(key) || "null") as Base | null)?.data);
    }
  } catch { /* Only the music server's copy, then. */ }
  const known = mergeCounts(...copies.map((d) => d.counts ?? {}));
  const peers = pick(mergeCounts(known, ...copies.map((d) => countsOf(d, noOtherDevices(known)))), (id) => id !== device);
  // Whatever this browser counted beyond what was synced stays its own.
  const baseline = eachWithin(localCounts(getState()), allTotal(peers), Math.min);
  return { own: { seq: 0, ...noCounts() }, baseline, peers };
}

/* ───────────────────────── this browser's data ───────────────────────── */

/**
 * This browser's library data. Server songs it doesn't know yet (its song list
 * may still be loading) keep their base entries, so they're never taken as deleted.
 */
function localData(s: AppState, base: LibraryData | null): LibraryData {
  const unknown = (id: string) => synced(id) && !s.tracks[id];
  const withUnknown = <T>(own: Record<string, T>, fromBase: Record<string, T> | undefined) => ({ ...pick(fromBase ?? {}, unknown), ...pick(own, synced) });
  // Playlists' streamed songs go with them, each with what's needed to stream it; one this browser hasn't made
  // playable (yet) keeps its agreed entry, so it isn't taken as deleted.
  const streams: Record<string, StreamSong> = {};
  const streamHere = (id: string) => {
    if (!streamed(id)) return false;
    // A record once agreed stays as it was: devices whose own copies differ (one matched another upload since)
    // would otherwise keep writing theirs over each other's. A stream id names its upload, so nothing is lost.
    const song = base?.streams?.[id] ?? (s.tracks[id]?.stream ? syncedStream(id) : undefined);
    if (song) streams[id] = song;
    return Boolean(song);
  };
  const playlists: Record<string, Playlist> = {};
  for (const p of s.playlists) {
    const kept = base?.playlists[p.id]?.trackIds.filter(unknown) ?? [];
    playlists[p.id] = { ...canonical(p), trackIds: [...p.trackIds.filter((id) => synced(id) || streamHere(id)), ...kept] };
  }
  fitStreams(streams);
  const counts = byId({ ...tallies.peers, [device]: ownCounts(s) });
  // Totals, for older versions (this one reads `counts`), worked out as merge() does.
  const totals = allTotal(counts, s.taste.resetAt);
  return {
    version: 1,
    playlists,
    playlistOrder: s.playlists.map((p) => p.id),
    likes: withUnknown(s.taste.likes, base?.likes),
    saves: withUnknown(s.taste.saves, base?.saves),
    hidden: withUnknown(s.taste.hidden, base?.hidden),
    hiddenDiscoveries: s.taste.hiddenDiscoveries,
    reasons: totals.reasons,
    listens: Object.fromEntries(s.taste.listens.filter((l) => synced(l.trackId)).map((l) => [l.id, l])),
    plays: Object.fromEntries(s.listens.filter((l) => synced(l.id)).map((l) => [`${l.id}@${l.at}`, l])),
    listenLog: totals.listenLog,
    settings: { ...newerSettings(base?.settings), ...listenerSettings(s.settings as unknown as Record<string, unknown>) },
    slipIns: { ...pick(base?.slipIns ?? {}, unknown), ...sharedSlipIns(followed(allSlipIns()), totals.slipIns, base?.slipIns) },
    mixes: byId(Object.fromEntries(currentMixes().map((m) => [m.id, m]))),
    // A Listen Along guest plays at the host's speed, which isn't their own setting: theirs stays as agreed.
    playback: { shuffle: s.shuffle, repeat: s.repeat, speed: s.listen.mode === "guest" ? (base?.playback ?? PLAYBACK_DEFAULTS).speed : s.speed },
    spot: playbackSpot(),
    counts,
    reasonsResetAt: s.taste.resetAt,
    streams,
  };
}

/**
 * The account's copy of the library has a size limit (cloud/src/library.ts, 900 KB), past which nothing syncs, so
 * playlists' streamed songs keep to a share of it: past that, their records leave out their other copies' links,
 * then their artwork (shown as a generated cover instead). A record without them still streams.
 */
const STREAMS_BUDGET = 400 * 1024;
function fitStreams(streams: Record<string, StreamSong>) {
  const size = () => new TextEncoder().encode(JSON.stringify(streams)).length;
  if (size() <= STREAMS_BUDGET) return;
  for (const [id, song] of Object.entries(streams)) {
    const { fallbackCandidates: _fallbacks, ...candidate } = song.candidate;
    streams[id] = { ...song, candidate };
  }
  if (size() <= STREAMS_BUDGET) return;
  for (const [id, { artwork: _artwork, ...song }] of Object.entries(streams)) streams[id] = song;
}

/**
 * Slip-ins as synced: with every device's counts added up, and nothing kept only for this one. A streamed one keeps
 * only what's needed to stream it (as playlists' streamed songs do), and the record once agreed stays as it was, so
 * devices whose own copies differ don't keep writing theirs over each other's.
 */
const sharedSlipIns = (records: Record<string, SlipIn>, totals: Record<string, Slips>, base: Record<string, SlipIn> = {}) => Object.fromEntries(Object.entries(records).map(([id, { elsewhere: _here, ...own }]) => {
  const r = own.stream ? { ...own, stream: base[id]?.stream ?? syncedStreamSong(own.stream) } : own;
  const total = totals[id];
  return [id, total ? { ...r, slipped: total[0], finished: total[1], skipped: total[2] } : r];
})) as Record<string, SlipIn>;

/* ───────────────────────── merging ───────────────────────── */

/** Three-way merge of one map: a side that didn't change takes the other's value (or deletion). */
function mergeMap<T>(base: Record<string, T> = {}, mine: Record<string, T> = {}, theirs: Record<string, T> = {}, both?: (b: T | undefined, m: T, t: T) => T) {
  const out: Record<string, T> = {};
  for (const key of new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(theirs)])) {
    const b = base[key];
    const m = mine[key];
    const t = theirs[key];
    const value = same(m, b) ? t : same(t, b) ? m : m !== undefined && t !== undefined && both ? both(b, m, t) : m;
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** A slip-in changed on both sides: the latest play decides. (Its counts are set from `counts` afterwards.) */
const mergeSlipIn = (_b: SlipIn | undefined, m: SlipIn, t: SlipIn): SlipIn => {
  const [latest, other] = (m.lastAt ?? 0) >= (t.lastAt ?? 0) ? [m, t] : [t, m];
  return {
    ...latest,
    addedAt: Math.min(m.addedAt, t.addedAt),
    slipped: Math.max(m.slipped, t.slipped),
    finished: Math.max(m.finished, t.finished),
    skipped: Math.max(m.skipped, t.skipped),
    offered: Boolean(m.offered || t.offered),
    ...(other.lastAt && !latest.lastAt ? { lastAt: other.lastAt } : {}),
  };
};

/**
 * Mix editions: the newer edition wins, then a finished one, then (so every
 * device settles on the same one) the same pick whichever side is which. Songs
 * hidden from a mix stay hidden. Expired editions go.
 */
function mergeMixes(base: Record<string, Mix> = {}, mine: Record<string, Mix> = {}, theirs: Record<string, Mix> = {}) {
  const now = Date.now();
  const out: Record<string, Mix> = {};
  for (const id of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const [b, m, t] = [base[id], mine[id], theirs[id]];
    // One side unchanged: the other's (which may be no edition at all, when it was cleared) stands.
    const settled = same(m, b) || same(t, b);
    let chosen = same(m, b) ? t : same(t, b) ? m : undefined;
    if (!settled) {
      // An edition made from your music wins over a starter one (popular songs, from before there was any).
      const seeded = (e: Mix) => Number(e.seedIds.length > 0 || e.kind !== "weekly");
      const [x, y] = [m, t].filter((e): e is Mix => Boolean(e)).sort((p, q) => q.expires - p.expires || seeded(q) - seeded(p) || Number(q.complete) - Number(p.complete) || (JSON.stringify(p) < JSON.stringify(q) ? -1 : 1));
      chosen = y && y.edition === x.edition ? { ...x, hidden: [...new Set([...x.hidden, ...y.hidden])] } : x;
    }
    if (chosen && chosen.expires > now) out[id] = chosen;
  }
  return byId(out);
}

/**
 * A playlist changed on two devices: each detail takes the side that changed
 * it (this device's if both did), and songs added or removed on either side
 * are added or removed. Songs added on the other side follow the song they
 * came after there.
 */
function mergePlaylist(b: Playlist, m: Playlist, t: Playlist): Playlist {
  const out = { ...m };
  for (const key of Object.keys({ ...b, ...m, ...t }) as Array<keyof Playlist>) {
    if (key !== "trackIds" && same(m[key], b[key])) (out as Record<string, unknown>)[key] = t[key];
  }
  // The order comes from the side that reordered (this device's if both did, or if neither did but
  // it added or removed songs); songs removed on either side go, and the other's additions join it.
  const was = new Set(b.trackIds);
  const reordered = (ids: string[]) => {
    const kept = ids.filter((id) => was.has(id));
    return !same(kept, b.trackIds.filter((id) => kept.includes(id)));
  };
  const theirsLead = reordered(m.trackIds) ? false : reordered(t.trackIds) || same(m.trackIds, b.trackIds);
  const [first, second] = theirsLead ? [t.trackIds, m.trackIds] : [m.trackIds, t.trackIds];
  const removed = new Set(b.trackIds.filter((id) => !m.trackIds.includes(id) || !t.trackIds.includes(id)));
  const ids = first.filter((id) => !removed.has(id));
  second.forEach((id, i) => {
    if (was.has(id) || ids.includes(id)) return;
    const after = second.slice(0, i).reverse().find((x) => ids.includes(x));
    ids.splice(after === undefined ? 0 : ids.indexOf(after) + 1, 0, id);
  });
  out.trackIds = ids;
  return out;
}

/**
 * A copy written by a version of the app that doesn't sync playlists' streamed songs (it has no `streams`; this
 * version always writes one, empty or not) left them out without removing them: they're put back where the agreed
 * copy had them, so they aren't taken as deleted.
 */
// (While such a version stays in use, it leaves them out again at each of its syncs and this one puts them back: the
// two re-save the library until it updates, without losing anything.)
function withStreamsKept(base: LibraryData | null, theirs: LibraryData): LibraryData {
  if (theirs.streams || !base?.streams) return theirs;
  const playlists: Record<string, Playlist> = {};
  for (const [id, p] of Object.entries(theirs.playlists)) {
    const agreed = base.playlists[id]?.trackIds ?? [];
    playlists[id] = { ...p, trackIds: keepDeviceSongs(p.trackIds, agreed, streamed) };
  }
  return { ...theirs, playlists, streams: base.streams };
}

const newestSpot = (...spots: Array<PlaybackSpot | null | undefined>) => spots.filter((x): x is PlaybackSpot => Boolean(x)).sort((a, b) => b.at - a.at)[0] ?? null;

function merge(base: LibraryData | null, mine: LibraryData, theirsAsSent: LibraryData): LibraryData {
  const theirs = withStreamsKept(base, theirsAsSent);
  const playlists = mergeMap(base ? canonicalAll(base.playlists) : undefined, canonicalAll(mine.playlists), canonicalAll(theirs.playlists), (b, m, t) => {
    // A fresh browser creates an empty Liked Songs automatically; it isn't an edit
    // to the listener's server collection. Preserve both libraries on first sync.
    if (!base && m.id === "liked" && t.id === "liked") return { ...t, trackIds: [...new Set([...t.trackIds, ...m.trackIds])] };
    return b ? mergePlaylist(b, m, t) : m;
  });
  // The order that changed (this browser's if both did), then playlists new from the other side.
  const [first, second] = base && same(mine.playlistOrder, base.playlistOrder) ? [theirs, mine] : [mine, theirs];
  const order = [...first.playlistOrder, ...second.playlistOrder].filter((id, i, all) => playlists[id] && all.indexOf(id) === i);
  const listens = Object.values(mergeMap(base?.listens, mine.listens, theirs.listens)).sort((a, b) => b.at - a.at).slice(0, MAX_LISTENS);
  const known = mergeCounts(base?.counts ?? {}, mine.counts ?? {});
  // Totals from an older version count once: when this copy has never had counts
  // here (a copy agreed before had none) and no other device's are known. Legacy
  // already taken from another such copy keeps the higher of each.
  const counts = mergeCounts(known, countsOf(theirs, !base?.counts && noOtherDevices(known)));
  const resetAt = Math.max(base?.reasonsResetAt ?? 0, mine.reasonsResetAt ?? 0, theirs.reasonsResetAt ?? 0) || undefined;
  const totals = allTotal(counts, resetAt);
  const slipIns = mergeMap(base?.slipIns, mine.slipIns, theirs.slipIns ?? base?.slipIns, mergeSlipIn);
  for (const [id, [slipped, finished, skipped]] of Object.entries(totals.slipIns)) {
    if (slipIns[id]) slipIns[id] = { ...slipIns[id], slipped, finished, skipped };
  }
  return {
    version: 1,
    playlists,
    playlistOrder: order,
    likes: mergeMap(base?.likes, mine.likes, theirs.likes),
    saves: mergeMap(base?.saves, mine.saves, theirs.saves),
    hidden: mergeMap(base?.hidden, mine.hidden, theirs.hidden),
    hiddenDiscoveries: mergeMap(base?.hiddenDiscoveries, mine.hiddenDiscoveries, theirs.hiddenDiscoveries),
    reasons: totals.reasons,
    listens: Object.fromEntries(listens.map((l) => [l.id, l])),
    plays: mergeMap(base?.plays, mine.plays, theirs.plays),
    listenLog: totals.listenLog,
    // Initial defaults are the baseline, rather than deliberate preference edits.
    settings: mergeMap(base?.settings ?? listenerSettings(defaultSettings as unknown as Record<string, unknown>), mine.settings, theirs.settings),
    slipIns,
    mixes: mergeMixes(base?.mixes, mine.mixes, theirs.mixes ?? base?.mixes),
    playback: mergeMap(base?.playback ?? PLAYBACK_DEFAULTS, mine.playback, theirs.playback ?? base?.playback ?? PLAYBACK_DEFAULTS),
    spot: newestSpot(mine.spot, theirs.spot),
    counts,
    reasonsResetAt: resetAt,
    streams: mergedStreams(base, mine, theirs, playlists),
  };
}

/** The streamed songs' records after a merge: only those a playlist still has, kept to their share of the size limit. */
function mergedStreams(base: LibraryData | null, mine: LibraryData, theirs: LibraryData, playlists: Record<string, Playlist>) {
  const streams = pick(mergeMap(base?.streams, mine.streams, theirs.streams ?? base?.streams), (id) => Object.values(playlists).some((p) => p.trackIds.includes(id)));
  fitStreams(streams);
  return streams;
}

/**
 * A synced playlist's songs with this device's own songs put back where they
 * were: each follows the synced song it came after (or leads, if it came first).
 */
function keepDeviceSongs(syncedIds: string[], own: string[], isDeviceSong: (id: string) => boolean) {
  const present = new Set(syncedIds);
  const after = new Map<string | null, string[]>();
  let anchor: string | null = null;
  for (const id of own) {
    // (One the synced list has already is in its place there, not put back twice.)
    if (isDeviceSong(id) && !present.has(id)) after.set(anchor, [...(after.get(anchor) ?? []), id]);
    else if (present.has(id)) anchor = id;
  }
  return [...(after.get(null) ?? []), ...syncedIds.flatMap((id) => [id, ...(after.get(id) ?? [])])];
}

/** Puts merged data into this browser, keeping what it holds for songs that aren't synced. */
function apply(data: LibraryData) {
  // Playlists' streamed songs become playable songs here first, so the playlists can list them.
  // (One already playable here keeps what this browser knows of it, which may be more than the synced summary.)
  if (data.streams) registerStreams(Object.entries(data.streams).filter(([id]) => !getState().tracks[id]).map(([, song]) => fromSyncedStream(song)));
  setState((s) => {
    // (A playlist's streamed songs are synced like server songs, so one removed elsewhere goes here too.)
    // This device's own songs: kept as they are. A playlist's streamed songs are synced (so one removed elsewhere goes
    // here too), but likes and the like for streamed songs stay this device's own, as before.
    const own = (id: string) => !synced(id) && Boolean(s.tracks[id]);
    const local = (id: string) => own(id) && !(data.streams && streamed(id));
    const known = (id: string) => Boolean(s.tracks[id]);
    const ownPlaylists = new Map(s.playlists.map((p) => [p.id, p]));
    const playlists = data.playlistOrder.map((id) => {
      const p = canonical(data.playlists[id]);
      return { ...p, trackIds: keepDeviceSongs(p.trackIds.filter(known), ownPlaylists.get(id)?.trackIds ?? [], local) };
    });
    const ownListens = s.taste.listens.filter((l) => !synced(l.trackId));
    return {
      playlists,
      taste: {
        ...s.taste,
        rev: s.taste.rev + 1,
        likes: { ...pick(s.taste.likes, own), ...data.likes },
        saves: { ...pick(s.taste.saves, own), ...data.saves },
        hidden: { ...pick(s.taste.hidden, own), ...data.hidden },
        hiddenDiscoveries: data.hiddenDiscoveries,
        listens: [...Object.values(data.listens), ...ownListens].sort((a, b) => b.at - a.at).slice(0, MAX_LISTENS),
      },
      listens: [...Object.values(data.plays), ...s.listens.filter((l) => !synced(l.id))].sort((a, b) => b.at - a.at),
      settings: { ...s.settings, ...(listenerSettings(data.settings) as Partial<Settings>) },
    };
  });
  if (data.slipIns) {
    // Which songs are slip-ins, and how they last went, come from the synced copy; this device's counts stay its own.
    const records = allSlipIns();
    const own = (id: string) => ({ slipped: records[id]?.slipped ?? 0, finished: records[id]?.finished ?? 0, skipped: records[id]?.skipped ?? 0 });
    // Slip-ins that aren't synced stay as they are; synced ones (streamed ones included) go when removed elsewhere.
    const shared = followed(records);
    adoptSlipIns({ ...pick(records, (id) => !shared[id]), ...Object.fromEntries(Object.entries(data.slipIns).map(([id, r]) => [id, { ...r, ...own(id) }])) });
  }
  if (data.counts) applyOthers(data.counts, data.reasonsResetAt);
  if (data.mixes) {
    // Kept in this device's order (Daily Mixes first), with new ones after.
    const order = currentMixes().map((m) => m.id);
    const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
    adoptMixes(Object.values(data.mixes).sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id)));
  }
  applyPlayback(data.playback);
  adoptPlaybackSpot(data.spot);
}

/** Shuffle, repeat and speed as chosen on another device, applied the way the buttons apply them. */
function applyPlayback(playback: LibraryData["playback"]) {
  if (!playback) return;
  const s = getState();
  if (typeof playback.shuffle === "boolean" && playback.shuffle !== s.shuffle) toggleShuffle();
  if ((playback.repeat === "off" || playback.repeat === "one" || playback.repeat === "all") && playback.repeat !== s.repeat) {
    setState({ repeat: playback.repeat });
    applyEngineSettings();
  }
  if (typeof playback.speed === "number" && playback.speed > 0 && playback.speed !== s.speed && s.listen.mode !== "guest") setSpeed(playback.speed);
}

/* ───────────────────────── talking to the server ───────────────────────── */

function readBase(): Base {
  const base = initialLibrarySync() as Base | undefined;
  if (Number.isSafeInteger(base?.rev) && (base?.data === null || base?.data?.version === 1)) return { rev: base!.rev, data: base!.data };
  return { rev: 0, data: null };
}
// Tabs share persistence, but only this tab can advance its in-memory merge base.
let agreedBase = readBase();
let tallies = startTallies();
// Saved with the app data, so this device's counts and what it knows of others' always match it.
connectLibrarySync(() => ({ ...agreedBase, tallies, cloud: cloudAgreed }));
/** The base as last asked to be saved, so a sync that found nothing new doesn't save the whole app record again. */
let savedBase: { rev: number; text: string } | null = null;
function writeBase(base: Base) {
  agreedBase = base;
  // Compared by content as well as revision: a music server whose library was reset counts its revisions
  // from the start again, and a stale saved base would make a later merge undo another device's changes.
  const text = stable(base.data);
  if (savedBase?.rev === base.rev && savedBase.text === text) return;
  savedBase = { rev: base.rev, text };
  // What the server holds is safe there, so it's saved within a minute rather than at once; while music
  // plays, each sync carries new listening counts, and saving the whole record every 30 seconds added up.
  // Every save writes the base together with the app data, so the two always match.
  persistLater();
}

async function request(init?: RequestInit) {
  const res = await fetch("/api/state", { cache: "no-store", signal: AbortSignal.timeout(15000), ...init });
  const body = await res.json().catch(() => null);
  if ((!res.ok && res.status !== 409) || !Number.isSafeInteger(body?.rev)) throw new Error(body?.error?.message || `Music server error (HTTP ${res.status}).`);
  return { conflict: res.status === 409, rev: body.rev as number, data: body.data as LibraryData | null };
}

type Remote = { conflict: boolean; rev: number; data: LibraryData | null };

/**
 * Merges this browser's data with one remote copy until they agree: fetch,
 * merge three ways against the last agreed base, save, and merge again if
 * someone else saved first. `fromAccount`: the copy is the account's, so what
 * it changes here isn't news to send back to the account (see `adopting`).
 */
async function mergeWith(remoteNow: Remote, save: (baseRev: number, data: LibraryData) => Promise<Remote>, base: () => Base, setBase: (b: Base) => void, fromAccount = false, stillCurrent = () => true) {
  // What a merge takes in is already safe in the copy it came from, so the app saves it within a minute
  // (see savingLater); changes made here are saved at once when they're made.
  const taking = <T>(take: () => T): T => savingLater(() => (fromAccount ? adopt(take) : take()));
  let remote = remoteNow;
  for (let tries = 0; tries < 4; tries++) {
    if (!stillCurrent()) return;
    const merged = taking(() => {
      catchUp(remote.data);
      const agreed = base();
      const mine = localData(getState(), agreed.data);
      const out = remote.data ? merge(remote.rev === agreed.rev ? remote.data : agreed.data, mine, remote.data) : mine;
      if (remote.data && !same(out, localData(getState(), remote.data))) apply(out);
      return out;
    });
    if (remote.data && same(merged, remote.data)) {
      setBase({ rev: remote.rev, data: remote.data });
      taking(showTotals);
      return;
    }
    const saved = await save(remote.rev, merged);
    if (!stillCurrent()) return;
    if (!saved.conflict) {
      setBase({ rev: saved.rev, data: merged });
      taking(showTotals);
      return;
    }
    // Another browser saved first: merge with theirs and try again.
    setBase({ rev: remote.rev, data: remote.data });
    remote = saved;
  }
  throw new Error("The library changed during sync. Try again.");
}

/* ───────────────────────── the account's copy ───────────────────────── */

const cloudBaseKey = (userId: string) => `${CLOUD_BASE}${userId}`;
function cloudBase(userId: string): Base {
  const saved = (initialLibrarySync() as { cloud?: { userId: string; base: Base } } | undefined)?.cloud;
  const base = saved?.userId === userId ? saved.base : null;
  if (base && Number.isSafeInteger(base.rev) && (base.data === null || base.data?.version === 1)) return base;
  // Older bases were saved separately from their library. Starting afresh keeps both sides;
  // trusting one after an interrupted save could mistake another device's playlist for a deletion.
  return { rev: 0, data: null };
}
const savedCloudAccount = (initialLibrarySync() as { cloud?: { userId?: unknown } } | undefined)?.cloud?.userId;
// A local edit may be saved before the first account sync. Preserve its loaded base in that save too.
let cloudAgreed: { userId: string; base: Base } | null = typeof savedCloudAccount === "string" ? { userId: savedCloudAccount, base: cloudBase(savedCloudAccount) } : null;

async function cloudState(userId: string): Promise<Remote> {
  const { rev, data } = await cloudCall<{ rev: number; data: LibraryData | null }>("/v1/library/state", { as: userId });
  return { conflict: false, rev, data: data?.version === 1 ? data : null };
}

/** Whether the service has /v1/sync (one older than it answers 404, and each part is then asked for on its own). */
let combinedPoll = true;
interface AccountPoll { songs: CloudSongChanges; state: Remote }

/**
 * The account's song changes, its library document and, when due, friends
 * (handed to social.ts), in one call. The document only comes when it isn't
 * `base` any more. Null from a service without /v1/sync.
 */
async function pollAccount(userId: string, base: Base): Promise<AccountPoll | null> {
  if (!combinedPoll) return null;
  const query = new URLSearchParams({ since: String(cloudSongsSince(userId)) });
  if (base.data) query.set("rev", String(base.rev));
  const withSocial = claimSocial();
  if (withSocial) query.set("social", "1");
  const asked = Date.now();
  let result: { songs: CloudSongChanges; state: { rev: number; data?: LibraryData | null; unchanged?: boolean }; social?: Social };
  try {
    result = await cloudCall(`/v1/sync?${query}`, { as: userId });
  } catch (error) {
    if (error instanceof CloudError && error.status === 404) {
      combinedPoll = false;
      return null;
    }
    throw error;
  }
  if (withSocial && result.social && getAccount().userId === userId) receiveSocial(result.social, asked);
  const { rev, data, unchanged } = result.state;
  // Unchanged: the account still has the document agreed at that rev.
  const remote = unchanged && rev === base.rev ? base.data : data?.version === 1 ? data : null;
  return { songs: result.songs, state: { conflict: false, rev, data: remote } };
}

async function saveCloudState(userId: string, baseRev: number, data: LibraryData): Promise<Remote> {
  try {
    const saved = await cloudCall<{ rev: number }>("/v1/library/state", { method: "PUT", body: { baseRev, data }, as: userId });
    return { conflict: false, rev: saved.rev, data };
  } catch (error) {
    if (error instanceof CloudError && error.status === 409) {
      const body = error.body as { rev: number; data: LibraryData | null };
      return { conflict: true, rev: body.rev, data: body.data?.version === 1 ? body.data : null };
    }
    throw error;
  }
}

/* ───────────────────────── which account this computer's library is ───────────────────────── */

export interface ComputerLink { userId: string; name: string | null; email: string | null }

/** The account this computer's library syncs with (kept by its music server), or null when none yet. */
export async function computerLink(): Promise<ComputerLink | null> {
  const res = await fetch("/api/cloud-link", { cache: "no-store" });
  const body = (await res.json().catch(() => null)) as { ok?: boolean; link?: ComputerLink | null } | null;
  if (!res.ok || !body?.ok) throw new Error("The music server couldn't say which account this library belongs to.");
  return body.link ?? null;
}

/**
 * Makes this computer's library the signed-in account's. The first account to
 * sign in here gets it automatically; moving it to another account (`replace`)
 * adds this computer's songs and playlists to that account, so it's only done
 * when asked for (Settings → Account).
 */
export async function linkComputer(replace = false) {
  const { userId, profile, email } = getAccount();
  if (!userId) return false;
  const res = await fetch("/api/cloud-link", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId, name: profile?.displayName ?? null, email, replace }),
  });
  if (res.status === 409) return false;
  if (!res.ok) throw new Error("The music server couldn't link this library to your account.");
  if (replace) {
    setState((s) => ({ server: { ...s.server, linkedElsewhere: undefined } }));
    wantAccount(0);
    schedule(QUICK);
  }
  return true;
}

/** An account being deleted: nothing syncs with it again, so its data isn't put back. */
let deletingAccount: string | null = null;

/**
 * Deletes the signed-in account: its profile and library on Slopify's online
 * service, then the sign-in itself. This computer's library stays, unlinked.
 */
export async function deleteAccount(): Promise<string | null> {
  const { userId } = getAccount();
  if (!userId) return null;
  deletingAccount = userId;
  try {
    await running?.catch(() => undefined);
    // The service removes the account from its rooms too; this leaves this window's cleanly.
    if (getState().listen.mode !== "idle") leaveRoom();
    await cloudCall("/v1/me", { method: "DELETE" });
  } catch (error) {
    deletingAccount = null;
    throw error;
  }
  const unlinked = await unlinkComputer(userId);
  forgetCloudSongs(userId);
  try {
    localStorage.removeItem(cloudBaseKey(userId));
  } catch { /* Nothing kept. */ }
  if (cloudAgreed?.userId === userId) {
    cloudAgreed = null;
    persistLater();
  }
  const notes: string[] = [];
  if (!unlinked) notes.push(`${ThisDevice}'s library is still marked as that account's; Slopify tries again next time it starts.`);
  try {
    await deleteSignIn();
  } catch {
    // The data is gone either way; without the sign-in deleted, at least sign out.
    await signOut().catch(() => undefined);
    notes.unshift("Your library was deleted from your account, but the sign-in couldn't be. Sign in and choose Delete account again, or delete it under Manage → Security.");
  } finally {
    // Signed out (or the user is gone) either way. Signing in again later syncs as usual,
    // once the service stops refusing the deleted account (a few minutes).
    deletingAccount = null;
  }
  return notes.length ? notes.join(" ") : null;
}

const PENDING_UNLINK = "slopify.cloud.pending-unlink";

/** Removes this computer's link to a deleted account; one that fails is retried on the next start. */
async function unlinkComputer(userId: string) {
  try {
    const res = await fetch(`/api/cloud-link?userId=${encodeURIComponent(userId)}`, { method: "DELETE" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    localStorage.removeItem(PENDING_UNLINK);
    return true;
  } catch {
    try {
      localStorage.setItem(PENDING_UNLINK, userId);
    } catch { /* Can't remember it; Settings still shows whose library this is. */ }
    return false;
  }
}

/** Finishes an unlink that failed when an account was deleted (see deleteAccount). */
async function retryPendingUnlink() {
  let userId: string | null = null;
  try {
    userId = localStorage.getItem(PENDING_UNLINK);
  } catch { /* Nothing pending. */ }
  if (userId) await unlinkComputer(userId);
}

/** The account sync failure last told (see syncWithAccount). */
let toldAccountError = "";
/** The account whose sync didn't get through and is being retried quietly, or "". Cleared by a sync that works, and by signing in. */
let accountBlipped = "";
/**
 * That quiet retry. Its own timer, as `schedule` keeps only the soonest sync,
 * and a sooner one would skip the account (not due yet) and leave nothing behind.
 */
let blipRetry = 0;
/** Set while syncWithAccount runs. */
let accountSyncing = false;
function forgetBlip() {
  accountBlipped = "";
  window.clearTimeout(blipRetry);
}

/** The account's songs, then its playlists, likes and settings. A failure here never stops this computer's own sync. */
async function syncWithAccount() {
  const { status, userId } = getAccount();
  if (status !== "signedIn" || !userId || userId === deletingAccount) return;
  const stillCurrent = () => getAccount().status === "signedIn" && getAccount().userId === userId;
  try {
    // Before anything reads whose library this is.
    await retryPendingUnlink();
    if (!stillCurrent()) return;
    // Another account's library lives here: leave both alone until the listener chooses.
    const link = await computerLink();
    if (!stillCurrent()) return;
    if (link && link.userId !== userId) {
      setState((s) => ({ server: { ...s.server, linkedElsewhere: link.email || link.name || "another account", cloudError: undefined } }));
      return;
    }
    if (!link && !(await linkComputer())) return;
    // Another account signed in while that was checked: its own sync starts afresh.
    if (!stillCurrent()) return;
    if (getState().server.linkedElsewhere) setState((s) => ({ server: { ...s.server, linkedElsewhere: undefined } }));
    if (cloudAgreed?.userId !== userId) cloudAgreed = { userId, base: cloudBase(userId) };
    const mine = cloudAgreed;
    const poll = await pollAccount(userId, mine.base);
    if (!stillCurrent()) return;
    const songsChanged = await syncCloudSongs(userId, poll?.songs);
    if (!stillCurrent()) return;
    if (songsChanged) await syncServerLibrary(stillCurrent);
    // Signed out, or into another account, while that was fetched: its document mustn't be merged here.
    if (getAccount().status !== "signedIn" || getAccount().userId !== userId) return;
    const remote = poll?.state ?? await cloudState(userId);
    if (!stillCurrent()) return;
    await mergeWith(remote, (rev, data) => saveCloudState(userId, rev, data), () => mine.base, (base) => {
      mine.base = base;
      // The account base and the library it describes must survive (or be lost) together.
      persistLater();
    }, true, stillCurrent);
    if (!stillCurrent()) return;
    setState((s) => ({ server: { ...s.server, cloudSyncedAt: Date.now(), cloudError: undefined } }));
    toldAccountError = "";
    forgetBlip();
  } catch (error) {
    // Another account signed in partway through: its own sync starts afresh.
    if (!stillCurrent()) return;
    // Didn't get through: most often a moment without a connection, so try again soon before saying anything.
    if (error instanceof CloudError && error.transient && accountBlipped !== userId) {
      forgetBlip();
      accountBlipped = userId;
      blipRetry = window.setTimeout(() => {
        // Only for that account, and not while a sync with it is already under way (that one is the retry).
        if (accountSyncing || accountBlipped !== userId || getAccount().userId !== userId) return;
        // Due now: whichever sync runs next (this one, or the one after a sync already running) contacts the account.
        wantAccount(0);
        void syncLibraryData().catch(() => undefined);
      }, CLOUD_BLIP_RETRY);
      return;
    }
    const message = error instanceof Error ? error.message : "Couldn't sync with your account.";
    setState((s) => ({ server: { ...s.server, cloudError: message } }));
    // Said once per problem; a sync with the account that works lets it be said again.
    if (message !== toldAccountError) {
      toldAccountError = message;
      toast("Couldn't sync with your account", { tone: "error", detail: `${message} Your library is safe on ${thisDevice}; Slopify keeps trying.`, duration: 8000 });
    }
  }
}

/*
 * When the account is contacted: soon after something changes here
 * (`wantAccount`), and otherwise every 30 seconds while the window has
 * focus, never while it's merely open, hidden or in the tray.
 */
let accountDue = 0;
let accountCheckedAt = 0;
function wantAccount(delay: number) {
  accountDue = Math.min(accountDue, Date.now() + delay);
}
/**
 * Set while the account's copy is being put here. Those changes still go to the
 * music server, but contacting the account again for them would only fetch what
 * just arrived; and between two devices that disagree, it would have them re-save
 * the library at each other every few seconds.
 */
let adopting = false;
function adopt<T>(take: () => T): T {
  const was = adopting;
  adopting = true;
  try {
    return take();
  } finally {
    adopting = was;
  }
}
/** Something changed here: the music server hears of it after `delay`, the account after `accountDelay`. */
function changed(delay: number, accountDelay = delay) {
  if (!adopting) wantAccount(accountDelay);
  schedule(delay);
}
const inFront = () => document.visibilityState === "visible" && document.hasFocus();
function accountWanted() {
  const now = Date.now();
  return now >= accountDue || (inFront() && now - accountCheckedAt >= CLOUD_POLL);
}

// Signing in brings the account's library here straight away.
onSignedIn(() => {
  // A new session starts with a quiet retry to spare, whichever account it is.
  forgetBlip();
  wantAccount(0);
  void syncLibraryData().catch(() => undefined);
});

let running: Promise<void> | null = null;
let again = false;
/** The sync failure last told, so each problem is said once rather than on every try. Cleared by a sync that works. */
let toldError = "";
function syncFailed(error: unknown) {
  const raw = error instanceof Error ? error.message : "";
  // The browser's own wording for a dropped connection ("Failed to fetch") says nothing useful.
  const message = !raw || /failed to fetch|networkerror|load failed/i.test(raw) ? "Your music server didn't answer. Changes stay here and sync when it's back." : raw;
  if (message === toldError) return;
  toldError = message;
  toast("Couldn't sync your library", { tone: "error", detail: message, duration: 6000 });
}

/** Brings this browser and the server into step: fetch, merge, save, and save again if someone else saved meanwhile. */
export function syncLibraryData(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    if (getState().server.status !== "connected") return;
    // One song's pending edit must not stop unrelated library data from syncing.
    await flushSongChanges().catch(() => undefined);
    await syncServerLibrary();
    const save = (baseRev: number, data: LibraryData) =>
      request({ method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ baseRev, data }) });
    await mergeWith(await request(), save, () => agreedBase, writeBase);
    setState((s) => ({ server: { ...s.server, syncedAt: Date.now() } }));
    toldError = "";
    if (getAccount().status === "signedIn" && accountWanted()) {
      accountDue = Infinity;
      accountCheckedAt = Date.now();
      accountSyncing = true;
      try {
        await syncWithAccount();
      } finally {
        accountSyncing = false;
      }
      if (getState().server.cloudError) wantAccount(CLOUD_RETRY);
    }
  })().catch((error: unknown) => {
    // Syncing happens on its own, so a failure is told here (once), not left to whoever asked.
    syncFailed(error);
    throw error;
  }).finally(() => {
    running = null;
    if (again) {
      again = false;
      schedule(QUICK);
    }
  });
  return running;
}

let timer = 0;
let due = Infinity;
function schedule(delay: number) {
  const at = Date.now() + delay;
  if (timer && at >= due) return;
  clearTimeout(timer);
  due = at;
  timer = window.setTimeout(() => {
    timer = 0;
    due = Infinity;
    void syncLibraryData().catch(() => undefined);
  }, delay);
}

/**
 * Syncs shortly after library changes (listening progress less often) and
 * checks for other browsers' changes every 30 seconds; the account's copy only
 * as `accountWanted` allows.
 */
let watching = false;
export function watchLibraryData() {
  if (watching) return;
  watching = true;
  void retryPendingUnlink();
  let last = getState();
  subscribe(() => {
    const s = getState();
    const prev = last;
    last = s;
    // Only settings that sync are news (a device setting, like lyrics timing, isn't worth a call to the account).
    const settingsChanged = s.settings !== prev.settings
      && !same(listenerSettings(s.settings as unknown as Record<string, unknown>), listenerSettings(prev.settings as unknown as Record<string, unknown>));
    if (s.playlists !== prev.playlists || settingsChanged || s.taste.likes !== prev.taste.likes || s.taste.saves !== prev.taste.saves
      || s.taste.hidden !== prev.taste.hidden || s.taste.hiddenDiscoveries !== prev.taste.hiddenDiscoveries
      || s.shuffle !== prev.shuffle || s.repeat !== prev.repeat || s.speed !== prev.speed || s.trackIds !== prev.trackIds || s.clips !== prev.clips) {
      changed(QUICK, 0);
    } else if (s.listens !== prev.listens || s.listenLog !== prev.listenLog || s.taste.listens !== prev.taste.listens) {
      changed(SLOW, CLOUD_SLOW);
    } else if (s.tracks !== prev.tracks && !adopting) wantAccount(CLOUD_SLOW); // Song details reach the account with the next sync.
  });
  onSlipIns(() => changed(QUICK, 0));
  // Mixes are republished unchanged every minute; only a real change is worth contacting the account.
  const mixesNow = () => JSON.stringify(byId(Object.fromEntries(currentMixes().map((m) => [m.id, m]))));
  let lastMixes = mixesNow();
  onMixes(() => {
    const now = mixesNow();
    if (now === lastMixes) return;
    lastMixes = now;
    changed(QUICK, 0);
  });
  onPlaybackSpot(() => changed(SLOW, CLOUD_SLOW));
  window.setInterval(() => void syncLibraryData().catch(() => undefined), POLL);
  // Back at the window: catch up with your other devices.
  const back = () => {
    if (!inFront()) return;
    if (Date.now() - accountCheckedAt >= CLOUD_ON_FOCUS) wantAccount(0);
    schedule(QUICK);
  };
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
}
