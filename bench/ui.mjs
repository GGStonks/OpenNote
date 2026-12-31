/**
 * UI performance on a slow device, in headless Chromium (Playwright's build).
 *
 * Seeds a note of real handwriting (bench/recordings) over several pages, opens it on an iPad Air
 * sized screen (820x1180 @2x) with the CPU slowed down (default 4x, a mid-range tablet), then:
 *
 *   pen     replays recorded pen strokes as real input (CDP pen events, 240 Hz like the Pencil)
 *           on the page in view, and reports frame times and input lag: from a pen event to the
 *           frame that showed it
 *   scroll  scrolls through the note with the mouse wheel, and reports frame times
 *   swipe   one finger flicks the note up and down (the app's own finger scrolling and momentum)
 *   pinch   two fingers zoom in and out (including the repaint at the new zoom when they lift)
 *   lasso   selects a block of handwriting with the lasso and drags it around
 *   pages   drags a page in the page manager
 *
 * For the finger scenarios the lag is from a pointer event to the next frame.
 * --only pen,scroll,swipe,pinch,lasso,pages runs some of them (default: all).
 *
 * Run: npm run build && node bench/ui.mjs [--cpu 4] [--pages 8] [--headed]
 * Needs playwright-core (/home/ds/AI/camofox-browser/node_modules) and Playwright's Chromium.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** BENCH_ROOT: another checkout (built) measured with this bench, to compare a change with a release. */
const ROOT = process.env.BENCH_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const CPU = Number(arg('cpu', 4));
const PAGES = Number(arg('pages', 8));
const HEADED = process.argv.includes('--headed');
/** Also prints where the main thread's time went (CPU profile, self time by function). */
const PROFILE = process.argv.includes('--profile');
/** Prints the main thread's time by trace event for the warm scroll (rendering work JS profiles miss). */
const TRACE = process.argv.includes('--trace');
// A port of its own: runs that only check what is drawn or stored can go side by side (those that
// measure time go alone).
const PORT = await new Promise((done) => {
  const s = createServer().listen(0, () => {
    const { port } = s.address();
    s.close(() => done(port));
  });
});
/** The stand-in shell's library, with the text engine as in the apps (scripts/build-rust.sh). */
const buildShell = () => execFileSync('cargo', ['build', '--release', '-q', '-p', 'opennote_native', '--bin', 'opennote_native_cli', '--features', 'text'], { cwd: ROOT, stdio: 'inherit' });

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? '/home/ds/AI/camofox-browser/node_modules/playwright-core');
const pwDir = join(homedir(), '.cache/ms-playwright');
const chromeDir = readdirSync(pwDir).filter((d) => /^chromium-\d+$/.test(d)).sort().pop();
const executablePath = join(pwDir, chromeDir, 'chrome-linux64/chrome');

// The cast (crates/remote) of what the native canvas shows now, in a browser window as large as the
// device's screen, against the canvas's own picture: twice, stopped in between (until 3.2.2 the
// second cast of a run, begun at the same place, sent no camera: a blank PC), pictures (PDF pages,
// text, formulas) included. True when both are the canvas's.
async function castMatches(name, rust, framed, meta, W, H) {
  let ok = true;
  for (const round of ['first', 'again']) {
    const ms = meta(await rust('mirrorStart', framed({ port: 38600 + (process.pid % 300) })));
    const c = await browser.newContext({ viewport: { width: W / 2, height: H / 2 }, deviceScaleFactor: 2 });
    const v = await c.newPage();
    const errors = [];
    v.on('pageerror', (e) => errors.push(e.message));
    await v.goto(`http://127.0.0.1:${ms.port}/?pin=${ms.pin}`, { timeout: 5000 });
    await v.click('#btn-fit');
    await sleep(3000);
    await v.addStyleTag({ content: '#hud { display: none !important; }' });
    await sleep(200);
    const png = (await v.screenshot()).toString('base64');
    if (arg('shots')) writeFileSync(join(arg('shots'), `cast-${name}-${round}.png`), Buffer.from(png, 'base64'));
    const snap = await rust('canvasSnapshot', framed({}));
    const px = Buffer.from(snap.subarray(4 + snap.readUInt32LE(0))).toString('base64');
    const r = await v.evaluate(async ([png, px, w, h]) => {
      const im = new Image();
      im.src = `data:image/png;base64,${png}`;
      await im.decode();
      const cv = document.createElement('canvas');
      cv.width = w;
      cv.height = h;
      const g = cv.getContext('2d');
      g.drawImage(im, 0, 0, w, h);
      const A = g.getImageData(0, 0, w, h).data, bin = atob(px);
      let mad = 0, inkA = 0, inkB = 0;
      for (let i = 0; i < bin.length; i += 4) {
        const b = [bin.charCodeAt(i), bin.charCodeAt(i + 1), bin.charCodeAt(i + 2)];
        mad += (Math.abs(A[i] - b[0]) + Math.abs(A[i + 1] - b[1]) + Math.abs(A[i + 2] - b[2])) / 3;
        if (765 - A[i] - A[i + 1] - A[i + 2] > 96) inkA++;
        if (765 - b[0] - b[1] - b[2] > 96) inkB++;
      }
      return { pct: (100 * mad) / (bin.length / 4) / 255, inkA, inkB };
    }, [png, px, W, H]);
    const good = !errors.length && r.pct < 2 && r.inkA > 0.8 * r.inkB && r.inkA < 1.25 * r.inkB;
    ok &&= good;
    console.log(`${name} cast ${round}: ${r.pct.toFixed(2)}% from the canvas, dark px PC ${r.inkA} canvas ${r.inkB}${errors.length ? ` ${errors[0]}` : ''}${good ? '  ok' : '  FAIL'}`);
    await c.close();
    await rust('mirrorStop', framed({}));
  }
  return ok;
}

// ---------------------------------------------------------------------------------- the note
const recDir = join(ROOT, 'bench/recordings');
const recorded = readdirSync(recDir)
  .filter((f) => f.endsWith('.json'))
  .flatMap((f) => JSON.parse(readFileSync(join(recDir, f), 'utf8')).strokes)
  .filter((s) => s.tool === 'pen' && s.samples.length > 3);

const PAGE_W = 816, PAGE_H = 1056;
function seedNote() {
  // Each page is filled with recorded strokes laid out in lines of handwriting.
  const strokes = [];
  let n = 0;
  for (let page = 0; page < PAGES; page++) {
    for (let line = 0; line < 22; line++) {
      let x = 90;
      while (x < PAGE_W - 120) {
        const s = recorded[n++ % recorded.length];
        const xs = s.samples.map((p) => p[0]), ys = s.samples.map((p) => p[1]);
        const minX = Math.min(...xs), minY = Math.min(...ys), w = Math.max(...xs) - minX, h = Math.max(...ys) - minY;
        const k = Math.min(1, 26 / Math.max(1, h), 60 / Math.max(1, w));
        const ox = x, oy = page * PAGE_H + 90 + line * 40;
        strokes.push({
          id: `stroke_${n}_${page}`,
          tool: 'pen', color: '#111827', width: s.width || 1.6, opacity: 1, penStyle: s.penStyle || 'fountain',
          createdAt: 1700000000000 + strokes.length,
          points: s.samples.map((p) => ({ x: ox + (p[0] - minX) * k, y: oy + (p[1] - minY) * k, pressure: p[3] || 0.5, t: p[2] })),
        });
        x += w * k + 14;
      }
    }
  }
  const now = Date.now();
  // --latex: a converted formula on the first page, made halfway through the writing (the ink is
  // then two layers, under and over the formula, as after a LaTeX conversion).
  const latexBlocks = process.argv.includes('--latex')
    ? [process.env.BENCH_LATEX_BIG
        ? { id: 'latex_bench', x: 60, y: 200, width: 640, height: 400, scale: 2.2, latexCode: 'Sia $f(x) = \\int_0^x e^{-t^2}\\,dt$ la funzione degli errori. Allora per ogni $x > 0$ vale la stima seguente, che si dimostra integrando per parti due volte e confrontando i termini:\n\n$$\\sum_{n=0}^{\\infty} \\frac{(-1)^n x^{2n+1}}{n!\\,(2n+1)} = f(x)$$\n\nIn particolare la serie converge uniformemente sui compatti e la funzione è analitica ovunque.', createdAt: 1700000000000 + Math.floor(strokes.length / 2) }
        : { id: 'latex_bench', x: 120, y: 300, width: 300, height: 60, latexCode: '\\int_0^1 x^2\\,dx = \\frac{1}{3}', createdAt: 1700000000000 + Math.floor(strokes.length / 2) }]
    : [];
  return {
    id: 'doc_bench', title: 'Bench note', createdAt: now, updatedAt: now, paperStyle: 'ruled', paperColor: 'white', schemaVersion: 3,
    pages: [{ id: 'page_bench', pageNumber: 1, strokes, latexBlocks, textBlocks: [], imageBlocks: [] }],
  };
}

// ---------------------------------------------------------------------------------- stats
const pct = (v, q) => (v.length ? v.slice().sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * q))] : NaN);
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
function frameStats(label, frames) {
  const d = frames.slice(1).map((t, i) => t - frames[i]);
  const long = d.filter((x) => x > 25).length;
  console.log(`${label.padEnd(8)} frames ${String(d.length).padStart(4)}  fps ${f1(1000 / (d.reduce((a, b) => a + b, 0) / Math.max(1, d.length)))}  frame p50 ${f1(pct(d, 0.5))} p95 ${f1(pct(d, 0.95))} max ${f1(Math.max(...d))} ms  >25ms: ${long}`);
}

// ---------------------------------------------------------------------------------- run
const server = spawn(process.execPath, [join(ROOT, 'node_modules/vite/bin/vite.js'), 'preview', '--port', String(PORT), '--strictPort'], { cwd: ROOT, stdio: 'ignore' });
const cleanup = () => server.kill();
process.on('exit', cleanup);
await new Promise((r) => setTimeout(r, 1500));

// BENCH_GPU=1: WebGL on this PC's GPU (ANGLE over Vulkan) instead of the software renderer.
const gpuArgs = process.env.BENCH_GPU ? (process.env.BENCH_GPU_ARGS ?? '--use-angle=vulkan --enable-features=Vulkan').split(' ') : [];
const browser = await chromium.launch({ executablePath, headless: !HEADED, args: ['--enable-gpu-rasterization', '--ignore-gpu-blocklist', ...gpuArgs] });
// --dpr: the screen's density (2 = iPad; Android tablets are often 2.6-3.5).
// --landscape: an iPad held sideways (the page fits the width at about 140%).
const LANDSCAPE = process.argv.includes('--landscape');
// --width: the window's width in CSS px (a note view of another width lands on another fit zoom).
const ctx = await browser.newContext({ viewport: LANDSCAPE ? { width: Number(arg('width', 1180)), height: 820 } : { width: Number(arg('width', 820)), height: 1180 }, deviceScaleFactor: Number(arg('dpr', 2)), hasTouch: true });
// --native: as in the apps, a native ink bridge is present (a stand-in that only takes the messages),
// so the page leaves the live stroke to it (nativeInk.ts).
if (process.argv.includes('--native')) await ctx.addInitScript(() => { window.__inkMsgs = []; window.OpenNoteInk = { post(m) { if (m[0] === 'd') { (window.__inkDs ??= []).push(m); } if (m[0] === 'd') { window.__inkD = (window.__inkD ?? 0) + 1; window.__inkDLen = Math.max(window.__inkDLen ?? 0, m.length); } if (m[0] === 'l' || m[0] === 'f') (window.__inkLs ??= []).push(m); if (m[0] === 'b' || m[0] === 'e' || m[0] === 'c') window.__inkMsgs.push(m.split(',')[0] + (m[0] === 'b' ? ':' + m.split(',')[10] : m[0] === 'e' ? ':' + (m.split(',')[1] ?? '') : '')); } }; });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.error('page error:', e.message));
if (process.env.BENCH_CONSOLE) page.on('console', (m) => console.log('console:', m.text()));
// BENCH_VECTOR=off: the finished ink as bitmaps (page canvases, SharpInk) instead of vectors (vectorInk.ts).
if (process.env.BENCH_VECTOR === 'off') await page.addInitScript(() => localStorage.setItem('opennote_vector_ink', 'off'));
// BENCH_NO_GL=1: pinches without the GPU ink (the bitmaps), to compare.
if (process.env.BENCH_NO_GL) await page.addInitScript(() => localStorage.setItem('opennote_gl', 'off'));
const url = `http://localhost:${PORT}/`;
await page.goto(url);
/** Puts the note in the app's storage; `packed`: its strokes as the app itself stores them (db.ts). */
const seed = (packed = false) => page.evaluate(async ([note, packed]) => {
  if (packed) for (const p of note.pages) p.strokes = p.strokes.map(({ points, ...s }) => ({ ...s, pts: new Float64Array(points.flatMap((q) => [q.x, q.y, q.pressure, q.t ?? NaN, q.alt ?? NaN, q.az ?? NaN])) }));
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open('OpenNote_Database');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  await new Promise((res, rej) => {
    const tx = db.transaction('notes', 'readwrite');
    tx.objectStore('notes').put(note);
    tx.oncomplete = res;
    tx.onerror = () => rej(tx.error);
  });
  db.close();
}, [seedNote(), packed]);
await seed();
await page.reload();
await page.getByText('Bench note').first().click();
await page.waitForTimeout(2500);
// --css "<rules>": extra CSS for experiments (e.g. hiding a kind of element to see what it costs).
if (arg('css')) await page.addStyleTag({ content: arg('css') });

const cdp = await ctx.newCDPSession(page);
await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });

// Frame clock and input lag, measured in the page (installed again after each reopen).
const instrument = () => page.evaluate(() => {
  const w = window;
  w.__bench = { frames: [], moves: [], lags: [], on: false };
  const loop = (t) => {
    if (w.__bench.on) w.__bench.frames.push(t);
    const now = performance.now();
    for (const at of w.__bench.moves) w.__bench.lags.push(now - at);
    w.__bench.moves = [];
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  window.addEventListener('pointermove', (e) => w.__bench.on && w.__bench.moves.push(e.timeStamp), true);
});
await instrument();
async function profiled(label, run) {
  if (!PROFILE) return run();
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
  await cdp.send('Profiler.start');
  const out = await run();
  const { profile } = await cdp.send('Profiler.stop');
  const dt = profile.timeDeltas;
  const self = new Map();
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  profile.samples.forEach((id, i) => {
    const n = byId.get(id).callFrame;
    const key = `${n.functionName || '(anon)'} ${n.url.split('/').pop()}:${n.lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + (dt[i] ?? 0) / 1000);
  });
  const total = [...self.values()].reduce((a, b) => a + b, 0);
  console.log(`  ${label} profile (self ms, of ${total.toFixed(0)}):`);
  [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 18).forEach(([k, v]) => console.log(`    ${v.toFixed(0).padStart(7)}  ${k}`));
  // --callers <name>: the stacks a function's time came from.
  if (arg('callers')) {
    const parent = new Map(profile.nodes.flatMap((n) => (n.children ?? []).map((c) => [c, n.id]))), stacks = new Map();
    profile.samples.forEach((id, i) => {
      const names = [];
      for (let k = id; k !== undefined; k = parent.get(k)) names.push(byId.get(k).callFrame.functionName || '(anon)');
      const at = names.lastIndexOf(arg('callers'));
      if (at >= 0) { const key = names.slice(at, at + 9).join(' < '); stacks.set(key, (stacks.get(key) ?? 0) + (dt[i] ?? 0) / 1000); }
    });
    [...stacks].sort((a, b) => b[1] - a[1]).slice(0, 5).forEach(([k, v]) => console.log(`    ${v.toFixed(0).padStart(7)}  ${k}`));
  }
  return out;
}
async function traced(label, run) {
  if (!TRACE) return run();
  await browser.startTracing(page, { categories: (arg('cats') ?? 'devtools.timeline,disabled-by-default-devtools.timeline').split(',') });
  const out = await run();
  const { traceEvents } = JSON.parse((await browser.stopTracing()).toString());
  const main = traceEvents.find((e) => e.name === 'thread_name' && e.args?.name === 'CrRendererMain');
  const by = new Map(), longest = new Map();
  for (const e of traceEvents) {
    if (e.ph !== 'X' || !e.dur || (main && (e.pid !== main.pid || e.tid !== main.tid))) continue;
    by.set(e.name, (by.get(e.name) ?? 0) + e.dur / 1000);
    longest.set(e.name, Math.max(longest.get(e.name) ?? 0, e.dur / 1000));
  }
  // What the long tasks (> 30 ms) were made of.
  const mainEv = traceEvents.filter((e) => e.ph === 'X' && e.dur && main && e.pid === main.pid && e.tid === main.tid);
  const longTasks = mainEv.filter((e) => e.name === 'RunTask' && e.dur > 30000);
  const inLong = new Map();
  for (const t of longTasks) {
    for (const e of mainEv) {
      if (e === t || e.ts < t.ts || e.ts + e.dur > t.ts + t.dur) continue;
      const d = e.args?.data ?? {};
      const k = e.name + (d.functionName !== undefined ? ` ${d.functionName || '(anon)'} ${(d.url ?? '').split('/').pop()}:${d.lineNumber ?? ''}` : d.type ? ` ${d.type}` : '');
      inLong.set(k, (inLong.get(k) ?? 0) + e.dur / 1000);
    }
  }
  console.log(`  ${label}: ${longTasks.length} tasks > 30 ms, made of:`);
  [...inLong.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).forEach(([k, v]) => console.log(`    ${v.toFixed(0).padStart(7)}  ${k}`));
  console.log(`  ${label} main thread by event (total / longest ms):`);
  [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).forEach(([k, v]) => console.log(`    ${v.toFixed(0).padStart(7)} ${longest.get(k).toFixed(0).padStart(6)}  ${k}`));
  return out;
}
/** --count: draw calls and resizes per canvas size during each scenario (which canvases do work). */
const COUNT = process.argv.includes('--count');
const start = async () => {
  if (COUNT) await page.evaluate(() => {
    window.__draws = new Map();
    if (window.__countInstalled) return;
    window.__countInstalled = true;
    const P = CanvasRenderingContext2D.prototype;
    for (const m of ['fill', 'stroke', 'clearRect', 'drawImage']) {
      const orig = P[m];
      P[m] = function (...a) {
        const k = `${m} ${this.canvas.width}x${this.canvas.height}`;
        window.__draws.set(k, (window.__draws.get(k) ?? 0) + 1);
        return orig.apply(this, a);
      };
    }
    const w = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width');
    Object.defineProperty(HTMLCanvasElement.prototype, 'width', { get: w.get, set(v) { window.__draws.set(`resize ${v}`, (window.__draws.get(`resize ${v}`) ?? 0) + 1); w.set.call(this, v); } });
  });
  await page.evaluate(() => Object.assign(window.__bench, { frames: [], moves: [], lags: [], on: true }));
};
const stop = async () => {
  if (COUNT) console.log('  canvases:', await page.evaluate(() => JSON.stringify([...window.__draws.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10))));
  return page.evaluate(() => { window.__bench.on = false; return { frames: window.__bench.frames, lags: window.__bench.lags }; });
};

const mouse = (type, x, y, force = 0.5) =>
  cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force });

console.log(`CPU ${CPU}x slower, ${PAGES} pages, ${recorded.length} recorded strokes`);
const ONLY = new Set((arg('only', 'pen,scroll,swipe,pinch,lasso,pages')).split(','));

/** Back to a freshly opened note (each scenario starts from the same state). */
async function reopen() {
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await page.getByText('Bench note').first().click();
  await page.waitForTimeout(2500);
  await instrument();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
}
const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Moves fingers from `a` to `b` (arrays of [x, y]) in `ms`, one event per 8 ms. */
async function fingers(a, b, ms, end = true) {
  await touch('touchStart', a);
  const n = Math.max(1, Math.round(ms / 8));
  for (let i = 1; i <= n; i++) {
    await touch('touchMove', a.map(([x, y], k) => [x + ((b[k][0] - x) * i) / n, y + ((b[k][1] - y) * i) / n]));
    await sleep(8);
  }
  if (end) await touch('touchEnd', []);
}
async function report(label, run) {
  await start();
  const t = Date.now();
  await traced(label, () => profiled(label, run));
  const r = await stop();
  frameStats(label, r.frames);
  if (r.lags.length) console.log(`${label.padEnd(8)} input lag p50 ${f1(pct(r.lags, 0.5))} p95 ${f1(pct(r.lags, 0.95))} max ${f1(Math.max(...r.lags))} ms, ${((Date.now() - t) / 1000).toFixed(1)} s`);
}

if (ONLY.has('swipe')) {
  await reopen();
  await report('swipe', async () => {
    const top = () => page.evaluate(() => Math.round([...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 500 && getComputedStyle(d).overflow === 'auto')?.scrollTop ?? -1));
    const t0 = await top();
    for (let i = 0; i < 3; i++) {
      await fingers([[410, 900]], [[410, 400]], 160);
      await sleep(900);
    }
    console.log(`swipe    scrolled ${t0} -> ${await top()} px after three flicks`);
    for (let i = 0; i < 3; i++) {
      await fingers([[410, 400]], [[410, 900]], 160);
      await sleep(900);
    }
  });
}
// --only pinchsplit: frames while two fingers move, separately from the second after they lift
// (the note's ink prepared first, so first-use costs are left out).
if (ONLY.has('pinchsplit')) {
  await reopen();
  await sleep(8000);
  const deltas = { moving: [], after: [] };
  const phase = async (name, run) => {
    await start();
    await run();
    const f = (await stop()).frames;
    for (let j = 1; j < f.length; j++) deltas[name].push(f[j] - f[j - 1]);
  };
  for (let i = 0; i < 2; i++) {
    for (const [a, b] of [[[[360, 600], [460, 600]], [[210, 600], [610, 600]]], [[[210, 600], [610, 600]], [[360, 600], [460, 600]]]]) {
      await phase('moving', () => traced('pinch moving', () => fingers(a, b, 600, false)));
      await phase('after', async () => {
        await touch('touchEnd', []);
        await sleep(1000);
      });
    }
  }
  for (const [k, d] of Object.entries(deltas)) {
    console.log(`${('pinch ' + k).padEnd(13)} frames ${d.length}  frame p50 ${f1(pct(d, 0.5))} p95 ${f1(pct(d, 0.95))} max ${f1(Math.max(...d))} ms  >25ms: ${d.filter((x) => x > 25).length}`);
  }
}
if (ONLY.has('pinch')) {
  await reopen();
  await report('pinch', async () => {
    for (let i = 0; i < 2; i++) {
      await fingers([[360, 600], [460, 600]], [[210, 600], [610, 600]], 400);
      await sleep(1200);
      if (arg('shots') && i === 0) await page.screenshot({ path: join(arg('shots'), 'zoomed.png') });
      await fingers([[210, 600], [610, 600]], [[360, 600], [460, 600]], 400);
      await sleep(1200);
    }
  });
}
// Not in the default run: --only zoomshots --shots <dir> saves close-ups of the ink while two
// fingers zoom (still down) and after they lift, at a medium and a high zoom.
if (ONLY.has('zoomshots') && arg('shots')) {
  for (const [name, spread] of [['low', 92], ['mid', 230], ['high', 420]]) {
    await reopen();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await fingers([[410 - 50, 600], [410 + 50, 600]], [[410 - spread, 600], [410 + spread, 600]], 500, false);
    await sleep(300);
    await page.screenshot({ path: join(arg('shots'), `zoom-${name}-pinching.png`), clip: { x: 260, y: 480, width: 300, height: 240 } });
    // The same moment with the sharp ink switched off (the stretched tiles): the ink must be in the same place.
    await page.evaluate(() => document.querySelectorAll('[data-sharp-ink]').forEach((el) => { el.setAttribute('data-bench-off', ''); el.removeAttribute('data-sharp-ink'); el.querySelectorAll(':scope > canvas[style*="z-index: 6"]').forEach((c) => (c.style.visibility = 'hidden')); }));
    await page.screenshot({ path: join(arg('shots'), `zoom-${name}-pinching-tiles.png`), clip: { x: 260, y: 480, width: 300, height: 240 } });
    await page.evaluate(() => document.querySelectorAll('[data-bench-off]').forEach((el) => { el.removeAttribute('data-bench-off'); el.setAttribute('data-sharp-ink', ''); el.querySelectorAll(':scope > canvas[style*="z-index: 6"]').forEach((c) => (c.style.visibility = '')); }));
    await touch('touchEnd', []);
    // Right after the fingers lift: the ink must never be missing (the tiles keep their picture
    // while they repaint at the new zoom).
    let waited = 0;
    for (const at of [30, 150, 500, 1500]) {
      await sleep(at - waited);
      waited = at;
      await page.screenshot({ path: join(arg('shots'), `zoom-${name}-after-${at}.png`), clip: { x: 260, y: 480, width: 300, height: 240 } });
    }
    await page.screenshot({ path: join(arg('shots'), `zoom-${name}-after.png`), clip: { x: 260, y: 480, width: 300, height: 240 } });
    console.log(`zoomshots ${name}: zoom ${await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1])}%`);
  }
}
// Not in the default run: --only pinchwork: the main thread's work while two fingers zoom and move
// (layouts, style recalculations, script time), from Chrome's performance counters.
if (ONLY.has('pinchwork')) {
  await reopen();
  await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  const a = await metrics();
  await fingers([[360, 640], [460, 640]], [[420, 420], [760, 520]], 1000, false);
  const b = await metrics();
  await touch('touchEnd', []);
  await sleep(500);
  const d = (k) => b[k] - a[k];
  console.log(`pinchwork layouts ${d('LayoutCount')}  style recalcs ${d('RecalcStyleCount')}  layout ${(d('LayoutDuration') * 1000).toFixed(0)} ms  style ${(d('RecalcStyleDuration') * 1000).toFixed(0)} ms  script ${(d('ScriptDuration') * 1000).toFixed(0)} ms  (1 s gesture, ${CPU}x slower CPU)`);
}
// Not in the default run: --only zpinch: two fingers zooming in and out from an already zoomed-in
// page (its sharp tiles painted): frames, and the ink canvases on screen in the middle of the pinch
// (only one set of them should be composited while they cover the view).
if (ONLY.has('zpinch')) {
  await reopen();
  await fingers([[360, 600], [460, 600]], [[210, 600], [610, 600]], 400);
  await sleep(2500);
  const shown = () => page.evaluate(() => [...document.querySelectorAll('canvas')].filter((c) => c.width * c.height > 1 && c.checkVisibility({ visibilityProperty: true }) && c.getBoundingClientRect().bottom > 0 && c.getBoundingClientRect().top < innerHeight).length);
  const before = await shown();
  let midIn = 0, midOut = 0;
  await report('zpinch', async () => {
    for (let i = 0; i < 2; i++) {
      await fingers([[360, 600], [460, 600]], [[300, 600], [520, 600]], 300, false);
      midIn = await shown();
      await touch('touchEnd', []);
      await sleep(1500);
      await fingers([[300, 600], [520, 600]], [[360, 600], [460, 600]], 300, false);
      midOut = await shown();
      await touch('touchEnd', []);
      await sleep(1500);
    }
  });
  console.log(`zpinch   canvases on screen: resting ${before}, zooming in ${midIn}, zooming out ${midOut}`);
  console.log(`zpinch   frame rate measured: ${await page.evaluate(() => JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs.filter((c) => c.kind === 'frame-rate').map((c) => c.hz).join(', ') || 'none')} Hz`);
  console.log(`zpinch   GPU ink pieces: ${await page.evaluate(() => window.__opennoteGlInk?.shared()?.pieces ?? 'none')}`);
  const logged = await page.evaluate(() => JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs.filter((c) => c.kind === 'pinch').slice(-2));
  for (const c of logged ?? []) console.log(`zpinch   crash log: ${JSON.stringify(c)}`);
}
// --only glwrite: a stroke written, then two fingers zoom 150 ms later, three times: each pinch
// must be drawn by the GPU (crash log 'pinch' gl) with the new stroke added, not rebuilt.
if (ONLY.has('glwrite')) {
  await reopen();
  await page.waitForFunction(() => (window.__opennoteGlInk?.shared()?.pieces ?? 0) > 0, null, { timeout: 120000, polling: 100 }).catch(() => null);
  const pieces = () => page.evaluate(() => window.__opennoteGlInk?.shared()?.pieces ?? 0);
  const p0 = await pieces();
  for (let r = 0; r < 3; r++) {
    const y = 420 + r * 60;
    await mouse('mouseMoved', 200, y, 0);
    await mouse('mousePressed', 200, y);
    for (let i = 1; i <= 24; i++) {
      await mouse('mouseMoved', 200 + i * 9, y + Math.sin(i / 3) * 14);
      await sleep(8);
    }
    await mouse('mouseReleased', 416, y, 0);
    await sleep(150);
    const last = r === 2 && arg('shots');
    await fingers([[360, 640], [460, 640]], [[300, 640], [520, 640]], 300, !last);
    if (last) {
      // Mid-pinch: the strokes just written must be there (drawn by the GPU).
      await page.screenshot({ path: join(arg('shots'), 'glwrite-pinching.png') });
      await touch('touchEnd', []);
    }
    await sleep(1200);
  }
  const log = await page.evaluate(() => JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs.filter((c) => c.kind === 'pinch').slice(-3));
  console.log(`glwrite  pieces ${p0} -> ${await pieces()}; pinches: ${(log ?? []).map((c) => `${c.gl}${c.glStartMs !== undefined ? ' ' + c.glStartMs + ' ms' : ''}`).join(', ')}`);
}
// --only latexshift (with --latex): the LaTeX block's content, in page units, at zooms from the
// fit width up to 500% (zoom buttons). It must not move or change size with the zoom.
if (ONLY.has('latexshift')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const measure = () => page.evaluate(() => {
    const c = document.querySelector('.on-page');
    const k = document.querySelector('.on-math .katex') ?? document.querySelector('.on-math');
    const box = document.querySelector('.on-math')?.closest('.absolute[style*="left"]');
    if (!c || !k) return null;
    const cr = c.getBoundingClientRect(), kr = k.getBoundingClientRect();
    const zoom = Number(document.body.innerText.match(/(\d+)%/)?.[1] ?? 0) / 100;
    const s = cr.width / c.offsetWidth;
    const f = (v) => Math.round(v * 100) / 100;
    const parts = [...document.querySelectorAll('.on-math p, .on-math .katex-display, .on-math .katex-html')].slice(0, 6).map((e) => f((e.getBoundingClientRect().top - cr.top) / s));
    return { zoom, x: f((kr.left - cr.left) / s), y: f((kr.top - cr.top) / s), w: f(kr.width / s), h: f(kr.height / s), box: box ? f(box.getBoundingClientRect().width / s) : null, parts };
  });
  const rows = [await measure()];
  for (let i = 0; i < 12; i++) {
    const b = page.locator('[title^="Zoom in"]').first();
    if (!(await b.isEnabled().catch(() => false))) break;
    await b.click();
    await sleep(500);
    rows.push(await measure());
  }
  if (arg('shots')) {
    const r = await page.evaluate(() => { const b = document.querySelector('.on-math .katex')?.getBoundingClientRect(); return b ? { x: b.left, y: b.top } : null; });
    if (r) await page.screenshot({ path: join(arg('shots'), 'latex-500.png'), clip: { x: Math.max(0, r.x - 20), y: Math.max(0, r.y - 20), width: 600, height: 300 } });
  }
  for (const r of rows) console.log(`latexshift ${r ? `zoom ${r.zoom}  x ${r.x}  y ${r.y}  w ${r.w}  h ${r.h}  (block w ${r.box})  tops ${r.parts.join(' ')}` : 'no LaTeX'}`);
}
// --only library: the home screen with 24 notes like the bench note: how long the main thread is
// blocked while the library shows (long tasks over 50 ms in the first 6 s, at the CPU slowdown).
if (ONLY.has('library')) {
  await page.evaluate(async (note) => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('OpenNote_Database');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    await new Promise((res, rej) => {
      const tx = db.transaction('notes', 'readwrite');
      // As the app stores them (db.ts packNote): each stroke's points in one Float64Array.
      const pack = (st) => {
        const { points, ...rest } = st;
        const pts = new Float64Array(points.length * 6);
        points.forEach((q, i) => pts.set([q.x, q.y, q.pressure, q.t ?? NaN, q.alt ?? NaN, q.az ?? NaN], i * 6));
        return { ...rest, pts };
      };
      const packed = { ...note, pages: note.pages.map((pg) => ({ ...pg, strokes: pg.strokes.map(pack) })) };
      for (let i = 0; i < 24; i++) tx.objectStore('notes').put({ ...packed, id: `doc_lib_${i}`, title: `Library note ${i}`, updatedAt: note.updatedAt - i * 1000 });
      tx.oncomplete = res;
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  }, seedNote());
  for (const pass of ['first', 'again']) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await page.addInitScript(() => {
      window.__long = [];
      new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__long.push(e.duration))).observe({ entryTypes: ['longtask'] });
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
    const t0 = Date.now();
    const run = async () => {
      await page.reload();
      await sleep(6000);
    };
    const drawAll = async () => {
      // Every card's thumbnail drawn and stored before the second opening.
      // (Only the cards near the screen are drawn: until no new one appears for 3 s.)
      let n = -1, still = 0;
      while (still < 6) {
        await sleep(500);
        const m = await page.evaluate(() => document.querySelectorAll('img').length);
        still = m === n ? still + 1 : 0;
        n = m;
      }
    };
    if (pass === 'first') await profiled('library', run);
    else await run();
    const long = await page.evaluate(() => window.__long ?? []);
    const imgs = await page.evaluate(() => document.querySelectorAll('img').length);
    if (pass === 'first') await drawAll();
    if (arg('shots')) {
      await sleep(2000);
      await page.screenshot({ path: join(arg('shots'), `library-${pass}.png`) });
    }
    if (process.env.BENCH_DEBUG) console.log('library  geom', JSON.stringify(await page.evaluate(() => {
      const im = document.querySelector('img'); if (!im) return null;
      const r = im.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 3);
      const cs = getComputedStyle(im);
      return { r: [r.left, r.top, r.width, r.height].map(Math.round), vis: cs.visibility, op: cs.opacity, disp: cs.display, top: top?.tagName + '.' + (top?.className?.toString?.() ?? ''), chain: (() => { const a = []; let e = im; for (let i = 0; i < 6 && e; i++) { a.push(e.tagName + ' ' + (e.getAttribute('class') ?? '') + ' ' + (e.getAttribute('style') ?? '').slice(0, 80)); e = e.parentElement; } return a; })() };
    })));
    if (process.env.BENCH_DEBUG) console.log('library  imgs', JSON.stringify(await page.evaluate(async () => Promise.all([...document.querySelectorAll('img')].slice(0, 2).map(async (im) => {
      await im.decode().catch(() => null);
      const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
      const x = c.getContext('2d'); x.drawImage(im, 0, 0);
      const d = x.getImageData(0, 0, c.width, c.height).data; let ink = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 128) ink++;
      return { w: im.naturalWidth, h: im.naturalHeight, ink, style: im.getAttribute('style'), len: im.src.length, parent: im.parentElement?.getAttribute('style') };
    })))));
    console.log(`library  ${pass}: long tasks ${long.length}, total ${Math.round(long.reduce((a, b) => a + b, 0))} ms, longest ${Math.round(Math.max(0, ...long))} ms in ${((Date.now() - t0) / 1000).toFixed(1)} s (${imgs} images)`);
  }
}
// --only longpinch --shots <dir> (best with --latex): one pinch from the fit width to 500%, the
// fingers still down at the end: the screenshot then must be sharp (the pinch commits its zoom on
// the way, crash log 'rebases'), and match the one after the fingers lift.
if (ONLY.has('longpinch') && arg('shots')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await sleep(1500);
  await fingers([[390, 600], [430, 600]], [[60, 600], [760, 600]], 1500, false);
  await sleep(400);
  await page.screenshot({ path: join(arg('shots'), 'longpinch-down.png') });
  if (process.env.BENCH_DEBUG) console.log('longpinch state', JSON.stringify(await page.evaluate(() => {
    const c = document.querySelector('.on-page');
    const gl = [...document.querySelectorAll('canvas')].find((x) => x.style.zIndex === '1');
    const inks = [...document.querySelectorAll('[data-ink-layer]')].map((e) => getComputedStyle(e).visibility);
    return { cls: c?.className, gl: gl ? { d: gl.style.display, w: gl.width, h: gl.height } : null, inks: inks.slice(0, 4), zoom: document.body.innerText.match(/(\d+)%/)?.[1] };
  })));
  await touch('touchEnd', []);
  await sleep(1500);
  await page.screenshot({ path: join(arg('shots'), 'longpinch-after.png') });
  const log = await page.evaluate(() => JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs.filter((c) => c.kind === 'pinch').slice(-1)[0]);
  console.log(`longpinch zoom ${await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1])}%  ${JSON.stringify(log)}`);
}
// --only look --shots <dir> [--dark] [--device tablet|phone]: the app's main screens on a tablet and on a phone, for reviewing
// how they look: the library (folders, tags, notes), a note, each menu and popover, settings, dialogs.
if (ONLY.has('look') && arg('shots')) {
  page.setDefaultTimeout(5000);
  const theme = process.argv.includes('--dark') ? 'dark' : 'light';
  await page.evaluate(async ([note, theme]) => {
    const st = JSON.parse(localStorage.getItem('opennote_settings_v2') || '{}');
    localStorage.setItem('opennote_settings_v2', JSON.stringify({ ...st, theme }));
    const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const stores = ['notes', 'folders', 'tags'].filter((x) => db.objectStoreNames.contains(x));
    await new Promise((res, rej) => {
      const tx = db.transaction(stores, 'readwrite');
      const names = ['Linear algebra', 'Thermodynamics, lecture 4', 'Signals and systems', 'Meeting with the lab', 'Reading list', 'Fluid mechanics'];
      const { pages: [first, ...rest] } = note;
      names.forEach((title, i) => tx.objectStore('notes').put({ ...note, pages: [{ ...first, strokes: first.strokes.slice(i * 40) }, ...rest], id: `doc_look_${i}`, title, updatedAt: note.updatedAt - i * 9e7, createdAt: note.createdAt - i * 9e7, ...(i % 3 === 1 ? { folderId: 'fold_0' } : {}), tagIds: i % 2 ? ['tag_0'] : ['tag_0', 'tag_1'] }));
      if (stores.includes('folders')) ['University', 'Work', 'Personal'].forEach((name, i) => tx.objectStore('folders').put({ id: `fold_${i}`, name, createdAt: note.createdAt }));
      if (stores.includes('tags')) [['exam', '#ef4444'], ['project', '#3b82f6']].forEach(([name, color], i) => tx.objectStore('tags').put({ id: `tag_${i}`, name, color }));
      tx.oncomplete = res;
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  }, [seedNote(), theme]);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  for (const [kind, width, height] of [['tablet', 1024, 1366], ['phone', 390, 844]].filter(([k]) => !arg('device') || arg('device') === k)) {
    await page.setViewportSize({ width, height });
    await page.reload();
    await sleep(2500);
    const shot = (name) => page.screenshot({ path: join(arg('shots'), `look-${kind}-${theme}-${name}.png`) });
    const tap = async (title) => { const b = page.locator(`button[title^="${title}"]`).first(); if (!(await b.isVisible().catch(() => false))) return false; await b.click(); await sleep(350); return true; };
    // Closed as the device's back closes it, down to what was open before.
    const depth = () => page.evaluate(() => window.OpenNoteBackDepth());
    const back = async (to) => { for (let i = 0; i < 4 && (await depth()) > to; i++) { await page.evaluate(() => window.OpenNoteBack()); await sleep(300); } };
    const open = async (name, ...titles) => {
      const was = await depth();
      for (const t of titles) if (!(await tap(t))) return console.log(`look     ${kind} ${name}: no ${t}`);
      await shot(name);
      await back(was);
    };
    await shot('library');
    await open('library-sort', 'Sort and filter');
    await open('settings', 'Settings');
    await page.reload();
    await sleep(1500);
    await page.getByText('Linear algebra').first().click();
    await sleep(2500);
    // The pages panel's state is remembered: closed, or on a phone it lies over the dock.
    const closePages = async () => { const b = page.locator('aside button[title="Close"]:visible').first(); if (await b.count()) { await b.click(); await sleep(300); } };
    const dock = async (name, title) => {
      const b = page.locator(`[data-tool-dock] button[title^="${title}"]`).first();
      const was = await depth();
      for (let i = 0; i < 2; i++) { await b.click(); await sleep(350); }
      await shot(name);
      await back(was);
    };
    await closePages();
    await shot('note');
    await dock('pen', 'Pen');
    await dock('smart', 'Smart pen');
    await dock('highlighter', 'Highlighter');
    await dock('eraser', 'Eraser');
    await open('dock-more', 'More tools and toolbar options');
    await open('menu', 'More actions');
    const base = await depth();
    await tap('More actions');
    await page.getByText('Export…', { exact: true }).first().click();
    await sleep(400);
    await shot('export');
    await back(base);
    await closePages();
    const text = page.locator('[data-tool-dock] button[title^="Text"]').first();
    if (await text.count()) {
      await text.click();
      await mouse('mousePressed', width / 2, height / 2);
      await mouse('mouseReleased', width / 2, height / 2, 0);
      await sleep(400);
      await page.keyboard.type('A line of text');
      await shot('text');
      await page.evaluate(() => document.activeElement?.blur());
      await sleep(300);
      await back(base);
    }
    if (kind === 'tablet') await open('cast', 'Cast to PC');
    await page.keyboard.press('Control+k');
    await sleep(350);
    await shot('commands');
    await back(base);
    if (!(await page.locator('aside button[title="Close"]:visible').count())) {
      const pages = page.locator('button[title^="Pages"]:visible, [data-page-pill]:visible').first();
      if (await pages.count()) await pages.click();
      await sleep(500);
    }
    await shot('pages');
    await page.locator('aside [data-page-row]').first().click({ force: true });
    await sleep(400);
    if ((await page.locator('button[title^="Paper of selected pages"]').count()) && (await page.locator('button[title^="Paper of selected pages"]').isEnabled())) await tap('Paper of selected pages');
    await shot('pages-paper');
    await closePages();
  }
}
// --only uishots --shots <dir>: the draw tool's options with the custom colour open (no sideways
// scrolling), the highlighter's, a new text box (handles, format bar, typeface list), the export
// dialog, and the library's cards.
if (ONLY.has('uishots') && arg('shots')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const shot = (name) => page.screenshot({ path: join(arg('shots'), `ui-${name}.png`) });
  const draw = page.locator('button[title^="Smart pen"]').first();
  await draw.click();
  await sleep(200);
  await draw.click();
  await sleep(300);
  await page.locator('button[title^="Any colour"]').first().click();
  await sleep(300);
  const pop = await page.evaluate(() => { const p = [...document.querySelectorAll('div')].find((d) => d.className.includes('no-scrollbar') && d.className.includes('w-80')); return p ? { sw: p.scrollWidth, cw: p.clientWidth } : null; });
  console.log(`uishots draw popover scrollWidth ${pop?.sw} clientWidth ${pop?.cw}`);
  await shot('draw');
  const hl = page.locator('button[title="Highlighter"]').first();
  await hl.click();
  await sleep(200);
  await hl.click();
  await sleep(300);
  await shot('highlighter');
  await page.locator('button[title="Text Box"]').first().click();
  await sleep(200);
  await mouse('mousePressed', 300, 700);
  await mouse('mouseReleased', 300, 700, 0);
  await sleep(400);
  await page.keyboard.type('Hello text box');
  await sleep(300);
  await shot('textbox');
  const handles = await page.evaluate(() => [...document.querySelectorAll('[data-text-resize]')].map((h) => { const r = h.getBoundingClientRect(); return `${h.getAttribute('data-text-resize')}:${Math.round(r.width)}`; }).join(' '));
  console.log(`uishots text box handles ${handles}`);
  await page.locator('button[title="Typeface"]').first().dispatchEvent('pointerdown');
  await sleep(300);
  await shot('fonts');
  await page.keyboard.press('Escape');
  await page.locator('button[title="Export"]').first().click();
  await sleep(400);
  await shot('export');
}
// --only boxes (with --latex): the text tool reopens an existing text box (no new one), and a LaTeX
// block's side handle stretches it one way only.
if (ONLY.has('boxes')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const count = () => page.evaluate(() => document.querySelectorAll('textarea').length + document.querySelectorAll('.whitespace-pre-wrap.break-words').length);
  await page.locator('button[title="Text Box"]').first().click();
  await sleep(200);
  await mouse('mousePressed', 300, 760);
  await mouse('mouseReleased', 300, 760, 0);
  await sleep(300);
  await page.keyboard.type('First box');
  await mouse('mousePressed', 600, 1000);
  await mouse('mouseReleased', 600, 1000, 0);
  await sleep(400);
  const before = await count();
  await mouse('mousePressed', 310, 765);
  await mouse('mouseReleased', 310, 765, 0);
  await sleep(400);
  const editing = await page.evaluate(() => document.querySelector('textarea')?.value ?? null);
  console.log(`boxes    text boxes ${before} -> ${await count()}, editing: ${JSON.stringify(editing)}, format bar ${await page.locator('[data-text-format]').count()}`);
  // LaTeX: select it with the lasso (tap), drag the right side handle.
  await page.locator('button[title^="Lasso"]').click();
  await sleep(200);
  const m = await page.locator('.on-math').first().boundingBox();
  if (m) {
    // A lasso around the formula (a tap would pick the ink lying over it).
    const cx = m.x + m.width / 2, cy = m.y + m.height / 2, rx = m.width / 2 + 30, ry = m.height / 2 + 30;
    const loop = Array.from({ length: 50 }, (_, i) => [cx + Math.cos((i / 49) * Math.PI * 2) * rx, cy + Math.sin((i / 49) * Math.PI * 2) * ry]);
    await mouse('mousePressed', loop[0][0], loop[0][1]);
    for (const [x, y] of loop.slice(1)) {
      await mouse('mouseMoved', x, y);
      await sleep(8);
    }
    await mouse('mouseReleased', loop[49][0], loop[49][1], 0);
    await sleep(500);
    console.log('boxes    after tap: selection', JSON.stringify(await page.locator('[data-selection-box]').first().boundingBox().catch(() => null)));
    const h = await page.locator('[data-resize="1,0"]').boundingBox();
    if (h) {
      const tr0 = await page.evaluate(() => getComputedStyle(document.querySelector('.on-math')).transform);
      await mouse('mousePressed', h.x + h.width / 2, h.y + h.height / 2);
      for (let i = 1; i <= 20; i++) {
        await mouse('mouseMoved', h.x + h.width / 2 + i * 6, h.y + h.height / 2);
        await sleep(10);
      }
      await mouse('mouseReleased', h.x + h.width / 2 + 120, h.y + h.height / 2, 0);
      await sleep(800);
      const tr1 = await page.evaluate(() => getComputedStyle(document.querySelector('.on-math')).transform);
      console.log('boxes    selection box', JSON.stringify(await page.locator('[data-selection-box]').first().boundingBox()), 'math box', JSON.stringify(await page.locator('.on-math').first().boundingBox()), 'handle was', JSON.stringify(h));
      console.log(`boxes    LaTeX transform ${tr0} -> ${tr1}`);
    } else console.log('boxes    no side handle on the LaTeX selection');
  }
}
// --only fitwidth --shots <dir>: a note with a portrait page then a landscape one: "fit to width"
// on each must fill the screen's width (the page's edges a few px from the screen's).
if (ONLY.has('fitwidth')) {
  await page.evaluate(async (note) => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise((res, rej) => {
      const tx = db.transaction('notes', 'readwrite');
      tx.objectStore('notes').put({ ...note, id: 'doc_fit', title: 'Fit note', schemaVersion: 5, updatedAt: note.updatedAt + 5000,
        pages: [{ ...note.pages[0], strokes: note.pages[0].strokes.slice(0, 40) }],
        sheets: [{ id: 'sh_a', size: 'letter', orientation: 'portrait' }, { id: 'sh_b', size: 'letter', orientation: 'landscape' }, { id: 'sh_c', size: 'letter', orientation: 'portrait' }] });
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
    db.close();
  }, seedNote());
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await page.getByText('Fit note').first().click();
  await sleep(2000);
  const edges = () => page.evaluate(() => {
    const sc = [...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 200 && getComputedStyle(d).overflow === 'auto');
    if (!sc) return { error: 'no scroller', text: document.body.innerText.slice(0, 120) };
    const er = sc.getBoundingClientRect();
    const page0 = document.querySelector('.on-page');
    if (!page0) return { error: 'no page', title: document.title, text: document.body.innerText.slice(0, 80) };
    const papers = [...page0.children].filter((e) => (e.getAttribute("class") ?? "").includes('shadow-') && e.getBoundingClientRect().height > 200);
    if (!papers.length) return { error: 'no paper', n: page0.children.length };
    const mid = er.top + er.height / 3;
    const p = papers.find((e) => { const r = e.getBoundingClientRect(); return r.top <= mid && r.bottom >= mid; }) ?? papers[0];
    const r = p.getBoundingClientRect();
    return { left: Math.round(r.left - er.left), right: Math.round(er.right - r.right), width: Math.round(r.width), zoom: document.body.innerText.match(/(\d+)%/)?.[1] };
  });
  console.log(`fitwidth page 1 (portrait) on open: ${JSON.stringify(await edges())}`);
  // Scroll to the landscape page: fit to width follows it.
  await page.evaluate(() => { const sc = [...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 200 && getComputedStyle(d).overflow === 'auto'); sc.scrollTop += 1150; });
  await sleep(1500);
  console.log(`fitwidth page 2 (landscape) after scrolling: ${JSON.stringify(await edges())}`);
  // A pinch ending near the page's width snaps to it; a larger one keeps its zoom.
  await fingers([[260, 900], [560, 900]], [[250, 900], [570, 900]], 200);
  await sleep(1200);
  console.log(`fitwidth after a 1.07x pinch (snaps): ${JSON.stringify(await edges())}`);
  await fingers([[260, 900], [560, 900]], [[200, 900], [620, 900]], 300);
  await sleep(1200);
  console.log(`fitwidth after a 1.4x pinch (kept): ${JSON.stringify(await edges())}`);
  if (arg('shots')) await page.screenshot({ path: join(arg('shots'), 'fitwidth.png') });
}

/** The paper panel (the editor's "…" menu > Paper Template & Pattern): opened, or closed when open. */
async function togglePaper(pg) {
  if (await pg.locator('[data-ui-panel]', { hasText: 'Note paper template' }).count()) {
    await pg.evaluate(() => window.OpenNoteBack());
    return;
  }
  await pg.locator('button[title="More actions"]').first().click();
  await sleep(200);
  await pg.locator('[data-ui-panel] button', { hasText: 'Paper Template' }).first().click();
}

// --only papershots --shots <dir>: the paper menu with any colour for the paper (spectrum open) and
// a pattern colour, then the page with them.
if (ONLY.has('papershots') && arg('shots')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await togglePaper(page);
  await sleep(300);
  await page.locator('button[title="#EF4444"]').first().click();
  await page.locator('button[title^="Any colour"]').first().click();
  await sleep(300);
  const sq = await page.locator('.cursor-crosshair').first().boundingBox();
  await page.mouse.click(sq.x + sq.width * 0.3, sq.y + sq.height * 0.12);
  await sleep(600);
  await page.screenshot({ path: join(arg('shots'), 'paper-menu.png') });
  await togglePaper(page);
  await sleep(600);
  const bg = await page.evaluate(() => { const p = [...document.querySelectorAll('.on-page > div')].find((e) => e.className.includes('shadow-')); return p && getComputedStyle(p).backgroundColor; });
  console.log(`papershots paper colour on the page: ${bg}`);
  await page.screenshot({ path: join(arg('shots'), 'paper-page.png') });
}
// --only inkcolors: a formula's colours from the ink (colorByInk.ts). Handwriting is made from the
// typeset formula with its symbols moved and resized at random (as handwriting is spaced unlike
// type), each in its own colour; the model's reply has every colour wrong. Every symbol must come
// back in its ink's colour.
if (ONLY.has('inkcolors')) {
  await reopen();
  await page.waitForFunction(() => window.__opennoteColorByInk);
  const out = await page.evaluate(() => {
    const { colorByInk, inkColors, katex } = window.__opennoteColorByInk;
    const Wh = '#F3F4F6', R = '#DC2626', G = '#16A34A', T = '#0D9488', O = '#F59E0B', P = '#9333EA', DG = '#14532D', B = '#2563EB';
    const tag = (k, t) => `{\\htmlClass{t t-${k}}{${t}}}`;
    // truth: the formula with each symbol tagged (k: index into cols); parts: container ink
    // (selector, colour, shape); reply: the model's answer (wrong colours, sometimes a symbol off);
    // want: the colours of the reply's glyphs in order, and of its parts.
    const cases = [
      {
        name: 'report example', sameAsTruth: true,
        truth: [['\\int', Wh], ['3', Wh], ['y', Wh], ['2', Wh, '^'], ['d', Wh], ['y', Wh], ['-', R], ['7', G], ['i', T], ['l', O], ['o', O], ['g', O], ['(', T], ['8', P], ['z', P], ['3', P, '^'], [')', DG]].map(([t, c, sup], k) => [`${sup ? '^' : ''}${tag(k, t)}`, c]),
        reply: '\\textcolor{#14532D}{\\int 3}\\textcolor{#F3F4F6}{y}^{\\textcolor{#14532D}{2}}\\textcolor{#14532D}{dy}\\textcolor{#F3F4F6}{-}\\textcolor{#DC2626}{7}\\textcolor{#16A34A}{i}\\textcolor{#F59E0B}{\\log}\\textcolor{#F3F4F6}{(}\\textcolor{#9333EA}{8}\\textcolor{#14532D}{z}^{\\textcolor{#9333EA}{3}}\\textcolor{#F3F4F6}{)}',
        want: [Wh, Wh, Wh, Wh, Wh, Wh, R, G, T, O, O, O, T, P, P, P, DG],
      },
      {
        name: 'fraction', sameAsTruth: true,
        truth: [[`\\frac{${tag(0, 'a')}${tag(1, '+')}${tag(2, 'b')}}{${tag(3, 'c')}}`], [tag(4, '=')], [tag(5, 'x')], [`^${tag(6, '2')}`]],
        cols: [R, Wh, G, B, Wh, O, T],
        parts: [['.frac-line', P, 'bar']],
        reply: '\\textcolor{#9333EA}{\\frac{a+b}{c}}=x^{2}',
        want: [R, Wh, G, B, Wh, O, T],
        wantParts: [['.frac-line', P]],
      },
      {
        name: 'root, three-stroke H', sameAsTruth: true,
        truth: [[`\\sqrt{${tag(0, 'x')}}`], [tag(1, '+')], [tag(2, 'H')]],
        cols: [G, Wh, B],
        parts: [['.sqrt', R, 'radical']],
        multi: { 2: 'H' },
        reply: '\\sqrt{x}+\\textcolor{#DC2626}{H}',
        want: [G, Wh, B],
        wantParts: [['.sqrt .hide-tail', R]],
      },
      {
        name: 'model dropped a symbol',
        truth: [['a', R], ['+', Wh], ['b', G], ['=', Wh], ['c', B], ['d', B]].map(([t, c], k) => [tag(k, t), c]),
        reply: 'a+b=c',
        want: [R, Wh, G, Wh, B],
      },
      {
        name: 'model added a symbol',
        truth: [['x', R], ['=', Wh], ['5', G]].map(([t, c], k) => [tag(k, t), c]),
        reply: 'x=5y',
        want: [R, Wh, G, G],
      },
    ];
    const host = document.createElement('div');
    Object.assign(host.style, { position: 'fixed', left: '0', top: '0', fontSize: '40px', whiteSpace: 'nowrap', background: '#1C1C1F', color: Wh });
    document.body.appendChild(host);
    const hex = (c) => '#' + c.match(/\d+/g).slice(0, 3).map((v) => (+v).toString(16).padStart(2, '0')).join('').toUpperCase();
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const report = [];
    for (const cs of cases) {
      const colOf = (k) => cs.cols ? cs.cols[k] : cs.truth[k][1];
      katex.render(cs.truth.map((t) => t[0]).join(''), host, { displayMode: true, trust: true, strict: 'ignore', output: 'html' });
      const nSyms = host.querySelectorAll('.t').length;
      const boxes = Array.from({ length: nSyms }, (_, k) => host.querySelector(`.t-${k}`).getBoundingClientRect());
      const partBoxes = (cs.parts ?? []).map(([sel, c, shape]) => [host.querySelector(sel).getBoundingClientRect(), c, shape]);
      const all = [...boxes, ...partBoxes.map((p) => p[0])];
      const x0 = Math.min(...all.map((b) => b.left)), Wd = Math.max(...all.map((b) => b.right)) - x0;
      let perfect = 0, wrongSyms = 0;
      const fails = [];
      for (let trial = 0; trial < 30; trial++) {
        const amp = 0.02 + (trial / 30) * 0.08, ph = rnd() * 6.28;
        const warp = (x) => x + amp * Wd * Math.sin(((x - x0) / Wd) * 6.28 * 1.3 + ph);
        const strokes = [];
        const line = (pts, c) => strokes.push({ id: 's' + strokes.length, tool: 'pen', color: c, width: 2, opacity: 1, points: pts.map(([x, y]) => ({ x, y, pressure: 0.5 })) });
        boxes.forEach((b, k) => {
          const sc = 0.75 + rnd() * 0.5, dy = (rnd() - 0.5) * 6;
          const bx0 = warp(b.left), bx1 = warp(b.right), w = (bx1 - bx0) * sc, h = b.height * 0.6 * sc;
          const cx = (bx0 + bx1) / 2, cy = (b.top + b.bottom) / 2 + dy;
          if (cs.multi?.[k] === 'H') {
            line([[cx - w / 2, cy - h / 2], [cx - w / 2, cy + h / 2]], colOf(k));
            line([[cx + w / 2, cy - h / 2], [cx + w / 2, cy + h / 2]], colOf(k));
            line([[cx - w / 2, cy], [cx + w / 2, cy]], colOf(k));
            return;
          }
          line(Array.from({ length: 12 }, (_, i) => [cx - w / 2 + (w * i) / 11, cy - h / 2 + (i % 2 ? h * 0.8 : h * 0.2)]), colOf(k));
          if (cs.truth[k]?.[0]?.includes('{i}')) line([[cx, cy - h * 0.9], [cx + 1, cy - h * 0.9]], colOf(k));
        });
        for (const [b, c, shape] of partBoxes) {
          const l = warp(b.left), r = warp(b.right), my = (b.top + b.bottom) / 2;
          if (shape === 'bar') line([[l, my], [r, my]], c);
          else line([[l, my], [l + (r - l) * 0.04, b.bottom], [l + (r - l) * 0.1, b.top + 2], [r, b.top + 2]], c);
        }
        const xs = strokes.flatMap((s) => s.points.map((p) => p.x)), ys = strokes.flatMap((s) => s.points.map((p) => p.y));
        const bx = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
        const info = inkColors(strokes.sort(() => rnd() - 0.5), bx);
        const got = colorByInk(cs.reply, strokes, info);
        if (!got) { fails.push('null'); wrongSyms += cs.want.length; continue; }
        host.style.color = info.base;
        katex.render(got, host, { displayMode: true, strict: 'ignore', output: 'html' });
        const glyphs = readGlyphs();
        let want = cs.want;
        if (cs.sameAsTruth) {
          const saved = host.innerHTML;
          katex.render(cs.truth.map((t) => t[0]).join('').replace(/\\htmlClass\{t t-(\d+)\}/g, (_m, k) => `\\textcolor{${colOf(+k)}}`), host, { displayMode: true, strict: 'ignore', output: 'html' });
          want = readGlyphs();
          host.innerHTML = saved;
        }
        let bad = glyphs.filter((c, i) => c !== want[i]).length + Math.abs(glyphs.length - want.length);
        const partsGot = (cs.wantParts ?? []).map(([sel, c]) => { const el = host.querySelector(sel); const g = el ? hex(getComputedStyle(el).color) : 'none'; if (g !== c) bad++; return g; });
        if (!bad) perfect++;
        else { wrongSyms += bad; if (fails.length < 2) fails.push(`amp ${amp.toFixed(2)}: ${glyphs.join(' ')} want ${want.join(' ')} | parts ${partsGot.join(' ')} | ${got}`); }
      }
      report.push({ name: cs.name, perfect, trials: 30, wrongSyms, fails });
    }
    host.remove();
    return report;
    /** The rendered glyphs' colours in reading order (columns left to right, top to bottom in each). */
    function readGlyphs() {
        const gl = [];
        const tw = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        const rg = document.createRange();
        while (tw.nextNode()) {
          const t = tw.currentNode;
          for (let i = 0; i < t.length; i++) {
            if (!t.data[i].trim()) continue;
            rg.setStart(t, i); rg.setEnd(t, i + 1);
            const r = rg.getBoundingClientRect();
            if (r.width > 0.5) gl.push({ r, c: hex(getComputedStyle(t.parentElement).color) });
          }
        }
        gl.sort((a, b) => a.r.left - b.r.left);
        const cols = [];
        for (const g of gl) {
          const col = cols[cols.length - 1];
          if (col && Math.min(col.x1, g.r.right) - Math.max(col.x0, g.r.left) > 0.5 * Math.min(g.r.width, col.x1 - col.x0)) { col.items.push(g); col.x0 = Math.min(col.x0, g.r.left); col.x1 = Math.max(col.x1, g.r.right); }
          else cols.push({ x0: g.r.left, x1: g.r.right, items: [g] });
        }
        return cols.flatMap((c) => c.items.sort((a, b) => a.r.top - b.r.top).map((g) => g.c));
    }
  });
  for (const r of out) {
    console.log(`inkcolors ${r.name.padEnd(24)} ${r.perfect}/${r.trials} fully right, ${r.wrongSyms} wrong`);
    for (const f of r.fails) console.log(`inkcolors     ${f}`);
  }
}
// --only hlshots --shots <dir>: a large highlighter stroke while the pen is down and after, zoomed
// in (tiles), and its colour on every frame after a pinch lifts (a flash: drawn twice, or not at all).
if (ONLY.has('hlshots') && arg('shots')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const shot = (name, clip) => page.screenshot({ path: join(arg('shots'), `hl-${name}.png`), ...(clip ? { clip } : {}) });
  await page.locator('button[title="Highlighter"]').first().click();
  await sleep(300);
  await page.keyboard.press('Escape');
  // --steps n: zoomed in first (the photo of the report was zoomed in).
  for (let i = 0; i < Number(arg('steps', 0)); i++) { await page.keyboard.press('Control+Equal'); await sleep(150); }
  await sleep(1200);
  // --sparse: few samples far apart, as a fast finger gives.
  const N = process.argv.includes('--sparse') ? 25 : 90;
  const pts = Array.from({ length: N }, (_, i) => { const t = i / (N - 1); return [180 + 420 * t, 640 + 140 * Math.sin(t * 7) + 60 * t]; });
  await mouse('mousePressed', pts[0][0], pts[0][1], 0.5);
  for (const [x, y] of pts.slice(1)) { await mouse('mouseMoved', x, y, 0.5); await sleep(N === 90 ? 12 : 16); }
  await sleep(200);
  await shot('live', { x: 140, y: 480, width: 520, height: 360 });
  await mouse('mouseReleased', pts[N - 1][0], pts[N - 1][1], 0);
  await sleep(800);
  await shot('after', { x: 140, y: 480, width: 520, height: 360 });
  // The colour at a point on the stroke, sampled from a screenshot.
    for (let i = 0; i < 6; i++) { await page.keyboard.press('Control+Equal'); await sleep(150); }
  await sleep(1500);
  await shot('zoomed');
  // A pinch, then every frame after the fingers lift: the highlighter's colour at the screen's middle.
  const colorAt = async () => {
    const b64 = (await page.screenshot({ clip: { x: 0, y: 0, width: 820, height: 1180 } })).toString('base64');
    return page.evaluate(async (src) => {
      const im = new Image(); im.src = 'data:image/png;base64,' + src; await im.decode();
      const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
      const x = c.getContext('2d'); x.drawImage(im, 0, 0);
      const d = x.getImageData(0, 0, c.width, c.height).data;
      // How much yellow ink there is (blue channel lowered by the highlighter), over the screen.
      let sum = 0, n = 0;
      for (let i = 0; i < d.length; i += 16) { const v = d[i] + d[i + 1] - 2 * d[i + 2]; if (v > 40) { sum += 255 - d[i + 2]; n++; } }
      return { px: n, depth: n ? Math.round(sum / n) : 0 };
    }, b64);
  };
  console.log(`hlshots  zoom before the pinch ${await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1])}%`);
  const before = await colorAt();
  // Every frame from the pinch on: what shows the ink (GPU canvas, page canvases, tiles).
  await page.evaluate(() => {
    window.__layers = [];
    const tick = () => {
      const page = document.querySelector('.on-page');
      const glOn = !!page?.classList.contains('on-gl-ink');
      const pages = [...document.querySelectorAll('[data-ink-key]')].filter((e) => e.style.visibility !== 'hidden' && !glOn).length;
      const holders = [...document.querySelectorAll('[data-ink-layer]:not([data-ink-key])')];
      const tiles = glOn ? 0 : holders.reduce((n, h) => n + (h.style.visibility === 'hidden' ? 0 : [...h.children].filter((c) => c.style.visibility !== 'hidden' && c.width > 0).length), 0);
      const gl = [...document.querySelectorAll('canvas')].some((c) => c.style.zIndex === '1' && c.style.display !== 'none' && c.width > 1);
      window.__layers.push(`${gl ? 'G' : '-'}${pages ? 'P' + pages : '--'}${tiles ? 'T' + tiles : '--'}`);
      if (window.__layers.length < 400) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await fingers([[240, 600], [580, 600]], [[330, 600], [490, 600]], 400, false);
  const during = await colorAt();
  await shot('during');
  await touch('touchEnd', []);
  const after = [];
  for (let i = 0; i < 12; i++) after.push(await colorAt());
  await sleep(1000);
  const settled = await colorAt();
  console.log(`hlshots  zoom now ${await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1])}%`);
  console.log(`hlshots  yellow before ${JSON.stringify(before)} during ${JSON.stringify(during)} settled ${JSON.stringify(settled)}`);
  console.log(`hlshots  after lifting, frame by frame: ${after.map((a) => a.depth).join(' ')}`);
  // Runs of the same state: G GPU canvas, P page canvases (count), T tiles (count). Translucent ink
  // doubles where P and T (or G and P / T) show together.
  const runs = (await page.evaluate(() => window.__layers)).reduce((a, s) => (a.length && a[a.length - 1][0] === s ? (a[a.length - 1][1]++, a) : [...a, [s, 1]]), []);
  console.log(`hlshots  frames: ${runs.map(([s, n]) => `${s}x${n}`).join(' ')}`);
}
// --only zorder: a black line, then a text box, then a red filled circle over the line (a layer
// above it: the circle's fill tints the line). The line's colour inside the circle at rest and
// while a pinch is drawn by the GPU must be the same.
if (ONLY.has('zorder')) {
  await page.evaluate(async (note) => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const P = (x, y) => ({ x, y, pressure: 0.5 });
    const line = { id: 'z_line', tool: 'pen', color: '#111827', width: 6, opacity: 1, penStyle: 'ballpoint', isShape: true, shapeKind: 'line', points: [P(150, 300), P(550, 300)], createdAt: 1000 };
    const circle = { id: 'z_circle', tool: 'pen', color: '#DC2626', width: 2, opacity: 1, penStyle: 'ballpoint', isShape: true, closed: true, shapeKind: 'ellipse', fill: 'solid',
      points: Array.from({ length: 48 }, (_, i) => P(350 + 90 * Math.cos((i / 48) * 6.283), 300 + 90 * Math.sin((i / 48) * 6.283))), createdAt: 3000 };
    const text = { id: 'z_text', x: 150, y: 600, width: 300, text: 'A text box', fontSize: 20, color: '#111827', createdAt: 2000 };
    await new Promise((res, rej) => {
      const tx = db.transaction('notes', 'readwrite');
      tx.objectStore('notes').put({ ...note, id: 'doc_z', title: 'Z note', schemaVersion: 5, updatedAt: note.updatedAt + 9000,
        pages: [{ ...note.pages[0], strokes: [line, circle], latexBlocks: [], textBlocks: [text], imageBlocks: [] }],
        sheets: [{ id: 'sh_z' }] });
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
    db.close();
  }, seedNote());
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await page.getByText('Z note').first().click();
  await sleep(3000);
  // The colour of the line at (320, 300) on the page (inside the circle), from a screenshot.
  const sample = async () => {
    const at = await page.evaluate(() => { const c = document.querySelector('.on-page').getBoundingClientRect(); const k = c.width / 816; return { x: c.left + 320 * k, y: c.top + 300 * k }; });
    const b64 = (await page.screenshot({ clip: { x: Math.round(at.x) - 1, y: Math.round(at.y) - 1, width: 3, height: 3 } })).toString('base64');
    return page.evaluate(async (src) => {
      const im = new Image(); im.src = 'data:image/png;base64,' + src; await im.decode();
      const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
      const x = c.getContext('2d'); x.drawImage(im, 0, 0);
      const d = x.getImageData(Math.floor(im.width / 2), Math.floor(im.height / 2), 1, 1).data;
      return `rgb(${d[0]},${d[1]},${d[2]})`;
    }, b64);
  };
  const rest = await sample();
  await fingers([[250, 900], [570, 900]], [[220, 900], [600, 900]], 300, false);
  await sleep(100);
  const pinching = await sample();
  const gpu = await page.evaluate(() => !!document.querySelector('.on-page')?.classList.contains('on-gl-ink'));
  await touch('touchEnd', []);
  await sleep(1500);
  console.log(`zorder   line under the circle: at rest ${rest}, pinching ${pinching} (${gpu ? 'GPU' : 'bitmaps'}), after ${await sample()}`);
}
// --only curveshots --shots <dir> [--web]: fast free curves with the Draw tool, as the iPad app
// delivers them: the shell's 240 Hz Pencil samples (window.__opennotePencil) and the web view's
// pointer events, a frame apart and read a little differently; --web: pointer events only (one per
// frame, as Android). Screenshots while the pen is down and after.
if (ONLY.has('curveshots') && arg('shots')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const web = process.argv.includes('--web');
  await page.locator('button[title^="Smart pen"]').first().click();
  await sleep(300);
  await page.keyboard.press('Escape');
  await sleep(300);
  // Fast round curves: most of an ellipse 300 x 110 px in 0.3 s (--wave: a sine with sharp peaks).
  const wave = process.argv.includes('--wave');
  const curve = (t, k) => (wave ? [200 + 300 * t, 560 + k * 120 + 70 * Math.sin(t * 9)] : [360 + 150 * Math.cos(6.283 * (0.85 * t + 0.6)), 570 + k * 135 + 55 * Math.sin(6.283 * (0.85 * t + 0.6))]);
  for (let k = 0; k < 3; k++) {
    const T = wave ? 250 : 300, t0 = await page.evaluate(() => performance.now());
    const at = (ms) => curve(Math.min(1, ms / T), k);
    const sample = (ms) => { const [x, y] = at(ms); return [x, y, 0.5, (t0 + ms) / 1000, 1.2, 0.5]; };
    // --late: the pointerdown first, the shell's first samples a frame and a half later (with the
    // web events in between), as on a device the two race.
    const late = process.argv.includes('--late');
    if (!web && !late) await page.evaluate(([d, now]) => window.__opennotePencil(0, now, d, []), [sample(0), t0 / 1000]);
    const [x0, y0] = at(0);
    await mouse('mousePressed', x0 + 0.8, y0 - 0.6, 0.5);
    if (!web && late) {
      for (const ms of [8, 16]) { await sleep(8); const [x, y] = at(ms); await mouse('mouseMoved', x + 0.8, y - 0.6, 0.5); }
      const batch = [];
      for (let m = 0; m <= 16; m += 4) batch.push(...sample(m));
      await page.evaluate(([d, now]) => { window.__opennotePencil(0, now, d.slice(0, 6), []); window.__opennotePencil(1, now, d.slice(6), []); }, [batch, (t0 + 24) / 1000]);
    }
    let last = late && !web ? 16 : 0;
    for (let ms = last + 16; ms <= T; ms += 16) {
      await sleep(16);
      if (!web) {
        const batch = [];
        for (let m = last + 4; m <= ms; m += 4) batch.push(...sample(m));
        await page.evaluate(([d, now]) => window.__opennotePencil(1, now, d, []), [batch, (t0 + ms) / 1000]);
      }
      last = ms;
      const [x, y] = at(ms);
      await mouse('mouseMoved', x + 0.8, y - 0.6, 0.5);
      if (k === 0 && ms === 160) await page.screenshot({ path: join(arg('shots'), `curve-live${web ? '-web' : ''}.png`), clip: { x: 150, y: 470, width: 420, height: 200 } });
    }
    if (!web) await page.evaluate(([d, now]) => window.__opennotePencil(2, now, d, []), [sample(T), (t0 + T + 4) / 1000]);
    const [x1, y1] = at(T);
    await mouse('mouseReleased', x1 + 0.8, y1 - 0.6, 0);
    await sleep(400);
  }
  await page.screenshot({ path: join(arg('shots'), `curve-after${web ? '-web' : ''}.png`), clip: { x: 150, y: 470, width: 420, height: 440 } });
  console.log(`curveshots ${web ? 'web events' : 'native samples'}: shots written`);
  // The shapes the shell was sent (--native): the first points of each drawing of a stroke, and
  // whether any drawing's line steps back on itself near its start.
  const ds = await page.evaluate(() => window.__inkDs ?? []);
  if (ds.length) {
    const firstPts = (m) => { const t = m.split(','); const out = []; for (let i = 5; i < t.length && out.length < 6; i++) if (t[i] === 'M' || t[i] === 'L') out.push([+t[i + 1], +t[i + 2]]); return out; };
    let backs = 0, moves = 0;
    for (const m of ds) {
      const t = m.split(',');
      moves = Math.max(moves, t.filter((x) => x === 'M').length);
      const pts = firstPts(m);
      for (let i = 2; i < pts.length; i++) { const a = [pts[i - 1][0] - pts[i - 2][0], pts[i - 1][1] - pts[i - 2][1]], b = [pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]]; if (a[0] * b[0] + a[1] * b[1] < 0) { backs++; console.log(`curveshots   steps back (drawing ${ds.indexOf(m)}): ${JSON.stringify(pts.map((p) => p.map((v) => Math.round(v * 10) / 10)))}`); break; } }
    }
    console.log(`curveshots ${ds.length} drawings sent; most subpaths in one: ${moves}; drawings stepping back near their start: ${backs}`);
    // Each stroke's last drawing: the finished curve (a spline: C commands), as the page shows it.
    console.log(`curveshots drawings as splines (finished curves): ${ds.filter((m) => m.split(',').includes('C')).length}`);
    for (const m of [ds[0], ds[1], ds[2], ds[3]]) if (m) console.log(`curveshots   ${JSON.stringify(firstPts(m).map((p) => p.map((v) => Math.round(v * 10) / 10)))}`);
  }
}
// --only pdfsize [--hl]: the note's print layout (the one the Android PDF export renders, page by
// page) printed by Chromium's own PDF renderer: the size of each page's PDF. --hl draws a few
// highlighter strokes over the ink first.
if (ONLY.has('pdfsize')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  if (process.argv.includes('--hl')) {
    await page.locator('button[title="Highlighter"]').first().click();
    await sleep(300);
    await page.keyboard.press('Escape');
    for (let k = 0; k < 4; k++) {
      const pts = Array.from({ length: 60 }, (_, i) => { const t = i / 59; return [150 + 520 * t, 420 + k * 90 + 25 * Math.sin(t * 6)]; });
      await mouse('mousePressed', pts[0][0], pts[0][1], 0.5);
      for (const [x, y] of pts.slice(1)) { await mouse('mouseMoved', x, y, 0.5); await sleep(10); }
      await mouse('mouseReleased', pts[59][0], pts[59][1], 0);
      await sleep(300);
    }
    await sleep(1500);
  }
  await page.evaluate(() => { window.__printing = false; window.print = () => { window.__printing = true; }; });
  await page.locator('button[title="Export"]').first().click();
  await sleep(500);
  // On the web the PDF row prints (the print layout, then window.print).
  await page.getByText('PDF', { exact: true }).first().click();
  await page.waitForFunction(() => window.__printing, null, { timeout: 5000 });
  const t0 = Date.now();
  const pdf = await page.pdf({ width: '816px', height: '1056px', printBackground: true, pageRanges: '1-3' });
  const ms = Date.now() - t0;
  // Images in it (a rasterised area shows as an image XObject).
  const txt = pdf.toString('latin1');
  const images = (txt.match(/\/Subtype\s*\/Image/g) ?? []).length;
  console.log(`pdfsize  ${process.argv.includes('--hl') ? 'with highlighter' : 'ink only'}: 3 pages ${(pdf.length / 1024).toFixed(0)} KB, ${images} images, ${ms} ms`);
}
// --only docximport --docx <file.docx> --shots <dir>: a Word document imported through the + menu's
// file input: the note's pages, its text boxes (none may overlap another: heights measured as drawn),
// pictures and table rules, and screenshots of the first two pages.
if (ONLY.has('docximport') && arg('shots') && arg('docx')) {
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await sleep(2500);
  const alerts = [];
  page.on('dialog', (d) => { alerts.push(d.message()); void d.accept(); });
  await page.locator('input[type=file]').first().setInputFiles({ name: 'Bench document.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: readFileSync(arg('docx')) });
  await page.waitForSelector('.on-text', { timeout: 20000 });
  await sleep(2000);
  const info = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll('.on-text')].map((e) => e.parentElement.getBoundingClientRect());
    let overlaps = 0;
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlaps++;
    }
    return { sheets: document.querySelectorAll('[data-sheet]').length, texts: boxes.length, images: document.querySelectorAll('img').length, overlaps };
  });
  console.log(`docximport: ${JSON.stringify(info)} alerts: ${JSON.stringify(alerts)}`);
  await page.screenshot({ path: join(arg('shots'), 'docx-page1.png') });
  await page.evaluate(() => document.querySelector('[data-sheet="1"]')?.scrollIntoView());
  await sleep(1200);
  await page.screenshot({ path: join(arg('shots'), 'docx-page2.png') });
}
// --only pdfimport --shots <dir>: a PDF (made here: Letter portrait, A4 landscape, a page turned 90°)
// imported through the + menu's file input: the note's pages, the PDF drawn on them (fitting the
// width and zoomed in), and the PDF export's joining (a transparent printed page over the original).
if (ONLY.has('pdfimport') && arg('shots')) {
  const { PDFDocument, StandardFonts, rgb, degrees } = await import('pdf-lib');
  const mk = await PDFDocument.create();
  const font = await mk.embedFont(StandardFonts.Helvetica);
  const pageWith = (w, h, label, rot = 0) => {
    const pg = mk.addPage([w, h]);
    pg.drawRectangle({ x: 20, y: 20, width: w - 40, height: h - 40, borderColor: rgb(0.1, 0.3, 0.8), borderWidth: 3 });
    pg.drawText(label, { x: 40, y: h - 80, size: 36, font, color: rgb(0, 0, 0) });
    for (let i = 0; i < 12; i++) pg.drawText(`line ${i + 1}: small text that must stay sharp when zoomed in`, { x: 40, y: h - 130 - i * 16, size: 9, font });
    pg.drawCircle({ x: w / 2, y: h / 3, size: 60, color: rgb(0.9, 0.2, 0.2) });
    if (rot) pg.setRotation(degrees(rot));
  };
  pageWith(612, 792, 'Page one: Letter');
  pageWith(842, 595, 'Page two: A4 landscape');
  pageWith(595, 842, 'Page three: turned 90', 90);
  const pdfBytes = await mk.save();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await sleep(2500);
  await page.locator('input[type=file]').first().setInputFiles({ name: 'Bench lecture.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdfBytes) });
  await page.waitForSelector('[data-pdf-page]', { timeout: 20000 });
  await sleep(2500);
  const info = await page.evaluate(() => [...document.querySelectorAll('[data-pdf-page]')].map((e) => {
    const r = e.getBoundingClientRect(), c = e.querySelector('canvas');
    return { page: e.getAttribute('data-pdf-page').split(':')[1], w: Math.round(r.width), h: Math.round(r.height), drawn: c ? `${c.width}x${c.height} ${c.style.visibility}` : 'none' };
  }));
  console.log(`pdfimport pages: ${JSON.stringify(info)}`);
  await page.screenshot({ path: join(arg('shots'), 'pdf-fit.png') });
  for (let i = 0; i < 5; i++) { await page.keyboard.press('Control+Equal'); await sleep(150); }
  await sleep(2500);
  const sharp = await page.evaluate(() => [...document.querySelectorAll('[data-pdf-page] canvas')].filter((c) => c.style.display !== 'none' && c.width > 0).map((c) => `${c.width}x${c.height}`));
  console.log(`pdfimport zoomed in: ${await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1])}%, canvases ${JSON.stringify(sharp)}`);
  // The sharp part: shown 1:1 (device px per canvas px) and on whole device px, covering the view?
  console.log(`pdfimport sharp part: ${JSON.stringify(await page.evaluate(() => {
    const dpr = window.devicePixelRatio;
    return [...document.querySelectorAll('[data-pdf-page] canvas')].filter((c) => c.style.left).map((c) => {
      const r = c.getBoundingClientRect();
      return { scale: +(r.width * dpr / c.width).toFixed(4), left: +(r.left * dpr).toFixed(2), top: +(r.top * dpr).toFixed(2), right: Math.round(r.right), bottom: Math.round(r.bottom), view: [innerWidth, innerHeight] };
    });
  }))}`);
  await page.screenshot({ path: join(arg('shots'), 'pdf-zoomed.png') });
  if (process.env.BENCH_DEBUG) {
    await page.evaluate(() => document.querySelectorAll('[data-pdf-page] canvas').forEach((c) => { if (!c.style.left || c.style.left === '0px') c.style.opacity = '0'; }));
    await page.screenshot({ path: join(arg('shots'), 'pdf-zoomed-sharponly.png') });
  }
  // The export's joining: a transparent printed page (a red line) over pages 1 and 3 of the PDF.
  const over = await PDFDocument.create();
  const sizes = [[816, 1056], [842 * 4 / 3, 595 * 4 / 3]];
  for (const [w, h] of sizes) {
    const pg = over.addPage([w * 0.75, h * 0.75]);
    pg.drawLine({ start: { x: 30, y: 30 }, end: { x: w * 0.75 - 30, y: h * 0.75 - 30 }, thickness: 4, color: rgb(1, 0, 0) });
  }
  const overPages = await Promise.all([0, 1].map(async (i) => { const d = await PDFDocument.create(); const [c] = await d.copyPages(over, [i]); d.addPage(c); return Array.from(await d.save()); }));
  const joined = await page.evaluate(async ([a, b]) => {
    const file = document.querySelector('[data-pdf-page]').getAttribute('data-pdf-page').split(':')[0];
    const { joinPdfPages } = window.__opennotePdfExport;
    const out = await joinPdfPages([{ bytes: new Uint8Array(a), under: { file, page: 1, paper: '#ffffff' } }, { bytes: new Uint8Array(b), under: { file, page: 3, paper: '#fff8e1' } }], 'joined');
    return Array.from(out);
  }, overPages);
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(arg('shots'), 'pdf-joined.pdf'), Buffer.from(joined));
  console.log(`pdfimport joined export: ${joined.length} bytes -> pdf-joined.pdf`);
  // The pages panel (PDF previews in the thumbnails) and the library card.
  await page.keyboard.press('Control+0');
  await page.locator('button[title="Pages"]:visible').first().click();
  await sleep(2500);
  await page.screenshot({ path: join(arg('shots'), 'pdf-pages.png') });
  await page.locator('button[title="Close"]:visible').first().click(); // the panel lies over the top bar's button
  await sleep(300);
  await page.locator('button[title="Back to notes"]').click();
  await sleep(3000);
  await page.screenshot({ path: join(arg('shots'), 'pdf-library.png') });
}
// --only nbcompare --shots <dir> --notes <a.note,b.ntb,…>: Notability notes (.note, .ntb) imported through the + menu,
// each page screenshotted (nb-<note>-<page>.png) beside Notability's own PDF export of it when a
// <note>.pdf lies next to the note (nbcmp-<note>-<page>.png).
if (ONLY.has('nbcompare') && arg('shots')) {
  const { readFileSync, existsSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  await page.setViewportSize({ width: 860, height: 1700 });
  for (const file of arg('notes', '').split(',').filter(Boolean)) {
    const ext = /\.ntb$/i.test(file) ? 'ntb' : 'note';
    const name = file.split('/').pop().replace(/\.(note|ntb)$/i, '');
    await page.reload();
    await sleep(2000);
    await page.locator('input[type=file]').first().setInputFiles({ name: `${name}.${ext}`, mimeType: 'application/octet-stream', buffer: readFileSync(file) });
    await page.waitForSelector('[data-sheet]', { timeout: 30000 });
    await sleep(2500);
    const n = await page.evaluate(() => document.querySelectorAll('[data-sheet]').length);
    const ref = file.replace(/\.(note|ntb)$/i, '.pdf');
    const limit = Number(arg('pages', 3));
    for (let i = 0; i < Math.min(n, limit); i++) {
      await page.evaluate((i) => document.querySelector(`[data-sheet="${i}"]`).scrollIntoView({ block: 'start' }), i);
      await sleep(1200);
      const box = await page.evaluate((i) => { const r = document.querySelector(`[data-sheet="${i}"]`).getBoundingClientRect(); return { x: r.left, y: Math.max(0, r.top), width: r.width, height: Math.min(r.height, innerHeight - Math.max(0, r.top)) }; }, i);
      const shot = join(arg('shots'), `nb-${name}-${i + 1}.png`);
      await page.screenshot({ path: shot, clip: box });
      if (existsSync(ref)) {
        const refPng = join(arg('shots'), `ref-${name}`);
        execFileSync('pdftoppm', ['-r', '96', '-f', `${i + 1}`, '-l', `${i + 1}`, '-png', '-singlefile', ref, refPng]);
        execFileSync('magick', [`${refPng}.png`, '-resize', '600x', `(`, shot, '-resize', '600x', `)`, '+append', join(arg('shots'), `nbcmp-${name}-${i + 1}.png`)]);
      }
    }
    console.log(`nbcompare ${name}: ${n} pages`);
  }
}
// --only pdfexport --shots <dir> [--width 360 --dpr 2]: a note made by importing a PDF (red target
// dots), a cross drawn on each dot of page 1, exported through the PDF button (the browser's own
// printing stands in for Android's page printer, as in the app the web view prints each page): the
// saved file, rendered (pdfexport-<page>.png), and how far each cross lies from its dot (export px).
if (ONLY.has('pdfexport') && arg('shots')) {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const { writeFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const mk = await PDFDocument.create();
  const font = await mk.embedFont(StandardFonts.Helvetica);
  // Page 1 is A4: a size of fractional CSS px (793.71 x 1122.52), as most imported PDFs have.
  const DOTS = [[100, 100], [297.64, 420.95], [495.28, 100], [100, 741.89], [495.28, 741.89]];
  for (const [w, h, label] of [[595.28, 841.89, 'Imported page one'], [595.28, 841.89, 'Imported page two'], [842, 595, 'Imported page three (landscape)']]) {
    const pg = mk.addPage([w, h]);
    pg.drawRectangle({ x: 0, y: 0, width: w, height: h, color: rgb(0.93, 0.96, 1) });
    pg.drawText(label, { x: 40, y: h - 60, size: 30, font, color: rgb(0, 0, 0) });
    pg.drawCircle({ x: w / 2, y: h / 2 - 150, size: 60, color: rgb(0.2, 0.7, 0.3) });
    if (w < h) for (const [x, y] of DOTS) pg.drawCircle({ x, y: h - y, size: 5, color: rgb(1, 0, 0) });
  }
  let bytes = await mk.save();
  if (process.env.BENCH_ENCRYPT) {
    // Encrypted with an empty user password (an owner password only), as many downloaded PDFs are.
    const enc = join(arg('shots'), 'encrypted.pdf');
    writeFileSync(join(arg('shots'), 'plain.pdf'), bytes);
    execFileSync('python3', ['-I', '-c', 'import sys\nfrom pypdf import PdfWriter\nw = PdfWriter(clone_from=sys.argv[1]); w.encrypt(user_password="", owner_password="owner", algorithm="RC4-128"); w.write(sys.argv[2])', join(arg('shots'), 'plain.pdf'), enc]);
    bytes = (await import('node:fs')).readFileSync(enc);
  }
  let saved = null;
  // BENCH_PRINT_BG=white / #1c1c1e: a web view that prints an opaque page (its own background
  // behind the page), as Android's did; `#1c1c1e!` even on white. BENCH_EXPORT=print: the print
  // dialog printing the layout (browsers); BENCH_EXPORT=printpdf: Print… with the export's PDF.
  // BENCH_PRINT_DISTORT: a printer that scales and moves each page on its sheet, as iOS's may (the
  // export must measure it and put the pages back).
  const printBg = process.env.BENCH_PRINT_BG;
  let prints = 0;
  if (process.env.BENCH_PRINT_DISTORT) await page.evaluate(() => { window.__opennoteBenchCalibrate = true; });
  if (process.env.BENCH_EXPORT === 'printpdf') await page.exposeFunction('__opennoteBenchPrintPdf', async (name, b64) => { saved = Buffer.from(b64, 'base64'); writeFileSync(join(arg('shots'), 'pdfexport.pdf'), saved); });
  if (process.env.BENCH_EXPORT !== 'print') await page.exposeFunction('__opennoteBenchPrint', async (_name, w, h) => {
    prints++;
    const added = [];
    if (printBg) {
      // A web view's own background shows where the page is see-through (`!`: always, even over the page's white).
      const always = printBg.endsWith('!'), bg = printBg.replace('!', '');
      await page.emulateMedia({ media: 'print' });
      const own = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
      await page.emulateMedia({ media: null });
      if (always || own === 'rgba(0, 0, 0, 0)' || own === 'transparent') added.push(await page.addStyleTag({ content: `@media print { :root:root:root, :root:root:root body { background: ${bg} !important; } }` }));
    }
    if (process.env.BENCH_PRINT_DISTORT) added.push(await page.addStyleTag({ content: '@media print { .on-print-page { transform: translate(9px, 14px) scale(0.96); transform-origin: 0 0; } }' }));
    try {
      // The page's own @page size (preferCSSPageSize): a page whose rule is lost comes out at the
      // print layout's default size, and its PDF page lands off the ink, as on Android.
      return (await page.pdf({ width: `${w}px`, height: `${h}px`, preferCSSPageSize: true, printBackground: true })).toString('base64');
    } finally {
      for (const el of added) await el.evaluate((e) => e.remove());
    }
  });

  await page.exposeFunction('__opennoteBenchSave', async (name, b64) => { saved = Buffer.from(b64, 'base64'); writeFileSync(join(arg('shots'), 'pdfexport.pdf'), saved); });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await sleep(2500);
  await page.locator('input[type=file]').first().setInputFiles({ name: 'Export test.pdf', mimeType: 'application/pdf', buffer: Buffer.from(bytes) });
  if (process.env.BENCH_PRINT_DISTORT) await page.evaluate(() => { window.__opennoteBenchCalibrate = true; });
  await page.waitForSelector('[data-pdf-page]', { timeout: 20000 });
  await sleep(2000);
  // A cross on each dot of page 1 that is on screen.
  const targets = await page.evaluate((dots) => {
    const r = document.querySelector('[data-pdf-page]').getBoundingClientRect(), k = r.width / ((595.28 * 4) / 3);
    return dots.map(([x, y]) => [r.left + (x * 4) / 3 * k, r.top + (y * 4) / 3 * k]).filter(([x, y]) => x > 20 && y > 140 && x < innerWidth - 20 && y < innerHeight - 60);
  }, DOTS);
  for (const [cx, cy] of targets) {
    for (const [dx, dy] of [[1, 0], [0, 1]]) {
      await mouse('mousePressed', cx - 16 * dx, cy - 16 * dy, 0.5);
      for (let i = 1; i <= 16; i++) { await mouse('mouseMoved', cx - 16 * dx + 2 * i * dx, cy - 16 * dy + 2 * i * dy, 0.5); await sleep(8); }
      await mouse('mouseReleased', cx + 16 * dx, cy + 16 * dy, 0);
      await sleep(250);
    }
  }
  await sleep(1500);
  if (process.env.BENCH_EXPORT === 'print') await page.evaluate(() => { window.__printed = false; window.print = () => { window.__printed = true; }; });
  const t0 = Date.now();
  const exportBtn = page.locator('button[title="Export"]').first();
  if (await exportBtn.isVisible()) await exportBtn.click();
  else { await page.locator('button[title="More actions"]').first().click(); await sleep(300); await page.locator('[data-ui-panel] button', { hasText: 'Export…' }).first().click(); }
  await sleep(600);
  if (process.env.BENCH_EXPORT === 'printpdf') await page.getByText('Print…', { exact: true }).first().click();
  else await page.getByText('PDF', { exact: true }).first().click();
  if (process.env.BENCH_EXPORT === 'print') {
    await page.waitForFunction(() => window.__printed, null, { timeout: 30000 });
    saved = await page.pdf({ printBackground: true, preferCSSPageSize: true });
    writeFileSync(join(arg('shots'), 'pdfexport.pdf'), saved);
  }
  for (let i = 0; i < 240 && !saved; i++) await sleep(250);
  if (!saved) { console.log('pdfexport: nothing saved'); }
  else {
    const took = ((Date.now() - t0) / 1000).toFixed(1);
    execFileSync('pdftoppm', ['-r', '72', '-png', join(arg('shots'), 'pdfexport.pdf'), join(arg('shots'), 'pdfexport')]);
    console.log(`pdfexport: export log ${JSON.stringify(await page.evaluate(() => JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs.filter((c) => /^(export|print)/.test(c.kind)).map(({ t, ...c }) => c)))}`);
    console.log(`pdfexport: fonts in the file (the PDF's text kept as text): ${execFileSync('pdffonts', [join(arg('shots'), 'pdfexport.pdf')]).toString().split('\n').slice(2).filter(Boolean).map((l) => l.split(/\s+/)[0]).join(', ') || 'none'}; images: ${execFileSync('pdfimages', ['-list', join(arg('shots'), 'pdfexport.pdf')]).toString().split('\n').slice(2).filter(Boolean).length}`);
    console.log(`pdfexport: saved ${saved.length} bytes in ${took} s (${prints} page prints), pages: ${execFileSync('pdfinfo', [join(arg('shots'), 'pdfexport.pdf')]).toString().match(/Pages:\s+(\d+)/)?.[1]}`);
    // Each red dot (72 dpi: 1 px = 1 pt) and the dark ink pixels around it: the cross's centre.
    const img = execFileSync('python3', ['-I', '-c', `
import sys, json
from PIL import Image
im = Image.open(sys.argv[1]).convert('RGB'); W, H = im.size; px = im.load()
out = []
for (x0, y0) in json.loads(sys.argv[2]):
    red = []; ink = []
    for y in range(max(0, int(y0) - 30), min(H, int(y0) + 31)):
        for x in range(max(0, int(x0) - 30), min(W, int(x0) + 31)):
            r, g, b = px[x, y]
            if r > 200 and g < 90 and b < 90: red.append((x, y))
            elif r < 110 and g < 110 and b < 140: ink.append((x, y))
    c = lambda p: [round(sum(a for a, _ in p) / len(p), 1), round(sum(b for _, b in p) / len(p), 1)] if p else None
    out.append({'dot': c(red), 'ink': c(ink)})
print(json.dumps(out))
`, join(arg('shots'), 'pdfexport-1.png'), JSON.stringify(DOTS)]).toString();
    const found = JSON.parse(img).filter((m) => m.dot && m.ink).map((m) => [+(m.ink[0] - m.dot[0]).toFixed(1), +(m.ink[1] - m.dot[1]).toFixed(1)]);
    console.log(`pdfexport: crosses off their dots by (pt) ${JSON.stringify(found)} of ${targets.length} drawn`);
  }
}
// --only pdfinsert --shots <dir>: a 3-page PDF note, written on its second page, then the "…" menu's
// Insert PDF with a 2-page PDF while on page 2: the order of the pages (A1 A2 X1 X2 A3) and the
// pages panel (the writing stays on A2).
if (ONLY.has('pdfinsert') && arg('shots')) {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const make = async (labels, color) => {
    const mk = await PDFDocument.create();
    const font = await mk.embedFont(StandardFonts.Helvetica);
    for (const label of labels) {
      const pg = mk.addPage([612, 792]);
      pg.drawRectangle({ x: 0, y: 0, width: 612, height: 792, color });
      pg.drawText(label, { x: 200, y: 400, size: 90, font, color: rgb(0, 0, 0) });
    }
    return Buffer.from(await mk.save());
  };
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await sleep(2500);
  await page.locator('input[type=file]').first().setInputFiles({ name: 'Base.pdf', mimeType: 'application/pdf', buffer: await make(['A1', 'A2', 'A3'], rgb(0.93, 0.96, 1)) });
  await page.waitForSelector('[data-pdf-page]', { timeout: 20000 });
  await sleep(1500);
  // To page 2, and a stroke on it.
  await page.evaluate(() => {
    const el = document.querySelectorAll('[data-pdf-page]')[1];
    let sc = el.parentElement;
    while (sc && !(sc.scrollHeight > sc.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
    sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top + 100;
  });
  await sleep(1200);
  await mouse('mousePressed', 200, 500, 0.5);
  for (let i = 1; i <= 30; i++) { await mouse('mouseMoved', 200 + i * 12, 500 + Math.sin(i / 3) * 40, 0.5); await sleep(10); }
  await mouse('mouseReleased', 560, 500, 0);
  await sleep(1200);
  await page.locator('button[title="More actions"]').first().click();
  await sleep(400);
  console.log(`pdfinsert before: ${await page.evaluate(() => document.body.innerText.match(/\d+ \/ \d+/)?.[0])}`);
  const chooser = page.waitForEvent('filechooser');
  await page.getByText('Insert PDF After Current Page').click();
  await (await chooser).setFiles({ name: 'Insert.pdf', mimeType: 'application/pdf', buffer: await make(['X1', 'X2'], rgb(1, 0.95, 0.85)) });
  await sleep(3000);
  const order = await page.evaluate(() => [...document.querySelectorAll('[data-pdf-page]')].map((e) => e.getAttribute('data-pdf-page')));
  const files = [...new Set(order.map((o) => o.split(':')[0]))];
  console.log(`pdfinsert order: ${order.map((o) => `${'AX'[files.indexOf(o.split(':')[0])]}${o.split(':')[1]}`).join(' ')}`);
  console.log(`pdfinsert toast: ${await page.evaluate(() => document.body.innerText.match(/Inserted[^\n]*|Couldn't[^\n]*/)?.[0])}`);
  await page.screenshot({ path: join(arg('shots'), 'insert-view.png') });
  await page.keyboard.press('Control+0');
  await page.locator('button[title="Pages"]:visible').first().click();
  await sleep(2500);
  await page.screenshot({ path: join(arg('shots'), 'insert-pages.png') });
}
// --only pdfthumb --shots <dir>: a PDF without a background of its own, its paper turned yellow in
// the Paper menu: the page and the library card must both show the yellow paper under the PDF.
if (ONLY.has('pdfthumb') && arg('shots')) {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const mk = await PDFDocument.create();
  const font = await mk.embedFont(StandardFonts.Helvetica);
  const pg = mk.addPage([612, 792]);
  pg.drawText('Thumb', { x: 150, y: 450, size: 100, font, color: rgb(0, 0, 0) });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await sleep(2500);
  await page.locator('input[type=file]').first().setInputFiles({ name: 'Thumb test.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await mk.save()) });
  await page.waitForSelector('[data-pdf-page]', { timeout: 20000 });
  await sleep(1500);
  console.log(`pdfthumb title: ${await page.evaluate(() => document.querySelector('[data-editor-bar] input')?.value ?? document.title)}`);
  await togglePaper(page);
  await sleep(300);
  await page.locator('button[title="#FEF9C3"]').first().click();
  await sleep(300);
  await togglePaper(page);
  await sleep(1500);
  await page.screenshot({ path: join(arg('shots'), 'thumb-page.png') });
  await page.locator('button[aria-label="Back to notes"]').first().click();
  await sleep(3000);
  await page.screenshot({ path: join(arg('shots'), 'thumb-library.png') });
}
// --only glinfo: which WebGL renderer the benchmark's browser has.
if (ONLY.has('glinfo')) {
  console.log('glinfo  ', await page.evaluate(() => { const gl = document.createElement('canvas').getContext('webgl2'); const x = gl?.getExtension('WEBGL_debug_renderer_info'); return gl ? gl.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : gl.RENDERER) : 'no webgl2'; }));
}
// --only glwarm: how long after opening the note the GPU ink of a pinch is ready (usePinchInk's
// preparation, at the benchmark's CPU slowdown).
if (ONLY.has('glwarm')) {
  await reopen();
  const t0 = Date.now();
  await page.waitForFunction(() => (window.__opennoteGlInk?.shared()?.pieces ?? 0) > 0, null, { timeout: 120000, polling: 100 }).catch(() => null);
  console.log(`glwarm   ready ${((Date.now() - t0) / 1000 + 2.5).toFixed(1)} s after opening (${CPU}x slower CPU), ${await page.evaluate(() => window.__opennoteGlInk?.shared()?.pieces ?? 'none')} pieces`);
  // The app's own time from opening to the GPU ink being ready (crash log gl-ready: preparation
  // starts PREPARE_AFTER_MS after the note is still; the line above has a 2.5 s floor of its own).
  const ready = await page.evaluate(() => JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs.filter((c) => c.kind === 'gl-ready').slice(-1)[0]);
  console.log(`glwarm   app: gl-ready ${ready ? `${ready.ms} ms after the note opened, ${ready.strokes} strokes` : 'not logged'}`);
}
// Not in the default run: --only glcompare, every kind of stroke drawn by the GPU renderer of a
// pinch (glInk.ts) and by the canvas, at three scales: how far apart they are (mean difference of
// the composited pixels, 0-255, and the share of pixels off by more than 64).
// --only svgcompare: the same strokes as vectors (strokeSvgParts, as VectorInk draws a page) against
// the canvas ("hole" fills excepted: pages with one keep their canvas).
// --only thumbcompare: the same strokes as Rust draws them for the page previews (`inkPicture`,
// crates/renderer picture.rs), at a preview's sizes; `ink`: its weight against the canvas's.
if (ONLY.has('thumbcompare')) {
  buildShell();
  await page.exposeFunction('__inkPicture', (meta, vals) => {
    const m = Buffer.from(meta), h = Buffer.alloc(4);
    h.writeUInt32LE(m.length);
    const out = execFileSync(join(ROOT, 'target/release/opennote_native_cli'), ['inkPicture'], { input: Buffer.concat([h, m, Buffer.from(new Float64Array(vals.map((v) => v ?? NaN)).buffer)]), maxBuffer: 1 << 26 });
    return out.subarray(4 + out.readUInt32LE(0)).toString('base64');
  });
}
for (const mode of ['glcompare', 'svgcompare', 'thumbcompare'].filter((m) => ONLY.has(m))) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.waitForFunction(() => window.__opennoteGlInk);
  if (process.env.BENCH_DUMP) await page.evaluate((c) => { window.__dumpCase = c; }, process.env.BENCH_DUMP);
  const out = await page.evaluate(async (mode) => {
    const { GlInk, drawStrokes, strokeSvgParts } = window.__opennoteGlInk;
    const pts = (f, n = 60) => Array.from({ length: n }, (_, i) => { const t = i / (n - 1); const [x, y, p] = f(t); return { x, y, pressure: p ?? 0.5, t: i * 8 }; });
    const wave = (y0, amp = 12) => (t) => [20 + t * 160, y0 + Math.sin(t * 9) * amp, 0.25 + 0.75 * Math.sin(t * 3.1) ** 2];
    let n = 0;
    const S = (o) => ({ id: 's' + n++, tool: 'pen', color: '#1f2937', width: 2, opacity: 1, penStyle: 'fountain', ...o });
    const rect = (x, y, w, h) => [{ x, y, pressure: 0.5 }, { x: x + w, y, pressure: 0.5 }, { x: x + w, y: y + h, pressure: 0.5 }, { x, y: y + h, pressure: 0.5 }];
    const cases = {
      fountain: [S({ points: pts(wave(40)), modeled: 'proportional' })],
      fountainRaw: [S({ points: pts(wave(40)) })],
      ballpoint: [S({ penStyle: 'ballpoint', points: pts(wave(40)) })],
      highlighter: [S({ tool: 'highlighter', color: '#facc15', width: 3, penStyle: 'ballpoint', points: pts(wave(40, 4)) })],
      translucent: [S({ penStyle: 'ballpoint', width: 4, opacity: 0.5, points: pts((t) => [40 + 120 * Math.cos(t * 6.28 * 1.5), 40 + 25 * Math.sin(t * 6.28 * 1.5)], 80) })],
      dashed: [S({ isShape: true, lineStyle: 'dashed', points: pts((t) => [20 + t * 160, 20 + t * 40], 2) })],
      dotted: [S({ isShape: true, lineStyle: 'dotted', points: pts((t) => [20 + t * 160, 60 - t * 40], 2) })],
      penDashed: [S({ lineStyle: 'dashed', points: pts(wave(40)) })],
      penDotted: [S({ lineStyle: 'dotted', points: pts(wave(40)) })],
      penDashDot: [S({ lineStyle: 'dashdot', penStyle: 'ballpoint', points: pts(wave(40)) })],
      arrow: [S({ isShape: true, arrow: true, width: 3, points: pts((t) => [20 + t * 150, 40], 2) })],
      solidFill: [S({ isShape: true, closed: true, fill: 'solid', color: '#2563eb', points: rect(30, 10, 120, 60) })],
      hatch: [S({ isShape: true, closed: true, fill: 'crosshatch', color: '#dc2626', points: rect(30, 10, 120, 60) })],
      hole: [S({ tool: 'highlighter', color: '#22c55e', width: 6, penStyle: 'ballpoint', points: pts((t) => [10 + t * 180, 40], 2) }), S({ isShape: true, closed: true, fill: 'hole', points: rect(60, 15, 60, 50) })],
      curve: [S({ isShape: true, shapeKind: 'curve', closed: true, fill: 'solid', color: '#7c3aed', points: [{ x: 30, y: 40, pressure: 0.5 }, { x: 100, y: 10, pressure: 0.5 }, { x: 170, y: 40, pressure: 0.5 }, { x: 100, y: 70, pressure: 0.5 }] })],
      point: [S({ isShape: true, shapeKind: 'point', width: 3, points: [{ x: 100, y: 40, pressure: 0.5 }] })],
    };
    const gl = mode === 'glcompare' ? GlInk.create() : null;
    if (mode === 'glcompare' && !gl) return { error: 'no webgl2' };
    if (mode === 'svgcompare') delete cases.hole;
    const res = {};
    for (const [name, strokes] of Object.entries(cases)) {
      res[name] = [];
      for (const k of mode === 'thumbcompare' ? [0.2, 0.4, 0.8] : [1.5, 4, 10]) {
        const W = Math.round(200 * k), H = Math.round(80 * k);
        const c2 = document.createElement('canvas'); c2.width = W; c2.height = H;
        const ctx = c2.getContext('2d'); ctx.setTransform(k, 0, 0, k, 0, 0); drawStrokes(ctx, strokes, {});
        const c3 = document.createElement('canvas'); c3.width = W; c3.height = H;
        const x3 = c3.getContext('2d');
        if (gl) {
          gl.setStrokes([strokes]); gl.resize(W, H); gl.draw({ scale: k, ox: 0, oy: 0 });
          x3.drawImage(gl.canvas, 0, 0);
        } else if (mode === 'thumbcompare') {
          const vals = strokes.flatMap((s) => s.points.flatMap((q) => [q.x, q.y, q.pressure, q.t ?? null, null, null]));
          const meta = { x: 0, y: 0, scale: k, width: W, height: H, strokes: strokes.map(({ points, ...s }) => ({ ...s, n: points.length })) };
          const img = new Image();
          img.src = `data:image/png;base64,${await window.__inkPicture(JSON.stringify(meta), vals)}`;
          await img.decode();
          x3.drawImage(img, 0, 0);
        } else {
          // VectorInk's order: highlighters, fills, ink.
          const hl = strokes.filter((s) => s.tool === 'highlighter'), ink = strokes.filter((s) => s.tool !== 'highlighter');
          const body = hl.map((s) => strokeSvgParts(s).ink).join('') + ink.map((s) => strokeSvgParts(s).fill).join('') + ink.map((s) => strokeSvgParts(s).ink).join('');
          const img = new Image();
          img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 200 80">${body}</svg>`);
          await img.decode();
          x3.drawImage(img, 0, 0);
        }
        if (window.__dumpCase === name && k === 10) window.__dump = [c2.toDataURL(), c3.toDataURL()];
        const a = ctx.getImageData(0, 0, W, H).data, b = x3.getImageData(0, 0, W, H).data;
        let sum = 0, big = 0, inked = 0, wa = 0, wb = 0;
        for (let i = 0; i < a.length; i += 4) {
          // Composited over white.
          let d = 0;
          for (let ch = 0; ch < 3; ch++) {
            const va = 255 - (a[i + 3] / 255) * (255 - a[i + ch]), vb = 255 - (b[i + 3] / 255) * (255 - b[i + ch]);
            d = Math.max(d, Math.abs(va - vb));
          }
          wa += a[i + 3];
          wb += b[i + 3];
          if (a[i + 3] > 0 || b[i + 3] > 0) { inked++; sum += d; if (d > 64) big++; }
        }
        res[name].push(`x${k}: ${(sum / Math.max(1, inked)).toFixed(1)} / ${((100 * big) / Math.max(1, inked)).toFixed(1)}%${mode === 'thumbcompare' ? ` ink ${(wb / wa).toFixed(2)}` : ''}`);
      }
    }
    return res;
  }, mode);
  for (const [k, v] of Object.entries(out)) console.log(`${mode} ${k.padEnd(12)} ${Array.isArray(v) ? v.join('   ') : v}`);
  if (process.env.BENCH_DUMP && arg('shots')) {
    const urls = await page.evaluate(() => window.__dump);
    if (urls) urls.forEach((u, i) => writeFileSync(join(arg('shots'), `${mode}-${process.env.BENCH_DUMP}-${i ? 'other' : 'canvas'}.png`), Buffer.from(u.split(',')[1], 'base64')));
  }
}
// Not in the default run (run it alone: it installs a stand-in iOS shell): --only rustcore, the app's
// Rust library (crates/native) as the page uses it on the devices. The stand-in answers the shell's
// `rust` command with the real library (opennote_native_cli, built here for the PC). Opening the
// note must have Rust compute every stroke's drawn line before the GPU ink is prepared
// (`rust-geometry` in the crash log, then `gl-ready`), and Settings > Diagnostics' Rust check must
// find Rust's lines equal to TypeScript's (to 1e-4 px).
// Not in the default run (run it alone: it installs a stand-in iOS shell with a native canvas):
// --only nativecanvas [--shots <dir>]. The shell's canvas is opennote_native_cli --serve, a running
// offscreen host as the apps keep one; the page's rust bridge reaches it. With the native canvas
// on, opening the note must give the canvas the note's ink (canvasStats: capsules), and the
// canvas's picture must show ink where the page would draw it (the page's own drawing hides).
if (ONLY.has('nativecanvas')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const W = vp.width * dpr, H = vp.height * dpr;
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(W), String(H), '--tick', '60'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeUInt32LE(m.length);
    b.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([a, m, b, req]));
  });
  const meta = (reply) => JSON.parse(reply.subarray(4, 4 + reply.readUInt32LE(0)).toString());
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
  });
  // BENCH_THEME=dark|oled|…: the UI theme (the desk, toolbars) the canvas must show through.
  if (process.env.BENCH_THEME) await page.evaluate((t) => { const s = JSON.parse(localStorage.getItem('opennote_settings_v2') || '{}'); s.theme = t; localStorage.setItem('opennote_settings_v2', JSON.stringify(s)); }, process.env.BENCH_THEME);
  await reopen();
  // --zsteps N: zoomed in N steps (Ctrl+=) first (the owner writes zoomed in; 8 steps: about 500%).
  for (let i = 0; i < Number(arg('zsteps', 0)); i++) {
    await page.keyboard.press('Control+Equal');
    await sleep(150);
  }
  await sleep(3000);
  const stats = meta(await rust('canvasStats', framed({})));
  const log = await page.evaluate(() => (JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs ?? []).filter((c) => c.kind === 'canvas-status' || c.kind === 'canvas-scene'));
  const strokes = await page.evaluate(() => document.querySelectorAll('[data-ink-key]').length);
  const snap = await rust('canvasSnapshot', framed({}));
  const px = snap.subarray(4 + snap.readUInt32LE(0));
  // Ink: dark pixels (the bench note is black handwriting on white paper over a grey desk).
  let ink = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] < 90 && px[i + 1] < 90 && px[i + 2] < 90) ink++;
  console.log(`nativecanvas stats ${JSON.stringify(stats)}`);
  console.log(`nativecanvas page log ${JSON.stringify(log)}; page ink layers in the DOM: ${strokes}`);
  console.log(`nativecanvas canvas picture ${W}x${H}: ${ink} ink pixels${stats.capsules > 0 && ink > 1000 ? '' : '  FAIL'}`);
  if (!(stats.capsules > 0 && ink > 1000)) process.exitCode = 1;

  // What the user sees: the page (see-through where it lets the canvas show) over the canvas's
  // picture. `cover`: the part of the note area the page paints opaquely (it hides the canvas).
  const seen = async (name) => {
    const s = await rust('canvasSnapshot', framed({}));
    const pic = Buffer.from(s.subarray(4 + s.readUInt32LE(0))).toString('base64');
    const shot = (await page.screenshot({ omitBackground: true })).toString('base64');
    const cpage = await ctx.newPage();
    const out = await cpage.evaluate(async ([pic, shot, w, h]) => {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const x = c.getContext('2d');
      const bin = atob(pic), arr = new Uint8ClampedArray(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const img = new Image(); img.src = 'data:image/png;base64,' + shot; await img.decode();
      const o = document.createElement('canvas'); o.width = w; o.height = h;
      const ox = o.getContext('2d'); ox.drawImage(img, 0, 0, w, h);
      const top = ox.getImageData(0, 0, w, h).data;
      x.putImageData(new ImageData(arr, w, h), 0, 0);
      x.drawImage(img, 0, 0, w, h);
      const d = x.getImageData(0, 0, w, h).data;
      // The note area: below the toolbar (top 70 css px), the whole width.
      let cover = 0, n = 0;
      for (let y = 140; y < h; y += 4) for (let xx = 0; xx < w; xx += 4) { n++; if (top[(y * w + xx) * 4 + 3] > 250) cover++; }
      return { cover: cover / n, url: c.toDataURL(), px: Array.from(d) };
    }, [pic, shot, W, H]);
    await cpage.close();
    if (arg('shots')) writeFileSync(join(arg('shots'), `nativecanvas-seen-${name}.png`), Buffer.from(out.url.split(',')[1], 'base64'));
    return out;
  };
  const dark = (px, x0, y0, x1, y1) => {
    let k = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * W + x) * 4; if (px[i] < 90 && px[i + 1] < 90 && px[i + 2] < 90) k++; }
    return k;
  };
  const before = await seen('open');
  const opened = dark(before.px, 0, 140, W, H);
  console.log(`nativecanvas seen (page over canvas): page covers ${(100 * before.cover).toFixed(1)}% of the note area, ${opened} ink pixels${before.cover < 0.05 && opened > 1000 ? '' : '  FAIL'}`);
  if (!(before.cover < 0.05 && opened > 1000)) process.exitCode = 1;
  // A pen stroke written and lifted: the page hides its own copy, so it must show on the canvas.
  const box = [300, 560, 520, 640]; // css px, a zigzag inside
  const capsBefore = meta(await rust('canvasStats', framed({}))).capsules;
  const scenesBefore = await page.evaluate(() => (JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs ?? []).filter((c) => c.kind === 'canvas-scene').length);
  await mouse('mousePressed', box[0], box[1] + 40);
  for (let i = 1; i <= 40; i++) {
    await mouse('mouseMoved', box[0] + ((box[2] - box[0]) * i) / 40, box[1] + (i % 2 ? 0 : 80));
    await sleep(8);
  }
  await mouse('mouseReleased', box[2], box[1] + 80);
  await sleep(2500);
  const stAfter = meta(await rust('canvasStats', framed({})));
  const capsAfter = stAfter.capsules;
  console.log(`nativecanvas pages: ${stAfter.pages?.held} scenes held, ${stAfter.pages?.drawn} placements drawn, ${stAfter.pages?.visibleMissing} in view without ink; ${(stAfter.pages?.ids ?? []).join(', ')}`);
  const after = await seen('written');
  const r = box.map((v) => v * dpr);
  const gained = dark(after.px, r[0], r[1], r[2], r[3]) - dark(before.px, r[0], r[1], r[2], r[3]);
  console.log(`nativecanvas written stroke: canvas capsules ${capsBefore} -> ${capsAfter}, ${gained} more ink pixels where it was written${capsAfter > capsBefore && gained > 300 ? '' : '  FAIL'}`);
  if (!(capsAfter > capsBefore && gained > 300)) process.exitCode = 1;
  // The lift sends the new stroke alone: the canvas keeps the others' geometry (rs.22-25 sent and
  // rebuilt the whole note at every stroke).
  const scenes = await page.evaluate(() => (JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs ?? []).filter((c) => c.kind === 'canvas-scene'));
  const lift = scenes[scenes.length - 1];
  console.log(`nativecanvas scenes: open ${scenes[0]?.sent} strokes sent in ${scenes[0]?.ms} ms; the lift ${lift?.sent} of ${lift?.strokes} in ${lift?.ms} ms${scenes.length > 1 && lift.sent <= 2 ? '' : '  FAIL'}`);
  if (!(scenes.length > 1 && lift.sent <= 2)) process.exitCode = 1;
  // One call for the stroke: 3.0.4 sent its sheet again right after, with nothing new.
  const forStroke = scenes.slice(scenesBefore);
  console.log(`nativecanvas scene calls for the stroke: ${forStroke.length} (${forStroke.map((c) => `sent ${c.sent} in ${c.ms} ms`).join(', ')})${forStroke.length === 1 ? '' : '  FAIL'}`);
  if (forStroke.length !== 1) process.exitCode = 1;
  // A finger starting an erase that a second finger turns into a gesture (a two-finger undo tap):
  // the live canvas it claimed goes too (3.0.4 kept a screen-sized one until the next stroke).
  await page.click('[title^="Eraser"]');
  await touch('touchStart', [[400, 760]]);
  await sleep(60);
  await touch('touchMove', [[404, 764]]);
  await sleep(30);
  await touch('touchStart', [[400, 760], [520, 760]]);
  await sleep(60);
  await touch('touchEnd', []);
  await sleep(400);
  const liveCanvases = await page.evaluate(() => [...document.querySelectorAll('canvas')].filter((c) => c.width * c.height > 1).map((c) => `${c.width}x${c.height}`));
  console.log(`nativecanvas canvases after an eraser touch cancelled by a second finger: ${liveCanvases.length ? liveCanvases.join(' ') : 'none'}${liveCanvases.length ? '  FAIL' : ''}`);
  if (liveCanvases.length) process.exitCode = 1;
  // The eraser's hover ring (Pencil hover, a mouse here) and the pen going away: the canvas goes.
  for (let i = 0; i < 6; i++) {
    await mouse('mouseMoved', 400 + i * 10, 760);
    await sleep(30);
  }
  const hovering = await page.evaluate(() => [...document.querySelectorAll('canvas')].filter((c) => c.width * c.height > 1).length);
  await mouse('mouseMoved', 400, 2);
  await sleep(400);
  const leftCanvases = await page.evaluate(() => [...document.querySelectorAll('canvas')].filter((c) => c.width * c.height > 1).map((c) => `${c.width}x${c.height}`));
  console.log(`nativecanvas eraser hover: ${hovering} canvas while hovering, after the pen left ${leftCanvases.length ? leftCanvases.join(' ') : 'none'}${leftCanvases.length || !hovering ? '  FAIL' : ''}`);
  if (leftCanvases.length || !hovering) process.exitCode = 1;
  // A big selection: a lasso round most of the screen (what it shows, what it costs).
  {
    await page.click('[title^="Lasso"]');
    await sleep(200);
    const vw = page.viewportSize();
    const cx = vw.width / 2, cy = vw.height / 2, rx = vw.width * 0.42, ry = vw.height * 0.38;
    await mouse('mousePressed', cx + rx, cy);
    for (let i = 1; i <= 80; i++) {
      const a = (i / 80) * Math.PI * 2;
      await mouse('mouseMoved', cx + Math.cos(a) * rx, cy + Math.sin(a) * ry);
      await sleep(6);
    }
    await mouse('mouseReleased', cx + rx, cy);
    await sleep(900);
    const big = await page.evaluate(() => {
      const cs = [...document.querySelectorAll('canvas')].filter((c) => c.width * c.height > 1);
      return { canvases: cs.length, mb: Math.round(cs.reduce((n, c) => n + c.width * c.height * 4, 0) / 1048576), handles: document.querySelectorAll('[data-resize]').length };
    });
    console.log(`nativecanvas big selection: ${JSON.stringify(big)}`);
    if (arg('shots')) await page.screenshot({ path: join(arg('shots'), 'big-selection.png') });
    await seen('big-selection');
    // Dropped again: the cast's stroke below is written where the selection lay (pressed inside a
    // selection, the pen moves it instead of writing).
    await page.keyboard.press('Escape');
    await sleep(300);
  }
  // Cast to PC: a browser opening the cast's address gets the viewer, which shows the note as
  // the canvas holds it (paper and ink near the view), placed as the device's screen shows it.
  // 3.0.1-3.0.5 reset the connection, and the viewer had no note to show (a made-up blank page).
  {
    const ms = meta(await rust('mirrorStart', framed({ port: 38471 })));
    const viewer = await browser.newPage({ viewport: { width: 960, height: 680 } });
    const viewerErrors = [];
    viewer.on('pageerror', (e) => viewerErrors.push(String(e.message ?? e)));
    viewer.on('console', (m) => m.type() === 'error' && viewerErrors.push(m.text()));
    let error = null;
    try {
      await viewer.goto(`http://127.0.0.1:${ms.port}/?pin=${ms.pin}`, { timeout: 5000 });
    } catch (e) {
      error = String(e.message ?? e).split('\n')[0];
    }
    // The pixel checks on the device's whole screen; the motion below fills the window's width.
    if (!error) await viewer.click('#btn-fit');
    await sleep(1500);
    // The viewer's picture (a WebGL canvas: read from a screenshot, the HUD hidden): paper and
    // ink pixels (dark, not the window's own #111114 around the device's screen).
    const pixels = async () => {
      await viewer.evaluate(() => { document.getElementById('hud').style.visibility = 'hidden'; });
      const png = (await viewer.screenshot()).toString('base64');
      return viewer.evaluate(async (b64) => {
        document.getElementById('hud').style.visibility = '';
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const g = c.getContext('2d');
        g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, c.width, c.height).data;
        let ink = 0, paper = 0;
        for (let i = 0; i < d.length; i += 4) {
          const l = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2];
          if (l > 235) paper++;
          else if (l < 110 && !(Math.abs(d[i] - 17) <= 1 && Math.abs(d[i + 1] - 17) <= 1 && Math.abs(d[i + 2] - 20) <= 1)) ink++;
        }
        return { ink, paper };
      }, png);
    };
    const seen = error ? null : { ...(await pixels()), ...(await viewer.evaluate(() => ({ status: document.getElementById('status-label')?.textContent, hud: `${document.getElementById('stat-fps')?.textContent} ${document.getElementById('stat-pkt')?.textContent}` }))) };
    if (arg('shots')) await viewer.screenshot({ path: join(arg('shots'), 'cast-viewer.png') });
    // A whole redraw (a pinch redraws each frame it moves): the window resized 20 times.
    await viewer.bringToFront();
    const drawMs = error ? NaN : await viewer.evaluate(async () => {
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      await frame();
      const t0 = performance.now();
      for (let i = 0; i < 20; i++) {
        window.dispatchEvent(new Event('resize'));
        await frame();
      }
      return (performance.now() - t0) / 20;
    });
    console.log(`nativecanvas cast: a frame with a whole redraw ${drawMs.toFixed(1)} ms`);
    // A stroke written while the viewer watches reaches it (the snapshot sent again).
    let gainedOnPc = 0;
    if (!error) {
      await page.bringToFront();
      await page.click('[title^="Pen"]').catch(() => {});
      await mouse('mousePressed', 300, 1000);
      for (let i = 1; i <= 30; i++) {
        await mouse('mouseMoved', 300 + i * 8, 1000 + (i % 2 ? 0 : 60));
        await sleep(8);
      }
      await mouse('mouseReleased', 540, 1060);
      await sleep(1200);
      await viewer.bringToFront();
      await sleep(300);
      const after = (await pixels()).ink;
      gainedOnPc = after - seen.ink;
      console.log(`nativecanvas cast: a stroke written while casting adds ${gainedOnPc} ink pixels on the PC${gainedOnPc > 200 ? '' : '  FAIL'}`);
    }
    // Motion on a large window: the camera moved at 120 Hz (a pan with a zoom), the viewer's
    // drawn frames and their cost (3.0.6 drew every capsule as a vector for each packet).
    if (!error) {
      await viewer.setViewportSize({ width: 1920, height: 1080 });
      await viewer.click('#btn-fit');
      await viewer.bringToFront();
      await viewer.evaluate(() => { window.__castRecord = []; });
      const t0 = Date.now();
      for (let i = 0; Date.now() - t0 < 2500; i++) {
        const u = (Date.now() - t0) / 2500;
        const k = 2 * (1 + 0.5 * Math.sin(u * Math.PI));
        await rust('canvasFrame', framed({ surface: [k, -200 * u, -1800 * u], keep: true }));
        await sleep(8);
      }
      await sleep(400);
      const rec = await viewer.evaluate(() => window.__castRecord);
      const moving = rec.filter(([t]) => t <= rec[rec.length - 1][0] - 300);
      const gaps = moving.slice(1).map(([t], i) => t - moving[i][0]).sort((a, b) => a - b);
      const costs = moving.map(([, c]) => c).sort((a, b) => a - b);
      const q = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : NaN);
      const fps = moving.length / ((moving[moving.length - 1]?.[0] - moving[0]?.[0]) / 1000);
      console.log(`nativecanvas cast motion 1920x1080: ${fps.toFixed(0)} fps drawn, gaps p50 ${q(gaps, 0.5)?.toFixed(1)} p95 ${q(gaps, 0.95)?.toFixed(1)} max ${gaps[gaps.length - 1]?.toFixed(1)} ms, draw p50 ${q(costs, 0.5)?.toFixed(1)} p95 ${q(costs, 0.95)?.toFixed(1)} max ${costs[costs.length - 1]?.toFixed(1)} ms`);
      if (arg('shots')) await viewer.screenshot({ path: join(arg('shots'), 'cast-viewer-wide.png') });
    }
    if (viewerErrors.length) console.log(`nativecanvas cast: viewer errors: ${viewerErrors.slice(0, 3).join(' | ')}  FAIL`);
    const ok = !error && !viewerErrors.length && seen && seen.ink > 1000 && seen.paper > 50000 && gainedOnPc > 200;
    console.log(`nativecanvas cast: ${error ? `the page did not open: ${error}` : `viewer "${seen.status}" (${seen.hud}), ${seen.paper} paper and ${seen.ink} ink pixels`}${ok ? '' : '  FAIL'}`);
    if (!ok) process.exitCode = 1;
    await viewer.close();
    // The rate it can reach: a browser without vsync or a frame-rate limit (headless Chromium's
    // is 60), the same motion, the other viewer closed. A 144 Hz screen needs every frame within
    // 6.9 ms. Run with the GPU (BENCH_GPU, CLAUDE.md): headless WebGL is software otherwise.
    if (!error) {
      const fast = await chromium.launch({ executablePath, headless: !HEADED, args: ['--enable-gpu-rasterization', '--ignore-gpu-blocklist', '--disable-gpu-vsync', '--disable-frame-rate-limit', ...gpuArgs] });
      const v2 = await fast.newPage({ viewport: { width: 2560, height: 1440 } });
      await v2.goto(`http://127.0.0.1:${ms.port}/?pin=${ms.pin}`, { timeout: 5000 });
      await sleep(1500);
      await v2.evaluate(() => {
        window.__castRecord = [];
        window.__rafs = 0;
        const tick = () => { window.__rafs++; requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
      });
      const t1 = Date.now();
      while (Date.now() - t1 < 2500) {
        const u = (Date.now() - t1) / 2500;
        const k = 2 * (1 + 0.5 * Math.sin(u * Math.PI));
        await rust('canvasFrame', framed({ surface: [k, -200 * u, -1800 * u], keep: true }));
        await sleep(4);
      }
      const r2 = await v2.evaluate(() => window.__castRecord);
      const rafs = await v2.evaluate(() => window.__rafs);
      console.log(`nativecanvas cast unlimited: ${(rafs / ((Date.now() - t1) / 1000)).toFixed(0)} frames/s offered by the browser`);
      const mv = r2.filter(([t]) => t <= r2[r2.length - 1][0] - 300);
      const g2 = mv.slice(1).map(([t], i) => t - mv[i][0]).sort((a, b) => a - b);
      const c2 = mv.map(([, c]) => c).sort((a, b) => a - b);
      const q2 = (a, p) => a[Math.min(a.length - 1, Math.floor(a.length * p))];
      const fps2 = mv.length / ((mv[mv.length - 1][0] - mv[0][0]) / 1000);
      // Only with the GPU: headless WebGL draws in software (a few dozen fps).
      const ok2 = !gpuArgs.length || (fps2 >= 144 && q2(g2, 0.95) <= 6.9);
      console.log(`nativecanvas cast unlimited 2560x1440: ${fps2.toFixed(0)} fps drawn, gaps p95 ${q2(g2, 0.95).toFixed(1)} max ${g2[g2.length - 1].toFixed(1)} ms, draw p50 ${q2(c2, 0.5).toFixed(2)} p95 ${q2(c2, 0.95).toFixed(2)} max ${c2[c2.length - 1].toFixed(2)} ms${ok2 ? '' : '  FAIL'}`);
      if (!ok2) process.exitCode = 1;
      await fast.close();
    }
    await rust('mirrorStop', framed({}));
  }
  if (arg('shots')) {
    await page.setContent('<canvas id=c></canvas>');
    await page.evaluate(([b64, w, h]) => {
      const c = document.getElementById('c'); c.width = w; c.height = h;
      const bin = atob(b64), arr = new Uint8ClampedArray(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      c.getContext('2d').putImageData(new ImageData(arr, w, h), 0, 0);
    }, [Buffer.from(px).toString('base64'), W, H]);
    await page.locator('#c').screenshot({ path: join(arg('shots'), 'nativecanvas.png') });
  }
  shell.stdin.end();
}

// Not in the default run (run it alone: it installs a stand-in iOS shell with a native canvas):
// --native --only nativeimages [--shots <dir>]. docs/rust-native-canvas.md N4 (rust/MAP.md C2): a
// note of pictures (a PNG photo, a JPEG turned 37°, a PNG with alpha, a cropped and flipped copy
// turned 90°, the photo again turned 180° (one file), a GIF, a large JPEG shown small, two
// Notability-style SVG stickies, one turned) with ink under and over them, drawn by the page itself
// (the native canvas off: <img>, CSS paper, vector ink) and by the native canvas (the stand-in
// shell, opennote_native_cli --serve: the page over the canvas's picture), at zoom 1 (the whole
// note) and 2.5 and 5 (each picture centred). Per picture: the canvas's picture against the page's
// placed within 0.5 device px (sub-pixel registration of the two over the picture and its edges),
// the mean absolute difference inside it under 2% of 255, and nothing missing.
if (ONLY.has('nativeimages')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const W = vp.width * dpr, H = vp.height * dpr;
  // The pictures, made by the browser as the app makes them (canvas toDataURL; images.ts solidImage).
  const GIF = 'R0lGODdhMAAwAIEAAPr69R5ayOY8KCigRiwAAAAAMAAwAEAI7QABCBxIsKDBgwgTHgzAsKHDhw4LCphIsSJFhQAgaoQIwKLHjxcxijwI0uJIkQNSqlyp8uRIljBjymwpcqNNhi5P3rQpsKRPhDs39vQJMqdClkaTzlyaMikAplCjDnBKNWlQjQg/6rz6cCBRjwm5dv1acqHYhh3JajV4Fu1QtQKqIpwqEazcgzPvopTaVK9AvkudAh7st7Dhw4iptsV5eHEAg0RrLiYIV6Hjt3Djmm2bNnPIgpc9V9x8trNo0mJNe0bNFXPlxK8Te/2ZmKbsozBv4w2s+6lU2YP7+g2OVC5xmYKP836pPGrv57oDAgA7';
  const files = await page.evaluate(() => {
    const scene = (w, h, seed) => {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const x = c.getContext('2d');
      const g = x.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, `hsl(${seed},70%,75%)`); g.addColorStop(1, `hsl(${seed + 140},60%,35%)`);
      x.fillStyle = g; x.fillRect(0, 0, w, h);
      x.fillStyle = `hsl(${seed + 60},80%,45%)`; x.beginPath(); x.arc(w * 0.3, h * 0.4, h * 0.22, 0, 7); x.fill();
      x.fillStyle = '#fff'; x.fillRect(w * 0.55, h * 0.15, w * 0.3, h * 0.25);
      x.strokeStyle = '#202040'; x.lineWidth = Math.max(2, w / 80);
      for (let i = 0; i < 6; i++) { x.beginPath(); x.moveTo(w * 0.1, h * (0.6 + i * 0.06)); x.lineTo(w * 0.9, h * (0.55 + i * 0.07)); x.stroke(); }
      x.fillStyle = '#111'; x.font = `bold ${Math.round(h / 7)}px sans-serif`; x.fillText('OpenNote', w * 0.52, h * 0.52);
      return c;
    };
    const photo = scene(320, 240, 200).toDataURL('image/png');
    const jpeg = scene(320, 240, 20).toDataURL('image/jpeg', 0.9);
    const big = scene(2048, 1536, 290).toDataURL('image/jpeg', 0.9);
    const a = document.createElement('canvas'); a.width = a.height = 200;
    const ax = a.getContext('2d');
    ax.fillStyle = 'rgba(200,40,120,0.6)'; ax.beginPath(); ax.arc(100, 100, 80, 0, 7); ax.fill();
    ax.strokeStyle = '#1060c0'; ax.lineWidth = 14; ax.beginPath(); ax.arc(100, 100, 50, 0, 7); ax.stroke();
    const alpha = a.toDataURL('image/png');
    // A crop of the photo, flipped as images.ts loadPicture does for an imported picture.
    const src = scene(320, 240, 200);
    const f = document.createElement('canvas'); f.width = 240; f.height = 150;
    const fx = f.getContext('2d');
    fx.setTransform(-1, 0, 0, 1, f.width, 0);
    fx.drawImage(src, 40, 50, 240, 150, 0, 0, 240, 150);
    const cropped = f.toDataURL('image/png');
    const solid = (color, w, h, radius = 0) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w.toFixed(2)} ${h.toFixed(2)}" preserveAspectRatio="none"><rect width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx="${radius.toFixed(2)}" fill="${color}"/></svg>`)}`;
    return { photo, jpeg, big, alpha, cropped, sticky: solid('#FFF48E', 180, 120, 12), box: solid('#A0D8F0', 150, 90, 0) };
  });
  files.gif = `data:image/gif;base64,${GIF}`;
  const T = 1700000000000;
  const pics = [
    ['photo', files.photo, 60, 140, 160, 120, 0],
    ['jpeg37', files.jpeg, 300, 140, 160, 120, 37],
    ['alpha', files.alpha, 560, 130, 130, 130, 0],
    ['cropflip90', files.cropped, 70, 360, 160, 100, 90],
    ['photo180', files.photo, 310, 350, 120, 90, 180],
    ['gif', files.gif, 560, 340, 96, 96, 0],
    ['bigjpeg', files.big, 560, 560, 200, 150, 0],
    ['sticky', files.sticky, 60, 560, 180, 120, 0],
    ['box20', files.box, 300, 580, 150, 90, 20],
  ];
  const imageBlocks = pics.map(([id, dataUrl, x, y, width, height, rotation], i) => ({ id, x, y, width, height, dataUrl, ...(rotation ? { rotation } : {}), createdAt: T + i * 10 }));
  const line = (id, y0, t, color) => ({
    id, tool: 'pen', color, width: 3, opacity: 1, penStyle: 'ballpoint', createdAt: t,
    points: Array.from({ length: 60 }, (_, i) => ({ x: 40 + i * 12, y: y0 + 18 * Math.sin(i / 4), pressure: 0.5, t: i * 8 })),
  });
  // Under the first row of pictures (made before them), over the stickies (made after).
  const strokes = [line('ink_under', 200, T - 1000, '#c01010'), line('ink_over', 610, T + 1000, '#103090')];
  const note = {
    id: 'doc_images', title: 'Images note', createdAt: Date.now(), updatedAt: Date.now(), paperStyle: 'blank', paperColor: 'white', schemaVersion: 3,
    pages: [{ id: 'page_images', pageNumber: 1, strokes, latexBlocks: [], textBlocks: [], imageBlocks }],
  };
  await page.evaluate(async (n) => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise((res, rej) => { const tx = db.transaction('notes', 'readwrite'); tx.objectStore('notes').put(n); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  }, note);

  // The views: the whole note at zoom 1, each picture centred at 2.5 and 5.
  const views = [{ name: 'z1', zoom: 1, cx: 0, cy: 0 }];
  for (const z of [2.5, 5]) for (const [id, , x, y, w, h] of pics) views.push({ name: `z${z}-${id}`, zoom: z, cx: x + w / 2 - vp.width / 2 / z, cy: y + h / 2 - vp.height / 2 / z, only: id });
  const openAt = async (v, native) => {
    await page.evaluate((v) => localStorage.setItem('opennote_note_views_v1', JSON.stringify({ doc_images: { zoom: v.zoom, cx: v.cx, cy: v.cy, fit: null, at: Date.now() } })), v);
    await page.reload();
    await page.getByText('Images note').first().click();
    await sleep(1500);
    if (native) {
      // The stand-in shell draws only for a snapshot: without one the page finds a canvas that has
      // presented nothing and draws the note itself.
      await rust('canvasSnapshot', framed({}));
      // The page hides each <img> once the canvas has decoded its file.
      for (let i = 0; i < 100 && (await page.evaluate(() => document.querySelectorAll('img[data-image]').length)) > 0; i++) await sleep(100);
    }
    await sleep(600);
  };
  // Where each picture is on screen (device px): its box's centre and scale, from the page's own
  // element (an <img>, or the box the page keeps for a picture the canvas draws).
  const geometry = () => page.evaluate(([pics, dpr]) => {
    const view = [...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 200 && getComputedStyle(d).overflow === 'auto')?.getBoundingClientRect();
    return {
      clip: view ? [view.left * dpr, view.top * dpr, view.right * dpr, view.bottom * dpr] : null,
      pics: pics.map(([id, , , , w, h, rot]) => {
        const el = document.querySelector(`[data-image="${id}"], [data-native-image="${id}"]`);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const a = (rot * Math.PI) / 180;
        const s = (r.width / (w * Math.abs(Math.cos(a)) + h * Math.abs(Math.sin(a)))) * dpr;
        return { id, cx: (r.left + r.width / 2) * dpr, cy: (r.top + r.height / 2) * dpr, s, w, h, rot };
      }),
    };
  }, [pics, dpr]);

  const pageShots = [];
  for (const v of views) {
    await openAt(v, false);
    pageShots.push({ shot: (await page.screenshot()).toString('base64'), geo: await geometry() });
  }

  // The native canvas: the stand-in shell (as in --only nativecanvas).
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(W), String(H)], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeUInt32LE(m.length);
    b.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([a, m, b, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const meta = (reply) => JSON.parse(reply.subarray(4, 4 + reply.readUInt32LE(0)).toString());
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
  });

  const cpage = await ctx.newPage();
  let worstShift = 0, worstMad = 0, fails = 0, checked = 0;
  for (let vi = 0; vi < views.length; vi++) {
    const v = views[vi];
    await openAt(v, true);
    const snap = await rust('canvasSnapshot', framed({}));
    const canvasPx = Buffer.from(snap.subarray(4 + snap.readUInt32LE(0))).toString('base64');
    const over = (await page.screenshot({ omitBackground: true })).toString('base64');
    const shown = await page.evaluate(() => document.querySelectorAll('img[data-image]').length);
    const { shot, geo } = pageShots[vi];
    const res = await cpage.evaluate(async ([canvasPx, over, shot, geo, only, w, h, shots]) => {
      const load = async (b64) => { const i = new Image(); i.src = 'data:image/png;base64,' + b64; await i.decode(); return i; };
      const nat = document.createElement('canvas'); nat.width = w; nat.height = h;
      const nx = nat.getContext('2d');
      const bin = atob(canvasPx), arr = new Uint8ClampedArray(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      nx.putImageData(new ImageData(arr, w, h), 0, 0);
      nx.drawImage(await load(over), 0, 0, w, h);
      const pg = document.createElement('canvas'); pg.width = w; pg.height = h;
      const px = pg.getContext('2d');
      px.drawImage(await load(shot), 0, 0, w, h);
      const A = nx.getImageData(0, 0, w, h).data, B = px.getImageData(0, 0, w, h).data;
      const [c0x, c0y, c1x, c1y] = geo.clip ?? [0, 0, w, h];
      const out = [];
      for (const p of geo.pics) {
        if (!p || (only && p.id !== only)) continue;
        const a = (p.rot * Math.PI) / 180, cs = Math.cos(a), sn = Math.sin(a);
        const hw = (p.w * p.s) / 2, hh = (p.h * p.s) / 2;
        const ex = hw * Math.abs(cs) + hh * Math.abs(sn) + 5, ey = hw * Math.abs(sn) + hh * Math.abs(cs) + 5;
        const x0 = Math.max(Math.ceil(c0x) + 3, Math.floor(p.cx - ex)), x1 = Math.min(Math.floor(c1x) - 3, Math.ceil(p.cx + ex));
        const y0 = Math.max(Math.ceil(c0y) + 3, Math.floor(p.cy - ey)), y1 = Math.min(Math.floor(c1y) - 3, Math.ceil(p.cy + ey));
        const inner = [], ring = [];
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
          const dx = x + 0.5 - p.cx, dy = y + 0.5 - p.cy;
          const lx = Math.abs(dx * cs + dy * sn), ly = Math.abs(-dx * sn + dy * cs);
          if (lx <= hw + 3 && ly <= hh + 3) ring.push(y * w + x);
          if (lx <= hw - 1.5 && ly <= hh - 1.5) inner.push(y * w + x);
        }
        if (inner.length < 50) continue;
        const sad = (sx, sy) => {
          let s = 0;
          for (const i of ring) {
            const j = i + sy * w + sx;
            s += Math.abs(A[j * 4] - B[i * 4]) + Math.abs(A[j * 4 + 1] - B[i * 4 + 1]) + Math.abs(A[j * 4 + 2] - B[i * 4 + 2]);
          }
          return s;
        };
        const grid = {};
        let best = [0, 0], bv = Infinity;
        for (let sy = -2; sy <= 2; sy++) for (let sx = -2; sx <= 2; sx++) { const v = (grid[`${sx},${sy}`] = sad(sx, sy)); if (v < bv) { bv = v; best = [sx, sy]; } }
        const g = (sx, sy) => grid[`${sx},${sy}`] ?? sad(sx, sy);
        const refine = (m, l, r) => { const d = l - 2 * m + r; return d > 0 ? Math.max(-0.5, Math.min(0.5, (l - r) / (2 * d))) : 0; };
        const [bx, by] = best;
        const fx = bx + refine(g(bx, by), g(bx - 1, by), g(bx + 1, by));
        const fy = by + refine(g(bx, by), g(bx, by - 1), g(bx, by + 1));
        let mad = 0, inkA = 0, inkB = 0;
        for (const i of inner) {
          mad += (Math.abs(A[i * 4] - B[i * 4]) + Math.abs(A[i * 4 + 1] - B[i * 4 + 1]) + Math.abs(A[i * 4 + 2] - B[i * 4 + 2])) / 3;
          if (765 - A[i * 4] - A[i * 4 + 1] - A[i * 4 + 2] > 24) inkA++;
          if (765 - B[i * 4] - B[i * 4 + 1] - B[i * 4 + 2] > 24) inkB++;
        }
        out.push({ id: p.id, shift: Math.hypot(fx, fy), dx: fx, dy: fy, mad: mad / inner.length, px: inner.length, missing: inkB > 100 && inkA < inkB * 0.5 });
      }
      let urls = null;
      if (shots) {
        const diff = document.createElement('canvas'); diff.width = w; diff.height = h;
        const dx = diff.getContext('2d'), d = dx.createImageData(w, h);
        for (let i = 0; i < A.length; i += 4) { const e = Math.min(255, 4 * (Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2])) / 3); d.data[i] = 255; d.data[i + 1] = d.data[i + 2] = 255 - e; d.data[i + 3] = 255; }
        dx.putImageData(d, 0, 0);
        urls = [nat.toDataURL(), pg.toDataURL(), diff.toDataURL()];
      }
      return { out, urls };
    }, [canvasPx, over, shot, geo, v.only ?? null, W, H, !!arg('shots')]);
    if (res.urls) ['native', 'page', 'diff'].forEach((k, i) => writeFileSync(join(arg('shots'), `nativeimages-${v.name}-${k}.png`), Buffer.from(res.urls[i].split(',')[1], 'base64')));
    for (const r of res.out) {
      checked++;
      const bad = r.shift > 0.5 || r.mad > 0.02 * 255 || r.missing;
      if (bad) fails++;
      worstShift = Math.max(worstShift, r.shift);
      worstMad = Math.max(worstMad, r.mad);
      console.log(`nativeimages ${v.name.padEnd(16)} ${r.id.padEnd(10)} placed ${r.shift.toFixed(2)} device px (${r.dx.toFixed(2)}, ${r.dy.toFixed(2)}), mean abs difference ${r.mad.toFixed(2)} (${((100 * r.mad) / 255).toFixed(2)}%) over ${r.px} px${r.missing ? ', MISSING' : ''}${bad ? '  FAIL' : ''}`);
    }
    if (shown) {
      fails++;
      console.log(`nativeimages ${v.name}: the page still draws ${shown} picture(s) itself FAIL`);
    }
  }
  const stats = meta(await rust('canvasStats', framed({})));
  console.log(`nativeimages canvas pictures ${JSON.stringify(stats.pictures)}, errors ${stats.errors}`);
  const want = 3 * pics.length;
  console.log(`nativeimages ${checked} picture views (want ${want}): worst placement ${worstShift.toFixed(2)} device px, worst mean abs difference ${worstMad.toFixed(2)} (${((100 * worstMad) / 255).toFixed(2)}% of 255)${fails || checked < want || stats.errors ? '  FAIL' : ''}`);
  if (fails || checked < want || stats.errors) process.exitCode = 1;
  await cpage.close();
  shell.stdin.end();
}

// Not in the default run (run it alone: it installs a stand-in iOS shell with a native canvas):
// --native --only nativepdf [--shots <dir>]. docs/native-editor.md S1: a note of PDF pages (Letter,
// A4 landscape) drawn by the page itself (pdf.js canvases, the native canvas off) and by the
// native canvas (PdfBackground `native`: the same drawings as pictures under the ink), the whole
// note at the fit zoom and page one's small text at 2.5x once the view rests (the sharp part).
// Between the bars, over the PDF: the mean absolute difference under 2% of 255, no page missing.
if (ONLY.has('nativepdf')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const { PDFDocument, PDFName, PDFString, StandardFonts, rgb } = await import('pdf-lib');
  const mk = await PDFDocument.create();
  const font = await mk.embedFont(StandardFonts.Helvetica);
  for (const [w, h, label] of [[612, 792, 'Page one: Letter'], [842, 595, 'Page two: A4 landscape']]) {
    const pg = mk.addPage([w, h]);
    pg.drawRectangle({ x: 20, y: 20, width: w - 40, height: h - 40, borderColor: rgb(0.1, 0.3, 0.8), borderWidth: 3 });
    pg.drawText(label, { x: 40, y: h - 80, size: 36, font, color: rgb(0, 0, 0) });
    for (let i = 0; i < 12; i++) pg.drawText(`line ${i + 1}: small text that must stay sharp when zoomed in`, { x: 40, y: h - 130 - i * 16, size: 9, font });
    pg.drawCircle({ x: w / 2, y: h / 3, size: 60, color: rgb(0.9, 0.2, 0.2) });
    // Annotations without an appearance of their own, as many readers write them: Rust draws them
    // as pdf.js does (pdf_annotations.rs); a FreeText (page two) only pdf.js can, so the page is its.
    const box = (y) => [40, y + 11, 300, y + 11, 40, y - 3, 300, y - 3];
    const annots = [
      { Subtype: 'Highlight', C: [1, 1, 0], QuadPoints: box(h - 130) },
      { Subtype: 'Underline', C: [1, 0, 0], QuadPoints: box(h - 162) },
      { Subtype: 'StrikeOut', C: [0, 0, 1], QuadPoints: box(h - 194) },
      { Subtype: 'Squiggly', C: [0, 0.6, 0], QuadPoints: box(h - 226) },
      { Subtype: 'Circle', C: [0, 0, 0], IC: [0.6, 0.8, 1], BS: { W: 5 }, Rect: [400, 60, 500, 120] },
      { Subtype: 'Ink', C: [0.5, 0, 0.5], CA: 0.5, BS: { W: 8 }, InkList: [[60, 60, 120, 110, 180, 60]], Rect: [50, 50, 190, 120] },
      ...(label.startsWith('Page two') ? [{ Subtype: 'FreeText', Contents: PDFString.of('A note on the page'), DA: PDFString.of('/Helv 18 Tf 0 g'), Rect: [500, 200, 780, 240] }] : []),
    ];
    pg.node.set(PDFName.of('Annots'), mk.context.obj(annots.map((a) => mk.context.obj({ Type: 'Annot', Rect: [40, h - 240, 300, h - 110], F: 4, ...a }))));
  }
  const pdfBytes = await mk.save();
  await page.reload();
  await sleep(2500);
  await page.locator('input[type=file]').first().setInputFiles({ name: 'PDF bench.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdfBytes) });
  await page.waitForSelector('[data-pdf-page]', { timeout: 20000 });
  await sleep(1500);
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const W = vp.width * dpr, H = vp.height * dpr;
  // The fit, and zoomed in (the keyboard's zoom, as pdfimport): the sharp part in view.
  const views = [{ name: 'fit', steps: 0 }, { name: 'zoomed', steps: 4 }];
  // The stand-in shell draws when asked (`tick`, native): the page's health check gives up on a
  // canvas that presents nothing for 3 s.
  const openAt = async (v, tick = async () => {}) => {
    await page.reload();
    // After the reload: leaving, the app saves the note's view (the last zoom) as it goes.
    await page.evaluate(() => localStorage.setItem('opennote_note_views_v1', '{}'));
    await page.getByText('PDF bench').first().click();
    await page.waitForSelector('[data-pdf-page]', { timeout: 20000 });
    for (let t = 0; t < 1500; t += 300) { await tick(); await sleep(300); }
    for (let i = 0; i < v.steps; i++) { await page.keyboard.press('Control+Equal'); await sleep(200); }
    // The base page, then the sharp part once the view rests, then (native) the canvas's decode.
    for (let t = 0; t < 4000; t += 400) { await tick(); await sleep(400); }
    v.zoomShown = await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1]);
  };
  // The PDF area between the bars (device px).
  const region = () => page.evaluate((dpr) => {
    const top = Math.max(...[...document.querySelectorAll('[data-editor-bar] > *')].map((e) => e.getBoundingClientRect().bottom), 0) + 4;
    const dock = document.querySelector('[data-tool-dock]')?.getBoundingClientRect();
    const bottom = (dock ? dock.top : innerHeight) - 4;
    const sh = document.querySelector('[data-sheet="0"]').getBoundingClientRect();
    const x0 = Math.max(sh.left, 0) + 2, x1 = Math.min(sh.right, innerWidth) - 2;
    const y0 = Math.max(sh.top, top) + 2, y1 = Math.min(sh.bottom, bottom) - 2;
    return [x0, y0, x1, y1].map((v) => Math.round(v * dpr));
  }, dpr);
  const pageShots = [];
  // The stored preview of page one (thumbnails), taken out: made again by who asks next.
  const takePreview = () => page.evaluate(() => new Promise((done) => {
    const o = indexedDB.open('OpenNote_Database');
    o.onsuccess = () => {
      const st = o.result.transaction('thumbs', 'readwrite').objectStore('thumbs');
      const all = st.getAll();
      all.onsuccess = () => {
        const mine = all.result.filter((t) => t.id.startsWith('pdfa|'));
        mine.forEach((t) => st.delete(t.id));
        o.result.close();
        done(mine.find((t) => t.id.endsWith('|1'))?.url ?? null);
      };
    };
  }));
  for (const v of views) {
    await openAt(v);
    pageShots.push({ shot: (await page.screenshot()).toString('base64'), box: await region() });
  }
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(W), String(H)], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeUInt32LE(m.length);
    b.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([a, m, b, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const meta = (reply) => JSON.parse(reply.subarray(4, 4 + reply.readUInt32LE(0)).toString());
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
  });
  const cpage = await ctx.newPage();
  let fails = 0;
  // Page one's preview (its library card): pdf.js's, then Rust's, both over white.
  const byPage = await takePreview();
  await page.reload();
  let byRust = null;
  for (let t = 0; t < 40 && !byRust; t++) { await sleep(250); byRust = await takePreview(); }
  const pv = !byPage || !byRust ? null : await cpage.evaluate(async (urls) => {
    const [a, b] = await Promise.all(urls.map(async (u) => {
      const im = new Image(); im.src = u; await im.decode();
      const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
      const x = c.getContext('2d'); x.drawImage(im, 0, 0);
      const clear = x.getImageData(5, 5, 1, 1).data[3];
      x.globalCompositeOperation = 'destination-over'; x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
      return { w: im.width, h: im.height, clear, d: x.getImageData(0, 0, c.width, c.height).data };
    }));
    let mad = 0;
    for (let i = 0; i < a.d.length; i++) mad += Math.abs(a.d[i] - b.d[i]);
    return { size: `${b.w}x${b.h}`, same: a.w === b.w && a.h === b.h, clear: b.clear === 0, pct: (100 * mad) / (a.d.length * 0.75) / 255 };
  }, [byPage, byRust]);
  const pvOk = pv && byRust.startsWith('data:image/png') && pv.same && pv.clear && pv.pct < 2;
  if (!pvOk) fails++;
  console.log(`nativepdf preview by Rust: ${pv ? `${pv.size}, see-through ${pv.clear}, ${pv.pct.toFixed(2)}% from pdf.js's` : `none (pdf.js's ${!!byPage})`}${pvOk ? '  ok' : '  FAIL'}`);
  for (let vi = 0; vi < views.length; vi++) {
    const v = views[vi];
    await openAt(v, () => rust('canvasSnapshot', framed({})));
    if (process.env.BENCH_DEBUG) console.log('nativepdf debug', await page.evaluate(() => JSON.stringify(Object.values(JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}')).flatMap((x) => x?.crumbs ?? []).filter((c) => /fallback|canvas-status/.test(c.kind)).slice(-3))));
    const shownByPage = await page.evaluate(() => [...document.querySelectorAll('[data-pdf-page] canvas, [data-pdf-page] img')].filter((e) => getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0).length);
    const snap = await rust('canvasSnapshot', framed({}));
    const canvasPx = Buffer.from(snap.subarray(4 + snap.readUInt32LE(0))).toString('base64');
    const over = (await page.screenshot({ omitBackground: true })).toString('base64');
    const { shot, box } = pageShots[vi];
    const res = await cpage.evaluate(async ([canvasPx, over, shot, box, w, h, shots]) => {
      const load = async (b64) => { const i = new Image(); i.src = 'data:image/png;base64,' + b64; await i.decode(); return i; };
      const nat = document.createElement('canvas'); nat.width = w; nat.height = h;
      const nx = nat.getContext('2d');
      const bin = atob(canvasPx), arr = new Uint8ClampedArray(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      nx.putImageData(new ImageData(arr, w, h), 0, 0);
      nx.drawImage(await load(over), 0, 0, w, h);
      const pg = document.createElement('canvas'); pg.width = w; pg.height = h;
      const px = pg.getContext('2d');
      px.drawImage(await load(shot), 0, 0, w, h);
      const A = nx.getImageData(0, 0, w, h).data, B = px.getImageData(0, 0, w, h).data;
      const [x0, y0, x1, y1] = box;
      let mad = 0, n = 0, inkA = 0, inkB = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * 4;
        mad += (Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2])) / 3;
        n++;
        if (765 - A[i] - A[i + 1] - A[i + 2] > 96) inkA++;
        if (765 - B[i] - B[i + 1] - B[i + 2] > 96) inkB++;
      }
      let urls = null;
      if (shots) urls = [nat.toDataURL(), pg.toDataURL()];
      return { mad: mad / Math.max(1, n), n, inkA, inkB, urls };
    }, [canvasPx, over, shot, box, W, H, !!arg('shots')]);
    if (res.urls) ['native', 'page'].forEach((k, i) => writeFileSync(join(arg('shots'), `nativepdf-${v.name}-${k}.png`), Buffer.from(res.urls[i].split(',')[1], 'base64')));
    const missing = res.inkB > 1000 && res.inkA < res.inkB * 0.8;
    const bad = res.mad > 0.02 * 255 || missing || shownByPage > 0;
    if (bad) fails++;
    console.log(`nativepdf ${v.name.padEnd(8)} ${String(v.zoomShown).padStart(4)}% mean abs difference ${res.mad.toFixed(2)} (${((100 * res.mad) / 255).toFixed(2)}%) over ${res.n} px, dark px canvas ${res.inkA} page ${res.inkB}${missing ? ', MISSING' : ''}, drawn by the page itself ${shownByPage}${bad ? '  FAIL' : ''}`);
  }
  if (!(await castMatches('nativepdf', rust, framed, meta, W, H))) fails++;
  // Page two, which Rust fails (its FreeText), was handed to pdf.js; page one was not.
  const byPdfJs = await page.evaluate(() => [...new Set(Object.values(JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}')).flatMap((x) => x?.crumbs ?? []).filter((c) => c.kind === 'pdf-picture' && c.by === 'pdf.js').map((c) => c.page))].join());
  if (byPdfJs !== '2') fails++;
  console.log(`nativepdf pages left to pdf.js: ${byPdfJs || 'none'}${byPdfJs === '2' ? '  ok' : '  FAIL (page 2 expected)'}`);
  const stats = meta(await rust('canvasStats', framed({})));
  console.log(`nativepdf canvas pictures ${JSON.stringify(stats.pictures)}, errors ${stats.errors}${fails || stats.errors ? '  FAIL' : '  ok'}`);
  if (fails || stats.errors) process.exitCode = 1;
  await cpage.close();
  shell.stdin.end();
}

// --native --only messy [--notes N] [--seed S] [--shots <dir>]. Notes nobody would draw on purpose:
// every kind of ink, line, fill (holes over fills, over pictures, over nothing), formula (stretched,
// turned, off the page's edge), text box, picture and paper, thrown on five pages from a seed. Each
// is drawn by the page itself and by the native canvas, at the fit, scrolled and zoomed in; every
// 8 x 8 device px cell of the two pictures must be the same colour (bars left out). A cell that
// differs is something one of them draws and the other does not. A note that fails fails again with
// the same --seed. Written after the owner's "Testing" note showed five faults no bench had seen.
if (ONLY.has('messy')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2)), W = vp.width * dpr, H = vp.height * dpr;
  const seed0 = Number(arg('seed', 1)), count = Number(arg('notes', 3));
  const T = 1700000000000, PW = 816, PH = 1056, PAGES = 5;
  const SVG = (body, vb = '0 0 100 60') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="100" height="60">${body}</svg>`;
  const makeNote = (seed) => {
    let a = seed * 2654435761 >>> 0;
    const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const num = (lo, hi) => lo + rnd() * (hi - lo), one = (list) => list[Math.floor(rnd() * list.length)], maybe = (q) => rnd() < q;
    const color = () => one(['#111827', '#dc2626', '#1d4ed8', '#047857', '#7c3aed', '#ea580c', '#0891b2']);
    const at = () => ({ x: num(-60, PW - 40), y: num(20, PH * PAGES - 160) });
    let n = 0;
    const made = () => T + Math.floor(rnd() * 1e6);
    const pt = (x, y, i, pressure = 0.5) => ({ x, y, pressure, t: i * 8 });
    const squiggle = (x, y, len, amp) => { const f = num(0.1, 0.5), g = num(-0.4, 0.4); return Array.from({ length: Math.round(len / 5) }, (_, i) => pt(x + i * 5 * Math.cos(g), y + i * 5 * Math.sin(g) + amp * Math.sin(i * f), i, 0.35 + 0.3 * Math.sin(i / 9) ** 2)); };
    const strokes = [], latexBlocks = [], textBlocks = [], imageBlocks = [];
    const add = (st) => strokes.push({ id: `m${n++}`, tool: 'pen', color: color(), width: num(1.2, 5), opacity: 1, penStyle: 'ballpoint', createdAt: made(), ...st });
    const closed = (fill, o = at(), k = 1) => {
      const w = num(40, 260) * k, h = num(40, 200) * k, kind = one(['rectangle', 'ellipse', 'polygon', 'curve']);
      const ring = (m, r = () => 1) => Array.from({ length: m }, (_, i) => { const q = r(); return pt(o.x + w / 2 + (w / 2) * q * Math.cos((2 * Math.PI * i) / m), o.y + h / 2 + (h / 2) * q * Math.sin((2 * Math.PI * i) / m), i); });
      if (kind === 'curve' && /north|cross/.test(fill)) fill = 'solid'; // The page's own hatching starts elsewhere in a curve.
      const points = kind === 'rectangle' ? [pt(o.x, o.y, 0), pt(o.x + w, o.y, 1), pt(o.x + w, o.y + h, 2), pt(o.x, o.y + h, 3)] : kind === 'ellipse' ? ring(64) : ring(kind === 'polygon' ? 5 : 7, () => num(0.6, 1));
      add({ isShape: true, closed: true, shapeKind: kind, fill, points, lineStyle: one(['solid', 'solid', 'dashed', 'dotted']), ...(fill === 'solid' && maybe(0.4) ? { fillColor: color(), fillOpacity: num(0.3, 1) } : {}) });
      return { x: o.x + w * 0.25, y: o.y + h * 0.25 };
    };
    for (let i = 0; i < 40; i++) { const o = at(); add({ points: squiggle(o.x, o.y, num(60, 500), num(3, 40)), penStyle: one(['fountain', 'fountain', 'ballpoint']), lineStyle: one(['solid', 'solid', 'solid', 'dashed', 'dotted', 'dashdot', 'longdash']), ...(maybe(0.15) ? { opacity: num(0.3, 0.8) } : {}) }); }
    for (let i = 0; i < 12; i++) { const o = at(); add({ tool: 'highlighter', color: one(['#ffdd33', '#7ee787', '#ff9ecb']), points: squiggle(o.x, o.y, num(80, 400), num(0, 20)), ...(maybe(0.5) ? { highlightAlpha: num(0.2, 0.7) } : {}) }); }
    for (let i = 0; i < 14; i++) closed(one(['none', 'solid', 'solid', 'northEast', 'northWest', 'crosshatch', 'hole']));
    for (let i = 0; i < 6; i++) closed('hole', closed(one(['solid', 'crosshatch'])), 0.5);
    for (let i = 0; i < 8; i++) { const o = at(), e = pt(o.x + num(-200, 200), o.y + num(-120, 120), 1); add({ isShape: true, shapeKind: maybe(0.5) ? 'arrow' : 'line', arrow: maybe(0.6), points: [pt(o.x, o.y, 0), e], lineStyle: one(['solid', 'dashed', 'dashdot']) }); }
    for (let i = 0; i < 3; i++) { const o = at(); add({ isShape: true, shapeKind: 'point', points: [pt(o.x, o.y, 0)] }); }
    const block = () => ({ id: `b${n++}`, ...at(), createdAt: made(), ...(maybe(0.35) ? { rotation: num(-180, 180) } : {}) });
    for (let i = 0; i < 6; i++) { const scale = one([1, 1, 1.5, 3, 9]); latexBlocks.push({ ...block(), width: 120 * scale, height: 40 * scale, scale, ...(maybe(0.4) ? { stretchX: num(0.6, 2.8) } : {}), latexCode: one(['2x', '\\int_0^1 x^2\\,dx = \\frac{1}{3}', '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', '\\sqrt{x^2+\\frac{1}{y}}', '\\sum_{n=0}^{\\infty} \\frac{x^n}{n!}']), ...(maybe(0.4) ? { color: color() } : {}) }); }
    for (let i = 0; i < 3; i++) { const latexCode = `\\draw (0,0) circle (${i});`, w = num(80, 300); latexBlocks.push({ ...block(), width: w, height: w * num(0.4, 1.4), isTikz: true, latexCode, tikzSvgSource: latexCode, tikzSvg: SVG('<circle cx="50" cy="30" r="25" fill="none" stroke="currentColor" stroke-width="2"/><path d="M10 30H90" stroke="#c01010" stroke-width="2"/>') }); }
    for (let i = 0; i < 8; i++) { const list = maybe(0.4), lines = list ? ['First item', 'a second item long enough to be broken', 'done'] : [one(['Plain text long enough to wrap onto more than one line of its box.', 'G', 'Àccents, “quotes” – and dashes'])]; textBlocks.push({ ...block(), width: num(120, 340), text: lines.join('\n'), fontSize: num(12, 34), color: color(), bold: maybe(0.25), italic: maybe(0.2), underline: maybe(0.15), fontFamily: one(['sans', 'serif', 'mono']), align: one(['left', 'left', 'center', 'right']), ...(list ? { paras: lines.map((_, k) => ({ list: one(['bullet', 'number', 'check']), checked: k === 2, level: k === 1 ? 1 : 0 })) } : {}), ...(maybe(0.4) ? { background: one(['#fef3c7', '#dbeafe']), radius: num(0, 14), padding: [10, 6] } : {}) }); }
    for (let i = 0; i < 4; i++) { const w = num(80, 320); imageBlocks.push({ ...block(), width: w, height: w * 0.6, dataUrl: 'data:image/svg+xml;base64,' + Buffer.from(SVG(`<rect width="100" height="60" fill="${color()}"/><circle cx="30" cy="25" r="15" fill="#fde047"/><path d="M0 60L60 20L100 60Z" fill="#166534"/>`)).toString('base64') }); }
    const paper = () => ({ paperStyle: one(['blank', 'ruled', 'narrow', 'lines', 'grid', 'graph', 'dots']), paperColor: one(['white', 'white', 'cream', 'yellow', 'blue', 'dark', '#e0c0ff']), ...(maybe(0.3) ? { patternColor: '#d946ef' } : {}) });
    return { id: `doc_messy${seed}`, title: `Messy ${seed} note`, createdAt: T, updatedAt: T, ...paper(), schemaVersion: 5,
      pages: [{ id: `page_messy${seed}`, pageNumber: 1, strokes, latexBlocks, textBlocks, imageBlocks }],
      sheets: Array.from({ length: PAGES }, (_, i) => ({ id: `sh_m${seed}_${i}`, size: 'letter', orientation: i === 3 ? 'landscape' : 'portrait', ...(maybe(0.5) ? paper() : {}) })) };
  };
  const notes = Array.from({ length: count }, (_, i) => makeNote(seed0 + i));
  await page.evaluate(async (ns) => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise((res, rej) => { const tx = db.transaction('notes', 'readwrite'); for (const n of ns) tx.objectStore('notes').put(n); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  }, notes);
  const views = [[1, 0, 0], [1, 0, 1700], [1, 0, 3400], [2.6, 40, 500], [2.6, 380, 2500], [0.5, 0, 0]].map(([zoom, cx, cy], i) => ({ zoom, cx, cy, i })).filter((v) => arg('views', '0,1,2,3,4,5').split(',').includes(String(v.i)));
  const shownByPage = () => page.evaluate(() => [...document.querySelectorAll('[data-text-id], .on-math, .on-tikz, img[data-image]')].filter((e) => {
    for (let n = e; n; n = n.parentElement) if (n.style?.opacity === '0') return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  }).length);
  const openAt = async (note, v, tick) => {
    await page.reload();
    await page.evaluate(([id, v]) => localStorage.setItem('opennote_note_views_v1', JSON.stringify({ [id]: { zoom: v.zoom, cx: v.cx, cy: v.cy, fit: null, at: Date.now() } })), [note.id, v]);
    await page.getByText(note.title).first().click();
    for (let t = 0; t < 1500; t += 300) { await tick?.(); await sleep(300); }
    for (let t = 0; tick && t < 6000 && (await shownByPage()) > 0; t += 300) { await tick(); await sleep(300); }
    for (let t = 0; t < 600; t += 300) { await tick?.(); await sleep(300); }
  };
  const holes = () => page.evaluate((k) => [...document.querySelectorAll('[data-viewport-hole], [data-editor-bar] > *, [data-tool-dock]')].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.width * r.height < innerWidth * innerHeight * 0.5).map((r) => [r.left - 24, r.top - 24, r.right + 24, r.bottom + 24].map((v) => Math.round(v * k))), dpr);
  const pageShots = [];
  for (const note of notes) for (const v of views) {
    await openAt(note, v);
    pageShots.push({ shot: (await page.screenshot()).toString('base64'), holes: await holes() });
  }
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(W), String(H)], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) { const n = buf.readUInt32LE(0); waiting.shift()(buf.subarray(4, 4 + n)); buf = buf.subarray(4 + n); }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeUInt32LE(m.length); b.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([a, m, b, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const log = [];
  await page.route('**/__rust/*', async (route) => {
    const method = route.request().url().split('/__rust/')[1], req = route.request().postDataBuffer() ?? Buffer.alloc(0);
    const m = /canvasFrame|viewport(Set|Layout|Shown)/.test(method) ? JSON.parse(req.subarray(4, 4 + req.readUInt32LE(0)).toString()) : null;
    if (m) log.push(method === 'canvasFrame' ? [m.keep ? 'keep' : 'full', ...(m.surface ?? []).map((q) => Math.round(q * 100) / 100)] : [method, JSON.stringify(m).slice(0, 120)]);
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: await rust(method, req) });
  });
  await page.addInitScript(() => {
    // The text boxes as the page draws them: Rust picks this PC's fonts by other rules than Chromium
    // (textlayout compares its text, with the same font files on both sides).
    localStorage.setItem('opennote_rust_text', '0');
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
  });
  const cpage = await ctx.newPage();
  let fails = 0, k = 0;
  for (const note of notes) for (const v of views) {
    const vi = v.i;
    await openAt(note, v, () => rust('canvasSnapshot', framed({})));
    const byPage = await shownByPage();
    const snap = await rust('canvasSnapshot', framed({}));
    const canvasPx = Buffer.from(snap.subarray(4 + snap.readUInt32LE(0))).toString('base64');
    const over = (await page.screenshot({ omitBackground: true })).toString('base64');
    const { shot, holes: was } = pageShots[k++];
    // Chromium rounds a line's baseline in device px on the page and in CSS px inside a picture: a text
    // box's lines are up to one page px apart (WebKit rounds in CSS px in both).
    const reach = Math.ceil(v.zoom * dpr) + 1;
    const texts = await page.evaluate((k) => [...document.querySelectorAll('[data-text-id]')].map((e) => e.getBoundingClientRect()).map((r) => [r.left - 4, r.top - 4, r.right + 4, r.bottom + 4].map((v) => v * k)), dpr);
    const res = await cpage.evaluate(async ([canvasPx, over, shot, holes, w, h, shots, texts, reach]) => {
      const load = async (b64) => { const i = new Image(); i.src = 'data:image/png;base64,' + b64; await i.decode(); return i; };
      const canvas = () => { const c = document.createElement('canvas'); c.width = w; c.height = h; return [c, c.getContext('2d', { willReadFrequently: true })]; };
      const [nat, nx] = canvas(), [pg, px] = canvas();
      const bin = atob(canvasPx), arr = new Uint8ClampedArray(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      nx.putImageData(new ImageData(arr, w, h), 0, 0);
      nx.drawImage(await load(over), 0, 0, w, h);
      px.drawImage(await load(shot), 0, 0, w, h);
      const A = nx.getImageData(0, 0, w, h).data, B = px.getImageData(0, 0, w, h).data;
      const C = 8, bad = [];
      let cells = 0;
      for (let y = 0; y + C <= h; y += C) for (let x = 0; x + C <= w; x += C) {
        if (holes.some((r) => x + C > r[0] && x < r[2] && y + C > r[1] && y < r[3])) continue;
        cells++;
        const d = [0, 0, 0];
        for (let j = y; j < y + C; j++) for (let i = x; i < x + C; i++) { const o = (j * w + i) * 4; for (let c = 0; c < 3; c++) d[c] += A[o + c] - B[o + c]; }
        if (Math.max(...d.map(Math.abs)) / (C * C) <= 40) continue;
        // Not a difference when it is the same picture up to 2 device px over (a glyph's rounding).
        let best = Infinity;
        const R = texts.some((r) => x + C > r[0] && x < r[2] && y + C > r[1] && y < r[3]) ? reach : 2;
        for (let sy = -R; sy <= R; sy++) for (let sx = -R; sx <= R; sx++) {
          let m = 0;
          for (let j = y; j < y + C; j++) for (let i = x; i < x + C; i++) {
            const o = (j * w + i) * 4, jj = Math.min(h - 1, Math.max(0, j + sy)), ii = Math.min(w - 1, Math.max(0, i + sx)), q = (jj * w + ii) * 4;
            m += Math.max(Math.abs(A[o] - B[q]), Math.abs(A[o + 1] - B[q + 1]), Math.abs(A[o + 2] - B[q + 2]));
          }
          best = Math.min(best, m / (C * C));
        }
        if (best > 30) bad.push([x, y, Math.round(best)]);
      }
      if (shots) for (const g of [nx, px]) { g.strokeStyle = '#ff00ff'; for (const [x, y] of bad) g.strokeRect(x - 2, y - 2, C + 4, C + 4); }
      return { cells, bad: bad.length, some: bad.slice(0, 3), urls: shots ? [nat.toDataURL(), pg.toDataURL()] : null };
    }, [canvasPx, over, shot, [...was, ...(await holes())], W, H, !!arg('shots'), texts, reach]);
    const wrong = res.bad > 12 || byPage > 0;
    if (process.env.BENCH_DEBUG) console.log(JSON.stringify(log), JSON.stringify(await page.evaluate(() => { const r = document.querySelector('[data-page-index]').getBoundingClientRect(); return [r.left, r.top, r.width]; })));
    if (wrong) fails++;
    // Badly wrong: what the canvas last heard and says of itself, and whether it is still so later.
    if (res.bad > 2000) {
      const meta = async (m) => { const b = await rust(m, framed({})); return b.subarray(4, 4 + b.readUInt32LE(0)).toString(); };
      const st = await meta('canvasStats');
      await sleep(1000);
      const later = await rust('canvasSnapshot', framed({}));
      const px2 = later.subarray(4 + later.readUInt32LE(0)), px1 = snap.subarray(4 + snap.readUInt32LE(0));
      console.log('  messages', JSON.stringify(log), '\n  status', st, '\n  a second later the canvas is', px2.equals(px1) ? 'the same' : 'another picture');
    }
    log.length = 0;
    if (res.urls && wrong) ['native', 'page'].forEach((n, i) => writeFileSync(join(arg('shots'), `messy-${note.id.slice(9)}-${vi}-${n}.png`), Buffer.from(res.urls[i].split(',')[1], 'base64')));
    console.log(`messy seed ${note.id.slice(9)} view ${vi} (${Math.round(v.zoom * 100)}% at ${v.cy}): ${res.bad} of ${res.cells} cells differ${res.bad ? ` ${JSON.stringify(res.some)}` : ''}, blocks shown by the page ${byPage}${wrong ? '  FAIL' : '  ok'}`);
  }
  if (fails) process.exitCode = 1;
  await cpage.close();
  shell.stdin.end();
}

// --native --only nativeblocks [--shots <dir>]. docs/native-editor.md S1: text boxes (a list, bold,
// a background, one turned), a formula and a TikZ drawing drawn by the page itself (the native
// canvas off) and by the native canvas (services/blockPictures.ts: each block a picture among the
// ink), at the fit and zoomed in on the formula once the view rests. Over the page: the mean
// absolute difference under 2% of 255, nothing missing, and the page shows none of the blocks.
if (ONLY.has('nativeblocks')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const T = 1700000000000;
  const line = (id, y0, t, color) => ({
    id, tool: 'pen', color, width: 3, opacity: 1, penStyle: 'ballpoint', createdAt: t,
    points: Array.from({ length: 60 }, (_, i) => ({ x: 40 + i * 12, y: y0 + 18 * Math.sin(i / 4), pressure: 0.5, t: i * 8 })),
  });
  const tikz = '\\begin{tikzpicture}\\draw (0,0) circle (1);\\end{tikzpicture}';
  const tikzSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60" width="100" height="60"><circle cx="50" cy="30" r="25" fill="none" stroke="currentColor" stroke-width="2"/><path d="M10 30H90" stroke="currentColor" stroke-width="2"/></svg>';
  const note = {
    id: 'doc_blocks', title: 'Blocks note', createdAt: Date.now(), updatedAt: Date.now(), paperStyle: 'ruled', paperColor: 'white', schemaVersion: 3,
    pages: [{
      id: 'page_blocks', pageNumber: 1, imageBlocks: [],
      strokes: [line('ink_a', 120, T - 10, '#c01010'), line('ink_b', 520, T + 1000, '#103090')],
      textBlocks: [
        { id: 'tb_plain', x: 60, y: 160, width: 330, text: 'Plain text in a box, long enough to wrap onto a second line.', fontSize: 20, color: '#111827', createdAt: T + 1 },
        { id: 'tb_list', x: 420, y: 150, width: 300, text: 'Bold heading\nfirst item\nsecond item', fontSize: 18, color: '#1d4ed8', createdAt: T + 2,
          spans: [{ start: 0, end: 12, bold: true }], paras: [{}, { list: 'bullet' }, { list: 'check', checked: true }], background: '#fef3c7', radius: 8, padding: [8, 6] },
        { id: 'tb_turned', x: 80, y: 600, width: 260, text: 'Turned text', fontSize: 24, color: '#047857', rotation: 15, createdAt: T + 3 },
      ],
      latexBlocks: [
        { id: 'lx_int', x: 90, y: 330, width: 260, height: 70, latexCode: '\\int_0^1 x^2\\,dx = \\frac{1}{3}', createdAt: T + 4 },
        { id: 'lx_tikz', x: 450, y: 330, width: 200, height: 120, isTikz: true, latexCode: tikz, tikzSvg, tikzSvgSource: tikz, createdAt: T + 5 },
      ],
    }],
  };
  await page.evaluate(async (n) => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise((res, rej) => { const tx = db.transaction('notes', 'readwrite'); tx.objectStore('notes').put(n); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  }, note);
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const W = vp.width * dpr, H = vp.height * dpr;
  // The fit, and zoomed in with the keyboard (as nativepdf): the pictures drawn again at that zoom.
  const views = [{ name: 'fit', steps: 0 }, { name: 'zoomed', steps: 4 }];
  // The page's blocks still shown (not see-through).
  const shownByPage = () => page.evaluate(() => [...document.querySelectorAll('[data-text-id], .on-math, .on-tikz')].filter((e) => {
    for (let n = e; n; n = n.parentElement) if (n.style?.opacity === '0') return false;
    return e.getBoundingClientRect().width > 0;
  }).length);
  const openAt = async (v, native, tick = async () => {}) => {
    await page.reload();
    // After the reload: leaving, the app saves the note's view (the last zoom) as it goes.
    await page.evaluate(() => localStorage.setItem('opennote_note_views_v1', '{}'));
    await page.getByText('Blocks note').first().click();
    for (let t = 0; t < 1500; t += 300) { await tick(); await sleep(300); }
    for (let i = 0; i < v.steps; i++) { await page.keyboard.press('Control+Equal'); await sleep(200); }
    for (let t = 0; t < 900; t += 300) { await tick(); await sleep(300); }
    v.zoomShown = await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1]);
    // Native: until the canvas draws every block (the page hides its own).
    for (let t = 0; native && t < 10000 && (await shownByPage()) > 0; t += 300) { await tick(); await sleep(300); }
    for (let t = 0; t < 900; t += 300) { await tick(); await sleep(300); }
  };
  const region = () => page.evaluate((dpr) => {
    const top = Math.max(...[...document.querySelectorAll('[data-editor-bar] > *')].map((e) => e.getBoundingClientRect().bottom), 0) + 4;
    const dock = document.querySelector('[data-tool-dock]')?.getBoundingClientRect();
    const bottom = (dock ? dock.top : innerHeight) - 4;
    const sh = document.querySelector('[data-sheet="0"]').getBoundingClientRect();
    const x0 = Math.max(sh.left, 0) + 2, x1 = Math.min(sh.right, innerWidth) - 2;
    const y0 = Math.max(sh.top, top) + 2, y1 = Math.min(sh.bottom, bottom) - 2;
    return [x0, y0, x1, y1].map((v) => Math.round(v * dpr));
  }, dpr);
  const pageShots = [];
  for (const v of views) {
    await openAt(v, false);
    pageShots.push({ shot: (await page.screenshot()).toString('base64'), box: await region() });
  }
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(W), String(H)], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeUInt32LE(m.length);
    b.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([a, m, b, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const meta = (reply) => JSON.parse(reply.subarray(4, 4 + reply.readUInt32LE(0)).toString());
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
  });
  const cpage = await ctx.newPage();
  let fails = 0;
  // The device's own check (S3 step 3): unforced, the page draws the boxes and Rust's layout of
  // each is checked against the page's element (here Chromium with this PC's fonts); then Rust
  // draws them (forced) for the comparison below.
  await page.evaluate(() => { localStorage.removeItem('opennote_text_check_v2'); localStorage.removeItem('opennote_rust_text'); });
  await openAt(views[0], false, () => rust('canvasSnapshot', framed({})));
  for (let t = 0; t < 3000; t += 300) { await rust('canvasSnapshot', framed({})); await sleep(300); }
  const tc = await page.evaluate(() => JSON.parse(localStorage.getItem('opennote_text_check_v2') || 'null'));
  const tcOk = !!tc && tc.same + tc.differ > 0;
  console.log(`nativeblocks text check: ${tc?.same ?? 0} boxes laid out by Rust as the page's element, ${tc?.differ ?? 0} differing${tc?.last ? ` (${tc.last})` : ''}${tcOk ? '  ok' : '  FAIL (no box checked)'}`);
  if (!tcOk) fails++;
  await page.evaluate(() => localStorage.setItem('opennote_rust_text', '1'));
  for (let vi = 0; vi < views.length; vi++) {
    const v = views[vi];
    await openAt(v, true, () => rust('canvasSnapshot', framed({})));
    const byPage = await shownByPage();
    if (process.env.BENCH_DEBUG) console.log('nativeblocks debug', await page.evaluate(() => JSON.stringify(Object.values(JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}')).flatMap((x) => x?.crumbs ?? []).filter((c) => /block/.test(c.kind)).slice(-3))));
    const failed = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}')).flatMap((x) => x?.crumbs ?? []).filter((c) => c.kind === 'block-picture-failed').length);
    const snap = await rust('canvasSnapshot', framed({}));
    const canvasPx = Buffer.from(snap.subarray(4 + snap.readUInt32LE(0))).toString('base64');
    const over = (await page.screenshot({ omitBackground: true })).toString('base64');
    const { shot, box } = pageShots[vi];
    const res = await cpage.evaluate(async ([canvasPx, over, shot, box, w, h, shots]) => {
      const load = async (b64) => { const i = new Image(); i.src = 'data:image/png;base64,' + b64; await i.decode(); return i; };
      const nat = document.createElement('canvas'); nat.width = w; nat.height = h;
      const nx = nat.getContext('2d');
      const bin = atob(canvasPx), arr = new Uint8ClampedArray(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      nx.putImageData(new ImageData(arr, w, h), 0, 0);
      nx.drawImage(await load(over), 0, 0, w, h);
      const pg = document.createElement('canvas'); pg.width = w; pg.height = h;
      const px = pg.getContext('2d');
      px.drawImage(await load(shot), 0, 0, w, h);
      const A = nx.getImageData(0, 0, w, h).data, B = px.getImageData(0, 0, w, h).data;
      const [x0, y0, x1, y1] = box;
      let mad = 0, n = 0, inkA = 0, inkB = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * 4;
        mad += (Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2])) / 3;
        n++;
        if (765 - A[i] - A[i + 1] - A[i + 2] > 96) inkA++;
        if (765 - B[i] - B[i + 1] - B[i + 2] > 96) inkB++;
      }
      return { mad: mad / Math.max(1, n), n, inkA, inkB, urls: shots ? [nat.toDataURL(), pg.toDataURL()] : null };
    }, [canvasPx, over, shot, box, W, H, !!arg('shots')]);
    if (res.urls) ['native', 'page'].forEach((k, i) => writeFileSync(join(arg('shots'), `nativeblocks-${v.name}-${k}.png`), Buffer.from(res.urls[i].split(',')[1], 'base64')));
    const missing = res.inkB > 1000 && res.inkA < res.inkB * 0.8;
    const bad = res.mad > 0.02 * 255 || missing || byPage > 0 || failed > 0;
    if (bad) fails++;
    console.log(`nativeblocks ${v.name.padEnd(8)} ${String(v.zoomShown).padStart(4)}% mean abs difference ${res.mad.toFixed(2)} (${((100 * res.mad) / 255).toFixed(2)}%) over ${res.n} px, dark px canvas ${res.inkA} page ${res.inkB}${missing ? ', MISSING' : ''}, blocks shown by the page ${byPage}, pictures failed ${failed}${bad ? '  FAIL' : ''}`);
  }
  if (!(await castMatches('nativeblocks', rust, framed, meta, W, H))) fails++;
  const stats = meta(await rust('canvasStats', framed({})));
  // Verify S3 step 5 (textHit, textCaret, textEdit) on Rust's copy of Blocks note.
  const fonts = { sans: 'sans-serif', serif: 'serif', mono: 'monospace' };
  const cRes = meta(await rust('textCaret', framed({ pageId: 'page_blocks', id: 'tb_plain', offset: 6, start: 0, end: 10, fonts })));
  const hRes = cRes.ok
    ? meta(await rust('textHit', framed({ pageId: 'page_blocks', id: 'tb_plain', x: 60 + cRes.caret.x, y: 160 + cRes.caret.y + cRes.caret.height * 0.5, fonts })))
    : { ok: false };
  const cbCaret = meta(await rust('textCaret', framed({ pageId: 'page_blocks', id: 'tb_list', offset: 24, fonts })));
  const cbHit = cbCaret.ok
    ? meta(await rust('textHit', framed({ pageId: 'page_blocks', id: 'tb_list', x: 420 + 10, y: 150 + cbCaret.caret.y + cbCaret.caret.height * 0.5, fonts })))
    : { ok: false };
  const eRes = meta(await rust('textEdit', framed({ pageId: 'page_blocks', id: 'tb_list', start: 4, end: 4, insert: 'er', toggleCheck: 2, fonts })));
  const teOk = cRes.ok && hRes.ok && hRes.offset === 6 && cbHit.checkboxPara === 2 && eRes.ok && eRes.text.startsWith('Bolder heading') && eRes.paras?.[2]?.checked === false;
  console.log(`nativeblocks text cursor & edit: caret->hit offset=${hRes.offset}, checkboxPara=${cbHit.checkboxPara}, edit ok=${Boolean(teOk)}${teOk ? '  ok' : '  FAIL'}`);
  if (!teOk) fails++;
  // A formula come to long after its picture was sent (the page asks 25 s at rest whether it is
  // decoded, the canvas decodes what is near the view): drawn by the canvas alone, never by both.
  {
    const count = () => page.evaluate(() => {
      const e = document.querySelector('.on-math');
      let shown = true;
      for (let n = e; n; n = n.parentElement) if (n.style?.opacity === '0') shown = false;
      return { shown, top: e?.getBoundingClientRect().top ?? null };
    });
    const first = note.pages[0];
    const late = {
      ...note, id: 'doc_late', title: 'Late note',
      pages: [{
        id: 'page_late', pageNumber: 1, imageBlocks: [], textBlocks: [],
        strokes: [0, 1000, 2000].flatMap((dy) => first.strokes.map((s) => ({ ...s, id: s.id + '_late' + dy, points: s.points.map((q) => ({ ...q, y: q.y + dy })) }))),
        latexBlocks: [{ ...first.latexBlocks[0], id: 'lx_late', y: 1400 }],
      }],
    };
    await page.evaluate(async (n) => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      await new Promise((res, rej) => { const tx = db.transaction('notes', 'readwrite'); tx.objectStore('notes').put(n); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    }, late);
    await page.reload();
    await page.evaluate(() => localStorage.setItem('opennote_note_views_v1', '{}'));
    await page.getByText('Late note').first().click();
    for (let t = 0; t < 28000; t += 1000) { await rust('canvasSnapshot', framed({})); await sleep(1000); }
    const before = await count();
    const scroller = await page.evaluateHandle(() => [...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 200 && getComputedStyle(d).overflow === 'auto'));
    for (let i = 0; i < 40 && ((await count()).top ?? 1e9) > vp.height * 0.5; i++) { await scroller.evaluate((e) => e.scrollBy(0, 100)); await rust('canvasSnapshot', framed({})); await sleep(60); }
    for (let t = 0; t < 4000 && (await count()).shown; t += 200) { await rust('canvasSnapshot', framed({})); await sleep(200); }
    const after = await count();
    // Its size measured as the note opened is saved, and does not make the note newer.
    const saved = await page.evaluate(async () => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const n = await new Promise((res, rej) => { const q = db.transaction('notes').objectStore('notes').get('doc_late'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      return { updatedAt: n.updatedAt, width: n.pages[0].latexBlocks[0].width };
    });
    const dated = saved.width !== first.latexBlocks[0].width && saved.updatedAt === late.updatedAt;
    if (!dated) fails++;
    console.log(`nativeblocks opened only: formula measured ${first.latexBlocks[0].width} -> ${saved.width} px, the note's date ${saved.updatedAt === late.updatedAt ? 'kept' : 'changed'}${dated ? '  ok' : '  FAIL'}`);
    const ok = before.top > vp.height && after.top !== null && after.top < vp.height && !after.shown;
    if (!ok) fails++;
    console.log(`nativeblocks scrolled to 28 s after opening: formula ${Math.round(before.top)} -> ${Math.round(after.top)} px down, shown by the page ${after.shown}${ok ? '  ok' : '  FAIL'}`);
  }
  console.log(`nativeblocks canvas pictures ${JSON.stringify(stats.pictures)}, errors ${stats.errors}${fails || stats.errors ? '  FAIL' : '  ok'}`);
  if (fails || stats.errors) process.exitCode = 1;
  await cpage.close();
  shell.stdin.end();
}

// --native --only nativeedit. The native editor (crates/native editor_service.rs) on the note the page
// holds open (docs/native-editor.md S3 step 7): what it writes, erases, undoes and redoes on Rust's
// copy reaches the page (rustCore documentNative), which shows and saves it, in one history with the
// page's own edits, also when both change the note at once. A pen stroke through the same glass
// points as one of the page's must land where the page's does, on a page down the note, zoomed in.
if (ONLY.has('nativeedit')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(vp.width * dpr), String(vp.height * dpr)], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeUInt32LE(m.length);
    b.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([a, m, b, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const call = async (method, obj = {}) => { const r = await rust(method, framed(obj)); return JSON.parse(r.subarray(4, 4 + r.readUInt32LE(0)).toString()); };
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true, nativeViewport: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
  });
  await page.reload();
  // The third page, at 200 %.
  await page.evaluate(() => localStorage.setItem('opennote_note_views_v1', JSON.stringify({ doc_bench: { zoom: 2, cx: 200, cy: 2400, fit: null, at: Date.now() } })));
  await page.reload();
  await page.getByText('Bench note').first().click();
  for (let t = 0; t < 2400; t += 300) { await rust('canvasSnapshot', framed({})); await sleep(300); }

  // The note as saved: each stroke's id and points (x, y).
  const saved = async () => {
    await sleep(1100);
    return page.evaluate(async () => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const n = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').get('doc_bench'); q.onsuccess = () => res(q.result); });
      return n.pages[0].strokes.map((s) => ({ id: s.id, createdAt: s.createdAt, penStyle: s.penStyle, lineStyle: s.lineStyle, width: s.width, color: s.color, pts: s.points ? s.points.map((p) => [p.x, p.y]) : Array.from({ length: Math.floor(s.pts.length / 6) }, (_, i) => [s.pts[6 * i], s.pts[6 * i + 1]]) }));
    });
  };
  const ids = (n) => n.map((s) => s.id).join(' ');
  const took = () => page.evaluate(() => window.__opennoteNativeEdits());
  const path = (y0) => Array.from({ length: 40 }, (_, i) => [260 + i * 8, y0 + 30 * Math.sin(i / 5)]);
  const byPage = async (pts) => {
    await page.mouse.move(...pts[0]);
    await page.mouse.down();
    for (const q of pts.slice(1)) await page.mouse.move(...q);
    await page.mouse.up();
  };
  const byRust = async (pts, tell = true) => {
    let last;
    for (const [i, [x, y]] of pts.entries()) last = await call('editorTouch', { phase: i ? 1 : 0, x, y, force: 0.5, t: i * 8, web: true });
    last = await call('editorTouch', { phase: 2, x: pts[pts.length - 1][0], y: pts[pts.length - 1][1], force: 0, t: pts.length * 8, web: true });
    if (tell) await took();
    return last;
  };
  let bad = 0;
  const check = (what, ok, more = '') => { if (!ok) bad++; console.log(`nativeedit ${what}${more ? `: ${more}` : ''}${ok ? '  ok' : '  FAIL'}`); };

  const n0 = await saved();
  await page.click('[title^="Pen"]');
  const line = path(500);
  await byPage(line);
  const n1 = await saved();
  await call('editorConfig', { tool: 'pen', color: '#c1121f', width: n1.at(-1).width });
  const up = await byRust(line);
  const n2 = await saved();
  const a = n1.at(-1), b = n2.at(-1);
  const off = Math.max(...b.pts.map(([x, y]) => Math.min(...a.pts.map(([u, v]) => Math.hypot(x - u, y - v)))));
  check('stroke', n1.length === n0.length + 1 && n2.length === n1.length + 1 && b.id === up.committed && b.color === '#c1121f' && b.createdAt >= a.createdAt && b.lineStyle === a.lineStyle && off < 3,
    `saved by the page as ${b.id}, ${b.pts.length} points (the page's ${a.pts.length}), at most ${off.toFixed(2)} page px from the page's along the same glass points`);
  await rust('canvasSnapshot', framed({}));
  await sleep(300);
  const caps = (await call('canvasStats')).capsules;
  // Undone by the native editor, then by the page: one history; done again by each.
  await call('editorUndo'); await took();
  const n3 = await saved();
  check('undo of its stroke', ids(n3) === ids(n1));
  await rust('canvasSnapshot', framed({}));
  await sleep(300);
  const caps2 = (await call('canvasStats')).capsules;
  check('canvas', caps2 < caps, `${caps} capsules with the stroke, ${caps2} without`);
  await call('editorUndo'); await took();
  check('undo of the page\'s stroke', ids(await saved()) === ids(n0));
  await page.keyboard.press('Control+Shift+z');
  await sleep(300);
  await call('editorRedo'); await took();
  check('redo by the page, then natively', ids(await saved()) === ids(n2));
  await page.keyboard.press('Control+z');
  await sleep(300);
  check('undo of its stroke by the page', ids(await saved()) === ids(n1));
  await page.keyboard.press('Control+Shift+z');
  await sleep(300);
  // Erased natively: one step, undone by the page.
  await call('editorConfig', { tool: 'eraser', eraserMode: 'stroke', eraserRadius: 12 });
  await byRust(line);
  const n4 = await saved();
  check('erase', !ids(n4).includes(a.id) && !ids(n4).includes(b.id) && n4.length < n2.length, `${n2.length - n4.length} strokes erased`);
  await page.keyboard.press('Control+z');
  await sleep(300);
  check('erase undone by the page', ids(await saved()) === ids(n2));
  // Both at once: a native stroke the page has not heard of when it commits its own.
  await call('editorConfig', { tool: 'pen', color: '#c1121f', width: 3 });
  // The canvas has it already, the page not told: with the next frame drawn, and once only after
  // the page has taken it, merged it and sent the sheet again.
  const drawn = async () => { await rust('canvasSnapshot', framed({})); return (await call('canvasStats')).capsules; };
  await sleep(300);
  const caps3 = await drawn();
  const c = await byRust(path(700), false);
  const caps4 = await drawn();
  await call('editorConfig', { tool: 'eraser', eraserMode: 'stroke', eraserRadius: 6 });
  const mid = path(700)[20];
  await call('editorTouch', { phase: 0, x: mid[0], y: mid[1], t: 0, web: true });
  const caps5 = await drawn();
  await call('editorTouch', { phase: 3, x: mid[0], y: mid[1], t: 8, web: true });
  const caps6 = await drawn();
  check('on the canvas at once', caps4 > caps3 && caps5 < caps4 && caps6 === caps4, `${caps3} capsules, ${caps4} with a native stroke, ${caps5} with the eraser on it, ${caps6} the eraser given up; the page told of none`);
  await byPage(path(800));
  await sleep(300);
  const n5 = await saved();
  check('both at once', n5.length === n2.length + 2 && ids(n5).includes(c.committed), `${n5.length - n2.length} strokes more, both kept`);
  const caps7 = await drawn();
  // (The merge sent the whole copy again: the first undo and redo after it each wait for that. The
  // native stroke, which the page heard of last, is the newest step.)
  const until = async (ok) => { let c = await drawn(); for (let t = 0; !ok(c) && t < 6000; t += 200) { await sleep(200); c = await drawn(); } return c; };
  await page.keyboard.press('Control+z');
  const caps8 = await until((c) => c < caps7);
  await page.keyboard.press('Control+Shift+z');
  const caps9 = await until((c) => c === caps7);
  check('the page\'s sheets after it', caps7 > caps4 && caps7 - caps8 === caps4 - caps3 && caps9 === caps7, `${caps7} capsules, ${caps8} with the native stroke undone, ${caps9} done again`);
  const st = await call('documentStatus');
  const own = await page.evaluate(() => ({ native: window.__opennoteDocNative, exact: window.__opennoteDocExact }));
  await byPage(path(900));
  await page.keyboard.press('Control+z');
  // (Behind the copy sent whole again, in parts: its answer can come after the page's own wait.)
  await page.waitForFunction((n) => window.__opennoteDocExact.same > n, own.exact.same, { timeout: 5000 }).catch(() => {});
  await sleep(100);
  const own2 = await page.evaluate(() => window.__opennoteDocExact);
  check('in step after it', ids(await saved()) === ids(n5) && own2.same === own.exact.same + 1 && own2.differ === 0 && own.native.merged === 1 && own.native.lost === 0,
    `taken ${own.native.taken}, merged ${own.native.merged}, lost ${own.native.lost}; undo answers applied ${own2.same}, ${own2.differ} differing${own2.last ? ` (${own2.last})` : ''}; checks differing ${st.differ}`);
  if (bad) process.exitCode = 1;
  shell.stdin.end();
}

// --native --only nativecost [--cpu 8] [--profile] [--part pen,...]: what each thing a user does in an
// open note costs the page's main thread in the apps (the stand-in shell with the real library: its
// canvas, camera and live pen line), on a slow device. For each: the main thread's time, the part of
// it that is script, and the longest frame gap. Opening, a pen writing (recorded strokes at their
// real pace, 240 Hz samples), its lifts, a highlighter, a lasso round a block, dragging it, undo and
// redo, a scroll through the note, a pinch, and a second at rest.
if (ONLY.has('nativecost')) {
  buildShell();
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const shell = spawn(join(ROOT, 'target/release/opennote_native_cli'), ['--serve', String(vp.width * dpr), String(vp.height * dpr), '--tick', '60'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const calls = new Map();
  const rust = (method, req) => new Promise((res) => {
    const c = calls.get(method) ?? [0, 0];
    calls.set(method, [c[0] + 1, c[1] + req.length]);
    waiting.push(res);
    const m = Buffer.from(method), a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeUInt32LE(m.length);
    b.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([a, m, b, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const call = async (method, obj = {}) => { const r = await rust(method, framed(obj)); return JSON.parse(r.subarray(4, 4 + r.readUInt32LE(0)).toString()); };
  // The app and its library from one real server, and bodies sent as blobs: what Playwright sees of
  // a request's bytes costs the page's main thread, seconds for a whole note (21 MB: 36 ms without).
  const front = createHttpServer(async (req, res) => {
    const body = [];
    for await (const d of req) body.push(d);
    if (req.url.includes('/__rust/')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return void res.end(await rust(req.url.split('/__rust/')[1], Buffer.concat(body)));
    }
    const r = await fetch(`http://localhost:${PORT}${req.url}`);
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream' });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((done) => { front.listen(0, 'localhost', done); });
  await page.goto(`http://localhost:${front.address().port}/`);
  await page.waitForTimeout(1000);
  await seed(true);
  // The shell's side of `r`: a live session of this touch's samples from then on.
  let touch = [], live = null;
  await page.exposeFunction('__shellInk', (m) => {
    const f = m.split(',');
    live = { penStyle: f[24], width: Number(f[25]) };
    void rust('liveShell', framed({ op: 'new', params: [...f.slice(11, 24), ...f.slice(1, 5)].map(Number), samples: touch }));
  });
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true, nativeViewport: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
    window.OpenNoteInk.rustInk = true;
    const send = window.fetch;
    window.fetch = (u, o) => send(u, o?.body && String(u).includes('/__rust/') ? { ...o, body: new Blob([o.body]) } : o);
    window.OpenNoteInk.post = (m) => { if (m[0] === 'r') void window.__shellInk(m); };
  });
  await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  const cost = async (label, run, per = 1) => {
    if (arg('part') && !arg('part').split(',').includes(label.split(' ')[0])) return void await run();
    await page.evaluate(() => { const g = (window.__gaps = []); let last = performance.now(); const f = (t) => { g.push(t - last); last = t; if (window.__gaps === g) requestAnimationFrame(f); }; requestAnimationFrame(f); });
    calls.clear();
    const m0 = await metrics(), t0 = Date.now();
    await traced(label, () => profiled(label, run));
    const m1 = await metrics(), wall = Date.now() - t0;
    const gaps = await page.evaluate(() => { const g = window.__gaps.slice(1); window.__gaps = null; return g.sort((a, b) => a - b); });
    const ms = (k) => ((m1[k] - m0[k]) * 1000) / per;
    const sent = [...calls].filter(([k]) => k !== 'viewportPoll' && k !== 'canvasStats').sort((a, b) => b[1][1] - a[1][1]).slice(0, 5).map(([k, [n, b]]) => `${k} ${n}x ${(b / 1024).toFixed(0)}K`).join(', ');
    console.log(`nativecost ${label.padEnd(12)} main ${ms('TaskDuration').toFixed(0).padStart(5)} ms${per > 1 ? ' each' : ` of ${wall}`} (script ${ms('ScriptDuration').toFixed(0)}, style ${ms('RecalcStyleDuration').toFixed(0)}, layout ${ms('LayoutDuration').toFixed(0)}), frames p95 ${(gaps[Math.floor(gaps.length * 0.95)] ?? 0).toFixed(0)} max ${(gaps.at(-1) ?? 0).toFixed(0)} ms; ${sent}`);
  };
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await page.evaluate(() => { localStorage.removeItem('opennote_note_views_v1'); localStorage.removeItem('opennote_tools_v2'); });
  await page.reload();
  await page.getByText('Bench note').first().waitFor();
  await sleep(1500);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
  // From the tap to the canvas drawing the note's ink, as the shell's own thread sees it.
  let inkAt = 0;
  await cost('open', async () => {
    const t0 = Date.now();
    await page.getByText('Bench note').first().click();
    while (Date.now() - t0 < 6000) {
      if (!inkAt && (await call('canvasStats')).capsules > 0) inkAt = Date.now() - t0;
      await sleep(10);
    }
  });
  await cdp.send('HeapProfiler.collectGarbage');
  console.log(`nativecost open: ink in the canvas after ${inkAt} ms; the page's memory ${((await metrics()).JSHeapUsedSize / 1048576).toFixed(0)} MB of objects`);
  await page.evaluate((c) => window.__opennoteCamera(c), await call('viewportCamera', { keep: true }));
  // The shell's pushes of the camera, as the apps'.
  let pumping = true;
  const pump = (async () => { while (pumping) { const c = await call('viewportPoll'); if (c) await page.evaluate((r) => window.__opennoteCamera(r), c); await sleep(16); } })();
  await sleep(1000);
  await cost('rest', () => sleep(1000));
  // One stroke through `pts` ([ms, x, y, force]): the shell's samples, a web event a frame.
  const stroke = async (pts) => {
    const t0 = await page.evaluate(() => performance.now()), wall = Date.now(), end = pts.at(-1);
    const flat = (l) => l.flatMap(([ms, x, y, f]) => [+x.toFixed(3), +y.toFixed(3), f, (t0 + ms) / 1000, 1.2, 0.5]);
    const send = (phase, l) => {
      const samples = l.map(([ms, x, y, f]) => [+x.toFixed(3), +y.toFixed(3), f, (t0 + ms) / 1000]);
      if (!phase) { touch = []; live = null; }
      touch.push(...samples);
      if (live) void rust('liveShell', framed({ op: phase === 2 ? 'end' : 'add', samples, ...live }));
      return page.evaluate(([p, d, n]) => window.__opennotePencil(p, n, d, []), [phase, flat(l), (t0 + l.at(-1)[0]) / 1000]);
    };
    await send(0, [pts[0]]);
    await mouse('mousePressed', pts[0][1], pts[0][2], pts[0][3]);
    let i = 1;
    while (i < pts.length) {
      await sleep(12);
      const now = Date.now() - wall, from = i;
      while (i < pts.length && pts[i][0] <= now) i++;
      if (i === from) continue;
      await send(1, pts.slice(from, i));
      void mouse('mouseMoved', pts[i - 1][1], pts[i - 1][2], pts[i - 1][3]);
    }
    await send(2, [[end[0] + 4, end[1], end[2], 0]]);
    await mouse('mouseReleased', end[1], end[2], 0);
  };
  // Recorded strokes of ordinary writing, laid along a line; 12 of them.
  const words = recorded.filter((s) => { const T = s.samples.at(-1)[2] - s.samples[0][2]; return T > 150 && T < 700; }).slice(0, 12);
  const placed = words.map((s, k) => { const [x0, y0, t] = s.samples[0]; return s.samples.map((q) => [q[2] - t, 120 + (k % 6) * 100 + (q[0] - x0) * 0.6, 420 + Math.floor(k / 6) * 90 + (q[1] - y0) * 0.6, q[3] || 0.4]); });
  await cost('pen', async () => { for (const p of placed) { await stroke(p); await sleep(120); } await sleep(1500); }, placed.length);
  const line = (x0, y0, x1, y1, T) => Array.from({ length: T / 4 + 1 }, (_, i) => { const u = (4 * i) / T; return [4 * i, x0 + (x1 - x0) * u, y0 + (y1 - y0) * u, 0.5]; });
  await page.click('[title^="Highlighter"]');
  await sleep(500);
  await cost('highlighter', async () => { for (let k = 0; k < 4; k++) { await stroke(line(150, 300 + 60 * k, 600, 306 + 60 * k, 400)); await sleep(200); } await sleep(1000); }, 4);
  await page.click('[title^="Lasso"]');
  await sleep(500);
  const loop = Array.from({ length: 250 }, (_, i) => { const a = (i / 249) * Math.PI * 2; return [i * 4, 410 + Math.cos(a) * 280, 480 + Math.sin(a) * 150, 0.5]; });
  await cost('lasso', async () => { await stroke(loop); await sleep(1200); });
  await cost('drag', async () => { await stroke(Array.from({ length: 251 }, (_, i) => [i * 4, 410 + 120 * Math.sin(i / 40), 480 + i, 0.5])); await sleep(1200); });
  await page.keyboard.press('Escape');
  await sleep(500);
  await cost('undo', async () => { for (let k = 0; k < 4; k++) { await page.keyboard.press('Control+z'); await sleep(350); } await sleep(700); }, 4);
  await cost('redo', async () => { for (let k = 0; k < 4; k++) { await page.keyboard.press('Control+Shift+z'); await sleep(350); } await sleep(700); }, 4);
  const move = (phase, ...f) => call('viewportTouch', { touches: f.map(([x, y], i) => [i + 1, phase, x, y]) });
  await cost('scroll', async () => {
    for (let k = 0; k < 5; k++) {
      await move(0, [400, 950]);
      for (let i = 1; i <= 20; i++) { await move(1, [400, 950 - 35 * i]); await sleep(8); }
      await move(2, [400, 250]);
      await sleep(500);
    }
    await sleep(1500);
  });
  await cost('pinch', async () => {
    await move(0, [360, 600], [460, 600]);
    for (let i = 1; i <= 60; i++) { await move(1, [360 - 2.5 * i, 600], [460 + 2.5 * i, 600]); await sleep(8); }
    for (let i = 60; i >= 0; i--) { await move(1, [360 - 2.5 * i, 600], [460 + 2.5 * i, 600]); await sleep(8); }
    await move(2, [360, 600], [460, 600]);
    await sleep(1500);
  });
  // The pages panel beside the note: opening it, writing with it open, scrolling it, closing it.
  await page.click('[title^="Pen"]');
  await sleep(500);
  const panel = 'button[aria-pressed][title*="ages"]';
  await cost('pages-open', async () => { await page.locator(panel).first().click(); await sleep(3000); });
  await cost('pages-write', async () => { for (let k = 0; k < 4; k++) { await stroke(line(420, 300 + 60 * k, 700, 306 + 60 * k, 400)); await sleep(200); } await sleep(1500); }, 4);
  await cost('pages-scroll', async () => {
    for (let k = 0; k < 60; k++) { await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 130, y: 600, deltaX: 0, deltaY: 120 }); await sleep(16); }
    await sleep(1500);
  });
  await cost('pages-close', async () => { await page.locator(panel).first().click(); await sleep(1500); });
  pumping = false;
  await pump;
  shell.kill();
  front.close();
}
// --native --only shellerase. docs/native-editor.md S3 step 9: an eraser gesture the page hands to
// Rust whole (`E`, src/ink/nativeInk.ts; crates/native eraser.rs), the stand-in shell feeding it the
// pen's samples as ONInkView / InkOverlay do. The same gestures by the page and by Rust: the same
// strokes gone, the same cuts; the ink off the canvas while the pen is down; one undo step; held
// still it snaps; a gesture Rust refuses is the page's. And what each costs the page's main thread
// (CPU 4x slower, as the plain bench; `--cpu`).
if (ONLY.has('shellerase')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(vp.width * dpr), String(vp.height * dpr), '--tick', '60'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeUInt32LE(m.length);
    b.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([a, m, b, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const call = async (method, obj = {}) => { const r = await rust(method, framed(obj)); return JSON.parse(r.subarray(4, 4 + r.readUInt32LE(0)).toString()); };
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));

  // The shell's side (ONInkView eraseBegin / eraseSample / eraseEnd): this touch's samples so far.
  const pen = { touch: [], down: false, erasing: false, refuse: false, told: [], begun: 0 };
  const tell = (...a) => { pen.told.push(a); return page.evaluate((a) => window.__opennoteShellErase?.(...a), a); };
  const eraseEnd = async () => {
    if (!pen.erasing) return;
    pen.erasing = false;
    const { ended } = await call('shellErase', { end: true });
    await (ended ? tell('done', ...ended) : tell('refused'));
  };
  const eraseAdd = async (at) => {
    const { added } = await call('shellErase', { at });
    if (added.includes(2)) await tell('snapped');
    if (added.includes(0)) { pen.erasing = false; await tell('refused'); }
  };
  await page.exposeFunction('__shellInk', async (m) => {
    const f = m.split(',');
    if (f[0] !== 'E') return;
    pen.begun++;
    const { began } = pen.refuse ? { began: false } : await call('shellErase', { begin: f.slice(1, 9).map(Number), partial: f[9] === '1', hold: f[10] === '1' });
    if (!began) return void tell('refused');
    pen.erasing = true;
    await eraseAdd(pen.touch);
    if (!pen.down) await eraseEnd();
  });
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true, nativeViewport: true, shellEraser: true };
    window.webkit = { messageHandlers: {
      opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) },
      opennoteInk: { postMessage: (m) => { if (m[0] === 'E') window.__shellInk(m); } },
    } };
  });
  const ZOOM = 1.5;
  const open = async (rustEraser, eraserMode) => {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    // From the library: an open note saves its view as the page goes.
    await page.reload();
    await page.getByText('Bench note').first().waitFor();
    await page.evaluate(([rustEraser, eraserMode, zoom]) => {
      localStorage.setItem('opennote_settings_v2', JSON.stringify({ ...JSON.parse(localStorage.getItem('opennote_settings_v2') ?? '{}'), rustEraser, eraserMode }));
      localStorage.removeItem('opennote_tools_v2');
      localStorage.setItem('opennote_note_views_v1', JSON.stringify({ doc_bench: { zoom, cx: 60, cy: 100, fit: null, at: Date.now() } }));
    }, [rustEraser, eraserMode, ZOOM]);
    await page.reload();
    await page.getByText('Bench note').first().click();
    await sleep(2500);
    await page.click('[title^="Eraser"]');
    await sleep(300);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
  };
  const mouse = (type, x, y, force) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'pen', force });
  // One gesture along `at(ms)` for `T` ms: samples every 4 ms to the page and to the shell's
  // eraser, a web event a frame; `mid` run with the pen down at its end.
  const gesture = async (at, T, mid) => {
    const t0 = await page.evaluate(() => performance.now());
    const send = async (phase, ms) => {
      const pts = ms.map(at);
      if (phase === 0) { await eraseEnd(); pen.touch = []; pen.down = true; }
      if (phase === 2) pen.down = false;
      pen.touch.push(...pts);
      const told = page.evaluate(([p, d, now]) => window.__opennotePencil(p, now, d, []), [phase, pts.flatMap(([x, y], i) => [x, y, phase === 2 ? 0 : 0.5, (t0 + ms[i]) / 1000, 1.2, 0.5]), (t0 + ms.at(-1)) / 1000]);
      if (pen.erasing) await eraseAdd(pts);
      await told;
      if (phase === 2) await eraseEnd();
    };
    await send(0, [0]);
    await mouse('mousePressed', ...at(0), 0.5);
    for (let ms = 16; ms <= T; ms += 16) {
      await sleep(Math.max(0, 16 - 4));
      await send(1, [ms - 12, ms - 8, ms - 4, ms]);
      await mouse('mouseMoved', ...at(ms), 0.5);
    }
    if (mid) await mid();
    await send(2, [T]);
    await mouse('mouseReleased', ...at(T), 0);
    await sleep(400);
  };
  // The note as saved: each stroke's id and points.
  const saved = async () => {
    await sleep(1300);
    return page.evaluate(async () => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const n = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').get('doc_bench'); q.onsuccess = () => res(q.result); });
      return n.pages[0].strokes.map((s) => ({ id: s.id, pts: s.points ? s.points.map((p) => [p.x, p.y]) : Array.from({ length: Math.floor(s.pts.length / 6) }, (_, i) => [s.pts[6 * i], s.pts[6 * i + 1]]) }));
    });
  };
  const capsules = async () => { await rust('canvasSnapshot', framed({})); return (await call('canvasStats')).capsules; };
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  let bad = 0;
  const check = (what, ok, more = '') => { if (!ok) bad++; console.log(`shellerase ${what}${more ? `: ${more}` : ''}${ok ? '  ok' : '  FAIL'}`); };

  await cdp.send('Performance.enable');
  // A zigzag over the page's writing, 1.2 s.
  const W = vp.width, T = 1200;
  const zigzag = (ms) => { const t = ms / T, u = (t * 5) % 2; return [W * (0.2 + 0.6 * (u < 1 ? u : 2 - u)), 220 + 420 * t]; };
  const timed = async (at, T, mid) => {
    await page.evaluate(() => { const g = (window.__gaps = []); let last = performance.now(); const f = (t) => { g.push(t - last); last = t; if (window.__gaps === g) requestAnimationFrame(f); }; requestAnimationFrame(f); });
    const m0 = await metrics();
    let m1;
    await gesture(at, T, async () => { m1 = await metrics(); await mid?.(); });
    const gaps = await page.evaluate(() => { const g = window.__gaps.slice(1); window.__gaps = null; return g.sort((a, b) => a - b); });
    return { script: (m1.ScriptDuration - m0.ScriptDuration) * 1000, task: (m1.TaskDuration - m0.TaskDuration) * 1000, p95: gaps[Math.floor(gaps.length * 0.95)], max: gaps.at(-1) };
  };
  const undo = async () => { await page.keyboard.press('Control+z'); await sleep(600); };
  const ids = (n) => n.map((s) => s.id).sort().join(' ');
  const length = (n) => n.reduce((sum, s) => sum + s.pts.slice(1).reduce((l, q, i) => l + Math.hypot(q[0] - s.pts[i][0], q[1] - s.pts[i][1]), 0), 0);
  // `--part stroke|partial|rest`: a third of it (each about a minute; they can run side by side).
  const parts = arg('part', 'stroke,partial,rest').split(',');
  for (const mode of ['stroke', 'partial'].filter((m) => parts.includes(m))) {
    const got = {};
    for (const who of ['page', 'rust']) {
      await open(who === 'rust', mode);
      const n0 = await saved(), c0 = await capsules(), began = pen.begun;
      let mid;
      pen.told = [];
      const cost = await timed(zigzag, T, async () => { mid = who === 'rust' ? { caps: await capsules(), edits: await call('documentTake', { seq: 0 }) } : null; });
      const n1 = await saved();
      got[who] = { n0, n1, cost };
      const old = new Set(n0.map((s) => s.id));
      console.log(`shellerase ${mode} by ${who}: ${n0.length} strokes, ${n1.length} left (${n1.filter((s) => !old.has(s.id)).length} pieces); main thread ${cost.task.toFixed(0)} ms of ${T} (script ${cost.script.toFixed(0)}), frames p95 ${cost.p95.toFixed(1)} max ${cost.max.toFixed(1)} ms`);
      if (who === 'page') check(`${mode}: the page's own`, pen.begun === began && ids(n1) !== ids(n0));
      else {
        check(`${mode}: Rust's from the touch`, pen.begun === began + 1 && pen.told.length === 1 && pen.told[0][0] === 'done' && pen.told[0][2] > 0, `told ${JSON.stringify(pen.told)}`);
        check(`${mode}: off the canvas while the pen is down`, mid.caps < c0 && mid.edits.busy === true && mid.edits.edits.length === 0, `${c0} capsules, ${mid.caps}`);
      }
      await undo();
      check(`${mode} by ${who}: undone in one step`, ids(await saved()) === ids(n0));
    }
    // Rust erases between the samples too, where a fast eraser of the page's leaves ink: what only
    // Rust took lies under the eraser's path (a stroke within its radius and half a thick line).
    const kept = (g) => { const old = new Set(g.n0.map((s) => s.id)); return new Set(g.n1.filter((s) => old.has(s.id)).map((s) => s.id)); };
    const [kp, kr] = [kept(got.page), kept(got.rust)];
    const extra = got.page.n0.filter((s) => kp.has(s.id) && !kr.has(s.id));
    const box = await page.evaluate(() => { const r = document.querySelector('[data-ink-input]').getBoundingClientRect(); return [r.left, r.top, r.width]; });
    const zoom = box[2] / 816;
    const path = Array.from({ length: T / 4 + 1 }, (_, i) => zigzag(i * 4).map((v, j) => (v - box[j]) / zoom));
    // How near the eraser's path (between its samples) comes to a stroke's points.
    const away = (st) => {
      let m = Infinity;
      for (const [x, y] of st.pts) for (let i = 1; i < path.length; i++) {
        const [u, v] = path[i - 1], [dx, dy] = [path[i][0] - u, path[i][1] - v];
        const t = Math.max(0, Math.min(1, ((x - u) * dx + (y - v) * dy) / (dx * dx + dy * dy)));
        m = Math.min(m, Math.hypot(x - u - t * dx, y - v - t * dy));
      }
      return m;
    };
    const off = Math.max(0, ...extra.map(away));
    check(`${mode}: zoomed in`, Math.abs(zoom - ZOOM) < 0.01, `${zoom.toFixed(3)}`);
    const [a, b] = [length(got.page.n1), length(got.rust.n1)];
    check(`${mode}: the same ink`, [...kr].every((id) => kp.has(id)) && extra.length <= 3 && off < 14 + 3 && b <= a + 1 && b > a * 0.995,
      `${a.toFixed(0)} page px left by the page, ${b.toFixed(0)} by Rust; ${extra.length} strokes only Rust took${extra.length ? `, at most ${off.toFixed(1)} page px from the path (radius 14)` : ''}`);
    check(`${mode}: less of the main thread`, got.rust.cost.script < got.page.cost.script, `script ${got.page.cost.script.toFixed(0)} ms by the page, ${got.rust.cost.script.toFixed(0)} by Rust`);
  }
  if (parts.includes('rest')) {
    // Refused by Rust: the page erases it when the pen lifts, as it would have.
    await open(true, 'stroke');
    const r0 = await saved();
    pen.refuse = true;
    await gesture(zigzag, T);
    pen.refuse = false;
    const r1 = await saved();
    await undo();
    const own = r0.length - r1.length;
    check('refused: the page erases', own > 0 && ids(await saved()) === ids(r0), `${own} strokes gone, back with one undo`);
    // Held still at the end of a straight line: the shape is erased along, the page told to tick.
    pen.told = [];
    await gesture((ms) => { const t = Math.min(1, ms / 500); return [W * (0.2 + 0.5 * t), 400 + 6 * Math.sin(t * 40)]; }, 1900);
    check('held still', JSON.stringify(pen.told.map((t) => t[0])) === '["snapped","done"]', JSON.stringify(pen.told));
    // Two quick taps, the second before the page has taken the first: each a step or the page's own.
    await undo();
    const q0 = await saved();
    await gesture(zigzag, 160);
    await gesture((ms) => zigzag(600 + ms), 160);
    const q1 = await saved();
    await undo();
    await undo();
    check('one after another', q1.length < q0.length && ids(await saved()) === ids(q0), `${q0.length - q1.length} strokes gone, back with two undos`);
  }
  const native = await page.evaluate(() => window.__opennoteDocNative);
  check('the page in step', native.lost === 0 && native.merged === 0, JSON.stringify(native));
  if (bad) process.exitCode = 1;
  shell.stdin.end();
}

// --native --only doccheck. docs/native-editor.md S2 step 1: lassos answered by Rust's copy of the
// page (document_service.rs, rustCore documentSync / documentSelect), with `opennote_doc_check` on
// so the page computes each one too: every lasso the same selection, answered by Rust, also after
// strokes are written (the copy follows the page's commits).
if (ONLY.has('doccheck')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(vp.width * dpr), String(vp.height * dpr)], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeUInt32LE(m.length);
    b.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([a, m, b, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
  });
  await page.reload();
  await page.evaluate(() => { localStorage.setItem('opennote_note_views_v1', '{}'); localStorage.setItem('opennote_doc_check', '1'); });
  await page.reload();
  await page.getByText('Bench note').first().click();
  for (let t = 0; t < 2400; t += 300) { await rust('canvasSnapshot', framed({})); await sleep(300); }
  const cx = vp.width / 2, cy = vp.height / 2;
  const lasso = async (x, y, rx, ry, keep = false) => {
    await page.mouse.move(x + rx, y);
    await page.mouse.down();
    for (let i = 1; i <= 48; i++) { const a = (i / 48) * Math.PI * 2; await page.mouse.move(x + Math.cos(a) * rx, y + Math.sin(a) * ry); }
    await page.mouse.up();
    await sleep(400);
    // Let it go (a lasso started inside a selection moves it).
    if (keep) return;
    await page.keyboard.press('Escape');
    await sleep(150);
  };
  // The crash log keeps its newest 150 crumbs: they are read as the run goes and joined.
  const seen = new Map();
  const grab = async () => {
    const now = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}')).flatMap((x) => x?.crumbs ?? []));
    for (const c of now) seen.set(JSON.stringify(c), c);
    return [...seen.values()];
  };
  const lassos = [[cx, cy, vp.width * 0.4, vp.height * 0.32], [cx * 0.6, cy * 0.7, 120, 80], [cx * 1.3, cy * 1.2, 90, 160], [cx, cy * 0.5, 260, 40], [cx * 0.8, cy * 1.4, 40, 40]];
  await page.click('[title^="Lasso"]');
  for (const l of lassos) await lasso(...l);
  await grab();
  // Strokes written, then the same lassos: Rust's copy has them.
  await page.click('[title^="Pen"]');
  for (let k = 0; k < 3; k++) {
    await page.mouse.move(cx - 150, cy + k * 40);
    await page.mouse.down();
    for (let i = 1; i <= 20; i++) await page.mouse.move(cx - 150 + i * 15, cy + k * 40 + 10 * Math.sin(i / 3));
    await page.mouse.up();
    await sleep(300);
  }
  // A pen and a highlighter stroke of the shell's own samples (window.__opennotePencil, 240 Hz,
  // with the web view's pen events), as on the iPad: their stored points made by Rust from those
  // samples (documentPen, S2 step 2).
  const shellStroke = async (y0) => {
    const T = 320, t0 = await page.evaluate(() => performance.now());
    const at = (ms) => [cx - 160 + 320 * (ms / T), y0 + 30 * Math.sin(ms / 45)];
    const sample = (ms) => { const [x, y] = at(ms); return [+x.toFixed(3), +y.toFixed(3), +(0.25 + 0.2 * Math.sin(ms / 30) ** 2).toFixed(4), +((t0 + ms) / 1000).toFixed(5), 1.2, 0.5]; };
    await page.evaluate(([d, now]) => window.__opennotePencil(0, now, d, []), [sample(0), t0 / 1000]);
    await mouse('mousePressed', ...at(0), 0.4);
    let last = 0;
    for (let ms = 16; ms <= T; ms += 16) {
      await sleep(16);
      const batch = [];
      for (let m = last + 4; m <= ms; m += 4) batch.push(...sample(m));
      await page.evaluate(([d, now]) => window.__opennotePencil(1, now, d, []), [batch, (t0 + ms) / 1000]);
      last = ms;
      await mouse('mouseMoved', ...at(ms), 0.4);
    }
    const [lx, ly] = at(T);
    await page.evaluate(([d, now]) => window.__opennotePencil(2, now, d, []), [[lx, ly, 0, (t0 + T + 4) / 1000, 1.2, 0.5], (t0 + T + 4) / 1000]);
    await mouse('mouseReleased', lx, ly, 0);
    await sleep(500);
  };
  await shellStroke(cy - 120);
  await page.click('[title^="Highlighter"]');
  await shellStroke(cy - 60);
  await page.click('[title^="Pen"]');
  // Two strokes snapped by holding the pen (S2 step 5): a line held, then sized by the pen moving
  // on; a triangle held and lifted. Each made again by Rust from the points the hold snapped.
  const held = async (pts, after = []) => {
    await page.mouse.move(...pts[0]);
    await page.mouse.down();
    for (const q of pts.slice(1)) { await page.mouse.move(...q); await sleep(8); }
    await sleep(1300);
    for (const q of after) { await page.mouse.move(...q); await sleep(16); }
    await page.mouse.up();
    await sleep(400);
  };
  await held(Array.from({ length: 25 }, (_, i) => [cx - 200 + i * 10, cy + 190 + (i % 2) * 0.6]), Array.from({ length: 8 }, (_, i) => [cx + 40 + i * 6, cy + 190 + i * 3]));
  const tri = [[cx + 120, cy + 160], [cx + 220, cy + 330], [cx + 20, cy + 330], [cx + 120, cy + 160]];
  await grab();
  await held(tri.slice(1).flatMap((q, k) => Array.from({ length: 14 }, (_, i) => [tri[k][0] + ((q[0] - tri[k][0]) * (i + 1)) / 14, tri[k][1] + ((q[1] - tri[k][1]) * (i + 1)) / 14])));
  // Two shape handles dragged (S2 step 5): the held line's far end, and the end of the shell's pen
  // stroke (a handwritten stroke's end handle); each drag done again by Rust on its copy.
  const dragHandleAt = async (tap, role) => {
    await page.click('[title^="Lasso"]');
    await page.mouse.click(...tap);
    await sleep(500);
    const hs = await page.evaluate((r) => [...document.querySelectorAll(`[data-shape-handle="${r}"]`)].map((e) => { const b = e.getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; }), role);
    const h = hs[hs.length - 1];
    if (h) {
      await page.mouse.move(...h);
      await page.mouse.down();
      for (let i = 1; i <= 10; i++) { await page.mouse.move(h[0] + 3 * i, h[1] - 4 * i); await sleep(16); }
      await page.mouse.up();
      await sleep(500);
    }
    await page.keyboard.press('Escape');
    await sleep(150);
    await page.click('[title^="Pen"]');
    return hs.length;
  };
  const handlesShown = [await dragHandleAt([cx - 59, cy + 200], 'vertex'), await dragHandleAt([cx, cy - 120 + 30 * Math.sin(160 / 45)], 'end')];
  // The Draw tool (S2 step 5): a curve from the triangle's corner along its base (retraced) and
  // away, a closed loop, a line and an ellipse; each made again by Rust from the samples its tool
  // was fed, snapping to the page as it was.
  const drawMode = async (label) => {
    await page.click('[title^="Smart pen"]');
    await sleep(250);
    if (!(await page.locator(`button[title="${label}"]`).first().isVisible().catch(() => false))) { await page.click('[title^="Smart pen"]'); await sleep(250); }
    await page.locator(`button[title="${label}"]`).first().click();
    await sleep(150);
    // Closed by its own button (Escape leaves it open once a mode was chosen).
    for (let i = 0; i < 3 && (await page.locator(`button[title="${label}"]`).first().isVisible().catch(() => false)); i++) { await page.click('[title^="Smart pen"]'); await sleep(200); }
  };
  const stroke = async (pts) => {
    await page.mouse.move(...pts[0]);
    await page.mouse.down();
    for (const q of pts.slice(1)) { await page.mouse.move(...q); await sleep(8); }
    await page.mouse.up();
    await sleep(300);
  };
  await drawMode('Curve');
  await stroke([...Array.from({ length: 30 }, (_, i) => [cx + 22 + i * 6.5, cy + 332 + Math.sin(i / 3)]), ...Array.from({ length: 12 }, (_, i) => [cx + 215 + i * 4, cy + 325 - i * 7])]);
  await stroke(Array.from({ length: 49 }, (_, i) => [cx - 100 + 50 * Math.cos((i / 48) * 2 * Math.PI) + (i % 3) * 0.4, cy + 280 + 45 * Math.sin((i / 48) * 2 * Math.PI)]));
  await drawMode('Line');
  await stroke(Array.from({ length: 20 }, (_, i) => [cx + 20 + i * 6, cy + 330 - i * 9.3]));
  await drawMode('Ellipse');
  await stroke(Array.from({ length: 16 }, (_, i) => [cx + 300 + i * 4, cy + 240 + i * 3]));
  // Held to snap with the Draw tool (a rough triangle) and the highlighter (a wobbly line): each
  // shape made again by Rust from the line the hold snapped (documentSnap).
  await drawMode('Curve');
  const tri2 = [[cx - 320, cy - 160], [cx - 260, cy - 260], [cx - 200, cy - 160], [cx - 320, cy - 160]];
  await held(tri2.slice(1).flatMap((q, k) => Array.from({ length: 12 }, (_, i) => [tri2[k][0] + ((q[0] - tri2[k][0]) * (i + 1)) / 12 + (i % 2) * 0.8, tri2[k][1] + ((q[1] - tri2[k][1]) * (i + 1)) / 12])));
  await page.click('[title^="Highlighter"]');
  await held(Array.from({ length: 25 }, (_, i) => [cx + 150 + i * 6, cy - 200 + (i % 2) * 0.7]));
  await page.click('[title^="Pen"]');
  await page.click('[title^="Lasso"]');
  for (const l of lassos) await lasso(...l);
  await grab();
  // The history (S2 step 4): an erase (one gesture over many previews), a selection moved, then
  // every step undone and redone; each checked by Rust against the page's own result, whole.
  await page.keyboard.press('Escape');
  await page.click('[title^="Eraser"]');
  await page.mouse.move(cx - 160, cy - 10);
  await page.mouse.down();
  for (let i = 1; i <= 40; i++) await page.mouse.move(cx - 160 + i * 8, cy - 10 + 45 * (i % 2));
  await page.mouse.up();
  await sleep(400);
  // The precision eraser too (S2 step 3): each eraser gesture redone by Rust and compared.
  await page.click('[title^="Eraser"]');
  await page.getByText('Precision', { exact: true }).click();
  await page.keyboard.press('Escape');
  await page.mouse.move(cx - 150, cy + 120);
  await page.mouse.down();
  for (let i = 1; i <= 40; i++) await page.mouse.move(cx - 150 + i * 8, cy + 120 + 40 * (i % 2));
  await page.mouse.up();
  await sleep(400);
  await page.click('[title^="Lasso"]');
  await lasso(cx * 0.6, cy * 0.7, 120, 80, true);
  // Drag the selection (the lasso's own drag), then let it go.
  let transformsMissing = 0;
  const box = await page.evaluate(() => { const r = document.querySelector('[data-selection-box]')?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; });
  if (box) {
    await page.mouse.move(box[0], box[1]);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) await page.mouse.move(box[0] + i * 6, box[1] + i * 4);
    await page.mouse.up();
    await sleep(400);
    // Resized at a corner, stretched by a side, turned (S2 step 5: each redone by Rust).
    for (const [sel, ddx, ddy] of [['[data-resize="1,1"]', 40, 30], ['[data-resize="1,0"]', 50, 0], ['[title^="Rotate"]', 60, 50]]) {
      const h = await page.locator(sel).first().boundingBox();
      if (!h) { transformsMissing++; continue; }
      const hx = h.x + h.width / 2, hy = h.y + h.height / 2;
      await page.mouse.move(hx, hy);
      await page.mouse.down();
      for (let i = 1; i <= 15; i++) await page.mouse.move(hx + (ddx * i) / 15, hy + (ddy * i) / 15);
      await page.mouse.up();
      await sleep(400);
    }
    await page.keyboard.press('Escape');
  }
  // The whole note in Rust's history (S2 step 4): a page bookmarked (the note's pages), the note
  // renamed (its fields).
  await page.click('[title="More actions"]');
  await sleep(200);
  await page.getByText('Bookmark Page').first().click();
  await sleep(300);
  // One input event (one commit), then the focus taken off the field (its own undo is the text's).
  await page.evaluate(() => {
    const el = document.querySelector('[aria-label="Note title"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'Bench note renamed');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.blur();
  });
  await sleep(300);
  const steps = 23;
  for (let i = 0; i < steps; i++) { await page.keyboard.press('Control+z'); await sleep(250); }
  for (let i = 0; i < steps; i++) { await page.keyboard.press('Control+Shift+z'); await sleep(250); }
  await sleep(600);
  const crumbs = await grab();
  // Rust's own count of its checks (the crash log's rolling crumbs lose them behind the geometry
  // of thousands of erased pieces brought back).
  const stb = await rust('documentStatus', framed({}));
  const st = JSON.parse(stb.subarray(4, 4 + stb.readUInt32LE(0)).toString());
  // 3 strokes, 2 of the shell's samples, 2 snapped, 2 handle drags, 4 drawn, 2 held with the Draw
  // tool and the highlighter, the two erases, the move, the resize, the stretch, the turn, the
  // bookmark, the title: 23 steps, each undone and redone.
  const histOk = !!box && !transformsMissing && st.checks === 2 * steps && st.undo === steps && st.differ === 0 && st.redo === 0 && !st.gesture;
  console.log(`doccheck history: ${st.checks} undo / redo done by Rust and checked against the page (ids in order), ${st.differ} differing; ${st.undo} steps held, redo ${st.redo}${histOk ? '  ok' : '  FAIL'}`);
  if (!histOk) process.exitCode = 1;
  // Each undo / redo's answer applied by the page to the note before it: the page's own result,
  // object for object (the note's fields and pages too).
  const exact = await page.evaluate(() => window.__opennoteDocExact ?? null);
  const title = await page.locator('[aria-label="Note title"]').first().inputValue();
  const exactOk = exact && exact.same === 2 * steps && exact.differ === 0 && exact.late === 0 && title === 'Bench note renamed';
  console.log(`doccheck history exact: ${exact?.same} of Rust's answers applied (each the page's own result, object for object), ${exact?.differ} differing${exact?.last ? ` (${exact.last})` : ''}, ${exact?.late} late; longest wait ${exact?.ms} ms; title after redo "${title}"${exactOk ? '  ok' : '  FAIL'}`);
  if (!exactOk) process.exitCode = 1;
  // The two eraser gestures, redone by Rust (crates/ink) from the page before each.
  const erases = crumbs.filter((c) => c.kind === 'doc-erase' && 'same' in c);
  const eraseOk = st.eraseChecks === 2 && st.eraseDiffer === 0;
  console.log(`doccheck erasers: ${st.eraseChecks} gestures redone by Rust (${erases.map((c) => `${c.mode} ${c.rust}/${c.strokes}, ${c.pieces} cut`).join(', ')}), ${st.eraseDiffer} differing${eraseOk ? '  ok' : '  FAIL'}`);
  for (const c of erases.filter((x) => !x.same)) console.log('doccheck erase differs', c.diff);
  if (!eraseOk) process.exitCode = 1;
  // Each eraser gesture's result as Rust made it (documentErase), put in place of the page's own.
  const er = await page.evaluate(() => window.__opennoteDocErase ?? null);
  const appliedOk = er && er.same === 2 && er.differ === 0 && er.late === 0;
  console.log(`doccheck erasers applied: ${er?.same} of the gestures' results Rust's (the page's own, pieces within 1e-6 px), ${er?.differ} differing${er?.last ? ` (${er.last})` : ''}, ${er?.late} late; longest wait ${er?.ms} ms${appliedOk ? '  ok' : '  FAIL'}`);
  if (!appliedOk) process.exitCode = 1;
  // The four selection transforms, redone by Rust (crates/shapes) from the page before each.
  const tfs = crumbs.filter((c) => c.kind === 'doc-transform' && 'same' in c);
  const tfOk = st.transformChecks === 4 && st.transformDiffer === 0 && !transformsMissing;
  console.log(`doccheck transforms: ${st.transformChecks} redone by Rust (${tfs.map((c) => `${c.fx.toFixed(2)}x${c.fy.toFixed(2)} ${c.rot.toFixed(1)}°`).join(', ')}), ${st.transformDiffer} differing, handles missing ${transformsMissing}${tfOk ? '  ok' : '  FAIL'}`);
  for (const c of tfs.filter((x) => !x.same)) console.log('doccheck transform differs', c.diff);
  if (!tfOk) process.exitCode = 1;
  // Each transform as Rust made it (documentTransform), committed in place of the page's own.
  const ta = await page.evaluate(() => window.__opennoteDocTransform ?? null);
  const taOk = ta && ta.same === 4 && ta.differ === 0 && ta.late === 0;
  console.log(`doccheck transforms applied: ${ta?.same} of the transforms Rust's (the page's own, items made anew within 1e-6), ${ta?.differ} differing${ta?.last ? ` (${ta.last})` : ''}, ${ta?.late} late; longest wait ${ta?.ms} ms${taOk ? '  ok' : '  FAIL'}`);
  if (!taOk) process.exitCode = 1;
  // The two held strokes, snapped by the page and made again by Rust (crates/shapes).
  const snaps = crumbs.filter((c) => c.kind === 'doc-snap' && 'same' in c);
  const snapOk = st.snapChecks === 2 && st.snapDiffer === 0;
  console.log(`doccheck snaps: ${st.snapChecks} held strokes made again by Rust (${snaps.map((c) => `${c.shape} from ${c.points} points${c.sized ? ', sized' : ''}`).join('; ')}), ${st.snapDiffer} differing${snapOk ? '  ok' : '  FAIL'}`);
  for (const c of snaps.filter((x) => !x.same)) console.log('doccheck snap differs', c.diff);
  if (!snapOk) process.exitCode = 1;
  // The shell's pen and highlighter strokes, their points as Rust made them (documentPen).
  const pa = await page.evaluate(() => window.__opennoteDocPen ?? null);
  const paOk = pa && pa.same === 2 && pa.differ === 0 && pa.late === 0;
  console.log(`doccheck shell strokes applied: ${pa?.same} of the pen and highlighter strokes of the shell's samples stored as Rust made them (the page's own within 1e-6), ${pa?.differ} differing${pa?.last ? ` (${pa.last})` : ''}, ${pa?.late} late; longest wait ${pa?.ms} ms${paOk ? '  ok' : '  FAIL'}`);
  if (!paOk) process.exitCode = 1;
  // The two handle drags as Rust did them (documentHandle), committed in place of the page's own.
  const ha = await page.evaluate(() => window.__opennoteDocHandle ?? null);
  const haOk = ha && ha.same === 2 && ha.differ === 0 && ha.late === 0;
  console.log(`doccheck handles applied: ${ha?.same} of the shape handle drags Rust's (handles shown ${handlesShown.join(', ')}; the page's own within 1e-6), ${ha?.differ} differing${ha?.last ? ` (${ha.last})` : ''}, ${ha?.late} late; longest wait ${ha?.ms} ms${haOk ? '  ok' : '  FAIL'}`);
  if (!haOk) process.exitCode = 1;
  // Each held stroke as Rust made it (documentSnap), committed in place of the page's own.
  const sa = await page.evaluate(() => window.__opennoteDocSnap ?? null);
  const saOk = sa && sa.same === 4 && sa.differ === 0 && sa.late === 0;
  console.log(`doccheck snaps applied: ${sa?.same} of the held strokes Rust's (2 pen, the Draw tool, the highlighter) (the page's own within 1e-6), ${sa?.differ} differing${sa?.last ? ` (${sa.last})` : ''}, ${sa?.late} late; longest wait ${sa?.ms} ms${saOk ? '  ok' : '  FAIL'}`);
  if (!saOk) process.exitCode = 1;
  // The four Draw tool strokes, made again by Rust (crates/shapes draw_tool).
  const draws = crumbs.filter((c) => c.kind === 'doc-draw' && 'same' in c);
  const drawOk = st.drawChecks === 4 && st.drawDiffer === 0;
  console.log(`doccheck draw tool: ${st.drawChecks} strokes made again by Rust (${draws.map((c) => `${c.shape} from ${c.samples} samples`).join('; ')}), ${st.drawDiffer} differing${drawOk ? '  ok' : '  FAIL'}`);
  for (const c of draws.filter((x) => !x.same)) console.log('doccheck draw differs', c.diff);
  if (!drawOk) process.exitCode = 1;
  // Each Draw stroke as Rust made it (documentDraw), committed in place of the page's own.
  const da = await page.evaluate(() => window.__opennoteDocDraw ?? null);
  const daOk = da && da.same === 4 && da.differ === 0 && da.late === 0;
  console.log(`doccheck draw tool applied: ${da?.same} of the Draw strokes Rust's (the page's own within 1e-6), ${da?.differ} differing${da?.last ? ` (${da.last})` : ''}, ${da?.late} late; longest wait ${da?.ms} ms${daOk ? '  ok' : '  FAIL'}`);
  if (!daOk) process.exitCode = 1;
  const checks = crumbs.filter((c) => c.kind === 'doc-check');
  const differ = checks.filter((c) => !c.same);
  const unanswered = checks.filter((c) => c.rust === null).length;
  const failed = crumbs.filter((c) => c.kind === 'document-sync-failed');
  const grew = checks.length >= 10 && checks[5].page > checks[0].page;
  const ok = checks.length >= 10 && !differ.length && !unanswered && !failed.length && grew;
  console.log(`doccheck lassos ${checks.length}, same ${checks.length - differ.length}, answered by Rust ${checks.length - unanswered}, strokes taken ${checks.map((c) => c.rust).join(' ')}; sync failures ${failed.length}${failed.length ? ' ' + JSON.stringify(failed[0]) : ''}${ok ? '  ok' : '  FAIL'}`);
  if (differ.length) console.log('doccheck differ', JSON.stringify(differ.slice(0, 3)));
  if (!ok) process.exitCode = 1;
  shell.stdin.end();
}

// Not in the default run (run it alone: it installs a stand-in iOS shell with the native canvas and
// the Rust camera): --native --only rustcamera [--record <file>]. rust/DECISIONS.md ADR-006: two
// fingers move crates/viewport, the canvas follows at the display's rate, the page mirrors it. The
// same finger paths run first through the page's own gestures (no canvas: useViewport.ts), then
// through the Rust camera (the stand-in shell, opennote_native_cli --serve --tick 120, is handed the
// fingers through the bridge, and the page gets them too, as from the web view). Checked: the page's
// content lands where the Rust camera says (<= 0.5 px at rest; while the fingers move, at most one
// page frame behind), the zoom, its limits, the fit snap and the content's place match the page's
// own gestures, a fit to width from the page goes through Rust, and each gesture reaches the crash
// report (`pinch`, gl 'rust'). --record writes the paths, the layout and the page's own cameras for
// crates/viewport/tests/paths.rs (default bench/rust-ref/viewport-paths.json).
if (ONLY.has('rustcamera')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  // The paths, one after the other from a freshly opened note (fitted to the width at the top):
  // [name, fingers from, fingers to, ms, 'lift' (together) | 'fling' (one first, the other on alone 24 ms)].
  const paths = [
    ['snap', [[300, 600], [520, 600]], [[290, 600], [530, 600]], 120, 'lift'],
    ['zoom in', [[360, 600], [460, 600]], [[210, 640], [610, 640]], 400, 'lift'],
    ['pan', [[360, 800], [460, 800]], [[300, 500], [400, 500]], 300, 'lift'],
    ['zoom out', [[210, 600], [610, 600]], [[380, 600], [440, 600]], 400, 'lift'],
    ['past max', [[400, 600], [420, 600]], [[110, 600], [710, 600]], 300, 'lift'],
    ['back to fit', [[110, 600], [710, 600]], [[350, 600], [470, 600]], 400, 'lift'],
    ['past min', [[110, 600], [710, 600]], [[400, 600], [420, 600]], 300, 'lift'],
    ['back in', [[350, 600], [470, 600]], [[200, 600], [620, 600]], 300, 'lift'],
    ['fling', [[360, 900], [460, 900]], [[360, 500], [460, 500]], 100, 'fling'],
  ];
  const domCamera = () => page.evaluate(() => {
    const outer = document.querySelector('[data-note-content]');
    const el = outer?.parentElement;
    if (!el || !outer) return null;
    const r = el.getBoundingClientRect(), o = outer.getBoundingClientRect();
    const W = parseFloat(outer.firstElementChild.style.width);
    return { x: o.left - r.left - el.clientLeft, y: o.top - r.top - el.clientTop, ez: o.width / W, fit: document.querySelector('button[title^="Fit the whole page"]') ? 'width' : null };
  });
  // A freshly opened note fitted to the width at the top: no saved view (the reload's
  // visibilitychange saves the open note's view, so it is removed after the reload), and pen mode
  // (not stylus only: one finger left of two keeps scrolling in JS, and two-finger flings glide).
  const fresh = async () => {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await page.reload();
    await page.evaluate(() => {
      localStorage.removeItem('opennote_note_views_v1');
      const st = JSON.parse(localStorage.getItem('opennote_settings_v2') || '{}');
      st.stylusOnly = false;
      localStorage.setItem('opennote_settings_v2', JSON.stringify(st));
    });
    await page.reload();
    await page.getByText('Bench note').first().click();
    await page.waitForTimeout(2500);
    await instrument();
    await sleep(1000);
  };
  const touchIds = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([id, x, y]) => ({ x, y, id })) });
  // One path: CDP touches to the page; with `toRust`, the same fingers to the Rust camera first.
  const go = async ([, a, b, ms, kind], toRust) => {
    const send = async (phase, pts, ids) => {
      if (toRust) await toRust(pts.map(([x, y], i) => [ids ? ids[i] : i, phase, x, y]));
    };
    await send(0, a);
    await touch('touchStart', a);
    const n = Math.max(1, Math.round(ms / 8));
    let at = a;
    for (let i = 1; i <= n; i++) {
      at = a.map(([x, y], k) => [x + ((b[k][0] - x) * i) / n, y + ((b[k][1] - y) * i) / n]);
      await send(1, at);
      await touch('touchMove', at);
      await sleep(8);
    }
    if (kind === 'fling') {
      // One finger lifts; the other goes on alone for 24 ms (lifted together, two fingers never
      // fling). CDP's touchEnd lists the points that end.
      await send(2, [at[1]], [1]);
      await touchIds('touchEnd', [[1, ...at[1]]]);
      const v = [(b[0][0] - a[0][0]) / n, (b[0][1] - a[0][1]) / n];
      for (let i = 1; i <= 3; i++) {
        const p = [[at[0][0] + v[0] * i, at[0][1] + v[1] * i]];
        await send(1, p);
        await touchIds('touchMove', [[0, ...p[0]]]);
        await sleep(8);
      }
      await send(2, [[at[0][0] + v[0] * 3, at[0][1] + v[1] * 3]]);
    } else await send(2, at);
    await touch('touchEnd', []);
  };

  // 1. The page's own gestures (no canvas).
  await fresh();
  const ts = [{ name: 'start', ...(await domCamera()) }];
  for (const p of paths) {
    await go(p, null);
    await sleep(p[4] === 'fling' ? 3500 : 1200);
    ts.push({ name: p[0], ...(await domCamera()) });
  }

  // 2. The Rust camera.
  buildShell();
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(vp.width * dpr), String(vp.height * dpr), '--tick', '120'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), x = Buffer.alloc(4), y = Buffer.alloc(4);
    x.writeUInt32LE(m.length);
    y.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([x, m, y, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const meta = (reply) => JSON.parse(reply.subarray(4, 4 + reply.readUInt32LE(0)).toString());
  const call = async (method, obj) => meta(await rust(method, framed(obj)));
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true, nativeViewport: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
    // The content's corner and scale as painted: read at the start of each frame (this loop's
    // callback runs before the page's), stamped with the frame before, which painted it.
    window.__camSamples = [];
    let prev = 0;
    const loop = (t) => {
      requestAnimationFrame(loop);
      const outer = document.querySelector('[data-note-content]'), el = outer?.parentElement;
      if (window.__camRec && el && prev) {
        const r = el.getBoundingClientRect(), o = outer.getBoundingClientRect();
        window.__camSamples.push([performance.timeOrigin + prev, o.left - r.left - el.clientLeft, o.top - r.top - el.clientTop, o.width / parseFloat(outer.firstElementChild.style.width), getComputedStyle(outer).opacity === '0']);
      }
      prev = t;
    };
    requestAnimationFrame(loop);
  });
  await fresh();
  const rustCam = async () => (await call('viewportCamera', { keep: true })).camera;
  const timeline = [];
  let watching = false;
  const watch = async () => {
    watching = true;
    while (watching) {
      const c = await rustCam();
      const last = timeline[timeline.length - 1];
      if (!last || last.seq !== c.seq) timeline.push({ t: Date.now(), ...c });
      await sleep(3);
    }
  };
  const rs = [{ name: 'start', ...(await domCamera()), rust: await rustCam() }];
  const frameMs = await page.evaluate(() => 1000 / 60);
  const behind = [];
  let unmatched = 0, samples = 0, hiddenFrames = 0;
  for (const p of paths) {
    await page.evaluate(() => { window.__camSamples = []; window.__camRec = true; });
    const w = watch();
    await go(p, (touches) => call('viewportTouch', { touches }));
    await sleep(p[4] === 'fling' ? 3500 : 1200);
    watching = false;
    await w;
    const s = await page.evaluate(() => { window.__camRec = false; return window.__camSamples; });
    // Each painted frame against the Rust camera's timeline: the camera it shows, and how long
    // before the frame Rust had already moved on from it.
    for (const [t, x, y, ez, hidden] of s) {
      if (t < timeline[0]?.t) continue;
      // A page that does not follow the camera (no text or formula: Layout follow) is hidden
      // while it moves; what it shows then is checked once at rest (domErr above).
      if (hidden) { hiddenFrames++; continue; }
      samples++;
      let j = -1;
      for (let k = timeline.length - 1; k >= 0; k--) {
        if (timeline[k].t > t + 2) continue;
        const c = timeline[k];
        if (Math.abs(c.x - x) <= 0.5 && Math.abs(c.y - y) <= 0.5 && Math.abs(c.ez / ez - 1) <= 1e-4) { j = k; break; }
        if (t - c.t > 200) break;
      }
      if (j < 0) { unmatched++; continue; }
      const next = timeline[j + 1];
      behind.push(next && next.t <= t ? (t - next.t) / frameMs : 0);
    }
    timeline.length = 0;
    rs.push({ name: p[0], ...(await domCamera()), rust: await rustCam() });
  }
  // 3. The page's own view through Rust: the fit button (zoomed in by 'back in' and the fling).
  await page.locator('button[title^="Fit the page width"]').click();
  await sleep(800);
  const afterFit = { ...(await domCamera()), rust: await rustCam() };
  const layout = (await call('viewportCamera', { keep: true, layout: true })).layout;
  const stats = await call('canvasStats', {});
  const pinches = await page.evaluate(() => (JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs ?? []).filter((c) => c.kind === 'pinch'));
  watching = false;
  shell.stdin.end();
  await page.unroute('**/__rust/*');

  // The report.
  const f2 = (v) => (v === undefined || v === null ? '-' : v.toFixed(2));
  let fail = false;
  const zf = (layout.view[2] - 4) / 816;
  console.log(`rustcamera layout: view ${layout.view.map((v) => v.toFixed(0)).join('x')}, content ${layout.content.map((v) => v.toFixed(0)).join('x')}, ${layout.sheets.length} pages, fit zoom ${zf.toFixed(4)}`);
  console.log('rustcamera path          page own: zoom    x        y       | Rust camera: zoom    x        y      fit   | page DOM vs Rust (px)');
  const noFollow = hiddenFrames > 50;
  for (let i = 0; i < rs.length; i++) {
    const a = ts[i], b = rs[i], c = b.rust;
    const domErr = Math.max(Math.abs(b.x - c.x), Math.abs(b.y - c.y));
    const dz = Math.abs(c.ez / a.ez - 1), dx = Math.abs(c.x - a.x), dy = Math.abs(c.y - a.y);
    // The same zoom (1e-3) and fit on every path; the same place (2 px) where it does not depend
    // on when events arrive (crates/viewport/tests/paths.rs EXACT: rebases while the content is
    // narrower than the screen clamp it, a fling's length follows its 80 ms velocity window).
    // A page that does not follow (no text or formula) is not rebased mid-pinch (ADR-011), and the
    // page's own gestures are: where rebases clamp the scroll (zoom out, back to fit) the two end a
    // few px apart, as on the timing-dependent paths.
    const exact = (noFollow ? ['start', 'snap', 'zoom in', 'past min'] : ['start', 'snap', 'zoom in', 'zoom out', 'back to fit', 'past min']).includes(b.name);
    const okTs = dz < 1e-3 && (!exact || (dx <= 2 && dy <= 2)) && (c.fit === a.fit || (!c.fit && !a.fit));
    const okDom = domErr <= 0.5 && Math.abs(b.ez / c.ez - 1) < 1e-4;
    if (!okTs || !okDom) fail = true;
    console.log(`rustcamera ${b.name.padEnd(13)} ${f2(a.ez).padStart(6)} ${f2(a.x).padStart(8)} ${f2(a.y).padStart(9)}   | ${f2(c.ez).padStart(6)} ${f2(c.x).padStart(8)} ${f2(c.y).padStart(9)}  ${String(c.fit).padEnd(5)} | ${domErr.toFixed(3)}${okTs ? '' : `  FAIL (vs the page's own: zoom ${a.ez.toFixed(4)} / ${c.ez.toFixed(4)}, fit ${a.fit} / ${c.fit})`}${exact ? '' : `  (place ${(c.x - a.x).toFixed(1)}, ${(c.y - a.y).toFixed(1)} px from the page's: timing-dependent)`}${okDom ? '' : '  FAIL (DOM)'}`);
  }
  const limitsOk = Math.abs(rs.find((r) => r.name === 'past max').rust.ez - 5) < 1e-9 && Math.abs(rs.find((r) => r.name === 'past min').rust.ez - Math.min(0.5, layout.view[2] / layout.content[0])) < 1e-9;
  const snapOk = ['snap', 'back to fit'].every((n) => { const r = rs.find((q) => q.name === n).rust; return r.fit === 'width' && Math.abs(r.ez - zf) < 1e-9; });
  const fitErr = Math.max(Math.abs(afterFit.x - afterFit.rust.x), Math.abs(afterFit.y - afterFit.rust.y));
  const fitOk = afterFit.rust.fit === 'width' && Math.abs(afterFit.rust.ez - zf) < 1e-9 && fitErr <= 0.5;
  console.log(`rustcamera limits ${limitsOk ? 'ok' : 'FAIL'} (max 5, min min(0.5, fit)), snap to fit ${snapOk ? 'ok' : 'FAIL'}, the fit button through Rust: zoom ${afterFit.rust.ez.toFixed(4)} DOM ${fitErr.toFixed(3)} px${fitOk ? '' : '  FAIL'}`);
  behind.sort((x, y) => x - y);
  const q = (v) => (behind.length ? behind[Math.min(behind.length - 1, Math.floor(behind.length * v))] : NaN);
  // Either the page follows (each frame on a camera Rust had, at most a frame late) or it is
  // hidden while the camera moves (docs/native-editor.md S1).
  const lagOk = hiddenFrames > 50 ? unmatched <= Math.max(3, samples * 0.02) : behind.length > 50 && q(0.95) <= 1 && unmatched <= samples * 0.02;
  if (hiddenFrames) console.log(`rustcamera page out of the gestures: hidden ${hiddenFrames} page frames while the camera moved, shown ${samples}`);
  console.log(`rustcamera while moving: ${samples} page frames, the DOM showed a camera Rust had left p50 ${q(0.5).toFixed(2)} p95 ${q(0.95).toFixed(2)} max ${q(1).toFixed(2)} page frames before; ${unmatched} frames matched no camera${lagOk ? '' : '  FAIL'}`);
  const rp = pinches.filter((c) => c.gl === 'rust');
  const v = stats.viewport ?? {};
  console.log(`rustcamera gestures: ${v.gestures} recorded by Rust, ${rp.length} in the crash report; last ${JSON.stringify(v.last)}${rp.length >= paths.length - 1 ? '' : '  FAIL'}`);
  if (!limitsOk || !snapOk || !fitOk || !lagOk || rp.length < paths.length - 1) fail = true;
  if (fail) process.exitCode = 1;
  const ri = process.argv.indexOf('--record');
  const rec = ri < 0 ? '' : process.argv[ri + 1] && !process.argv[ri + 1].startsWith('--') ? process.argv[ri + 1] : join(root, 'bench/rust-ref/viewport-paths.json');
  if (rec) {
    writeFileSync(rec, JSON.stringify({ layout, step: 8, paths: paths.map(([name, a, b, ms, kind]) => ({ name, a, b, ms, kind })), page: ts }));
    console.log(`rustcamera recorded ${rec}`);
  }
}

if (ONLY.has('rustcore')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  const cli = join(root, 'target/release/opennote_native_cli');
  await page.exposeFunction('__benchRust', (method, b64) =>
    execFileSync(cli, [method], { input: Buffer.from(b64, 'base64'), maxBuffer: 1 << 30 }).toString('base64'));
  // The shell's binary route (POST opennote://app/__rust/<method>); BENCH_RUST_VIA=base64 leaves it
  // out, so the page must fall back to the message handler.
  const viaBase64 = process.env.BENCH_RUST_VIA === 'base64';
  if (!viaBase64) {
    await page.route('**/__rust/*', (route) => route.fulfill({
      status: 200, contentType: 'application/octet-stream',
      body: execFileSync(cli, [route.request().url().split('/__rust/')[1]], { input: route.request().postDataBuffer(), maxBuffer: 1 << 30 }),
    }));
  }
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench' };
    window.webkit = {
      messageHandlers: {
        opennote: {
          postMessage: async (m) => (m.cmd === 'rust' ? { data: await window.__benchRust(m.method, m.data) } : m.cmd === 'pendingFiles' ? { files: [] } : {}),
        },
      },
    };
  });
  await reopen();
  const events = async () => {
    const st = await page.evaluate(() => JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}'));
    return (st.current?.crumbs ?? []).filter((c) => /^rust-|^gl-ready/.test(c.kind));
  };
  let ev = [];
  for (let i = 0; i < 60 && !ev.some((e) => e.kind === 'gl-ready'); i++) {
    await sleep(500);
    ev = await events();
  }
  for (const e of ev) console.log(`rustcore ${e.kind} ${JSON.stringify({ ...e, t: undefined, kind: undefined })}`);
  const geo = ev.findIndex((e) => e.kind === 'rust-geometry'), ready = ev.findIndex((e) => e.kind === 'gl-ready');
  const wrongRoute = ev.some((e) => e.kind === 'rust-geometry' && e.via !== (viaBase64 ? 'base64' : 'binary'));
  if (geo < 0 || ready < geo || wrongRoute || ev.some((e) => e.kind === 'rust-failed')) {
    console.log('rustcore FAIL: Rust did not prepare the lines before the GPU ink');
    process.exitCode = 1;
  }
  // The lines' equality with TypeScript's is crates/ink's (tests/reference.rs, bench:rustref).
}

// Not in the default run: --only probe, the frame-rate test of Settings > Diagnostics on the open note.
if (ONLY.has('probe')) {
  await reopen();
  await page.waitForFunction(() => window.__opennoteFrameProbe);
  const r = await page.evaluate(() => window.__opennoteFrameProbe.run());
  console.log(`probe    ${Object.entries(r.phases).map(([k, v]) => `${k} ${v ? `${v.fps} fps (p50 ${v.p50} ms)` : '-'}`).join('  ')}  (${CPU}x slower CPU)`);
}
// Not in the default run (run it alone): --native --only cameracoherence [--big <pages>]. The page and
// the native canvas as one piece while Rust moves the camera (rust/DECISIONS.md ADR-008), on an
// iPad-like screen (1024 x 1366 then 1366 x 1024, dpr 2, the editor's toolbar, the iOS safe area),
// a note with ink, a text box and a formula; each path (a constant-speed pan, a pinch, a long
// pinch that rebases, a fling) as the shell would hand it: every finger sample stamped with its
// own time on the shells' clock (CLOCK_MONOTONIC: Node's hrtime) and delivered 0-8 ms late at
// random. Per display tick of the stand-in shell (opennote_native_cli --serve --tick 120, its
// `viewportTrace`): (a) the papers against the ink as drawn, (b) the canvas's placement of the
// text box and the formula against where the page's DOM showed them at that moment (device px),
// (c) the page point first under the fingers against where the camera puts it, (d) the second
// difference of the drawn camera (jumps and judder: a constant-speed pan has none) and the ticks'
// pacing. (2.9.6's camera, once run as "before", is gone from the app since 3.0.3.)
// --big N: the same on a note of N pages (recorded handwriting repeated, a text box and a formula
// every 50 pages) against the small note: open time, ticks, the canvas's draw time (ADR-007).
if (ONLY.has('cameracoherence')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  const monoMs = () => Number(process.hrtime.bigint()) / 1e6;
  const bigPages = Number(arg('big', 0));
  // BENCH_CANVAS_OFF=1: the same notes on the page's own path (no native canvas, its own gestures).
  const CANVAS_OFF = !!process.env.BENCH_CANVAS_OFF;
  // `light`: a long note's pages (every stroke kept to 24 samples, a line's first 8 words).
  const noteOf = (pages, lines, light = false) => {
    const strokes = [], textBlocks = [], latexBlocks = [];
    let n = 0;
    for (let pg = 0; pg < pages; pg++) {
      for (let line = 0; line < lines; line++) {
        let x = 90, words = 0;
        while (x < PAGE_W - 120 && (!light || words++ < 8)) {
          const s0 = recorded[n++ % recorded.length];
          const s = light && s0.samples.length > 24 ? { ...s0, samples: s0.samples.filter((_, i, a) => i % Math.ceil(a.length / 24) === 0 || i === a.length - 1) } : s0;
          const xs = s.samples.map((p) => p[0]), ys = s.samples.map((p) => p[1]);
          const minX = Math.min(...xs), minY = Math.min(...ys), w = Math.max(...xs) - minX, h = Math.max(...ys) - minY;
          const k = Math.min(1, 26 / Math.max(1, h), 60 / Math.max(1, w));
          const ox = x, oy = pg * (PAGE_H + 8) + 90 + line * 40 + (line >= 4 ? 120 : 0);
          strokes.push({ id: `s_${n}_${pg}`, tool: 'pen', color: '#111827', width: s.width || 1.6, opacity: 1, penStyle: s.penStyle || 'fountain', createdAt: 1700000000000 + strokes.length,
            points: s.samples.map((p) => ({ x: ox + (p[0] - minX) * k, y: oy + (p[1] - minY) * k, pressure: p[3] || 0.5, t: p[2] })) });
          x += w * k + 14;
        }
      }
      if (pg % 50 === 0) {
        const top = pg * (PAGE_H + 8);
        textBlocks.push({ id: `tb_${pg}`, x: 120, y: top + 260, width: 320, text: 'A text box moves with the ink', fontSize: 20, color: '#111827', createdAt: 1700000000000 + strokes.length });
        latexBlocks.push({ id: `lx_${pg}`, x: 470, y: top + 250, width: 240, height: 60, latexCode: '\\int_0^1 x^2\\,dx = \\frac{1}{3}', createdAt: 1700000000000 + strokes.length + 1 });
      }
    }
    const now = Date.now();
    return { id: pages > 20 ? 'doc_cc_big' : 'doc_cc', title: pages > 20 ? 'Long note' : 'Coherence note', createdAt: now, updatedAt: now, paperStyle: 'ruled', paperColor: 'white', schemaVersion: 5,
      sheets: Array.from({ length: pages }, (_, i) => ({ id: `sh_${i}`, size: 'letter', orientation: 'portrait' })),
      pages: [{ id: 'page_cc', pageNumber: 1, strokes, latexBlocks, textBlocks, imageBlocks: [] }] };
  };
  const q = (v, p) => pct(v.filter(Number.isFinite), p);
  const f2 = (v) => (Number.isFinite(v) ? v.toFixed(2) : '-');
  let fail = false;

  // One iPad orientation: a context, the stand-in shell, the note opened through the Rust camera.
  const session = async (W, H, note, extra = []) => {
    const dpr = 2;
    const pctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: dpr, hasTouch: true });
    await pctx.addInitScript((off) => {
      window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: !off, nativeViewport: !off };
      window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
      // The iOS shell's safe area (status bar, home indicator) as the page reads it.
      document.addEventListener('DOMContentLoaded', () => {
        document.documentElement.style.setProperty('--sa-top', '24px');
        document.documentElement.style.setProperty('--sa-bottom', '20px');
      });
      // Each painted frame: the content's camera as the DOM shows it, read at the start of the
      // next frame (this loop runs before the page's), stamped with the frame that painted it.
      window.__dom = [];
      let prev = 0;
      const loop = (t) => {
        requestAnimationFrame(loop);
        const outer = document.querySelector('[data-note-content]'), el = outer?.parentElement;
        if (window.__domRec && el && prev) {
          const r = el.getBoundingClientRect(), o = outer.getBoundingClientRect();
          window.__dom.push([performance.timeOrigin + prev, o.left - r.left - el.clientLeft, o.top - r.top - el.clientTop, o.width / parseFloat(outer.firstElementChild.style.width), r.left + el.clientLeft, r.top + el.clientTop, getComputedStyle(outer).opacity === '0']);
        }
        prev = t;
      };
      requestAnimationFrame(loop);
    }, CANVAS_OFF);
    const p = await pctx.newPage();
    p.on('pageerror', (e) => console.error('page error:', e.message));
    // The display's rate: the page's own here (headless Chromium paints at 60), as the owner's iPad
    // runs the page at the display's 120 (--tick to differ).
    const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(W * dpr), String(H * dpr), '--tick', String(arg('tick', 60)), ...extra], { stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = Buffer.alloc(0);
    const waiting = [];
    shell.stdout.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
        const n = buf.readUInt32LE(0);
        waiting.shift()(buf.subarray(4, 4 + n));
        buf = buf.subarray(4 + n);
      }
    });
    const rust = (method, req) => new Promise((res) => {
      waiting.push(res);
      const m = Buffer.from(method), x = Buffer.alloc(4), y = Buffer.alloc(4);
      x.writeUInt32LE(m.length);
      y.writeUInt32LE(req.length);
      shell.stdin.write(Buffer.concat([x, m, y, req]));
    });
    const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
    const call = async (method, obj) => { const r = await rust(method, framed(obj)); return JSON.parse(r.subarray(4, 4 + r.readUInt32LE(0)).toString()); };
    await p.route('**/__rust/*', async (route) => route.fulfill({ status: 200, contentType: 'application/octet-stream',
      body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)) }));
    await p.goto(url);
    // The strokes go in chunks (a 10,000-page note's in one message closed the page).
    const strokesAll = note.pages[0].strokes;
    await p.evaluate(() => { window.__ccStrokes = []; });
    for (let i = 0; i < strokesAll.length; i += 5000) await p.evaluate((c) => { window.__ccStrokes.push(...c); }, strokesAll.slice(i, i + 5000));
    await p.evaluate(async (nt) => {
      nt.pages[0].strokes = window.__ccStrokes;
      window.__ccStrokes = null;
      const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      await new Promise((res, rej) => { const tx = db.transaction('notes', 'readwrite'); tx.objectStore('notes').put(nt); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
      db.close();
    }, { ...note, pages: [{ ...note.pages[0], strokes: [] }] });
    const cdp2 = await pctx.newCDPSession(p);
    let lastOpenInkMs = NaN;
    const open = async () => {
      await p.evaluate(() => {
        localStorage.removeItem('opennote_note_views_v1');
        const st = JSON.parse(localStorage.getItem('opennote_settings_v2') || '{}');
        st.stylusOnly = false;
        localStorage.setItem('opennote_settings_v2', JSON.stringify(st));
      });
      await p.reload();
      const t0 = performance.now(), m0 = monoMs();
      await p.getByText(note.title).first().click({ timeout: 600000 });
      await p.waitForSelector('[data-note-content]', { timeout: 600000 });
      await p.waitForFunction(() => document.querySelector('.katex'), null, { timeout: 30000 }).catch(() => {});
      const openMs = performance.now() - t0;
      // The first frame the canvas drew with every page in view inked (canvasStats
      // pages.inkCompleteMs, on the shells' clock): open to ink.
      let inkMs = NaN;
      for (let i = 0; i < 600 && !CANVAS_OFF && !Number.isFinite(inkMs); i++) {
        const st = await call('canvasStats', {});
        const at = st.pages?.inkCompleteMs ?? 0;
        if (at > m0) inkMs = at - m0;
        else await sleep(5);
      }
      lastOpenInkMs = inkMs;
      await sleep(2500);
      return openMs;
    };
    return { p, call, cdp: cdp2, open, dpr, openInk: () => lastOpenInkMs, close: async () => { shell.stdin.end(); await pctx.close(); } };
  };

  // A path's finger samples every 8.33 ms: [t from start, [[x, y], [x, y]]]; `end`: 'lift' | 'fling'.
  const linear = (a, b, ms) => {
    const n = Math.max(1, Math.round(ms / (1000 / 120)));
    return Array.from({ length: n + 1 }, (_, i) => [(i * ms) / n, a.map(([x, y], k) => [x + ((b[k][0] - x) * i) / n, y + ((b[k][1] - y) * i) / n])]);
  };
  const pathsFor = (W, H) => {
    const cx = W / 2, cy = H / 2 + 60;
    return [
      ['pan', linear([[cx - 100, cy + 250], [cx + 100, cy + 250]], [[cx - 100, cy - 350], [cx + 100, cy - 350]], 1000), 'lift'],
      ['pinch', linear([[cx - 60, cy], [cx + 60, cy]], [[cx - 90, cy - 20], [cx + 90, cy - 20]], 400), 'lift'],
      ['long pinch', linear([[cx - 50, cy], [cx + 50, cy]], [[cx - 150, cy + 40], [cx + 150, cy + 40]], 1500), 'lift'],
      ['fling', linear([[cx - 100, cy + 300], [cx + 100, cy + 300]], [[cx - 100, cy - 100], [cx + 100, cy - 100]], 160), 'fling'],
    ];
  };

  // Runs one path: samples to Rust (stamped, delivered late at random) and to the page (CDP).
  const run = async (s, samples, end) => {
    const { p, call, cdp: c } = s;
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    await p.evaluate(() => { window.__dom = []; window.__domRec = true; });
    await call('viewportTrace', { start: true });
    const wall0 = Date.now(), mono0 = monoMs();
    const sends = [];
    const send = (t, phase, pts, ids) => {
      const stamp = mono0 + t;
      const late = rnd() * 8;
      sends.push(new Promise((res) => setTimeout(() => {
        call('viewportTouch', { touches: pts.map(([x, y], i) => [ids ? ids[i] : i, phase, x, y, stamp]) }).then(res);
      }, Math.max(0, stamp + late - monoMs()))));
    };
    const tp = (type, pts, ids) => c.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], i) => ({ x, y, id: ids ? ids[i] : i })) }).catch(() => {});
    let last = samples[0][1];
    for (const [t, pts] of samples) {
      const wait = mono0 + t - monoMs();
      if (wait > 1) await sleep(wait);
      send(t, t === 0 ? 0 : 1, pts);
      void tp(t === 0 ? 'touchStart' : 'touchMove', pts);
      last = pts;
    }
    const tEnd = samples[samples.length - 1][0];
    if (end === 'fling') {
      const v = [(last[0][0] - samples[samples.length - 2][1][0][0]), (last[0][1] - samples[samples.length - 2][1][0][1])];
      send(tEnd + 2, 2, [last[1]], [1]);
      void tp('touchEnd', [last[1]], [1]);
      for (let i = 1; i <= 3; i++) {
        const pt = [[last[0][0] + v[0] * i, last[0][1] + v[1] * i]];
        await sleep(8.33);
        send(tEnd + i * 8.33, 1, pt, [0]);
        void tp('touchMove', pt, [0]);
      }
      send(tEnd + 30, 2, [[last[0][0] + v[0] * 3, last[0][1] + v[1] * 3]], [0]);
    } else send(tEnd + 2, 2, last);
    void tp('touchEnd', []);
    await Promise.all(sends);
    await sleep(end === 'fling' ? 3000 : 1000);
    const ticks = (await call('viewportTrace', {})).ticks;
    const dom = await p.evaluate(() => { window.__domRec = false; return window.__dom; });
    // The page's clock (wall ms) on the shells' monotonic line.
    return { ticks, dom: dom.map((d) => [d[0] - wall0 + mono0, ...d.slice(1)]) };
  };

  // The numbers of one path: what was drawn on each tick against the DOM shown then.
  const measure = (name, { ticks, dom }, pts, dpr) => {
    const T = ticks.map((r) => r[0]);
    const gaps = T.slice(1).map((t, i) => t - T[i]);
    const inkPaper = Math.max(0, ...ticks.map((r) => r[14] ?? 0).filter(Number.isFinite));
    const under = ticks.filter((r) => r[16] >= 2 && Number.isFinite(r[13])).map((r) => r[13]);
    // (b): each tick's drawn camera against the DOM's shown at that tick's presentation time: a
    // page frame painted at rAF time t reaches the screen a page frame later (its median interval).
    const pageGaps = dom.slice(1).map((d, i) => d[0] - dom[i][0]);
    const lDom = q(pageGaps, 0.5) || 1000 / 60;
    const vsDom = [];
    let j = -1;
    for (const r of ticks) {
      while (j + 1 < dom.length && dom[j + 1][0] + lDom <= r[0]) j++;
      if (j < 0) continue;
      const d = dom[j];
      // A page that does not follow the camera (ADR-011) is hidden while it moves: nothing of it
      // is on screen to be out of place.
      if (d[6]) continue;
      vsDom.push(Math.max(...pts.map(([qx, qy]) => Math.hypot(r[7] + qx * r[9] - (d[1] + qx * d[3]), r[8] + qy * r[9] - (d[2] + qy * d[3])) * dpr)));
    }
    // When the canvas first drew each camera the DOM showed, after the DOM's frame (ms): the
    // canvas's delay behind the DOM it follows (the DOM reaches the screen about a page frame
    // after its rAF; the model above).
    const delays = [];
    for (const d of dom) {
      const r = ticks.find((r) => r[0] >= d[0] && Math.abs(r[7] - d[1]) < 0.02 && Math.abs(r[8] - d[2]) < 0.02 && Math.abs(r[9] / d[3] - 1) < 1e-5);
      if (r) delays.push(r[0] - d[0]);
    }
    // (d): a fixed page point's drawn place from tick to tick (device px): its second difference
    // (0 for a constant-speed pan; a jump or judder shows as a spike), over the gesture's ticks.
    const [qx, qy] = pts[0];
    const moving = ticks.map((r) => [r[11] + qx * r[10], r[12] + qy * r[10]]);
    const second = [];
    for (let i = 2; i < moving.length; i++) {
      const ax = moving[i][0] - 2 * moving[i - 1][0] + moving[i - 2][0], ay = moving[i][1] - 2 * moving[i - 1][1] + moving[i - 2][1];
      second.push(Math.hypot(ax, ay));
    }
    const ruleOut = second;
    // The newest camera's (the input's) second difference, the same point.
    const newest = ticks.map((r) => [(r[2] + qx * r[4]) * dpr, (r[3] + qy * r[4]) * dpr]);
    const inD2 = [];
    for (let i = 2; i < newest.length; i++) inD2.push(Math.hypot(newest[i][0] - 2 * newest[i - 1][0] + newest[i - 2][0], newest[i][1] - 2 * newest[i - 1][1] + newest[i - 2][1]));
    return { name, ticks: ticks.length, pageP50: q(pageGaps, 0.5), inD2P95: q(inD2, 0.95), inD2Max: inD2.length ? Math.max(...inD2) : NaN, gapP50: q(gaps, 0.5), gapP95: q(gaps, 0.95), gapMax: Math.max(0, ...gaps), inkPaper,
      underMax: under.length ? Math.max(...under) : NaN, underP95: q(under, 0.95), domP50: q(vsDom, 0.5), domP95: q(vsDom, 0.95), domMax: vsDom.length ? Math.max(...vsDom) : NaN,
      delayP50: q(delays, 0.5), delayP95: q(delays, 0.95), matched: dom.length ? delays.length / dom.length : NaN,
      d2P95: q(ruleOut, 0.95), d2Max: ruleOut.length ? Math.max(...ruleOut) : NaN, alone: ticks.filter((r) => r[15]).length };
  };

  const report = (label, m) => console.log(`cameracoherence ${label.padEnd(26)} ${m.name.padEnd(10)} page frame ${f2(m.pageP50)} ms, ticks ${String(m.ticks).padStart(4)} gap p50 ${f2(m.gapP50)} p95 ${f2(m.gapP95)} max ${f2(m.gapMax)} | ink-paper ${f2(m.inkPaper)} | under fingers max ${f2(m.underMax)} | DOM vs canvas p50 ${f2(m.domP50)} p95 ${f2(m.domP95)} max ${f2(m.domMax)} dev px, DOM cameras drawn ${(100 * m.matched).toFixed(0)}% after p50 ${f2(m.delayP50)} p95 ${f2(m.delayP95)} ms | d2 drawn p95 ${f2(m.d2P95)} max ${f2(m.d2Max)}, camera p95 ${f2(m.inD2P95)} max ${f2(m.inD2Max)} | alone ${m.alone}`);

  const small = noteOf(4, 6);
  // BENCH_CC_LONG_ONLY=1: the long note's part alone (with --big).
  for (const [W, H] of CANVAS_OFF || process.env.BENCH_CC_LONG_ONLY ? [] : arg('orient') === 'portrait' ? [[1024, 1366]] : [[1024, 1366], [1366, 1024]]) {
    const s = await session(W, H, small);
    for (const mode of ['after']) {
      await s.open();
      // The text box's and the formula's corners in content px at zoom 1 (from the DOM at rest).
      const pts = await s.p.evaluate(() => {
        const outer = document.querySelector('[data-note-content]');
        const o = outer.getBoundingClientRect(), z = o.width / parseFloat(outer.firstElementChild.style.width);
        return [document.querySelector('[data-text-id]'), document.querySelector('.katex')].filter(Boolean).map((e) => {
          const b = e.getBoundingClientRect();
          return [(b.left - o.left) / z, (b.top - o.top) / z];
        });
      });
      for (const [name, samples, end] of pathsFor(W, H)) {
        await s.call('viewportSet', { op: 'fitWidth' });
        await s.call('viewportSet', { op: 'scrollTo', y: 0 });
        await sleep(600);
        const raw = await run(s, samples, end);
        if (process.env.BENCH_CC_DUMP) writeFileSync(join(process.env.BENCH_CC_DUMP, `cc-${W}x${H}-${mode}-${name.replace(' ', '_')}.json`), JSON.stringify({ pts, ...raw }));
        const m = measure(name, raw, pts.length ? pts : [[0, 0]], s.dpr);
        report(`${W}x${H} ${mode}`, m);
        // The canvas is the DOM's camera (b), paper and ink one transform (a), a constant-speed pan
        // drawn evenly (d). (c) is reported: the ported pinch's start (useViewport drops the movement
        // not yet scrolled when the pinch engages) leaves the fingers by a pixel or two, as the page's own.
        if (mode === 'after' && (m.inkPaper > 0.01 || m.domP50 > 1 || (name === 'pan' && m.inD2P95 > 1))) fail = true;
      }
    }
    await s.close();
  }
  if (bigPages > 0) {
    // The long note against the small one, canvas on, portrait; the stand-in waits for the GPU
    // after each frame (a surface's next image would), so a frame's GPU cost shows in the ticks.
    const mb = (v) => (Number.isFinite(v) ? v.toFixed(1) : '-');
    const pagesLine = (st) => { const g = st.pages ?? {}; return `drawn ${g.drawn} placements, ${g.drawnCapsules} capsules (of ${st.capsules} held in ${st.scenes} scenes) | gpu ${f2(g.gpuMs)} worst ${f2(g.worstGpuMs)} ms | GPU ${mb(g.gpuMB)}/${mb(g.gpuBudgetMB)} MB, kept ${mb(g.heldMB)}/${mb(g.cpuBudgetMB)} MB`; };
    const gpuWait = process.env.BENCH_NO_GPU_WAIT ? [] : ['--gpu-wait'];
    for (const nt of [small, noteOf(bigPages, 1, true)]) {
      const s = await session(1024, 1366, nt, gpuWait);
      const openMs = await s.open();
      const name0 = `${String(nt.sheets.length).padStart(5)} pages`;
      console.log(`cameracoherence long note ${name0} open ${openMs.toFixed(0)} ms (formula shown), open to ink ${f2(s.openInk())} ms`);
      // Rust's copy of the note sent whole on open (rustCore documentStart, `doc-page`).
      // (On the session's own page: the bench's main page is not this note's.)
      await sleep(1500);
      const docPages = await s.p.evaluate(() => (window.__opennoteDocPage ? [window.__opennoteDocPage] : []));
      console.log(`cameracoherence long note ${name0} Rust's copy sent whole: ${docPages.map((c) => `${c.strokes} strokes, ${c.points} points: ${(c.bytes / 1e6).toFixed(1)} MB of points made ready in ${c.encodeMs} ms on the page, ${c.ms} ms to Rust's reply through the bench's stand-in`).join('') || 'none'}`);
      for (const [name, samples, end] of pathsFor(1024, 1366).filter(([n]) => n !== 'long pinch')) {
        await s.call('viewportSet', { op: 'fitWidth' });
        await s.call('viewportSet', { op: 'scrollTo', y: 0 });
        await sleep(600);
        const r = await run(s, samples, end);
        const pageGaps = r.dom.slice(1).map((d, i) => d[0] - r.dom[i][0]);
        const m = measure(name, r, [[0, 0]], s.dpr);
        const st = await s.call('canvasStats', {});
        console.log(`cameracoherence long note ${name0} ${name.padEnd(6)} open ${openMs.toFixed(0)} ms | ticks gap p50 ${f2(m.gapP50)} p95 ${f2(m.gapP95)} max ${f2(m.gapMax)} | page frames p50 ${f2(q(pageGaps, 0.5))} p95 ${f2(q(pageGaps, 0.95))} | canvas draw last ${f2(st.lastDrawMs)} worst ${f2(st.worstDrawMs)} ms, ${pagesLine(st)} | d2 max ${f2(m.d2Max)}`);
      }
      if (nt.sheets.length > 20 && CANVAS_OFF) {
        // The page's own path: its scroll view moved 0.5 page per frame through 500 pages.
        const gaps = await s.p.evaluate(async () => {
          const el = document.querySelector('[data-note-content]').parentElement;
          const pageH = el.scrollHeight / 2000;
          el.scrollTop = 10 * pageH;
          await new Promise((r) => setTimeout(r, 800));
          const out = [];
          let prev = 0;
          await new Promise((res) => {
            let i = 0;
            const f = (t) => {
              if (prev) out.push(t - prev);
              prev = t;
              el.scrollTop += pageH * 0.5;
              if (++i < 1000) requestAnimationFrame(f); else res();
            };
            requestAnimationFrame(f);
          });
          return out;
        });
        const mem = await s.p.evaluate(() => performance.memory ? performance.memory.usedJSHeapSize / 1048576 : NaN);
        console.log(`cameracoherence long note ${name0} canvas off, scrolled through 500 pages: page frames p50 ${f2(q(gaps, 0.5))} p95 ${f2(q(gaps, 0.95))} max ${f2(Math.max(...gaps))} ms | JS heap ${mb(mem)} MB | DOM ${await s.p.evaluate(() => document.querySelectorAll('*').length)} elements`);
      }
      if (nt.sheets.length > 20 && !CANVAS_OFF) {
        // Where page k's top is (content px at zoom 1): the surface's place in the content.
        const pad = await s.p.evaluate(() => parseFloat(document.querySelector('[data-note-content] > div > div')?.style.top || '0'));
        const pageH = 1056;
        // A fast fling through 500 pages (a constant 0.5 page per 60 Hz frame, 30 pages a second)
        // with the device's budgets, then with small ones (GPU 8 MB, kept 16 MB): memory every 50
        // pages (it stops growing at the budget), the ticks, and each page's time to ink.
        for (const [label, budget, from] of [['device budgets', {}, 10], ['small budgets', { gpuMB: 8, cpuMB: 16 }, Math.min(600, nt.sheets.length - 520)]]) {
          await s.call('canvasBudget', budget);
          await s.call('viewportSet', { op: 'fitWidth' });
          await s.call('viewportSet', { op: 'scrollTo', y: pad + from * pageH });
          await sleep(800);
          await s.call('canvasStats', { resetInk: true });
          await sleep(100);
          await s.call('viewportTrace', { start: true });
          const mem = [];
          const t0 = monoMs();
          const frames = 1000;
          for (let i = 1; i <= frames; i++) {
            const wait = t0 + i * (1000 / 60) - monoMs();
            if (wait > 1) await sleep(wait);
            await s.call('viewportSet', { op: 'scrollTo', y: pad + (from + i * 0.5) * pageH });
            if (i % 100 === 0) {
              const st = await s.call('canvasStats', {});
              mem.push(`${i / 2}: GPU ${mb(st.pages.gpuMB)} kept ${mb(st.pages.heldMB)} MB (${st.pages.held} held, ${st.pages.resident} on GPU)`);
            }
          }
          await sleep(1500);
          const ticks = (await s.call('viewportTrace', {})).ticks;
          const T = ticks.map((t) => t[0]);
          const gaps = T.slice(1).map((t, i) => t - T[i]);
          const st = await s.call('canvasStats', {});
          const w = st.pages.inkWait;
          console.log(`cameracoherence long note ${name0} fling 500 pages, ${label}: ticks gap p50 ${f2(q(gaps, 0.5))} p95 ${f2(q(gaps, 0.95))} max ${f2(Math.max(0, ...gaps))} | time to ink ${w.n} pages p50 ${f2(w.p50)} p95 ${f2(w.p95)} max ${f2(w.max)} ms, ${w.unfilled} left before their ink | ${pagesLine(st)}, ${st.pages.evictions} evictions, ${st.pages.dropped} dropped for memory`);
          console.log(`cameracoherence long note ${name0}   memory after N pages: ${mem.join(' | ')}`);
        }
        await s.call('canvasBudget', {});
        // Go to page 1,500 (or the last but one): its ink within 100 ms.
        const target = Math.min(1500, nt.sheets.length - 2);
        await s.call('viewportSet', { op: 'scrollTo', y: pad + 5 * pageH });
        await sleep(1000);
        const g0 = monoMs();
        await s.call('viewportSet', { op: 'scrollTo', y: pad + target * pageH });
        let goMs = NaN;
        for (let i = 0; i < 400 && !Number.isFinite(goMs); i++) {
          const st = await s.call('canvasStats', {});
          if ((st.pages?.inkCompleteMs ?? 0) > g0) goMs = st.pages.inkCompleteMs - g0;
          else await sleep(2);
        }
        console.log(`cameracoherence long note ${name0} go to page ${target + 1}: ink in ${f2(goMs)} ms${goMs <= 100 ? '' : ' (over 100 ms)'}`);
      }
      await s.close();
    }
  }
  console.log(`cameracoherence ${fail ? 'FAIL' : 'ok'}`);
  if (fail) process.exitCode = 1;
}

// Not in the default run (run it alone): --only canvasfallback. Never a black page (rustCore
// `fallBackFromNativeCanvas`): a stand-in shell whose canvas has no host / presents nothing / fails
// its frames; within a few seconds the page must draw the note's ink itself, the desk opaque again,
// with `canvas-fallback` in the crash report.
if (ONLY.has('canvasfallback')) {
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const cases = [
    ['no host', { attached: false, frames: 0, errors: 1, failedFrames: 0, error: 'attach: self-test failed', firstError: 'attach: self-test failed' }],
    ['presents nothing', { attached: true, frames: 0, errors: 0, failedFrames: 0 }],
    ['frames failing', null],
  ];
  for (const [name, fixed] of cases) {
    const pctx = await browser.newContext({ viewport: { width: 1024, height: 1366 }, deviceScaleFactor: 2, hasTouch: true });
    await pctx.addInitScript(() => {
      window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true, nativeViewport: true };
      window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
    });
    const p = await pctx.newPage();
    let calls = 0;
    await p.route('**/__rust/*', async (route) => {
      const method = route.request().url().split('/__rust/')[1];
      let meta = { ok: true, attached: true };
      if (method === 'canvasStats') {
        calls++;
        // 'frames failing': a host that drew once, then every frame fails.
        meta = fixed ?? { attached: true, frames: 1, errors: calls * 4, failedFrames: calls * 4, error: 'validation' };
      }
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: framed(meta) });
    });
    await p.goto(url);
    await p.evaluate(async (nt) => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      await new Promise((res, rej) => { const tx = db.transaction('notes', 'readwrite'); tx.objectStore('notes').put(nt); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
      db.close();
    }, seedNote());
    await p.reload();
    await p.getByText('Bench note').first().click();
    const before = await p.evaluate(() => ({ native: document.documentElement.classList.contains('on-native-canvas'), paths: document.querySelectorAll('[data-note-content] svg path').length }));
    await sleep(6000);
    const after = await p.evaluate(() => ({
      native: document.documentElement.classList.contains('on-native-canvas'),
      paths: document.querySelectorAll('[data-note-content] svg path').length,
      canvases: document.querySelectorAll('[data-note-content] canvas').length,
      log: (JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs ?? []).filter((c) => c.kind === 'canvas-fallback').map((c) => c.why),
    }));
    const ok = before.native && !after.native && (after.paths > 100 || after.canvases > 0) && after.log.length === 1;
    console.log(`canvasfallback ${name.padEnd(17)} at open: native ${before.native}, page ink paths ${before.paths} | after 6 s: native ${after.native}, page ink paths ${after.paths}, canvases ${after.canvases}, canvas-fallback ${JSON.stringify(after.log)} ${ok ? 'ok' : 'FAIL'}`);
    if (!ok) process.exitCode = 1;
    await pctx.close();
  }
}

// Not in the default run (run it alone: it installs a stand-in shell): --only nativepinch, the
// messages the iOS shell's pinch snapshot gets (nativePinch.ts), and where its last transform puts a
// page against where the page really is once drawn at the new zoom (they must match: no jump when
// the snapshot goes).
if (ONLY.has('nativepinch')) {
  await page.addInitScript(() => {
    window.__pinchMsgs = [];
    // Low Power Mode: the shell draws the pinch (useViewport, shellDrawsPinch).
    window.OpenNoteNative = { platform: 'ios', version: 'bench', lowPower: true };
    // The page where it is when the snapshot is taken ('b').
    const sheet = () => { const r = document.querySelector('[data-ink-key]').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width }; };
    window.webkit = { messageHandlers: { opennotePinch: { postMessage: (m) => { if (m[0] === 'b') window.__pinchAt = sheet(); window.__pinchMsgs.push([performance.now(), m]); } } } };
  });
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const sheet = () => page.evaluate(() => { const r = document.querySelector('[data-ink-key]').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width }; });
  for (const [a, b] of [[[[360, 640], [460, 640]], [[420, 420], [760, 520]]], [[[300, 600], [520, 600]], [[380, 700], [440, 700]]]]) {
    await page.evaluate(() => (window.__pinchMsgs = []));
    await fingers(a, b, 500, false);
    await touch('touchEnd', []);
    await sleep(1200);
    const after = await sheet();
    const msgs = await page.evaluate(() => window.__pinchMsgs);
    const before = await page.evaluate(() => window.__pinchAt);
    const kinds = msgs.map(([, m]) => m[0]).join('');
    const B = msgs.find(([, m]) => m[0] === 'b')[1].split(',').map(Number);
    const M = msgs.filter(([, m]) => m[0] === 'm').pop()[1].split(',').map(Number);
    const [ax, ay, c0x, c0y] = [B[2], B[3], B[6], B[7]], [k, cx, cy] = [M[2], M[3], M[4]];
    // The snapshot maps a point p (relative to the area) to c + k (p - c0).
    const px = ax + cx + k * (before.x - ax - c0x), py = ay + cy + k * (before.y - ay - c0y);
    const E = msgs.find(([, m]) => m[0] === 'e'), lastMove = msgs.filter(([, m]) => m[0] === 'm').pop()[0];
    const e = E?.[1].split(',').map(Number) ?? [];
    const settled = e.length >= 5 ? `, settles at (${(ax + e[3] + e[2] * (before.x - ax - c0x)).toFixed(1)}, ${(ay + e[4] + e[2] * (before.y - ay - c0y)).toFixed(1)}) w ${(before.w * e[2]).toFixed(1)}` : '';
    console.log(`nativepinch ${kinds[0]} m x${(kinds.match(/m/g) ?? []).length} ${kinds.slice(-1)}  fingers leave the page at (${px.toFixed(1)}, ${py.toFixed(1)}) w ${(before.w * k).toFixed(1)}${settled}; drawn at (${after.x.toFixed(1)}, ${after.y.toFixed(1)}) w ${after.w.toFixed(1)}  end ${E ? (E[0] - lastMove).toFixed(0) + ' ms after the last move' : 'MISSING'}`);
  }
}
// Not in the default run: --only panpinch --shots <dir>: two fingers zoom in while moving across
// the screen; the page must be where the fingers left it, while they move and after they lift.
if (ONLY.has('panpinch') && arg('shots')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await fingers([[360, 640], [460, 640]], [[420, 420], [760, 520]], 500, false);
  await sleep(300);
  await page.screenshot({ path: join(arg('shots'), 'panpinch-moving.png'), clip: { x: 300, y: 300, width: 400, height: 300 } });
  await touch('touchEnd', []);
  await sleep(1200);
  await page.screenshot({ path: join(arg('shots'), 'panpinch-after.png'), clip: { x: 300, y: 300, width: 400, height: 300 } });
  console.log(`panpinch zoom ${await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1])}%`);
}
// Not in the default run: --only closeup --shots <dir> zooms to 500% with the buttons (no pinch) and
// saves the ink at full resolution, to judge how handwriting looks zoomed in.
if (ONLY.has('closeup') && arg('shots')) {
  // One recording at its real size (page px as written on the iPad), in a note of its own.
  const file = arg('rec', 'pen-20261013-150111-114strokes.json');
  const rec = JSON.parse(readFileSync(join(recDir, file), 'utf8'));
  const strokes = rec.strokes.filter((st) => st.tool === 'pen').map((st, i) => ({
    id: `cu_${i}`, tool: 'pen', color: '#111827', width: st.width || 1.6, opacity: 1, penStyle: st.penStyle || 'fountain', createdAt: 1700000000000 + i,
    points: st.samples.map((p) => ({ x: p[0], y: p[1], pressure: p[3], t: p[2] })),
  }));
  const now = Date.now();
  await page.evaluate(async (note) => {
    const db = await new Promise((res) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); });
    await new Promise((res) => { const tx = db.transaction('notes', 'readwrite'); tx.objectStore('notes').put(note); tx.oncomplete = res; });
    db.close();
  }, { id: 'doc_closeup', title: 'Closeup note', createdAt: now, updatedAt: now + 1e6, paperStyle: 'blank', paperColor: 'white', schemaVersion: 3,
       pages: [{ id: 'page_cu', pageNumber: 1, strokes, latexBlocks: [], textBlocks: [], imageBlocks: [] }] });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await page.getByText('Closeup note').first().click();
  await sleep(2500);
  // Centre the view on the writing, at a few zoom levels (canvas ink below about 250%, vector above).
  const xs = strokes.flatMap((st) => st.points.map((p) => p.x)), ys = strokes.flatMap((st) => st.points.map((p) => p.y));
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = Math.min(...ys) + 60;
  const centre = () => page.evaluate(([cx, cy]) => {
    const el = [...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 500 && getComputedStyle(d).overflow === 'auto');
    const outer = el.firstElementChild;
    const z = parseFloat(document.body.innerText.match(/(\d+)%/)[1]) / 100;
    el.scrollLeft = outer.offsetLeft + (16 + cx) * z - el.clientWidth / 2;
    el.scrollTop = outer.offsetTop + (16 + cy) * z - el.clientHeight / 2;
  }, [cx, cy]);
  let steps = 0;
  // --steps: zoom-in steps (x1.25 each from fitting the width) for each close-up.
  for (const target of arg('steps', '3,4,5,12').split(',').map(Number)) {
    while (steps < target) {
      await page.keyboard.press('Control+Equal');
      await sleep(150);
      steps++;
    }
    await sleep(600);
    await centre();
    await sleep(1500);
    const z = await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1]);
    console.log(`closeup  zoom ${z}%, ${strokes.length} strokes from ${file}`);
    await page.screenshot({ path: join(arg('shots'), `closeup-${z}.png`), clip: { x: 0, y: 250, width: 820, height: 800 } });
  }
  // Zoomed in, the committed ink is a sharp canvas over the view (SharpInk) with a hole in the page
  // canvases under it. Scrolled: right away the page canvases show the ink there (never blank),
  // once the view rests it is sharp again.
  const sharpState = () => page.evaluate(() => {
    const sharp = [...document.querySelectorAll('canvas')].filter((c) => c.style.display !== 'none' && c.className.includes('absolute') && c.parentElement?.classList.contains('on-page'));
    const holes = [...document.querySelectorAll("[data-ink-key]")].filter((d) => d.style.visibility === "hidden").length;
    return sharp.map((c) => `${c.width}x${c.height} at ${c.style.left},${c.style.top} size ${c.style.width}`).join(' ') + ` | page canvases hidden ${holes}`;
  });
  console.log(`closeup  sharp canvas: ${await sharpState()}`);
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 500 && getComputedStyle(d).overflow === 'auto');
    el.scrollTop += 700;
    el.scrollLeft -= 300;
  });
  await sleep(30);
  await page.screenshot({ path: join(arg('shots'), 'closeup-scrolled-now.png'), clip: { x: 0, y: 250, width: 820, height: 800 } });
  await sleep(800);
  await page.screenshot({ path: join(arg('shots'), 'closeup-scrolled-rested.png'), clip: { x: 0, y: 250, width: 820, height: 800 } });
  console.log(`closeup  after scrolling: ${await sharpState()}`);
}
// Not in the default run: --only canvasmem reports the canvases' backing memory at a few zooms
// (zoomed with the buttons, view on the first page). WebKit gives a canvas a GPU backing only up to
// 5120x2880 px, and a 4 GB iPad runs short of that memory long before a newer one.
if (ONLY.has('canvasmem')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const report = () => page.evaluate(() => {
    const cs = [...document.querySelectorAll('canvas')].filter((c) => c.width * c.height > 1);
    const px = cs.map((c) => c.width * c.height);
    const mb = (n) => ((n * 4) / 1048576).toFixed(0);
    const z = document.body.innerText.match(/(\d+)%/)?.[1];
    const big = cs.filter((c) => c.width * c.height > 5120 * 2880).map((c) => `${c.width}x${c.height} (css ${c.style.width} x ${c.style.height}, ${c.parentElement?.dataset.inkKey ? 'page tile' : c.className || 'canvas'})`);
    return `zoom ${z}%: ${cs.length} canvases, ${mb(px.reduce((a, b) => a + b, 0))} MB, largest ${mb(Math.max(0, ...px))} MB, ${big.length} over the GPU limit${big.length ? ': ' + big.join(', ') : ''}`;
  });
  console.log(`canvasmem ${await report()}`);
  for (let i = 0; i < 9; i++) {
    await page.keyboard.press('Control+Equal');
    await sleep(900);
    console.log(`canvasmem ${await report()}`);
  }
}
// --only resize8: lassoes handwriting, drags the right side handle, then the top-left corner: the
// side must change only the width, the corner both, with the opposite corner staying put.
if (ONLY.has('resize8')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.locator('button[title^="Lasso"]').click();
  await sleep(300);
  const loop = Array.from({ length: 60 }, (_, i) => {
    const a = (i / 59) * Math.PI * 2;
    return [300 + Math.cos(a) * 120, 470 + Math.sin(a) * 45];
  });
  await mouse('mousePressed', loop[0][0], loop[0][1]);
  for (const [x, y] of loop.slice(1)) {
    await mouse('mouseMoved', x, y);
    await sleep(8);
  }
  await mouse('mouseReleased', loop[59][0], loop[59][1]);
  await sleep(800);
  const boxOf = () => page.locator('[data-selection-box]').first().boundingBox();
  const drag = async (handle, ddx, ddy) => {
    const h = await page.locator(`[data-resize="${handle}"]`).boundingBox();
    if (!h) return false;
    const hx = h.x + h.width / 2, hy = h.y + h.height / 2;
    await mouse('mousePressed', hx, hy);
    for (let i = 1; i <= 20; i++) {
      await mouse('mouseMoved', hx + (ddx * i) / 20, hy + (ddy * i) / 20);
      await sleep(10);
    }
    await mouse('mouseReleased', hx + ddx, hy + ddy);
    await sleep(900);
    return true;
  };
  const r = (b) => (b ? `x ${b.x.toFixed(0)} y ${b.y.toFixed(0)} w ${b.width.toFixed(0)} h ${b.height.toFixed(0)}` : 'none');
  const b0 = await boxOf();
  const ok1 = await drag('1,0', 80, 40);
  const b1 = await boxOf();
  const ok2 = await drag('-1,-1', -40, -30);
  const b2 = await boxOf();
  console.log(`resize8  start ${r(b0)}`);
  console.log(`resize8  right side +80 (and 40 down): ${ok1 ? r(b1) : 'no handle'}`);
  console.log(`resize8  top-left corner -40,-30: ${ok2 ? r(b2) : 'no handle'}`);
  if (arg('shots')) await page.screenshot({ path: join(arg('shots'), 'resize8.png'), clip: { x: 0, y: 300, width: 820, height: 420 } });
}
// Not in the default run: --only selshots --shots <dir> lassoes some handwriting, enlarges the
// selection with its corner handle, then zooms in: the selected ink must stay as sharp as the rest.
if (ONLY.has('selshots') && arg('shots')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.locator('button[title^="Lasso"]').click();
  await sleep(300);
  const loop = Array.from({ length: 60 }, (_, i) => {
    const a = (i / 59) * Math.PI * 2;
    return [300 + Math.cos(a) * 120, 470 + Math.sin(a) * 45];
  });
  await mouse('mousePressed', loop[0][0], loop[0][1]);
  for (const [x, y] of loop.slice(1)) {
    await mouse('mouseMoved', x, y);
    await sleep(8);
  }
  await mouse('mouseReleased', loop[59][0], loop[59][1]);
  await sleep(800);
  const h = await page.locator('[data-resize="1,1"]').boundingBox();
  if (!h) console.log('selshots (no resize handle)');
  else {
    const hx = h.x + h.width / 2, hy = h.y + h.height / 2;
    await mouse('mousePressed', hx, hy);
    for (let i = 1; i <= 30; i++) {
      await mouse('mouseMoved', hx + i * 7, hy + i * 3);
      await sleep(10);
    }
    await mouse('mouseReleased', hx + 210, hy + 90);
    await sleep(1200);
    await page.screenshot({ path: join(arg('shots'), 'sel-100.png'), clip: { x: 0, y: 330, width: 820, height: 420 } });
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Control+Equal');
      await sleep(200);
    }
    await sleep(1500);
    const z = await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1]);
    await page.screenshot({ path: join(arg('shots'), 'sel-zoomed.png') });
    console.log(`selshots enlarged and zoomed to ${z}%`);
  }
}
// Not in the default run: --only stress zooms in and out and scrolls around 40 times, then reports
// canvases, canvas memory, JS heap and page errors: nothing may pile up.
if (ONLY.has('stress')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const snap = () => page.evaluate(() => {
    const cs = [...document.querySelectorAll('canvas')].filter((c) => c.width * c.height > 1);
    return { canvases: cs.length, mb: Math.round(cs.reduce((a, c) => a + c.width * c.height * 4, 0) / 1048576), heap: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1048576) };
  });
  const scroller = () => page.evaluate((f) => {
    const el = [...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 500 && getComputedStyle(d).overflow === 'auto');
    el.scrollTop = f * (el.scrollHeight - el.clientHeight);
    el.scrollLeft = (f * 7919 % 1) * (el.scrollWidth - el.clientWidth);
  }, Math.random());
  const before = await snap();
  for (let i = 0; i < 40; i++) {
    const steps = 2 + (i % 6);
    for (let k = 0; k < steps; k++) await page.keyboard.press('Control+Equal');
    await sleep(60 + (i % 3) * 120);
    await scroller();
    await sleep(40);
    await scroller();
    await sleep(150);
    for (let k = 0; k < steps; k++) await page.keyboard.press('Control+Minus');
    await sleep(60);
  }
  // Back where it started, so both snapshots see the same pages.
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 500 && getComputedStyle(d).overflow === 'auto');
    el.scrollTop = 0;
    el.scrollLeft = 0;
  });
  await sleep(2000);
  await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
  await sleep(500);
  const after = await snap();
  console.log(`stress    before ${JSON.stringify(before)}  after ${JSON.stringify(after)}  page errors ${errors.length ? errors.join(' | ') : 'none'}`);
}
// Not in the default run: --only dragshots --shots <dir> zooms in, lassoes some handwriting and
// enlarges it with the corner handle: saved while the finger is still down and after it lifts.
if (ONLY.has('dragshots') && arg('shots')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Control+Equal');
    await sleep(150);
  }
  await sleep(1500);
  await page.locator('button[title^="Lasso"]').click();
  await sleep(300);
  const loop = Array.from({ length: 60 }, (_, i) => {
    const a = (i / 59) * Math.PI * 2;
    return [330 + Math.cos(a) * 150, 600 + Math.sin(a) * 60];
  });
  await mouse('mousePressed', loop[0][0], loop[0][1]);
  for (const [x, y] of loop.slice(1)) {
    await mouse('mouseMoved', x, y);
    await sleep(8);
  }
  await mouse('mouseReleased', loop[59][0], loop[59][1]);
  await sleep(800);
  const h = await page.locator('[data-resize="1,1"]').boundingBox();
  if (h) {
    const hx = h.x + h.width / 2, hy = h.y + h.height / 2;
    await mouse('mousePressed', hx, hy);
    for (let i = 1; i <= 20; i++) {
      await mouse('mouseMoved', hx + i * 6, hy + i * 3);
      await sleep(16);
    }
    await sleep(300);
    await page.screenshot({ path: join(arg('shots'), 'drag-down.png'), clip: { x: 160, y: 480, width: 500, height: 300 } });
    await mouse('mouseReleased', hx + 120, hy + 60);
    await sleep(800);
    await page.screenshot({ path: join(arg('shots'), 'drag-up.png'), clip: { x: 160, y: 480, width: 500, height: 300 } });
  }
  console.log(`dragshots zoom ${await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1])}%${h ? '' : ' (no handle)'}`);
}
// --only tapshots [--shots <dir>]: a selection held down (drawn by the GPU while held) and after it
// is let go (the page's ink), at 100% and zoomed in: the ink must not change size or place.
if (ONLY.has('tapshots')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  /** Bounding box of the dark ink (not the glow) in a screenshot of `clip`. */
  const inkBox = async (clip) => {
    const b64 = (await page.screenshot({ clip })).toString('base64');
    return page.evaluate(async (src) => {
      const im = new Image(); im.src = 'data:image/png;base64,' + src; await im.decode();
      const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
      const x = c.getContext('2d'); x.drawImage(im, 0, 0);
      const d = x.getImageData(0, 0, c.width, c.height).data;
      // Ink coverage (darkness of the red channel: the glow is blue, the ink near black), its total and centre.
      let sum = 0, sx = 0, sy = 0;
      for (let i = 0; i < d.length; i += 4) { const v = Math.max(0, 200 - d[i]) / 200; if (v > 0.05) { const px = (i / 4) % c.width, py = Math.floor(i / 4 / c.width); sum += v; sx += v * px; sy += v * py; } }
      return { ink: Math.round(sum), cx: +(sx / sum).toFixed(2), cy: +(sy / sum).toFixed(2) };
    }, b64);
  };
  // BENCH_GUTTER=1: the scroll view loses 8 px on the right and at the bottom, as with Android's
  // classic scrollbars (styled ::-webkit-scrollbar): its clientWidth / clientHeight are then smaller
  // than its box.
  if (process.env.BENCH_GUTTER) await page.evaluate(() => { const sc = [...document.querySelectorAll('div')].find((d) => d.className.includes('overflow-auto') && d.className.includes('inset-0')); Object.assign(sc.style, { borderRight: '8px solid #ddd', borderBottom: '8px solid #ddd' }); });
  for (const steps of (arg("steps") ?? "0,4").split(",").map(Number)) {
    for (let i = 0; i < steps; i++) { await page.keyboard.press('Control+Equal'); await sleep(150); }
    await sleep(1500);
    await page.locator('button[title^="Lasso"]').click();
    await sleep(300);
    const loop = Array.from({ length: 60 }, (_, i) => { const a = (i / 59) * Math.PI * 2; return [330 + Math.cos(a) * 150, 600 + Math.sin(a) * 60]; });
    await mouse('mousePressed', loop[0][0], loop[0][1]);
    for (const [x, y] of loop.slice(1)) { await mouse('mouseMoved', x, y); await sleep(8); }
    await mouse('mouseReleased', loop[59][0], loop[59][1]);
    await sleep(800);
    const clip = { x: 120, y: 480, width: 420, height: 240 };
    const rest = await inkBox(clip);
    await mouse('mousePressed', 330, 600);
    await sleep(600);
    const held = await inkBox(clip);
    if (arg('shots')) await page.screenshot({ path: join(arg('shots'), `tap-held-${steps}.png`), clip });
    await mouse('mouseReleased', 330, 600);
    await sleep(800);
    const after = await inkBox(clip);
    if (arg('shots')) await page.screenshot({ path: join(arg('shots'), `tap-after-${steps}.png`), clip });
    const zoom = await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1]);
    console.log(`tapshots ${zoom}%  selected ${JSON.stringify(rest)}  held ${JSON.stringify(held)}  after ${JSON.stringify(after)}`);
    const geo = await page.evaluate(() => JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs.filter((c) => c.kind === 'gl-geometry').slice(-1));
    console.log(`tapshots   crash log: ${JSON.stringify(geo)}`);
    await page.keyboard.press('Escape');
    await sleep(300);
  }
}
// Not in the default run: --only liveshots --shots <dir> writes a stroke zoomed in and saves it
// while the pen is down (the live ink) and after it lifts (the finished ink): they must look the same.
if (ONLY.has('liveshots') && arg('shots')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Control+Equal');
    await sleep(150);
  }
  await sleep(1500);
  const z = await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1]);
  // A loop with samples about 6 screen px apart (a quick stroke at 120 Hz).
  const pts = Array.from({ length: 70 }, (_, i) => {
    const a = (i / 69) * Math.PI * 3.2;
    return [300 + Math.cos(a) * 140 + i * 2, 640 + Math.sin(a) * 90];
  });
  await mouse('mousePressed', pts[0][0], pts[0][1]);
  for (const [x, y] of pts.slice(1)) {
    await mouse('mouseMoved', x, y, 0.4 + 0.3 * Math.sin(x / 40));
    await sleep(8);
  }
  await sleep(300);
  await page.screenshot({ path: join(arg('shots'), 'live-down.png'), clip: { x: 120, y: 520, width: 480, height: 260 } });
  await mouse('mouseReleased', pts[pts.length - 1][0], pts[pts.length - 1][1]);
  await sleep(600);
  await page.screenshot({ path: join(arg('shots'), 'live-up.png'), clip: { x: 120, y: 520, width: 480, height: 260 } });
  console.log(`liveshots zoom ${z}%`);
}
// Not in the default run: --only liftshots [--native] [--zsteps a,b] [--scroll N] [--shots <dir>] writes a stroke at fit width
// and zoomed in, then captures the page in the frames after the pen lifts. Per frame: how soft the
// ink's edges are (`soft`: share of ink pixels that are only partly covered; blur raises it) and
// where it is (`dx,dy`: centroid shift from the last frame, in screen px). A finished stroke must
// not start soft and sharpen, nor move.
if (ONLY.has('liftshots')) {
  const clip = { x: 120, y: 520, width: 480, height: 260 };
  const measure = (png) => page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    // Paper is the brightest common value; ink coverage = darkness relative to the darkest pixel.
    let lo = 255, hi = 0;
    for (let i = 0; i < d.length; i += 4) { const l = (d[i] + d[i + 1] + d[i + 2]) / 3; if (l < lo) lo = l; if (l > hi) hi = l; }
    let ink = 0, soft = 0, sx = 0, sy = 0, w = 0;
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      const cov = (hi - (d[i] + d[i + 1] + d[i + 2]) / 3) / Math.max(1, hi - lo);
      if (cov < 0.08) continue;
      ink++;
      if (cov < 0.85) soft++;
      sx += (p % c.width) * cov; sy += Math.floor(p / c.width) * cov; w += cov;
    }
    return { ink, soft: ink ? soft / ink : 0, cx: w ? sx / w : 0, cy: w ? sy / w : 0 };
  }, png.toString('base64'));
  // --blank: a note of its own on blank paper with one small stroke in a corner, so the stroke is
  // written where there is no ink yet (zoomed in: no sharp tile there until it is painted).
  const openBlank = async () => {
    const now = Date.now();
    await page.evaluate(async (note) => {
      const db = await new Promise((res) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); });
      await new Promise((res) => { const tx = db.transaction('notes', 'readwrite'); tx.objectStore('notes').put(note); tx.oncomplete = res; });
      db.close();
    }, { id: 'doc_lift', title: 'Lift note', createdAt: now, updatedAt: now + 2e6, paperStyle: 'blank', paperColor: 'white', schemaVersion: 3,
         pages: [{ id: 'page_lift', pageNumber: 1, latexBlocks: [], textBlocks: [], imageBlocks: [],
           strokes: [{ id: 'lift_0', tool: 'pen', color: '#111827', width: 1.6, opacity: 1, penStyle: 'fountain', createdAt: now,
             points: [0, 1, 2, 3, 4, 5].map((i) => ({ x: 30 + i * 6, y: 30 + (i % 2) * 4, pressure: 0.5, t: i * 8 })) }] }] });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await page.reload();
    await page.getByText('Lift note').first().click();
    await sleep(2500);
    await instrument();
  };
  // --zsteps a,b: the zooms (Ctrl+= presses from fit width; default 0,6: 100% and about 380%).
  for (const zoomSteps of arg('zsteps', '0,6').split(',').map(Number)) {
    if (process.argv.includes('--blank')) await openBlank();
    else await reopen();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    for (let i = 0; i < zoomSteps; i++) {
      await page.keyboard.press('Control+Equal');
      await sleep(150);
    }
    await sleep(1500);
    // --scroll N: scrolled N px down first (other pages sit at other fractions of a device px).
    if (arg('scroll')) {
      await page.mouse.move(500, 700);
      for (let left = +arg('scroll'); left > 0; left -= 400) { await page.mouse.wheel(0, Math.min(400, left)); await sleep(120); }
      await sleep(1200);
    }
    const z = await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1]);
    // --at x,y: where the loop is centred (default over existing handwriting; on empty paper a
    // zoomed-in page has no sharp tile there yet).
    // --at empty: the first spot in view no sharp tile covers (no ink there yet).
    const [ax, ay] = arg('at') === 'empty' ? await page.evaluate(() => {
      const tiles = [...document.querySelectorAll('[data-ink-layer] canvas')].filter((c) => !c.closest('[data-ink-key]')).map((c) => c.getBoundingClientRect());
      const free = (x, y) => !tiles.some((r) => r.right > x - 220 && r.left < x + 220 && r.bottom > y - 130 && r.top < y + 130);
      for (let y = 300; y < innerHeight - 200; y += 40) for (let x = 260; x < innerWidth - 240; x += 40) if (free(x, y)) return [x, y];
      return [360, 640];
    }) : (arg('at') || '360,640').split(',').map(Number);
    if (arg('at') === 'empty') console.log(`liftshots   empty spot at ${ax},${ay}`);
    const pts = Array.from({ length: 70 }, (_, i) => {
      const a = (i / 69) * Math.PI * 3.2;
      return [ax - 60 + Math.cos(a) * 140 + i * 2, ay + Math.sin(a) * 90];
    });
    clip.x = ax - 240; clip.y = ay - 120;
    await mouse('mousePressed', pts[0][0], pts[0][1]);
    for (const [x, y] of pts.slice(1)) {
      await mouse('mouseMoved', x, y, 0.4 + 0.3 * Math.sin(x / 40));
      await sleep(8);
    }
    await sleep(300);
    const downPng = await page.screenshot({ clip });
    const down = await measure(downPng);
    if (arg('shots')) writeFileSync(join(arg('shots'), `lift-${z}-pendown.png`), downPng);
    await mouse('mouseReleased', pts[pts.length - 1][0], pts[pts.length - 1][1]);
    const t0 = Date.now();
    const rows = [];
    let prev = null;
    for (const at of [0, 16, 33, 66, 100, 150, 250, 400, 700, 1500]) {
      const wait = at - (Date.now() - t0);
      if (wait > 0) await sleep(wait);
      const png = await page.screenshot({ clip });
      const m = await measure(png);
      const t = Date.now() - t0;
      if (arg('shots')) writeFileSync(join(arg('shots'), `lift-${z}-${String(t).padStart(4, '0')}ms.png`), png);
      rows.push(`${t}ms ink ${m.ink} soft ${m.soft.toFixed(3)}` + (prev ? ` d ${(m.cx - prev.cx).toFixed(2)},${(m.cy - prev.cy).toFixed(2)}` : ''));
      prev = m;
    }
    const shift = await page.evaluate(() => [...document.querySelectorAll('div')].map((d) => d.style.translate).find((t) => t) || 'none');
    // The page's ink canvases on screen: device px per backing px (1.000 = drawn 1:1, no resampling)
    // and the fraction of a device px their corner is off the pixel grid (0 = not resampled either).
    const grid = await page.evaluate(() => {
      const dpr = window.devicePixelRatio;
      return [...document.querySelectorAll('canvas')].filter((c) => {
        const r = c.getBoundingClientRect();
        return c.width > 0 && r.width > 200 && r.bottom > 0 && r.top < innerHeight && getComputedStyle(c).visibility !== 'hidden';
      }).map((c) => {
        const r = c.getBoundingClientRect();
        const frac = (v) => { const f = Math.abs(v * dpr - Math.round(v * dpr)); return Math.round(f * 1000) / 1000; };
        return `${(r.width * dpr / c.width).toFixed(4)}x off ${frac(r.left)},${frac(r.top)}`;
      });
    });
    // The vector ink on screen: screen px per laid-out px of each page's SVG. Must be 1.0000 at every
    // zoom: WebKit (the iPad) rasterises a layer inside the CSS-scaled page at its laid-out size and
    // stretches it, so an SVG laid out at page size was pixelated zoomed in (VectorInk in CanvasPage).
    // Headless Chromium re-rasterises, so only this number shows the iPad's case here.
    const vectorScale = await page.evaluate(() => [...document.querySelectorAll('[data-ink-layer] svg')].filter((v) => {
      const r = v.getBoundingClientRect();
      return r.bottom > 0 && r.top < innerHeight;
    }).map((v) => (v.getBoundingClientRect().width / v.width.baseVal.value).toFixed(4)));
    // --native: the page draws no live ink, so the pen-down frame lacks the new stroke (not comparable).
    console.log(`liftshots zoom ${z}%  canvases on screen: ${grid.join(' | ') || 'none'}`);
    const badVector = vectorScale.filter((s) => Math.abs(Number(s) - 1) > 0.001);
    console.log(`liftshots zoom ${z}%  vector ink on screen: ${vectorScale.length ? vectorScale.join(' ') : 'none'}${badVector.length ? '  ** scaled: WebKit would stretch a bitmap **' : ''}`);
    console.log(`liftshots zoom ${z}%  content shift ${shift}  pen down: ink ${down.ink} soft ${down.soft.toFixed(3)}${process.argv.includes('--native') ? ' (native: without the new stroke)' : ''}`);
    for (const r of rows) console.log(`liftshots   ${r}`);
    if (process.argv.includes('--blank')) {
      const st = await page.evaluate(() => ({
        tiles: [...document.querySelectorAll('[data-ink-layer] canvas')].filter((c) => !c.closest('[data-ink-key]')).length,
        pageCanvases: [...document.querySelectorAll('[data-ink-key] canvas')].map((c) => `${c.width}x${c.height} ${getComputedStyle(c).visibility} ${getComputedStyle(c.parentElement).visibility}`),
      }));
      console.log(`liftshots   blank: ${JSON.stringify(st)}`);
      if (arg('shots')) await page.screenshot({ path: join(arg('shots'), `lift-${z}-fullview.png`) });
    }
    const ig = await page.evaluate(() => JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs.filter((c) => c.kind === 'ink-grid').slice(-1));
    console.log(`liftshots   crash log: ${JSON.stringify(ig)}`);
  }
}
// --native --only inkplace [--zsteps a,b,...]: where the shell's native ink lands against where the
// page paints the same stroke once finished (its vector ink: the SVG's screen CTM of page px). The
// shell draws a sample where the pen touched (tf from `r`); the page paints that page point at
// CTM(x, y). Any difference moves the stroke when the shell hands over to the page.
if (ONLY.has('inkplace') && process.argv.includes('--native')) {
  for (const zoomSteps of arg('zsteps', '0,3,6,8').split(',').map(Number)) {
    await reopen();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    for (let i = 0; i < zoomSteps; i++) { await page.keyboard.press('Control+Equal'); await sleep(150); }
    await sleep(1500);
    const z = await page.evaluate(() => document.body.innerText.match(/(\d+)%/)?.[1]);
    await page.evaluate(() => {
      window.OpenNoteInk.rustInk = true;
      window.__allInk = [];
      if (!window.__wrapped) { const post = window.OpenNoteInk.post.bind(window.OpenNoteInk); window.OpenNoteInk.post = (m) => { window.__allInk.push(m); post(m); }; window.__wrapped = true; }
    });
    const t0 = await page.evaluate(() => performance.now());
    const at = (ms) => [300 + 200 * (ms / 200), 620 + 40 * Math.sin(ms / 40)];
    const sample = (ms) => { const [x, y] = at(ms); return [+x.toFixed(3), +y.toFixed(3), 0.4, +((t0 + ms) / 1000).toFixed(5), 1.2, 0.5]; };
    await page.evaluate(([d, now]) => window.__opennotePencil(0, now, d, []), [sample(0), t0 / 1000]);
    await mouse('mousePressed', ...at(0), 0.4);
    for (let ms = 16, last = 0; ms <= 200; last = ms, ms += 16) {
      await sleep(16);
      const batch = [];
      for (let m = last + 4; m <= ms; m += 4) batch.push(...sample(m));
      await page.evaluate(([d, now]) => window.__opennotePencil(1, now, d, []), [batch, (t0 + ms) / 1000]);
      await mouse('mouseMoved', ...at(ms), 0.4);
    }
    const [lx, ly] = at(200);
    await page.evaluate(([d, now]) => window.__opennotePencil(2, now, d, []), [[lx, ly, 0, (t0 + 204) / 1000, 1.2, 0.5], (t0 + 204) / 1000]);
    await mouse('mouseReleased', lx, ly, 0);
    await sleep(900);
    const r = (await page.evaluate(() => window.__allInk)).filter((m) => m.startsWith('r,')).pop();
    if (!r) { console.log(`inkplace ${z}%: no r message`); process.exitCode = 1; continue; }
    const v = r.split(',').slice(11).map(Number); // left, top, w, rw, h, rh, offset, start, ox, oy, k, width, variable
    const [cx, cy] = at(100);
    const px = ((cx - v[0]) * v[2]) / v[3], py = ((cy - v[1]) * v[4]) / v[5];
    const dpr = await page.evaluate(() => devicePixelRatio);
    const shell = [(v[8] + px * v[10]) / dpr, (v[9] + py * v[10]) / dpr];
    const painted = await page.evaluate(([x, y, cx, cy]) => {
      const svgs = [...document.querySelectorAll('[data-ink-key] svg')].filter((s) => { const b = s.getBoundingClientRect(); return cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom; });
      if (!svgs.length) return null;
      const m = svgs[0].getScreenCTM();
      return [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
    }, [px, py, cx, cy]);
    if (!painted) { console.log(`inkplace ${z}%: no vector ink layer under the stroke`); continue; }
    const dx = painted[0] - shell[0], dy = painted[1] - shell[1];
    const bad = Math.hypot(dx, dy) * dpr > 0.5;
    if (bad) process.exitCode = 1;
    console.log(`inkplace ${z}%: shell draws at ${shell.map((q) => q.toFixed(2)).join(',')}, page paints at ${painted.map((q) => q.toFixed(2)).join(',')}: off by ${dx.toFixed(2)}, ${dy.toFixed(2)} CSS px (${(Math.hypot(dx, dy) * dpr).toFixed(2)} device px)${bad ? '  JUMP' : ''}`);
  }
}

// --native --only glass [--shots <dir>]: the bars as the canvas draws them (crates/canvas glass.rs):
// the ink under a bar shows through it, sharp; the labels read on the paper there; the canvas changes nowhere else; dragged, the glass
// goes with the bar; light and dark. The pictures are the canvas with the page laid over it, as the
// screen shows them (`UIVisualEffectView` there was solid black on an iPad: 3.2.2's test build 270).
if ((ONLY.has('glass') || ONLY.has('notezoom') || ONLY.has('pdfscroll') || ONLY.has('textscroll')) && process.argv.includes('--native')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const W = vp.width * dpr, H = vp.height * dpr;
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(W), String(H), '--tick', '60'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), x = Buffer.alloc(4), y = Buffer.alloc(4);
    x.writeUInt32LE(m.length);
    y.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([x, m, y, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const meta = (reply) => JSON.parse(reply.subarray(4, 4 + reply.readUInt32LE(0)).toString());
  const call = async (method, obj) => meta(await rust(method, framed(obj)));
  // Where the page says fingers are a control's and not the camera's (the last layout it sent).
  let holes = [], camera = null, noSurface = false, holdCover = false;
  await page.route('**/__rust/*', async (route) => {
    const method = route.request().url().split('/__rust/')[1], body = route.request().postDataBuffer() ?? Buffer.alloc(0);
    if (body.length > 4) { const m = meta(body); if (Array.isArray(m.layout?.holes ?? m.holes)) holes = m.layout?.holes ?? m.holes; }
    let reply = await rust(method, body);
    if (method === 'viewportCamera') camera = meta(reply);
    // The app in the background has no surface (and, back again, a moment more).
    if (method === 'canvasStats' && noSurface) reply = framed({ ...meta(reply), attached: false });
    if (method === 'canvasStats' && holdCover) { const m = meta(reply); reply = framed({ ...m, pages: { ...m.pages, shown: false } }); }
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: reply });
  });
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true, nativeViewport: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await page.evaluate(() => {
    localStorage.removeItem('opennote_note_views_v1');
    const st = JSON.parse(localStorage.getItem('opennote_settings_v2') || '{}');
    st.stylusOnly = false;
    localStorage.setItem('opennote_settings_v2', JSON.stringify(st));
  });
  await page.reload();
  await page.getByText('Bench note').first().click();
  await page.waitForTimeout(2500);
  await instrument();
  await sleep(1000);
  let bad = 0;
  const check = (name, ok, what) => { if (!ok) bad++; console.log(`glass ${name}: ${what}${ok ? '  ok' : '  FAIL'}`); };
  const canvas = async () => { const s = await rust('canvasSnapshot', framed({})); return Buffer.from(s.subarray(4 + s.readUInt32LE(0))); };
  // The screen as its pixels: the canvas's picture with the page laid over it.
  const screen = async (px, shot) => {
    const over = shot ?? (await page.screenshot({ omitBackground: true }));
    const cpage = await ctx.newPage();
    const raw = await cpage.evaluate(async ([b64, w, h, png]) => {
      const arr = Uint8ClampedArray.from(atob(b64), (c) => c.charCodeAt(0));
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d');
      g.putImageData(new ImageData(arr, w, h), 0, 0);
      const im = new Image(); im.src = 'data:image/png;base64,' + png; await im.decode();
      g.drawImage(im, 0, 0, w, h);
      const d = g.getImageData(0, 0, w, h).data;
      let out = '';
      for (let i = 0; i < d.length; i += 32768) out += String.fromCharCode(...d.subarray(i, i + 32768));
      return btoa(out);
    }, [px.toString('base64'), W, H, over.toString('base64')]);
    await cpage.close();
    return Buffer.from(raw, 'base64');
  };
  const picture = async (name, px) => {
    if (!arg('shots')) return;
    const over = await page.screenshot({ omitBackground: true });
    const cpage = await ctx.newPage();
    const url = await cpage.evaluate(async ([b64, w, h, png]) => {
      const bin = atob(b64), arr = new Uint8ClampedArray(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d');
      g.putImageData(new ImageData(arr, w, h), 0, 0);
      const im = new Image(); im.src = 'data:image/png;base64,' + png; await im.decode();
      g.drawImage(im, 0, 0, w, h);
      return c.toDataURL();
    }, [px.toString('base64'), W, H, over.toString('base64')]);
    await cpage.close();
    writeFileSync(join(arg('shots'), `glass-${name}.png`), Buffer.from(url.split(',')[1], 'base64'));
  };
  // --native --only pdfscroll [--cpu N]: a 60-page PDF scrolled and flung by two fingers. Every PDF page
  // has a grey column down its side: where a snapshot of the canvas shows paper instead, the page
  // was not drawn when it came by.
  if (ONLY.has('pdfscroll')) {
    const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
    const mk = await PDFDocument.create(), font = await mk.embedFont(StandardFonts.Helvetica);
    for (let n = 1; n <= 60; n++) {
      const pg = mk.addPage([595, 842]);
      pg.drawRectangle({ x: 4, y: 0, width: 24, height: 842, color: rgb(0.5, 0.5, 0.5) });
      pg.drawText(`Page ${n}`, { x: 60, y: 780, size: 32, font });
      for (let i = 0; i < 46; i++) pg.drawText(`line ${i + 1} of page ${n}: a lecture's small text, as dense as slides and papers are`, { x: 60, y: 745 - i * 15, size: 10, font });
      for (let i = 0; i < 120; i++) pg.drawLine({ start: { x: 400 + i, y: 40 }, end: { x: 520 - i, y: 90 + (i % 40) }, thickness: 0.4, color: rgb(0.1, 0.3, 0.8) });
    }
    await page.click('[data-editor-bar] button');
    await page.waitForSelector('[data-note-card]');
    let pumping = true;
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
    const t0 = performance.now();
    await page.locator('input[type=file]').first().setInputFiles({ name: 'Lecture.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await mk.save()) });
    await page.waitForSelector('[data-note-content], [data-note-card]:has-text("Lecture")', { timeout: 60000 });
    if (!(await page.locator('[data-note-content]').count())) await page.locator('[data-note-card]', { hasText: 'Lecture' }).click();
    await page.waitForSelector('[data-note-content]');
    const pump = (async () => { while (pumping) { const cam = await call('viewportPoll', {}); if (cam) await page.evaluate((c) => window.__opennoteCamera(c), cam).catch(() => {}); await sleep(8); } })();
    /** The share of the pages' height on the screen drawn (the grey column), per snapshot. */
    const drawn = async () => {
      const px = await canvas(), st = camera ?? (await call('viewportCamera', {}));
      const x = Math.round((16 / 595) * W);
      let grey = 0, all = 0;
      for (let y = 0; y < H; y += 4) { const o = (y * W + x) * 4, v = px[o]; if (v > 245 || (v > 90 && v < 170)) { all++; if (v < 170) grey++; } }
      return all ? grey / all : 1;
    };
    let shown = 0;
    for (; shown < 200 && (await drawn()) < 0.97; shown++) await sleep(50);
    console.log(`pdfscroll imported and shown after ${(performance.now() - t0).toFixed(0)} ms`);
    await sleep(1500);
    await picture('pdf-open', await canvas());
    const touch1 = (phase, y) => call('viewportTouch', { touches: [[1, phase, vp.width / 2 - 60, y], [2, phase, vp.width / 2 + 60, y]] });
    for (const [name, step, flings] of [['a slow scroll', 6, 1], ['a brisk scroll', 22, 2], ['a fling', 60, 5]]) {
      const seen = [];
      let on = true;
      const watch = (async () => { while (on) { seen.push(await drawn()); await sleep(40); } })();
      for (let f = 0; f < flings; f++) {
        let y = vp.height - 150;
        await touch1(0, y);
        for (let i = 0; i < Math.min(60, (vp.height - 300) / step); i++) { y -= step; await touch1(1, y); await sleep(8); }
        await touch1(2, y);
        if (process.argv.includes('--trace-zoom')) console.log(name, f, JSON.stringify((await call('viewportCamera', { keep: true })).camera));
        await sleep(f === flings - 1 ? 200 : 250);
      }
      await sleep(900);
      on = false;
      await watch;
      const t = performance.now();
      let rest = 0;
      for (; rest < 100 && (await drawn()) < 0.97; rest++) await sleep(40);
      const mean = seen.reduce((a, b) => a + b, 0) / seen.length;
      check(`PDF pages through ${name}`, mean > 0.97, `${(mean * 100).toFixed(1)}% drawn, worst ${(Math.min(...seen) * 100).toFixed(0)}%, ${seen.length} snapshots, whole ${rest ? `${(performance.now() - t).toFixed(0)} ms after the end` : 'at the end'}`);
      await picture(`pdf-${step}`, await canvas());
    }
    pumping = false;
    await pump;
    shell.kill();
    await browser.close();
    process.exit(bad ? 1 : 0);
  }
  // --native --only textscroll [--cpu N] [--bitmaps] [--shots <dir>]: a 30-page note of text boxes scrolled
  // and flung by two fingers: the share of the boxes in view that is on the screen, by the canvas or
  // by the page, at each snapshot (text came and went while the note moved). Then the lasso: round
  // text and ink, dragged, let go; what it holds is on the screen at every step. `--bitmaps`: as on a
  // device whose text Rust is not trusted with yet (rustCore `textTrusted`).
  if (ONLY.has('textscroll')) {
    const T = 1700000000000, PAGES = 30, PH = 1056;
    const doc = {
      id: 'doc_text', title: 'Text note', createdAt: Date.now(), updatedAt: Date.now() + 5000, paperStyle: 'blank', paperColor: 'white', schemaVersion: 3,
      // One surface (schema 3): it is given as many letter sheets as its content reaches.
      pages: [{
        id: 'pt', pageNumber: 1, imageBlocks: [],
        latexBlocks: Array.from({ length: PAGES }, (_, n) => ({ id: `lx_${n}`, x: 420, y: n * PH + 700, width: 260, height: 70, latexCode: '\\int_0^1 x^2\\,dx = \\frac{1}{3}', createdAt: T + 9 })),
        strokes: Array.from({ length: PAGES }, (_, n) => ({ id: `ink_${n}`, tool: 'pen', color: '#c01010', width: 3, opacity: 1, penStyle: 'ballpoint', createdAt: T, points: Array.from({ length: 60 }, (_, i) => ({ x: 420 + i * 5, y: n * PH + 330 + 18 * Math.sin(i / 4), pressure: 0.5, t: i * 8 })) })),
        textBlocks: Array.from({ length: PAGES * 4 }, (_, i) => { const n = i >> 2, k = i % 4; return { id: `tb_${n}_${k}`, x: 40, y: n * PH + 60 + k * 240, width: 330, height: 220, text: `Page ${n + 1}, box ${k + 1}. Plain text in a box, long enough to wrap onto more than one line of it.`, fontSize: 20, color: '#111827', background: '#808080', createdAt: T + k }; }),
      }],
    };
    await page.evaluate(async (n) => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      await new Promise((res, rej) => { const tx = db.transaction('notes', 'readwrite'); tx.objectStore('notes').put(n); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    }, doc);
    await page.evaluate((v) => localStorage.setItem('opennote_rust_text', v), process.argv.includes('--bitmaps') ? '0' : process.argv.includes('--auto') ? '' : '1');
    await page.reload();
    await page.getByText('Text note').first().click();
    await page.waitForSelector('[data-note-content]');
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
    let pumping = true;
    const pump = (async () => { while (pumping) { const cam = await call('viewportPoll', {}); if (cam) await page.evaluate((c) => window.__opennoteCamera(c), cam).catch(() => {}); await sleep(8); } })();
    /** The boxes' rows in view (device px) and how many of them show, by the canvas or by the page. */
    const seenNow = async () => {
      const px = await canvas(), cam = (await call('viewportCamera', { keep: true })).camera;
      const byPage = await page.evaluate(() => [...document.querySelectorAll('[data-text-id]')].filter((e) => { for (let n = e; n; n = n.parentElement) if (getComputedStyle(n).opacity === '0' || getComputedStyle(n).visibility === 'hidden') return false; return true; }).map((e) => { const r = e.getBoundingClientRect(); return [r.top, r.bottom, r.left]; }));
      const x = Math.round((cam.x + (40 + 326 + SURF.x) * cam.ez) * dpr);
      // By the gaps down the boxes' column: none is taller than the 116 px between two pages' boxes
      // (the camera moves on between the snapshot and its own answer: places cannot be compared).
      let want = 0, have = 0, gap = 0;
      const most = 122 * cam.ez * dpr;
      for (let y = 130 * dpr; y < H - 110 * dpr; y += 4) {
        const v = px[(y * W + x) * 4 + 1];
        want++;
        if ((v > 90 && v < 170) || byPage.some(([a, b]) => y / dpr >= a && y / dpr <= b)) { gap = 0; have++; }
        else { gap += 4; if (gap <= most) have++; else if (gap - 4 <= most) have -= Math.floor(most / 4) - 1; }
      }
      return want ? have / want : 1;
    };
    await sleep(1500);
    // Where the surface lies in the zoomed content (Editor PAD, `top`), from a box's own element.
    const SURF = await (async () => { const cam = (await call('viewportCamera', { keep: true })).camera; const r = await page.evaluate(() => { const q = document.querySelector('[data-text-id="tb_0_0"]').getBoundingClientRect(); return [q.left, q.top]; }); return { x: (r[0] - cam.x) / cam.ez - 40, y: (r[1] - cam.y) / cam.ez - 60 }; })();
    const tOpen = performance.now();
    let first = 0;
    for (let i = 0; i < 60 && (first = await seenNow()) < 0.97; i++) await sleep(60);
    check('text shown once the note is open', first > 0.97, `${(first * 100).toFixed(0)}% ${(performance.now() - tOpen + 1500).toFixed(0)} ms after`);
    if (process.argv.includes('--trace-text')) {
      console.log(JSON.stringify(SURF), JSON.stringify((await call('canvasStats', {})).pictures ?? null));
      console.log(await page.evaluate(() => JSON.stringify([...document.querySelectorAll('[data-text-id]')].slice(0, 5).map((e) => [e.dataset.textId, getComputedStyle(e).opacity, e.style.opacity, Math.round(e.getBoundingClientRect().top)]))));
      await picture('text-open', await canvas());
    }
    const touch1 = (phase, y) => call('viewportTouch', { touches: [[1, phase, vp.width / 2 - 60, y], [2, phase, vp.width / 2 + 60, y]] });
    for (const [name, step, flings] of [['a slow scroll', 6, 1], ['a brisk scroll', 22, 2], ['a fling', 60, 4], ['a fling back', -60, 4]]) {
      const seen = [];
      let on = true;
      const watch = (async () => { while (on) { seen.push(await seenNow()); await sleep(30); } })();
      for (let f = 0; f < flings; f++) {
        let y = step > 0 ? vp.height - 150 : 150;
        await touch1(0, y);
        for (let i = 0; i < Math.min(60, (vp.height - 300) / Math.abs(step)); i++) { y -= step; await touch1(1, y); await sleep(8); }
        await touch1(2, y);
        await sleep(250);
      }
      await sleep(900);
      on = false;
      await watch;
      const mean = seen.reduce((a, b) => a + b, 0) / seen.length;
      check(`text through ${name}`, mean > 0.985 && Math.min(...seen) > 0.9, `${(mean * 100).toFixed(1)}% on the screen, worst ${(Math.min(...seen) * 100).toFixed(0)}%, ${seen.filter((v) => v < 0.97).length} of ${seen.length} snapshots short`);
    }
    // The lasso, back at the top.
    await page.keyboard.press('Control+0');
    await call('viewportSet', { op: 'scrollTo', y: 0, smooth: false });
    await sleep(1200);
    await page.click('[data-tool-dock] button[title^="Lasso"]');
    const at = async (x, y) => { const cam = (await call('viewportCamera', { keep: true })).camera; return [cam.x + (SURF.x + x) * cam.ez, cam.y + (SURF.y + y) * cam.ez]; };
    const loop = async (x0, y0, x1, y1) => {
      const [ax, ay] = await at(x0, y0), [bx, by] = await at(x1, y1);
      const pts = Array.from({ length: 50 }, (_, i) => { const a = (i / 49) * Math.PI * 2; return [(ax + bx) / 2 + Math.cos(a) * (bx - ax) * 0.72, (ay + by) / 2 + Math.sin(a) * (by - ay) * 0.72]; });
      await page.mouse.move(...pts[0]); await page.mouse.down();
      for (const p of pts.slice(1)) { await page.mouse.move(...p); await sleep(8); }
      await page.mouse.up(); await sleep(500);
    };
    const held = () => page.evaluate(() => ({ bar: !!document.querySelector('[data-selection-bar]'), handles: document.querySelectorAll('[data-handle], [data-resize-handle]').length }));
    for (const [name, box, grab] of [['ink', [420, 300, 720, 360], [570, 345]], ['text', [40, 300, 370, 520], [200, 420]], ['formula', [420, 700, 600, 770], [470, 730]]]) {
      await loop(...box);
      const h = await held();
      await picture(`lasso-${name}`, await canvas());
      const [gx, gy] = await at(...grab);
      await page.mouse.move(gx, gy); await page.mouse.down();
      for (let i = 1; i <= 30; i++) { await page.mouse.move(gx + i * 2, gy + i * 3); await sleep(12); }
      await picture(`lasso-${name}-dragged`, await canvas());
      await page.mouse.up(); await sleep(60);
      await picture(`lasso-${name}-dropped`, await canvas());
      await sleep(700);
      await picture(`lasso-${name}-after`, await canvas());
      check(`lasso round ${name}`, h.bar || h.handles > 0, JSON.stringify(h));
      await page.keyboard.press('Escape'); await sleep(200);
      await page.keyboard.press('Control+z'); await sleep(500);
    }
    // Every way a selection is made: the pen or a finger, quick, left open, as a rectangle, zoomed
    // in, further down the note. Each round the ink, the text and the formula in turn.
    const pen = (type, x, y) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen', force: type === 'mouseReleased' ? 0 : 0.5 });
    const go = { pen: [(p) => pen('mousePressed', ...p), (p) => pen('mouseMoved', ...p), (p) => pen('mouseReleased', ...p)], finger: [(p) => touch('touchStart', [p]), (p) => touch('touchMove', [p]), () => touch('touchEnd', [])] };
    const SPOTS = [['ink', [420, 300, 720, 360]], ['text', [40, 300, 370, 520]], ['formula', [420, 700, 600, 770]]];
    for (const [way, by, n, share, zoom, down] of [['pen', 'pen', 50, 1, 1, 0], ['pen, quick', 'pen', 9, 1, 1, 0], ['pen, left open', 'pen', 40, 0.8, 1, 0], ['pen, zoomed in', 'pen', 50, 1, 1.7, 0], ['pen, page 9', 'pen', 50, 1, 1, 8], ['finger', 'finger', 40, 1, 1, 0], ['finger, zoomed in', 'finger', 40, 1, 1.7, 0]]) {
      const got = [];
      for (const [what, [x0, y0, x1, y1]] of SPOTS) {
        await page.keyboard.press('Control+0'); await sleep(350);
        if (zoom !== 1) await call('viewportSet', { op: 'zoomAt', f: zoom, sx: 0, sy: 0 });
        const c = (await call('viewportCamera', { keep: true })).camera;
        const [px, py] = [SURF.x + (x0 + x1) / 2, SURF.y + (y0 + y1) / 2 + down * PH];
        await call('viewportSet', { op: 'restore', view: { zoom: c.ez, cx: Math.max(0, px - vp.width / 2 / c.ez), cy: Math.max(0, py - vp.height / 2 / c.ez), fit: null }, target: null });
        await sleep(700);
        const q = (await call('viewportCamera', { keep: true })).camera, mx = q.x + px * q.ez, my = q.y + py * q.ez;
        const rx = (x1 - x0) * 0.72 * q.ez, ry = (y1 - y0) * 0.72 * q.ez;
        const pts = Array.from({ length: n }, (_, i) => { const a = (i / (n - 1)) * share * Math.PI * 2; return [Math.max(4, Math.min(vp.width - 4, mx + Math.cos(a) * rx)), Math.max(80, Math.min(vp.height - 80, my + Math.sin(a) * ry))]; });
        await go[by][0](pts[0]);
        for (const p of pts.slice(1)) { await go[by][1](p); await sleep(8); }
        await go[by][2](pts[n - 1]);
        await sleep(450);
        const h = await held();
        got.push(`${what} ${h.bar ? 'held' : 'NOT HELD'}`);
        if (!h.bar) await picture(`lasso-${way}-${what}-missed`.replace(/[ ,]+/g, '-'), await canvas());
        await page.keyboard.press('Escape'); await sleep(150);
      }
      check(`lasso by ${way}`, got.every((g) => !g.includes('NOT')), got.join(', '));
    }
    pumping = false;
    await pump;
    shell.kill();
    await browser.close();
    process.exit(bad ? 1 : 0);
  }
  // --native --only notezoom [--shots <dir>]: a note opens out of its card and goes back into it
  // (components/noteZoom.ts): the cover goes only once the canvas has the ink, the card ends exactly
  // where it lies, the library stands where it was left, and neither movement waits for the page.
  if (ONLY.has('notezoom')) {
    const freeze = (at) => page.evaluate((t) => { for (const a of document.getAnimations()) if (a.effect?.getKeyframes().some((k) => k.transform || k.opacity) && !a.effect.target.closest('[data-glass]')) { a.pause(); a.currentTime = t; } }, at);
    const thaw = () => page.evaluate(() => { for (const a of document.getAnimations()) if (a.playState === 'paused') a.play(); });
    await page.click('button[title="Library"], button[title="Back"], [data-editor-bar] button');
    await page.waitForSelector('[data-note-card]');
    await sleep(900);
    const card = page.locator('[data-note-card]').first();
    await picture('zoom-0-library', await canvas());
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
    // In the page's own time: from the tap to the cover, the editor in the page, the cover gone.
    await page.evaluate(() => {
      const T = (window.__zoom = {});
      T.calls = [];
      const f = window.fetch;
      window.fetch = (u, o) => {
        const t = performance.now(), r = f(u, o), n = String(u).split('/').pop();
        const c = [n, Math.round(t), o?.body?.byteLength ?? o?.body?.size ?? 0, Math.round(performance.now() - t)];
        T.calls.push(c);
        r.then(() => c.push(Math.round(performance.now() - t)), () => {});
        return r;
      };
      document.addEventListener('click', () => (T.tap ??= performance.now()), { capture: true, once: true });
      const w = new MutationObserver(() => {
        const n = performance.now();
        if (document.querySelector('[data-note-zoom]')) T.cover ??= n; else if (T.cover) T.gone ??= n;
        if (document.querySelector('[data-note-content]')) T.editor ??= n;
      });
      w.observe(document.body, { childList: true, subtree: true });
      T.long = [];
      new PerformanceObserver((l) => l.getEntries().forEach((e) => T.long.push(Math.round(e.duration)))).observe({ entryTypes: ['longtask'] });
    });
    const t0 = performance.now();
    if (process.argv.includes('--profile')) await profiled('open', async () => { await card.click(); await sleep(4000); });
    else await card.click();
    if (arg('shots')) { await page.waitForSelector('[data-note-zoom]'); await freeze(130); await picture('zoom-1-opening', await canvas()); await thaw(); }
    await page.waitForSelector('[data-note-content]');
    const mounted = performance.now() - t0;
    await page.waitForFunction(() => !document.querySelector('[data-note-zoom]'), null, { polling: 'raf' });
    const st0 = await call('canvasStats', {});
    check('the note opens under its growing page', (st0.pages?.inkCompleteMs ?? 0) > 0, `mounted after ${mounted.toFixed(0)} ms, shown after ${(performance.now() - t0).toFixed(0)} ms (CPU ${CPU}x slower)`);
    const T = await page.evaluate(() => { const T = window.__zoom, d = (a) => Math.round(a - T.tap); return { cover: d(T.cover), editor: d(T.editor), gone: d(T.gone), long: T.long, calls: T.calls.filter((c) => c[2] > 20000 || c[3] > 5 || c[4] > 100).map((c) => `${c[0]} at ${d(c[1])}, ${(c[2] / 1024).toFixed(0)} KB, sent in ${c[3]}, answered in ${c[4]}`) }; });
    console.log(`glass opening, ms from the tap: ${JSON.stringify(T)}`);
    await picture('zoom-2-open', await canvas());
    const t1 = performance.now();
    await page.click('[data-editor-bar] button');
    await page.waitForSelector('[data-note-card]');
    const back = performance.now() - t1;
    if (arg('shots')) { await freeze(110); await picture('zoom-3-closing', await canvas()); await thaw(); }
    await sleep(700);
    const left = await page.evaluate(() => { const c = document.querySelector('[data-note-card]'), n = c.querySelector('.note-sheet'); return { z: n.style.position, t: getComputedStyle(n).transform, running: n.getAnimations().length, cover: !!document.querySelector('[data-note-zoom]') }; });
    check('and goes back into its card', left.z === '' && left.t === 'none' && !left.running && !left.cover, `library after ${back.toFixed(0)} ms, ${JSON.stringify(left)}`);
    // Left further down and zoomed in, it opens there: what grows is that very view (held up here, to
    // be compared with the note once it is open), never the first page.
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    for (const [n, zoom, y] of [['on page 4', 1, 3400], ['zoomed in on page 6', 1.8, 5900]]) {
      await page.locator('[data-note-card]').first().click();
      await page.waitForSelector('[data-note-content]');
      await sleep(1500);
      await page.keyboard.press('Control+0');
      await sleep(500);
      if (zoom !== 1) { await call('viewportSet', { op: 'zoomAt', f: zoom, sx: vp.width / 2, sy: vp.height / 2 }); await sleep(500); }
      await call('viewportSet', { op: 'scrollTo', y, smooth: false });
      await sleep(1200);
      await page.click('[data-editor-bar] button');
      await page.waitForSelector('[data-note-card]');
      await sleep(1500);
      holdCover = true;
      await page.locator('[data-note-card]').first().click();
      await page.waitForSelector('[data-note-zoom]');
      await sleep(480);
      const shot = await page.screenshot({ omitBackground: true });
      const up = await page.evaluate(() => !!document.querySelector('[data-note-zoom]')), covered = await screen(await canvas(), shot);
      if (arg('shots')) writeFileSync(join(arg('shots'), `glass-zoom-4-${n.replace(/ /g, '-')}-cover.png`), shot);
      holdCover = false;
      await sleep(1800);
      const open = await screen(await canvas());
      await picture(`zoom-5-${n.replace(/ /g, '-')}`, await canvas());
      let sum = 0, count = 0, dark = 0;
      for (let j = 90 * dpr; j < H - 110 * dpr; j++) for (let i = 0; i < W; i++) {
        const k = (j * W + i) * 4, d = Math.abs(covered[k + 1] - open[k + 1]);
        sum += d; count++;
        if (open[k + 1] < 90) dark++;
      }
      check(`opens at once where it was left, ${n}`, up && dark > 2000 && sum / count < 4, `the page growing out of the card is ${(sum / count).toFixed(2)} (of 255) from the note open${up ? '' : ' (cover gone too soon to compare)'}, ${dark} px of ink`);
      await page.click('[data-editor-bar] button');
      await page.waitForSelector('[data-note-card]');
      await sleep(900);
      if (!arg('shots')) continue;
      // The way there, for the eye.
      await page.locator('[data-note-card]').first().click();
      await page.waitForSelector('[data-note-zoom]');
      await freeze(120);
      await picture(`zoom-4-${n.replace(/ /g, '-')}-opening`, await canvas());
      await thaw();
      await sleep(1500);
      await page.click('[data-editor-bar] button');
      await page.waitForSelector('[data-note-card]');
      await sleep(900);
    }
    shell.kill();
    await browser.close();
    process.exit(bad ? 1 : 0);
  }
  const bars = () => page.evaluate(() => [...document.querySelectorAll('[data-glass]')].map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }));
  const dockBox = () => page.evaluate(() => { const r = document.querySelector('[data-tool-dock]').getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
  const noGlass = () => call('canvasGlass', { rects: [], light: [], dpr });
  // The spread (0-255) of a box's brightness, and how much it changes from one pixel to the next.
  const look = (px, [x, y, w, h]) => {
    let n = 0, sum = 0, sq = 0, step = 0;
    for (let j = Math.ceil((y + 10) * dpr); j < (y + h - 10) * dpr; j++) for (let i = Math.ceil((x + 30) * dpr); i < (x + w - 30) * dpr; i++) {
      const k = (j * W + i) * 4, v = (px[k] + px[k + 1] + px[k + 2]) / 3, u = (px[k + 4] + px[k + 5] + px[k + 6]) / 3;
      n++; sum += v; sq += v * v; step += Math.abs(v - u);
    }
    return { spread: Math.sqrt(Math.max(0, sq / n - (sum / n) ** 2)), step: step / n };
  };
  // Each label's colour against what the canvas shows under it (without glass): the light px of the
  // paper or the desk there, its median. One an edge crosses is cut in two shades, or has a halo.
  const labelsOn = async (px) => {
    const items = await page.evaluate(() => [...document.querySelectorAll('[data-glass] button, [data-glass] input')].filter((e) => !e.closest('.glass-panel') && !e.disabled && !e.matches('.glass-chosen')).map((e) => {
      const m = getComputedStyle(e).color.match(/[\d.]+/g).map(Number), r = e.getBoundingClientRect(), bar = e.closest('[data-glass]').getBoundingClientRect();
      const c = [r.left + r.width / 2, r.top + r.height / 2];
      return { what: e.getAttribute('aria-label') || e.title || e.innerText, lum: (m[0] * 0.2126 + m[1] * 0.7152 + m[2] * 0.0722) / 255, box: [r.left, r.top, r.width, r.height], split: e.dataset.split ?? null, shade: e.dataset.shade ?? null, shown: r.width > 0 && c[0] > bar.left && c[0] < bar.right && c[1] > bar.top && c[1] < bar.bottom };
    }));
    const wrong = [];
    let read = 0;
    for (const it of items.filter((q) => q.shown)) {
      const [x, y, w, h] = it.box, v = [];
      for (let j = y; j < y + h; j += 1) for (let i = Math.max(0, x); i < Math.min(vp.width, x + w); i += 1) { const k = (Math.floor(j * dpr) * W + Math.floor(i * dpr)) * 4; v.push(px[k] * 0.2126 + px[k + 1] * 0.7152 + px[k + 2] * 0.0722); }
      // Mostly ink there says nothing of the paper: its lighter part does.
      v.sort((a, b) => a - b);
      const under = v[Math.floor(v.length * 0.75)] / 255, dim = v[Math.floor(v.length * 0.1)] / 255;
      read++;
      if (it.split ? !(under > 0.5 && dim < 0.5) : (under > 0.5) === (it.lum > 0.5)) wrong.push({ what: it.what, lum: +it.lum.toFixed(2), under: +under.toFixed(2), dim: +dim.toFixed(2), split: it.split, shade: it.shade });
    }
    return [read, wrong];
  };
  // 'paper': the dark theme over light paper.
  for (const theme of ['light', 'dark', 'paper']) {
    if (theme !== 'light') {
      await page.evaluate((adapt) => { const st = JSON.parse(localStorage.getItem('opennote_settings_v2') || '{}'); st.theme = 'oled'; st.adaptDarkPaper = adapt; localStorage.setItem('opennote_settings_v2', JSON.stringify(st)); }, theme === 'dark');
      await page.reload();
      await page.getByText('Bench note').first().click();
      await sleep(2500);
    }
    // Handwriting under the dock.
    await page.mouse.move(vp.width / 2, vp.height / 2);
    await page.mouse.wheel(0, 260);
    await sleep(900);
    const on = await page.evaluate(() => document.documentElement.classList.contains('canvas-glass'));
    check(`${theme} the canvas draws it`, on, on ? 'yes' : 'no');
    const withGlass = await canvas();
    const all = await bars(), dock = await dockBox();
    await picture(theme, withGlass);
    await noGlass();
    await sleep(120);
    const bare = await canvas();
    let outside = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const k = (y * W + x) * 4;
      if (withGlass[k] === bare[k] && withGlass[k + 1] === bare[k + 1] && withGlass[k + 2] === bare[k + 2]) continue;
      if (!all.some(([l, t, w, h]) => x >= l * dpr - 1 && x < (l + w) * dpr + 1 && y >= t * dpr - 1 && y < (t + h) * dpr + 1)) outside++;
    }
    check(`${theme} nothing changes outside the bars`, outside === 0, `${outside} px`);
    const g = look(withGlass, dock), b = look(bare, dock);
    check(`${theme} the ink shows through, sharp`, g.step > b.step * 0.4, `spread ${g.spread.toFixed(1)} (bare ${b.spread.toFixed(1)}), step ${g.step.toFixed(2)} (bare ${b.step.toFixed(2)})`);
    const [read, wrong] = await labelsOn(bare);
    check(`${theme} the labels read on what is under them`, read > 12 && !wrong.length, `${read} labels${wrong.length ? `, wrong: ${JSON.stringify(wrong.slice(0, 4))}` : ''}`);
    // As in the apps, where the shell pushes the camera: the page then sends its layout only when
    // something wakes it (asking for the camera each frame, it sent the bar's every place).
    await page.evaluate((c) => window.__opennoteCamera(c), camera);
    await sleep(200);
    // Dragged to the left edge: the glass is there, none left behind.
    const grab = await page.locator('[data-tool-dock] [aria-label="Shrink the toolbar"]').boundingBox();
    await page.mouse.move(grab.x + grab.width / 2, grab.y + grab.height / 2);
    await page.mouse.down();
    await page.mouse.move(20, vp.height / 2, { steps: 8 });
    // The shell gives the fingers to the Rust camera too: none of them while the bar is held.
    const taken = async (x, y) => {
      const r = await call('viewportTouch', { touches: [[7, 0, x, y]] });
      await call('viewportTouch', { touches: [[7, 3, x, y]] });
      return !!r.taken?.[0];
    };
    const heldBar = await taken(vp.width / 2, 300);
    await page.mouse.up();
    await sleep(700);
    const freeBar = await taken(vp.width / 2, 300);
    check(`${theme} the note stays while the bar is held`, !heldBar && freeBar, `a finger beside it taken ${heldBar}, once let go ${freeBar}`);
    await page.locator('button[title^="Ruler:"]').first().click();
    await sleep(400);
    const rule = await page.evaluate(() => { const r = document.querySelector('[data-ruler-angle]').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
    const onRule = await taken(rule[0] + 150, rule[1] + 20), byRule = await taken(rule[0] + 150, rule[1] + 160);
    await page.mouse.move(...rule);
    await page.mouse.down();
    await sleep(120);
    const heldRule = await taken(rule[0] + 150, rule[1] + 160);
    await page.mouse.move(rule[0] + 20, rule[1] + 20, { steps: 3 });
    await page.mouse.up();
    await page.locator('button[title^="Put the ruler"]').first().click();
    await sleep(400);
    const gone = await taken(rule[0] + 150, rule[1] + 20);
    check(`${theme} the note stays under the ruler`, !onRule && byRule && heldRule && gone, `a finger on it taken ${onRule}, beside it ${byRule}, beside it while held ${heldRule}, where it lay ${gone}`);
    const moved = await canvas(), at = await dockBox();
    // Its left part: the zoom pill comes down into the right one once the dock has left.
    const left = [dock[0], dock[1], dock[2] * 0.6, dock[3]];
    const same = look(moved, left), was = look(bare, left), now = look(moved, at);
    check(`${theme} it goes with a dragged bar`, Math.abs(same.step - was.step) < 0.01 && at[0] < 30, `where it was, step ${same.step.toFixed(2)} (bare ${was.step.toFixed(2)}); where it is ${now.step.toFixed(2)}`);
    const [dx, dy, dw, dh] = at;
    check(`${theme} a finger on the dragged bar is the bar's`, holes.some(([l, t, w, h]) => dx + dw / 2 > l && dx + dw / 2 < l + w && dy + 2 > t && dy + dh - 2 < t + h), `bar ${at.map(Math.round)}; ${holes.length} places: ${holes.map((h) => h.map(Math.round).join(',')).join(' | ')}`);
    await picture(`${theme}-left`, moved);
    await page.evaluate(() => localStorage.removeItem('opennote_dock_v1'));
  }
  // While the note moves, the shell pushing the camera as the apps' do (`viewportPoll`): the line
  // between two pages stays, the zoom's figure follows the fingers, the pill and the labels keep still.
  await page.evaluate(() => { localStorage.removeItem('opennote_note_views_v1'); });
  await page.reload();
  await page.getByText('Bench note').first().click();
  await sleep(2500);
  await page.evaluate((c) => window.__opennoteCamera(c), camera);
  let pumping = true;
  const pump = (async () => { while (pumping) { const c = await call('viewportPoll', {}); if (c) await page.evaluate((r) => window.__opennoteCamera(r), c); await sleep(8); } })();
  const cam = async () => (await call('viewportCamera', { keep: true })).camera;
  const { layout } = await call('viewportCamera', { keep: true, layout: true });
  // The line's darkness against the paper around it, at the page's right margin.
  const lineAt = (px, c) => {
    const [l, t, w] = layout.sheets[1], X = Math.round((layout.view[0] + c.x + (layout.surface[0] + l + w - 6) * c.ez) * dpr), Y = Math.round((layout.view[1] + c.y + (layout.surface[1] + t) * c.ez) * dpr);
    const v = (y) => px[(y * W + X) * 4];
    let least = 255;
    for (let y = Y - 3; y <= Y + 3; y++) least = Math.min(least, v(y));
    return { y: Y, paper: v(Y - 9), line: least };
  };
  const two = async (phase, a, b) => call('viewportTouch', { touches: [[1, phase, ...a], [2, phase, ...b]] });
  const seen = () => page.evaluate(() => { const f = document.querySelector('[data-zoom-figure]'), r = f.closest('[data-glass]').getBoundingClientRect(); return { figure: f.textContent, pill: [r.left, r.width].map((v) => +v.toFixed(2)).join(), labels: [...document.querySelectorAll('[data-glass]')].map((e) => e.dataset.labels).join() }; });
  const lines = [], figures = [];
  let y = 900;
  await two(0, [350, y], [450, y]);
  for (let i = 0; i < 30; i++) {
    y -= 7;
    await two(1, [350, y], [450, y]);
    await sleep(16);
    if (i % 6 === 5) { const px = await canvas(), c = await cam(); lines.push({ ...lineAt(px, c), moving: c.gesture }); if (i === 17) await picture('moving', px); }
  }
  await two(2, [350, y], [450, y]);
  await sleep(900);
  const inView = lines.filter((q) => q.y > 60 * dpr && q.y < H - 20 && q.paper !== undefined);
  check('the line between pages stays while the note moves', inView.length >= 2 && inView.every((q) => q.moving && q.paper > 240 && q.line < q.paper - 20), JSON.stringify(lines));
  await two(0, [380, 500], [430, 500]);
  for (let i = 1; i <= 50; i++) { await two(1, [380 - 2 * i, 500], [430 + 2 * i, 500]); await sleep(16); if (i % 5 === 0) figures.push(await seen()); }
  await two(2, [280, 500], [530, 500]);
  await sleep(900);
  const last = await seen(), ez = (await cam()).ez;
  check("the zoom's figure follows the fingers", new Set(figures.map((f) => f.figure)).size >= 5 && last.figure === `${Math.round(ez * 100)}%`, `${figures.map((f) => f.figure).join(' ')} -> ${last.figure} (zoom ${ez.toFixed(4)})`);
  check('the pill and the labels keep still', new Set(figures.map((f) => f.pill)).size === 1 && new Set(figures.map((f) => f.labels)).size === 1, `${[...new Set(figures.map((f) => f.pill))].join(' | ')}; ${[...new Set(figures.map((f) => f.labels))].join(' | ')}`);
  // Zoomed out until the page's edges lie under the bars, on a black desk: each label by what is
  // under it, changing as the page narrows (not only at rest), and the glass with no tone of its own.
  const shades = () => page.evaluate(() => [...document.querySelectorAll('[data-shade]')].map((e) => e.dataset.shade[0] + (e.dataset.split ? '|' : '')).join(''));
  const during = [];
  const spread = async (from, to, n, look) => {
    await two(0, [400 - from, 600], [400 + from, 600]);
    for (let i = 1; i <= n; i++) { const d = from + ((to - from) * i) / n; await two(1, [400 - d, 600], [400 + d, 600]); await sleep(16); if (look && i % 5 === 0) during.push(await shades()); }
    await two(2, [400 - to, 600], [400 + to, 600]);
    await sleep(1000);
  };
  await spread(360, 60, 40, true);
  await spread(330, 60, 40, true);
  const lens = await canvas();
  await picture('edges', lens);
  const atRest = await shades(), boxes = await bars();
  await noGlass();
  await sleep(120);
  const plain = await canvas(), [read, wrong] = await labelsOn(plain);
  check("labels at a page's edges read", read > 12 && !wrong.length && atRest.includes('l') && atRest.includes('d'), `${read} labels, ${atRest}${wrong.length ? `, wrong: ${JSON.stringify(wrong.slice(0, 5))}` : ''}`);
  check('the labels change while the note moves', new Set(during).size >= 3, during.join(' '));
  let slab = 0, n = 0;
  for (const [x, y, w, h] of boxes) for (let j = Math.ceil((y + 14) * dpr); j < (y + h - 14) * dpr; j++) for (let i = Math.ceil((x + 16) * dpr); i < (x + w - 16) * dpr; i++) {
    const k = (j * W + i) * 4;
    n++;
    if ((plain[k + 1] > 200 && lens[k + 1] < plain[k + 1] - 6) || (plain[k + 1] < 30 && plain[k + 1] === plain[k] && lens[k + 1] > 60)) slab++;
  }
  // Black px on the paper are ink, which the glass lightens there: few.
  check('no grey slab where paper meets desk', slab < n * 0.12, `${((100 * slab) / n).toFixed(1)} % of ${n} px toned`);
  // The pages panel slides in on the right and the note moves aside for it: its zoom goes to the
  // new width on a spring (no jump, never past it), and the page ends clear of the panel.
  await page.keyboard.press('Control+0');
  await sleep(1200);
  const aside = async (n) => {
    const at = [], t0 = Date.now();
    while (Date.now() - t0 < 1100) {
      const c = await cam(), p = await page.evaluate(() => document.querySelector('aside')?.getBoundingClientRect().left ?? innerWidth);
      at.push([Date.now() - t0, c.ez, p]);
      if (arg('shots') && at.length === 6) await picture(`panel-${n}-moving`, await canvas());
      await sleep(8);
    }
    return at;
  };
  const z0 = (await cam()).ez;
  await page.click('button[title="Pages"]');
  const opened = await aside('in');
  const z1 = (await cam()).ez, between = (l, a, b) => l.filter(([, z]) => Math.abs(z - a) > 0.002 && Math.abs(z - b) > 0.002).length;
  const monotone = (l, s) => l.every(([, z], i) => !i || s * (z - l[i - 1][1]) >= -1e-6);
  await sleep(500);
  await picture('panel', await canvas());
  const side = await page.evaluate(() => { const p = document.querySelector('aside').getBoundingClientRect(), b = [...document.querySelectorAll('[data-glass]')].map((e) => e.getBoundingClientRect().right); const pics = [...document.querySelectorAll('aside [data-page-row] img')].filter((i) => i.naturalWidth).length; return { left: p.left, right: innerWidth - p.right, bars: Math.max(...b), pics, rows: document.querySelectorAll('aside [data-page-row]').length }; });
  check('the note moves aside for the pages panel', z1 < z0 - 0.05 && between(opened, z0, z1) >= 3 && monotone(opened, -1) && side.left > vp.width / 2 && side.bars <= side.left + 1, `${(z0 * 100).toFixed(0)}% -> ${(z1 * 100).toFixed(0)}% by ${between(opened, z0, z1)} steps seen; panel at ${side.left.toFixed(0)}, bars end at ${side.bars.toFixed(0)}`);
  check("the panel's pages are drawn", side.pics >= 1 && side.rows >= 3, `${side.pics} pictures in ${side.rows} rows`);
  await page.click('button[title="Pages"]');
  const closed = await aside('out');
  const z2 = (await cam()).ez;
  check('and back as it closes', Math.abs(z2 - z0) < 1e-3 && between(closed, z1, z0) >= 3 && (await page.locator('aside').count()) === 0, `${(z2 * 100).toFixed(0)}% by ${between(closed, z1, z0)} steps seen`);
  // At a zoom of the user's own the note moves over too: zoomed in, what was in the middle stays in
  // the middle of the narrower view; a page wholly in view is still wholly in view beside the panel.
  // Closed, everything is back where it was.
  for (const [n, presses] of [['zoomed in', ['Control+=', 'Control+=', 'Control+=']], ['zoomed out a little', ['Control+-']]]) {
    await page.keyboard.press('Control+0');
    await sleep(700);
    for (const p of presses) { await page.keyboard.press(p); await sleep(500); }
    await sleep(400);
    const wide = () => page.evaluate(() => { const r = document.querySelector('[data-note-scroll], .note-scroll').getBoundingClientRect(); return [r.left, r.width]; });
    const mid = async () => { const c = await cam(), [l, w] = await wide(); return { at: (l + w / 2 - c.x) / c.ez, ez: c.ez, x: c.x, w }; };
    const a = await mid();
    await page.click('button[title="Pages"]');
    const path = [], t0 = Date.now();
    while (Date.now() - t0 < 900) { path.push((await cam()).x); await sleep(8); }
    const b = await mid();
    if (arg('shots')) await picture(`panel-${n.replace(/ /g, '-')}`, await canvas());
    await page.click('button[title="Pages"]');
    await sleep(1000);
    const c = await mid(), steps = path.filter((x) => Math.abs(x - a.x) > 2 && Math.abs(x - b.x) > 2).length;
    const kept = n === 'zoomed in' ? Math.abs(b.at - a.at) * b.ez < 2 && Math.abs(b.ez - a.ez) < 1e-3 : b.ez < a.ez && b.x > -30;
    check(`${n}, the note moves over for the panel`, b.w < a.w - 100 && Math.abs(b.x - a.x) > 5 && steps >= 3 && kept, `${(a.ez * 100).toFixed(0)}% -> ${(b.ez * 100).toFixed(0)}%, ${a.x.toFixed(0)} -> ${b.x.toFixed(0)} px by ${steps} steps, middle ${a.at.toFixed(0)} -> ${b.at.toFixed(0)}`);
    check(`${n}, and back`, Math.abs(c.ez - a.ez) < 1e-3 && Math.abs(c.x - a.x) < 1.5, `${(c.ez * 100).toFixed(0)}%, ${c.x.toFixed(0)} px`);
  }
  await page.keyboard.press('Control+0');
  await sleep(700);
  // A text box being written, the on-screen keyboard up (the Android shell tells its height): the
  // formatting bar is glass, stands on the keyboard, and the text stays above both.
  await page.click('[data-tool-dock] button[title^="Text"]');
  await sleep(300);
  await page.mouse.click(300, 900);
  await sleep(600);
  await page.keyboard.type('Typed over the keyboard');
  await page.evaluate(() => window.OpenNoteKeyboard(420));
  await sleep(1400);
  const text = await page.evaluate(() => { const b = document.querySelector('[data-text-format][data-glass]')?.getBoundingClientRect(), e = document.activeElement?.closest('[data-text-editing]')?.getBoundingClientRect(); return b && { bottom: innerHeight - b.bottom, left: b.left, right: innerWidth - b.right, h: b.height, text: e ? b.top - e.bottom : null, fill: getComputedStyle(document.querySelector('[data-text-format][data-glass]')).backgroundColor }; });
  await picture('text-keyboard', await canvas());
  check('the text bar is glass on the keyboard', !!text && Math.abs(text.bottom - 428) < 2 && text.left >= 7 && text.right >= 7 && text.text !== null && text.text > 0 && text.fill === 'rgba(0, 0, 0, 0)', JSON.stringify(text));
  // The same at the note's very end, where nothing is left to scroll but the room made for it.
  await page.evaluate(() => window.OpenNoteKeyboard(0));
  await page.keyboard.press('Escape');
  await sleep(300);
  await page.evaluate(() => { const v = document.querySelector('[data-note-content]').parentElement; v.scrollTop = v.scrollHeight; });
  await sleep(900);
  if (!(await page.locator('[data-tool-dock] button[title^="Text"][aria-pressed="true"]').count())) await page.click('[data-tool-dock] button[title^="Text"]');
  await sleep(300);
  // The first tap outside a box being written only ends its writing.
  for (let i = 0; i < 2 && (i === 0 || !(await page.locator('[data-text-editing]').count())); i++) { await page.mouse.click(300, 940); await sleep(600); }
  await page.keyboard.type('The last line');
  await page.evaluate(() => window.OpenNoteKeyboard(420));
  await sleep(1400);
  const end = await page.evaluate(() => { const b = document.querySelector('[data-text-format]')?.getBoundingClientRect(), e = document.activeElement?.closest('[data-text-editing]')?.getBoundingClientRect(); return b && e ? b.top - e.bottom : `bar ${!!b}, focus ${document.activeElement?.tagName}, scroll ${document.querySelector('[data-note-content]').parentElement.scrollTop}`; });
  await picture('text-last', await canvas());
  check('the last line is written above the keyboard', typeof end === 'number' && end > 0, typeof end === 'number' ? `${end.toFixed(0)} px above the bar` : end);
  await page.evaluate(() => window.OpenNoteKeyboard(0));
  await page.keyboard.press('Escape');
  await sleep(400);
  // Away and back: the canvas still draws. A canvas that has no surface in front is given up.
  const visible = (v) => page.evaluate((s) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s }); document.dispatchEvent(new Event('visibilitychange')); }, v);
  const draws = () => page.evaluate(() => document.documentElement.classList.contains('canvas-behind') && document.documentElement.classList.contains('canvas-glass'));
  noSurface = true;
  await visible('hidden');
  await sleep(3500);
  await visible('visible');
  await sleep(1200);
  noSurface = false;
  await sleep(3000);
  const back = await draws();
  noSurface = true;
  await sleep(4500);
  const without = await draws();
  check('the canvas draws on after the app was away', back && !without, `back: ${back ? 'the canvas' : 'the page'}; no surface in front: ${without ? 'the canvas' : 'the page'}`);
  pumping = false;
  await pump;
  const st = await call('canvasStats', {});
  check('no GPU errors', !st.errors, `${st.errors ?? 0}, last draw ${(st.lastDrawMs ?? 0).toFixed(2)} ms`);
  console.log(`glass ${bad ? `${bad} problems` : 'all ok'}`);
  shell.kill();
}


// --native --only rustlive: native live ink computed by the shell in Rust (`r`, crates/native
// live.rs). The same pen stroke from the shell's samples twice: with the shell's `rustInk` off, the
// page sends the line (`b`, `u`); with it on, the page sends `r` (no `u`) and the shell must draw the
// same line: the real Rust session (opennote_native_cli liveReplay) run on the samples the shell
// had, with r's numbers, against the line the `u` messages carried (rounded to 0.01 there).
// --only textlayout [--engine chromium|webkit|both]. docs/native-editor.md S3 step 1: text boxes
// laid out by Rust (crates/text, cosmic-text) against the page's own layout, line for line, in
// Chromium (this PC) and in WebKit (Microsoft's Playwright image, Docker: WebKit's libraries are
// not this PC's), the engine that draws the page on the iPad. About a hundred plain boxes (one style
// each: sizes, widths, line heights, bold, italic; spaces kept, long words, a URL, accents) in four
// test fonts given as the very same files to the browsers (@font-face) and to Rust, so the layout
// engines are compared, not the fonts (bench/textprobe.mjs measures where each line starts).
if (ONLY.has('textlayout')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  const cli = join(root, 'target/release/opennote_native_cli');
  const rust = (method, meta) => {
    const m = Buffer.from(JSON.stringify(meta)), head = Buffer.alloc(4);
    head.writeUInt32LE(m.length);
    const reply = execFileSync(cli, [method], { input: Buffer.concat([head, m]), maxBuffer: 1 << 30 });
    return JSON.parse(reply.subarray(4, 4 + reply.readUInt32LE(0)).toString());
  };
  const texts = [
    'The quick brown fox jumps over the lazy dog while the cat watches from the window sill.',
    'Sia f(x) una funzione continua su [a, b]: allora esiste c tale che f(c) è il valore medio, perché è così.',
    'Supercalifragilisticexpialidocious and pneumonoultramicroscopicsilicovolcanoconiosis are long words.',
    'Spaces    kept   inside  a line, and a URL https://example.org/a/very/long/path/that/does/not/break/at/spaces',
    'Short.',
    'Lists of numbers 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23.',
    'First paragraph of a note.\nSecond paragraph, a little longer than the first one so that it wraps.\n\nAfter an empty line, a third.',
    'Ångström, naïve café, façade, jalapeño, Zürich, smörgåsbord: letters with their accents set as one.',
    'A well-known, state-of-the-art e-mail client — or so they say – costs 1,000.50 € (about 12% more).',
    'Read and/or write 1/2 or 3/4 of the pages; see e.g. chapter 4.2 (pp. 10–12) and the notes [a], {b}.',
    '« Bonjour », dit-il ; « ça va ? » — Oui ! Prix\u00a0: 25\u00a0€, 100\u00a0km/h, n°\u00a07.',
    '   Leading spaces, and trailing ones   \nThen a line that \"quotes\" it’s ‘single’ and “double” marks…',
    'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz0123456789 then words after it, and more words.',
    'x = (a + b) / 2; y = a·b − c²; if x ≥ y then z := x − y, else z := 0. Done!? Yes!!',
  ];
  const F = '/usr/share/fonts';
  const OPTICAL = `${F}/Adwaita/AdwaitaSans-Regular.ttf`;
  const fonts = [
    ['Noto Sans', 400, 'normal', `${F}/noto/NotoSans-Regular.ttf`], ['Noto Sans', 700, 'normal', `${F}/noto/NotoSans-Bold.ttf`], ['Noto Sans', 400, 'italic', `${F}/noto/NotoSans-Italic.ttf`],
    ['Liberation Serif', 400, 'normal', `${F}/liberation/LiberationSerif-Regular.ttf`], ['Liberation Serif', 700, 'normal', `${F}/liberation/LiberationSerif-Bold.ttf`], ['Liberation Serif', 400, 'italic', `${F}/liberation/LiberationSerif-Italic.ttf`],
    ['Liberation Mono', 400, 'normal', `${F}/liberation/LiberationMono-Regular.ttf`], ['Liberation Mono', 700, 'normal', `${F}/liberation/LiberationMono-Bold.ttf`], ['Liberation Mono', 400, 'italic', `${F}/liberation/LiberationMono-Italic.ttf`],
    ['DejaVu Sans', 400, 'normal', `${F}/TTF/DejaVuSans.ttf`], ['DejaVu Sans', 700, 'normal', `${F}/TTF/DejaVuSans-Bold.ttf`], ['DejaVu Sans', 400, 'italic', `${F}/TTF/DejaVuSans-Oblique.ttf`],
    // One with an optical size axis (San Francisco has one; Adwaita Sans is Inter's drawing).
    ...(existsSync(OPTICAL) ? [['Adwaita Sans', '100 900', 'normal', OPTICAL]] : []),
  ].map(([family, weight, style, path]) => ({ family, weight, style, path }));
  const families = ['Noto Sans', 'Liberation Serif', 'Liberation Mono', 'DejaVu Sans'];
  const sizes = [12, 16, 20, 28, 15], widths = [110, 180, 260, 420, 137.5, 64, 333], lhs = [1.2, 1.35, 1.6];
  const textBlocks = [], fam = {};
  for (let i = 0; i < 308; i++) {
    const bold = i % 5 === 0, italic = !bold && i % 7 === 3;
    textBlocks.push({ id: `tl_${i}`, x: 30 + (i % 2) * 380, y: 30 + Math.floor(i / 2) * 18, width: widths[(i >> 1) % widths.length], text: texts[i % texts.length], fontSize: sizes[i % sizes.length],
      color: '#111827', lineHeight: lhs[i % lhs.length], bold, italic, ...(i % 11 === 0 ? { underline: true } : {}), ...(i % 13 === 0 ? { strike: true } : {}), createdAt: 1700000000000 + i });
    fam[`tl_${i}`] = families[(i >> 2) % families.length];
  }
  // Rich boxes (S3 step 2): paragraphs in lists (bullets, numbers, letters, checkboxes; levels 0-3,
  // a number given), aligned left / center / right (the box's or their own), and runs of the text
  // in bold, italic, other sizes and typefaces. Seeded: the same boxes every run.
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % n);
  const spanFonts = { sans: 'Noto Sans', serif: 'Liberation Serif', mono: 'Liberation Mono', verdana: 'DejaVu Sans' };
  const lists = [undefined, 'bullet', 'number', 'letter', 'check'];
  for (let i = 308; i < 508; i++) {
    const n = 2 + rnd(4);
    const parts = Array.from({ length: n }, () => texts[rnd(texts.length)].split('\n')[0]);
    const text = parts.join('\n');
    const paras = parts.map(() => {
      const list = lists[rnd(lists.length)], q = {};
      if (list) q.list = list;
      if (rnd(3)) q.level = rnd(4);
      if (list === 'check' && rnd(2)) q.checked = true;
      if (list === 'number' && rnd(6) === 0) q.num = 1 + rnd(30);
      if (rnd(4) === 0) q.align = ['left', 'center', 'right'][rnd(3)];
      return q;
    });
    const spans = [];
    for (let k = rnd(4); k > 0; k--) {
      const a = rnd(text.length), b = Math.min(text.length, a + 1 + rnd(40));
      const sp = { start: a, end: b };
      if (rnd(2)) sp.bold = !!rnd(2);
      if (rnd(3) === 0) sp.italic = true;
      if (rnd(3) === 0) sp.size = [10, 14, 22, 30][rnd(4)];
      if (rnd(4) === 0) sp.font = Object.keys(spanFonts)[rnd(4)];
      if (rnd(4) === 0) sp.underline = true;
      if (rnd(6) === 0) sp.strike = true;
      spans.push(sp);
    }
    const framed = i % 9 === 0 ? { background: '#fef3c7', radius: 8, padding: [8, 6] } : {};
    textBlocks.push({ id: `tl_${i}`, x: 30 + (i % 2) * 380, y: 30 + Math.floor(i / 2) * 18, width: [180, 260, 333, 420][rnd(4)], text, paras, spans, fontSize: [14, 16, 20][rnd(3)],
      color: '#111827', lineHeight: lhs[rnd(3)], align: rnd(3) === 0 ? ['center', 'right'][rnd(2)] : undefined, ...framed, createdAt: 1700000000000 + i });
    fam[`tl_${i}`] = families[rnd(families.length)];
  }
  // The font drawn for its size: every size, plain and bold.
  for (let i = 508; existsSync(OPTICAL) && i < 580; i++) {
    textBlocks.push({ id: `tl_${i}`, x: 30 + (i % 2) * 380, y: 30 + Math.floor(i / 2) * 18, width: widths[(i >> 1) % widths.length], text: texts[i % texts.length], fontSize: [12, 16, 20, 28, 15, 40][i % 6], color: '#111827', lineHeight: 1.35, bold: i % 5 === 0, createdAt: 1700000000000 + i });
    fam[`tl_${i}`] = 'Adwaita Sans';
  }
  // On the page (816 px wide): a box that would run past its edge onto the desk starts at x 30.
  for (const t of textBlocks) if (t.x + t.width > 800) t.x = 30;
  const note = { id: 'doc_textlayout', title: 'Text layout note', createdAt: Date.now(), updatedAt: Date.now(), paperStyle: 'blank', paperColor: 'white', schemaVersion: 3,
    pages: [{ id: 'page_tl', pageNumber: 1, strokes: [], latexBlocks: [], textBlocks, imageBlocks: [] }] };
  const io = join(arg('io', join(root, 'node_modules/.cache')), 'textprobe');
  execFileSync('mkdir', ['-p', io]);
  // Boxes drawn by Rust and photographed in the page (S3 step 4): every 7th.
  const shotIds = textBlocks.filter((t, i) => i % 7 === 0).map((t) => t.id);
  writeFileSync(join(io, 'in.json'), JSON.stringify({ note, fonts, families: fam, spanFamilies: spanFonts, shots: process.argv.includes('--draw') ? shotIds : [] }));
  const engines = arg('engine', 'both') === 'both' ? ['chromium', 'webkit'] : [arg('engine')];
  const url = `http://localhost:${PORT}`;
  const probe = (engine, args) => {
    if (engine === 'chromium') {
      execFileSync('node', [join(root, 'bench/textprobe.mjs'), '--browser', 'chromium', '--url', url, ...args], { env: { ...process.env, CHROMIUM_PATH: executablePath }, stdio: ['ignore', 'inherit', 'inherit'] });
    } else {
      const pwCore = process.env.PLAYWRIGHT_CORE ?? '/home/ds/AI/camofox-browser/node_modules/playwright-core';
      execFileSync('docker', ['run', '--rm', '--network', 'host', '--ipc', 'host', '-e', 'PLAYWRIGHT_CORE=/pw', '-v', `${pwCore}:/pw:ro`, '-v', `${join(root, 'bench')}:/bench:ro`,
        '-v', `${io}:${io}`, '-v', `${F}:${F}:ro`, 'mcr.microsoft.com/playwright:v1.62.1-noble', 'node', '/bench/textprobe.mjs', '--browser', 'webkit', '--url', url, ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
    }
  };
  // --pairs: WebKit's ASCII break table measured again and held against crates/text's
  // (`--write`: crates/text/src/ascii_breaks.rs made from it).
  if (process.argv.includes('--pairs')) {
    probe('webkit', ['--pairs', '--out', join(io, 'pairs-webkit.json')]);
    const w = JSON.parse(readFileSync(join(io, 'pairs-webkit.json'), 'utf8'));
    const rows = {};
    for (const p of [...w.breaks].sort()) (rows[p[0]] ??= []).push(p[1]);
    const lit = (c) => (c === "'" ? "b'\\''" : c === '\\' ? "b'\\\\'" : `b'${c}'`);
    const str = (x) => `b"${x.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    const gen = [
      `//! Generated by \`npm run bench:ui -- --only textlayout --pairs --write\` from WebKit ${w.version} (Microsoft's`,
      "//! Playwright image): where WebKit may break a line between two printable ASCII characters",
      "//! (its own table, not Unicode's rules), measured pair by pair (bench/textprobe.mjs `--pairs`).",
      '//! Do not edit by hand: regenerate, and the bench checks the engine still agrees.',
      '',
      "/// For each first character ('!'..='~'), the second characters a line may break before.",
      'pub const ASCII_BREAKS: &[(u8, &[u8])] = &[',
      ...Object.keys(rows).sort().map((a) => `    (${lit(a)}, ${str(rows[a].join(''))}),`),
      '];',
      '',
      '/// Characters after which a hyphen before a digit may be broken ("a-1"; not "(-1": a sign).',
      `pub const HYPHEN_DIGIT_AFTER: &[u8] = ${str(w.hyphenDigitAfter.filter((c) => c !== ' ').join(''))};`,
      '',
    ].join('\n');
    const file = join(root, 'crates/text/src/ascii_breaks.rs');
    const strip = (t) => t.split('\n').filter((l) => !l.startsWith('//!')).join('\n');
    const same = strip(readFileSync(file, 'utf8')) === strip(gen);
    if (process.argv.includes('--write')) writeFileSync(file, gen);
    console.log(`textlayout WebKit ${w.version} ASCII break table: ${w.breaks.length} pairs; crates/text's ${same ? 'the same' : process.argv.includes('--write') ? 'rewritten' : 'DIFFERS  FAIL'}`);
    if (!same && !process.argv.includes('--write')) process.exitCode = 1;
    buildShell();
  }
  for (const engine of engines) {
    const out = join(io, `${engine}.json`);
    probe(engine, ['--in', join(io, 'in.json'), '--out', out]);
    const got = JSON.parse(readFileSync(out, 'utf8'));
    // WebKitGTK sets every size at the axis's default, where WebKit on Apple's systems does not.
    if (engine === 'webkit') got.boxes = got.boxes.filter((m) => m.family !== 'Adwaita Sans');
    const laid = rust('textLayout', { fonts: fonts.map((f) => f.path), boxes: got.boxes.map((m, i) => {
      const t = textBlocks[i];
      return { text: t.text, width: m.width, fontSize: m.fontSize, lineHeight: m.lineHeight, family: m.family, weight: m.weight, italic: m.italic, align: t.align ?? null,
        paras: t.paras ?? [], spans: (t.spans ?? []).map((sp) => ({ ...sp, font: undefined, family: sp.font ? spanFonts[sp.font] : undefined })) };
    }) }).boxes;
    let same = 0, lines = 0, lineSame = 0;
    const differ = [], byFamily = {};
    got.boxes.forEach((m, i) => {
      const r = laid[i];
      const ok = JSON.stringify(r.lines) === JSON.stringify(m.lines) && JSON.stringify(r.markers) === JSON.stringify(m.markers);
      const f = (byFamily[m.family] ??= { boxes: 0, same: 0, found: r.font === m.family });
      f.boxes++;
      if (ok) { same++; f.same++; } else differ.push({ i, text: i < 308 ? i % texts.length : 'rich', markers: JSON.stringify(r.markers) === JSON.stringify(m.markers) || [m.markers, r.markers], family: m.family, size: m.fontSize, width: m.width, weight: m.weight, italic: m.italic, page: m.lines, rust: r.lines });
      m.lines.forEach((pl, j) => { lines += pl.length; const rl = r.lines[j] ?? []; lineSame += pl.filter((x, q) => rl[q] === x).length; });
    });
    console.log(`textlayout ${engine} ${got.version}: ${same} of ${got.boxes.length} boxes laid out by Rust exactly as the page, ${lineSame} of ${lines} line starts the same`);
    // Each line's width: what a text box seems to grow or shrink by as the canvas's drawing of it
    // gives way to the page's own (lines starting with a space aside: the page's are measured from
    // their first letter).
    for (const f of Object.keys(byFamily)) {
      const off = got.boxes.flatMap((m, i) => (m.family === f && !textBlocks[i].spans && !/^ |\n /.test(textBlocks[i].text) && JSON.stringify(laid[i].lines) === JSON.stringify(m.lines) ? m.widths.flatMap((lw, j) => lw.flatMap((w, k) => (w > 60 ? [(laid[i].widths[j][k] / w - 1) * 100] : []))) : [])).sort((a, b) => a - b);
      if (!off.length) continue;
      // (WebKitGTK rounds a hinted font's advances: 0.3% there.)
      const worst = Math.max(-off[0], off.at(-1)), wide = Math.abs(off[off.length >> 1]) > (engine === 'webkit' ? 0.4 : 0.2);
      console.log(`textlayout   ${f.padEnd(18)} lines ${off[off.length >> 1].toFixed(2)}% wider than the page's (median of ${off.length}), ${worst.toFixed(2)}% at most${wide ? '  FAIL' : ''}`);
      if (wide) process.exitCode = 1;
    }
    // Heights (S3 step 2): each paragraph's and the box's, where the lines are the same.
    let hBoxes = 0, hSame = 0, hMax = 0, hWorst = null;
    got.boxes.forEach((m, i) => {
      const r = laid[i];
      if (JSON.stringify(r.lines) !== JSON.stringify(m.lines) || !m.heights) return;
      hBoxes++;
      const d = Math.max(Math.abs(r.height - m.height), ...m.heights.map((h, j) => Math.abs((r.heights[j] ?? 0) - h)));
      if (d <= 0.05) hSame++;
      if (d > hMax) { hMax = d; hWorst = { i, rich: i >= 308, page: m.heights.map((x) => +x.toFixed(3)), rust: r.heights.map((x) => +x.toFixed(3)), size: m.fontSize, lh: m.lineHeight, family: m.family, paras: textBlocks[i].paras, spans: textBlocks[i].spans?.length ?? 0 }; }
    });
    console.log(`textlayout ${engine}   heights: ${hSame} of ${hBoxes} boxes within 0.05 px (paragraphs and box), largest difference ${hMax.toFixed(3)} px${hWorst ? ` ${JSON.stringify(hWorst)}` : ''}`);
    // --draw: each photographed box drawn by Rust at the page's device scale and laid where the
    // page drew it, over white paper: the mean difference and how much of the dark ink overlaps.
    const shotList = Object.entries(got.shots ?? {}).filter(([, sh]) => sh.onOnePage);
    const straddling = Object.values(got.shots ?? {}).length - shotList.length;
    if (shotList.length) {
      const cpage = await ctx.newPage();
      const rows = [];
      for (const [id, sh] of shotList) {
        const i = Number(id.slice(3)), t = textBlocks[i], m = got.boxes[i];
        const scale = sh.zoom * sh.dpr;
        const boxIn = { text: t.text, width: m.width, fontSize: m.fontSize, lineHeight: m.lineHeight, family: m.family, weight: m.weight, italic: m.italic, align: t.align ?? null, paras: t.paras ?? [],
          spans: (t.spans ?? []).map((sp) => ({ ...sp, font: undefined, family: sp.font ? spanFonts[sp.font] : undefined })), color: t.color, background: t.background ?? null, radius: t.radius ?? null, padding: t.padding ?? null,
          underline: !!t.underline, strike: !!t.strike };
        // Where the box lies on the device's pixel grid: whole px place Rust's bitmap, the fraction
        // goes into its drawing (WebKit snaps baselines on the screen's grid).
        const dxAll = (sh.rect[0] - sh.clip[0]) * sh.dpr, dyAll = (sh.rect[1] - sh.clip[1]) * sh.dpr;
        const fx = (sh.rect[0] * sh.dpr) - Math.floor(sh.rect[0] * sh.dpr), fy = (sh.rect[1] * sh.dpr) - Math.floor(sh.rect[1] * sh.dpr);
        const req = Buffer.from(JSON.stringify({ box: boxIn, scale, origin: [fx, fy], fonts: fonts.map((f) => f.path) })), head = Buffer.alloc(4);
        head.writeUInt32LE(req.length);
        const rep = execFileSync(cli, ['textRender'], { input: Buffer.concat([head, req]), maxBuffer: 1 << 30 });
        const metaLen = rep.readUInt32LE(0), meta = JSON.parse(rep.subarray(4, 4 + metaLen).toString());
        const rgba = rep.subarray(4 + metaLen).toString('base64');
        const dx = dxAll - fx, dy = dyAll - fy;
        // Scored inside the box's own rectangle (the photo's margin can reach a page's edge and its shadow).
        const box = [Math.ceil(dxAll), Math.ceil(dyAll), Math.floor(dxAll + sh.rect[2] * sh.dpr), Math.floor(dyAll + sh.rect[3] * sh.dpr)];
        const res = await cpage.evaluate(async ([png, rgba, rw, rh, dx, dy, shots, box]) => {
          const img = new Image(); img.src = 'data:image/png;base64,' + png; await img.decode();
          const W = img.width, H = img.height;
          const page = document.createElement('canvas'); page.width = W; page.height = H;
          const pg = page.getContext('2d'); pg.drawImage(img, 0, 0);
          const bin = atob(rgba), arr = new Uint8ClampedArray(bin.length);
          for (let k = 0; k < bin.length; k++) arr[k] = bin.charCodeAt(k);
          const r = document.createElement('canvas'); r.width = rw; r.height = rh;
          r.getContext('2d').putImageData(new ImageData(arr, rw, rh), 0, 0);
          const mine = document.createElement('canvas'); mine.width = W; mine.height = H;
          const mg = mine.getContext('2d'); mg.fillStyle = '#fff'; mg.fillRect(0, 0, W, H); mg.drawImage(r, Math.round(dx), Math.round(dy));
          const A = pg.getImageData(0, 0, W, H).data, B = mg.getImageData(0, 0, W, H).data;
          // Ink = darkness (255 less the mean of the channels): where it lies (its centroid) and how
          // much there is, besides the pixel differences and the overlap of dark pixels.
          let mad = 0, both = 0, either = 0, ma = 0, mb = 0, xa = 0, ya = 0, xb = 0, yb = 0;
          let n = 0;
          for (let k = 0, p = 0; k < A.length; k += 4, p++) {
            const x0 = p % W, y0 = Math.floor(p / W);
            if (x0 < box[0] || y0 < box[1] || x0 >= box[2] || y0 >= box[3]) continue;
            n++;
            mad += (Math.abs(A[k] - B[k]) + Math.abs(A[k + 1] - B[k + 1]) + Math.abs(A[k + 2] - B[k + 2])) / 3;
            const da = A[k] + A[k + 1] + A[k + 2] < 384, db = B[k] + B[k + 1] + B[k + 2] < 384;
            if (da && db) both++;
            if (da || db) either++;
            const ia = 255 - (A[k] + A[k + 1] + A[k + 2]) / 3, ib = 255 - (B[k] + B[k + 1] + B[k + 2]) / 3;
            const x = p % W, y = Math.floor(p / W);
            ma += ia; mb += ib; xa += ia * x; ya += ia * y; xb += ib * x; yb += ib * y;
          }
          return { mad: mad / Math.max(1, n), iou: either ? both / either : 1, mass: mb / Math.max(1, ma), cdx: xb / Math.max(1, mb) - xa / Math.max(1, ma), cdy: yb / Math.max(1, mb) - ya / Math.max(1, ma),
            urls: shots ? [page.toDataURL(), mine.toDataURL()] : null };
        }, [sh.png, rgba, meta.width, meta.height, dx, dy, !!arg('shots'), box]);
        if (res.urls) ['page', 'rust'].forEach((k, q) => writeFileSync(join(arg('shots'), `textdraw-${engine}-${id}-${k}.png`), Buffer.from(res.urls[q].split(',')[1], 'base64')));
        const deco = !!t.underline || !!t.strike || (t.spans ?? []).some((sp) => sp.underline || sp.strike) || (t.paras ?? []).some((q) => q.checked);
        rows.push({ id, mad: res.mad, iou: res.iou, mass: res.mass, off: Math.hypot(res.cdx, res.cdy), cdx: res.cdx, cdy: res.cdy, rich: i >= 308, framed: !!t.background, deco });
      }
      await cpage.close();
      rows.sort((a, b) => a.iou - b.iou);
      const mean = (f) => rows.reduce((a, r) => a + f(r), 0) / rows.length;
      const worstOff = [...rows].sort((a, b) => b.off - a.off), worstMass = [...rows].sort((a, b) => Math.abs(b.mass - 1) - Math.abs(a.mass - 1));
      // Two rasterisers never put edge pixels alike: the text is where the page's is (its ink's
      // centroid 0.4 device px off on average, 1 px at most) and as heavy (within 8 %). The last
      // tenths are FreeType's hinting in WebKitGTK (DejaVu Sans, a strongly hinted font: up to 0.9 px
      // and 7 % heavier there); swash and the iPad's CoreText draw unhinted.
      const ok = mean((r) => r.off) <= 0.4 && worstOff[0].off <= 1.0 && Math.abs(worstMass[0].mass - 1) <= 0.08;
      console.log(`textlayout ${engine}   drawn by Rust: ${rows.length} boxes (${straddling} over a gap between pages left out); ink centroid off by ${mean((r) => r.off).toFixed(3)} device px mean, ${worstOff[0].off.toFixed(3)} most (${worstOff[0].id}); ink mass ${mean((r) => r.mass).toFixed(3)}x the page's mean, ${worstMass[0].mass.toFixed(3)} furthest (${worstMass[0].id}); dark-pixel overlap ${mean((r) => r.iou).toFixed(3)}; mean difference ${mean((r) => r.mad).toFixed(2)} of 255${engine !== 'webkit' ? '  (for information: the iPad draws with WebKit)' : ok ? '  ok' : '  FAIL'}`);
      if (engine === 'webkit' && !ok) process.exitCode = 1;
      const tag = (r) => `${r.rich ? ' rich' : ''}${r.framed ? ' framed' : ''}${r.deco ? ' deco' : ''}`;
      console.log(`textlayout ${engine}   furthest: ${worstOff.slice(0, 4).map((r) => `${r.id} off ${r.cdx.toFixed(2)},${r.cdy.toFixed(2)}${tag(r)}`).join('; ')} | mass ${worstMass.slice(0, 4).map((r) => `${r.id} ${r.mass.toFixed(3)}${tag(r)}`).join('; ')} | ${rows.filter((r) => r.deco).length} with underline / strike-through`);
    }
    for (const [name, f] of Object.entries(byFamily)) console.log(`textlayout   ${name.padEnd(18)} ${f.same}/${f.boxes}${f.found ? '' : '  (Rust used another font)'}`);
    const byText = {};
    for (const d of differ) byText[d.text] = (byText[d.text] ?? 0) + 1;
    if (differ.length) console.log(`textlayout   differing boxes by text: ${JSON.stringify(byText)}; first: ${JSON.stringify(differ.slice(0, 3))}`);
  }
}
if (ONLY.has('rustlive') && process.argv.includes('--native')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  const cli = join(root, 'target/release/opennote_native_cli');
  const rust = (method, meta) => {
    const m = Buffer.from(JSON.stringify(meta)), head = Buffer.alloc(4);
    head.writeUInt32LE(m.length);
    const reply = execFileSync(cli, [method], { input: Buffer.concat([head, m]), maxBuffer: 1 << 30 });
    return JSON.parse(reply.subarray(4, 4 + reply.readUInt32LE(0)).toString());
  };
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.evaluate(() => {
    window.__allInk = [];
    const post = window.OpenNoteInk.post.bind(window.OpenNoteInk);
    window.OpenNoteInk.post = (m) => { window.__allInk.push(m); post(m); };
  });
  const T = 320;
  const at = (ms) => [240 + 320 * (ms / T), 600 + 60 * Math.sin(ms / 45)];
  const force = (ms) => 0.25 + 0.2 * Math.sin(ms / 30) ** 2;
  const write = async (rustInk) => {
    await page.evaluate((on) => { window.OpenNoteInk.rustInk = on; window.__allInk = []; }, rustInk);
    const t0 = await page.evaluate(() => performance.now());
    const sample = (ms) => { const [x, y] = at(ms); return [+x.toFixed(3), +y.toFixed(3), +force(ms).toFixed(4), +((t0 + ms) / 1000).toFixed(5), 1.2, 0.5]; };
    const sent = [sample(0)];
    await page.evaluate(([d, now]) => window.__opennotePencil(0, now, d, []), [sample(0), t0 / 1000]);
    await mouse('mousePressed', ...at(0), 0.4);
    let last = 0;
    for (let ms = 16; ms <= T; ms += 16) {
      await sleep(16);
      const batch = [];
      for (let m = last + 4; m <= ms; m += 4) { batch.push(...sample(m)); sent.push(sample(m)); }
      await page.evaluate(([d, now]) => window.__opennotePencil(1, now, d, []), [batch, (t0 + ms) / 1000]);
      last = ms;
      await mouse('mouseMoved', ...at(ms), 0.4);
    }
    await sleep(50);
    const msgs = await page.evaluate(() => window.__allInk);
    const [lx, ly] = at(T);
    await page.evaluate(([d, now]) => window.__opennotePencil(2, now, d, []), [[lx, ly, 0, (t0 + T + 4) / 1000, 1.2, 0.5], (t0 + T + 4) / 1000]);
    await mouse('mouseReleased', lx, ly, 0);
    await sleep(800);
    return { msgs, sent, all: await page.evaluate(() => window.__allInk) };
  };
  // The page's line: the last b's stroke, its u messages (settled points kept, the rest replaced).
  const fromU = (msgs) => {
    let settled = [], rest = [];
    for (const m of msgs) {
      const f = m.split(',');
      if (f[0] === 'b') { settled = []; rest = []; }
      if (f[0] !== 'u') continue;
      const n = +f[1], pts = [];
      for (let i = 2; i + 2 < f.length; i += 3) pts.push([+f[i], +f[i + 1], +f[i + 2]]);
      settled.push(...pts.slice(0, n));
      rest = pts.slice(n);
    }
    return [...settled, ...rest];
  };
  const a = await write(false);
  const b = await write(true);
  const pageLine = fromU(a.msgs);
  const r = b.msgs.filter((m) => m.startsWith('r,')).pop();
  const uAfterR = b.msgs.slice(b.msgs.lastIndexOf(r)).filter((m) => m.startsWith('u,')).length;
  let verdict = 'FAIL: no r message';
  if (r) {
    // The 13 numbers (then, since 3.0.14, the pen's style and width).
    const params = r.split(',').slice(11, 24).map(Number);
    const reply = rust('liveReplay', { params, samples: b.sent.map((q) => [q[0], q[1], q[2], q[3]]) });
    if (reply.error) throw new Error(`liveReplay: ${reply.error}`);
    const rustLine = reply.line;
    let worst = rustLine.length === pageLine.length ? 0 : Infinity;
    for (let i = 0; i < pageLine.length && worst < Infinity; i++) worst = Math.max(worst, ...[0, 1, 2].map((j) => Math.abs(rustLine[i][j] - pageLine[i][j])));
    // The stroke the page saved (its newest), against the points the Rust session kept: the
    // finished stroke made in Rust (docs/native-editor.md S2 step 2).
    await sleep(1500);
    const saved = await page.evaluate(async () => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const notes = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').getAll(); q.onsuccess = () => res(q.result); });
      const strokes = notes.flatMap((n) => (n.pages ?? []).flatMap((p) => p.strokes ?? []));
      const s = strokes.sort((a, b) => a.createdAt - b.createdAt).pop();
      if (!s) return null;
      const style = { penStyle: s.penStyle, width: s.width };
      if (s.points) return { style, pts: s.points.map((p) => [p.x, p.y, p.pressure, p.t]) };
      const out = [];
      for (let i = 0; i + 5 < s.pts.length; i += 6) out.push([s.pts[i], s.pts[i + 1], s.pts[i + 2], s.pts[i + 3]]);
      return { style, pts: out };
    }).then((x) => (x ? Object.assign(x.pts, { style: x.style }) : null));
    // The finished line the page sent the shell at the lift (`f`), against Rust's from its session.
    const fMsg = b.all.filter((m) => m.startsWith('f,')).pop();
    const pageF = fMsg ? fMsg.split(',').slice(2).map(Number) : [];
    // The pen's style and width as `r` carries them to the shell (fields 25, 26), the saved stroke's.
    const rf = r.split(',');
    const style = rf.length >= 26 ? { penStyle: rf[24], width: Number(rf[25]) } : null;
    const styleOk = !!style && !!saved && style.penStyle === (saved.style.penStyle ?? 'fountain') && style.width === saved.style.width;
    const fin = style ? rust('liveReplay', { params, samples: b.sent.map((q) => [q[0], q[1], q[2], q[3]]), ...style }).finished ?? [] : [];
    let fWorst = pageF.length && pageF.length === fin.length * 3 ? 0 : Infinity;
    for (let i = 0; fWorst < Infinity && i < fin.length; i++) for (let j = 0; j < 3; j++) fWorst = Math.max(fWorst, Math.abs(fin[i][j] - pageF[i * 3 + j]));
    let ptWorst = saved && saved.length === reply.points.length ? 0 : Infinity;
    for (let i = 0; saved && i < saved.length && ptWorst < Infinity; i++) ptWorst = Math.max(ptWorst, ...[0, 1, 2, 3].map((j) => Math.abs(saved[i][j] - reply.points[i][j])));
    const ok = worst <= 0.0051 && uAfterR === 0 && ptWorst <= 1e-9 && fWorst <= 0.0051 && styleOk;
    verdict = `${ok ? 'ok' : 'FAIL'}: page ${pageLine.length} points, Rust ${rustLine.length}; largest difference ${worst.toFixed(4)} view units (u rounds to 0.01); u messages after r: ${uAfterR}; stroke saved ${saved?.length ?? 'none'} points, Rust's ${reply.points.length}, largest difference ${ptWorst}; r's pen ${JSON.stringify(style)}${styleOk ? '' : ' (not the saved stroke\'s)'}; finished line (f) page ${pageF.length / 3} points, Rust ${fin.length}, largest difference ${fWorst.toFixed(4)}`;
    if (!ok) process.exitCode = 1;
  } else process.exitCode = 1;
  console.log(`rustlive ${verdict}`);
}
// --native --only penpin: the pen landing while the Rust camera glides (a palm taken for a fling).
// The stand-in shell (opennote_native_cli --serve --tick 120) is handed a two-finger fling, then,
// mid-glide, a pen stroke: a straight line of the shell's samples (window.__opennotePencil) and the
// web view's pen events. Run twice: as the shells did before (the camera goes on gliding under the
// pen) and as they do now (`viewportPen`: the camera pinned, its camera given to the page before
// the pen's samples). Checked with the pin: the camera stands still for the whole stroke, a finger
// landing meanwhile is not taken, and the saved stroke is straight and lies where the pen was.
// --native --only castlive [--strokes N] [--shots <dir>]: what a PC watching the cast sees while the
// pen writes stroke after stroke (the shell's samples, the line from Rust's live session as the apps
// run it: `liveShell`). For each stroke: how long after the pen passed its middle the PC shows ink
// there, and how long that ink was gone again afterwards (3.2.4: 105 ms each, until the page's
// picture had been drawn again); then what the cast sent for it (3.2.4: 514 KB, now under 40). Then
// a highlighter, a Draw tool curve and a finger-like (web events) pen stroke, seen while the pen is
// down and never gone after; an erase and an undo; the cast against the canvas's own picture; a
// wide window following the pen; a wrong PIN.
if (ONLY.has('castlive') && process.argv.includes('--native')) {
  buildShell();
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const shell = spawn(join(ROOT, 'target/release/opennote_native_cli'), ['--serve', String(vp.width * dpr), String(vp.height * dpr), '--tick', '120'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeUInt32LE(m.length);
    b.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([a, m, b, req]));
  });
  const meta = (reply) => JSON.parse(reply.subarray(4, 4 + reply.readUInt32LE(0)).toString());
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));
  // The shell's side of `r`: a live session of this touch's samples from then on.
  let touch = [], live = null;
  await page.exposeFunction('__shellInk', (m) => {
    if (m[0] !== 'r') return;
    const f = m.split(',');
    live = { penStyle: f[24], width: Number(f[25]) };
    void rust('liveShell', framed({ op: 'new', params: [...f.slice(11, 24), ...f.slice(1, 5)].map(Number), samples: touch }));
  });
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
    const post = window.OpenNoteInk.post.bind(window.OpenNoteInk);
    window.OpenNoteInk.rustInk = true;
    window.OpenNoteInk.post = (m) => { post(m); void window.__shellInk(m); };
  });
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await sleep(2500);
  // Started as a user does: the page then sends the ink it draws itself.
  await page.click('[title^="Cast"]');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await sleep(600);
  if (arg('shots')) await page.screenshot({ path: join(arg('shots'), 'castlive-popover.png') });
  const ms = meta(await rust('mirrorStatus', framed({})));
  await page.keyboard.press('Escape');
  await page.mouse.click(400, 600);
  await page.keyboard.press('Control+z');
  await sleep(300);
  const vctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 1 });
  // Kept after each frame, so that a frame's pixels can be read at any time.
  await vctx.addInitScript(() => {
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (kind, o) { return get.call(this, kind, kind === 'webgl2' ? { ...o, preserveDrawingBuffer: true } : o); };
  });
  const viewer = await vctx.newPage();
  const errors = [];
  viewer.on('pageerror', (e) => errors.push(e.message));
  let bytes = 0;
  viewer.on('websocket', (ws) => ws.on('framereceived', (f) => { bytes += f.payload.length; }));
  await viewer.goto(`http://127.0.0.1:${ms.port}/?pin=${ms.pin}`, { timeout: 5000 });
  await viewer.click('#btn-fit');
  await sleep(2500);
  const N = Number(arg('strokes', 14)), T = 160, REST = 90;
  const at = (i, m) => [768 + 32 * (m / T), 150 + i * 60 + 9 * Math.sin((m / T) * Math.PI * 2 + 0.5)];
  const probes = Array.from({ length: N }, (_, i) => at(i, T / 2));
  await viewer.evaluate((probes) => {
    const gl = document.getElementById('view').getContext('webgl2'), lc = document.getElementById('live').getContext('2d');
    const px = new Uint8Array(7 * 7 * 4);
    const dark = ([x, y]) => {
      gl.readPixels(Math.round(x) - 3, gl.canvas.height - Math.round(y) - 3, 7, 7, gl.RGBA, gl.UNSIGNED_BYTE, px);
      for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] < 330) return true;
      const l = lc.getImageData(Math.round(x) - 3, Math.round(y) - 3, 7, 7).data;
      for (let i = 3; i < l.length; i += 4) if (l[i] > 128) return true;
      return false;
    };
    window.__seen = probes.map(() => []);
    window.__frames = 0;
    const tick = () => {
      requestAnimationFrame(tick);
      window.__frames++;
      const t = performance.timeOrigin + performance.now();
      probes.forEach((p, i) => { const s = window.__seen[i], on = dark(p); if (!s.length || s[s.length - 1][1] !== on) s.push([t, on]); });
    };
    requestAnimationFrame(tick);
  }, probes);
  await sleep(500);
  const before = await viewer.evaluate(() => window.__seen.map((s) => s[s.length - 1][1]));
  bytes = 0;
  const passed = [];
  // One pen stroke of the shell's own samples through `at(ms)`; `half` is called as the pen passes its middle.
  const shellStroke = async (at, half) => {
    const t0 = await page.evaluate(() => performance.now()), wall = Date.now();
    const sample = (m) => { const [x, y] = at(m); return [+x.toFixed(3), +y.toFixed(3), 0.35, +((t0 + m) / 1000).toFixed(5)]; };
    const flat = (list) => list.flatMap((q) => [...q, 1.2, 0.5]);
    touch = [sample(0)];
    live = null;
    await page.evaluate(([d, now]) => window.__opennotePencil(0, now, d, []), [flat(touch), t0 / 1000]);
    await mouse('mousePressed', ...at(0), 0.35);
    let last = 0;
    for (;;) {
      await sleep(4);
      const now = Math.min(T, 4 * Math.floor((Date.now() - wall) / 4));
      if (now <= last) continue;
      const batch = [];
      for (let m = last + 4; m <= now; m += 4) batch.push(sample(m));
      const passes = last < T / 2 && now >= T / 2;
      last = now;
      touch.push(...batch);
      if (live) void rust('liveShell', framed({ op: 'add', samples: batch }));
      await page.evaluate(([d, n]) => window.__opennotePencil(1, n, d, []), [flat(batch), (t0 + now) / 1000]);
      void mouse('mouseMoved', ...at(now), 0.35);
      if (passes) half?.();
      if (now >= T) break;
    }
    return async () => {
      const end = [...at(T), 0, (t0 + T + 4) / 1000];
      if (live) void rust('liveShell', framed({ op: 'end', samples: [end], ...live }));
      await page.evaluate(([d, n]) => window.__opennotePencil(2, n, d, []), [[...end, 1.2, 0.5], end[3]]);
      await mouse('mouseReleased', ...at(T), 0);
    };
  };
  for (let i = 0; i < N; i++) {
    const lift = await shellStroke((m) => at(i, m), () => { passed[i] = Date.now(); });
    await lift();
    await sleep(REST);
  }
  const sentWriting = bytes;
  await sleep(1000);
  const left = await viewer.evaluate(() => document.getElementById('live').style.visibility !== 'hidden');
  await sleep(1000);
  if (arg('shots')) {
    await viewer.screenshot({ path: join(arg('shots'), 'castlive-pc.png') });
    await page.screenshot({ path: join(arg('shots'), 'castlive-device.png') });
  }
  const { seen, frames } = await viewer.evaluate(() => ({ seen: window.__seen, frames: window.__frames }));
  const rows = seen.map((s, i) => {
    const on = s.find(([t, v]) => v && t > passed[i] - 300);
    if (before[i] || !on) return { lag: NaN, gone: NaN };
    let gone = 0;
    for (let j = s.indexOf(on) + 1; j < s.length; j++) if (!s[j][1]) gone += (s[j + 1]?.[0] ?? performance.timeOrigin + performance.now()) - s[j][0];
    return { lag: on[0] - passed[i], gone };
  });
  const ok = rows.every((r) => r.gone === 0 && r.lag < 120) && !errors.length;
  const lags = rows.map((r) => r.lag).sort((a, b) => a - b);
  console.log(`castlive lag ms per stroke: ${rows.map((r) => r.lag.toFixed(0)).join(' ')} (median ${lags[Math.floor(N / 2)].toFixed(0)})`);
  console.log(`castlive ink gone again, ms per stroke: ${rows.map((r) => r.gone.toFixed(0)).join(' ')}`);
  console.log(`castlive sent: ${(sentWriting / N / 1024).toFixed(0)} KB a stroke; viewer frames ${frames}${errors.length ? `; errors ${errors[0]}` : ''}  ${ok ? 'ok' : 'FAIL'}`);
  if (!ok) process.exitCode = 1;
  const say = (what, good, more = '') => {
    console.log(`castlive ${what}: ${good ? 'ok' : 'FAIL'}${more ? ` (${more})` : ''}`);
    if (!good) process.exitCode = 1;
  };
  if (sentWriting / N > 40 * 1024) say('bytes a stroke', false);
  say('live lines let go once the note holds them', !left);
  // How far the PC's picture is from white paper round a point (0-255), its note and its live layer.
  const inkAt = (v, x, y) => v.evaluate(([x, y]) => {
    const gl = document.getElementById('view').getContext('webgl2'), lc = document.getElementById('live').getContext('2d');
    const px = new Uint8Array(7 * 7 * 4);
    gl.readPixels(Math.round(x) - 3, gl.canvas.height - Math.round(y) - 3, 7, 7, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const l = lc.getImageData(Math.round(x) - 3, Math.round(y) - 3, 7, 7).data;
    let note = 0, over = 0;
    for (let i = 0; i < px.length; i += 4) note = Math.max(note, 255 - Math.min(px[i], px[i + 1], px[i + 2]));
    for (let i = 3; i < l.length; i += 4) over = Math.max(over, l[i]);
    return { note, over };
  }, [x, y]);
  // A highlighter of the shell's samples is the canvas's own (crates/native highlight.rs): there while
  // the pen is down, and from the lift on in every frame the same (never gone, never twice).
  await page.click('[title^="Highlighter"]');
  await sleep(250);
  {
    const path = (m) => [200 + 200 * (m / T), 985 + 4 * Math.sin(m / 30)];
    const [px, py] = path(T / 2).map((q) => Math.round(q * dpr));
    const blue = async () => { const r = await rust('canvasSnapshot', framed({})); return r[4 + r.readUInt32LE(0) + 4 * (py * vp.width * dpr + px) + 2]; };
    const none = await blue();
    const lift = await shellStroke(path);
    await sleep(60);
    const down = await blue(), canvasOfPage = await page.evaluate(() => [...document.querySelectorAll('canvas')].reduce((n, c) => n + c.width * c.height, 0));
    const lifted = lift();
    const after = [];
    for (let i = 0; i < 40; i++) { after.push(await blue()); await sleep(5); }
    await lifted;
    const range = [Math.min(...after), Math.max(...after)];
    say('highlighter by the canvas', none - down > 30 && range[0] >= down - 1 && range[1] <= down + 1 && canvasOfPage === 0, `blue ${none} before, ${down} pen down, ${range.join('-')} over ${after.length} frames from the lift; the page's canvases ${canvasOfPage} px`);
    const over = await inkAt(viewer, 300, 985 + 4 * Math.sin(T / 60));
    say('highlighter by the canvas, on the PC', over.note >= 40 && over.over === 0, `${over.note} in the note, ${over.over} left over it`);
  }
  // Side by side: the room under the first page's last line is one stroke high.
  let y = 1010, x = 90;
  for (const [name, title] of [['highlighter', 'Highlighter'], ['draw tool', 'Smart pen'], ['pen without shell samples', 'Pen']]) {
    await page.click(`[title^="${title}"]`);
    await sleep(250);
    // Where nothing is written yet (what fits under the first strokes depends on where the page starts).
    while (y < vp.height - 30 && Math.max(...await Promise.all([-6, 0, 6].map(async (d) => (await inkAt(viewer, x + 100, y + d)).note))) >= 40) y += 6;
    const start = await inkAt(viewer, x + 100, y);
    await page.evaluate(() => { window.OpenNoteInk.rustInk = false; });
    await mouse('mousePressed', x, y);
    for (let i = 1; i <= 25; i++) {
      await mouse('mouseMoved', x + i * 8, y + 5 * Math.sin(i / 4));
      await sleep(8);
    }
    await sleep(120);
    const down = await inkAt(viewer, x + 100, y + 5 * Math.sin(12.5 / 4));
    await mouse('mouseReleased', x + 200, y + 5 * Math.sin(25 / 4));
    let gone = 0;
    for (let i = 0; i < 25; i++) {
      const q = await inkAt(viewer, x + 100, y + 5 * Math.sin(12.5 / 4));
      if (q.note < 40 && q.over < 40) gone++;
      await sleep(16);
    }
    await sleep(600);
    const after = await inkAt(viewer, x + 100, y + 5 * Math.sin(12.5 / 4));
    say(name, start.note < 40 && down.over >= 40 && !gone && after.note >= 40 && after.over === 0, `before ${start.note}, pen down ${down.over}, frames gone ${gone}, after ${after.note} with ${after.over} left over it`);
    x += 220;
  }
  // Erased whole: gone from the PC; undone: back.
  await page.click('[title^="Eraser"]');
  await sleep(250);
  const [ex, ey] = probes[2];
  await mouse('mousePressed', ex - 14, ey - 14);
  for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', ex - 14 + 3.5 * i, ey - 14 + 3.5 * i); await sleep(10); }
  await mouse('mouseReleased', ex + 14, ey + 14);
  await sleep(900);
  const erased = await inkAt(viewer, ex, ey);
  await page.keyboard.press('Control+z');
  await sleep(900);
  const back = await inkAt(viewer, ex, ey);
  say('erase and undo', erased.note < 90 && back.note > 180, `${erased.note}, then ${back.note}`);
  if (arg('shots')) await viewer.screenshot({ path: join(arg('shots'), 'castlive-tools.png') });
  // The page's picture grown stroke by stroke is the one drawn whole.
  const grown = await viewer.screenshot();
  await viewer.reload();
  await viewer.click('#btn-fit');
  await sleep(2500);
  const drawn = await viewer.screenshot();
  const off = await viewer.evaluate(async (two) => {
    const [a, b] = await Promise.all(two.map(async (d) => {
      const im = new Image();
      im.src = `data:image/png;base64,${d}`;
      await im.decode();
      const c = document.createElement('canvas');
      c.width = im.width;
      c.height = im.height;
      const g = c.getContext('2d');
      g.drawImage(im, 0, 0);
      return g.getImageData(0, 80, c.width, c.height - 80).data; // below the controls
    }));
    let n = 0;
    for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 48) n++;
    return n;
  }, [grown, drawn].map((x) => x.toString('base64')));
  say('picture grown as drawn whole', off < 60, `${off} channels differ`);
  await viewer.close();
  if (!(await castMatches('castlive', rust, framed, meta, vp.width * dpr, vp.height * dpr))) process.exitCode = 1;
  // A wide window, filled: a stroke at the foot of the device's screen comes into it.
  const ms2 = meta(await rust('mirrorStart', framed({ port: 38600 + (process.pid % 300) })));
  const wide = await vctx.newPage();
  await wide.setViewportSize({ width: 1280, height: 720 });
  await wide.goto(`http://127.0.0.1:${ms2.port}/?pin=${ms2.pin}`, { timeout: 5000 });
  await sleep(2000);
  await page.click('[title^="Pen"]');
  await mouse('mousePressed', 200, 1060);
  for (let i = 1; i <= 60; i++) { await mouse('mouseMoved', 200 + i * 4, 1060 + (i % 2)); await sleep(12); }
  await sleep(500);
  const inView = await wide.evaluate(() => {
    const c = document.getElementById('live'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 128) n++;
    return n;
  });
  if (arg('shots')) await wide.screenshot({ path: join(arg('shots'), 'castlive-wide.png') });
  await mouse('mouseReleased', 440, 1060);
  say('a wide window follows the pen', inView > 500, `${inView} px of the stroke in view`);
  await wide.goto(`http://127.0.0.1:${ms2.port}/?pin=111111`, { timeout: 5000 });
  await sleep(600);
  const asked = await wide.evaluate(() => [document.getElementById('pin-modal').style.display, document.getElementById('pin-text').textContent]);
  if (arg('shots')) await wide.screenshot({ path: join(arg('shots'), 'castlive-pin.png') });
  await wide.fill('#pin-input', String(ms2.pin));
  await wide.keyboard.press('Enter');
  await sleep(1200);
  const inAgain = await wide.evaluate(() => document.getElementById('status-label').textContent);
  say('a wrong PIN is asked again', asked[0] === 'flex' && /not the PIN/.test(asked[1]) && inAgain === 'Live', inAgain);
  // The device goes: the PC says so.
  await rust('mirrorStop', framed({}));
  await sleep(700);
  const gone = await wide.evaluate(() => document.getElementById('status-label').textContent);
  say('a cast that ended', gone !== 'Live', gone);
  shell.stdin.end();
}
if (ONLY.has('penpin') && process.argv.includes('--native')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(vp.width * dpr), String(vp.height * dpr), '--tick', '120'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), x = Buffer.alloc(4), y = Buffer.alloc(4);
    x.writeUInt32LE(m.length);
    y.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([x, m, y, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const meta = (reply) => JSON.parse(reply.subarray(4, 4 + reply.readUInt32LE(0)).toString());
  const call = async (method, obj) => meta(await rust(method, framed(obj)));
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true, nativeViewport: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
  });
  const savedStroke = () => page.evaluate(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const notes = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').getAll(); q.onsuccess = () => res(q.result); });
    db.close();
    const strokes = notes.flatMap((n) => (n.pages ?? []).flatMap((p) => p.strokes ?? []));
    const s = strokes.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)).pop();
    if (!s) return null;
    if (s.points) return s.points.map((p) => [p.x, p.y]);
    const out = [];
    for (let i = 0; i + 5 < s.pts.length; i += 6) out.push([s.pts[i], s.pts[i + 1]]);
    return out;
  });
  for (const pin of [false, true]) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await page.reload();
    await page.evaluate(() => {
      localStorage.removeItem('opennote_note_views_v1');
      const st = JSON.parse(localStorage.getItem('opennote_settings_v2') || '{}');
      st.stylusOnly = false;
      localStorage.setItem('opennote_settings_v2', JSON.stringify(st));
    });
    await page.reload();
    await page.getByText('Bench note').first().click();
    await page.waitForTimeout(2500);
    await instrument();
    await sleep(1000);
    const cam = async () => (await call('viewportCamera', { keep: true })).camera;
    // The fling (two fingers up 400 px in 100 ms, one lifting first, the other on alone 24 ms).
    const a = [[360, 900], [460, 900]];
    const n = 12;
    let at = a;
    await call('viewportTouch', { touches: a.map(([x, y], i) => [i, 0, x, y]) });
    for (let i = 1; i <= n; i++) {
      at = a.map(([x, y]) => [x, y - (400 * i) / n]);
      await call('viewportTouch', { touches: at.map(([x, y], k) => [k, 1, x, y]) });
      await sleep(8);
    }
    await call('viewportTouch', { touches: [[1, 2, ...at[1]]] });
    for (let i = 1; i <= 3; i++) {
      await call('viewportTouch', { touches: [[0, 1, at[0][0], at[0][1] - (400 / n) * i]] });
      await sleep(8);
    }
    await call('viewportTouch', { touches: [[0, 2, at[0][0], at[0][1] - (400 / n) * 3]] });
    await sleep(60);
    const gliding = (await cam()).moving;
    // The pen lands mid-glide.
    let pushed = null;
    if (pin) {
      pushed = (await call('viewportPen', { down: true })).camera;
      if (pushed) await page.evaluate((r) => window.__opennoteCamera?.(r), pushed);
    }
    const c0 = await cam();
    const T = 240, t0 = await page.evaluate(() => performance.now());
    // How far the page's content lies from the camera (px): at pen-down, the page placed the
    // pinned camera before the pen's events reached it.
    const domErr = () => page.evaluate((c) => {
      const outer = document.querySelector('[data-note-content]'), el = outer.parentElement;
      const r = el.getBoundingClientRect(), o = outer.getBoundingClientRect();
      return [o.left - r.left - el.clientLeft - c.x, o.top - r.top - el.clientTop - c.y, o.width / parseFloat(outer.firstElementChild.style.width) / c.ez - 1].map((v) => +v.toFixed(4));
    }, c0);
    const domAtDown = await domErr();
    const pt = (ms) => [250 + 300 * (ms / T), 600];
    const sample = (ms) => { const [x, y] = pt(ms); return [x, y, 0.4, (t0 + ms) / 1000, 1.2, 0.5]; };
    await page.evaluate(([d, now]) => window.__opennotePencil(0, now, d, []), [sample(0), t0 / 1000]);
    await mouse('mousePressed', ...pt(0), 0.4);
    let last = 0, camMoved = 0, fingerTaken = false;
    for (let ms = 16; ms <= T; ms += 16) {
      await sleep(16);
      const batch = [];
      for (let m = last + 4; m <= ms; m += 4) batch.push(...sample(m));
      await page.evaluate(([d, now]) => window.__opennotePencil(1, now, d, []), [batch, (t0 + ms) / 1000]);
      last = ms;
      await mouse('mouseMoved', ...pt(ms), 0.4);
      const c = await cam();
      camMoved = Math.max(camMoved, Math.abs(c.x - c0.x), Math.abs(c.y - c0.y), Math.abs(c.ez / c0.ez - 1) * 1000);
      if (ms === 96) fingerTaken = (await call('viewportTouch', { touches: [[7, 0, 300, 800]] })).taken[0];
    }
    const [lx, ly] = pt(T);
    await page.evaluate(([d, now]) => window.__opennotePencil(2, now, d, []), [[lx, ly, 0, (t0 + T + 4) / 1000, 1.2, 0.5], (t0 + T + 4) / 1000]);
    await mouse('mouseReleased', lx, ly, 0);
    if (pin) await call('viewportPen', { down: false });
    await call('viewportTouch', { touches: [[7, 3, 300, 800]] });
    await sleep(1500);
    const pts = await savedStroke();
    const layout = (await call('viewportCamera', { keep: true, layout: true })).layout;
    // Where the pen's first and last samples lie on the page, through the camera at pen-down.
    const onPage = ([sx, sy]) => {
      const cx = (sx - layout.view[0] - c0.x) / c0.ez - layout.surface[0], cy = (sy - layout.view[1] - c0.y) / c0.ez - layout.surface[1];
      // Strokes are kept in the note's surface coordinates (the sheets one under the other).
      return [cx, cy];
    };
    const e0 = onPage(pt(0)), e1 = onPage(pt(T));
    let verdict = 'no stroke saved';
    let ok = false;
    if (pts?.length) {
      const ys = pts.map((p) => p[1]);
      const bend = Math.max(...ys) - Math.min(...ys);
      const p0 = pts[0], p1 = pts[pts.length - 1];
      const off0 = Math.hypot(p0[0] - e0[0], p0[1] - e0[1]), off1 = Math.hypot(p1[0] - e1[0], p1[1] - e1[1]);
      ok = bend < 0.05 && off0 < 0.05 && off1 < 0.05 && camMoved < 1e-6 && !fingerTaken && !!pushed;
      verdict = `page's content at pen-down ${Math.hypot(domAtDown[0], domAtDown[1]).toFixed(2)} px off the camera; stroke ${pts.length} points, bent ${bend.toFixed(3)} page px (a straight pen line), start ${off0.toFixed(2)} / end ${off1.toFixed(2)} page px from the pen`;
    }
    console.log(`penpin ${pin ? 'pinned ' : 'as before'}: camera gliding at pen-down ${gliding}, moved under the pen ${camMoved.toFixed(2)} px, camera to the page first ${!!pushed}, a finger landing taken ${fingerTaken}; ${verdict}${pin ? (ok ? '  ok' : '  FAIL') : ''}`);
    if (pin && !ok) process.exitCode = 1;
  }
  shell.stdin.end();
  await page.unroute('**/__rust/*');
}
// --native --only inkerase [--shots <dir>]: ink written and erased as the native canvas shows it
// (the stand-in shell's canvas and Rust camera), at every camera the user reaches: as opened,
// panned, zoomed in, zoomed out, after a fling. In each, on blank paper the canvas shows: a zigzag
// written must appear there and nothing change elsewhere; the whole-stroke eraser across it must
// take it all and nothing else; written again, the precision eraser down its middle must cut a gap
// and keep both sides. Then the same without pauses (each gesture as the last one's answer is
// awaited). The reports of ink vanishing and of an eraser that did nothing (2026-12).
if (ONLY.has('inkerase') && process.argv.includes('--native')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2));
  const W = vp.width * dpr, H = vp.height * dpr;
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(W), String(H), '--tick', '60'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), x = Buffer.alloc(4), y = Buffer.alloc(4);
    x.writeUInt32LE(m.length);
    y.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([x, m, y, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const meta = (reply) => JSON.parse(reply.subarray(4, 4 + reply.readUInt32LE(0)).toString());
  const call = async (method, obj) => meta(await rust(method, framed(obj)));
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true, nativeViewport: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.reload();
  await page.evaluate(() => {
    localStorage.removeItem('opennote_note_views_v1');
    const st = JSON.parse(localStorage.getItem('opennote_settings_v2') || '{}');
    st.stylusOnly = false;
    localStorage.setItem('opennote_settings_v2', JSON.stringify(st));
  });
  await page.reload();
  await page.getByText('Bench note').first().click();
  await page.waitForTimeout(2500);
  await instrument();
  await sleep(1000);
  const shot = async (name) => {
    const s = await rust('canvasSnapshot', framed({}));
    const px = s.subarray(4 + s.readUInt32LE(0));
    if (arg('shots') && name) {
      const cpage = await ctx.newPage();
      const url = await cpage.evaluate(([b64, w, h]) => {
        const bin = atob(b64), arr = new Uint8ClampedArray(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        c.getContext('2d').putImageData(new ImageData(arr, w, h), 0, 0);
        return c.toDataURL();
      }, [Buffer.from(px).toString('base64'), W, H]);
      await cpage.close();
      writeFileSync(join(arg('shots'), `inkerase-${name}.png`), Buffer.from(url.split(',')[1], 'base64'));
    }
    return px;
  };
  const isDark = (px, i) => px[i] < 90 && px[i + 1] < 90 && px[i + 2] < 90;
  // A box in css px [x0, y0, x1, y1]: its dark pixels.
  const darkIn = (px, b) => {
    let k = 0;
    for (let y = Math.round(b[1] * dpr); y < Math.round(b[3] * dpr); y++) for (let x = Math.round(b[0] * dpr); x < Math.round(b[2] * dpr); x++) if (isDark(px, (y * W + x) * 4)) k++;
    return k;
  };
  // Pixels of the note area (below the top bar, above the dock) outside `b` (grown by `pad` css px)
  // whose darkness changed between two pictures.
  const changedOutside = (a, c, b, pad = 14) => {
    let k = 0;
    const [x0, y0, x1, y1] = [(b[0] - pad) * dpr, (b[1] - pad) * dpr, (b[2] + pad) * dpr, (b[3] + pad) * dpr];
    for (let y = 70 * dpr; y < Math.round(dockTop * dpr); y++) for (let x = 0; x < W; x++) {
      if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
      const i = (y * W + x) * 4;
      if (isDark(a, i) !== isDark(c, i)) k++;
    }
    return k;
  };
  // Blank paper the canvas shows for a 200x80 css box above the dock, and `m` css px round it
  // (the eraser's reach): white or its rules only (no ink, no desk), mostly white.
  const dockTop = await page.evaluate(() => document.querySelector('[data-tool-dock]')?.getBoundingClientRect().top ?? innerHeight - 120);
  const blank = (px, m) => {
    const bw = 200, bh = 80;
    for (let y = 90 + m; y + bh + m < dockTop - 10; y += 10) for (let x = 20 + m; x + bw + m < vp.width - 20; x += 20) {
      let ok = true, white = 0, n = 0;
      for (let yy = y - m; ok && yy < y + bh + m; yy += 3) for (let xx = x - m; xx < x + bw + m; xx += 3) {
        const i = (Math.round(yy * dpr) * W + Math.round(xx * dpr)) * 4;
        const isWhite = px[i] > 245 && px[i + 1] > 245 && px[i + 2] > 245;
        // Paper: white, or its light blue rules (the desk is a grey, as blue as it is red).
        if (!isWhite && !(px[i] > 140 && px[i + 2] - px[i] > 20)) { ok = false; break; }
        n++;
        if (isWhite) white++;
      }
      if (ok && white > 0.85 * n) return [x, y, x + bw, y + bh];
    }
    return null;
  };
  // The eraser's size (page px, the default): its reach on screen grows with the zoom.
  const ERASER = 14;
  const tool = async (title) => { await page.click(`[title^="${title}"]`); await sleep(150); };
  const eraserMode = async (label) => {
    await tool('Pen');
    await tool('Eraser');
    await tool('Eraser');
    await page.getByText(label, { exact: true }).click();
    await sleep(150);
    // The popover closed (Escape does not close it): the tool tapped again. Left open, it took the
    // next gesture's first touch.
    if (await page.getByText(label, { exact: true }).isVisible()) await tool('Eraser');
    await sleep(250); // (it fades out)
    if (await page.getByText(label, { exact: true }).isVisible()) throw new Error('inkerase: the eraser popover stayed open');
  };
  const drag = async (pts, gap = 8) => {
    await mouse('mousePressed', ...pts[0]);
    for (const p of pts.slice(1)) {
      await mouse('mouseMoved', ...p);
      await sleep(gap);
    }
    await mouse('mouseReleased', ...pts[pts.length - 1], 0);
  };
  const zigzag = (b) => Array.from({ length: 41 }, (_, i) => [b[0] + 20 + ((b[2] - b[0] - 40) * i) / 40, i % 2 ? b[1] + 15 : b[3] - 15]);
  const across = (b) => Array.from({ length: 30 }, (_, i) => [b[0] + 4 + ((b[2] - b[0] - 8) * i) / 29, (b[1] + b[3]) / 2]);
  const down = (b) => Array.from({ length: 20 }, (_, i) => [(b[0] + b[2]) / 2, b[1] + 2 + ((b[3] - b[1] - 4) * i) / 19]);
  // The Rust camera moved by fingers (the shell's touches), then left to rest.
  const fingersMove = async (from, to, steps = 12, lift = true) => {
    await call('viewportTouch', { touches: from.map(([x, y], i) => [i, 0, x, y]) });
    let at = from;
    for (let s = 1; s <= steps; s++) {
      at = from.map(([x, y], i) => [x + ((to[i][0] - x) * s) / steps, y + ((to[i][1] - y) * s) / steps]);
      await call('viewportTouch', { touches: at.map(([x, y], i) => [i, 1, x, y]) });
      await sleep(lift ? 16 : 8);
    }
    if (lift) await sleep(120);
    await call('viewportTouch', { touches: at.map(([x, y], i) => [i, 2, x, y]) });
  };
  const cameras = [
    ['opened', async () => {}],
    // Two fingers (stylusOnly is off: one finger writes).
    ['panned', () => fingersMove([[350, 700], [450, 700]], [[330, 420], [430, 420]])],
    ['zoomed in', () => fingersMove([[350, 500], [450, 500]], [[250, 500], [550, 500]])],
    ['zoomed out', () => fingersMove([[200, 500], [600, 500]], [[330, 500], [470, 500]])],
    ['flung', () => fingersMove([[350, 800], [450, 800]], [[350, 500], [450, 500]], 6, false)],
  ];
  const settle = () => sleep(1600);
  let fails = 0;
  const verdict = (label, ok, text) => {
    console.log(`inkerase ${label}: ${text}${ok ? '  ok' : '  FAIL'}`);
    if (!ok) fails++;
  };
  for (const [name, move] of cameras) {
    await move();
    await sleep(1500);
    // (A hard fling glides for seconds.)
    for (let was = '', i = 0; i < 20; i++) {
      const now = JSON.stringify((({ x, y, ez }) => [x, y, ez])((await call('viewportCamera', { keep: true })).camera ?? {}));
      if (now === was) break;
      was = now;
      await sleep(500);
    }
    await sleep(500);
    let cam = (await call('viewportCamera', { keep: true })).camera;
    let reach = ERASER * (cam?.ez ?? 1) + 6;
    let p0 = await shot(`${name}-start`);
    let b = blank(p0, reach);
    // No blank paper in view (zoomed in on handwriting): two fingers take the view down the page.
    for (let i = 0; !b && i < 8; i++) {
      await fingersMove([[350, 800], [450, 800]], [[350, 450], [450, 450]]);
      await sleep(1500);
      p0 = await shot();
      b = blank(p0, reach);
    }
    if (!b) {
      verdict(name, false, 'no blank paper in view to write on');
      continue;
    }
    const at = `zoom ${cam?.ez?.toFixed(3)}, box ${b.join(',')}`;
    await tool('Pen');
    await drag(zigzag(b));
    await settle();
    const p1 = await shot(`${name}-written`);
    const written = darkIn(p1, b) - darkIn(p0, b), out1 = changedOutside(p0, p1, b, reach);
    verdict(`${name} written`, written > 300 && out1 < 40, `${at}: ${written} ink pixels where written, ${out1} changed elsewhere`);
    await eraserMode('Whole stroke');
    await drag(across(b));
    await settle();
    const p2 = await shot(`${name}-erased`);
    const left = darkIn(p2, b), out2 = changedOutside(p1, p2, b, reach);
    verdict(`${name} whole-stroke erase`, left < 20 && out2 < 40, `${left} ink pixels left where it was, ${out2} changed elsewhere`);
    await tool('Pen');
    await drag(zigzag(b));
    await settle();
    const p3 = await shot();
    await eraserMode('Precision');
    await drag(down(b));
    await settle();
    const p4 = await shot(`${name}-cut`);
    const cx = (b[0] + b[2]) / 2;
    // The sides beyond the eraser's reach either way.
    const L = [b[0], b[1], cx - reach, b[3]], R = [cx + reach, b[1], b[2], b[3]];
    const mid = darkIn(p4, [cx - 2, b[1], cx + 2, b[3]]), sides = [darkIn(p4, L), darkIn(p4, R)];
    const before = [darkIn(p3, L), darkIn(p3, R)];
    const out4 = changedOutside(p3, p4, b, reach);
    verdict(`${name} precision erase`, darkIn(p3, b) > 300 && mid < 4 && sides[0] > 0.9 * before[0] && sides[1] > 0.9 * before[1] && out4 < 40,
      `${darkIn(p3, b)} ink pixels written, the cut's middle ${mid} left, sides kept ${sides[0]}/${before[0]} and ${sides[1]}/${before[1]}, ${out4} changed elsewhere`);
    // Clean up the halves so the next camera finds paper.
    await eraserMode('Whole stroke');
    await drag(across(b));
    await settle();
  }
  // Without pauses: written, erased, written again, each as the last gesture's answer is awaited.
  {
    await sleep(1500);
    const cam = (await call('viewportCamera', { keep: true })).camera;
    const reach = ERASER * (cam?.ez ?? 1) + 6;
    const p0 = await shot();
    const b = blank(p0, reach);
    if (b) {
      const top = [b[0], b[1], b[2], (b[1] + b[3]) / 2 - 4], bottom = [b[0], (b[1] + b[3]) / 2 + 4, b[2], b[3]];
      await tool('Pen');
      await drag(zigzag(top), 2);
      await eraserMode('Whole stroke');
      await drag(across(top), 2);
      await tool('Pen');
      await drag(zigzag(bottom), 2);
      await settle();
      const p1 = await shot('quick');
      const t = darkIn(p1, top), u = darkIn(p1, bottom), out = changedOutside(p0, p1, b, reach);
      verdict('quick write, erase, write', t < 20 && u > 150 && out < 40, `first zigzag ${t} ink pixels left (erased), second ${u} (kept), ${out} changed elsewhere`);
    } else verdict('quick write, erase, write', false, 'no blank paper in view');
  }
  // What the crash report would say: every eraser gesture erased something (`erase` hits), and
  // every pen lift's live copy waited for its scene (no `live-unsent`).
  const crumbs = await page.evaluate(() => (JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs ?? []).filter((c) => c.kind === 'erase' || c.kind === 'live-unsent' || c.kind === 'canvas-forget'));
  const erases = crumbs.filter((c) => c.kind === 'erase'), idle = erases.filter((c) => !c.hits), unsent = crumbs.filter((c) => c.kind === 'live-unsent');
  verdict('crash log', erases.length >= 10 && !idle.length && !unsent.length, `${erases.length} eraser gestures logged, ${idle.length} that erased nothing; ${unsent.length} lifts without a scene; ${crumbs.filter((c) => c.kind === 'canvas-forget').length} sheets forgotten as far`);
  console.log(`inkerase: ${fails ? `${fails} FAIL` : 'all ok'}`);
  if (fails) process.exitCode = 1;
  shell.stdin.end();
  await page.unroute('**/__rust/*');
}
// --native --only leadend: pen strokes from the shell's samples (window.__opennotePencil), the last
// move pressing (then the shell's lead reaches its newest sample) or not (no lead). When the pen
// lifts, the shell gets the stroke the page saves ("f,id,…": its line, which then ends at the lead,
// or at the line's own end without one), and the stored stroke must end there (Stroke.penEnd), so
// the ink neither pulls back nor moves when the page's copy takes over.
if (ONLY.has('leadend') && process.argv.includes('--native')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const unit = await page.evaluate(() => window.devicePixelRatio || 1); // the mock shell is Android's: device px
  for (const [k, pressing] of [[0, true], [1, false], [2, true]]) {
    await page.evaluate(() => { window.__inkLs = []; });
    const T = 240, t0 = await page.evaluate(() => performance.now());
    const at = (ms) => [260 + 300 * (ms / T), 560 + k * 110 + 40 * Math.sin(ms / 40)];
    const sample = (ms, force) => { const [x, y] = at(ms); return [x, y, force, (t0 + ms) / 1000, 1.2, 0.5]; };
    await page.evaluate(([d, now]) => window.__opennotePencil(0, now, d, []), [sample(0, 0.4), t0 / 1000]);
    await mouse('mousePressed', ...at(0), 0.4);
    let last = 0;
    for (let ms = 16; ms <= T; ms += 16) {
      await sleep(16);
      const batch = [];
      // The last move: pressing to its newest sample, or already off the glass (force 0.01).
      for (let m = last + 4; m <= ms; m += 4) batch.push(...sample(m, ms === T && !pressing ? 0.01 : 0.4));
      await page.evaluate(([d, now]) => window.__opennotePencil(1, now, d, []), [batch, (t0 + ms) / 1000]);
      last = ms;
      await mouse('mouseMoved', ...at(ms), 0.4);
    }
    const [lx, ly] = at(T);
    await page.evaluate(([d, now]) => window.__opennotePencil(2, now, d, []), [[lx + 1.5, ly + 1, 0, (t0 + T + 4) / 1000, 1.2, 0.5], (t0 + T + 4) / 1000]);
    await mouse('mouseReleased', lx + 1.5, ly + 1, 0);
    await sleep(1200);
    const ls = await page.evaluate(() => window.__inkLs);
    const l = (ls[0] ?? '').split(',');
    // The shell's final line ("f"): where it ends against the lead.
    const endGap = l[0] === 'f' && l.length >= 5 ? Math.hypot(+l[l.length - 3] / unit - lx, +l[l.length - 2] / unit - ly) : NaN;
    const told = l[0] === 'f' ? `its line, ending ${endGap.toFixed(2)} px from the lead` : 'nothing';
    // The stored stroke (the newest): it runs on to the lead (penEnd) exactly when the shell keeps it.
    const penEnd = await page.evaluate(async () => {
      const db = await new Promise((res) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); });
      const notes = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').getAll(); q.onsuccess = () => res(q.result); });
      db.close();
      let best = null;
      for (const n of notes) for (const pg of n.pages ?? []) for (const s of pg.strokes ?? []) if (!best || (s.createdAt ?? 0) > (best.createdAt ?? 0)) best = s;
      return !!best?.penEnd;
    });
    // Pressing: the line ends at the lead (the "f" points are rounded to 0.01 view units).
    const ok = ls.length === 1 && l[0] === 'f' && penEnd === pressing && (!pressing || endGap < 0.02);
    if (!ok) process.exitCode = 1;
    console.log(`leadend stroke ${k + 1} (last move ${pressing ? 'pressing' : 'lifting'}): shell got ${ls.length} message(s) (${told}), stored stroke penEnd ${penEnd}: ${ok ? 'ok' : 'WRONG'}`);
  }
}
// --only popups: every menu and popover (the elements kept on the screen, `data-on-screen` in
// onScreen.tsx), opened on phones (portrait, landscape, a small one) and a tablet: each must be
// wholly on the screen. The + button's menu used to hang below the bottom of a phone's screen.
if (ONLY.has('popups')) {
  const screens = [['phone', 360, 780], ['phone-land', 780, 360], ['small', 320, 568], ['tablet', 820, 1180]];
  let bad = 0;
  for (const [name, width, height] of screens) {
    const pctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true });
    const pp = await pctx.newPage();
    pp.on('pageerror', (e) => console.error('page error:', e.message));
    await pp.goto(url);
    await sleep(1500);
    const results = [];
    /** Opens with `open` (skipped when it cannot), checks the popups shown, closes with `close`. */
    const check = async (label, open, close) => {
      try {
        await open();
      } catch {
        results.push(`${label}: -`);
        return;
      }
      await sleep(450);
      const out = await pp.evaluate(() => [...document.querySelectorAll('[data-on-screen]')].filter((e) => e.getClientRects().length).map((e) => {
        const r = e.getBoundingClientRect();
        const off = Math.max(0, -r.left, -r.top, r.right - innerWidth, r.bottom - innerHeight);
        return Math.round(off);
      }));
      const worst = out.length ? Math.max(...out) : null;
      if (worst) bad++;
      results.push(`${label}: ${worst === null ? 'none shown' : worst ? `${worst} px OFF SCREEN` : 'ok'}`);
      await close();
      await sleep(300);
    };
    // Home: reloaded after each (a tap to close a menu can land on a note card and open it).
    const home = async () => { await pp.reload(); await sleep(1500); };
    const tap = (loc) => async () => { await loc.click({ timeout: 2500 }); };
    const twice = (loc) => async () => { await loc.click({ timeout: 2500 }); await sleep(200); await loc.click({ timeout: 2500 }); };
    await check('+ menu', async () => { await pp.locator('button[aria-label="New note"]').dispatchEvent('contextmenu'); }, home);
    await check('sort & filter', tap(pp.locator('button[title="Sort and filter"]').first()), home);
    await check('note menu', tap(pp.locator('button:has(svg.lucide-more-vertical), button:has(svg.lucide-ellipsis-vertical)').last()), home);
    await pp.getByText('Welcome to', { exact: false }).first().click();
    await sleep(2000);
    // Editor: each popover is closed by its own button again. The pen is the tool already: one tap.
    const tools = [['pen', 'Pen (tap again', 1], ['smart pen', 'Smart pen', 2], ['highlighter', 'Highlighter', 2], ['eraser', 'Eraser', 2], ['paper', 'Paper', 1], ['… menu', 'More actions', 1]];
    for (const [label, title, taps] of tools) {
      const btn = pp.locator(`button[title^="${title}"]`).first();
      if (label === 'paper' && !(await btn.count())) {
        // Folded into the "…" menu (narrow top bar): opened from there, closed by reopening the note.
        const more = pp.locator('button[title="More actions"]').first();
        await check('paper (…)', async () => { await more.click({ timeout: 2500 }); await sleep(200); await pp.locator('[data-ui-panel] button', { hasText: 'Paper Template' }).first().click({ timeout: 2500 }); }, async () => {
          await pp.reload();
          await sleep(1500);
          await pp.getByText('Welcome to', { exact: false }).first().click();
          await sleep(2000);
        });
        continue;
      }
      await check(label, taps === 2 ? twice(btn) : tap(btn), tap(btn));
    }
    console.log(`popups ${name.padEnd(10)} ${results.join(' | ')}`);
    await pctx.close();
  }
  console.log(`popups ${bad ? `${bad} OFF SCREEN` : 'all on screen'}`);
}
// --only selbar [--shots <dir>]: the lasso's selection bar (SelectionBar.tsx) on a tablet and a
// phone: at most 320 px wide, wholly on screen, clear of the top bars, the dock and the selection
// (its frame and rotate handle), 12 px above it or below it when there is no room above; hidden
// (no touches) while the note scrolls, back by the selection, at its new place, once it rests.
if (ONLY.has('selbar')) {
  let bad = 0;
  for (const [name, w, h] of [['phone', 390, 844], ['tablet', 1024, 1366]]) {
    await page.setViewportSize({ width: w, height: h });
    // From the note's first page (the view the previous run scrolled to is given back otherwise).
    await page.evaluate(() => localStorage.removeItem('opennote_note_views_v1'));
    await reopen();
    for (let i = 0; i < 3 && !(await page.locator('[data-sheet="0"]').count()); i++) {
      // A phone's card opens from its picture (its title row holds the card's menu).
      const b = await page.getByText('Bench note').first().boundingBox();
      if (b) await page.mouse.click(b.x + b.width / 2, b.y - 150);
      await sleep(2500);
    }
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    const toScreen = async (x, y) => page.evaluate(([x, y]) => {
      const el = document.querySelector('[data-sheet="0"]');
      const r = el.getBoundingClientRect(), k = r.width / el.offsetWidth;
      return [r.left + x * k, r.top + y * k];
    }, [x, y]);
    await page.locator('button[title^="Lasso"]').first().click();
    await sleep(200);
    const loop = [[90, 300], [700, 300], [700, 520], [90, 520], [90, 302]];
    const pts = [];
    for (let i = 0; i < loop.length - 1; i++) for (let t = 0; t < 1; t += 0.1) pts.push([loop[i][0] + (loop[i + 1][0] - loop[i][0]) * t, loop[i][1] + (loop[i + 1][1] - loop[i][1]) * t]);
    const screen = [];
    for (const [x, y] of pts) screen.push(await toScreen(x, y));
    await mouse('mousePressed', screen[0][0], screen[0][1], 0.5);
    for (const [x, y] of screen.slice(1)) { await mouse('mouseMoved', x, y, 0.5); await sleep(8); }
    await mouse('mouseReleased', screen[screen.length - 1][0], screen[screen.length - 1][1], 0);
    await sleep(600);
    const measure = () => page.evaluate(() => {
      const bar = document.querySelector('[data-selection-bar]');
      if (!bar) return null;
      const pill = bar.firstElementChild.getBoundingClientRect();
      const rects = [...document.querySelectorAll('[data-selection-box], [data-selection-rotate]')].map((e) => e.getBoundingClientRect());
      const sel = rects.length ? { l: Math.min(...rects.map((r) => r.left)), t: Math.min(...rects.map((r) => r.top)), r: Math.max(...rects.map((r) => r.right)), b: Math.max(...rects.map((r) => r.bottom)) } : null;
      const obstacles = [...document.querySelectorAll('[data-editor-bar] > *, [data-tool-dock]')].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0);
      const meets = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      return {
        state: bar.dataset.state, opacity: Number(getComputedStyle(bar).opacity), events: getComputedStyle(bar).pointerEvents,
        w: pill.width, h: pill.height, x: pill.left, y: pill.top,
        onScreen: pill.left >= 0 && pill.top >= 0 && pill.right <= innerWidth && pill.bottom <= innerHeight,
        overBars: obstacles.some((o) => meets(pill, o)),
        sel, overSel: sel ? meets(pill, { left: sel.l, top: sel.t, right: sel.r, bottom: sel.b }) : false,
        gap: sel ? (pill.bottom <= sel.t ? sel.t - pill.bottom : pill.top >= sel.b ? pill.top - sel.b : -1) : NaN,
        centred: sel ? Math.abs(pill.left + pill.width / 2 - (sel.l + sel.r) / 2) : NaN,
      };
    });
    const check = (label, m, wantGap = true) => {
      if (!m) { console.log(`selbar ${name} ${label}: no bar`); bad++; return; }
      const fails = [];
      if (m.w > 320) fails.push(`${m.w.toFixed(0)} px wide`);
      if (m.h < 40 || m.h > 44) fails.push(`${m.h.toFixed(0)} px tall`);
      if (!m.onScreen) fails.push('off screen');
      if (m.overBars) fails.push('over the bars');
      if (wantGap && m.overSel) fails.push('over the selection');
      if (wantGap && m.gap >= 0 && Math.abs(m.gap - 12) > 1.5) fails.push(`gap ${m.gap.toFixed(1)}`);
      if (m.state !== 'shown' || m.opacity < 0.99) fails.push(`${m.state} opacity ${m.opacity}`);
      bad += fails.length ? 1 : 0;
      console.log(`selbar ${name} ${label}: ${m.w.toFixed(0)}x${m.h.toFixed(0)} at ${m.x.toFixed(0)},${m.y.toFixed(0)}  gap ${m.gap.toFixed(1)}  off-centre ${m.centred.toFixed(1)}  ${fails.length ? fails.join(', ') : 'ok'}`);
    };
    const m0 = await measure();
    check('placed', m0);
    if (arg('shots')) await page.screenshot({ path: join(arg('shots'), `selbar-${name}.png`) });
    // Scrolling: hidden at once, no touches; back after it rests, by the selection.
    const [cx, cy] = [w / 2, h / 2];
    await page.mouse.move(cx, cy);
    await page.mouse.wheel(0, 160);
    await sleep(40);
    const mid = await measure();
    const hidden = mid && mid.state === 'hidden' && mid.events === 'none';
    if (!hidden) bad++;
    console.log(`selbar ${name} while scrolling: ${mid ? `${mid.state}, opacity ${mid.opacity.toFixed(2)}, pointer-events ${mid.events}` : 'no bar'}  ${hidden ? 'ok' : 'NOT HIDDEN'}`);
    await sleep(600);
    const m1 = await measure();
    check('after the scroll', m1);
    if (m0 && m1 && m0.sel && m1.sel) {
      const followed = Math.abs((m1.y - m0.y) - (m1.sel.t - m0.sel.t)) < 1.5 || m1.gap >= 0;
      console.log(`selbar ${name} moved with the selection: bar ${(m1.y - m0.y).toFixed(1)} px, selection ${(m1.sel.t - m0.sel.t).toFixed(1)} px  ${followed ? 'ok' : 'NO'}`);
      if (!followed) bad++;
    }
    // The selection near the top: the bar goes below it.
    const top = await page.evaluate(() => document.querySelector('[data-selection-box]')?.getBoundingClientRect().top ?? 90);
    await page.mouse.wheel(0, top - 90);
    await sleep(700);
    const m2 = await measure();
    check('selection at the top', m2);
    if (m2 && m2.sel) {
      const below = m2.y >= m2.sel.b;
      console.log(`selbar ${name} flips below: ${below ? 'ok' : 'NO'}`);
      if (!below) bad++;
    }
    if (arg('shots')) await page.screenshot({ path: join(arg('shots'), `selbar-${name}-top.png`) });
    await page.keyboard.press('Escape');
  }
  console.log(`selbar ${bad ? `${bad} problems` : 'all ok'}`);
}

// --only penciltools [--shots <dir>]: the Apple Pencil's gestures as the iOS shell reports them (each
// with what the user chose in the iPad's Settings): the eraser, the last tool, nothing, the palette at
// the tip (on screen at every edge, put away by writing, which still writes), and the hovering tip.
if (ONLY.has('penciltools')) {
  let bad = 0;
  const check = (name, ok, what = '') => { if (!ok) bad++; console.log(`penciltools ${name}: ${what}${ok ? '  ok' : '  FAIL'}`); };
  const width = 1032, height = 1376;
  const pctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true });
  const pp = await pctx.newPage();
  pp.on('pageerror', (e) => { bad++; console.error('page error:', e.message); });
  await pp.goto(url);
  await sleep(1200);
  await pp.getByText('Welcome to', { exact: false }).first().click();
  await sleep(1500);
  const pcdp = await pctx.newCDPSession(pp);
  const tool = () => pp.evaluate(() => document.querySelector('[data-tool-dock] [data-active]')?.title.split(' (')[0].split(':')[0] ?? '');
  const gesture = async (action, x = 500, y = 700, kind = 'squeeze') => {
    await pp.evaluate((d) => window.dispatchEvent(new CustomEvent('opennote:pencil', { detail: d })), { gesture: kind, action, x, y });
    await sleep(250);
  };
  const t0 = await tool();
  await gesture(1, 0, 0, 'tap');
  const t1 = await tool();
  await gesture(1, 0, 0, 'tap');
  const t2 = await tool();
  check('double tap, eraser and back', /Eraser/.test(t1) && t2 === t0, `${t0} > ${t1} > ${t2}`);
  await pp.click('[data-tool-dock] button[title^="Lasso"]');
  await gesture(2);
  const t3 = await tool();
  await gesture(2);
  const t4 = await tool();
  check('last tool', t3 === t0 && /Lasso/.test(t4), `${t3} > ${t4}`);
  await gesture(0);
  await gesture(6);
  check('nothing, and a shortcut (the system runs it)', (await tool()) === t4 && !(await pp.$('[data-pencil-palette]')));
  const box = () => pp.evaluate(() => { const r = document.querySelector('[data-pencil-palette]')?.getBoundingClientRect(); return r && { l: r.left, t: r.top, r: r.right, b: r.bottom }; });
  for (const [name, x, y] of [['middle', 500, 700], ['top left', 5, 5], ['bottom right', width - 5, height - 5]]) {
    await gesture(5, x, y);
    const b = await box();
    const near = b && Math.hypot(Math.max(b.l - x, 0, x - b.r), Math.max(b.t - y, 0, y - b.b));
    check(`palette, tip at the ${name}`, !!b && b.l >= 0 && b.t >= 0 && b.r <= width && b.b <= height && near < 60, b ? `${Math.round(b.l)},${Math.round(b.t)} ${Math.round(b.r - b.l)}x${Math.round(b.b - b.t)}, ${Math.round(near)} px from the tip` : 'none');
    if (arg('shots') && name === 'middle') await pp.screenshot({ path: join(arg('shots'), 'pencil-palette.png') });
    await gesture(5, x, y);
    check(`palette, squeezed again`, !(await box()), 'closed');
  }
  await gesture(5);
  await pp.click('[data-pencil-palette] [aria-label="Colour #DC2626"]');
  await sleep(200);
  check('a colour with the lasso in hand is the pen in it', /Pen/.test(await tool()) && !(await box()), await tool());
  // The tip: over the paper only, gone when the pen touches.
  const pen = (type, x, y, extra = {}) => pcdp.send('Input.dispatchMouseEvent', { type, x, y, pointerType: 'pen', ...extra });
  const tip = () => pp.evaluate(() => { const e = document.querySelector('[data-pencil-tip]'), r = e.getBoundingClientRect(); return { on: Number(getComputedStyle(e).opacity) > 0, x: r.left + r.width / 2, y: r.top + r.height / 2, d: r.width, col: getComputedStyle(e).backgroundColor }; });
  await pen('mouseMoved', 400, 900);
  await pen('mouseMoved', 420, 910);
  await sleep(80);
  const h = await tip();
  check('hovering tip', h.on && Math.abs(h.x - 420) < 0.6 && Math.abs(h.y - 910) < 0.6 && h.col === 'rgb(220, 38, 38)', `${h.on ? 'shown' : 'hidden'} ${h.d.toFixed(1)} px ${h.col} at ${h.x.toFixed(1)},${h.y.toFixed(1)}`);
  const dock = await pp.locator('[data-tool-dock]').boundingBox();
  await pen('mouseMoved', dock.x + 40, dock.y + 20);
  await sleep(60);
  check('no tip over the toolbar', !(await tip()).on);
  // Writing with the palette open: it goes, and the stroke is written.
  const strokes = () => pp.evaluate(() => document.querySelectorAll('[data-ink-key]').length);
  await gesture(5, 420, 1000);
  const n0 = await strokes();
  await pen('mousePressed', 300, 850, { button: 'left', buttons: 1, clickCount: 1, force: 0.4 });
  for (let i = 1; i <= 12; i++) await pen('mouseMoved', 300 + i * 12, 850 + (i % 3) * 6, { button: 'left', buttons: 1, force: 0.4 });
  const during = await tip();
  await pen('mouseReleased', 444, 850, { button: 'left', buttons: 0, clickCount: 1 });
  await sleep(500);
  const n1 = await strokes();
  check('writing puts the palette away and writes', !(await box()) && n1 === n0 + 1 && !during.on, `strokes ${n0} > ${n1}, tip ${during.on ? 'shown' : 'hidden'} while writing`);
  await pctx.close();
  console.log(`penciltools ${bad ? `${bad} problems` : 'all ok'}`);
}

// How the glass moves (--only motion): the dock turning in the hand and gliding to its place, shrinking
// to its circle and back, a slider's knob stretching and wobbling. Every frame is read: no frame may
// jump, and the movement must really pass through the places in between.
if (ONLY.has('motion')) {
  let bad = 0;
  const check = (name, ok, what) => { if (!ok) bad++; console.log(`motion ${name}: ${what}${ok ? '  ok' : '  FAIL'}`); };
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2, hasTouch: true });
  const pp = await ctx.newPage();
  pp.on('pageerror', (e) => { bad++; console.error('page error:', e.message); });
  await pp.goto(url);
  await sleep(1200);
  await pp.getByText('Welcome to', { exact: false }).first().click();
  await sleep(1500);
  // Each frame: the bar's middle, its angle (0 along the bottom, 90 along a side), its length, its
  // first tool's own angle; the finger's place.
  const watch = () => pp.evaluate(() => {
    const seen = (window.__seen = []);
    window.__on = true;
    let f = null;
    window.addEventListener('pointermove', (e) => { f = [e.clientX, e.clientY]; }, true);
    const angle = (e) => { const m = new DOMMatrix(getComputedStyle(e).transform); return (Math.atan2(m.b, m.a) * 180) / Math.PI; };
    const step = () => {
      const d = document.querySelector('[data-tool-dock]'), r = d.getBoundingClientRect(), b = d.querySelector('button:not([data-dock-grabber])');
      const turn = angle(d), up = d.dataset.dockEdge !== 'bottom';
      seen.push({ t: performance.now(), x: r.left + r.width / 2, y: r.top + r.height / 2, a: turn + (up ? 90 : 0), tool: b ? turn + angle(b) : 0, long: Math.max(d.offsetWidth, d.offsetHeight), loose: 'loose' in d.dataset, f });
      if (window.__on) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  const seen = () => pp.evaluate(() => { window.__on = false; return window.__seen; });
  const drag = async (sel, pts, ms, shot) => {
    const b = await pp.locator(sel).first().boundingBox();
    let [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
    await pp.mouse.move(x, y);
    await pp.mouse.down();
    for (const [i, [tx, ty]] of pts.entries()) {
      const n = Math.round(ms / 12);
      for (let k = 1; k <= n; k++) { await pp.mouse.move(x + ((tx - x) * k) / n, y + ((ty - y) * k) / n); await sleep(10); }
      [x, y] = [tx, ty];
      if (arg('shots') && shot && i === 0) await pp.screenshot({ path: join(arg('shots'), `motion-${shot}.png`) });
    }
    await pp.mouse.up();
    await sleep(900);
  };
  const grab = '[data-tool-dock] [aria-label="Shrink the toolbar"]';
  // The most a value changes from one frame to the next, per 16.7 ms.
  const jump = (l, k) => Math.max(0, ...l.slice(1).map((s, i) => Math.abs(s[k] - l[i][k]) / Math.max(1, (s.t - l[i].t) / 16.7)));
  const between = (l, k, a, b) => l.filter((s) => s[k] > Math.min(a, b) + 0.04 * Math.abs(b - a) && s[k] < Math.max(a, b) - 0.04 * Math.abs(b - a)).length;
  for (const [name, pts, to] of [['to the left edge', [[150, 420], [40, 410]], 90], ['along the left edge', [[60, 200], [30, 160]], 90], ['back to the bottom', [[500, 700], [560, 790]], 0]]) {
    await watch();
    const a0 = await pp.evaluate(() => (document.querySelector('[data-tool-dock]').dataset.dockEdge === 'bottom' ? 0 : 90));
    await drag(grab, pts, 260, name.replace(/ /g, '-'));
    const l = await seen(), end = l[l.length - 1], inHand = l.filter((s) => s.loose);
    const turned = a0 === to || between(l, 'a', a0, to) >= 6;
    check(`${name}: it turns`, turned && Math.abs(end.a - to) < 0.5 && jump(l, 'a') < 22, `${between(l, 'a', a0, to)} frames between, ${jump(l, 'a').toFixed(1)}° a frame at most, ends at ${end.a.toFixed(1)}°`);
    check(`${name}: its tools upright`, l.every((s) => Math.abs(s.tool) < 0.6), `${Math.max(...l.map((s) => Math.abs(s.tool))).toFixed(2)}° off at most`);
    const drop = l.findIndex((s, i) => i && l[i - 1].loose && !s.loose), after = l.slice(Math.max(0, drop - 1));
    check(`${name}: it glides to its place`, inHand.length > 8 && drop > 0 && jump(after, 'x') < 75 && jump(after, 'y') < 75, `${inHand.length} frames in the hand, then ${jump(after, 'x').toFixed(0)}, ${jump(after, 'y').toFixed(0)} px a frame at most`);
  }
  for (const [name, sel] of [['shrinks', grab], ['grows', '[data-tool-dock] [title="Show the toolbar"]']]) {
    await watch();
    await pp.click(sel);
    await sleep(900);
    const l = await seen(), a = l[0].long, b = l[l.length - 1].long;
    check(`it ${name}`, Math.abs(a - b) > 200 && between(l, 'long', a, b) >= 5, `${a} -> ${b} px long, ${between(l, 'long', a, b)} frames between`);
  }
  // A slider: the pen's width, in its popover.
  await pp.click('[data-tool-dock] button[title^="Pen"]');
  await sleep(300);
  if (!(await pp.locator('[role="slider"]').count())) await pp.click('[data-tool-dock] button[title^="Pen"]');
  await sleep(500);
  const s = await pp.locator('[role="slider"]').first().boundingBox();
  await pp.evaluate(() => {
    const k = document.querySelector('.slider-knob'), l = (window.__knob = []);
    window.__on = true;
    const step = () => { const m = new DOMMatrix(getComputedStyle(k).transform); l.push([performance.now(), m.e, m.a, m.d]); if (window.__on) requestAnimationFrame(step); };
    step();
  });
  const box = await pp.locator('.slider-knob').first().boundingBox(), y = box.y + box.height / 2;
  let x = box.x + box.width / 2;
  await pp.mouse.move(x, y);
  await pp.mouse.down();
  await sleep(500);
  const mark = () => pp.evaluate(() => window.__knob.length);
  const m0 = await mark(), goal = x < s.x + s.width / 2 ? s.x + s.width - 40 : s.x + 40, from = x;
  for (let k = 1; k <= 14; k++) { await pp.mouse.move((x = from + ((goal - from) * k) / 14), y); await sleep(12); }
  if (arg('shots')) await pp.screenshot({ path: join(arg('shots'), 'motion-slider.png') });
  const m1 = await mark();
  await sleep(900);
  const m2 = await mark();
  await pp.mouse.up();
  await sleep(1000);
  const k = await pp.evaluate(() => { window.__on = false; return window.__knob; });
  const held = k[m0 - 1], part = (a, b) => k.slice(a, b).map((v) => v[2]), swings = (l, about) => l.reduce((n, v, i) => n + (i && (v - about) * (l[i - 1] - about) < 0 ? 1 : 0), 0);
  check('slider: the held knob stretches as it goes', Math.max(...part(m0, m1)) > held[2] + 0.12, `${held[2].toFixed(2)} wide held, ${Math.max(...part(m0, m1)).toFixed(2)} moving`);
  check('slider: it stops without shaking', Math.min(...part(m1, m2)) > held[2] - 0.03 && swings(part(m1, m2).filter((v) => Math.abs(v - held[2]) > 0.003), held[2]) <= 2, `${Math.min(...part(m1, m2)).toFixed(3)} at its narrowest, ${swings(part(m1, m2), held[2])} swings`);
  check('slider: and as it is let go', Math.min(...part(m2)) > 0.97 && swings(part(m2).filter((v) => Math.abs(v - 1) > 0.003), 1) <= 2 && Math.abs(k[k.length - 1][2] - 1) < 0.004, `${Math.min(...part(m2)).toFixed(3)} at its narrowest, ${swings(part(m2), 1)} swings, ends at ${k[k.length - 1][2].toFixed(3)}`);
  console.log(`motion ${bad} problems`);
  await ctx.close();
}
// --only dock [--shots <dir>]: the tool dock (ToolDock.tsx) dragged to each edge and along it, by a
// tool as well as by its grabber (a drag must not also press the tool), shrunk to a circle and opened
// again, its options, and all of it kept over a reload; tablet and phone, always wholly on screen.
if (ONLY.has('dock')) {
  let bad = 0;
  const check = (name, ok, what) => { if (!ok) bad++; console.log(`dock ${name}: ${what}${ok ? '  ok' : '  FAIL'}`); };
  for (const [device, width, height] of [['tablet', 1180, 820], ['phone', 390, 844]]) {
    const pctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true });
    const pp = await pctx.newPage();
    pp.on('pageerror', (e) => { bad++; console.error('page error:', e.message); });
    const open = async () => {
      await pp.goto(url);
      await sleep(1200);
      await pp.getByText('Welcome to', { exact: false }).first().click();
      await sleep(1500);
    };
    await open();
    const state = () => pp.evaluate(() => {
      const d = document.querySelector('[data-tool-dock]'), r = d.getBoundingClientRect();
      const tool = d.querySelector('[data-active]')?.title ?? '';
      return { edge: d.dataset.dockEdge, l: r.left, t: r.top, w: r.width, h: r.height, on: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, tool: tool.split(' (')[0], buttons: d.querySelectorAll('button').length };
    });
    const say = (s) => `${s.edge} ${Math.round(s.w)}x${Math.round(s.h)} at ${Math.round(s.l)},${Math.round(s.t)} ${s.on ? '' : 'OFF SCREEN '}tool ${s.tool}`;
    const shot = async (n) => { if (arg('shots')) await pp.screenshot({ path: join(arg('shots'), `dock-${device}-${n}.png`) }); };
    const dragTo = async (sel, x, y, hold = 0) => {
      const b = await pp.locator(sel).first().boundingBox();
      await pp.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await pp.mouse.down();
      await sleep(hold);
      await pp.mouse.move(x, y, { steps: 8 });
      await pp.mouse.up();
      await sleep(800);
    };
    const s0 = await state();
    check(`${device} at first`, s0.edge === 'bottom' && s0.on && s0.w < (device === 'tablet' ? 560 : width) && Math.abs(s0.l + s0.w / 2 - width / 2) < 2, say(s0));
    await shot('bottom');
    const grab = '[data-tool-dock] [aria-label="Shrink the toolbar"]', eraser = '[data-tool-dock] button[title^="Eraser"]';
    await dragTo(grab, 20, height / 2);
    const s1 = await state();
    check(`${device} to the left edge`, s1.edge === 'left' && s1.on && s1.h > s1.w && s1.l < 30, say(s1));
    await shot('left');
    await dragTo(eraser, s1.l + s1.w / 2 + 12, height * 0.8);
    const s1b = await state();
    check(`${device} a quick swipe along the tools`, s1b.edge === 'left' && Math.abs(s1b.t - s1.t) < 1 && s1b.tool === s0.tool, say(s1b));
    await dragTo(eraser, width - 15, height * 0.45);
    const s1c = await state();
    check(`${device} pulled away by a tool`, s1c.edge === 'right' && s1c.on && s1c.tool === s0.tool, say(s1c));
    await dragTo(grab, 20, height / 2);
    await dragTo(eraser, width - 15, height * 0.45, 450);
    const s2 = await state();
    check(`${device} to the right, held by a tool`, s2.edge === 'right' && s2.on && s2.tool === s0.tool && s2.l + s2.w > width - 30, say(s2));
    await dragTo(grab, width * 0.9, height - 20);
    const s3 = await state();
    check(`${device} to the bottom, at the right`, s3.edge === 'bottom' && s3.on && (device === 'phone' || s3.l + s3.w > width - 80), say(s3));
    await pp.click(eraser);
    await pp.click(grab);
    await sleep(800);
    const s4 = await state();
    check(`${device} shrunk`, s4.on && s4.w < 78 && s4.h < 78 && s4.buttons === 1, say(s4));
    await shot('small');
    await dragTo('[data-tool-dock] [title="Show the toolbar"]', width / 2, height - 25);
    const s4b = await state();
    check(`${device} the circle dragged`, s4b.edge === 'bottom' && s4b.buttons === 1 && Math.abs(s4b.l + s4b.w / 2 - width / 2) < 40, say(s4b));
    await open();
    const s5 = await state();
    check(`${device} after a reload`, s5.edge === 'bottom' && s5.w < 78 && Math.abs(s5.l - s4b.l) < 2, say(s5));
    await pp.click('[data-tool-dock] [title="Show the toolbar"]');
    await sleep(200);
    await pp.click('[title="More tools and toolbar options"]');
    await sleep(350);
    await shot('options');
    const panelOn = () => pp.evaluate(() => { const r = document.querySelector('[data-tool-dock] [data-ui-panel]').getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; });
    const panel = await panelOn();
    check(`${device} options`, panel, panel ? 'on screen' : 'OFF SCREEN');
    await pp.getByText('Favourite colours', { exact: true }).click();
    await pp.locator('[data-tool-dock] [aria-label="Where the toolbar stands"] button', { hasText: 'Left' }).click();
    await sleep(500);
    const s6 = await state();
    check(`${device} colours shown, placed left from the options`, s6.edge === 'left' && s6.on && s6.buttons > s3.buttons, say(s6));
    const moved = await panelOn();
    check(`${device} options once the bar has moved`, moved, moved ? 'on screen' : 'OFF SCREEN');
    await pp.mouse.click(width - 20, 120);
    await sleep(300);
    await shot('colours');
    await pctx.close();
  }
  console.log(`dock ${bad ? `${bad} problems` : 'all ok'}`);
}

// --only header: the editor's top bar and tool dock at many screen widths (phones to desktops): no
// two of the bar's buttons (or the title) may overlap, all must be on the screen, and the dock must
// lie within the screen (a strip that scrolls when the tools do not fit). On a 360 px phone undo and
// redo once slid under other buttons, and in 3.0.1 the dock (about 640 px wide) hung off both sides
// of a phone held upright.
if (ONLY.has('header')) {
  const widths = [[280, 640], [320, 568], [360, 780], [390, 844], [412, 915], [600, 960], [780, 360], [820, 1180], [1024, 768], [1180, 820], [1366, 1024], [1920, 1080]];
  let bad = 0;
  for (const [width, height] of widths) {
    const pctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true });
    const pp = await pctx.newPage();
    pp.on('pageerror', (e) => console.error('page error:', e.message));
    await pp.goto(url);
    await sleep(1500);
    await pp.getByText('Welcome to', { exact: false }).first().click();
    await sleep(1800);
    const out = await pp.evaluate(() => {
      const items = [...document.querySelectorAll('[data-editor-bar] button, [data-editor-bar] input:not([type=file])')].filter((e) => e.getClientRects().length && !e.closest('[data-ui-panel]'));
      const rects = items.map((e) => ({ name: e.getAttribute('aria-label') || e.getAttribute('title')?.split(' (')[0] || e.tagName.toLowerCase(), r: e.getBoundingClientRect() }));
      const overlaps = [];
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i].r, b = rects[j].r;
          const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (w > 1 && h > 1) overlaps.push(`${rects[i].name}/${rects[j].name}`);
        }
      }
      const off = rects.filter(({ r }) => r.left < -0.5 || r.right > innerWidth + 0.5 || r.top < -0.5).map(({ name }) => name);
      const title = rects.find((x) => x.name === 'Note title');
      const dock = document.querySelector('[data-tool-dock]');
      const d = dock?.getBoundingClientRect();
      const strip = dock?.querySelector('.no-scrollbar');
      const dockOff = !d || d.left < -0.5 || d.right > innerWidth + 0.5 || d.bottom > innerHeight + 0.5;
      const small = rects.filter(({ r }) => Math.min(r.width, r.height) < 36 && r.width < 200).map(({ name }) => name);
      return { overlaps, off, small, title: title ? Math.round(title.r.width) : 0, buttons: rects.length, dockW: d ? Math.round(d.width) : 0, dockOff, scrolls: strip ? strip.scrollWidth - strip.clientWidth : 0 };
    });
    const ok = !out.overlaps.length && !out.off.length && !out.dockOff && !out.small.length;
    if (!ok) bad++;
    console.log(`header ${String(width).padStart(4)}x${height}  title ${String(out.title).padStart(3)} px  ${out.buttons} in the bar  dock ${out.dockW} px${out.scrolls > 0 ? ` (scrolls ${out.scrolls} px)` : ''}  ${ok ? 'ok' : `OVERLAP ${out.overlaps.join(' ')} OFF ${out.off.join(' ')}${out.dockOff ? ' DOCK OFF SCREEN' : ''}${out.small.length ? ` SMALL ${out.small.join(' ')}` : ''}`}`);
    await pctx.close();
  }
  console.log(`header ${bad ? `${bad} screens with overlapping or cut buttons` : 'no overlaps at any width'}`);
}
// --only back: the device's back (Android's button / gesture calls window.OpenNoteBack, as
// MainActivity does): each press closes what was opened last, then leaves the note; at home with
// nothing open it answers false (the shell then sends the app to the background). It used to close
// the app from anywhere.
if (ONLY.has('back')) {
  const pctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
  const pp = await pctx.newPage();
  pp.on('pageerror', (e) => console.error('page error:', e.message));
  await pp.goto(url);
  await sleep(1500);
  const back = () => pp.evaluate(() => window.OpenNoteBack());
  const shown = () => pp.evaluate(() => ({
    popups: [...document.querySelectorAll('[data-on-screen]')].filter((e) => e.getClientRects().length).length,
    dialogs: [...document.querySelectorAll('.fixed.inset-0')].filter((e) => e.getClientRects().length).length,
    editor: !!document.querySelector('[data-editor-bar] button[title="More actions"]'),
    depth: window.OpenNoteBackDepth(),
  }));
  const steps = [];
  const step = async (label, expect) => {
    const r = await back();
    await sleep(400);
    const s = await shown();
    const ok = expect(r, s);
    steps.push(`${label}: ${ok ? 'ok' : `WRONG (back ${r}, ${JSON.stringify(s)})`}`);
    return ok;
  };
  let ok = true;
  // Home: the + menu, then nothing.
  await pp.locator('button[aria-label="New note"]').dispatchEvent('contextmenu');
  await sleep(400);
  ok = (await step('+ menu', (r, s) => r && !s.popups)) && ok;
  ok = (await step('home', (r, s) => !r && !s.editor)) && ok;
  // A note: a popover, the export dialog, the pages panel, then the note itself.
  await pp.getByText('Welcome to', { exact: false }).first().click();
  await sleep(2000);
  // Only the note may be registered (a hidden dialog that registered took a back press).
  const depth = (await shown()).depth;
  steps.push(`note open, depth ${depth}: ${depth === 1 ? 'ok' : 'WRONG'}`);
  ok = depth === 1 && ok;
  await pp.locator('button[title="More actions"]').first().click();
  await sleep(300);
  ok = (await step('… menu', (r, s) => r && !s.popups && s.editor)) && ok;
  const exp = pp.locator('button[title="Export"]');
  if (await exp.count()) await exp.first().click();
  else { await pp.locator('button[title="More actions"]').first().click(); await sleep(200); await pp.locator('[data-ui-panel] button', { hasText: 'Export…' }).first().click(); }
  await sleep(400);
  ok = (await step('export dialog', (r, s) => r && !s.dialogs && s.editor)) && ok;
  await pp.locator('button[title="Pages"]:visible').first().click();
  await sleep(400);
  ok = (await step('pages panel', (r, s) => r && s.editor)) && ok;
  ok = (await step('note', (r, s) => r && !s.editor)) && ok;
  await sleep(800);
  ok = (await step('home again', (r, s) => !r && s.depth === 0)) && ok;
  console.log(`back   ${steps.join(' | ')}`);
  console.log(`back   ${ok ? 'every press went back one step' : 'WRONG'}`);
  await pctx.close();
}
// --only cutout: a camera cutout as Android's shell reports it (window.OpenNoteCutout, its outline):
// the app keeps no band free for it (it used to keep the status bar's height across the whole
// top, or a side held sideways), and no control of the marked parts (data-cutout-clear:
// services/cutout.ts) may be under it. Phones held upright with a waterdrop notch or a corner
// hole, and sideways with the notch at the left; library, sidebar and editor.
if (ONLY.has('cutout')) {
  const cases = [
    ['notch', 360, 800, [[165, 0, 195, 26]]],
    ['wide', 360, 800, [[132, 0, 228, 48]]],
    ['hole', 360, 800, [[14, 10, 34, 30]]],
    ['sideways', 800, 360, [[0, 165, 26, 195]]],
  ];
  let bad = 0;
  for (const [name, width, height, cuts] of cases) {
    const pctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true });
    const pp = await pctx.newPage();
    pp.on('pageerror', (e) => console.error('page error:', e.message));
    await pp.addInitScript((c) => { window.OpenNoteCutout = c; }, cuts);
    await pp.goto(url);
    await sleep(1800);
    const check = (label) => pp.evaluate(([label, cuts]) => {
      const C = 'button, input, textarea, select, a, [role="button"], [data-cutout-item]';
      const els = [...document.querySelectorAll('[data-cutout-clear]')].flatMap((r) => [...(r.matches(C) ? [r] : []), ...r.querySelectorAll(C)]);
      const hit = els.filter((e) => {
        // Its content (a row of a list keeps its box and pads its content past the cutout).
        const b = e.getBoundingClientRect(), cs = getComputedStyle(e);
        const r = { left: b.left + parseFloat(cs.paddingLeft), right: b.right - parseFloat(cs.paddingRight), top: b.top, bottom: b.bottom, width: b.width, height: b.height };
        if (!r.width || !r.height || getComputedStyle(e).visibility === 'hidden') return false;
        return cuts.some(([l, t, rr, b]) => r.left < rr && r.right > l && r.top < b && r.bottom > t);
      }).map((e) => e.getAttribute('title') || e.getAttribute('aria-label') || e.textContent.trim().slice(0, 14) || e.tagName);
      // Nor may a control moved aside land on another.
      const shown = els.filter((e) => { const r = e.getBoundingClientRect(); return r.width && r.height && !e.closest('[data-on-screen]'); });
      const overlaps = [];
      for (let i = 0; i < shown.length; i++) for (let j = i + 1; j < shown.length; j++) {
        const a = shown[i], b = shown[j];
        // In the same bar (a sidebar slid over the library is over its header, not overlapping it).
        if (a.contains(b) || b.contains(a) || a.closest('[data-cutout-clear]') !== b.closest('[data-cutout-clear]')) continue;
        const p = a.getBoundingClientRect(), q = b.getBoundingClientRect();
        if (Math.min(p.right, q.right) - Math.max(p.left, q.left) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 1) overlaps.push(`${a.getAttribute('title') || a.tagName}/${b.getAttribute('title') || b.tagName}`);
      }
      if (overlaps.length) hit.push(`OVERLAP ${overlaps.slice(0, 4).join(' ')}`);
      // Nor be pushed off the screen.
      const off = shown.filter((e) => { const r = e.getBoundingClientRect(); return r.left < -0.5 || r.right > innerWidth + 0.5; });
      if (off.length) hit.push(`OFF SCREEN ${off.map((e) => e.getAttribute('title') || e.tagName).join(' ')}`);
      const bar = document.querySelector('header');
      const top = bar ? Math.round(bar.getBoundingClientRect().top + parseFloat(getComputedStyle(bar).paddingTop)) : null;
      return `${label}: ${hit.length ? `UNDER THE CUTOUT ${hit.join(', ')}` : 'clear'} (bar content from y ${top})`;
    }, [label, cuts]);
    const results = [await check('library')];
    if (arg('shots')) await pp.screenshot({ path: join(arg('shots'), `cutout-${name}-library.png`) });
    const logo = pp.locator('button[aria-expanded]').first();
    await logo.click();
    await sleep(600);
    results.push(await check('sidebar'));
    await logo.click();
    await sleep(400);
    await pp.getByText('Welcome to', { exact: false }).first().click();
    await sleep(2200);
    results.push(await check('editor'));
    if (arg('shots')) await pp.screenshot({ path: join(arg('shots'), `cutout-${name}-editor.png`) });
    await pp.locator('button[title="Pages"]:visible').first().click();
    await sleep(800);
    results.push(await check('pages panel'));
    // Expected: beside a 96 px notch on a 360 px phone there is no room for undo and redo (the
    // editor's bar goes down past the notch's own depth, the last resort); the library's logo sits
    // in a square of its own beside the title, so a hole over it leaves it there (still tappable).
    const expected = (r) => (name === 'wide' && /^(editor|pages panel):/.test(r) && !/UNDER/.test(r)) || (name === 'hole' && /^(library|sidebar): UNDER THE CUTOUT (Show|Hide) the sidebar \(/.test(r));
    bad += results.filter((r) => !expected(r) && (/UNDER/.test(r) || !/from y 0\)/.test(r))).length;
    console.log(`cutout ${name.padEnd(9)} ${results.join(' | ')}`);
    await pctx.close();
  }
  console.log(`cutout ${bad ? `${bad} WRONG` : 'no control under a cutout, no band kept free'}`);
}
// --only penhold: the pen's hold-to-snap. A line pressed firmly and held still 0.6 s must stay
// handwriting (resting the pen at the end of a stroke straightened fraction bars); held 1.2 s it
// snaps, at the handwriting's own width (Stroke.width x 1.4 = its median drawn width).
if (ONLY.has('penhold')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const penWidth = 2; // the default pen (Editor.tsx); pressed at 0.9 its ink is drawn 1.26x as wide
  for (const [k, hold] of [[0, 600], [1, 1200]]) {
    const y = 560 + k * 80;
    await mouse('mousePressed', 250, y, 0.9);
    for (let i = 1; i <= 30; i++) { await mouse('mouseMoved', 250 + i * 8, y + (i % 2) * 0.4, 0.9); await sleep(8); }
    await sleep(hold);
    await mouse('mouseReleased', 490, y, 0);
    await sleep(900);
    const st = await page.evaluate(async () => {
      const db = await new Promise((res) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); });
      const notes = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').getAll(); q.onsuccess = () => res(q.result); });
      db.close();
      let best = null;
      for (const n of notes) for (const pg of n.pages ?? []) for (const s of pg.strokes ?? []) if (!best || (s.createdAt ?? 0) > (best.createdAt ?? 0)) best = s;
      return best && { isShape: !!best.isShape, kind: best.shapeKind ?? null, width: best.width };
    });
    const ok = hold < 1000 ? !st?.isShape : st?.isShape && st.kind === 'line';
    console.log(`penhold held ${hold} ms: ${st?.isShape ? `snapped (${st.kind}), width ${st.width.toFixed(2)} = ${(st.width / penWidth).toFixed(2)} x the pen's` : 'handwriting'}: ${ok ? 'ok' : 'WRONG'}`);
  }
}
// --only palmtap: the hand resting to write is no two-finger tap (undo). Two of its contacts as an
// iPad reported them (wide, taken back by the system within 30 ms; or two that end) leave the last
// stroke; two fingertips undo it.
if (ONLY.has('palmtap')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const count = () => page.evaluate(async () => {
    const db = await new Promise((res) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); });
    const notes = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').getAll(); q.onsuccess = () => res(q.result); });
    db.close();
    return Math.max(...notes.map((n) => (n.pages ?? []).reduce((a, pg) => a + (pg.strokes?.length ?? 0), 0)));
  });
  await mouse('mousePressed', 250, 560, 0.6);
  for (let i = 1; i <= 30; i++) { await mouse('mouseMoved', 250 + i * 8, 560 + (i % 5), 0.6); await sleep(8); }
  await mouse('mouseReleased', 490, 564, 0);
  await sleep(1200);
  const wrote = await count();
  const tap = async (radii, end) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: radii.map((r, id) => ({ x: 420 + id * 110, y: 700 + id * 60, id, radiusX: r, radiusY: r })) });
    await sleep(20);
    await touch(end, []);
    await sleep(1200);
    return count();
  };
  for (const [name, radii, end, left] of [
    ['palm taken back', [83, 73], 'touchCancel', 0],
    ['small contacts taken back', [21, 31], 'touchCancel', 0],
    ['palm and its edge', [63, 42], 'touchEnd', 0],
    ['two fingertips', [21, 21], 'touchEnd', -1],
  ]) {
    const n = await tap(radii, end);
    const ok = n === wrote + left;
    console.log(`palmtap ${name}: ${wrote} -> ${n} strokes: ${ok ? '  ok' : 'FAIL'}`);
    if (!ok) process.exitCode = 1;
  }
}
// --only endhandles: a handwritten stroke tapped with the lasso shows a handle at each end; dragging
// the last one moves that end (the stored stroke's drawn end lands where the handle was dropped)
// while the first end stays.
if (ONLY.has('endhandles')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  // A fresh stroke with the pen, then the lasso's tap on it.
  await page.locator('button[title^="Pen"]').first().click();
  await sleep(300);
  if (await page.getByText('Pen type').first().isVisible().catch(() => false)) { await page.locator('button[title^="Pen"]').first().click(); await sleep(300); }
  await mouse('mousePressed', 250, 560, 0.5);
  for (let i = 1; i <= 30; i++) { await mouse('mouseMoved', 250 + i * 5, 560 + Math.sin(i / 5) * 6, 0.5); await sleep(8); }
  await mouse('mouseReleased', 400, 560 + Math.sin(6) * 6, 0);
  await sleep(800);
  await page.locator('button[title^="Lasso"]').first().click();
  await sleep(300);
  await mouse('mousePressed', 325, 560 + Math.sin(15 / 5) * 6, 0.5);
  await mouse('mouseReleased', 325, 560 + Math.sin(15 / 5) * 6, 0);
  await sleep(600);
  const ends = await page.evaluate(() => [...document.querySelectorAll('[data-shape-handle="end"]')].map((e) => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }));
  console.log(`endhandles shown: ${ends.length} at ${JSON.stringify(ends.map((p) => p.map(Math.round)))}`);
  if (ends.length === 2) {
    const [, b] = ends;
    const to = [b[0] + 40, b[1] + 60];
    await page.mouse.move(b[0], b[1]);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) { await page.mouse.move(b[0] + (to[0] - b[0]) * i / 10, b[1] + (to[1] - b[1]) * i / 10); await sleep(16); }
    await page.mouse.up();
    await sleep(800);
    const after = await page.evaluate(() => [...document.querySelectorAll('[data-shape-handle="end"]')].map((e) => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }));
    const d = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]).toFixed(2);
    console.log(`endhandles after the drag: first end moved ${after[0] ? d(after[0], ends[0]) : '?'} px, last end ${after[1] ? d(after[1], to) : '?'} px from where it was dropped`);
  }
}
// --only shapetap [--shots <dir>]: shapes drawn with the Draw tool, tapped with it (the pen) or with a
// finger (which only taps: "Only the pencil draws") while the pen tool is chosen, show their handles:
// a line its two ends, a circle its centre and four points, a closed curve the point where it closes.
// Each dragged: the line's other end stays, the circle stays a circle about its centre, the closing
// point follows; a tap beside every shape lets go, and no tap draws anything.
if (ONLY.has('shapetap')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const tool = async (t) => { await page.locator(`button[title^="${t}"]`).first().click(); await sleep(250); };
  const mode = async (label) => {
    const b = page.locator(`button[title="${label}"]`).first();
    for (let i = 0; i < 3 && !(await b.isVisible().catch(() => false)); i++) await tool('Smart pen');
    await b.click();
    await sleep(150);
    for (let i = 0; i < 3 && (await b.isVisible().catch(() => false)); i++) await tool('Smart pen');
  };
  const draw = async (pts) => {
    await mouse('mousePressed', ...pts[0], 0.5);
    for (const q of pts.slice(1)) { await mouse('mouseMoved', ...q, 0.5); await sleep(8); }
    await mouse('mouseReleased', ...pts[pts.length - 1], 0);
    await sleep(500);
  };
  const line = (a, b, n = 20) => Array.from({ length: n + 1 }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n]);
  const handles = () => page.evaluate(() => [...document.querySelectorAll('[data-shape-handle]')].map((e) => {
    const r = e.getBoundingClientRect();
    return { role: e.dataset.shapeHandle, x: r.left + r.width / 2, y: r.top + r.height / 2, closes: !!e.querySelector('[title="Where the shape closes"]') };
  }));
  const frame = () => page.evaluate(() => document.querySelectorAll('[data-resize], [data-selection-rotate]').length);
  const count = async () => { await sleep(1200); return page.evaluate(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').getAll(); q.onsuccess = () => res(q.result); });
    db.close();
    return Math.max(...all.map((n) => n.pages.reduce((k, p) => k + (p.strokes?.length ?? 0), 0)));
  }); };
  const penTap = async (x, y) => { await mouse('mousePressed', x, y, 0.5); await sleep(40); await mouse('mouseReleased', x, y, 0); await sleep(500); };
  const fingerTap = async (x, y) => {
    await sleep(700); // the pen has just written: the hand's touches tap nothing yet
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1, radiusX: 12, radiusY: 12 }] });
    await sleep(40);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(500);
  };
  const dragTo = async (h, to) => {
    await page.mouse.move(h.x, h.y);
    await page.mouse.down();
    for (const q of line([h.x, h.y], to, 10)) { await page.mouse.move(...q); await sleep(16); }
    await page.mouse.up();
    await sleep(500);
    return handles();
  };
  const far = (a, b) => Math.hypot(a.x - (b.x ?? b[0]), a.y - (b.y ?? b[1]));
  const say = (what, ok) => { console.log(`shapetap ${what}  ${ok ? 'ok' : 'FAIL'}`); if (!ok) process.exitCode = 1; };
  const shotDir = arg('shots', '');
  const shot = (n) => (shotDir ? page.screenshot({ path: `${shotDir}/shapetap-${n}.png` }) : null);
  await mode('Line');
  await draw(line([180, 330], [430, 405]));
  await mode('Ellipse');
  await draw(line([330, 560], [410, 640]));
  await mode('Curve');
  await draw(Array.from({ length: 61 }, (_, i) => [600 + (70 + 14 * Math.cos((i / 60) * Math.PI * 4)) * Math.cos((i / 60) * Math.PI * 2), 520 + 80 * Math.sin((i / 60) * Math.PI * 2)]));
  const drawn = await count();
  for (const [who, tap] of [['pen', penTap], ['finger', fingerTap]]) {
    if (who === 'finger') await tool('Pen');
    await tap(305, 367.5);
    let h = await handles();
    await shot(`${who}-line`);
    say(`${who} on a line: ${h.map((x) => x.role).join(' ')}, frame parts ${await frame()}`, h.length === 2 && (await frame()) === 0);
    if (h.length === 2) {
      const to = who === 'pen' ? [470, 450] : [430, 405];
      const a = await dragTo(h[1], to);
      say(`${who} line's end dragged: ${far(a[1], to).toFixed(1)} px from the drop, the other end moved ${far(a[0], h[0]).toFixed(1)}`, a.length === 2 && far(a[1], to) < 8 && far(a[0], h[0]) < 0.6);
    }
    await tap(120, 800);
    say(`${who} beside: ${(await handles()).length} handles`, !(await handles()).length);
    // The circle: its right point, drag it out and off its own axis; then its top one back.
    const r0 = who === 'pen' ? 80 : 110;
    await tap(330 + r0 * Math.SQRT1_2, 560 + r0 * Math.SQRT1_2);
    h = await handles();
    await shot(`${who}-circle`);
    say(`${who} on a circle: ${h.map((x) => x.role).join(' ')}, frame parts ${await frame()}`, h.length === 5 && h[0].role === 'center' && (await frame()) === 0);
    if (h.length === 5) {
      const r1 = who === 'pen' ? 110 : 95, at = [330 + r1 * Math.cos(0.4), 560 - r1 * Math.sin(0.4)];
      const a = await dragTo(h[who === 'pen' ? 1 : 3], at);
      const rs = a.slice(1).map((q) => far(q, a[0]));
      say(`${who} circle's point dragged: radii ${rs.map((r) => r.toFixed(1)).join(' ')} for ${r1}, centre moved ${far(a[0], h[0]).toFixed(1)}`, a.length === 5 && rs.every((r) => Math.abs(r - r1) < 6 && Math.abs(r - rs[0]) < 0.6) && far(a[0], h[0]) < 0.6);
    }
    await tap(120, 800);
    await tap(600, 440);
    h = await handles();
    await shot(`${who}-closed`);
    const c = h.find((x) => x.closes);
    say(`${who} on a closed curve: ${h.length} handles, the closing point ${c ? `at ${Math.round(c.x)},${Math.round(c.y)}` : 'missing'}`, !!c);
    if (c) {
      const to = [c.x + (who === 'pen' ? 40 : -40), c.y];
      const a = (await dragTo(c, to)).find((x) => x.closes);
      say(`${who} closing point dragged: ${a ? far(a, to).toFixed(1) : '?'} px from the drop`, !!a && far(a, to) < 8);
    }
    await tap(120, 800);
  }
  const left = await count();
  say(`strokes ${drawn} -> ${left}`, left === drawn);
}
// --native --only grips [--shots <dir>]: fingers on a selected line, a selection and the ruler, given
// to the page and to the Rust camera alike, as the shells do: what a finger drags moves and the note
// does not, a finger on the note takes over (what was dragged goes back), and while the note is
// moved nothing on the way is picked up.
if (ONLY.has('grips')) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  buildShell();
  const vp = page.viewportSize(), dpr = Number(arg('dpr', 2)), shotDir = arg('shots', '');
  const shell = spawn(join(root, 'target/release/opennote_native_cli'), ['--serve', String(vp.width * dpr), String(vp.height * dpr), '--tick', '60'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = Buffer.alloc(0);
  const waiting = [];
  shell.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const n = buf.readUInt32LE(0);
      waiting.shift()(buf.subarray(4, 4 + n));
      buf = buf.subarray(4 + n);
    }
  });
  const rust = (method, req) => new Promise((res) => {
    waiting.push(res);
    const m = Buffer.from(method), a = Buffer.alloc(4), b = Buffer.alloc(4);
    a.writeUInt32LE(m.length);
    b.writeUInt32LE(req.length);
    shell.stdin.write(Buffer.concat([a, m, b, req]));
  });
  const framed = (obj) => { const m = Buffer.from(JSON.stringify(obj)), h = Buffer.alloc(4); h.writeUInt32LE(m.length); return Buffer.concat([h, m]); };
  const call = async (method, obj = {}) => { const r = await rust(method, framed(obj)); return JSON.parse(r.subarray(4, 4 + r.readUInt32LE(0)).toString()); };
  await page.route('**/__rust/*', async (route) => route.fulfill({
    status: 200, contentType: 'application/octet-stream',
    body: await rust(route.request().url().split('/__rust/')[1], route.request().postDataBuffer() ?? Buffer.alloc(0)),
  }));
  await page.addInitScript(() => {
    window.OpenNoteNative = { platform: 'ios', version: 'bench', nativeCanvas: true, nativeViewport: true };
    window.webkit = { messageHandlers: { opennote: { postMessage: async (m) => (m.cmd === 'pendingFiles' ? { files: [] } : {}) } } };
  });
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.evaluate((c) => window.__opennoteCamera(c), await call('viewportCamera', { keep: true }));
  let pumping = true;
  const pump = (async () => { while (pumping) { const c = await call('viewportPoll'); if (c) await page.evaluate((r) => window.__opennoteCamera(r), c).catch(() => {}); await sleep(8); } })();
  const say = (what, ok) => { console.log(`grips ${what}  ${ok ? 'ok' : 'FAIL'}`); if (!ok) process.exitCode = 1; };
  const shot = (n) => (shotDir ? page.screenshot({ path: `${shotDir}/grips-${n}.png` }) : null);
  const press = async (t) => { await page.locator(`button[title^="${t}"]`).first().click(); await sleep(300); };

  // The fingers down now, to both. The camera hears of each first, as in the shells.
  const down = new Map();
  const tell = async (type, phase, ids) => {
    await call('viewportTouch', { touches: ids.map((id) => [id, phase, ...down.get(id)]) });
    if (type === 'touchEnd') ids.forEach((id) => down.delete(id));
    await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [...down].map(([id, [x, y]]) => ({ x, y, id, radiusX: 12, radiusY: 12 })) });
  };
  const land = async (id, at) => { down.set(id, at); await tell('touchStart', 0, [id]); };
  /** Fingers by so much, together, over n events. */
  const go = async (by, n = 12) => {
    const from = new Map(down);
    for (let i = 1; i <= n; i++) {
      const ids = Object.keys(by).map(Number);
      for (const id of ids) down.set(id, [from.get(id)[0] + (by[id][0] * i) / n, from.get(id)[1] + (by[id][1] * i) / n]);
      await tell('touchMove', 1, ids);
      await sleep(16);
    }
  };
  const lift = async (wait = 900) => { await tell('touchEnd', 2, [...down.keys()]); await sleep(wait); };
  const cam = async () => { const { camera: c } = await call('viewportCamera', { keep: true }); return { x: c.x, y: c.y, ez: c.ez }; };
  const handles = () => page.evaluate(() => [...document.querySelectorAll('[data-shape-handle]')].map((e) => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }));
  const ruler = () => page.evaluate(() => { const r = document.querySelector('[data-ruler-middle]').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  /** Where a point of the screen is on the note, by the Rust camera. */
  const onNote = ([x, y], c) => [(x - c.x) / c.ez, (y - c.y) / c.ez];
  const off = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const still = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.ez - b.ez) * 500);

  // A straight line along the ruler, then taken up by the pen held on it.
  await press('Pen');
  for (let i = 0; i < 2 && (await page.locator('.glass-panel').first().isVisible().catch(() => false)); i++) await press('Pen');
  await press('Ruler');
  const [rx, ry] = await ruler();
  const pen = async (pts, wait = 8) => {
    await mouse('mousePressed', ...pts[0], 0.5);
    for (const q of pts.slice(1)) { await mouse('mouseMoved', ...q, 0.5); await sleep(wait); }
    await mouse('mouseReleased', ...pts[pts.length - 1], 0);
  };
  const edge = ry - 54;
  await pen(Array.from({ length: 21 }, (_, i) => [rx - 160 + 16 * i, edge - 6]));
  await sleep(900);

  // The ruler: held by one finger; a finger on the note moves the note alone and the ruler goes back.
  {
    const c0 = await cam(), r0 = await ruler();
    await land(1, [rx - 220, ry]);
    await go({ 1: [40, 60] });
    const r1 = await ruler(), c1 = await cam();
    say(`ruler held: it moved ${off(r1, r0).toFixed(0)} px, the note ${still(c1, c0).toFixed(2)}`, off(r1, r0) > 60 && still(c1, c0) < 0.01);
    await land(2, [rx, ry + 300]);
    await go({ 1: [10, 10], 2: [0, -120] });
    const r2 = await ruler(), c2 = await cam();
    await lift();
    say(`then a finger on the note: the ruler ${off(r2, r0).toFixed(2)} px from its place, the note ${(c2.y - c0.y).toFixed(0)} px, its zoom ${(c2.ez / c0.ez).toFixed(4)}`, off(r2, r0) < 0.6 && c2.y - c0.y < -95 && Math.abs(c2.ez / c0.ez - 1) < 1e-6);
  }
  // The note on the move: a finger landing on the ruler is the note's.
  {
    const r0 = await ruler(), c0 = await cam();
    await land(1, [rx, ry + 300]);
    await go({ 1: [0, 60] });
    await land(2, [rx + 40, ry]);
    await go({ 1: [0, 80], 2: [0, 80] });
    const r1 = await ruler(), c1 = await cam();
    await lift();
    say(`the note on the move, a finger on the ruler: the ruler ${off(r1, r0).toFixed(2)} px, the note ${(c1.y - c0.y).toFixed(0)}`, off(r1, r0) < 0.01 && c1.y - c0.y > 110);
    // Both at once, spread over the ruler: the note is zoomed.
    const c2 = await cam();
    await land(1, [rx - 40, ry]);
    await land(2, [rx + 40, ry + 200]);
    await go({ 1: [-60, -100], 2: [60, 100] }, 20);
    const c3 = await cam(), r3 = await ruler();
    await lift();
    say(`a pinch with a finger on the ruler: zoom ${(c3.ez / c2.ez).toFixed(2)}, the ruler ${off(r3, r0).toFixed(2)} px`, c3.ez / c2.ez > 1.5 && off(r3, r0) < 0.6);
    await land(1, [rx - 160, ry + 100]);
    await land(2, [rx + 160, ry + 300]);
    await go({ 1: [100, 60], 2: [-100, -60] }, 20);
    await lift(1200);
  }
  await press('Put the ruler');
  await page.evaluate(() => document.querySelector('button[title*="idth"]')?.click());
  await sleep(700);

  // The line, picked up again wherever it is now.
  const stored = async () => { await sleep(1300); return page.evaluate(async () => {
    const db = await new Promise((res) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); });
    const notes = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').getAll(); q.onsuccess = () => res(q.result); });
    db.close();
    const st = notes.find((x) => x.title === 'Bench note').pages.flatMap((pg) => pg.strokes ?? []).find((q) => q.isShape);
    return st.pts ? Array.from({ length: st.pts.length / 6 }, (_, i) => [st.pts[i * 6], st.pts[i * 6 + 1]]) : st.points.map((q) => [q.x, q.y]);
  }); };
  const { layout } = await call('viewportCamera', { keep: true, layout: true });
  const drawnAt = ([x, y], c) => [layout.view[0] + c.x + (layout.surface[0] + x) * c.ez, layout.view[1] + c.y + (layout.surface[1] + y) * c.ez];
  const pick = async () => {
    const [a, b] = await stored(), c = await cam(), p = drawnAt([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], c);
    await mouse('mousePressed', ...p, 0.5);
    await sleep(700);
    await mouse('mouseReleased', ...p, 0);
    await sleep(500);
    return { line: [a, b], at: await handles() };
  };
  /** How far the handles are from the line's ends as the camera shows them. */
  const astray = async (line) => { const c = await cam(), h = await handles(); return h.length ? Math.max(...h.map((q, i) => off(q, drawnAt(line[i], c)))) : NaN; };
  {
    const { line, at } = await pick();
    say(`the line picked up: ${at.length} handles, ${(await astray(line)).toFixed(2)} px off its ends`, at.length === 2 && (await astray(line)) < 0.8);
    await shot('line');
    // An end dragged: the note still, the end where the finger went.
    let c0 = await cam();
    await land(1, at[1]);
    await go({ 1: [50, 90] });
    const c1 = await cam(), h1 = await handles();
    await lift();
    const after = await stored();
    say(`its end dragged: the end ${off(h1[1], at[1]).toFixed(0)} px, the other ${off(h1[0], at[0]).toFixed(2)}, the note ${still(c1, c0).toFixed(2)}`, off(h1[1], at[1]) > 90 && off(h1[0], at[0]) < 0.6 && still(c1, c0) < 0.01 && off(after[1], line[1]) > 60 && off(after[0], line[0]) < 0.01);
    // Dragged again, then a finger on the note: the drag given up, the note moves, the line as it was.
    const h2 = await handles();
    c0 = await cam();
    await land(1, h2[1]);
    await go({ 1: [-60, 40] });
    await land(2, [h2[0][0] + 40, h2[0][1] + 260]);
    await go({ 1: [-10, 10], 2: [0, -110] });
    const c2 = await cam();
    await shot('taken-over');
    await lift();
    const same = await stored();
    say(`then a finger on the note: the line ${Math.max(off(same[0], after[0]), off(same[1], after[1])).toFixed(3)} px off, the note ${(c2.y - c0.y).toFixed(0)}, its zoom ${(c2.ez / c0.ez).toFixed(4)}`, off(same[0], after[0]) + off(same[1], after[1]) < 1e-6 && c2.y - c0.y < -90 && Math.abs(c2.ez / c0.ez - 1) < 1e-6);
  }
  {
    // The note on the move with the line selected, a finger landing on an end: the note's.
    const { line, at } = await pick(), c0 = await cam();
    await land(1, [at[0][0] + 60, at[0][1] + 240]);
    await go({ 1: [0, 50] });
    const mid = await cam(), end = drawnAt(line[1], mid);
    await land(2, end);
    await go({ 1: [0, 70], 2: [0, 70] });
    const c1 = await cam();
    await lift();
    const same = await stored();
    say(`the note on the move, a finger on the line's end: the line ${(off(same[0], line[0]) + off(same[1], line[1])).toFixed(3)} px off, the note ${(c1.y - c0.y).toFixed(0)}`, off(same[0], line[0]) + off(same[1], line[1]) < 1e-6 && c1.y - c0.y > 95);
    // Two at once, one on an end: a pinch, the handles going with the line all the way.
    const again = await pick(), c2 = await cam();
    await land(1, again.at[1]);
    await land(2, [again.at[1][0] - 120, again.at[1][1] + 160]);
    for (let i = 0; i < 6; i++) { await go({ 1: [8, -12], 2: [-8, 12] }, 4); }
    await sleep(60);
    const c3 = await cam();
    await lift(1200);
    const rest = await handles(), kept = await stored();
    say(`a pinch with a finger on its end: zoom ${(c3.ez / c2.ez).toFixed(2)}, the line ${(off(kept[0], again.line[0]) + off(kept[1], again.line[1])).toFixed(3)} px off, put down (${rest.length} handles)`, c3.ez / c2.ez > 1.2 && off(kept[0], again.line[0]) + off(kept[1], again.line[1]) < 1e-6 && !rest.length);
    await shot('pinched');
  }
  pumping = false;
  await pump;
  shell.kill();
}
// --only ruler [--native] [--shots <dir>]: the ruler from the dock: a finger moves it and the note
// stays, two turn it (stopping at 45°), a pen by its edge draws a line exactly along it whatever the
// pen's wobble, whose two handles are then there without the lasso and go by themselves; the pen held
// still on a line picks it up, and the pen beside one just made writes on.
if (ONLY.has('ruler')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const say = (what, ok) => { console.log(`ruler ${what}  ${ok ? 'ok' : 'FAIL'}`); if (!ok) process.exitCode = 1; };
  const shotDir = arg('shots', '');
  const shot = (n) => (shotDir ? page.screenshot({ path: `${shotDir}/ruler-${n}.png` }) : null);
  const press = async (t) => { await page.locator(`button[title^="${t}"]`).first().click(); await sleep(300); };
  const place = () => page.evaluate(() => {
    const el = document.querySelector('.ruler');
    if (!el) return null;
    const m = new DOMMatrix(getComputedStyle(el).transform), c = document.querySelector('[data-ruler-angle]');
    const r = document.querySelector('[data-ruler-middle]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, deg: (Math.atan2(m.b, m.a) * 180) / Math.PI, thick: el.offsetHeight, text: c.textContent };
  });
  const noteAt = () => page.evaluate(() => { const r = document.querySelector('[data-note-content]').getBoundingClientRect(); return [r.left, r.top, r.width]; });
  const touch = async (frames) => {
    for (const [i, pts] of frames.entries()) {
      await cdp.send('Input.dispatchTouchEvent', { type: i ? 'touchMove' : 'touchStart', touchPoints: pts.map(([x, y], id) => ({ x, y, id, radiusX: 12, radiusY: 12 })) });
      await sleep(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(400);
  };
  const steps = (n, f) => Array.from({ length: n + 1 }, (_, i) => f(i / n));
  const shapes = async () => { await sleep(1300); return page.evaluate(async () => {
    const db = await new Promise((res) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); });
    const notes = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').getAll(); q.onsuccess = () => res(q.result); });
    db.close();
    const all = notes.find((x) => x.title === 'Bench note').pages.flatMap((pg) => pg.strokes ?? []);
    const xy = (st) => (st.pts ? Array.from({ length: st.pts.length / 6 }, (_, i) => [st.pts[i * 6], st.pts[i * 6 + 1]]) : (st.points ?? []).map((q) => [q.x, q.y]));
    return { count: all.length, lines: all.filter((st) => st.isShape).map((st) => ({ kind: st.shapeKind, tool: st.tool, points: xy(st) })) };
  }); };
  const pen = async (pts, wait = 8) => {
    await mouse('mousePressed', ...pts[0], 0.5);
    for (const q of pts.slice(1)) { await mouse('mouseMoved', ...q, 0.5); await sleep(wait); }
    await mouse('mouseReleased', ...pts[pts.length - 1], 0);
  };
  const handles = () => page.evaluate(() => [...document.querySelectorAll('[data-shape-handle]')].map((e) => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }));
  const bar = () => page.evaluate(() => !!document.querySelector('[data-selection-bar]'));

  await press('Pen');
  for (let i = 0; i < 2 && (await page.locator('.glass-panel').first().isVisible().catch(() => false)); i++) await press('Pen');
  await press('Ruler');
  const p0 = await place(), n0 = await noteAt();
  await shot('out');
  say(`out of the dock at ${p0 && p0.text}`, !!p0 && p0.text === '0.0°');
  await touch(steps(14, (t) => [[p0.x - 150 + 60 * t, p0.y + 90 * t]]));
  const p1 = await place(), n1 = await noteAt();
  say(`a finger moves it by ${(p1.x - p0.x).toFixed(0)}, ${(p1.y - p0.y).toFixed(0)}; the note by ${Math.max(...n1.map((v, i) => Math.abs(v - n0[i]))).toFixed(1)}`, Math.abs(p1.x - p0.x - 60) < 7 && Math.abs(p1.y - p0.y - 90) < 9 && n1.every((v, i) => Math.abs(v - n0[i]) < 0.6));
  // Two fingers, 150 px either side of the middle, turning it by 44° counterclockwise: it stops at 45°.
  const turned = (by) => steps(24, (t) => [-150, 150].map((r) => [p1.x + r * Math.cos((-by * t * Math.PI) / 180), p1.y + r * Math.sin((-by * t * Math.PI) / 180)]));
  await touch(turned(44.5));
  const p2 = await place();
  say(`two fingers turn it by 44.5: ${p2.text}`, p2.text === '45.0°' && Math.abs(p2.deg + 45) < 0.01);
  await touch(steps(24, (t) => [-150, 150].map((r) => [p2.x + r * Math.cos(((-45 + 25 * t) * Math.PI) / 180), p2.y + r * Math.sin(((-45 + 25 * t) * Math.PI) / 180)])));
  let p3 = await place();
  const n3 = await noteAt();
  say(`and back by 25: ${p3.text}, the note still`, Math.abs(parseFloat(p3.text) - 20) < 0.11 && Math.abs(parseFloat(p3.text) + p3.deg) < 0.051 && n3.every((v, i) => Math.abs(v - n0[i]) < 0.6));
  await shot('turned');

  // A finger on the note while another holds the ruler: the ruler goes back, the note moves.
  {
    const from = await place(), n = await noteAt();
    const go = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id, radiusX: 12, radiusY: 12 })) });
    const g = [from.x - 180 * Math.cos((from.deg * Math.PI) / 180), from.y - 180 * Math.sin((from.deg * Math.PI) / 180)];
    await go('touchStart', [g]);
    for (let i = 1; i <= 6; i++) { await go('touchMove', [[g[0] + 8 * i, g[1] + 8 * i]]); await sleep(16); }
    const out = await place(), on = [from.x, from.y + 330];
    await go('touchStart', [[g[0] + 48, g[1] + 48], on]);
    for (let i = 1; i <= 10; i++) { await go('touchMove', [[g[0] + 48 + 4 * i, g[1] + 48], [on[0], on[1] - 14 * i]]); await sleep(16); }
    const back = await place();
    await go('touchEnd', []);
    await sleep(900);
    const m = await noteAt(), rest = await place();
    const moved = Math.hypot(out.x - from.x, out.y - from.y), left = Math.max(...[back, rest].map((q) => Math.hypot(q.x - from.x, q.y - from.y)));
    say(`taken ${moved.toFixed(0)} px, then a finger on the note: ${left.toFixed(1)} px from its place, the note scrolled ${(n[1] - m[1]).toFixed(0)}`, moved > 40 && left < 0.6 && n[1] - m[1] > 60);
    await page.evaluate((y) => { document.querySelector('.note-scroll').scrollTop -= y; }, n[1] - m[1]);
    await sleep(500);
  }

  // Its scale is the page's: the numbered marks against the zoom, in each unit.
  {
    const read = () => page.evaluate(() => {
      const svg = document.querySelector('.ruler-scale'), note = document.querySelector('[data-note-content]');
      const texts = [...svg.querySelectorAll('text')].filter((_, i) => i % 2 === 0).map((t) => [+t.getAttribute('x'), t.textContent]);
      const xs = [...new Set([...svg.querySelector('path').getAttribute('d').matchAll(/M([\d.-]+) 0/g)].map((m) => +m[1]))];
      return { unit: document.querySelector('[data-ruler-unit]').textContent, texts, gap: xs[1] - xs[0], page: note.getBoundingClientRect().width / note.offsetWidth * parseFloat(getComputedStyle(note).width) };
    });
    const zoom = parseFloat(await page.locator('[data-zoom-pill], button[title*="oom"]').first().textContent().catch(() => '')) / 100 || null;
    const seen = [];
    for (let i = 0; i < 3; i++) {
      const r = await read(), z = r.texts.findIndex(([, t]) => t === '0');
      const val = (t) => (parseFloat(t) || 0) + ({ '¼': 0.25, '½': 0.5, '¾': 0.75 }[t.slice(-1)] ?? 0);
      const [x1, t1] = r.texts[z + 3], per = (x1 - r.texts[z][0]) / val(t1), px = { cm: 96 / 2.54, mm: 9.6 / 2.54, in: 96 }[r.unit];
      seen.push([r.unit, per / px, r.gap / px]);
      await shot(`unit-${r.unit}`);
      const b = await page.locator('[data-ruler-unit]').boundingBox();
      await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
      await sleep(200);
    }
    const zs = seen.map((q) => q[1]);
    say(`scale in ${seen.map((q) => `${q[0]} (zoom ${q[1].toFixed(4)}, marks ${(q[2] / q[1]).toFixed(3)} apart)`).join(', ')}, the note at ${zoom}`, new Set(seen.map((q) => q[0])).size === 3 && Math.max(...zs) - Math.min(...zs) < 0.002 && (!zoom || Math.abs(zs[0] - zoom) < 0.006));
  }

  // The pen along the upper edge, 10 px off it and wobbling: from outside, then from inside the rim.
  const before = await shapes();
  const a = (p3.deg * Math.PI) / 180, u = [Math.cos(a), Math.sin(a)], up = [Math.sin(a), -Math.cos(a)];
  const by = (s, off) => [p3.x + u[0] * s + up[0] * (p3.thick / 2 + off), p3.y + u[1] * s + up[1] * (p3.thick / 2 + off)];
  for (const [who, off] of [['outside the edge', 10], ['on its rim', -8]]) {
    const n = (await shapes()).lines.length;
    p3 = await place();
    await pen(steps(30, (t) => by(-160 + 300 * t, off + 5 * Math.sin(t * 40))));
    await sleep(350);
    const h = await handles(), long = await page.evaluate(() => { const l = document.querySelector('[data-ruler-length]'); return l.style.opacity === '1' ? l.textContent : ''; });
    await shot(off > 0 ? 'line' : 'line-rim');
    const now = await shapes(), made = now.lines[now.lines.length - 1];
    const rect = await noteAt();
    const dir = made ? (Math.atan2(made.points[1][1] - made.points[0][1], made.points[1][0] - made.points[0][0]) * 180) / Math.PI : NaN;
    say(`pen ${who}: ${now.lines.length - n} ${made?.kind}, at ${(-dir).toFixed(2)}° for ${(-p3.deg).toFixed(2)}°`, now.lines.length === n + 1 && made.kind === 'line' && Math.abs(dir - p3.deg) < 0.02);
    const cm = made ? (Math.hypot(made.points[1][0] - made.points[0][0], made.points[1][1] - made.points[0][1]) / 96) * 2.54 : NaN;
    say(`its length on the ruler: ${long} for ${cm.toFixed(2)} cm`, Math.abs(parseFloat(long) - cm) < 0.011);
    const offs = h.map(([x, y]) => (x - p3.x) * up[0] + (y - p3.y) * up[1] - p3.thick / 2);
    say(`its ${h.length} handles ${offs.map((v) => v.toFixed(2)).join(' ')} px off the edge, no bar`, h.length === 2 && offs.every((v) => Math.abs(v) < 0.8) && !(await bar()) && rect.length === 3);
  }
  await sleep(4500);
  say(`its handles gone by themselves: ${(await handles()).length}`, !(await handles()).length);
  await press('Put the ruler');
  say('put away', !(await place()));

  // The pen held still on the line picks it up; a dot there stays a dot.
  const on = by(-20, 0);
  const n4 = await shapes();
  await mouse('mousePressed', ...on, 0.5);
  await sleep(700);
  await mouse('mouseReleased', ...on, 0);
  await sleep(400);
  const h4 = await handles(), n5 = await shapes();
  await shot('picked');
  say(`the pen held on it: ${h4.length} handles, its bar ${await bar()}, strokes ${n4.count} -> ${n5.count}`, h4.length === 2 && (await bar()) && n5.count === n4.count);
  await page.keyboard.press('Escape');
  await sleep(300);
  await pen([[on[0], on[1]], on]);
  const n6 = await shapes();
  say(`a dot on it: strokes ${n5.count} -> ${n6.count}, ${(await handles()).length} handles`, n6.count === n5.count + 1 && !(await handles()).length);
  say(`strokes made ${n6.count - before.count}`, n6.count === before.count + 3);
}
// --only toolhold [--shots <dir>]: draw & hold with each tool. A rough square with the pen and a
// rough equilateral triangle with the highlighter, held still 1.2 s, must become the regular shape
// (sides equal); the eraser held still erases along the clean line; the lasso selects with its
// clean shape.
if (ONLY.has('toolhold')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  let seed = 5;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const strokesNow = () => page.evaluate(async () => {
    const db = await new Promise((res) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); });
    const notes = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').getAll(); q.onsuccess = () => res(q.result); });
    db.close();
    const n = notes.find((x) => x.title === 'Bench note');
    // Stored points are packed: x, y, pressure, t, alt, az per point (db.ts).
    const xy = (st) => (st.pts ? Array.from({ length: st.pts.length / 6 }, (_, i) => [st.pts[i * 6], st.pts[i * 6 + 1]]) : (st.points ?? []).map((q) => [q.x, q.y]));
    return (n?.pages ?? []).flatMap((pg) => pg.strokes ?? []).map((st) => ({ id: st.id, tool: st.tool, isShape: !!st.isShape, kind: st.shapeKind ?? null, points: xy(st), createdAt: st.createdAt ?? 0 }));
  });
  /** A rough polygon (corners moved a little, sides wobbling), drawn and held still `hold` ms. */
  const drawHeld = async (corners, hold) => {
    const pts = [];
    for (let i = 0; i < corners.length; i++) {
      const a = corners[i], b = corners[(i + 1) % corners.length];
      for (let t = 0; t < 1; t += 0.08) pts.push([a[0] + (b[0] - a[0]) * t + rnd() * 1.5, a[1] + (b[1] - a[1]) * t + rnd() * 1.5]);
    }
    pts.push([corners[0][0] + 2, corners[0][1] + 1]);
    await mouse('mousePressed', pts[0][0], pts[0][1], 0.5);
    for (const [x, y] of pts.slice(1)) { await mouse('mouseMoved', x, y, 0.5); await sleep(10); }
    await sleep(hold);
    const [x, y] = pts[pts.length - 1];
    await mouse('mouseReleased', x, y, 0);
    await sleep(1200);
  };
  const regular = (st) => {
    const v = st.points.slice(0, st.kind === 'rectangle' ? 4 : 3);
    const sides = v.map((p, i) => Math.hypot(v[(i + 1) % v.length][0] - p[0], v[(i + 1) % v.length][1] - p[1]));
    return ((Math.max(...sides) - Math.min(...sides)) / Math.max(...sides) * 100).toFixed(2) + '%';
  };
  const tool = async (title) => {
    await page.locator(`button[title^="${title}"]`).first().click();
    await sleep(300);
    // Already the tool: the click opened its options (they would take the drawing): closed again.
    if (await page.getByText('Pen type').or(page.getByText('Highlighter colour')).first().isVisible().catch(() => false)) {
      await page.locator(`button[title^="${title}"]`).first().click();
      await sleep(300);
    }
  };
  // Pen: a rough square.
  await tool('Pen');
  await drawHeld([[230, 520], [345, 524], [342, 640], [228, 636]], 1300);
  let all = await strokesNow();
  let last = all.sort((a, b) => b.createdAt - a.createdAt)[0];
  console.log(`toolhold pen: ${last.isShape ? `${last.kind}, sides off by ${regular(last)}` : 'handwriting'}`);
  // Highlighter: a rough equilateral triangle.
  await tool('Highlighter');
  await drawHeld([[520, 520], [585, 633], [452, 630]], 1300);
  all = await strokesNow();
  last = all.sort((a, b) => b.createdAt - a.createdAt)[0];
  console.log(`toolhold highlighter: ${last.tool} ${last.isShape ? `${last.kind}, sides off by ${regular(last)}` : 'not snapped'}`);
  if (arg('shots')) await page.screenshot({ path: join(arg('shots'), 'toolhold-shapes.png') });
  // Eraser: a wobbly line across the handwriting, held: what it erases lies along the straight line.
  const before = await strokesNow();
  await tool('Eraser');
  await mouse('mousePressed', 120, 330, 0.5);
  for (let i = 1; i <= 40; i++) { await mouse('mouseMoved', 120 + i * 15, 330 + Math.sin(i / 3) * 18, 0.5); await sleep(12); }
  await sleep(1300);
  await mouse('mouseReleased', 720, 330, 0);
  await sleep(1200);
  const after = await strokesNow();
  const gone = before.filter((b) => !after.some((a) => a.id === b.id));
  console.log(`toolhold eraser: ${gone.length} strokes erased (of ${before.length})`);
  if (arg('shots')) await page.screenshot({ path: join(arg('shots'), 'toolhold-eraser.png') });
  // Lasso: a rough loop around part of the page, held: the selection's outline is the clean shape.
  await tool('Lasso');
  await drawHeld([[110, 700], [420, 705], [418, 860], [108, 856]], 1300);
  const selected = await page.evaluate(() => document.body.innerText.match(/Convert|LaTeX|Copy/g)?.length ?? 0);
  console.log(`toolhold lasso: selection toolbar ${selected ? 'shown' : 'missing'}`);
  if (arg('shots')) await page.screenshot({ path: join(arg('shots'), 'toolhold-lasso.png') });
}
// --only resume [--shots <dir>]: a note left zoomed in on a later page and opened again from the
// library comes back at the same zoom, page and place (and a note left fitted to the width, at the
// same place).
if (ONLY.has('resume')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const state = () => page.evaluate(() => {
    const el = [...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 500 && getComputedStyle(d).overflow === 'auto');
    return { top: Math.round(el.scrollTop), left: Math.round(el.scrollLeft), zoom: document.body.innerText.match(/(\d+)%/)?.[1], page: document.body.innerText.match(/(\d+)\s*\/\s*\d+/)?.[1] };
  });
  const back = async () => {
    await page.locator('button[aria-label="Back to notes"]').first().click();
    await sleep(1200);
    await page.getByText('Bench note').first().click();
    await sleep(2000);
  };
  for (const [label, zoomSteps] of [['zoomed in', 3], ['fitted to the width', 0]]) {
    await page.keyboard.press('Control+0');
    await sleep(400);
    for (let i = 0; i < zoomSteps; i++) { await page.keyboard.press('Control+Equal'); await sleep(200); }
    await page.evaluate(() => {
      const el = [...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 500 && getComputedStyle(d).overflow === 'auto');
      el.scrollTop = el.scrollHeight * 0.4;
      el.scrollLeft = el.scrollWidth > el.clientWidth ? (el.scrollWidth - el.clientWidth) / 2 : 0;
    });
    await sleep(800);
    const before = await state();
    if (arg('shots')) await page.screenshot({ path: join(arg('shots'), `resume-${zoomSteps}-before.png`) });
    await back();
    const after = await state();
    if (arg('shots')) await page.screenshot({ path: join(arg('shots'), `resume-${zoomSteps}-after.png`) });
    const ok = before.zoom === after.zoom && before.page === after.page && Math.abs(before.top - after.top) <= 2 && Math.abs(before.left - after.left) <= 2;
    console.log(`resume ${label}: left at ${JSON.stringify(before)}, back at ${JSON.stringify(after)}: ${ok ? 'ok' : 'WRONG'}`);
  }
}
// --only richtext [--shots <dir>]: a text box typed with the Text tool: a title, then items made a
// checklist, Enter continuing it, a sub-item indented with Tab and made a bullet, a box colour,
// rounded corners and centring; what is saved (paragraph styles, box), editing it again keeps the
// lists, and a tap on a checkbox ticks it.
if (ONLY.has('richtext')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const saved = () => page.evaluate(async () => {
    const db = await new Promise((res) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); });
    const notes = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').getAll(); q.onsuccess = () => res(q.result); });
    db.close();
    const n = notes.find((x) => x.title === 'Bench note');
    const tb = (n?.pages ?? []).flatMap((pg) => pg.textBlocks ?? []).sort((a, b) => b.createdAt - a.createdAt)[0];
    return tb ? { text: tb.text, paras: tb.paras, background: tb.background, radius: tb.radius, align: tb.align, padding: tb.padding, strike: tb.strike } : null;
  });
  const bar = (title) => page.locator(`[data-text-format] button[title="${title}"]`).first().click();
  await page.locator('button[title="Text Box"]').first().click();
  await sleep(300);
  await page.mouse.click(300, 980);
  await sleep(600);
  await page.keyboard.type('Shopping');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Milk');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Bread');
  // Select the two items and make them a checklist.
  await page.keyboard.down('Shift');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Home');
  await page.keyboard.up('Shift');
  await bar('Checklist');
  await sleep(200);
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Eggs');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await bar('Bulleted list');
  await page.keyboard.type('free range');
  await bar('Centre');
  await page.locator('[data-text-format] button[title="Box colour and corners"]').first().click();
  await sleep(300);
  await page.locator('[data-text-format] button[title="Box colour"]').nth(1).click();
  await sleep(200);
  if (arg('shots')) await page.screenshot({ path: join(arg('shots'), 'richtext-editing.png') });
  // End editing: tap the page away from the box.
  await page.mouse.click(150, 700);
  await sleep(1500);
  const first = await saved();
  console.log(`richtext saved: ${JSON.stringify(first)}`);
  if (arg('shots')) await page.screenshot({ path: join(arg('shots'), 'richtext-shown.png') });
  // Tap the first checkbox (Text tool: boxes are interactive).
  const box = await page.evaluate(() => {
    const p = [...document.querySelectorAll('.on-text .on-p[data-list="check"]')][0];
    if (!p) return null;
    // The box: beside the text when the list is centred (inline marker), else at the paragraph's left.
    const before = getComputedStyle(p, '::before');
    const r = p.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(p);
    const first = range.getClientRects()[0];
    const k = r.width / p.offsetWidth;
    return before.position === 'static' ? { x: first.left + parseFloat(before.width) * k * 0.5, y: first.top + first.height / 2 } : { x: r.left + 6, y: r.top + r.height / 2 };
  });
  if (box) await page.mouse.click(box.x, box.y);
  await sleep(1200);
  const second = await saved();
  console.log(`richtext after tapping the first checkbox: ${JSON.stringify(second?.paras)}`);
  // Edit again: the lists survive a round trip through the editor.
  await page.mouse.click(box ? box.x + 120 : 400, box ? box.y : 980);
  await sleep(500);
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await page.mouse.click(150, 700);
  await sleep(1500);
  const third = await saved();
  console.log(`richtext edited again: ${JSON.stringify(third)}`);
  if (arg('shots')) await page.screenshot({ path: join(arg('shots'), 'richtext-final.png') });
}
// --only eyedropper: the pen's custom colour, "Pick from page", a tap on the handwriting: the pen
// takes the ink's colour; a tap on empty paper gives the paper's colour.
if (ONLY.has('eyedropper')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const penColor = () => page.evaluate(() => JSON.parse(localStorage.getItem('opennote_tools_v2') || '{}').penColor);
  const pick = async (x, y) => {
    await page.locator('button[title^="Pen"]').first().click();
    await sleep(200);
    if (!(await page.locator('button[title^="Any colour"]').first().isVisible())) { await page.locator('button[title^="Pen"]').first().click(); await sleep(200); }
    await page.locator('button[title^="Any colour"]').first().click();
    await sleep(300);
    await page.locator('button[title="Pick a colour from the page"]').first().dispatchEvent('pointerdown');
    await sleep(200);
    await mouse('mousePressed', x, y, 0.5);
    await mouse('mouseReleased', x, y, 0);
    await sleep(800);
    return penColor();
  };
  // A point on a stroke of the handwriting (its 30th point).
  const inkHit = await page.evaluate(async () => {
    const db = await new Promise((res) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); });
    const notes = await new Promise((res) => { const q = db.transaction('notes').objectStore('notes').getAll(); q.onsuccess = () => res(q.result); });
    db.close();
    const n = notes.find((x) => x.title === 'Bench note');
    // Packed (x, y, … per point) once saved by the app, plain points as seeded.
    const xy = (s, i) => (s.pts ? [s.pts[i * 6], s.pts[i * 6 + 1]] : [s.points[i].x, s.points[i].y]);
    const st = n.pages[0].strokes.find((s) => s.tool !== 'highlighter' && (s.pts ? s.pts.length / 6 : s.points?.length ?? 0) > 60);
    const [x, y] = xy(st, 30);
    return { x, y, color: st.color };
  });
  const surfaceToScreen = await page.evaluate(({ x, y }) => {
    const page0 = document.querySelector('[data-sheet="0"]').getBoundingClientRect();
    const w = document.querySelector('[data-sheet="0"]').offsetWidth;
    const k = page0.width / w;
    return { x: page0.left + x * k, y: page0.top + y * k };
  }, inkHit);
  // The paper first (the pen's colour changes from the ink's), then the ink.
  const fromPaper = await pick(790, 1150);
  console.log(`eyedropper on the paper: pen colour ${fromPaper}`);
  const fromInk = await pick(surfaceToScreen.x, surfaceToScreen.y);
  console.log(`eyedropper on ink (${inkHit.color}): pen colour ${fromInk} ${fromInk?.toUpperCase() === inkHit.color.toUpperCase() ? 'ok' : 'WRONG'}`);
}
// --only selsvg --latex [--shots <dir>]: a lasso selection of handwriting, the formula, a typed
// text box, a picture and a TikZ diagram, exported with the selection bar's "Export as SVG": the
// file must be well-formed XML framed by the selection, the ink paths, formula and text live text
// (KaTeX's fonts inside), the picture an image, nothing turned into a picture; rendered on its own.
if (ONLY.has('selsvg')) {
  await reopen();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  let saved = null;
  await page.exposeFunction('__opennoteBenchSave', async (name, b64) => { saved = { name, svg: Buffer.from(b64, 'base64').toString('utf8') }; });
  const toScreen = async (x, y) => page.evaluate(([x, y]) => {
    const el = document.querySelector('[data-sheet="0"]');
    const r = el.getBoundingClientRect(), k = r.width / el.offsetWidth;
    return [r.left + x * k, r.top + y * k];
  }, [x, y]);
  // A text box with a styled list.
  await page.locator('button[title="Text Box"]').first().click();
  await sleep(200);
  const [tx, ty] = await toScreen(450, 360);
  await page.mouse.click(tx, ty);
  await sleep(400);
  await page.keyboard.type('Export me');
  await page.keyboard.press('Enter');
  await page.keyboard.type('item one');
  await page.locator('[data-text-format] button[title="Bulleted list"]').first().click();
  await page.locator('[data-text-format] button[title="Bold"]').first().click();
  const [ox, oy] = await toScreen(780, 1000);
  await page.mouse.click(ox, oy);
  await sleep(800);
  // A picture and a TikZ diagram, straight into the stored note.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAANUlEQVR4nGN8ZmPDAANONgvg7H1HErCKMzGQCJhoroFRo+IOQXfvQxIfjH54NhoPhAHt4wEABAEX0VJB+R4AAAAASUVORK5CYII=';
  await page.evaluate(async (png) => {
    const db = await new Promise((res) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); });
    const tx = db.transaction('notes', 'readwrite');
    const store = tx.objectStore('notes');
    const notes = await new Promise((res) => { const q = store.getAll(); q.onsuccess = () => res(q.result); });
    const n = notes.find((x) => x.title === 'Bench note');
    n.pages[0].imageBlocks = [...(n.pages[0].imageBlocks ?? []), { id: 'img_sel', x: 560, y: 420, width: 80, height: 80, dataUrl: `data:image/png;base64,${png}`, createdAt: Date.now() }];
    n.pages[0].latexBlocks = [...n.pages[0].latexBlocks, { id: 'tikz_sel', x: 120, y: 420, width: 120, height: 80, isTikz: true, latexCode: '\\begin{tikzpicture}\\draw (0,0) circle (1); \\draw (-1,0) -- (1,0);\\end{tikzpicture}', createdAt: Date.now() }];
    store.put(n);
    await new Promise((res) => { tx.oncomplete = res; });
    db.close();
  }, png);
  await page.reload();
  await page.getByText('Bench note').first().click();
  await sleep(2500);
  // Lasso round the region.
  await page.locator('button[title^="Lasso"]').first().click();
  await sleep(200);
  const loop = [[80, 260], [720, 260], [720, 530], [80, 530], [80, 262]];
  const pts = [];
  for (let i = 0; i < loop.length - 1; i++) for (let t = 0; t < 1; t += 0.1) pts.push([loop[i][0] + (loop[i + 1][0] - loop[i][0]) * t, loop[i][1] + (loop[i + 1][1] - loop[i][1]) * t]);
  const screen = [];
  for (const [x, y] of pts) screen.push(await toScreen(x, y));
  await mouse('mousePressed', screen[0][0], screen[0][1], 0.5);
  for (const [x, y] of screen.slice(1)) { await mouse('mouseMoved', x, y, 0.5); await sleep(8); }
  await mouse('mouseReleased', screen[screen.length - 1][0], screen[screen.length - 1][1], 0);
  await sleep(800);
  // The selection bar's overflow menu holds "Export as SVG" (SelectionBar.tsx).
  await page.locator('[data-selection-bar] button[title="More"]').first().click();
  await sleep(150);
  await page.locator('button[title="Export as SVG"]').first().click();
  await sleep(400);
  if (arg('shots')) await page.screenshot({ path: join(arg('shots'), 'selsvg-sheet.png') });
  await page.getByText('Vector SVG', { exact: true }).first().click();
  for (let i = 0; i < 40 && !saved; i++) await sleep(250);
  await sleep(300);
  // As the note's PDF export: the sheet closes and a message names the file.
  console.log(`selsvg: after saving: sheet ${await page.getByText('Export the selection').count() ? 'still open' : 'closed'}, message "${await page.evaluate(() => document.body.innerText.match(/Saved “[^”]*”[^\n]*/)?.[0] ?? '')}"`);
  if (!saved) { console.log('selsvg: nothing saved'); }
  else {
    const facts = await page.evaluate((svg) => {
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const err = doc.querySelector('parsererror');
      const root = doc.documentElement;
      const count = (sel) => doc.getElementsByTagNameNS('*', sel).length;
      const fo = [...doc.getElementsByTagNameNS('http://www.w3.org/2000/svg', 'foreignObject')];
      return {
        wellFormed: !err, error: err?.textContent?.slice(0, 200),
        viewBox: root.getAttribute('viewBox'), paths: count('path'), foreignObjects: fo.length,
        xhtml: fo.every((f) => f.firstElementChild?.namespaceURI === 'http://www.w3.org/1999/xhtml'),
        katexFonts: (svg.match(/data:font\/woff2/g) || []).length, images: count('image'), innerSvgs: count('svg') - 1,
        bytes: svg.length,
      };
    }, saved.svg);
    console.log(`selsvg: saved "${saved.name}": ${JSON.stringify(facts)}`);
    if (arg('shots')) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(join(arg('shots'), 'selection.svg'), saved.svg);
      const view = await ctx.newPage();
      await view.setContent(`<body style="margin:0;background:#ddd"><img style="background:#fff" src="data:image/svg+xml;base64,${Buffer.from(saved.svg).toString('base64')}"></body>`);
      await sleep(1500);
      await view.screenshot({ path: join(arg('shots'), 'selsvg-rendered.png'), fullPage: true });
      await view.close();
    }
  }
  // The whole note's SVG (Export → Vector SVG) is written by the same code.
  saved = null;
  await page.keyboard.press('Escape');
  await page.locator('[data-selection-bar] button[title="More"]').first().click({ timeout: 2000 }).catch(() => undefined);
  await page.locator('button[title="Done"]').first().click({ timeout: 2000 }).catch(() => undefined);
  await sleep(300);
  const exportBtn = page.locator('button[title="Export"]').first();
  if (await exportBtn.isVisible()) await exportBtn.click();
  else { await page.locator('button[title="More actions"]').first().click(); await sleep(300); await page.locator('[data-ui-panel] button', { hasText: 'Export…' }).first().click(); }
  await sleep(500);
  await page.getByText('Vector SVG', { exact: true }).first().click();
  for (let i = 0; i < 80 && !saved; i++) await sleep(250);
  if (saved) {
    const whole = await page.evaluate((svg) => {
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const count = (sel) => doc.getElementsByTagNameNS('*', sel).length;
      return { wellFormed: !doc.querySelector('parsererror'), pages: doc.querySelectorAll('g[id^="page-"]').length, paths: count('path'), foreignObjects: count('foreignObject'), images: count('image'), innerSvgs: count('svg') - 1, katexFonts: (svg.match(/data:font\/woff2/g) || []).length };
    }, saved.svg);
    console.log(`selsvg: whole note "${saved.name}": ${JSON.stringify(whole)}`);
  } else console.log('selsvg: whole note: nothing saved');
}
// Not in the default run: --only pull checks that one finger pulling past the end adds a page.
if (ONLY.has('pull')) {
  await reopen();
  const count = () => page.evaluate(() => document.body.innerText.match(/\d+\s*\/\s*(\d+)/)?.[1]);
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('div')].find((d) => d.scrollHeight > d.clientHeight + 500 && getComputedStyle(d).overflow === 'auto');
    el.scrollTop = el.scrollHeight;
  });
  await sleep(500);
  const before = await count();
  await fingers([[410, 1000]], [[410, 600]], 600);
  await sleep(800);
  console.log(`pull     pages ${before} -> ${await count()}`);
}
if (ONLY.has('lasso')) {
  await reopen();
  await page.locator('button[title^="Lasso"]').click();
  await page.waitForTimeout(300);
  // A loop around a block of handwriting near the top of the first page.
  const loop = Array.from({ length: 60 }, (_, i) => {
    const a = (i / 59) * Math.PI * 2;
    return [410 + Math.cos(a) * 300, 520 + Math.sin(a) * 170];
  });
  await mouse('mousePressed', loop[0][0], loop[0][1]);
  for (const [x, y] of loop.slice(1)) {
    await mouse('mouseMoved', x, y);
    await sleep(8);
  }
  await mouse('mouseReleased', loop[59][0], loop[59][1]);
  await page.waitForTimeout(800);
  await report('lasso', async () => {
    // Drag the selection around and back (pen on the selection), twice.
    for (let r = 0; r < 2; r++) {
      await mouse('mousePressed', 410, 520);
      for (let i = 1; i <= 60; i++) {
        await mouse('mouseMoved', 410 + Math.sin(i / 10) * 150, 520 + i * 4);
        await sleep(8);
      }
      await mouse('mouseReleased', 410, 760);
      await sleep(900);
      await page.keyboard.press('Control+z');
      await sleep(600);
    }
  });
}
if (ONLY.has('pages')) {
  await reopen();
  await page.locator('button[title="Pages"]').click();
  await page.waitForTimeout(1500);
  const grip = page.locator('span[title="Drag to move"]').first();
  const box = await grip.boundingBox();
  if (!box) console.log('pages    (no page manager grip found)');
  else {
    const gx = box.x + box.width / 2, gy = box.y + box.height / 2;
    // The panel open, nothing touched: what it costs by itself.
    await report('pg idle', () => sleep(4000));

    await report('pages', async () => {
      for (let r = 0; r < 2; r++) {
        await fingers([[gx, gy]], [[gx + 20, gy + 700]], 1000, false);
        await sleep(400);
        await touch('touchEnd', []);
        await sleep(900);
      }
    });

  }
}
if (ONLY.has('pen') || ONLY.has('scroll')) await reopen();

// Pen: write a few lines of recorded strokes into the middle of the screen.
if (ONLY.has('pen')) {
await start();
const t0 = Date.now();
let wrote = 0;
await traced('pen', () => profiled('pen', async () => {
for (const s of recorded.slice(0, Number(arg('strokes', 40)))) {
  const xs = s.samples.map((p) => p[0]), ys = s.samples.map((p) => p[1]);
  const minX = Math.min(...xs), minY = Math.min(...ys);
  const ox = 120 + (wrote % 8) * 75, oy = 420 + Math.floor(wrote / 8) * 60;
  const k = Math.min(1, 40 / Math.max(1, Math.max(...ys) - minY));
  const p0 = s.samples[0];
  await mouse('mousePressed', ox + (p0[0] - minX) * k, oy + (p0[1] - minY) * k, p0[3] || 0.5);
  const begin = Date.now();
  for (const p of s.samples.slice(1)) {
    const wait = begin + p[2] - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    await mouse('mouseMoved', ox + (p[0] - minX) * k, oy + (p[1] - minY) * k, p[3] || 0.5);
  }
  const pl = s.samples[s.samples.length - 1];
  await mouse('mouseReleased', ox + (pl[0] - minX) * k, oy + (pl[1] - minY) * k, 0);
  await new Promise((r) => setTimeout(r, 120));
  wrote++;
}
}));
const pen = await stop();
frameStats('pen', pen.frames);
console.log(`pen      input lag p50 ${f1(pct(pen.lags, 0.5))} p95 ${f1(pct(pen.lags, 0.95))} max ${f1(Math.max(...pen.lags))} ms (event to next frame), ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

// --only shapepen [--native]: the recorded strokes drawn with the Draw tool (shapes: freehand
// curves, larger than writing), as the pen scenario: frames and input lag. In the apps the shell
// shows the shape the page sends on every event, so the page's work per event is what it shows.
if (ONLY.has('shapepen')) {
  await reopen();
  const draw = page.locator('button[title^="Smart pen"]').first();
  await draw.click();
  await sleep(300);
  await page.keyboard.press('Escape');
  await sleep(200);
  await start();
  const t0 = Date.now();
  let wrote = 0;
  await traced('shapepen', () => profiled('shapepen', async () => {
    for (const s of recorded.slice(0, Number(arg('strokes', 16)))) {
      const xs = s.samples.map((p) => p[0]), ys = s.samples.map((p) => p[1]);
      const minX = Math.min(...xs), minY = Math.min(...ys);
      const ox = 140 + (wrote % 4) * 150, oy = 380 + Math.floor(wrote / 4) * 140;
      const k = Math.min(4, 110 / Math.max(1, Math.max(...ys) - minY, Math.max(...xs) - minX));
      const p0 = s.samples[0];
      await mouse('mousePressed', ox + (p0[0] - minX) * k, oy + (p0[1] - minY) * k, p0[3] || 0.5);
      const begin = Date.now();
      for (const p of s.samples.slice(1)) {
        const wait = begin + p[2] - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        await mouse('mouseMoved', ox + (p[0] - minX) * k, oy + (p[1] - minY) * k, p[3] || 0.5);
      }
      const pl = s.samples[s.samples.length - 1];
      await mouse('mouseReleased', ox + (pl[0] - minX) * k, oy + (pl[1] - minY) * k, 0);
      await new Promise((r) => setTimeout(r, 150));
      wrote++;
    }
  }));
  const r = await stop();
  frameStats('shapepen', r.frames);
  console.log(`shapepen shapes sent to the shell: ${await page.evaluate(() => `${window.__inkD ?? 0} (longest ${window.__inkDLen ?? 0} chars)`)}`);
  console.log(`shapepen input lag p50 ${f1(pct(r.lags, 0.5))} p95 ${f1(pct(r.lags, 0.95))} max ${f1(Math.max(...r.lags))} ms (event to next frame), ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

// Scroll: wheel scrolling down through the note and back, twice (first view of the pages, then
// with their ink already modelled).
await page.mouse.move(410, 600);
for (const pass of ONLY.has('scroll') ? ['scroll 1', 'scroll 2'] : []) {
  await start();
  await (pass === 'scroll 2' ? (f) => traced(pass, f) : (f) => f())(() => profiled(pass, async () => {
    for (let i = 0; i < 60; i++) {
      await page.mouse.wheel(0, i < 30 ? 120 : -120);
      await page.waitForTimeout(16);
      // --shots <dir>: screenshots at the deepest point and back at the top (ink must be shown).
      if (arg('shots') && pass === 'scroll 1' && i === 29) await page.waitForTimeout(400), await page.screenshot({ path: join(arg('shots'), 'deep.png') });
    }
    await page.waitForTimeout(500);
    if (arg('shots') && pass === 'scroll 1') await page.screenshot({ path: join(arg('shots'), 'top.png') });
  }));
  frameStats(pass, (await stop()).frames);
}

// With --native: the shell's native ink messages while writing (each stroke's "b" and its "e" by id).
if (process.argv.includes('--native') && ONLY.has('pen')) {
  const msgs = await page.evaluate(() => window.__inkMsgs ?? []);
  const begun = new Set(msgs.filter((m) => m.startsWith('b:')).map((m) => m.slice(2)));
  const ended = new Set(msgs.filter((m) => m.startsWith('e:')).map((m) => m.slice(2)));
  const open = [...begun].filter((id) => !ended.has(id));
  console.log(`nativeink strokes begun ${begun.size}, ended by id ${ended.size}, never ended: ${open.length ? open.join(' ') : 'none'}`);
  // Each stroke's sheet goes to the canvas once (3.0.4 sent it a second time with nothing new).
  const crumbs = await page.evaluate(() => JSON.parse(localStorage.getItem('opennote_crashlog_v1') || '{}').current?.crumbs ?? []);
  const scenes = crumbs.filter((c) => c.kind === 'canvas-scene');
  console.log(`nativeink canvas-scene calls ${scenes.length}, ${scenes.filter((c) => c.sent === 0).length} sending nothing; ink-grid entries ${crumbs.filter((c) => c.kind === 'ink-grid').length}`);
  // A big lasso: drawn by the shell (`d` drawings, thinned), no screen-sized canvas in the page
  // (3.0.7 drew it there, its dashes animated every frame); cleared at the lift ('c'); it selects
  // when the pen lifts. Then a touch outside the selection lets it go.
  await page.click('[title^="Lasso"]');
  await sleep(200);
  const d0 = await page.evaluate(() => window.__inkD ?? 0);
  const vw = page.viewportSize();
  const cx = vw.width / 2, cy = vw.height / 2, rx = vw.width * 0.4, ry = vw.height * 0.32;
  await page.mouse.move(cx + rx, cy);
  await page.mouse.down();
  let canvasesWhile = 0;
  for (let i = 1; i <= 90; i++) {
    const a = (i / 90) * Math.PI * 2;
    await page.mouse.move(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry);
    if (i === 45) canvasesWhile = await page.evaluate(() => [...document.querySelectorAll('canvas')].filter((c) => c.width * c.height > 1).length);
  }
  await page.mouse.up();
  await sleep(500);
  const lasso = await page.evaluate((d0) => ({ d: (window.__inkD ?? 0) - d0, longest: window.__inkDLen ?? 0, cleared: window.__inkMsgs.filter((m) => m === 'c').length, handles: document.querySelectorAll('[data-resize]').length }), d0);
  const lassoOk = lasso.d > 10 && canvasesWhile === 0 && lasso.handles > 0;
  console.log(`nativeink big lasso: ${lasso.d} shell drawings (longest ${lasso.longest} chars), page canvases while drawing ${canvasesWhile}, selected (handles ${lasso.handles})${lassoOk ? '' : '  FAIL'}`);
  await page.mouse.click(30, cy);
  await sleep(300);
  const after = await page.evaluate(() => document.querySelectorAll('[data-resize]').length);
  console.log(`nativeink a touch outside the selection: handles ${after}${after === 0 ? '' : '  FAIL'}`);
  // The laser pointer: a red dot where the pen is, nothing saved. In the apps the shell draws it
  // (`d` drawings: the trail and the red dot), the page's SVG stays empty, and the shell's layer
  // is cleared ('c') once the trail has faded after the lift.
  await page.click('[title="More tools and toolbar options"]');
  await page.click('[data-tool-dock] [data-ui-panel] [title^="Laser"]');
  const strokesBefore = await page.evaluate(() => document.querySelectorAll('[data-ink-key]').length);
  const l0 = await page.evaluate(() => ({ d: (window.__inkDs ?? []).length, c: window.__inkMsgs.filter((m) => m === 'c').length }));
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(cx + i * 6, cy + i * 2);
  await sleep(50);
  const dot = await page.evaluate((l0) => {
    const c = document.querySelector('svg circle[fill="#ef4444"]');
    const ds = (window.__inkDs ?? []).slice(l0.d);
    const last = ds[ds.length - 1] ?? '';
    return { svgOpacity: c ? c.style.opacity : null, drawings: ds.length, redDot: last.includes('F,239,68,68,1'), trail: last.includes('K,239,68,68') };
  }, l0);
  await page.mouse.up();
  await sleep(500);
  const strokesAfter = await page.evaluate(() => document.querySelectorAll('[data-ink-key]').length);
  const cleared = await page.evaluate((l0) => window.__inkMsgs.filter((m) => m === 'c').length - l0.c, l0);
  dot.cleared = cleared;
  const laserOk = dot.drawings > 5 && dot.redDot && dot.trail && dot.svgOpacity !== '1' && cleared >= 1 && strokesAfter === strokesBefore;
  console.log(`nativeink laser: dot ${JSON.stringify(dot)}, strokes ${strokesBefore} -> ${strokesAfter}${laserOk ? '' : '  FAIL'}`);
}
await browser.close();
cleanup();
process.exit(process.exitCode ?? 0);
