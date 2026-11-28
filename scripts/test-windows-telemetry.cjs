const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createTelemetry, profileStore, postBatch } = require("../desktop/windows-telemetry.cjs");

const settled = () => new Promise(resolve => setImmediate(resolve));
const day = 86_400_000;
const keyFormat = /^[A-Za-z0-9_-]{21}[AQgw]$/;
function fixture(t, reply = () => ({ status: 204 })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slopify-test-telemetry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let n = day * 20_000;
  const calls = [];
  const store = profileStore(dir);
  const send = async (url, init) => {
    calls.push({ url, ...init, json: JSON.parse(init.body), key: init.headers["Idempotency-Key"] });
    return reply(calls.length, init.signal);
  };
  const open = (version = "1.2.3-nightly.20261128.1223.4567") => createTelemetry({
    version, store, now: () => n, post: (body, key, signal) => postBatch(body, key, signal, send),
  });
  return { store, open, calls, advance: ms => { n += ms; } };
}

test("packaged contract, default-on daily activity and coarse action/error allowlist", async t => {
  const f = fixture(t);
  const client = f.open();
  assert.equal(client.enabled(), true);
  client.setVisible(true);
  await settled();
  for (const op of ["playback.play","playback.play","search.use","search.use","queue.use","library.use","sync.use","sync.use","search.query","library.sync","playback.start","playback.media",
    "https://private.invalid/?token=secret", { track: "PRIVATE TRACK" }, "toString"]) client.record(op);
  f.advance(30_000);
  client.setVisible(true);
  await settled();
  assert.equal(f.calls.length, 2);
  for (const p of f.calls) {
    assert.equal(p.url, "https://slopify-analytics-ingest.purpleeft14.chatgpt.site/api/events");
    assert.equal(p.method, "POST");
    assert.deepEqual(Object.keys(p.headers).sort(), ["Content-Type", "Idempotency-Key"]);
    assert.equal(p.credentials, "omit");
    assert.equal(p.redirect, "manual");
    assert.equal(p.referrerPolicy, "no-referrer");
    assert.match(p.key, keyFormat);
    assert.match(p.json.dayToken, keyFormat);
    assert.notEqual(p.key, p.json.dayToken);
    assert.deepEqual(Object.keys(p.json).sort(), ["dayToken","events","platform"]);
    assert.equal(p.json.platform, "windows");
    for (const e of p.json.events) {
      assert.deepEqual(Object.keys(e).sort(), ["app","build","code","ios","operation"]);
      assert.equal(e.ios, "unknown");
      assert.equal(e.build, "unknown");
      assert.equal(e.app, "1.2.3");
    }
    assert.doesNotMatch(p.body, /private|20261128|https:|secret|toString/i);
  }
  assert.equal(f.calls[0].json.dayToken, f.calls[1].json.dayToken);
  assert.notEqual(f.calls[0].key, f.calls[1].key);
  assert.deepEqual(f.calls.flatMap(p => p.json.events.map(e => [e.operation,e.code])), [
    ["app.open","USAGE"],["playback.play","USAGE"],["search.use","USAGE"],["search.use","USAGE"],
    ["queue.use","USAGE"],["library.use","USAGE"],["sync.use","USAGE"],["search.query","FAILED"],
    ["library.sync","FAILED"],["playback.start","START_BLOCKED"],["playback.media","FAILED"],
  ]);
});

test("lost acknowledgment and throttle retry the identical batch across relaunch and version change", async t => {
  const f = fixture(t, n => {
    if (n === 1) throw Error("synthetic lost response");
    return { status: n === 2 ? 429 : 204 };
  });
  const first = f.open();
  first.setVisible(true);
  await settled();
  first.record("queue.use");
  const again = f.open("2.0");
  again.setVisible(true);
  f.advance(29_999);
  again.setVisible(true);
  assert.equal(f.calls.length, 1);
  f.advance(1);
  again.setVisible(true);
  await settled();
  f.advance(59_999);
  again.setVisible(true);
  assert.equal(f.calls.length, 2);
  f.advance(1);
  again.setVisible(true);
  await settled();
  for (const p of f.calls) {
    assert.equal(p.key, f.calls[0].key);
    assert.equal(p.body, f.calls[0].body);
  }
  f.advance(30_000);
  again.setVisible(true);
  await settled();
  assert.notEqual(f.calls[3].key, f.calls[0].key);
  assert.deepEqual(f.calls[3].json.events.map(e => e.operation), ["queue.use"]);
});

test("opt-out aborts in-flight delivery, erases pending data and survives two reopens", async t => {
  let finish;
  const f = fixture(t, () => new Promise(resolve => { finish = resolve; }));
  const first = f.open();
  first.setVisible(true);
  first.record("search.use");
  first.setEnabled(false);
  assert.ok(f.calls[0].signal.aborted);
  finish({ status: 204 });
  await settled();
  for (let i = 0; i < 2; i++) {
    const again = f.open();
    assert.equal(again.enabled(), false);
    again.setVisible(true);
    again.record("queue.use");
  }
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.store.read(), { enabled: false });
  const again = f.open();
  again.setEnabled(true);
  again.setVisible(true);
  assert.notEqual(f.calls[1].json.dayToken, f.calls[0].json.dayToken);
  finish({ status: 204 });
  await settled();
});

test("queue and batches are bounded; permanent rejection discards only its batch", async t => {
  const f = fixture(t, n => ({ status: n === 2 ? 400 : 204 }));
  const a = f.open();
  a.setVisible(true);
  await settled();
  for (let i = 0; i < 90; i++) a.record("queue.use");
  assert.equal(f.store.read().events.length, 40);
  for (let i = 0; i < 3; i++) {
    f.advance(30_000);
    a.setVisible(true);
    await settled();
  }
  assert.deepEqual(f.calls.map(p => p.json.events.length), [1,20,20]);
  assert.equal(new Set(f.calls.map(p => p.key)).size, 3);
  assert.deepEqual(f.store.read().events, []);
});

test("hiding aborts requests, UTC rollover drops old data and emits a fresh daily open", async t => {
  const f = fixture(t, () => ({ status: 503 }));
  const a = f.open();
  a.setVisible(true);
  a.setVisible(false);
  await settled();
  a.record("search.use");
  assert.ok(f.calls[0].signal.aborted);
  f.advance(day);
  a.setVisible(true);
  await settled();
  assert.deepEqual(f.calls[1].json.events.map(e => e.operation), ["app.open"]);
  assert.notEqual(f.calls[1].json.dayToken, f.calls[0].json.dayToken);
  assert.notEqual(f.calls[1].key, f.calls[0].key);
  f.advance(day);
  a.record("library.use");
  await settled();
  assert.deepEqual(f.calls[2].json.events.map(e => e.operation), ["app.open"]);
});
