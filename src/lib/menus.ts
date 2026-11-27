import type { MouseEvent as ReactMouseEvent } from "react";
import {
  addToPlaylist, addToQueue, closeMenu, deleteFromDevice, deleteFromLibrary, deletePlaylist, dismissStream, hideRecommendation, isPlayable, navigate,
  isLiked, openMenu, openModal, playList, playNext, removeFromPlaylist, saveStream, streamSavesVideo, shufflePlay, startRadio, switchToAfterCurrent, toast, toggleLike,
} from "../state/actions";
import { streamLink, streamSong } from "../state/importer";
import { shareOf } from "../state/social";
import type { Track } from "../data/types";
import type { ReasonKind } from "../recommend/taste";
import { getState, type MenuItem, type Route } from "../state/store";
import { plural } from "./format";
import { hideFromMix } from "../recommend/mixes";
import { trackKey } from "../recommend/service";
import { downloadTracks } from "../state/server";
import { isSlipIn, toggleSlipIn } from "../state/slipins";
import { snoozeItem } from "../state/snooze";

/** Slip a song into your listening now and then, or stop. */
function slipItem(ids: string[]): MenuItem {
  const all = ids.every(isSlipIn);
  return { label: all ? "Stop slipping in" : "Slip into my listening", icon: "shuffle", run: () => toggleSlipIn(ids) };
}

export function menuPosition(e: ReactMouseEvent | { clientX: number; clientY: number } | HTMLElement) {
  if (e instanceof HTMLElement) {
    const r = e.getBoundingClientRect();
    return { x: r.left, y: r.bottom + 6 };
  }
  return { x: e.clientX, y: e.clientY };
}

function playlistSubmenu(ids: string[]): MenuItem[] {
  const s = getState();
  return [
    { label: "New playlist…", icon: "plus", run: () => openModal({ type: "createPlaylist", addIds: ids }) },
    { separator: true },
    ...s.playlists.filter((p) => !p.system).map((p) => ({ label: p.name, icon: "playlists", run: () => addToPlaylist(p.id, ids) })),
  ];
}

/** The page a song came from (YouTube, SoundCloud, Spotify…), when known. */
const songLink = (t: Track, source?: string) => source || t.sourceUrl || t.playableUrl || (t.stream ? streamLink(t.id) : null) || undefined;

async function copyLink(url: string) {
  try {
    await navigator.clipboard.writeText(url);
    toast("Link copied", { tone: "success" });
  } catch {
    toast("Couldn't copy the link");
  }
}

/** Copy the song's page on its platform. */
function linkItems(url: string | undefined): MenuItem[] {
  return url ? [{ label: "Copy link", icon: "copy", run: () => void copyLink(url) }] : [];
}

/** Like or unlike one song, as a quick action. */
function likeItem(t: Track): MenuItem {
  const liked = isLiked(t.id);
  return { label: liked ? "Remove from Liked Songs" : "Add to Liked Songs", short: liked ? "Liked" : "Like", icon: liked ? "heartFill" : "heart", quick: true, on: liked, run: () => toggleLike(t.id) };
}

/** Actions used less often (or not to be hit by accident), one step further in: a "More" submenu. */
function moreItem(items: MenuItem[]): MenuItem {
  return { label: "More", icon: "more", submenu: items };
}

/** Menu groups with a separator between each; empty groups are left out. */
function grouped(...groups: MenuItem[][]): MenuItem[] {
  return groups.filter((g) => g.length).flatMap((g, i) => (i ? [{ separator: true }, ...g] : g));
}

/** Touch rows play on tap; their artist and album pages remain reachable from the song menu. */
function songPages(t: Track): MenuItem[] {
  const s = getState();
  const go = (route: Route) => { closeMenu(); navigate(route); };
  return [
    ...(s.artists[t.artistId] ? [{ label: "Go to artist", icon: "artist", run: () => go({ name: "artist", id: t.artistId }) } satisfies MenuItem] : []),
    ...(s.albums[t.albumId] ? [{ label: "Go to album", icon: "album", run: () => go({ name: "album", id: t.albumId }) } satisfies MenuItem] : []),
  ];
}

export interface StreamMenuOptions {
  /** Saves the song to the library as a song; null when it can't be saved now. */
  save?: (() => void) | null;
  /**
   * Saves it as a video (a YouTube video); null when it can't be saved now. Left out with `save` given, there's only
   * `save`; with neither, a streamed YouTube video offers both.
   */
  saveVideo?: (() => void) | null;
  /** The song's page on its platform. */
  source?: string;
  /** A search result rather than a recommendation, so there's nothing to be "not interested" in. */
  searchResult?: boolean;
  /** Opened from a recommendation, where "Not interested" is the point, so it's offered first rather than under More. */
  recommended?: boolean;
}

/**
 * A streamed song: it plays like any song, and can be added to the library (playlists add it there first). A YouTube
 * video offers saving it as a song or as a video, side by side, so the choice is made when saving.
 */
function streamMenu(t: Track, opts: StreamMenuOptions = {}): MenuItem[] {
  const notInterested: MenuItem[] = opts.searchResult ? [] : [{ label: "Not interested", icon: "close", run: () => dismissStream(t.id) }];
  const saveVideo = opts.saveVideo !== undefined || opts.save !== undefined ? opts.saveVideo : streamSavesVideo(t.id) ? () => saveStream(t.id, undefined, { video: true }) : undefined;
  const song = opts.save !== undefined ? opts.save : () => saveStream(t.id, undefined, saveVideo === undefined ? undefined : { video: false });
  // Both ways when there are two; one that can't be done now (already saved that way) is left out, unless neither can.
  const save: MenuItem[] = saveVideo === undefined
    ? [{ label: "Add to library", icon: "download", disabled: song === null, run: song ?? undefined }]
    : [
      ...(song || !saveVideo ? [{ label: "Save song", icon: "music", disabled: song === null, run: song ?? undefined }] : []),
      ...(saveVideo || !song ? [{ label: "Save video", icon: "video", disabled: saveVideo === null, run: saveVideo ?? undefined }] : []),
    ];
  return grouped(
    [
      { label: "Play next", icon: "queue", quick: true, run: () => playNext([t.id]) },
      { label: "Add to queue", short: "Queue", icon: "list", quick: true, run: () => addToQueue([t.id]) },
      likeItem(t),
    ],
    opts.recommended ? notInterested : [],
    [
      ...save,
      { label: "Add to playlist", icon: "plus", submenu: playlistSubmenu([t.id]) },
    ],
    [{ label: "Start song radio", icon: "radio", run: () => startRadio(t.id) }],
    songPages(t),
    linkItems(songLink(t, opts.source)),
    [moreItem([
      slipItem([t.id]),
      ...(opts.recommended ? [] : notInterested),
    ])],
  );
}

/** In a mix, a song can be hidden from that mix alone. New songs are hidden by song key, library songs by id. */
function mixItems(track: Track, route: Route | undefined): MenuItem[] {
  if (route?.name !== "mix") return [];
  const key = track.stream ? streamSong(track.id)?.key ?? trackKey(getState(), track.id) : track.id;
  return [{ label: "Hide from this mix", icon: "close", run: () => hideFromMix(route.id, key) }];
}

/** `why`: the reason a recommendation was shown, so hiding it teaches the recommender. */
export function trackMenu(ids: string[], opts: { playlistId?: string; context?: { label: string; route?: Route; ids: string[] }; why?: ReasonKind; stream?: StreamMenuOptions } = {}): MenuItem[] {
  const s = getState();
  const tracks = ids.map((id) => s.tracks[id]).filter(Boolean);
  const single = tracks.length === 1 ? tracks[0] : null;
  const mixHide = single ? mixItems(single, opts.context?.route) : [];
  const playlist = opts.playlistId ? s.playlists.find((p) => p.id === opts.playlistId) : undefined;
  const anyPlayable = tracks.some((t) => isPlayable(t, s));
  const singlePlayable = single ? isPlayable(single, s) : false;
  const serverOnly = tracks.filter((t) => t.storage === "server");
  // Removing a device copy keeps the song on the music server; songs only on this device are just deleted.
  const downloaded = tracks.filter((t) => t.storage === "downloads");
  const removeFromPlaylistItem: MenuItem[] =
    playlist && !playlist.system ? [{ label: "Remove from this playlist", icon: "close", run: () => removeFromPlaylist(playlist.id, ids) }]
    : playlist?.id === "liked" ? [{ label: "Remove from Liked Songs", icon: "close", run: () => removeFromPlaylist("liked", ids) }]
    : [];
  // A streamed song in a playlist (one made without downloading) can still be taken out of it.
  if (single?.stream) return grouped(streamMenu(single, opts.stream), mixHide, removeFromPlaylistItem);
  // A search result you have one copy of (it plays from the library) can still be saved the other way.
  const saveOther: MenuItem[] = [
    ...(opts.stream?.save ? [{ label: "Save song", icon: "music", run: opts.stream.save }] : []),
    ...(opts.stream?.saveVideo ? [{ label: "Save video", icon: "video", run: opts.stream.saveVideo }] : []),
  ];
  return grouped(
    single && opts.why ? [{ label: "Not interested", icon: "close", run: () => hideRecommendation(single.id, opts.why) }] : [],
    [
      { label: "Play next", icon: "queue", quick: true, disabled: !anyPlayable, run: () => playNext(ids) },
      { label: "Add to queue", short: "Queue", icon: "list", quick: true, disabled: !anyPlayable, run: () => addToQueue(ids) },
      ...(single ? [likeItem(single)] : []),
    ],
    [
      ...saveOther,
      { label: "Add to playlist", icon: "plus", submenu: playlistSubmenu(ids) },
    ],
    [
      ...(single ? [{ label: "Start song radio", icon: "radio", disabled: !singlePlayable, run: () => startRadio(single.id) }] : []),
      ...[snoozeItem(ids)].filter((item): item is MenuItem => item !== null),
      ...mixHide,
    ],
    single ? linkItems(songLink(single)) : [],
    single ? songPages(single) : [],
    [
      ...(single ? [{ label: "Edit clip…", icon: "scissors", disabled: !singlePlayable, run: () => openModal({ type: "clipEditor", trackId: single.id }) }] : []),
      ...(serverOnly.length ? [{ label: serverOnly.length === 1 ? "Download to device" : `Download ${serverOnly.length} songs`, icon: "download", run: () => downloadTracks(serverOnly.map((t) => t.id)) }] : []),
      moreItem([
        ...removeFromPlaylistItem,
        ...(downloaded.length ? [{ label: downloaded.length === 1 ? "Remove from device" : `Remove ${downloaded.length} from device`, icon: "downloaded", run: () => deleteFromDevice(downloaded.map((t) => t.id)) }] : []),
        { label: single ? "Delete from library" : `Delete ${tracks.length} songs from library`, icon: "trash", danger: true, run: () => deleteFromLibrary(ids) },
      ]),
    ],
  );
}

export function openTrackMenu(e: ReactMouseEvent | HTMLElement, ids: string[], opts: Parameters<typeof trackMenu>[1] = {}) {
  if (!(e instanceof HTMLElement)) e.preventDefault();
  const s = getState();
  const single = ids.length === 1 ? s.tracks[ids[0]] : null;
  openMenu({
    ...menuPosition(e),
    title: single ? single.title : plural(ids.length, "song"),
    subtitle: single ? s.artists[single.artistId]?.name : "Selected",
    art: single ? { trackId: single.id } : undefined,
    items: trackMenu(ids, opts),
  });
}

/** A search result that can't be streamed: it can still be saved, and its link copied. */
export function openSearchResultMenu(e: ReactMouseEvent | HTMLElement, title: string, artist: string, opts: Pick<StreamMenuOptions, "save" | "saveVideo" | "source">) {
  const items = grouped(
    opts.saveVideo !== undefined
      ? [
        ...(opts.save !== undefined ? [{ label: "Save song", icon: "music", disabled: opts.save === null, run: opts.save ?? undefined }] : []),
        { label: "Save video", icon: "video", disabled: opts.saveVideo === null, run: opts.saveVideo ?? undefined },
      ]
      : opts.save !== undefined ? [{ label: "Add to library", icon: "download", disabled: opts.save === null, run: opts.save ?? undefined }] : [],
    linkItems(opts.source),
  );
  if (!items.length) return;
  // A long press passes the row itself (see useLongPress), which has no default to prevent.
  if (!(e instanceof HTMLElement)) e.preventDefault();
  openMenu({ ...menuPosition(e), title, subtitle: artist, items });
}

export function openPlaylistMenu(e: ReactMouseEvent | HTMLElement, playlistId: string) {
  if (!(e instanceof HTMLElement)) e.preventDefault();
  const s = getState();
  const p = s.playlists.find((pl) => pl.id === playlistId);
  if (!p) return;
  const route: Route = { name: "playlist", id: p.id };
  openMenu({
    ...menuPosition(e),
    title: p.name,
    subtitle: `${p.system ? "Collection" : "Playlist"} · ${plural(p.trackIds.length, "song")}`,
    art: { playlistId: p.id },
    items: [
      { label: "Play", icon: "play", quick: true, disabled: !p.trackIds.length, run: () => playList(p.trackIds, undefined, { label: p.name, route }) },
      s.currentId
        ? { label: "Switch to this playlist after this song", short: "Switch to", icon: "queue", quick: true, disabled: !p.trackIds.length, run: () => switchToAfterCurrent(p.trackIds, { label: p.name, route }) }
        : { label: "Shuffle", icon: "shuffle", quick: true, disabled: !p.trackIds.length, run: () => shufflePlay(p.trackIds, { label: p.name, route }) },
      ...(p.system ? [] : [{ label: shareOf(p.id) ? "Sharing…" : "Share…", short: shareOf(p.id) ? "Sharing" : "Share", icon: "link", quick: true, run: () => openModal({ type: "sharePlaylist", id: p.id }) }]),
      { label: "Open", icon: "external", run: () => navigate(route) },
      ...(p.system ? [] : [
        { separator: true },
        { label: "Edit details…", icon: "edit", run: () => openModal({ type: "editPlaylist", id: p.id }) },
        { label: "Add songs…", icon: "plus", run: () => openModal({ type: "addSongs", playlistId: p.id }) },
        { label: "Delete playlist", icon: "trash", danger: true, run: () => deletePlaylist(p.id) },
      ] satisfies MenuItem[]),
    ],
  });
}
