import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { useCurrent, useMediaQuery, useReducedMotion } from "../lib/hooks";
import { focusFirstVisible, focusIsVisible } from "../lib/focus";
import { openTrackMenu } from "../lib/menus";
import { isLiked, navigate, nextTrackId, playPreviewedNext, toggleLike, togglePlay, trackSongRoute } from "../state/actions";
import { formatTime } from "../lib/format";
import { getState, setState, useStore, type Route } from "../state/store";
import { ArtistLinks } from "./ArtistLinks";
import { BlurredTrackArt, TrackArt } from "./Artwork";
import { Icon } from "./Icon";
import { openSpeedMenu, SeekRow, Transport, UnmuteButton, VolumeControl } from "./PlayerBar";
import { LyricsView } from "./Lyrics";
import { NowPlayingArtist, NowPlayingDetails, QueueView } from "./RightPanel";
import { toggleFullscreen, useIsFullscreen, VideoSurface } from "./VideoSurface";
import { Visualizer } from "./Visualizer";
import { useSheetDrag } from "../lib/mobile";

export function FullPlayer() {
  const open = useStore((s) => s.fullPlayer);
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const opener = useRef<HTMLElement | null>(null);

  // Capture the opener in a layout effect, before the app marks the background inert (which blurs it).
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement as HTMLElement | null;
  }, [open]);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
    } else if (mounted) {
      setClosing(true);
      // As long as the phone's slide down (app.css); the desktop's shorter fade has finished by then.
      const t = window.setTimeout(() => {
        setMounted(false);
        setClosing(false);
      }, 400);
      return () => clearTimeout(t);
    }
  }, [open, mounted]);

  if (!mounted) return null;
  return <FullPlayerBody closing={closing} opener={opener} />;
}

function FullPlayerBody({ closing, opener }: { closing: boolean; opener: { current: HTMLElement | null } }) {
  const { id, track, album } = useCurrent();
  const liked = useStore((s) => (id ? isLiked(id, s) : false));
  const context = useStore((s) => s.context);
  const speed = useStore((s) => s.speed);
  const playing = useStore((s) => s.isPlaying);
  const reduced = useReducedMotion();
  const menuOpen = useStore((s) => s.menu !== null);
  /** The side pane beside the player: the queue or the lyrics (each replaces the controls on narrow screens). */
  // A wide screen has room for what's next beside the art (as Apple Music and Tidal show), so it opens there.
  const [pane, setPane] = useState<"queue" | "lyrics" | null>(() => (window.matchMedia("(min-width: 1280px)").matches ? "queue" : null));
  const queue = pane === "queue";
  const pulse = useRef<HTMLDivElement>(null);
  const close = () => setState({ fullPlayer: false });
  const dialog = useRef<HTMLDivElement>(null);
  // A swipe off carries on for up to 340ms (the player stays mounted 400ms once closed).
  useSheetDrag(dialog, () => {
    const s = getState();
    if (!s.modal && !s.menu && !s.confirm) close();
  }, !closing && !menuOpen, 340);
  const closeBtn = useRef<HTMLButtonElement>(null);

  const video = Boolean(track && track.kind === "video" && (track.mediaUrl || track.fileUrl));
  const enteredFullscreen = useRef(false);
  const clickTimer = useRef(0);
  const watchBtn = useRef<HTMLButtonElement>(null);
  /*
   * A video plays blurred behind the artwork while you listen; "Watch video" shows
   * it properly until Return (or the song changes). Keyed by song, so the next
   * song never opens in watching mode, even for the render before the reset.
   */
  const [watchId, setWatchId] = useState<string | null>(null);
  const watching = video && watchId === id;
  const phone = useMediaQuery("(max-width: 680px)");
  useEffect(() => setWatchId(null), [id]);
  const watch = () => {
    setPane(null);
    setWatchId(id);
    requestAnimationFrame(() => closeBtn.current?.focus());
  };
  const returnToMusic = () => {
    clearTimeout(clickTimer.current);
    setWatchId(null);
    if (enteredFullscreen.current && document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    requestAnimationFrame(() => watchBtn.current?.focus());
  };
  const fullscreen = useIsFullscreen();
  /* On narrow screens a pane replaces the controls (and its button), so focus follows whichever is showing. */
  const showPane = (next: typeof pane) => {
    const was = pane;
    setPane(next);
    requestAnimationFrame(() => {
      const root = dialog.current;
      if (!root || focusIsVisible()) return;
      focusFirstVisible(next ? "[data-pane-hide]" : `[data-pane-toggle="${was}"]`, root) || closeBtn.current?.focus();
    });
  };
  const togglePane = (which: "queue" | "lyrics") => showPane(pane === which ? null : which);
  // Video controls fade out while the video plays undisturbed.
  const idle = useIdle(dialog, watching && playing && !pane && !menuOpen);

  // Switching modes can remove the focused transport or artwork button.
  // Keep keyboard focus in the player after that DOM change.
  useLayoutEffect(() => {
    const s = getState();
    if (!s.menu && !s.modal && dialog.current && !dialog.current.contains(document.activeElement)) closeBtn.current?.focus();
  }, [watching, id]);

  const flipFullscreen = () => {
    enteredFullscreen.current = !document.fullscreenElement;
    toggleFullscreen();
  };

  // Leave full screen with the player if the player put the app there.
  useEffect(() => () => {
    clearTimeout(clickTimer.current);
    if (enteredFullscreen.current && document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  }, []);

  // F toggles full screen while watching a video (it otherwise opens and closes this player).
  useEffect(() => {
    if (!watching) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      const s = getState();
      const t = e.target as HTMLElement;
      if (e.key.toLowerCase() !== "f" || !s.settings.letterShortcuts || e.ctrlKey || e.metaKey || e.altKey || s.modal || s.menu || t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName)) return;
      e.preventDefault();
      e.stopPropagation();
      flipFullscreen();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [watching]);

  // Hidden controls should not keep focus, or Space would press an invisible button.
  useEffect(() => {
    const root = dialog.current;
    if (idle && root && root !== document.activeElement && root.contains(document.activeElement)) root.focus({ preventScroll: true });
  }, [idle]);

  // A click plays/pauses, a double-click toggles full screen; wait briefly so a double-click does not also pause.
  const onVideoClick = (e: MouseEvent) => {
    // On touch, a tap only brings the controls back.
    if ((e.nativeEvent as PointerEvent).pointerType === "touch") return;
    clearTimeout(clickTimer.current);
    clickTimer.current = window.setTimeout(togglePlay, 220);
  };
  const onVideoDoubleClick = () => {
    clearTimeout(clickTimer.current);
    flipFullscreen();
  };

  // Move focus in, and give it back to whatever opened the player on close.
  useEffect(() => {
    closeBtn.current?.focus();
    // Runs after the close animation, by which time the background is no longer inert.
    return () => {
      const el = opener.current;
      if (el?.isConnected && el !== document.body) el.focus();
    };
  }, [opener]);

  const trap = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      // The first Escape only leaves full screen (where the browser lets the page see it).
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
      else if (watching) returnToMusic();
      else close();
      return;
    }
    if (e.key !== "Tab" || !dialog.current) return;
    const items = [...dialog.current.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]), a[href], [role="slider"]:not([aria-disabled="true"]), input, [tabindex="0"]')].filter((x) => x.offsetParent !== null);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  useEffect(() => {
    if (!track) close();
  }, [track]);

  if (!track || !album) return null;

  const go = (route: Parameters<typeof navigate>[0]) => {
    navigate(route);
    close();
  };

  const info = (
    <div className="fp-info">
      <div className="fp-titles" key={track.id}>
        <h2>
          <button type="button" className="link" onClick={() => go(trackSongRoute(track.id))}>{track.title}</button>
        </h2>
        <span className="fp-artist"><ArtistLinks track={track} go={go} /></span>
      </div>
      <button type="button" className={`icon-btn lg like-btn${liked ? " on" : ""}`} onClick={() => toggleLike(track.id)} aria-pressed={liked} aria-label={liked ? "Remove from Liked Songs" : "Add to Liked Songs"}>
        <Icon name={liked ? "heartFill" : "heart"} size={28} />
      </button>
    </div>
  );
  const speedBtn = (
    <button type="button" className={`speed-btn${speed !== 1 ? " on" : ""}`} onClick={(e) => openSpeedMenu(e.currentTarget)} aria-label={`Playback speed ${speed}x`}>
      {speed}×
    </button>
  );
  const queuePanel = pane ? (
    <aside className={`fp-queue${pane === "lyrics" ? " fp-lyrics" : ""}`} aria-label={pane === "queue" ? "Queue" : "Lyrics"}>
      <div className="fp-queue-head">
        <strong>{pane === "queue" ? "Queue" : "Lyrics"}</strong>
        <UnmuteButton className="fp-pane-unmute" />
        <button type="button" className="icon-btn sm" data-pane-hide onClick={() => showPane(null)} aria-label={pane === "queue" ? "Hide queue" : "Hide lyrics"}>
          <Icon name="close" size={16} />
        </button>
      </div>
      {pane === "queue" ? <QueueView go={go} /> : <LyricsView trackId={track.id} />}
      <div className="fp-pane-transport"><Transport /></div>
    </aside>
  ) : null;
  const lyricsBtn = (
    <button type="button" className={`icon-btn${pane === "lyrics" ? " on dot" : ""}`} data-pane-toggle="lyrics" onClick={() => togglePane("lyrics")} aria-pressed={pane === "lyrics"} aria-label="Lyrics" title="Lyrics">
      <Icon name="lyrics" size={20} />
    </button>
  );

  return (
    <div
      ref={dialog}
      className={`full-player${closing ? " closing" : ""}${pane ? " with-queue" : ""}${watching ? " video-mode" : ""}${idle ? " idle" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label="Now playing"
      tabIndex={-1}
      style={{ "--a": album.palette.a, "--b": album.palette.b, "--c": album.palette.c } as CSSProperties}
      onKeyDown={trap}
    >
      {watching ? (
        // The engine's one video element moves in here (see audio/video.ts), so watching never restarts or reloads it.
        <div className="fp-video" onClick={onVideoClick} onDoubleClick={onVideoDoubleClick}>
          <VideoSurface trackId={track.id} priority={2} label />
          {!playing ? <span className="fp-video-paused" aria-hidden="true"><Icon name="play" size={40} /></span> : null}
        </div>
      ) : phone ? null : (
        // Wide screens show a blurred backdrop; phones use a flat colour.
        <BlurredTrackArt trackId={track.id} className="fp-backdrop" video={video} />
      )}
      <div className="sheet-handle fp-handle"><span className="sheet-grip" aria-hidden="true" /></div>
      <header className="fp-head">
        <button
          ref={closeBtn}
          type="button"
          className="icon-btn round glass"
          onClick={watching ? returnToMusic : close}
          aria-label={watching ? "Return to Now Playing" : "Close Now Playing"}
          title={watching ? "Return to Now Playing (Esc)" : "Close (Esc)"}
        >
          <Icon name={watching ? "chevronLeft" : "chevronDown"} size={22} />
        </button>
        <div className="fp-context">
          <span className="eyebrow">Playing from</span>
          <button type="button" className="link strong" onClick={() => context?.route && go(context.route)}>{context?.label ?? "Library"}</button>
        </div>
        <UnmuteButton />
        <button type="button" className="icon-btn round glass" onClick={(e) => openTrackMenu(e.currentTarget, [track.id])} aria-label="More options">
          <Icon name="more" size={20} />
        </button>
      </header>

      {watching ? (
        <>
          <div className="fp-vcontrols">
            {info}
            <SeekRow big />
            <div className="fp-vbar">
              <div className="fp-vbar-side">
                {speedBtn}
                <VolumeControl />
              </div>
              <Transport big />
              <div className="fp-vbar-side end">
                {lyricsBtn}
                <button type="button" className={`icon-btn${queue ? " on dot" : ""}`} data-pane-toggle="queue" onClick={() => togglePane("queue")} aria-pressed={queue} aria-label="Queue" title="Queue">
                  <Icon name="queue" size={20} />
                </button>
                <button type="button" className="icon-btn" onClick={flipFullscreen} aria-label={fullscreen ? "Exit full screen" : "Full screen"} title={fullscreen ? "Exit full screen (F)" : "Full screen (F)"}>
                  <Icon name={fullscreen ? "collapse" : "expand"} size={20} />
                </button>
              </div>
            </div>
          </div>
          {queuePanel}
        </>
      ) : (
        <>
          <div className="fp-body">
            <div className="fp-stage">
              {/* The visualizer sets --energy here, for the art's pulse and the glow behind it. */}
              <div ref={pulse} className={`fp-art-slot${playing ? " playing" : ""}`}>
                <span className="fp-glow" aria-hidden="true" />
                <div className={`fp-art${playing ? " playing" : ""}`} key={track.id}>
                  <TrackArt trackId={track.id} label />
                  {video ? (
                    <button ref={watchBtn} type="button" className="fp-watch" aria-label={`Watch video for ${track.title}`} title="Watch video" onClick={watch}>
                      <Icon name="play" size={30} />
                      <span>Watch video</span>
                    </button>
                  ) : null}
                </div>
              </div>
              {info}
              <SeekRow big />
              <Transport big />
              {/* Phones: volume on a row of its own under the controls, as Apple Music has it (app.css shows it there
                  and hides the one in .fp-utils). Its slider never starts the sheet's drag (useSheetDrag skips sliders),
                  and it ignores a swipe up or down that merely starts on it, rather than jumping the volume. */}
              <div className="fp-volume"><VolumeControl ignoreVerticalSwipes /></div>
              <div className="fp-utils">
                {speedBtn}
                <VolumeControl />
                <div className="fp-pane-btns">
                  <button type="button" className={`btn ghost sm${pane === "lyrics" ? " on" : ""}`} data-pane-toggle="lyrics" onClick={() => togglePane("lyrics")} aria-pressed={pane === "lyrics"}>
                    <Icon name="lyrics" size={18} />
                    Lyrics
                  </button>
                  <button type="button" className={`btn ghost sm${queue ? " on" : ""}`} data-pane-toggle="queue" onClick={() => togglePane("queue")} aria-pressed={queue}>
                    <Icon name="queue" size={18} />
                    Queue
                  </button>
                </div>
              </div>
              {/* Phones: the bars rise behind the controls and scroll with them (app.css): along the screen's bottom
                  edge, the cards under the controls covered them. Its art doesn't pulse, so it sets no --energy
                  (which restyled the art every frame). */}
              {phone ? <Visualizer reduced={reduced} bars={48} active={!closing} /> : null}
              <PhoneExtras onQueue={() => togglePane("queue")} go={go} />
            </div>
            {queuePanel}
          </div>
          {phone ? null : <Visualizer pulseTarget={pulse} reduced={reduced} bars={72} active={!closing} />}
        </>
      )}
    </div>
  );
}

/**
 * Below the controls on a phone (scroll down), as Spotify's and Apple Music's players have: what's next.
 * Hidden on larger screens, where the queue opens beside the art. (No lyrics card: whether a song has
 * lyrics is only known by looking it up, which the Lyrics button does when asked.)
 */
function PhoneExtras({ onQueue, go }: { onQueue: () => void; go: (route: Route) => void }) {
  const nextId = useStore((s) => (s.currentId ? nextTrackId() : null));
  const nextTrack = useStore((s) => (nextId ? s.tracks[nextId] : null));
  const nextArtist = useStore((s) => (nextTrack ? s.artists[nextTrack.artistId]?.name : ""));
  return (
    <div className="fp-extras">
      <div className="fp-extra">
        <div className="fp-extra-head">
          <span className="spot-eyebrow">Next up</span>
          <button type="button" className="text-btn" onClick={onQueue}>Open queue</button>
        </div>
        {nextTrack ? (
          <button type="button" className="fp-next" onClick={playPreviewedNext} aria-label={`Play ${nextTrack.title}`}>
            <TrackArt trackId={nextTrack.id} />
            <span className="title-text">
              <span className="t-name">{nextTrack.title}</span>
              <span className="t-sub">{nextArtist}</span>
            </span>
            <span className="q-dur">{formatTime(nextTrack.duration)}</span>
          </button>
        ) : <p className="muted small">End of the queue. Turn on repeat, or add more songs.</p>}
      </div>
      {/* Who it's by, and the song's details and statistics (the side panel's, which phones don't have). */}
      <NowPlayingArtist go={go} />
      <NowPlayingDetails go={go} />
    </div>
  );
}

/**
 * Becomes true once the pointer and keyboard have rested for `ms`, so video
 * controls can fade away. Controls stay up while the pointer or focus is on them.
 */
function useIdle(root: RefObject<HTMLElement | null>, enabled: boolean, ms = 2800) {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    setIdle(false);
    const el = root.current;
    if (!enabled || !el) return;
    let timer = 0;
    const wake = (e?: Event) => {
      // Focus parked on the dialog itself (see FullPlayerBody) is not activity.
      if (e?.type === "focusin" && e.target === el) return;
      setIdle(false);
      clearTimeout(timer);
      const t = e?.target;
      if (t instanceof Element && t.closest(".fp-head, .fp-vcontrols, .fp-queue")) return;
      timer = window.setTimeout(() => setIdle(true), ms);
    };
    wake();
    const types = ["pointermove", "pointerdown", "wheel", "focusin"];
    for (const type of types) el.addEventListener(type, wake);
    window.addEventListener("keydown", wake);
    return () => {
      clearTimeout(timer);
      for (const type of types) el.removeEventListener(type, wake);
      window.removeEventListener("keydown", wake);
    };
  }, [root, enabled, ms]);
  return idle;
}
