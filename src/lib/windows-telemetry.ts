type Operation = "search.use" | "library.use" | "queue.use" | "playback.play" | "sync.use"
  | "playback.start" | "playback.media" | "library.sync" | "search.query";

interface WindowsTelemetry {
  record(operation: Operation): void;
  enabled(): Promise<boolean>;
  setEnabled(enabled: boolean): Promise<boolean>;
}

// The packaged Windows preload exposes this limited bridge. Other platforms have no sender.
const desktop = (window as Window & { slopifyDesktop?: { platform: string; telemetry?: WindowsTelemetry } }).slopifyDesktop;
export const windowsTelemetry = desktop?.platform === "win32" ? desktop.telemetry : undefined;
