// Desktop features brought to the phone app: the full player's visualizer and volume row, keyboard shortcuts once a
// hardware keyboard is used, and playlist rows' uploader, length and source link. Production code is evaluated with
// only React, DOM and app boundaries replaced; CSS rules are read from app.css.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { transformWithOxc } from 'vite';

const read = file => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
const css = read('styles/app.css');

/** The bodies of every `@media` block whose condition matches `condition`, flattened (one level of nesting). */
function mediaBlocks(condition) {
  const out = [];
  const re = /@media\s*([^{]+)\{/g;
  let m;
  while ((m = re.exec(css))) {
    let depth = 1;
    let i = re.lastIndex;
    while (depth && i < css.length) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    if (condition(m[1].trim())) out.push(css.slice(re.lastIndex, i - 1));
  }
  return out.join('\n');
}
const rulesFor = (text, selector) => text.split('\n').filter(line => line.includes(selector) && line.includes('{'));
const phone = mediaBlocks(c => c === '(max-width: 680px)');
const touch = mediaBlocks(c => c === '(hover: none) and (pointer: coarse)');

// ---------------------------------------------------------------- visualizer

const vizSource = read('components/Visualizer.tsx').replace(/^import .*;$/gm, '').replace(/^export /gm, '');
const vizCode = (await transformWithOxc(`${vizSource}\nglobalThis.Visualizer = Visualizer;`, 'visualizer.tsx')).code;

function visualizer(props, { width = 390, height = 100, dragging = false, playing = true } = {}) {
  const calls = { roundRect: [], clear: 0, painters: new Set(), woke: 0, observers: [] };
  const ctx = {
    globalAlpha: 1, fillStyle: '',
    createLinearGradient: () => ({ addColorStop() {} }),
    clearRect: () => { calls.clear++; },
    beginPath() {}, fill() {},
    roundRect: (...args) => {
      if (args[4] < 0) throw new RangeError('negative radius');
      calls.roundRect.push(args);
    },
  };
  const canvas = { clientWidth: width, clientHeight: height, width: 0, height: 0, getContext: () => ctx, closest: sel => (dragging && sel.includes('dragging') ? {} : null) };
  const effects = [];
  const refs = [];
  let refAt = 0;
  const box = vm.createContext({
    require: () => ({ jsx: (type, p) => ({ type, props: p }), jsxs: (type, p) => ({ type, props: p }) }),
    useRef: initial => (refs[refAt] ??= { current: initial }, refs[refAt++]),
    useEffect: fn => effects.push(fn),
    engine: { analyser: { frequencyBinCount: 128, getByteFrequencyData: data => data.fill(200) }, playing },
    onLiveFrame: fn => { calls.painters.add(fn); return () => calls.painters.delete(fn); },
    wakeLive: () => { calls.woke++; },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { constructor(cb) { calls.observers.push(cb); } observe() {} disconnect() {} },
    window: { devicePixelRatio: 2 },
    performance: { now: () => 1000 },
  });
  vm.runInContext(vizCode, box);
  const render = next => {
    refAt = 0;
    effects.length = 0;
    const node = box.Visualizer(next);
    // The canvas ref is the first useRef; React attaches it before effects run.
    refs[0].current = canvas;
    return node;
  };
  const node = render(props);
  effects.forEach(fn => fn());
  return {
    calls, canvas, node,
    rerender: next => render(next),
    frame: () => [...calls.painters].map(fn => fn()),
    // One visibility change, or several delivered in one callback (oldest first, as browsers queue them).
    intersect: states => calls.observers.forEach(cb => cb([states].flat().map(isIntersecting => ({ isIntersecting })))),
  };
}

test('the visualizer follows playback and draws its bars', () => {
  const v = visualizer({ bars: 48 });
  assert.equal(v.node.props.className, 'visualizer');
  assert.equal(v.calls.painters.size, 1, 'it follows playback');
  const before = v.calls.roundRect.length;
  v.frame();
  assert.ok(v.calls.roundRect.length > before, 'it draws a frame');
});

test('an inactive visualizer (its player closing) keeps its last frame and asks for no more', () => {
  const v = visualizer({ bars: 48 });
  v.frame();
  const drawn = v.calls.roundRect.length;
  const cleared = v.calls.clear;
  v.rerender({ bars: 48, active: false });
  assert.deepEqual(v.frame(), [false], 'nothing more to draw');
  assert.equal(v.calls.roundRect.length, drawn);
  assert.equal(v.calls.clear, cleared);
});

test('an active visualizer wakes the frame loop (so bars stopped part-way settle); an inactive one does not', () => {
  assert.equal(visualizer({ active: true }).calls.woke, 1);
  assert.equal(visualizer({ active: false }).calls.woke, 0);
});

test('scrolled out of view, the visualizer stops drawing, and starts again when back', () => {
  const v = visualizer({ bars: 48 });
  assert.equal(v.calls.observers.length, 1, 'it watches whether it can be seen');
  v.intersect(false);
  const drawn = v.calls.roundRect.length;
  assert.deepEqual(v.frame(), [false]);
  assert.equal(v.calls.roundRect.length, drawn);
  const woke = v.calls.woke;
  v.intersect(true);
  assert.equal(v.calls.woke, woke + 1, 'back in view, it asks for a frame');
  assert.ok(v.calls.roundRect.length > drawn, 'and draws one at once');
});

test('several visibility changes delivered together: the last one counts', () => {
  const v = visualizer({ bars: 48 });
  v.intersect([false, true]);
  const drawn = v.calls.roundRect.length;
  v.frame();
  assert.ok(v.calls.roundRect.length > drawn, 'still drawing: it ended on screen');
  v.intersect([true, false]);
  assert.deepEqual(v.frame(), [false]);
});

test('with reduced motion, bars cleared while out of view are redrawn at rest when back', () => {
  const v = visualizer({ bars: 48, reduced: true });
  v.intersect(false);
  const drawn = v.calls.roundRect.length;
  v.intersect(true);
  assert.ok(v.calls.roundRect.length > drawn);
});

test('the visualizer waits out a sheet drag without drawing', () => {
  const v = visualizer({ bars: 48 }, { dragging: true });
  const drawn = v.calls.roundRect.length;
  assert.deepEqual(v.frame(), [true], 'the loop keeps going for after the drag');
  assert.equal(v.calls.roundRect.length, drawn);
});

test('a zero-size visualizer draws nothing (no negative roundRect radius)', () => {
  for (const [width, height] of [[0, 0], [0, 100], [390, 0], [1, 100], [20, 1]]) {
    const v = visualizer({ bars: 48 }, { width, height });
    assert.doesNotThrow(() => v.frame(), `${width}x${height}`);
    if (!width || !height) assert.equal(v.calls.roundRect.length, 0);
  }
});

test('reduced motion draws the bars once, at rest, without following playback', () => {
  const v = visualizer({ bars: 48, reduced: true });
  assert.equal(v.calls.painters.size, 0);
  assert.ok(v.calls.roundRect.length > 0);
  for (const [, , , h] of v.calls.roundRect) assert.equal(h, 2, 'resting bars');
});

test('the phone player shows the visualizer behind its controls, without the backdrop, glow or scrim', () => {
  const hidden = rulesFor(phone, 'display: none').filter(line => line.includes('.full-player:not(.video-mode)'));
  assert.ok(hidden.some(line => line.includes('.fp-backdrop') && line.includes('::before') && line.includes('.fp-glow')));
  assert.ok(!hidden.some(line => line.includes('.visualizer')), 'the visualizer is no longer hidden on phones');
  const rule = rulesFor(phone, '.fp-stage > .visualizer')[0];
  assert.ok(rule, 'a phone places it in the stage');
  // In the flow, taking no room: its height is pulled back by an equal negative margin, edge to edge.
  const height = rule.match(/height: (\d+)px/)?.[1];
  assert.ok(height && rule.includes(`margin: -${height}px -24px 0`));
  assert.match(rule, /position: relative;/);
  assert.match(rule, /z-index: 0;/);
  assert.match(css, /\.fp-stage > \.fp-info, \.fp-stage > \.seek-row, \.fp-stage > \.transport, \.fp-stage > \.fp-volume, \.fp-stage > \.fp-utils \{ position: relative; z-index: 1; \}/, 'controls paint over the bars');
  assert.match(css, /^\.visualizer \{[^}]*pointer-events: none/m);
  // With a pane in place of the stage, the bars go with it.
  assert.match(css, /\.full-player\.with-queue \.fp-stage \{ display: none; \}/);
});

test('the full player draws the visualizer only while open, behind a phone\'s controls, without a phone pulse', () => {
  const source = read('components/FullPlayer.tsx');
  const vizs = source.match(/<Visualizer [^>]*\/>/g) ?? [];
  assert.equal(vizs.length, 2);
  for (const viz of vizs) {
    assert.match(viz, /reduced=\{reduced\}/);
    assert.match(viz, /active=\{!closing\}/);
  }
  assert.match(source, /\{phone \? <Visualizer reduced=\{reduced\} bars=\{48\} active=\{!closing\} \/> : null\}\n\s*<PhoneExtras /);
  assert.match(source, /\{phone \? null : <Visualizer pulseTarget=\{pulse\} reduced=\{reduced\} bars=\{72\} active=\{!closing\} \/>\}/);
  // After the controls, so its negative margin puts it behind them; before the cards, which it never reaches.
  assert.ok(source.indexOf('{phone ? <Visualizer') > source.indexOf('<div className="fp-utils">'));
});

// ---------------------------------------------------------------- volume

test('touch screens show the full player volume; phones put it on its own row', () => {
  assert.ok(!rulesFor(touch, '.volume').some(line => line.includes('display: none')), 'no touch rule hides the volume');
  assert.ok(rulesFor(phone, '.fp-utils .volume').some(line => line.includes('display: none')), 'the utils copy steps aside on phones');
  assert.match(phone, /\.full-player:not\(\.video-mode\) \.fp-stage > \.fp-volume \{ display: flex;/);
  assert.match(css, /^\.fp-volume \{ display: none; \}/m, 'larger screens keep the volume in .fp-utils');
  const source = read('components/FullPlayer.tsx');
  const transport = source.indexOf('<Transport big />\n');
  const row = source.indexOf('<div className="fp-volume"><VolumeControl ignoreVerticalSwipes /></div>');
  assert.ok(transport > 0 && row > transport && row < source.indexOf('<div className="fp-utils">', transport), 'the row sits under the transport');
});

test('the header unmute only stands in where a pane hides the volume', () => {
  assert.ok(!/\.fp-head \.touch-unmute \{ display: grid/.test(touch), 'touch screens have the volume instead');
  assert.ok(!rulesFor(phone, '.fp-head .touch-unmute').length, 'phones have the volume row instead');
  assert.match(css, /@media \(max-width: 680px\), \(max-width: 980px\) and \(hover: none\) and \(pointer: coarse\) \{\n  \.full-player\.with-queue:not\(\.video-mode\) \.fp-head \.touch-unmute \{ display: grid;/);
  assert.match(phone, /\.pb-unmute \{ display: grid;/, 'the mini player keeps its unmute');
});

test('volume is a Web Audio gain, which iOS honours (it ignores an audio element\'s volume)', () => {
  const engine = read('audio/engine.ts');
  const apply = engine.slice(engine.indexOf('  private applyVolume()'), engine.indexOf('  setTone('));
  assert.match(apply, /this\.master\.gain\.setTargetAtTime\(/);
  assert.ok(!/\.volume\s*=/.test(engine.replace(/this\.volume = volume;/, '')), 'no HTMLMediaElement.volume writes');
});

// The production sheet gesture, with only React and the DOM boundary replaced (as in test-sheet-gestures.mjs).
function sheet() {
  let now = 0;
  const effects = [];
  class Element {
    dataset = {}; offsetHeight = 800; scrollTop = 0; parentElement = null;
    properties = new Map();
    style = { setProperty: (k, v) => this.properties.set(k, v), removeProperty: k => this.properties.delete(k) };
    events = new Map();
    matches() { return false; } closest() { return null; }
    addEventListener(name, fn) { if (!this.events.has(name)) this.events.set(name, new Set()); this.events.get(name).add(fn); }
    removeEventListener(name, fn) { this.events.get(name)?.delete(fn); }
  }
  const el = new Element();
  const later = () => 0;
  const box = vm.createContext({ Element, HTMLElement: Element, document: { addEventListener() {}, removeEventListener() {} }, performance: { now: () => now }, getComputedStyle: () => ({ translate: '0px 0px', overflowY: 'visible', overflowX: 'visible' }), nativeFeedback() {}, useRef: v => ({ current: v }), useLayoutEffect: fn => effects.push(fn), useEffect: fn => effects.push(fn), requestAnimationFrame: later, cancelAnimationFrame() {}, clearTimeout() {}, window: { matchMedia: () => ({ matches: true }), setTimeout: later, requestAnimationFrame: later, cancelAnimationFrame() {} } });
  const source = read('lib/mobile.ts').replace(/^import .*;\r?$/gm, '').replace(/^export /gm, '');
  vm.runInContext(`${stripTypeScriptTypes(source)}\nglobalThis.api = { useSheetDrag };`, box);
  let dismissed = 0;
  box.api.useSheetDrag({ current: el }, () => { dismissed++; });
  effects.forEach(fn => fn());
  const emit = (type, target, x, y) => {
    now += 16;
    const e = { type, target, touches: type === 'touchend' ? [] : [{ identifier: 1, clientX: x, clientY: y }], changedTouches: [{ identifier: 1 }], cancelable: true, timeStamp: now, preventDefault() { this.prevented = true; } };
    for (const fn of el.events.get(type) || []) fn(e);
    return e;
  };
  return { el, emit, dismissed: () => dismissed };
}

test('dragging the volume slider down never pulls the sheet closed', () => {
  // A finger on the slider (role=slider, as Slider renders it) slides diagonally down and off it.
  const slider = { closest: sel => (sel.includes('[role=slider]') ? {} : null) };
  const s = sheet();
  s.emit('touchstart', slider, 100, 500);
  for (let i = 1; i <= 10; i++) assert.notEqual(s.emit('touchmove', slider, 100 + i * 12, 500 + i * 30).prevented, true);
  s.emit('touchend', slider, 220, 800);
  assert.equal(s.el.dataset.sheet, undefined);
  assert.equal(s.el.properties.get('--sheet-drag-y'), undefined);
  assert.equal(s.dismissed(), 0);
  // The same pull from the artwork still closes it.
  const art = { closest: () => null };
  s.emit('touchstart', art, 100, 300);
  for (let i = 1; i <= 10; i++) s.emit('touchmove', art, 100, 300 + i * 30);
  s.emit('touchend', art, 100, 600);
  assert.equal(s.dismissed(), 1);
  // VolumeControl's slider is the shared Slider, which renders role=slider and asks for no browser panning.
  assert.match(read('components/Slider.tsx'), /role="slider"/);
  assert.match(css, /^\.slider \{[^}]*touch-action: none/m);
  assert.match(read('components/PlayerBar.tsx'), /export function VolumeControl[\s\S]*?<Slider className="vol"/);
});

// The production Slider, with only React replaced; one render's handlers, as React keeps its refs between renders.
const sliderCode = (await transformWithOxc(`${read('components/Slider.tsx').replace(/^import .*;$/gm, '').replace(/^export /gm, '')}\nglobalThis.Slider = Slider;`, 'slider.tsx')).code;

function slider(props) {
  const inputs = [];
  const commits = [];
  const captured = [];
  const refs = [];
  const box = vm.createContext({
    require: () => ({ jsx: (type, p) => ({ type, props: p }), jsxs: (type, p) => ({ type, props: p }) }),
    useRef: initial => { const ref = { current: initial }; refs.push(ref); return ref; },
    useState: initial => [initial, () => {}],
    useEffect() {}, useLayoutEffect() {}, onLiveFrame: () => () => {},
  });
  vm.runInContext(sliderCode, box);
  const node = box.Slider({ max: 1, step: 0.01, value: 0.2, label: 'Volume', onInput: v => inputs.push(v), onCommit: v => commits.push(v), ...props });
  // The first ref is the slider's own element: 200px wide from x = 0.
  refs[0].current = { style: { setProperty() {} }, setAttribute() {}, getBoundingClientRect: () => ({ left: 0, width: 200 }) };
  const fire = (name, type, x, y, pointerType = 'touch') => node.props[name]({ type, clientX: x, clientY: y, button: 0, pointerId: 1, pointerType, currentTarget: { setPointerCapture: id => captured.push(id) } });
  return { node, inputs, commits, captured, fire };
}

test('a swipe up or down that starts on the phone volume row never jumps the volume', () => {
  const s = slider({ ignoreVerticalSwipes: true });
  s.fire('onPointerDown', 'pointerdown', 180, 10);
  assert.deepEqual(s.inputs, [], 'a touch alone changes nothing yet');
  s.fire('onPointerMove', 'pointermove', 182, 30);
  s.fire('onPointerCancel', 'pointercancel', 182, 30);
  assert.deepEqual([s.inputs, s.commits], [[], []]);
  // Once decided as vertical, later sideways moves in the same touch don't slide either.
  s.fire('onPointerDown', 'pointerdown', 180, 10);
  s.fire('onPointerMove', 'pointermove', 184, 40);
  s.fire('onPointerMove', 'pointermove', 60, 60);
  s.fire('onPointerUp', 'pointerup', 60, 60);
  assert.deepEqual([s.inputs, s.commits], [[], []]);
});

test('the phone volume row slides once a finger goes sideways, and a tap sets the volume', () => {
  const s = slider({ ignoreVerticalSwipes: true });
  s.fire('onPointerDown', 'pointerdown', 40, 10);
  // Held from the start: moving a touch's capture mid-gesture fired a lostpointercapture that ended the slide.
  assert.deepEqual(s.captured, [1]);
  s.fire('onPointerMove', 'pointermove', 50, 12);
  s.fire('onPointerMove', 'pointermove', 100, 14);
  s.fire('onPointerUp', 'pointerup', 100, 14);
  assert.deepEqual(s.inputs, [0.25, 0.5]);
  assert.deepEqual(s.commits, [0.5]);
  const t = slider({ ignoreVerticalSwipes: true });
  t.fire('onPointerDown', 'pointerdown', 150, 10);
  t.fire('onPointerMove', 'pointermove', 152, 12);
  t.fire('onPointerUp', 'pointerup', 152, 12);
  assert.deepEqual([t.inputs, t.commits], [[0.75], [0.75]]);
});

test('other sliders, and a mouse on the volume row, still respond at once', () => {
  const seek = slider({});
  seek.fire('onPointerDown', 'pointerdown', 100, 10);
  assert.deepEqual(seek.inputs, [0.5]);
  const mouse = slider({ ignoreVerticalSwipes: true });
  mouse.fire('onPointerDown', 'pointerdown', 100, 10, 'mouse');
  assert.deepEqual(mouse.inputs, [0.5]);
  // The slider keeps every touch (no browser panning, which cancelled slightly diagonal drags).
  assert.ok(!/\.slider\[[^\]]*\] \{[^}]*touch-action/.test(css));
  assert.match(read('components/FullPlayer.tsx'), /<div className="fp-volume"><VolumeControl ignoreVerticalSwipes \/><\/div>/);
  assert.match(read('components/PlayerBar.tsx'), /<Slider className="vol"[^>]*ignoreVerticalSwipes=\{ignoreVerticalSwipes\} \/>/);
});

// ---------------------------------------------------------------- keyboard shortcuts

function keyboardModule() {
  const listeners = [];
  const document = { addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }), removeEventListener: (type, fn) => { const i = listeners.findIndex(l => l.type === type && l.fn === fn); if (i >= 0) listeners.splice(i, 1); } };
  const source = read('lib/keyboard.ts').replace(/^import .*;$/gm, '').replace(/^export /gm, '');
  const box = vm.createContext({ document, useSyncExternalStore: (subscribe, get) => ({ subscribe, value: get() }), window: { matchMedia: () => ({ matches: true }) } });
  vm.runInContext(`${stripTypeScriptTypes(source)}\nglobalThis.api = { hardwareKeyboardSeen, useHardwareKeyboard, shortcutsUsable };`, box);
  const press = (target, extra = {}) => { for (const l of [...listeners]) if (l.type === 'keydown') l.fn({ target, key: 'a', ...extra }); };
  return { api: box.api, listeners, press };
}

test('a key typed into a field is not a hardware keyboard; one pressed anywhere else is', () => {
  const k = keyboardModule();
  assert.ok(k.listeners.some(l => l.type === 'keydown' && l.capture === true), 'listens before the shortcuts handler');
  assert.equal(k.api.hardwareKeyboardSeen(), false);
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) k.press({ tagName });
  k.press({ tagName: 'DIV', isContentEditable: true });
  k.press({ tagName: 'BODY' }, { isComposing: true });
  k.press({ tagName: 'BODY' }, { key: 'Unidentified' });
  assert.equal(k.api.hardwareKeyboardSeen(), false);
  const hook = k.api.useHardwareKeyboard();
  let told = 0;
  hook.subscribe(() => { told++; });
  k.press({ tagName: 'BUTTON' });
  assert.equal(k.api.hardwareKeyboardSeen(), true);
  assert.equal(told, 1, 'open menus and dialogs re-render');
  assert.ok(!k.listeners.some(l => l.type === 'keydown'), 'it stops listening once it knows');
});

test('shortcuts are offered off touch screens, and on touch screens once a keyboard is seen', () => {
  const { api } = keyboardModule();
  assert.equal(api.shortcutsUsable(false, false), true);
  assert.equal(api.shortcutsUsable(true, false), false);
  assert.equal(api.shortcutsUsable(true, true), true);
});

test('the profile menu item and the Settings tab follow a hardware keyboard', () => {
  const top = read('components/TopBar.tsx');
  assert.match(top, /\.\.\.\(!shortcutsUsable\(\) \? \[\] : \[\{ label: "Keyboard shortcuts"/);
  assert.ok(!top.includes('"(hover: none) and (pointer: coarse)").matches ? [] : [{ label: "Keyboard shortcuts"'));
  const settings = read('components/modals/SettingsModal.tsx');
  assert.match(settings, /const keyboard = useHardwareKeyboard\(\);\n  const noShortcuts = !shortcutsUsable\(touch, keyboard\);/);
  assert.match(settings, /const shownTabs = noShortcuts \?/);
  // The shortcuts themselves have no touch-screen switch.
  const app = read('App.tsx');
  const shortcuts = app.slice(app.indexOf('function useShortcuts()'), app.indexOf('function useFileDrop()'));
  assert.ok(shortcuts.length > 100 && !/coarse|hover: none|touch/i.test(shortcuts));
});

// ---------------------------------------------------------------- internet search rows

test('a phone playlist row keeps the uploader and puts the length on its muted line', () => {
  const rows = phone.slice(phone.indexOf('.playlist-row {'), phone.indexOf('.playlist-row {') + 1200);
  const hidden = rulesFor(rows, 'display: none').join('\n');
  assert.match(hidden, /\.pl-time, \.pl-link \{ display: none; \}/);
  assert.ok(!hidden.includes('.pl-upload-by'), 'the uploader stays');
  assert.match(rows, /\.pl-sub-time \{ display: block; \}/);
  assert.match(rows, /\.pl-sub-text \+ \.pl-sub-time::before \{ content: "·";/);
  assert.match(css, /^\.pl-sub-time \{ display: none; flex: none;/m, 'desktop keeps its length column');
  assert.match(css, /^\.pl-sub-text \{ min-width: 0; overflow: hidden; text-overflow: ellipsis; \}/m);
  assert.match(css, /^\.t-sub \{[^}]*white-space: nowrap; overflow: hidden;/m);
  assert.match(css, /^\.pl-upload-by \{[^}]*text-overflow: ellipsis;/m);
  // No new desktop column: the grid on phones is still check, art and text.
  assert.match(rows, /grid-template-columns: 22px 44px minmax\(0, 1fr\);/);
  const source = read('components/ExternalSearch.tsx');
  assert.match(source, /<span className="pl-sub-text">\{artist\}\{meta\.album \? ` · \$\{meta\.album\}` : ""\}<\/span>/);
  assert.match(source, /<span className="pl-sub-time">\{formatTime\(meta\.durationSeconds\)\}<\/span>/);
});

test('holding a playlist row opens its menu, whose Copy link reaches the source', async () => {
  const source = read('components/ExternalSearch.tsx');
  assert.match(source, /const longPress = useLongPress\(onMenu, "\.pl-check, input"\);/);
  assert.match(source, /className=\{`playlist-row[^`]*`\} onContextMenu=\{onMenu\} \{\.\.\.longPress\}>/);
  // The production search-result menu, given the held row rather than a right-click.
  const menus = read('lib/menus.ts');
  const slice = (from, to) => menus.slice(menus.indexOf(from), menus.indexOf(to, menus.indexOf(from)));
  const code = stripTypeScriptTypes([
    slice('export function menuPosition', 'function playlistSubmenu'),
    slice('function linkItems', '/** Like or unlike'),
    slice('export function openSearchResultMenu', 'export function openPlaylistMenu'),
  ].join('\n').replace(/^export /gm, ''));
  class HTMLElement { getBoundingClientRect() { return { left: 12, bottom: 300 }; } }
  const opened = [];
  const copied = [];
  const box = vm.createContext({ HTMLElement, openMenu: m => opened.push(m), copyLink: url => copied.push(url), grouped: (...groups) => groups.flat() });
  vm.runInContext(`${code}\nglobalThis.open = openSearchResultMenu;`, box);
  box.open(new HTMLElement(), 'Song', 'Artist', { source: 'https://youtube.com/watch?v=x' });
  assert.equal(opened.length, 1);
  assert.deepEqual({ x: opened[0].x, y: opened[0].y }, { x: 12, y: 306 });
  const copy = opened[0].items.find(i => i.label === 'Copy link');
  assert.ok(copy);
  copy.run();
  assert.deepEqual(copied, ['https://youtube.com/watch?v=x']);
  // A right-click still has its browser menu prevented.
  const click = { clientX: 5, clientY: 6, preventDefault() { this.prevented = true; } };
  box.open(click, 'Song', 'Artist', { source: 'https://youtube.com/watch?v=x' });
  assert.equal(click.prevented, true);
});
