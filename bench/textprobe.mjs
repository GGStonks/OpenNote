// The page's own text layout, for bench/ui.mjs --only textlayout (docs/native-editor.md S3): opens
// the app (served by the bench) in Chromium or WebKit, adds the note given, opens it, gives its text
// boxes the test font files given (@font-face from the files themselves, so every engine and Rust
// lay out with the very same files), and writes, per box and paragraph, where each line starts
// (UTF-16 offsets, from each character's rectangle) with the width, size, line height and style
// the page used. WebKit runs in Microsoft's Playwright image (its libraries are not this PC's).
//   node bench/textprobe.mjs --browser chromium|webkit --url <app> --in <in.json> --out <out.json>
//   node bench/textprobe.mjs --browser … --pairs --out <out.json>: where the engine may break a
//   line between two printable ASCII characters (each pair, after an 'a', in a box too narrow for
//   anything, `overflow-wrap: normal`), and a hyphen before a digit after each ASCII character
//   (the rule that keeps "-1" together): crates/text's table is made from it.
// in.json: { note, fonts: [{ family, weight, style, path }], families: { <boxId>: family } }
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';

const arg = (n) => process.argv[process.argv.indexOf(`--${n}`) + 1];
const require = createRequire(import.meta.url);
const pw = require(process.env.PLAYWRIGHT_CORE ?? '/home/ds/AI/camofox-browser/node_modules/playwright-core');
const engine = arg('browser');
const browser = await pw[engine].launch(process.env.CHROMIUM_PATH && engine === 'chromium' ? { executablePath: process.env.CHROMIUM_PATH } : {});
const page = await browser.newPage({ viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.argv.includes('--pairs')) {
  const out = await page.evaluate(() => {
    const chars = [];
    for (let c = 0x21; c <= 0x7e; c++) chars.push(String.fromCharCode(c));
    const host = document.createElement('div');
    document.body.appendChild(host);
    const test = (s, at) => {
      const d = document.createElement('div');
      d.style.cssText = 'width:0;white-space:pre-wrap;overflow-wrap:normal;word-break:normal;font:16px monospace;line-break:auto';
      d.textContent = s;
      host.appendChild(d);
      return () => {
        const r = (i) => { const g = document.createRange(); g.setStart(d.firstChild, i); g.setEnd(d.firstChild, i + 1); return g.getClientRects()[0].top; };
        return r(at) > r(at - 1) + 2;
      };
    };
    const pairs = [], hyph = [];
    for (const a of chars) for (const b of chars) pairs.push([a + b, test('a' + a + b + 'a', 2)]);
    for (const z of [...chars, ' ']) hyph.push([z, test('a' + z + '-1a', 3)]);
    return { breaks: pairs.filter(([, f]) => f()).map(([p]) => p), hyphenDigitAfter: hyph.filter(([, f]) => f()).map(([z]) => z) };
  });
  writeFileSync(arg('out'), JSON.stringify({ engine, version: browser.version(), ...out }));
  await browser.close();
  process.exit(0);
}
const input = JSON.parse(readFileSync(arg('in'), 'utf8'));
await page.goto(arg('url'));
await sleep(2500);
await page.evaluate(async (n) => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('OpenNote_Database'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  await new Promise((res, rej) => { const tx = db.transaction('notes', 'readwrite'); tx.objectStore('notes').put(n); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}, input.note);
await page.reload();
await sleep(1500);
// Opened at exactly 100 % (the saved view: one CSS px two device px, no zoom between WebKit's
// layout and the screen), set after the reload (leaving, the app saves its own).
await page.evaluate((id) => localStorage.setItem('opennote_note_views_v1', JSON.stringify({ [id]: { zoom: 1, cx: 0, cy: 0, fit: null, at: Date.now() } })), input.note.id);
await page.getByText(input.note.title).first().click();
const ids = input.note.pages[0].textBlocks.map((t) => t.id);
await page.waitForSelector(`[data-text-id="${ids[ids.length - 1]}"]`, { timeout: 30000 });
const faces = input.fonts.map((f) => ({ ...f, data: readFileSync(f.path).toString('base64') }));
const out = await page.evaluate(async ({ faces, families, spanFamilies, ids }) => {
  const css = faces.map((f) => `@font-face{font-family:'${f.family}';font-weight:${f.weight};font-style:${f.style};src:url(data:font/ttf;base64,${f.data}) format('truetype')}`).join('\n');
  const st = document.createElement('style');
  st.textContent = css;
  document.head.appendChild(st);
  for (const id of ids) {
    const box = document.querySelector(`[data-text-id="${id}"]`);
    box.style.fontFamily = `'${families[id]}'`;
    // A run in another typeface: its test font.
    for (const sp of box.querySelectorAll('[data-f]')) sp.style.fontFamily = `'${spanFamilies[sp.dataset.f]}'`;
  }
  await Promise.all(faces.map((f) => document.fonts.load(`${f.style} ${String(f.weight).split(" ")[0]} 16px '${f.family}'`)));
  await document.fonts.ready;
  await new Promise((r) => setTimeout(r, 500));
  return ids.map((id) => {
    const box = document.querySelector(`[data-text-id="${id}"]`);
    const paras = [...box.querySelectorAll('.on-p')];
    const cs = getComputedStyle(paras[0] ?? box);
    // Per paragraph: where lines start, and each line's width (its characters' extent, spaces
    // at its end left out), in CSS px of the box (unscaled by the view's zoom).
    // The view's zoom: the box's drawn width over its exact one (offsetWidth rounds).
    const scale = box.getBoundingClientRect().width / parseFloat(getComputedStyle(box).width) || 1;
    const widths = [];
    const lines = paras.map((p) => {
      const starts = [0];
      const lw = [];
      let prev = null, at = 0, left = null, right = null;
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (let j = 0; j < node.length; j++) {
          const r = document.createRange();
          r.setStart(node, j);
          r.setEnd(node, j + 1);
          const rect = [...r.getClientRects()].find((q) => q.width > 0 || q.height > 0);
          if (rect) {
            if (prev !== null && rect.top > prev + 2) {
              starts.push(at + j);
              lw.push(left === null ? 0 : (right - left) / scale);
              left = right = null;
            }
            prev = rect.top;
            if (!/\s/.test(node.data[j])) {
              left ??= rect.left;
              right = rect.right;
            }
          }
        }
        at += node.length;
      }
      lw.push(left === null ? 0 : (right - left) / scale);
      widths.push(lw);
      return starts;
    });
    const fs = parseFloat(cs.fontSize);
    // Each paragraph's height and the box's content (CSS px of the box).
    const heights = paras.map((p) => p.getBoundingClientRect().height / scale);
    const height = (paras[0]?.parentElement.getBoundingClientRect().height ?? 0) / scale;
    return { id, family: families[id], heights, height, markers: paras.map((p) => p.dataset.marker ?? ''), width: paras[0] ? parseFloat(getComputedStyle(paras[0].parentElement).width) : 0, // exact (clientWidth rounds: a 137.5 px box read 138)
      fontSize: fs, lineHeight: parseFloat(cs.lineHeight) / fs, weight: Number(cs.fontWeight) || 400, italic: cs.fontStyle !== 'normal', lines, widths };
  });
}, { faces, families: input.families, spanFamilies: input.spanFamilies ?? {}, ids });
// --shots: each box named in `shots` alone on the page (the others hidden), photographed with a
// little room around it; where it lies, so Rust's drawing can be laid on it (bench/ui.mjs).
const shots = {};
for (const id of input.shots ?? []) {
  const where = await page.evaluate((id) => {
    for (const el of document.querySelectorAll('[data-text-id]')) el.style.visibility = el.dataset.textId === id ? '' : 'hidden';
    // The editor's own controls (top bars, dock, floating pills) out of the photo.
    for (const el of document.querySelectorAll('[data-editor-bar], [data-tool-dock], .glass-pill')) el.style.visibility = 'hidden';
    const el = document.querySelector(`[data-text-id="${id}"]`);
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { rect: [r.left, r.top, r.width, r.height], zoom: r.width / parseFloat(getComputedStyle(el).width) };
  }, id);
  await sleep(60);
  const again = await page.evaluate((id) => { const r = document.querySelector(`[data-text-id="${id}"]`).getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }, id);
  // A box over the gap between two pages shows the desk through it: not comparable.
  const onOnePage = await page.evaluate(([l, t, w, h]) => [...document.querySelectorAll('[data-sheet]')].some((s) => { const r = s.getBoundingClientRect(); return l >= r.left - 0.5 && t >= r.top - 0.5 && l + w <= r.right + 0.5 && t + h <= r.bottom + 0.5; }), again);
  const [l, t, w, h] = again;
  const clip = { x: Math.floor(l) - 4, y: Math.floor(t) - 4, width: Math.ceil(w) + 8, height: Math.ceil(h) + 8 };
  const png = await page.screenshot({ clip });
  shots[id] = { png: png.toString('base64'), clip: [clip.x, clip.y, clip.width, clip.height], rect: again, zoom: where.zoom, dpr: 2, onOnePage };
}
writeFileSync(arg('out'), JSON.stringify({ engine, version: browser.version(), boxes: out, shots }));
await browser.close();
