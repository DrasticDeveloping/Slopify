import { PeekContext } from "../lib/peek";
import { useContext, useRef, useSyncExternalStore, type ReactNode } from "react";
import { hashString, likedPlaylist, paletteFromSeed } from "../data/library";
import type { HeaderInfo } from "../components/Hero";
import type { Album, Artist, ClipRange, Palette, Playlist, Track } from "../data/types";
import { restoreTaste, type ReasonKind, type TasteState } from "../recommend/taste";
import type { StreamSong } from "./importer";

export type Route =
  | { name: "home" }
  | { name: "search"; q: string }
  | { name: "library"; filter?: string }
  | { name: "playlists" }
  | { name: "playlist"; id: string }
  | { name: "album"; id: string }
  /** A release from the music catalog, by catalog id ("dz123"). */
  | { name: "release"; id: string }
  | { name: "artist"; id: string }
  /** An artist's whole discography, newest first (by artist id). */
  | { name: "discography"; id: string }
  /** An artist's songs ranked by popularity, with their statistics (by artist id). */
  | { name: "popular"; id: string }
  /** One song: its statistics and songs like it. `id` is its track, when the app has one (see songRoute in actions). */
  | { name: "song"; artist: string; title: string; id?: string }
  | { name: "mix"; id: string }
  | { name: "storage" }
  | { name: "server" }
  | { name: "history" }
  | { name: "friends" }
  /** A friend’s profile, or yours without an id. */
  | { name: "profile"; id?: string }
  /** A playlist someone shared (src/state/social.ts), by share id. */
  | { name: "shared"; id: string };

export type Modal =
  | { type: "createPlaylist"; addIds?: string[] }
  | { type: "editPlaylist"; id: string }
  | { type: "addSongs"; playlistId: string }
  | { type: "settings"; tab?: SettingsTab }
  | { type: "listenAlong" }
  | { type: "clipEditor"; trackId?: string }
  | { type: "sharePlaylist"; id: string }
  /** The desktop app's waiting update: what's changed in it (UpdateBanner.tsx). */
  | { type: "whatsNew" }
  | { type: "savePlaylist"; count: number; owned: number; name: string; matching: boolean; video?: boolean }
  /** Before saving a song matched to an upload by name only: the song asked for, and the upload that would be saved (importer.ts confirmMatch). */
  | { type: "checkMatch"; check: number; song: string; artist: string; upload: string; uploader: string; duration: number; provider: string; url: string; canListen: boolean; video: boolean }
  | { type: "importSummary"; saved: number; playlistId: string | null; playlistName: string | null; missing: ImportMissing[]; streamed?: boolean };

/** A playlist song a save left out: never matched to an upload, or matched but not downloadable. */
export interface ImportMissing {
  title: string;
  artist: string;
  reason: "not_found" | "search_failed" | "not_on_spotify" | "unread" | "failed" | "unstreamable";
}

export interface RoomMember { userId: string; name: string; avatarUrl: string | null; host: boolean }

export type SettingsTab = "general" | "account" | "playback" | "recommendations" | "appearance" | "server" | "shortcuts";

export interface MenuItem {
  label?: string;
  icon?: string;
  hint?: string;
  danger?: boolean;
  /** The menu's main action, shown as a highlighted row. */
  accent?: boolean;
  disabled?: boolean;
  checked?: boolean;
  separator?: boolean;
  run?: () => void;
  submenu?: MenuItem[];
  /** A quick action: shown as a tile in the row across the top of the menu (no submenu), with `short` as its label. */
  quick?: boolean;
  short?: string;
  /** A quick action that's switched on (a liked song): its tile is lit. */
  on?: boolean;
  /** Quiet text at the end of the row, such as when a snooze would end. */
  note?: string;
  /** Opens a panel (a calendar) in place of the menu's items, with a way back. */
  panel?: MenuPanel;
}

/** What a menu row's panel shows: a calendar to snooze `ids` until a day you pick. */
export type MenuPanel = { type: "snoozeUntil"; ids: string[] };

/** The picture at the top of a menu: a song's or playlist's cover, an image, or an initial. */
export interface MenuArt {
  trackId?: string;
  /** Generated art (a person without a picture), under `image` if there is one. */
  palette?: Palette;
  playlistId?: string;
  image?: string;
  initial?: string;
  icon?: string;
  round?: boolean;
}

export interface MenuState {
  x: number;
  y: number;
  title?: string;
  subtitle?: ReactNode;
  art?: MenuArt;
  items: MenuItem[];
}

/** A question the app asks before something it can't undo (see ask() in actions). */
export interface ConfirmState {
  id: number;
  title: string;
  body?: string;
  confirmLabel: string;
  /** The answer that does nothing (Escape and clicking outside give it too); "Cancel" unless set. */
  cancelLabel?: string;
  danger?: boolean;
  icon?: string;
}

export interface Toast {
  id: number;
  message: string;
  detail?: string;
  tone?: "default" | "success" | "error";
  progress?: number;
  action?: { label: string; run: () => void };
  sticky?: boolean;
}

export type BuiltinTheme = "dynamic" | "midnight" | "ocean" | "forest" | "sunset" | "mono";
/** A built-in theme, or one you made (its id starts with "custom-"; see themes.ts). */
export type Theme = BuiltinTheme | `custom-${string}`;
/** A theme made with the theme creator: two accents and a background, as #rrggbb. */
export interface CustomTheme {
  id: `custom-${string}`;
  name: string;
  accent: string;
  accent2: string;
  background: string;
}
export type RepeatMode = "off" | "all" | "one";

export interface Settings {
  theme: Theme;
  /** Themes you made (Settings → Appearance). */
  customThemes: CustomTheme[];
  crossfade: boolean;
  crossfadeSeconds: number;
  reduceMotion: boolean;
  /** Single-key shortcuts (M, L, S, R, Q, F, / and ?). Off for speech input and screen reader keys. */
  letterShortcuts: boolean;
  compact: boolean;
  autoplay: boolean;
  /** Also recommend songs already in the library (a shelf of their own on Home). */
  recommendLibrary: boolean;
  normalize: boolean;
  profileName: string;
  downloadMode: "verified_file_cache" | "stream_only";
  /** How often songs you've marked are slipped in between the ones you play (see slipins.ts). */
  slipIns: "off" | "rare" | "sometimes" | "often";
  /** Tone controls (dB for bass, mid and treble; −1 left to 1 right for balance). */
  tone: { bass: number; mid: number; treble: number; balance: number };
  /** Songs that are skipped when playback moves on by itself, with when that ends (ms since 1970; see snooze.ts). */
  snoozed: Record<string, number>;
  /** Seconds each song's lyrics are moved, where they're out of time with it (positive shows them sooner). Kept on this device. */
  lyricsOffsets: Record<string, number>;
}

export interface PlaybackContext {
  label: string;
  route?: Route;
  ids: string[];
  /** Why each song was recommended, when the collection came from the recommender. */
  picks?: Record<string, ReasonKind>;
  /** Set while a web-discovery radio is playing, so it can top itself up. */
  radioKey?: string;
}

export interface AppState {
  artists: Record<string, Artist>;
  albums: Record<string, Album>;
  tracks: Record<string, Track>;
  trackIds: string[];
  playlists: Playlist[];

  route: Route;
  back: Route[];
  forward: Route[];

  currentId: string | null;
  isPlaying: boolean;
  context: PlaybackContext | null;
  order: string[];
  index: number;
  upNext: string[];
  history: string[];
  shuffle: boolean;
  /** Smart shuffle (Shuffle pressed twice): recommended songs join the shuffled queue (src/recommend/smart-shuffle.ts). Only with shuffle on. */
  smartShuffle: boolean;
  repeat: RepeatMode;
  volume: number;
  muted: boolean;
  speed: number;

  panel: "queue" | "details" | "lyrics" | null;
  fullPlayer: boolean;
  modal: Modal | null;
  menu: MenuState | null;
  confirm: ConfirmState | null;
  toasts: Toast[];
  sidebarCollapsed: boolean;
  /** This session, keep the library open even beside the right panel (where it otherwise folds to a rail). */
  sidebarKeepOpen: boolean;
  selection: string[];
  searchFocusNonce: number;
  header: HeaderInfo | null;

  settings: Settings;
  clips: Record<string, ClipRange>;
  clipDraft: ({ trackId: string } & ClipRange) | null;
  /** The music server (this computer's Slopify backend): reachability, songs being saved on this device (progress 0–1), last library sync. */
  server: {
    status: "connected" | "connecting" | "offline";
    downloads: Record<string, number>;
    syncedAt?: number;
    /** The last sync with the signed-in Slopify account, and why the last attempt failed, if it did. */
    cloudSyncedAt?: number;
    cloudError?: string;
    /** This computer's library belongs to another Slopify account (its email or name), so account sync is off. */
    linkedElsewhere?: string;
  };
  /** Listen Along (src/state/listen.ts): the room this device is in, and who else is. */
  listen: { mode: "idle" | "connecting" | "host" | "guest"; code: string; members: RoomMember[]; host?: string };
  /** Seconds listened each day on this device. */
  listenLog: Record<string, number>;
  /** The same, on your other devices (sync.ts). */
  listenElsewhere: Record<string, number>;
  /** Timestamped play starts, newest first, for the chronological history view. */
  listens: Array<{ id: string; at: number }>;
  /** Likes, saves, listening and feedback the recommender learns from. */
  taste: TasteState;
  /** A streamed recommendation whose audio is still being fetched. */
  buffering: string | null;
}

const STORAGE_KEY = "resonance.remastered.v1";

export const defaultSettings: Settings = {
  theme: "dynamic",
  customThemes: [],
  crossfade: false,
  crossfadeSeconds: 6,
  reduceMotion: false,
  letterShortcuts: true,
  compact: false,
  autoplay: true,
  recommendLibrary: false,
  normalize: true,
  profileName: "",
  downloadMode: "verified_file_cache",
  slipIns: "sometimes",
  tone: { bass: 0, mid: 0, treble: 0, balance: 0 },
  snoozed: {},
  lyricsOffsets: {},
};

/** When the song's snooze ends, or 0 if it isn't snoozed. */
export function snoozedUntil(s: AppState, id: string, now = Date.now()) {
  const until = s.settings.snoozed?.[id];
  return typeof until === "number" && until > now ? until : 0;
}

interface CatalogPatch {
  /** Library order, excluding session-only file imports and streamed recommendations. */
  trackIds: string[];
  /** The library's songs (web imports), with their artists and albums. */
  tracks: Record<string, Track>;
  artists: Record<string, Artist>;
  albums: Record<string, Album>;
}

type Persisted = Partial<Pick<AppState, "playlists" | "settings" | "clips" | "volume" | "muted" | "shuffle" | "smartShuffle" | "repeat" | "speed" | "sidebarCollapsed" | "panel" | "listenLog" | "listenElsewhere" | "listens" | "taste">> & {
  catalog?: CatalogPatch;
  librarySync?: unknown;
  /** Streamed songs kept in playlists (made without downloading): how to stream each again, by its track id. */
  streams?: Record<string, StreamSong>;
};

/**
 * Streamed songs a playlist holds (a playlist made without downloading its songs) are kept with it, as what's needed
 * to stream them again; importer.ts makes them playable songs again on load. Other streamed songs (suggestions,
 * search results) are never saved.
 */
let keptStreams: Record<string, StreamSong> = {};
let describeStream: ((id: string) => StreamSong | null) | null = null;
/** The streamed songs saved with playlists, as loaded. */
export const savedPlaylistStreams = () => keptStreams;
/** Set by importer.ts, which knows how each streamed song is streamed. */
export function keepStreamsWith(describe: (id: string) => StreamSong | null) {
  describeStream = describe;
}
/*
 * The library sync base (see sync.ts) is saved in the same record as the app
 * data it describes. Tabs share this storage, so whichever tab saves last
 * stores its own data with its own base, and a reload never pairs one tab's
 * data with another tab's base (which made playlists look deleted).
 */
let initialSyncBase: unknown;
let syncSnapshot: (() => unknown) | undefined;
/** The sync base saved with the data this tab loaded. */
export const initialLibrarySync = () => initialSyncBase;
/** Lets sync.ts provide its current base whenever the app data is saved. */
export function connectLibrarySync(snapshot: () => unknown) {
  syncSnapshot = snapshot;
}

function catalogPatch(s: AppState): CatalogPatch {
  const trackIds = s.trackIds.filter((id) => s.tracks[id] && !s.tracks[id].fileUrl && !s.tracks[id].stream);
  const tracks: Record<string, Track> = {};
  const artists: Record<string, Artist> = {};
  const albums: Record<string, Album> = {};
  for (const id of trackIds) {
    const t = s.tracks[id];
    tracks[id] = t;
    for (const a of [t.artistId, ...(t.featuring ?? [])]) if (s.artists[a]) artists[a] = s.artists[a];
    if (s.albums[t.albumId]) albums[t.albumId] = s.albums[t.albumId];
  }
  return { trackIds, tracks, artists, albums };
}

function loadPersisted(): Persisted {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Persisted) : {};
  } catch {
    return {};
  }
}

/** Playlists the old demo created. They go once they hold none of your songs. */
const STARTER_PLAYLISTS = new Set(["p1", "p2", "p3", "p4", "p5"]);

function initialState(): AppState {
  const saved = loadPersisted();
  initialSyncBase = saved.librarySync;
  const artists: Record<string, Artist> = {};
  const albums: Record<string, Album> = {};
  const tracks: Record<string, Track> = {};
  let trackIds: string[] = [];
  if (saved.catalog) {
    const patch = saved.catalog;
    for (const id of patch.trackIds) {
      const t = patch.tracks[id];
      // Only music you brought in is kept: the generated demo songs from older builds had no server copy.
      // Songs saved from the web before links were stored as files; they now stream from the server until this device keeps a copy.
      if (t?.serverId) tracks[id] = t.storage === "files" ? { ...t, storage: "server" } : t;
    }
    trackIds = patch.trackIds.filter((id) => tracks[id]);
    for (const t of Object.values(tracks)) {
      // Repair saves from older builds that lost an import's artist or album.
      artists[t.artistId] = patch.artists[t.artistId] ?? { id: t.artistId, name: "Unknown artist", genre: "indie", palette: paletteFromSeed(hashString(t.artistId)), listeners: 0 };
      // Saves from before other credited artists were kept drop them; the next server sync puts them back.
      for (const a of t.featuring ?? []) if (patch.artists[a]) artists[a] = patch.artists[a];
      albums[t.albumId] = patch.albums[t.albumId] ?? { id: t.albumId, title: t.title, artistId: t.artistId, palette: paletteFromSeed(hashString(t.albumId)), glyph: 0 };
    }
  }
  keptStreams = saved.streams && typeof saved.streams === "object" ? saved.streams : {};
  const playlists = (saved.playlists ?? [])
    .map((p) => ({ ...(p.id === "liked" ? likedPlaylist(p) : p), trackIds: p.trackIds.filter((id) => tracks[id] || keptStreams[id]) }))
    .filter((p) => p.system || p.trackIds.length || !STARTER_PLAYLISTS.has(p.id));
  if (!playlists.some((p) => p.id === "liked")) playlists.unshift(likedPlaylist());
  return {
    artists,
    albums,
    tracks,
    trackIds,
    playlists,
    route: { name: "home" },
    back: [],
    forward: [],
    currentId: null,
    isPlaying: false,
    context: null,
    order: [],
    index: 0,
    upNext: [],
    history: [],
    shuffle: saved.shuffle ?? false,
    smartShuffle: Boolean(saved.shuffle && saved.smartShuffle),
    repeat: saved.repeat ?? "off",
    volume: saved.volume ?? 0.72,
    muted: saved.muted ?? false,
    speed: saved.speed ?? 1,
    // The side panel is a full-screen drawer on small screens, so start closed there.
    panel: window.matchMedia("(max-width: 1240px)").matches ? null : saved.panel !== undefined ? saved.panel : "details",
    fullPlayer: false,
    modal: null,
    menu: null,
    confirm: null,
    toasts: [],
    sidebarCollapsed: saved.sidebarCollapsed ?? false,
    sidebarKeepOpen: false,
    selection: [],
    searchFocusNonce: 0,
    header: null,
    // Older saves still point at the pre-rename demo server address.
    // Only current settings: older builds also saved a server address and upload mode.
    settings: { ...defaultSettings, ...Object.fromEntries(Object.entries(saved.settings ?? {}).filter(([key]) => key in defaultSettings)) },
    clips: saved.clips ?? {},
    clipDraft: null,
    server: { status: "connecting", downloads: {} },
    listen: { mode: "idle", code: "", members: [] },
    listenLog: saved.listenLog ?? {},
    listenElsewhere: saved.listenElsewhere ?? {},
    listens: (saved.listens ?? []).filter((l) => tracks[l.id]),
    taste: restoreTaste(saved.taste, new Set(trackIds)),
    buffering: null,
  };
}

let state: AppState = initialState();
const listeners = new Set<() => void>();

export function getState() {
  return state;
}

let persistTimer = 0;
let persistenceStopped = false;
/** How long playback's own bookkeeping (listening minutes and progress) can wait to be saved. */
const SAVE_LATER = 60_000;
/**
 * A change is saved shortly after it's made. Playback's bookkeeping, which changes every few seconds, is
 * saved at most once a minute instead (or sooner, with the next other change), since each save writes the
 * whole record. Closing the page saves at once (actions.ts), so only a crash can lose that last minute.
 */
function schedulePersist(later: boolean) {
  if (later) {
    if (!persistTimer) persistTimer = window.setTimeout(flushPersist, SAVE_LATER);
    return;
  }
  clearTimeout(persistTimer);
  persistTimer = window.setTimeout(flushPersist, 400);
}

let savingLaterDepth = 0;
/**
 * Runs `change` with any save it causes made later (see schedulePersist): for state that's already safe
 * elsewhere, like what a sync just agreed with the music server. Each save still writes everything current.
 */
export function savingLater<T>(change: () => T): T {
  savingLaterDepth++;
  try {
    return change();
  } finally {
    savingLaterDepth--;
  }
}
/** A save within a minute (or with the next other change), for data kept outside the app state (sync.ts). */
export const persistLater = () => schedulePersist(true);

/** Saves now instead of after the usual short delay (e.g. when the page is closing). */
export function flushPersist() {
  clearTimeout(persistTimer);
  persistTimer = 0;
  if (persistenceStopped) return;
  const s = state;
  // Streamed songs stay in a playlist only with what's needed to stream them again (see keptStreams).
  const streams: Record<string, StreamSong> = {};
  const keeps = (id: string) => {
    const t = s.tracks[id];
    if (t && !t.stream) return true;
    const song = streams[id] ?? (t ? describeStream?.(id) : null) ?? keptStreams[id];
    if (song) streams[id] = song;
    // An id this session doesn't know (not yet synced, or a stream not made playable again) stays as it was.
    return !t || Boolean(song);
  };
  const playlists = s.playlists.map((p) => {
    const trackIds = p.trackIds.filter(keeps);
    return trackIds.length === p.trackIds.length ? p : { ...p, trackIds };
  });
  keptStreams = streams;
  const data: Persisted = {
    playlists,
    ...(Object.keys(streams).length ? { streams } : {}),
    settings: s.settings,
    clips: s.clips,
    volume: s.volume,
    muted: s.muted,
    shuffle: s.shuffle,
    smartShuffle: s.smartShuffle,
    repeat: s.repeat,
    speed: s.speed,
    sidebarCollapsed: s.sidebarCollapsed,
    panel: s.panel,
    listenLog: s.listenLog,
    listenElsewhere: s.listenElsewhere,
    // Session-only files and streamed recommendations are gone after a reload, so their plays are not kept.
    listens: s.listens.filter((l) => !s.tracks[l.id]?.fileUrl && !s.tracks[l.id]?.stream),
    // Session-only files are gone after a reload, so their feedback is too.
    taste: restoreTaste(s.taste, new Set(s.trackIds.filter((id) => s.tracks[id] && !s.tracks[id].fileUrl))),
    catalog: catalogPatch(s),
    // Saved with the data it describes, in one write.
    librarySync: syncSnapshot?.() ?? initialSyncBase,
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Storage can be full or blocked; the session keeps working in memory.
  }
}

/** What a save is made from (flushPersist): only a change to one of these is worth writing the whole record again. */
const PERSISTED_FROM = new Set<keyof AppState>([
  "playlists", "settings", "clips", "volume", "muted", "shuffle", "smartShuffle", "repeat", "speed", "sidebarCollapsed",
  "panel", "listenLog", "listenElsewhere", "listens", "taste", "trackIds", "tracks", "artists", "albums",
]);

/** `saveLater`: playback's frequent bookkeeping, saved within a minute rather than at once (see schedulePersist). */
export function setState(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>), { saveLater = false } = {}) {
  const next = typeof patch === "function" ? patch(state) : patch;
  // Nothing actually changed: no new state, so no component re-runs its selector or re-renders.
  let changed = false;
  for (const key in next) {
    if (next[key as keyof AppState] !== state[key as keyof AppState]) { changed = true; break; }
  }
  if (!changed) return;
  const prev = state;
  state = { ...state, ...next };
  // A save serializes the library twice (with its sync base), so menus, toasts and buffering don't cause one.
  for (const key in next) {
    if (PERSISTED_FROM.has(key as keyof AppState) && state[key as keyof AppState] !== prev[key as keyof AppState]) {
      schedulePersist(saveLater || savingLaterDepth > 0);
      break;
    }
  }
  listeners.forEach((l) => l());
}

export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const doNotSubscribe = () => () => {};
export function useStore<T>(selector: (s: AppState) => T): T {
  const behind = useContext(PeekContext);
  const kept = useRef(state);
  if (!behind) kept.current = state;
  return useSyncExternalStore(behind ? doNotSubscribe : subscribe, () => selector(behind ? kept.current : state));
}

// Live audio and app state cannot be swapped in place: when this module (or anything it imports) changes, reload the page.
if (import.meta.hot) import.meta.hot.accept(() => location.reload());
