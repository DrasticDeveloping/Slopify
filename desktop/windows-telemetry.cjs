const fs = require("node:fs");
const path = require("node:path");
const { randomBytes } = require("node:crypto");

const intake = "https://slopify-analytics-ingest.purpleeft14.chatgpt.site/api/events";
const codes = new Map([
  ["app.open", "USAGE"], ["playback.play", "USAGE"], ["search.use", "USAGE"],
  ["library.use", "USAGE"], ["queue.use", "USAGE"], ["sync.use", "USAGE"],
  ["playback.start", "START_BLOCKED"], ["playback.media", "FAILED"],
  ["library.sync", "FAILED"], ["search.query", "FAILED"],
]);
// Playback transitions and sync polls should never become per-song or per-poll counts.
const onceADay = ["app.open", "playback.play", "sync.use"];
const token = () => randomBytes(16).toString("base64url");
const validToken = value => typeof value === "string" && value.length === 22 && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(value);
const numeric = value => typeof value === "string" && value.length <= 24 && /^\d+(?:\.\d+){0,3}$/.test(value) && !/[^0-9.]/.test(value);
const cleanEvent = e => e && typeof e === "object" && Object.keys(e).length === 5 && codes.has(e.operation)
  && codes.get(e.operation) === e.code && (numeric(e.app) || e.app === "unknown") && e.build === "unknown" && e.ios === "unknown";

async function postBatch(body, key, signal, send = fetch) {
  const response = await send(intake, {
    method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
    credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer",
    body: JSON.stringify(body), signal,
  });
  await response.body?.cancel().catch(() => {});
  return response.status;
}

function profileStore(directory) {
  const file = path.join(directory, "windows-telemetry.json");
  return {
    read() {
      try {
        if (fs.statSync(file).size > 16_384) return { enabled: false };
        return JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (e) { return e.code === "ENOENT" ? undefined : { enabled: false }; }
    },
    write(state) {
      // One atomic replacement commits both the opt-out and the removal of queued data.
      fs.writeFileSync(file + ".tmp", JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(file + ".tmp", file);
    },
  };
}

function createTelemetry({ store, version, post = postBatch, now = Date.now }) {
  const day = () => Math.floor(now() / 86_400_000);
  const fresh = () => ({ enabled: true, day: day(), marker: "", seen: [], events: [], batch: null, failures: 0, due: 0 });
  // Strip nightly suffixes, which contain the exact build time.
  const base = version.split("-")[0];
  const app = numeric(base) ? base : "unknown";
  const saved = store.read();
  let state = saved === undefined || saved?.enabled === true ? fresh() : { enabled: false };
  if (saved?.enabled && saved.day === day() && validToken(saved.marker)
      && Array.isArray(saved.events) && saved.events.length <= 40 && saved.events.every(cleanEvent)
      && Array.isArray(saved.seen) && saved.seen.every(op => onceADay.includes(op))
      && Number.isInteger(saved.failures) && saved.failures >= 0 && saved.failures <= 7
      && Number.isSafeInteger(saved.due) && saved.due >= 0
      && (saved.batch === null || (validToken(saved.batch?.key) && Number.isInteger(saved.batch.size)
        && saved.batch.size > 0 && saved.batch.size <= Math.min(saved.events.length, 20)))) {
    state = { ...state, marker: saved.marker, events: saved.events, seen: saved.seen, batch: saved.batch,
      failures: saved.failures, due: Math.min(saved.due, now() + 1_800_000) };
  }
  let active = null;
  let visible = false;
  const save = () => { try { store.write(state); return true; } catch { return false; } };
  function stop() {
    const previous = active;
    active = null;
    previous?.abort();
  }
  function rollover() {
    if (state.enabled && state.day !== day()) {
      stop();
      state = fresh();
      save();
    }
  }
  async function flush() {
    rollover();
    if (!visible || active || !state.enabled || !state.events.length || now() < state.due) return;
    // The first size entries are immutable until the receiver accepts or rejects this key.
    state.batch ??= { key: token(), size: Math.min(20, state.events.length) };
    const { key, size } = state.batch;
    const body = { platform: "windows", dayToken: state.marker, events: state.events.slice(0, size) };
    state.failures = Math.min(7, state.failures + 1);
    state.due = now() + Math.min(1_800_000, 30_000 * 2 ** (state.failures - 1));
    if (!save()) return;
    const request = new AbortController();
    active = request;
    const deadline = setTimeout(() => request.abort(), 10_000);
    try {
      const status = await post(body, key, request.signal);
      rollover();
      if (active !== request || request.signal.aborted) return;
      if (status !== 429 && !(status >= 500 && status < 600)) {
        state.events.splice(0, size);
        state.batch = null;
        state.failures = 0;
        state.due = now() + 30_000;
        save();
      }
    } catch { /* Keep the same body and key for the next foreground opportunity. */ }
    finally {
      clearTimeout(deadline);
      if (active === request) active = null;
    }
  }
  function record(operation) {
    rollover();
    if (!visible || !state.enabled || !codes.has(operation)) return;
    // An app left open overnight is active on the new day as soon as it is used.
    if (operation !== "app.open" && !state.seen.includes("app.open")) record("app.open");
    if (state.events.length < 40 && !state.seen.includes(operation)) {
      state.marker ||= token();
      state.events.push({ operation, code: codes.get(operation), app, build: "unknown", ios: "unknown" });
      if (onceADay.includes(operation)) state.seen.push(operation);
      save();
    }
    void flush();
  }
  return {
    enabled: () => state.enabled,
    setEnabled(enabled) {
      if (typeof enabled !== "boolean") throw Error("Invalid sharing setting");
      stop();
      state = enabled ? (state.enabled ? state : fresh()) : { enabled: false };
      if (!save()) { state = { enabled: false }; throw Error("Could not save sharing preference"); }
      return enabled;
    },
    record,
    setVisible(shown) {
      visible = shown;
      if (visible) record("app.open");
      else stop();
    },
  };
}

module.exports = { createTelemetry, profileStore, postBatch };
