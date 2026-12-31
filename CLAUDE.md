# OpenNote — notes for Claude

## The ink engine

`src/ink/engine/` (Nib: `nib.ts`, `liveStroke.ts`, `geometry.ts`, `index.ts`) is the handwriting
model. The owner wants it as good as possible: it is changed whenever a change makes the ink
measurably better. Tag `nib-engine-v1` is the original (OpenNote 1.8.5), the baseline to compare
with. Changes so far: 2.9.2 `polyFit0` solves in preallocated buffers with plain products (5.7x
faster, output within 3e-11 px of Nib v1).

- An engine change shows its gain on the owner's recordings and loses nothing elsewhere: run
  `bench:look` (accuracy, wobble, end while writing, live = finished point for point), `bench:hooks`,
  `bench:overshoot`, `bench:leadend` and `bench:pen` (synthetic strokes with ground truth) before and
  after, and put the numbers in the commit message. A trade (better here, worse there) is the owner's
  call: show it and ask.
- `npm run test:engine` compares the engine's output (live, finished, nibStroke) on fixed strokes with
  `bench/engine-golden.json` to 1e-4 px, and `npm run build` runs it first: no engine change reaches a
  build by accident. After a deliberate change that passed the benches, regenerate the reference
  (`npm run test:engine -- --update`) in the same commit as the change; never to make a difference
  nobody can explain go away.
- `.claude/settings.json` allows agent edits to `src/ink/engine/**` and the reference; to let
  Claude work on the engine the owner moves those entries from `deny` to `ask` (each edit then waits
  for the owner's confirmation).
- The live stroke must stay the finished stroke (`bench:look` live = finished), and the engine
  self-contained (nothing in it imports the app). Features that need ink (shape tools, retracing,
  Android, …) use it through `src/ink/engine/index.ts` (`NibModeler`, `nibStroke`, `LiveStroke`,
  geometry helpers).
- The engine must behave the same on iPad (iOS shell 240 Hz samples, `src/ink/nativePencil.ts`) and
  Android (Chromium coalesced pointer events): platform differences are handled in the input layer
  (`src/components/CanvasPage.tsx`), never inside the engine.

## Rust in the app (opennote-rs branch)

The branch's builds (`X.Y.Z-rs`, GitHub prereleases only) carry the Rust library `crates/native`
into the app: the iOS shell links it statically (`scripts/build-ios.sh`, `rust` command of the
`opennote` handler), Android loads `libopennote_native.so` (`OpenNoteRustPlugin`, built into the
git-ignored jniLibs by `scripts/build-rust.sh`: run it before an Android build, or the plugin
reports the library missing and the page stays on TypeScript). One framed call for both
(crates/native/src/lib.rs), `src/services/rustCore.ts` the page's side, binary both ways: iOS
POSTs to `opennote://app/__rust/<method>` (ONSchemeHandler), Android posts array buffers to
`OpenNoteRustPort` (addWebMessageListener). Base64 through the message bridge is only the fallback
(old WebViews, a failed POST): on a Galaxy Tab A8 it spent ~1.5 s moving a 54,000-point request,
more than Rust's own work (1.7 s, against TypeScript's 3.1 s on the main thread). Rust compiled to
WebAssembly was measured too: barely faster than TypeScript in V8 (2.2 against 2.4 µs per point;
native 1.1), its `exp`/`atan2` are software there. The logs say which route (`via`). Rust computes every stroke's
drawn line (`strokeGeometry`'s cache, `prepareGeometry`) before the GPU ink is prepared
(usePinchInk) and before a thumbnail is drawn (thumbCache), off the main thread; the live line
while writing stays TypeScript. That line must be TypeScript's point for point:
`crates/ink/tests/reference.rs` against `npm run bench:rustref -- bench/rust-ref/ink.json` (every
kind of stroke), and Rust ports `Math.hypot` as `js_hypot` (libm's last bit flipped a smoothing
window). In the apps Rust always prepares the lines (3.0.3 removed the "Rust ink preparation"
switch and the "Rust check" that compared both); TypeScript computes them only where the library
is missing (the browser) or a call fails. Each preparation is `rust-geometry` in the crash report. `npm run bench:ui -- --only rustcore` (alone:
a stand-in iOS shell answering with the real library, binary; `BENCH_RUST_VIA=base64` the fallback), `crates/native/tests/jni/run.sh` (the JNI
entry point from a JVM). On 2026-11-12 the headless emulator (`on20x9`, swiftshader or guest GPU)
crashed as this build started (qemu itself, exit 139): the Android side is checked from the JVM. On
2026-12-30 it ran the app and its native canvas (`-no-window -gpu swiftshader_indirect
-no-snapshot-save`): touches with `input touchscreen|stylus swipe`; its first use of the live canvas
stalls the UI thread ~1.5 s (shader compilation in software), which no device does. On 2026-12-31 it
crashed (exit 139) each time the pages panel opened over the canvas: `-gpu host -no-snapshot` does not.

## Native live ink

In the apps, the stroke being written is also drawn natively above the web view (lower pen latency):
`src/ink/nativeInk.ts` sends LiveStroke's points to `ios-native/OpenNoteShell.m` (`ONInkView`) and
`android/.../OpenNoteInkPlugin.java`. Each stroke has an id: the shells keep a finished stroke on
screen (also while the next is written) until its own `e,id`, plus ~60 ms, as the page's copy
reaches the screen after the page's frame (clearing earlier made ink blink at 60 fps).
`npm run bench:ui -- --native --only pen` checks every stroke is ended by id.
While the pen is down the shells also draw a lead, from the modelled line's end to the stylus's
newest sample while it presses (> 2% force; dropped on a move without force). The engine's
finished line ends short of it (median 1.4, p90 6 page px on real recordings, `npm run
bench:leadend`), so dropping the lead at lift pulled the ink's end back, several screen px zoomed
in. Now the shells keep it until the page's `f,id,…`: the page tracks the same lead
(`nativePencil.lead`) and the finished stroke runs straight on to it (`Stroke.penEnd`: its last
point is that sample, not modelled; `penEnd()` / `strokeGeometry` in strokeRenderer.ts, after the
smoothing). Never drop the pen end or the lead at the lift to stop an "overshoot": the stroke then
stops short of the pen (`npm run bench:leadend`: median 1.3, p90 5.5, max 21 page px), as a
2.9.4-rs commit did. At the lift the page sends the stroke it saves (`f,id,x,y,r,…`:
`strokeGeometry`, pen end included) and the shells show exactly that in place of their live line,
whose end was the engine's provisional tail: the end used to jump, zoomed in, when the page's copy
took over a few frames later (`l,id[,x,y]` is still understood, from older pages).
`--native --only leadend` checks the message and the stored stroke; `--native --only inkplace` that
the shell and the page put the same page point at the same screen point at every zoom.
On the opennote-rs branch the shells compute the pen's line themselves, in Rust, from their own
samples (`r` instead of `b` + `u`: crates/native/src/live.rs, `ONInkView` / `InkOverlay`): the line
reaches the pen on every touch event (iOS 240 Hz) instead of a page frame later, behind a shorter
lead. The page sends `r` once per stroke made of shell samples (`d.nativeSeen`) when the shell has
`rustInk` (iOS `OpenNoteNative.rustInk`, Android `OpenNoteInk.rustInk()`): the canvas's rect, page
size, nativePencil's clock offset and the stroke's first sample's time, as exact numbers; the shell
feeds Rust the very numbers it sends the page (formatted, parsed back) and repeats the page's
arithmetic (`toPoint`, `ingestSamples`), so its line is the page's (`--native --only rustlive`: the
`u` line and the Rust line on the same samples, 1,011 points, equal to u's 0.01 rounding). Since
3.0.14 `r` also carries the pen's style and stored width, and at the pen's lift the shells show
the finished line themselves (`opennote_live_finished`: the session keeps the points the page
stores, and the page's `f` numbers before their rounding), so it no longer waits a page frame for
`f` (which then replaces it with itself); a `d` (a snapped stroke) ends the session first.
`--native --only rustlive` also checks the saved stroke's points (exact) and `f` against Rust. Finger
strokes, dashes and shapes keep `b` / `u` / `d`. `crates/native/tests/live.rs` (the session against
the reference's live lines), `tests/jni/run.sh` (the Android entry points).
Shapes being drawn (Draw tool, snapped strokes) are sent whole on every event (`d` messages,
`src/ink/inkRecorder.ts`); `npm run bench:ui -- --native --only shapepen` measures the page's side.
The Draw tool's free curve is densified like the pen, and when the pen lifts the shell is sent the
finished curve (the spline) before it clears: shown with the page's for two frames, the live line
doubled the curve where they differed. `--only curveshots --shots <dir> [--native [--late] | --web]`
(fast curves with simulated shell Pencil samples, or web events only).
Both shells mirror the engine's capsule geometry (`addCapsule`);
if the engine's look ever differed from them, the fix belongs in the shells, never in the engine.

On Android the overlay is a surface of its own (`InkOverlay` extends SurfaceView, above the window,
its layer hidden while there is no ink): as a view in the web view's window every sample made
Android draw the whole page again (Galaxy Tab A8 while writing: 44 `WebViewFunctor::drawGl` a second,
23 ms a frame; now none, 5 ms). For the same reason nothing over the canvas animates for ever: the
frame-rate badge's pulsing dot (CSS `animate-pulse`) redrew the page 60 times a second at rest and
held zooming at 41 fps (59.5 without it). `MainActivity.dispatchTouchEvent` asks for unbuffered
touches while the canvas shows: they reached Rust 21 ms late, now 2.3.

## Frame rate

Never assume 60 fps. `src/services/frameRate.ts` measures the rate the page actually gets (the
highest run of frames seen, after start-up and on each return to the screen); work done a slice per
frame (tile painting, GPU ink preparation) is sized from `frameRate.frameMs`, and animations use
elapsed time. iOS: the shell lifts WebKit's "near 60 fps" cap where the display is faster than
60 Hz (`OpenNotePageRate` "auto"); if the page then measures under 50 fps (outside Low Power Mode)
it is recorded and the next start keeps the cap. Settings > Diagnostics > Page frame rate overrides.

## Native pinch (iOS)

On a 120 Hz iPad Pro every page drew at 30 fps, even an idle one (Settings > Diagnostics >
Frame-rate test), while native scrolling was unaffected. The suspected cause is the shell lifting
WebKit's "near 60 fps" page rendering (WebKit then labels refreshes 120/s and serves the page every
other one); since 2.3.9 that is opt-in (Diagnostics toggle, next start). WebKit also forces 30 fps in
Low Power Mode / under heat. A pinch is drawn by the page (60 fps since 2.3.9), and in Low Power
Mode (`shellDrawsPinch` in useViewport.ts) the iOS shell shows a snapshot of the canvas area and
scales it on every finger event (`src/editor/nativePinch.ts` → `ONPinchOverlay` in
`ios-native/OpenNoteShell.m`), as native scroll views zoom. The snapshot, on the desk's colour,
is the only picture: the page stays still under it (scaling it too showed it out of step at the
edges). The page keeps the gesture logic, draws the new zoom when the fingers lift, then tells the
shell where the content really landed (the snapshot glides there and goes). `npm run bench:ui -- --only nativepinch` (alone) checks the
messages and that the snapshot's last position matches the drawn page.

Over the native canvas (on in the apps since 3.0.3: iOS skips it for the one run after a native
crash, Android uses GLES on Malis before Valhall (Midgard, Bifrost: `mali_before_valhall` in
canvas_service.rs; 3.0.8-3.0.9 put a Galaxy Tab A8's Mali-G52 on Vulkan: filled shapes black,
strokes off their place while scrolling, the app ended a second after a note opened) and, until
the next app version, after a run that ended while the canvas drew in front (`OpenNoteRustPlugin`
`drawing` marker, cleared when the app leaves the front or the surface goes, so neither background
kills nor closing it from the recent apps count, nor does an update: the one to 3.2.3, installed
with a note open, put an Oppo's Adreno 610 on GLES; that tablet's
end left no exit record naming a native crash) or in a native crash (until 3.0.7 any abnormal
end, the system's background kills included, switched it to GLES for good: most devices drew on
the far slower GLES); the page draws the browser,
and whenever the canvas fails, `canvas-fallback`) none of this applies:
two fingers move the Rust camera (`crates/viewport`, a port of useViewport.ts's gestures and
viewportMath.ts, rust/DECISIONS.md ADR-006), handed the fingers by the shells (iOS `ONWindow
sendEvent:`, Android `MainActivity.dispatchTouchEvent`: every sample with its own timestamp,
coalesced / historical ones included) and advanced by the canvas's render thread to each display
frame's presentation time, the fingers resampled 8 ms before it, at the display's best rate (the
iOS display link asks it all the time), in Low Power Mode too (no snapshot); the page
mirrors the camera the shell pushes (`window.__opennoteCamera`, one at a time), reports the camera
it put on its DOM (`viewportShown`) and sends its own views to it. The canvas draws the camera the
DOM shows (ADR-008: text, formulas, the selection and the ink move as one), unless the DOM is more
than six page frames behind. A change to the page's gestures is made in both. `npm run bench:ui --
--native --only rustcamera`, `--native --only cameracoherence [--big N]`; each gesture's crash-log
`pinch` entry says `gl: 'rust'`, with the frame rate achieved (`fps`), the display's best (`hz`),
the link's interval (`linkMs`), how far the canvas trailed the newest camera (`trailP50`,
`trailMax`) and the ticks it went on without the DOM (`alone`). A canvas that does not draw (no
host, nothing presented, frames failing) hands the note back to the page (`canvas-fallback`).

Smoothness lives in the camera, which the DOM and the canvas share; never in one of them only.
- No filter after the camera: 2.9.13 put One Euro filters on the canvas's drawn camera, so while
  it moved the ink lagged the DOM (up to 47 device px through a long pinch; the lasso hit-tests the
  DOM). `cameracoherence` must show DOM vs canvas p50 under 1 device px for every gesture.
- The page places its DOM from the laid-out corner (useViewport `laidOutCorner`: the transform it
  wrote last taken off getBoundingClientRect) and scales from the laid-out zoom (`laidOutZoom`,
  re-applied when React lays out a committed zoom): 3.0.1 measured with its own transform on, and
  the content shook between two places every frame (DOM vs canvas p50 588 px on a pan).
- No delay on the fingers: each tick places a slow finger on the least-squares line through its
  last `FIT_SAMPLES` (4) samples at the frame's time (viewport_service `process`, `line_at`): no
  lag at a steady speed, a position every frame though touches and frames beat (0, 1 or 2 samples
  in a frame), never a step back while the finger moves (direction and stillness from the last
  `STILL_SAMPLES` (12): over 33 ms a 10 px/s finger's samples can repeat); fast fingers blend into
  the two-sample extrapolation by their fitted speed. When a pinch's finger lifts, every finger
  takes its real last place first (the zoom ends where the fingers did; the release spring starts
  from the frame shown, `Viewport.shown`). 3.0.2 resampled slow fingers an interval in the past
  instead: +4.8 ms on the owner's iPad (trail p50 11.4 -> 16.2 ms). Tests:
  `a_slow_pan_on_120hz_touches_steps_evenly_without_lag` (step spread per speed, 2.9.13's figures
  beside), `micro_movement_pan_is_subpixel_smooth`; `--native --only rustcamera` (zoom in and back
  in land exactly on the page's own gestures).
- Each gesture's crash-log `pinch` entry says where the render thread's ticks went (`workP95`,
  `workMax`: the whole tick; `cameraMax`: the camera's step and its lock; `uploadMax`: scene
  uploads; `lockMax`: the wait for the canvas's lock; `acquireMax`: the wait for a drawable, the
  display's, not the CPU's; `gpuLate` / `drained`: ticks skipped by the pacing below; `linkMax`:
  the longest display-link interval; `held`: ticks where the camera moved but the canvas kept its
  picture, waiting for the DOM; other ticks not `drawn` had nothing new, as a two-finger undo tap):
  a tick over a frame misses a refresh. Read it before guessing at dropped frames.
- The canvas never queues frames deep behind the GPU or the display (canvas `host.rs` `Pace`): a
  tick with two frames still on the GPU draws nothing (`gpuLate`), and after a wait over
  `BACKLOG_FRAMES` (1.5) display frames for a drawable the next tick is skipped (`drained`; a skip
  that does not shorten the next wait stops skipping for `DRAIN_PAUSE`, 30 s: at 1 s a canvas
  composed at 60 Hz drained every second, 164 times in one pinch, holding it at 60). One
  frame in flight, and a one-frame wait, are the ordinary pipeline: 3.0.4-3.0.6 skipped on those
  (`gpuLate` 49, `drained` 44 in one pinch, drawn 203 of 304: WebKit's drawing shares the GPU and
  delays the canvas's frames by part of a frame when the page lays out). 3.0.3, with no pacing:
  `workP95` 16.9 ms after seconds at rest, every tick waiting two refreshes in `nextDrawable`.
  Each pinch entry's `drawnFps` is the frames drawn per second (`fps` counts display-link ticks).
- WebKit leaves the open note in stages (docs/native-editor.md, rust/DECISIONS.md ADR-011). Its
  first step: the page follows the camera only while it shows what the canvas does not draw
  (Layout `follow`, Editor: text boxes, formulas, TikZ, a selection, a box being edited). A page
  that does not follow is not waited for (the canvas draws the newest camera), never rebased,
  pushed the camera only as it starts moving and at rest (viewport_service `poll`), and hides
  its content while the camera moves (useViewport `out`; a touch on it places it first).
  `a_page_that_does_not_follow_is_neither_waited_for_nor_pushed_each_frame`; `--native --only
  rustcamera` (without `--latex`: the page hidden while moving, exact at rest; with it: follows).
  What the page still draws goes while the note moves: page numbers and bookmark ribbons. The line
  between two pages is the canvas's (`Paper::PAGE_LINE`, frame.rs, over the pages' pictures; not in the
  cast): the page's vanished with every scroll. The zoom pill's figure (ZoomFigure.tsx, its own store
  zoomFigure.ts: a new figure renders nothing else) needs the camera meanwhile: `poll` pushes it to a
  page that does not follow only while the zoom changes, every `ZOOM_PUSH_MS` (95). `--native --only
  glass` checks both while fingers move the note, the camera pushed as the shells do (`viewportPoll`).
  PDF pages are the canvas's since S1: PdfBackground asks for the whole page at the fit zoom and
  the part in view at the zoom once the view rests, as pictures placed under the sheet's ink
  (CanvasPage `pdfPictures`); a replaced drawing leaves the page's keys (`forgetImage`) and the
  canvas's files with the next scene (`collect_pictures`). Rust draws them (PdfBackground
  `drawNative` → rustCore `rustPdfPicture` → crates/native pdf_service.rs, hayro), and the library
  cards' previews (`rustPdfImage`). hayro draws only annotations that carry an appearance:
  pdf_annotations.rs draws the others as pdf.js does (3.2.0 showed annotated PDFs without their
  highlights). Whatever Rust cannot draw is an error, never a page with something missing: any
  hayro warning, a FreeText note without an appearance; pdf.js then draws that page (a JPEG on the
  paper; crumb `pdf-picture`). A picture Rust draws has no file the page could send again: rustCore
  `rustDrawn` keeps how to make each, for the canvas to ask when another page's scene collected it
  first (3.2.0 left such PDF pages blank). Rust holds the 4 PDFs used last (`PDFS_HELD`), none once
  the note closes. `--native --only nativepdf [--shots <dir>]` (fit, zoomed and preview against
  pdf.js's drawing, annotations, exactly one page left to pdf.js).
  Every PDF page's picture is in the scene from the start (pdfBases.ts), and the canvas has it drawn
  as it comes near (canvas textures.rs `prepare`: a screen ahead, what left the view dropped, a
  page first as a draft a third the size): asked for by PdfBackground alone, near the page's own
  view, which stays behind while fingers move the note, a hard fling showed 39% of the pages and
  blanks up to 2.7 s after it. `--native --only pdfscroll` (60 pages: 100% through each).
  Text boxes, formulas and TikZ are the canvas's too (services/blockPictures.ts): each block near
  the view is written as the SVG export writes it (`layerSvg`), drawn into a PNG at the zoom the
  view rests at and placed in its z-order as a picture (`blk:` ids, turned as the block); the page
  keeps the element for touches with opacity 0 (Blocks `native`) once the canvas has decoded it,
  and follows the camera only while a block near the view has no picture (CanvasPage
  `onBlocksNative`) or a box is edited (a selection's frame, handles and glow hide while the view
  moves, as the lasso bar). A picture drawn again at a new zoom
  keeps the old one under it until decoded (`prev`: never a blank block). TikZ on dark paper is darkened
  in its picture as the page's CSS filter darkens it (blockPictures `darkenTikz`: invert(1)
  hue-rotate(180deg) in sRGB, 0 difference from Chromium's filter; the picture keyed `ink|dark`). Each batch logs `block-pictures` (drawn, ms, slowestMs).
  The page asks whether the canvas has decoded a picture for ~21 s, and again whenever the view
  moves (CanvasPage, the scene's effect): the canvas decodes only what is near the view, and until
  2026-12-28 the page stopped asking for good after 46 s, so a formula come to later was drawn by
  both. Pictures sent but not decoded yet do not make the page follow the camera (`givenBlocks`).
  Android: `setTextZoom(100)` (OpenNoteInkPlugin): the system's font size stretched the page's text
  boxes and formulas (1.1x on the owner's tablet) but not their pictures.
  A formula's size measured as its note opens is saved without making the note newer (useNoteEditor
  `touched`): opening a note is no edit.
  Pictures are made ahead of the view (CanvasPage `drawBlocks`): Rust's text boxes for the whole note,
  nearest first, the page's own bitmaps up to a screen away (`TEXT_PICTURES`), never put off while the
  view scrolls; the page's own text goes only once the canvas has decoded those on the screen. Until
  3.2.6 they waited for the scroll to end: a fling showed 60-82 % of the text. Each box is Rust's as
  soon as its own check passes (`rustDrawsText`), 3 the same are enough for boxes without an element.
  A box keeps the height it was given (`BoxText.min_height`). `--native --only textscroll [--bitmaps |
  --auto] [--shots <dir>]`: the text through scrolls and flings, and the lasso every way it is used
  (pen, quick, left open, zoomed in, further down, finger). A quick closed lasso, or an "o", whose shell
  samples came late lost every point (`webAfterNative` took its end for its start).
  `--native --only nativeblocks [--shots <dir>]` (now and then, 3 runs in about 15 on 3.0.19 and
  3.1.1, the fit view ends with the page still showing its 5 blocks over the canvas's drawn
  pictures, `block-pictures` 5 of 5: not caught with the poll logged; run it again before chasing).
  Rust holds a copy of the open note (crates/native document_service.rs) and its undo history:
  useNoteEditor reports every change with its kind (rustCore `documentMirror`: commit, begin,
  preview, end, cancel, silent, undo, redo; CanvasPage `documentStart` when the note opens in the
  native canvas), each page whole once, then ordered edits of its four lists (items removed at
  their old indices, added at their new ones, by object; a reorder sends the page whole; pictures
  without pixels; a gesture's previews coalesced). Points travel and are kept packed (6 f64 per
  point in the call's data, storage/packedPoints.ts's layout, copied as it is from a stroke still
  packed; the fields as JSON with `n`): as JSON a 2,000-page note was 272 MB and 1.2 s to encode
  on this PC; packed, the bench's 2,000-page note (16,000 strokes) is made ready in 17 ms
  (`doc-page`, `--native --only cameracoherence --big 2000`). Rust keeps each stroke packed with
  its bounds (48 bytes a point) and turns into `Stroke`s only those a lasso's bounds meet. Rust's copy holds the whole note:
  its fields and its pages (sheets, `documentNote`, read from the editor through
  `setDocumentSource`) beside the content, so its history covers renames, bookmarks, page
  operations. Rust's history follows the editor's rules (a step per commit, even one no held page
  shows; a gesture one step, made net at its end: pieces its previews cut and cut again are not in
  it; silent sizes patched into the undo steps as the editor patches its snapshots; the editor's
  `silent` (the blank page after writing) goes with the newest step, `silentDoc`; a reorder is an
  edit, the items off the longest run still in order out and back in). Undo and redo are Rust's
  (S2 step 4): every object handed over carries the page's key for it (rustCore `itemKey`, `v`;
  a snapshot copy silentPage patched answers to its original's key), Rust answers with what to
  apply (`result`: list edits naming objects by key, with the fields silent changes set since, the
  note's fields), the page applies it to the note before (`applyResult`) and, when that is its own
  result object for object, shows that (useNoteEditor `history`: changes made while it waits run
  after it, in order); else its own, Rust's copy sent whole again (`doc-history` `exact: false`).
  `HISTORY_WAIT_MS` (400) without an answer: its own (`late`). The page's stacks still give the
  check and the fallback. `--native --only doccheck`: 34 answers applied, 0 differing, 0 late,
  longest wait 19 ms through the bench's stand-in shell. An eraser gesture's result is Rust's
  too (S2 step 3): useNoteEditor `endGesture`'s answer asks `documentErase` (the gesture done on
  the page as it was before it: kept strokes by key, pieces whole) and puts Rust's strokes in place
  of its own, when they are its own within 1e-6 px, before the gesture becomes a step; changes
  made meanwhile wait (`doccheck erasers applied`: 2 of 2, longest wait 118 ms). So is a
  selection's committed move, resize, stretch or turn (S2 step 5): useNoteEditor `commitPage`'s
  answer asks `documentTransform` (selected items whole, the rest by key) and commits Rust's items
  when they are its own within 1e-6 px (`doccheck transforms applied`: 4 of 4, longest wait
  30 ms), and a Draw tool stroke: CanvasPage's commit asks `documentDraw` (crates/shapes
  `draw_tool` on Rust's copy from the samples the page's tool was fed; the page's strokes by key,
  Rust's stroke whole) and commits Rust's stroke when it is its own within 1e-6 px (`doccheck draw
  tool applied`: 4 of 4, longest wait 9 ms), a stroke snapped by holding (`documentSnap`: pen,
  highlighter, Draw tool; `doccheck snaps applied` 4 of 4), a shape handle's drag
  (`documentHandle`: the page's snapping, crates/shapes `angle_snap` / `drag_handle`; 2 of 2) and
  the points of a pen or highlighter stroke made of the shell's samples (`documentPen`: CanvasPage
  keeps them as the shell sent them, Rust runs live.rs's session on them, `Live::add_at`;
  `doccheck shell strokes applied` 2 of 2). live.rs's densifier must stay the page's at every zoom
  (`crates/native/tests/live.rs` runs the references at 1x and 4x: a Rust-only threshold scaled
  by the zoom kept samples the page drops past 175 %). The lasso
  is answered from the copy (`documentSelect`; the page's selectInLasso when it cannot).
  `opennote_doc_check` = '1' also computes each lasso both ways (`doc-check`). and redoes each eraser gesture in Rust
  (crates/ink, on the page as it was before it: the gesture's changes taken back) against the
  page's result (`documentEraseCheck`, `doc-erase`; S2 step 3 in shadow), and each committed
  selection move, resize or turn (crates/shapes `transform_selection`: `documentTransformCheck`,
  `doc-transform`; S2 step 5), and each pen stroke snapped by holding the pen (crates/shapes
  `detect_shape` / `snap_width` / `adjust_snapped_shape` from the points the hold snapped:
  `documentSnapCheck`, `doc-snap`), and each Draw tool stroke (crates/shapes `draw_tool`, from
  the samples the page's tool was fed: `documentDrawCheck`, `doc-draw`). Erasers, transforms and
  Draw strokes take back the newest undo step when it is the
  last change (`before_last`). `--native --only
  doccheck`: 11 lassos before and after writing, then strokes, two held to snap (a line sized
  after the snap, a triangle), four with the Draw tool (a retraced curve, a loop, a line, a circle), two erases (whole strokes, precision), a move, a resize, a stretch
  and a turn undone and redone, every result Rust's own and the page's whole (`documentStatus`: checks, differ, whole).
  The native editor (crates/native editor_service.rs; nothing turns it on yet) edits the same copy:
  each edit is a step of the one history, kept for the page to take and save (`documentTake`,
  rustCore `documentNative`, useNoteEditor `native`), and Rust refuses the page's changes until it
  has (both are then kept). Its touches go through viewport_service `surface_point`: ink is stored in
  px of the note's whole surface (`pages[0]`), never of the page under the pen. Its strokes show at
  once: Rust changes the scenes the page sent (canvas_service `show_native_ink`, strokes found by
  the page's key: `itemKey` names a stroke to the canvas and to the copy alike), and does it again
  to a scene the page sends before it has taken the edit. `--native --only nativeedit`.
  The pen's eraser can be Rust's from its first sample (S3 step 9; AppSettings `rustEraser`, off by
  default, Settings > Diagnostics > Fast eraser, only shown where the shell has `shellEraser`): at the
  pointerdown the page sends `E` (nativeInk.ts) and does nothing more; the shell feeds its samples to
  crates/native eraser.rs, the render thread shows the ink going each frame, the page takes the one
  edit at the lift. Only with nothing of the page's on its way to Rust's copy (`documentInStep`: `E`
  takes another route and could overtake a commit). Every `E` is answered once: 'done' or 'refused'
  (the page then erases there itself). A change to the page's eraser is made in both. `--native --only
  shellerase [--part stroke|partial|rest]`: the same ink left as by the page, main thread 4.3 s ->
  0.1 s for a 1.2 s zigzag at CPU 4x.
  Text in Rust (docs/native-editor.md S3, crates/text, cosmic-text 0.19.0 pinned): cosmic-text
  only shapes; lines are broken in crates/text by WebKit's own procedure (`nextBreakablePosition`),
  not Unicode's alone nor cosmic-text's wrapping: after every space (spaces hang at the line's
  end, pre-wrap), between printable ASCII characters by WebKit's table (`ascii_breaks.rs`,
  generated from WebKit itself: `--only textlayout --pairs [--write]`; WebKit 26.5 breaks after a
  hyphen before `! $ ) / : ; ? ] }` where Chromium does not), Unicode's rules (UAX #14) where
  either character is not ASCII, never at a no-break space; a word too long for a line broken by
  grapheme. `--only textlayout` (no `--native`): ~300 plain boxes in four test fonts given as the
  same files to the browsers (@font-face) and to Rust, line starts compared in Chromium (this PC)
  and WebKit (Microsoft's Playwright image `mcr.microsoft.com/playwright:v1.62.1-noble`, Docker:
  WebKit's libraries are not CachyOS's), bench/textprobe.mjs measuring. Read box widths exactly
  (getComputedStyle: clientWidth rounds, a 137.5 px box read 138). In the app only behind the
  native crate's `text` feature (the bench's stand-in shell), not yet in the shells' builds.
  Rich text too (step 2): runs shaped in their own weight, slant, size and typeface, list
  markers numbered as richText.ts `listMarkers` (checked against the page's `data-marker`),
  paragraphs indented by RICH_TEXT_CSS (2.1 em a level; 1.7 em beside a number, letter or
  checkbox, 1.25 em beside a bullet); in a list aligned center or right the marker is inline
  (its width, at least 1 em, a checkbox 1.1 em, + 0.45 em) and, an atomic inline, may be broken
  after: when the first word does not fit beside it the marker stands alone (`markerAlone`).
  `--only textlayout`: 508 boxes (200 rich, seeded): WebKit 508 / 508; Chromium 507 (one line of
  math signs Chromium measures narrower than WebKit and Rust). Heights as WebKit computes them:
  each line as tall as its inline boxes around their baseline, each box from its run's first font
  (a fallback glyph does not make the line taller), in 1/64 px (`LayoutUnit`: the line height
  truncated to it, ascent and descent rounded to whole px, half the leading truncated); the
  paragraph's min-height and a checkbox's 0.18 em on the same grid: 508 of 508 boxes, every
  paragraph and the box, 0.000 px off.
  Drawn by Rust too (step 4, crates/text render.rs: swash glyphs, zeno shapes): background and
  rounded corners, lines at their baselines (rounded to the screen's device px, where WebKit
  snaps them: the box's own sub-pixel origin goes in), alignment, colours, markers beside the
  text or inline, checkboxes (their border in whole device px, rounded down, as WebKit draws
  it), a checked item at 55 % and struck through; underline and strike-through as WebKit draws
  them (measured on WebKit 26.5, every test font at 12-28 px, the fonts' own metrics do not
  place them): font size / 16 thick in whole device px, the underline from 1 CSS px below the
  baseline, the strike-through's top ⌊0.3 x ascent + thickness / 2⌋ above it, a rule running on
  over the spaces a wrapped line ends with (each glyph's decorations in its cosmic-text
  `metadata`). `--only textlayout --draw
  [--shots <dir>]`: each 7th box alone in WebKit at exactly 100 % (the probe sets the note's
  view), photographed and laid under Rust's drawing, scored inside the box (not boxes over a gap
  between pages): ink centroid 0.325 device px off on average, 0.99 at most, ink mass 1.004x
  (passes at 0.4 / 1.0 / 8 %; DejaVu Sans's FreeType hinting in WebKitGTK is the last tenths;
  Chromium's drawing is printed for information only).
  In the canvas (step 4b): with the text engine in the library (`info` lists `textPicture`: the
  bench's stand-in shell and, since step 3, the apps' builds, scripts/build-rust.sh) each text box near
  the view is drawn by Rust from its copy of the note (blockPictures `rustBlock` → rustCore
  `rustTextPicture` → crates/native `textPicture`), a picture with no file (picture.rs
  `Kind::Drawn`, `rust-text:<n>` among the page's picture keys) drawn again by the library's
  worker at the size the zoom needs, as an SVG: sharp at any zoom, never drawn again by the page
  for a zoom (`anyZoom`). Its typefaces are the page's CSS stacks (textStyle.ts `fontStack`)
  resolved in the font database as a browser picks (crates/text `resolve_family`). Without it,
  the page's bitmap as before. `--native --only nativeblocks` (pictures `drawn`: Rust's).
  The devices' fonts (step 3): fontdb finds none on iOS or Android by itself (iOS takes its Linux
  branch); crates/text loads the folders the font census found readable (`IOS_FONTS`: 263 files
  in /System/Library/Fonts and FontServices' PingFang, 3.1.1's report; `ANDROID_FONTS`:
  /system/fonts, /product/fonts), mapped not read, and sets the generic families as each web view
  resolves them (`system-ui` San Francisco's hidden family on iOS, Roboto on Android; `font-census`
  lists how each of TEXT_FONTS resolves). Rust draws the text boxes in the apps only once the
  device's own check trusts it (rustCore `textTrusted`): until then each box near the view is
  drawn by the page and laid out by Rust from its copy against where WebKit started the lines of
  the page's own element (blockPictures `domLines`, crates/native `textCheck`: each line's start, and
  its width within 0.6 %, the reply's `wider`), counted per
  app version in localStorage `opennote_text_check_v2`: 8 boxes the same and none differing turn
  it on, a difference keeps it off (`text-check` / `text-checks` crumbs); `opennote_rust_text`
  '1' / '0' overrides. `nativeblocks` runs the check first (this PC's Chromium: 2 of 2), then
  forces it.
  Fonts drawn for their size (crates/text optical.rs): a browser sets the `opsz` axis to the CSS
  font size and applies Apple's `trak` table; cosmic-text does neither, so San Francisco's text came
  out 2-3 % wider in Rust's picture than in the page's element, and a text box shrank as the lasso
  took it (the element shows while it is dragged) and grew back when let go (until 3.2.7).
  `--only textlayout` compares each line's width too, Adwaita Sans standing in for San Francisco (an
  `opsz` axis; Chromium only, WebKitGTK sets no optical size).
- The pen pins the camera (crates/viewport `Viewport::pen`, viewport_service `pen`): when the
  Pencil / stylus touches the glass the camera stops where it shows (a palm taken for a scroll, a
  glide, a pinch's zoom, a settle: committed as shown, within the zoom's and scroll's limits; a
  stretch past an edge is let go), the fingers down are dropped without a fling and none is taken
  until the pen lifts. The shells call it before the page hears of the pen (iOS `forwardPencil`,
  Android `OpenNoteRustPlugin.onPen` from dispatchTouchEvent) and evaluate the camera it returns
  ahead of the pen's samples; the page places a camera at rest as soon as it is pushed
  (useViewport `placeAtRest`, `cameraFeed.onPush`), before the pen's pointerdown picks its page and
  measures the canvas. Ink is read through the camera: one moving under the pen bent the stroke
  (`--native --only penpin`: a straight 300 px pen line written during a glide saved 125-1350 page
  px bent; pinned, 0.000 px and where the pen was). After a zoom the Rust camera committed,
  React's layout effect places the mirrored camera again (`placeRust`): `applyAnchor` cleared its
  transform, and the content sat up to 0.5 px off the camera for a frame (a pen landing then
  started its stroke off by that much). Tests: gestures.rs `the_pen_*`,
  `the_pen_pins_a_moving_camera_and_the_page_hears_of_it_first`.
- The hand resting to write is not a finger (viewport_service `touch_sized`, by the contact's radius:
  iOS `majorRadius`, the sixth number of each sample). Recorded on the owner's iPad Pro
  (`crates/native/tests/data/palm.json`): fingertips 10-42 px, a flat thumb in a pinch 52-63, the hand
  42-115, sliding up to 38 px before iOS cancels it (9-160 ms). Until 3.2.2 one finger scrolled from
  its first px whatever its size, so 8 of 17 landings moved the page ("everything jitters"). From
  `PALM_RADIUS` a contact never moves the camera, nor does what landed with it or while it is down (a
  finger down longer is the other hand's, and goes on); it stops a glide. From `BROAD_RADIUS` it waits
  for a fingertip beside it (a pinch) or 200 ms. Fingertips are taken as before, without a delay.
  Android sends 0 (not known: `getTouchMajor` is not measured on the devices). On the page a wide or
  cancelled touch is no finger tap (useViewport): two of a palm's contacts undid the last stroke
  (`--only palmtap`). `a_hand_resting_to_write_leaves_the_page_still_and_fingers_move_it`.
- Two fingers' samples come one after the other: between those of one moment a fast scroll's spread
  is off by a whole step, taken for a pinch until 3.2.5 (each hard two-finger fling zoomed out by a
  tenth). A pinch engages once the other finger's sample, or the same one's next, shows it too
  (`Pinch::seen`). Both lifting at once keep their speed (`lifted`): the flick stopped dead. In the page's
  gestures too. `two_fingers_flung_together_do_not_zoom`.
- Three fingers or more (a palm, the three-finger redo tap, the system's gestures) leave the
  content still: no pan, no glide (crates/viewport `moved` and useViewport's onMove alike;
  `three_fingers_or_more_leave_the_page_still`). A gesture whose camera moved less than
  `MOVE_SLOP` (3 view px) is not recorded (record.rs: taps and resting fingers were most of
  `fpsDrops`), and one still open after `AWAY_MS` (1 s) without display frames ends at its last
  tick (a scroll once spanned 29.6 s in the background).
- Every gesture is recorded: `kind: 'scroll'` for one finger (a scroll, or a fling with its
  glide), `'pinch'` for two (`fingers`). Until 3.0.8 only two fingers started a record: no scroll or
  fling was ever logged. Each entry says where its frames dropped: `startFps` (drawn fps over the
  first 200 ms), `worstFps` / `worstAt` (the worst 100 ms of movement, ms into the gesture: only
  windows where the camera moved or was stalled on 4 ticks in 5; null when there is none), `rampMs`
  (until the display link reached the display's best rate), `heldStart` (ticks of the first 200 ms
  where the canvas waited for the page), `moving` / `movingDrawnPct` (ticks where the newest camera
  moved, its place or zoom: a new camera seq for a flag alone is no move, and until 3.0.17 made
  each pinch's first tick read as held, `heldStart` 1; and the share of them drawn: a tick where
  it stood still has nothing to draw), `stalled`
  (ticks the camera held a finger still waiting for samples over three intervals late, counted
  only when the samples that came showed it had gone on moving: iOS sends none for a finger at
  rest; until 3.0.16 a rest mid-gesture counted, and scored `worstFps` 0, so every `fpsDrops`
  entry said 0), `arriveP50` / `arriveMax` (how long the fingers' samples took to reach Rust, ms:
  the main thread's delay; `late_finger_samples_show_in_the_gesture_record`: 33 ms bursts cost 24
  of 91 camera frames; `a_finger_resting_mid_pan_is_neither_a_stall_nor_a_drop`). `penMs` (ms
  from the pen's last lift to the gesture's start, null before any pen) and `penStopped` (the pen
  pinned it) tell a palm taken for a scroll from a scroll: read them before adding a palm window
  after the pen's lift. `follow` says whether the page followed the camera (the canvas waited for
  its DOM: text, formulas, a selection on the page) and `pageFps` the DOM cameras it placed per
  second meanwhile; `acquireP50` / `acquireSlow` (drawn ticks waiting over half a frame for a
  drawable) tell a gesture the system took at 60 Hz throughout from one stall (`acquireMax` alone). The report keeps each session's 10 lowest `worstFps` gestures
  apart from the rolling crumbs (`fpsDrops`): read those first for "it ran at 60 fps". Entries
  logged once a session (`crashLog.keep`: `font-census`) are kept apart too (`kept`). The iOS
  canvas link asks the display's best rate all the time, at rest too (`ONCanvasTicker`): relaxed at
  rest (0.5 s until 3.0.7, 5 s in 3.0.8 work), the next movement after 20 s or more could stay at
  60 Hz for its whole length (link at 8.3 ms, each drawable 16.5 ms: `acquireMax`, 12.6 s of one
  pinch). A tick at rest draws nothing.
- `--native --only nativecanvas`'s cast stroke must be written with no selection on the page (the
  big lasso before it is dropped with Escape): pressed inside a selection the pen moves it, and
  from 3.0.8 to 3.1.1 the check read 0 ink pixels on the PC with the cast working.
- `--native --only cameracoherence` is bimodal on this PC (since at least 3.0.2): some runs lock the
  canvas a page frame off the DOM (pan p50 exactly 20 px, the frame's motion). Run it twice.
- Ink written and erased, as the canvas shows it (the owner's 2026-12 reports: ink vanishing, an
  eraser that did nothing): `--native --only inkerase [--shots <dir>]` writes on blank paper the
  canvas shows, erases it whole, writes again and cuts it with the precision eraser, at each camera
  (opened, panned, zoomed in, zoomed out, flung; two fingers move it: with stylusOnly off one
  finger writes), then all in quick succession; each step's pixels where it was done and nowhere
  else (the eraser's reach is `eraserSize` page px, its ring too: zoomed in it takes neighbours).
  The crash log says what a device did: `erase` per eraser gesture (`hits`: its calls that changed
  the page, 0 = it erased nothing), `live-unsent` (a pen lift whose stroke got no scene: the
  shell's copy went after 600 ms and the stroke left the screen until the canvas asked for its
  sheet), `canvas-forget` (changed sheets taken as far from the view). The stream measures the
  view again whenever the strokes change (canvasPages `measure`): its `near` list holds sheet
  indices, and a commit changing the sheets too (a page inserted, deleted, an undo) renumbered
  them, so a sheet in view could be taken for a far one and forgotten. Read a report's crumbs
  before guessing: the bench's stand-in shell reproduces neither report.
- GLES (Android's Malis before Valhall) drew nothing at all until 2026-12-27: the shaders' uniform
  block began with a `mat2x2<f32>`, 16 bytes in WGSL and 32 in GLSL's std140, so every field after it
  was read from the wrong place, without an error. The self-test failed (`ink [255, 255, 255]`), and
  each run fell back to the page's drawing (`canvas-fallback`, "no canvas host"). Never a matrix with
  two rows in a uniform block: its columns as a vec4 (`turn` in shaders.wgsl). A frame whose clear has
  nothing drawn on it sends the clear by itself (ink.rs): a Mali-G52 now and then lost the picture
  drawn next. The PC's GLES does not stand in for a device: run the tests on one, `cargo ndk -t
  arm64-v8a -P 24 test --no-run -p canvas`, the binaries pushed to /data/local/tmp and run there with
  `WGPU_BACKEND=gl RUST_REF=<ink.json>` (its screen locked too), built with `--release`: an Adreno 610
  refuses the debug context of a debug build. Until 2026-12-30 `WGPU_BACKEND` was not read (wgpu
  without its `std` feature) and those runs used Vulkan: gpu.rs `pc_device_backend` reads it now.
  A window on GLES is RGBA, never BGRA (host.rs `attach`): the Adreno reads BGRA back as zeros, so
  the self-test refused the canvas and the page drew the note, its bars solid.
  `crates/canvas/tests/window.rs` attaches to a real window on both backends (Android only).
- A "hole" fill cuts the highlighters and fills under it in its own z-layer, never the paper or a
  picture: `Op::Group` … `GroupEnd` (scene.rs `cut_holes`) draws them in a texture of their own; a
  hole over nothing is not drawn at all. Until 2026-12-28 it erased the target, and showed the dark
  desk. What sticks out of the note's surface is cut at its edge (`PageDraw::clip`, from the
  sheets' boxes), as the page's `overflow: hidden` does.
- What a frame costs the GPU is the ink's capsules, not their pixels (Mali-G52: a page of 45,720
  took 23.5 ms at 1200 x 1920, as long at half the size; blank paper 2.6). So a corner hands the
  pixels 24 bytes (`Cap` in shaders.wgsl: the distance in the capsule's own axes; it was 80), the
  quad ends 0.6 device px outside the outline (1.5), and up to 2.6 device px a page px the ink is drawn
  from `Scene::far`, the same line in fewer capsules, one of three `TIERS` by zoom (each within 0.1
  device px; a fourth, for 4.5, doubled the time to rebuild a scene after a stroke; the three take about half as much GPU memory again per page, inside the same budget). A paper's lines
  are strips over a plain paper (`Paper::lines`), not a pattern worked out for every pixel. Ruled paper
  4.2 -> 2.4 ms, handwriting on it 13.2 -> 9.5; a dense note on the tablet 57 -> 59.6 fps, its worst
  100 ms from 30-50 to 50-60. `crates/canvas/tests/gpu_cost.rs` (`--ignored --nocapture`, `--release`) prints
  it part by part, on the PC or a device: run it there before and after a change to the shaders.
- Rubber banding (crates/viewport): pans past any edge stretch on UIScrollView's curve
  (`rubber`, `RUBBER_C`), the committed scroll staying in range; a fling reaching an edge runs on
  past it on a critically damped spring (`spring`, `SPRING_W`, at most `BOUNCE_MAX` of the view)
  and comes back; a pinch past the zoom limits (log zoom, `ZOOM_RUBBER`) or the content's edges is
  resisted, and its release (the width snap too) settles on the spring from where it was shown
  (`Settle`) instead of jumping. A finger catches a stretch where it shows. The bottom's pull to
  add a page keeps its own resistance. `cargo test -p viewport` (gestures.rs: stretch, bounce,
  catch, limits, snap).
Every cost per frame and on open is bounded by what is on screen, never by the note's length
(ADR-007, docs/rust-native-canvas.md "Scale"): each sheet's ink is a scene of its own
(`note:sheet`), streamed by the page as it comes near the view (services/canvasPages.ts) and asked
for by the canvas (`missing`); the canvas draws only the placements meeting the view, keeps scenes
on the GPU near the view (an LRU by bytes) and lets go of far ones beyond a memory budget
(`dropped`); the page keeps only the sheets near the view in its DOM. `--big 2000` / `--big 10000`
measure open to ink, ticks, memory through a 500-page fling and a jump to page 1,500.

## Conversion server access

The conversion server requires a per-device API key. The server side is private and lives outside
this public repo: never add anything here about how keys are generated, stored, checked or
metered, or about the server's internals. Every request the app sends to the server must use
`serverHeaders(settings)` (`src/services/serverAuth.ts`).

Whole documents to LaTeX (`src/services/pdfToLatex.ts`, 3.1.1): an open note (Export sheet) or a
PDF picked in the library is sent page by page through `convertImage` (vlmService, so through
`serverHeaders`) and the pages' bodies are joined by `wrapLatexDocument` into one `.tex` (packages
found from the body, KaTeX's `\textcolor{#RRGGBB}` written as xcolor's `[HTML]{RRGGBB}`:
latexRender `xcolorHtml`). `npm run test:latex` (`bench/runTs.mjs` bundles a test that reaches
browser modules for Node).

## Web updates (OTA, iOS)

Since 3.1.1 the iOS app can take a release's web bundle without a new IPA (`autoInstallOta`, on by
default): the release carries `OpenNote-web.zip` and `opennote-ota.json` (`npm run build:ota --
--min-native X.Y.Z`, scripts/build-web-ota.mjs; not part of OpenNote_release.sh), updater.ts
downloads it, the shell checks its SHA-256 against the manifest and unpacks it
(crates/native/src/ota_service.rs: no path outside the folder, 128 MiB at most) and starts from it
next launch. A bundle is used only while it is newer than the installed app and that app is at
least `minNative` (a newer IPA drops it); a launch that never reaches the page's
`confirmOtaBoot` (UpdatePrompt, at mount) rolls back to the app's own bundle on the next one.
`minNative` is the oldest app whose shell and Rust library the page works with: a page calling a
library method or shell command an older app lacks must not go to it. 3.1.1's manifest had
`minNative` 3.1.1 = its version, so no app ever took it; the script now refuses that.

## PDF and Notability import

"Import file…" (hold the library's + button; the file input has no `accept` list: Android and iOS
pickers greyed out .note / .opennote files) imports PDFs, Word documents, Notability notes,
.opennote, pictures and text (App.tsx `importExternal`).

- iOS: OpenNote is offered for these files by other apps ("Open in…", the share sheet's apps,
  Files): Info.plist `CFBundleDocumentTypes` (PDF, Word, pictures, text, Notability as an imported
  type `com.opennote.notability-note`, .opennote as OpenNote's own `com.opennote.note`). The shell
  (`application:openURL:options:` → `receiveFile`) copies the file (security-scoped, coordinated)
  into tmp/inbox/<id>/ and serves it at opennote://app/__inbox/…; the page asks for them at start
  and on `opennote:openFiles` (platform.ts `listenForOpenedFiles`, bridge `pendingFiles` /
  `inboxDone`) and imports them as notes. Not on Android yet.
- Word (`src/import/docx.ts`, .docx; .doc / .rtf / .odt / .pages are refused with how to convert):
  a rich text box per paragraph on pages of the document's size and margins, laid out from the top
  margin down as Word does (spacing before / after, line spacing, page breaks), styles resolved
  through docDefaults, paragraph and character styles (headings), lists from numbering.xml,
  pictures in the flow, tables as a box per cell with ruled lines. Heights are measured as drawn
  (`import/measureText.ts`, off screen): no box overlaps another. Headers, footers, footnotes,
  comments, text boxes, charts and equations are named as left out.
  `npm run bench:ui -- --only docximport --docx <file> --shots <dir>` (pages, boxes, overlaps).

- PDFs (`src/import/pdf.ts`): the file is kept once in IndexedDB `files` (db.ts `putFile`, with a
  protected PDF's password), and each page becomes a page of its own size (PageSheet `width` /
  `height`, which take the place of size and orientation) showing that PDF page (PageSheet `pdf`).
  `src/services/pdf.ts` draws it with pdf.js (legacy build, data in public/pdfjs from
  scripts/copy-pdfjs.mjs) from its vectors (in the apps Rust does, see "Native pinch"): `PdfBackground` in each page's paper draws the page at
  the fit-width zoom near the view, the part in view at the zoom once zooming rests (opaque on the
  paper: see-through, the stretched page showed through as a halo), and a preview (thumbs store,
  `pdfa|file|page`, see-through so the page's own paper shows under it) for thumbnails. Thumbnails
  (NoteThumb.tsx) draw everything the editor does: keep them in step with Blocks.tsx (e.g. a
  formula's `stretchX`). Imported notes are named after the file. Files nobody refers to go when a note is deleted (`collectUnusedFiles`); backups
  and .opennote exports carry them (`files`). The PDF export prints such pages bare and lays the
  original PDF page under them (pdfExport.ts `joinPdfPages`, pdf-lib): text stays text, on Android
  and iOS, for the export and Print… (which prints that PDF: `printPdfDocument`). iOS prints the
  layout with WebKit's print formatter into a PDF (shell `pdfPage`); a calibration print per page
  size (printCalibration.ts, two pages with marks) measures how it placed the page and the joiner
  draws pages through the inverse (`fix`); an unusable print (cut off, wrong page count, native
  error) throws PrintUnusable and the print dialog is used for the session (`pdfPrintingFailed`).
  Encrypted or damaged PDFs pdf-lib cannot read are copied plain by pdf.js (`plainPdfCopy`:
  extractPages with a blank second document, else pdf.js keeps the encryption). A web view that
  prints its own colour behind a bare page gets `on-print-white` and is multiplied; the PDF is a
  picture only when even that is coloured, or for the print dialog fallback. Pages of
  one size in a row are printed in one native call (Editor `PRINT_RUN`, page by page again when the
  print has another page count) and split here: a print per page made long notes slow. The print
  layout's named `@page` rules must have CSS-identifier names (`printPageName`): imported sizes have
  decimals, and a dotted name dropped the rule, so the page printed at Letter size and was fitted
  into its own (the ink came out smaller and lower than the PDF on A4 pages). Android's
  web view prints its own background colour behind the page; the plugin's `transparent` flag clears
  it for bare pages, and Editor.exportPdf still checks each printed page (pdf.ts
  `printedBackground`): a white page goes over the original with Multiply (isolated transparency
  group, or the page's own graphics state undoes the blend mode), a coloured one is printed again
  with its paper and no underlay. The editor's "…" menu has Insert PDF: the PDF's pages go after the
  current page (sheets.ts `insertSheets`; later pages move down with their content).
  `npm run bench:ui -- --only pdfimport --shots <dir>` (import, zoom, export joining, thumbnails),
  `--only pdfexport --shots <dir>` (the export of an A4 note: how far each drawn cross lies from
  its target dot, with `BENCH_PRINT_BG=white|#1c1c1e` for an opaque
  printed page (`…!` even over the page's white), `BENCH_PRINT_DISTORT=1` (a printer that scales
  and moves pages, as iOS's may: calibration), `BENCH_ENCRYPT=1` (an encrypted PDF),
  `BENCH_EXPORT=printpdf` (Print…), `BENCH_EXPORT=print` (the browser's print dialog); it prints
  the fonts and images in the file: images mean a PDF page went in as a picture),
  `--only pdfinsert --shots <dir>`,
  `--only pdfthumb --shots <dir>` (a PDF page's paper colour on its library card).
- Text boxes are rich text (`src/editor/richText.ts`): one HTML for the page, the editor (a
  contenteditable holding exactly that HTML, written once per editing session and read back on
  every change: React must not re-render its content), thumbnails and the SVG export
  (RICH_TEXT_CSS goes into the SVG). Paragraphs carry list kind / level / checked / number / align
  (`TextBlock.paras`, one per line of `text`), words their overrides (`spans`: weight, slant, lines,
  colour, typeface, size); the box has `background`, `radius`, `padding` (its x/y/width are the
  outside). The editor handles Enter / Backspace / Tab / paste itself (beforeinput); the formatting
  bar reaches it through `editor/textEditing.ts`. Checkboxes are ticked by a tap with any writing
  tool (CanvasPage `toggleCheck`). Typefaces: `TEXT_FONTS` (system font stacks, nothing bundled;
  `fontFromName` maps PostScript names for the importers). `--only richtext`.
- Pages can be bookmarked (PageSheet `bookmarked`: a ribbon on the page, the … menu, the Pages
  panel's filter and button; imported from Notability).
- The colour pickers' eyedropper (`services/eyedropper.ts`, Editor `colourAt`): the next tap on
  the page gives the colour of the ink, text, formula, picture pixel, PDF pixel or paper there.
- Notability `.ntb` (Notability 16's files; `src/import/ntb.ts` with `flatbuffer.ts`): a FlatBuffers
  log of records, positions per page; specified at the end of `docs/notability-note-format.md`
  (keep in step). Shares the .note importer's stroke builder (`strokeFromLine`) and text layout
  (`layOut`). Check: `--only nbcompare --notes <file.ntb>` against the file's `thumbnail.png`.
- Notability (`src/import/notability.ts` with `zip.ts`, `plist.ts`, `images.ts`): what it reads is
  specified in `docs/notability-note-format.md`; keep the two in step. Each curve is a chain of cubic
  Béziers with one fractional width per segment end; drawn width = curveswidth x fractional width;
  imported ink is ordinary strokes with `modeled: 'proportional'` (exact at any zoom). Shapes,
  partly erased shapes (path data), ink groups, pictures (crop, flip, rotation), text boxes (styled
  words as TextBlock `spans`, `align`, `lineHeight`), stickies and box colours (SVG image blocks),
  formulas, PDF pages, paper and recordings come through. Never name the app's internal code here.
  Checks: `bench/notabilityImport.ts` (Node: structure and widths against the file, see its header)
  and `npm run bench:ui -- --only nbcompare --shots <dir> --notes a.note,b.note` (each page beside
  the note's own PDF export when `<note>.pdf` lies next to it). Real sample notes with Notability's
  exports: github.com/samuelsadok/notesconverter `samples/notability`.

## Crashes on the iPad

WebKit can end the web view without an error the page sees (content process: the shell reloads;
GPU process: canvases go black). `src/services/crashLog.ts` keeps a rolling log (zoom, canvases,
events) and keeps an abnormal end as a report: Settings > Diagnostics > Crash report > Send to PC
(saved on the PC in `/home/ds/AI/opennote_diagnostics/`). Ask for one before guessing at a crash.
Every pinch is logged there too (`kind: 'pinch'`: frame gaps while the fingers zoom, `redrawMs` after
they lift): ask for a report before guessing at pinch lag on a device (headless Chromium does not
show the iPad's compositing cost).

## Useful commands

- `npm run build` — engine test, storage round-trip test, type-check, production build
- `npm run bench:ui` — slow-device UI benchmark in headless Chromium (CPU 4x slower, 8-page note of
  recorded handwriting): frame times and input lag while writing and scrolling; `--profile` / `--trace`
  show where the time goes. Run it before and after changes to rendering, saving or the canvas tiles.
  It serves `dist`: `npm run build` first. Each run has a port of its own, so benches that check
  what is drawn or saved can run side by side (four at a time on this PC; eight hit time limits);
  those that time frames (rustcamera, cameracoherence, nativecanvas, the plain bench) run alone.
  `--native --only rustcamera` needs a real GPU (the AMD line below): in software Chromium stops
  answering at its deepest zooms (3.2.2 as well). Its zooms are the page's own exactly since
  3.2.6 (`Viewport::real`: a pinch begins from where the fingers really are); "zoom in"'s place (2 px)
  and "pan"'s DOM (a page that does not follow) still fail, as does `cameracoherence`'s verdict, in
  3.2.5 as well: compare with the release before chasing.
  Extra scenarios: `--only canvasmem` (canvas backing memory per zoom; keep every canvas under
  WebKit's GPU limit, 5120x2880 px), `--only stress` (40 zoom/scroll rounds: nothing may pile up),
  and with `--shots <dir>`: `selshots` (an enlarged selection, zoomed in), `dragshots` (resizing a
  selection, zoomed in), `selbar` (the lasso's bar: SelectionBar.tsx, a 52 px glass pill of six
  buttons at most, 12 px above the selection's frame and rotate handle or below it, clear of the
  top bars and the dock, faded out with no touches while the view moves or the selection is
  dragged, placed again 140 ms after it rests; tablet and phone), `liveshots` (a stroke while the pen is down and after: they must match).
  `--only zpinch` (pinching from an already zoomed-in page: frames, and the ink canvases on screen mid-pinch).
  `--latex` adds a LaTeX block (two ink layers, as after a conversion); `--landscape` an iPad
  held sideways (the page fits at about 140%).
- While two fingers zoom, the ink is drawn by the GPU from its vectors on every frame
  (`src/ink/glInk.ts`, `src/editor/usePinchInk.ts`; geometry: `strokeGlGeometry` in strokeRenderer.ts,
  which must follow build()/paintInk()), the page's ink hidden; after the pinch it hands back once
  the sharp tiles in view are painted. `--only glcompare` compares the GPU and canvas ink for
  every kind of stroke; keep it close when changing either. Headless Chromium draws WebGL in
  software (far slower than any GPU): for GPU timings run the bench on this PC's integrated AMD GPU
  (tablet-class): `VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/radeon_icd.json BENCH_GPU=1
  BENCH_GPU_ARGS="--use-angle=vulkan --enable-features=Vulkan,VulkanFromANGLE --disable-vulkan-surface"`.
  `--only glwarm`: how soon after opening the GPU ink is ready (a pinch before that uses the bitmaps).
  `--only glwrite`: pinches right after writing must be drawn by the GPU (new strokes are appended to
  its buffer, not rebuilt). Each pinch's crash-log entry says who drew it (`gl`: gpu / preparing /
  no-webgl / shell). `BENCH_NO_GL=1` (localStorage `opennote_gl` = 'off') compares with the bitmaps;
  `--cpu 8` emulates a weak Android tablet.
- LaTeX blocks are laid out once at `MATH_LAYOUT` (5x) their page size and scaled to the zoom inside
  their layer (Blocks.tsx): laid out per zoom, font metric rounding moved long blocks as the zoom
  changed. `--latex --only latexshift` (with `BENCH_LATEX_BIG=1` for a long text block) must show
  the same numbers at every zoom.
- Library: stored strokes keep their points packed until read (db.ts `unpackStroke`, ranges from
  `storage/packedPoints.ts`), notes are read with a cursor (one per task), and card thumbnails show
  their ink from stored images (`services/thumbCache.ts`, IndexedDB `thumbs`), drawn in the
  background when missing or out of date. `--only library`: main-thread blocking on the home screen.
- Selections and text boxes resize with eight handles (`RESIZE_HANDLES` in Blocks.tsx): corners keep
  the aspect ratio, sides stretch one way (ink and pictures stretch, LaTeX stretches via
  `stretchX`, a text box rewraps; its font scales only at a corner). `--only resize8`, `--only boxes`.
- A long pinch commits its zoom on the way (`REBASE_RATIO` in useViewport.ts, a synchronous commit;
  the Rust camera too, `Viewport::rebase`, on real samples only, at 2x and at most every 500 ms
  (`rebases_now`: at the page's 1.5x / 250 ms a pinch going in and out committed 7 times in 2.5 s,
  each a React layout while the canvas drew; 3.0.0-3.0.3 never did, `rebases` 0 in every pinch):
  everything is redrawn sharp while the fingers are down;
  `--latex --only longpinch --shots <dir>`.
  Never re-run the gesture effect mid-pinch (its clean-up ends the pinch): callbacks it reads go
  through refs, and the editor's scroll ref callback is stable.
- Fit to width fits the page on screen (Editor's `curSheet`), `FIT_MARGIN` px from the edges, and refits as
  pages of another width scroll in; a pinch ending within `FIT_SNAP` of that zoom snaps to it.
  `--only fitwidth` (portrait and landscape pages, pinch snap).
- Paper colour is a named colour or any `#RRGGBB` (`paperHex` / `paperIsDark` in CanvasPage.tsx), and
  `patternColor` (note or page) colours the pattern; both use ColorPicker in PaperPicker. `--only papershots --shots <dir>`.
- Angles are shown counterclockwise in [0°, 360°): selection rotation (`shownDeg`, stored rotations stay
  clockwise) and the straight line's direction (smartPenMeasure).
- A formula's colours come from the ink, not the model (`src/services/colorByInk.ts`): the model's colour
  markup is dropped, the formula laid out by KaTeX glyph by glyph, aligned with the ink symbols in reading
  order (rank-aware DTW), and each symbol takes its ink's colour (bars and radicals: their containers').
  Falls back to the model's colours (`enforceColors`) for notes with text or if anything fails.
  `--only inkcolors` (handwriting simulated from the layout with drifted spacing).
- The selection frame is an SVG rectangle of constant screen width with the handles on its edge (a CSS
  border scaled with the zoom was thick and pixel-snapped in page space, the handles off its middle).
- The look is shared: `src/components/look.ts` (scrim, sheet, grouped rows, the three buttons,
  chosen tiles), `Segmented.tsx`, `Switch.tsx`, `CloseButton.tsx`, theme.ts and tailwind.config.js.
  New panels are built from these. Darkened white paper is used only for notes whose ink reads on it
  (CanvasPage `readsOnDark`: near-black ink was invisible). `--only look --shots <dir> [--dark]
  [--device tablet|phone]` photographs every screen.
- `BENCH_ROOT=<worktree>` serves another checkout's `dist` and library with this bench: the
  baseline (a release's worktree) and the change measured alike.
- `--only tapshots [--steps 0,4,7]`: a held selection (GPU ink) against the page's ink at several zooms;
  each GPU drag / pinch logs `gl-geometry` (canvas, buffer, scale) to the crash report.
- Android's web view gives scroll views real 8 px scrollbars (the styled `::-webkit-scrollbar` in
  index.css; none on the note for a finger since 3.2.6, `.note-scroll`), headless Chromium overlay ones: there the scroll view's box is 8 px larger than its
  clientWidth / clientHeight. Anything drawn over it is sized and placed from its own box (the GPU
  canvases drew for the scroll view's box into a canvas of its client size: ink 0.6% smaller while
  dragged or pinched). `BENCH_GUTTER=1` (tapshots) reproduces the scrollbars.
- Translucent ink (highlighters, fills) shows anything drawn twice, which opaque ink hides. The page
  canvases are clipped out from under visible sharp tiles (`clipPages` in SharpInk: the flash at the
  end of a bitmap zoom); the live highlighter is a SmoothLiveStroke painted opaque on a see-through,
  multiplying live canvas (`liveLook`: no leftovers, under the ink as when finished), densified like
  the pen. The GPU draws a pinch's ink layer by layer (zorder.ts), as the page. `--only hlshots
  --shots <dir> [--sparse]` (live / after / zoomed, and the layers shown each frame of a pinch;
  `BENCH_NO_GL=1` for the bitmap pinch), `--only zorder` (a fill over earlier ink while pinching).
- A dragged selection is drawn by the GPU (`useDragInk`), glow included (GlInk `draw(tf, glow)`).
- The lasso (CanvasPage `paintLasso`): in the apps drawn by the shell's native ink layer (`d`
  drawings, once a frame, its points 4 screen px apart, the outline only), never a screen-sized
  canvas in the web view; static dashes (3.0.7 animated them, redrawing a big loop's outline and
  fill every frame). The rectangle selects as the freehand lasso does, when the pen lifts, as a
  lasso of its four corners (3.0.7 selected again on every sample: the selection's frame, handles
  and bar redrawn under the pen). Any touch reaching the input layer (a finger, the pen, any tool)
  drops the selection: the frame, handles and bar lie over it. `--native --only pen` (the shell's
  drawings, no page canvas, a touch outside, the laser).
- Apple Pencil (components/PencilTools.tsx, `pencilGesture` in the iOS shell): a double tap and a
  squeeze do what the user chose for each in the iPad's Settings > Apple Pencil
  (UIPencilPreferredAction, sent as `opennote:pencil` with the tip's place): the eraser, the last tool,
  or a palette at the tip. iPadOS 17.5's API is called by name (the SDK is 16.5's). A hovering
  Pencil shows a dot in the colour and width it will write (page side: WebKit sends its hover as
  `pen` moves; `pencilHover`: the iPad's own switch). `haptic` plays on an Apple Pencil Pro
  (UICanvasFeedbackGenerator): iPads have no vibration motor, the impact generators play nothing
  there. Barrel roll is not used yet. `--only penciltools`.
- The laser tool (the dock's red pointer): a red dot and a trail fading over 300 ms where the pen
  is, nothing saved (CanvasPage `paintLaser`), sent to the cast's viewers (`mirrorLaser`,
  LaserPointer packets in surface px). In the apps the shell's native ink layer draws it (a `d`
  drawing a frame, `drawLaser`: the trail, the dot and a halo for the page's glow; cleared with
  `c` once the trail has faded); elsewhere an SVG changed in place. WebKit painted that SVG and
  its drop-shadow filter every frame the pen pointed. `--native --only pen` (the shell's
  drawings, the page's SVG left empty, the clear). 3.0.0 added the button wired to nothing.
  Shells that advertise `shellLaser` (iOS `OpenNoteNative.shellLaser`, Android
  `OpenNoteInk.shellLaser()`: the Rust library loaded) draw a pen's laser themselves, from their
  own samples on every touch event: at the pen's pointerdown the page sends `L,1` (nativeInk.ts
  `shellLaserBegin`: the canvas's rect and size, exact as for `r`, its transform and clip,
  `LASER_LOOK`'s colours and sizes in view units, the trail's time), the shell draws that touch
  from its first sample (`ONInkView` / `InkOverlay` `laserBegin`, a display link / frame
  callbacks until the trail has faded) and hands each sample to Rust (`opennote_laser`, JNI
  `laser`), which turns it into the page's point as `toPoint` does and mirrors it to the cast as
  `mirrorLaser` did (`the_shells_laser_mirrors_what_the_page_did`, `tests/jni/run.sh`); `L,0`
  when the laser tool is put down. The page then neither draws nor mirrors a pen's laser; a
  finger's stays the page's (`d`). The first dot waits for the page's `L,1` (a pen touching the
  dock is no laser). The bench's stand-in shell does not advertise it (`--only pen` checks the
  page's route): the shells' drawing is still to be seen on the devices.
- After a zoom the content is placed exactly: positions from getBoundingClientRect, and the scroll
  rounding absorbed by a sub-pixel CSS `translate` on the content (only under 1 px).
- The hold is counted in `HOLD_TICK_MS` steps, a stuck page's time left out: moves waiting behind a
  slow moment made a fast erase look like a pen held still, and it was snapped to a line.
- The page's eraser sweeps between samples (`eraseTo`), as Rust's eraser.rs does: a fast eraser's,
  or a slow device's, samples lie further apart than it is wide. Rust answers such a gesture
  stroke by stroke, trying only the places near each (document_service `erase_one`): trying every
  place on every stroke took 887 ms, over `HISTORY_WAIT_MS`; now 21.
- Android phones without a stylus: `stylusOnly` is off until a pen is first seen (settings.ts
  `penUsed`, localStorage `opennote_finger_ink`: 'auto', or 'set' once chosen), then on. With it on
  from the start a finger could neither write, erase nor select there.
- Hold to snap: the pen must be held still `PEN_HOLD_MS` (1 s; the Draw tool `SHAPE_HOLD_MS`, 0.45 s)
  and its snapped shape keeps the handwriting's median drawn width (`snapWidth`): resting the pen
  half a second at the end of a fraction bar snapped it to a thinner line that jumped. `--only penhold`.
  The highlighter, eraser and lasso snap too (armHoldToSnap): the eraser then puts back what its
  drawn line erased and erases along the shape (`eraseAlongSnapped`, again as the pen sizes it), the
  lasso selects with the shape. A closed polygon drawn nearly regular becomes the regular one
  (shapeRecognition.ts `regularPolygon`: equilateral triangle, square, regular pentagon…; a square
  keeps its sides equal while sized, SnapAdjust `regular`). An open line bending one way that fits a
  parabola (any axis) snaps to one (`detectParabola`, kept as a 'curve' through 9 of its points),
  unless a few straight sides fit it better (a wide V). One setting for all tools (Settings > Pencil
  & input); the tool popovers have no checkbox of their own. `--only toolhold`.
- Each note's view (the content point at the screen's corner, zoom, fit) is kept in localStorage
  (`opennote_note_views_v1`, Editor `saveNoteView`; on scroll, on leaving, when the app is hidden)
  and given back when the note is opened again (useViewport `viewState` / `restoreView`; a width
  fit is refitted). `--only resume`.
- Menus, popovers and pop-ups are kept on the screen on every device (`src/components/onScreen.tsx`:
  `OnScreen` / `useOnScreen`): after layout each is measured against the visible screen less the safe
  area, shortened by its button (it scrolls) or else moved in, again on any resize. New floating
  panels use it too. `--only popups` opens each one on phones (portrait, landscape, 320 px) and a
  tablet: all must be wholly on screen and closable by their own button (the + menu once hung below
  a phone's screen; the pen popover, moved up, covered its own button with the phone sideways).
- The editor's top bar (`data-editor-bar`: two islands) fits any width: the title gives up its
  room first; under `sm` the pages button, AI and Cast go (the page pill opens the pages, AI and
  Cast are in the "…" menu), under 340 px Redo, under 300 px the title. The tool dock
  (`data-tool-dock`, components/ToolDock.tsx) is never wider or taller than the screen: its tools are
  a strip that scrolls (ends fade where tools lie beyond, the chosen tool is scrolled into view,
  `useScrollStrip`), its popovers anchor to the dock outside the strip's clip. It holds six tools, the
  ruler (on a phone under "…", in the bar only while it is out), the colour in hand and "…" (laser, hand, finger ink, its place, and which of them, the favourite
  colours and the widths also stand in the bar); it is dragged at once by its
  grabber, its rim, the shrunk circle, or a finger pulling a tool away from the bar's line (`PULL`,
  18 px); along the tools once held 250 ms (a hand resting on it, or a swipe, moved it), to the bottom, left
  or right edge and along it, and shrinks to a circle by a tap on the grabber (as
  PencilKit's palette); kept per device in localStorage `opennote_dock_v1`. A drag is heard on the
  window (a fast first step already leaves the bar). `--only dock [--shots <dir>]`. Bars along the bottom (paste, zoom) stand above a
  bottom dock (Editor `dockLift`); the selection bar floats by the selection (`--only selbar`).
  Its tools are drawn as the implements they are (ToolArt.tsx: 32 x 48 SVGs, the ink's colour on the
  tip, the one in hand standing taller), 52 x 60 px each (44 x 52 on a phone), the grabber 48 x 60. A
  finger on the dock never moves the note: its hole reaches 12 px past the bar (`data-dock-rim`),
  and while it is dragged the Rust camera takes no finger at all (rustCore `rustViewportHold`: the camera
  pinned as by the pen), for a finger half on the bar moved both.
  The pages panel (PageManager.tsx) stands on the right, beside the note from `md` up, and the note
  moves aside: the editor's root carries `--pages-w` (the bars keep clear of it), and the camera
  glides to the narrower fit (viewport `ease_from`, `smooth` in `viewportSet`; a rotation does not
  glide). Only the rows near its window are in the DOM, and its previews are pictures drawn by Rust
  (`inkPicture`, crates/renderer picture.rs; the open note's strokes go by key): until 3.2.5 it built
  every page and drew each on the main thread, 1.4 s of it at CPU 4x. `--native --only nativecost`
  (parts `pages-open`, `-write`, `-scroll`, `-close`), `--only thumbcompare` (Rust's previews
  against the page's own drawing), `--native --only glass` (the note moving aside).
  Menus, popovers and the pages panel are `.glass-panel` (opaque: handwriting showed through the
  glass), bars and docks `.glass-pill`. On/off settings are `components/Switch.tsx`; headings are in
  sentence case, blue is the one accent. The library shows notes as sheets of paper (`.note-sheet`,
  22:17), their dates by `noteLine` (the creation date when sorted by it).
  Over the native canvas no `backdrop-filter` sees the ink (it is behind the web view), and the
  system's glass laid between them (`UIVisualEffectView`, UIGlassEffect) came out solid black on the
  owner's iPad (3.2.2 build 270: the bar's pixel exactly its CSS tint over 0,0,0). The canvas draws it
  (crates/canvas glass.rs, glass.wgsl) under each bar marked `useGlass` + `data-glass`: clear all the
  way through, what lies there sharp and in its place, the ink a little fainter, bent by the bevel at
  the rim only (the owner's choice, 2026-12-28: until then the middle was blurred, and toned so dark
  under white icons over white paper that the tablet's bar looked solid). It has no
  tone of its own: glass.wgsl steps back only what is of the labels' shade, worked out per pixel from
  the papers' boxes in that very frame (glass.rs `Under`). One tone per bar, chosen by the page, made grey
  slabs where white paper met the black desk (zoomed out) and snapped at rest (until 2026-12-28). The
  rim's bend never turns back on itself (lines showed twice, as rings). The canvas tells the page what
  lies under each bar with the camera (`glass` in `camera_value`, pushed as a page's edge moves there,
  `UNDER_PUSH_MS`, as far ahead as the labels are late, `LABELS_LATE_MS`, exact at rest), and
  nativeGlass.ts gives each button its shade (`data-shade`; `data-split`: an edge through it, its text cut
  in two shades), which Tailwind's `dark:` (tailwind.config.js) goes by inside the bar, by the theme in
  the menus opened from it (`.glass-panel`). The parts under the bars are small
  pictures: drawn a second time on Metal and Vulkan, copied
  from the frame on GLES (`copy_window`: wgpu's surface there is a renderbuffer, read with one raw GL
  call). Never a picture of the whole screen: it cost a Mali-G52 6.6 ms a frame (now 1-4.5,
  nearly all of it the copy waiting for the ink; drawing the parts again there 8 on dense ink); each extra submit costs its CPU too. The tablet's dense note:
  59.6 fps without glass, 58-59 with. Never read the screen's own drawable on iOS: on the owner's iPad
  Pro (M4, 13") a copy from it was solid magenta below device row 2064 (build 271).
  `glass_changes_only_what_is_under_its_bars` (run it on a Mali too: the copy is only there). The page sends the places
  (services/nativeGlass.ts → `canvasGlass`; bars under `data-bars-hidden` get none); a bar moved by
  anything but a render or a resize calls `syncGlass` and, once at rest, sends `BARS_MOVED`, so that
  the shell's camera learns its `data-viewport-hole` too: measured as the dropped dock began its
  glide, the hole stayed where the finger let go, and dragging the dock again scrolled the page. The
  page's bar is then see-through (html.canvas-glass); until the canvas has a surface the
  bars keep a denser fill (`glassDense`). `--native --only glass [--shots <dir>]` (canvas and page laid
  together: the ink sharp under the bars, labels that read there, nothing changed outside them, a dragged bar, which a
  finger must still take).
  A solid bar in the apps means the page draws the note (`canvas-fallback` in the crash
  log, no `canvas-glass` on html): until 2026-12-28 leaving the Android app and coming back did it, as
  the canvas has no surface then and CanvasPage's health check gave it up for the rest of the run. It
  now judges only while the app shows, from its return on, and on two bad readings in a row.
  Glass (`.glass-pill`, theme.ts `glass` / `border` / `rim`): a 0.5 px edge, an inset 1 px
  highlight, `rounded-full` bars and dock, `glass-chosen` for the chosen tool, `glass-press`
  for presses; no `color-mix` (the Android 10 WebView is Chrome 74). `--only header` checks 280-1920 px wide screens for
  overlapping, cut or under-36 px buttons and a dock off the screen (3.0.1's 640 px dock hung off
  both sides of a phone held upright).
- Anything drawn over the note that takes touches (dialogs, sheets, popovers, the toolbar) carries
  `data-viewport-hole` (and `data-no-pan`): on iOS the shell hands fingers to the Rust camera
  wherever `Viewport::accepts` says so, and Settings' header and edges, not a hole, scrolled the
  note behind it.
- Cast to PC (`crates/native/src/remote_service.rs`, MirrorPopover): the server listens on
  0.0.0.0 and the URL carries this device's LAN IPv4 (`lan_ipv4`: Wi-Fi `en0` / `wlan*` first,
  never loopback or cellular); its QR code is encoded in Rust (`qr_svg_path`, qrcode crate) and
  drawn as one SVG path. 3.0.1 sent `127.0.0.1` with a decorative pattern that was no QR code.
  The browser's request is read before the viewer page is sent (crates/remote `server.rs`): it
  was only peeked, and a socket closed with bytes unread sends a reset ("The connection was
  reset" in Firefox, 3.0.1-3.0.5). The viewer (`viewer.html`) draws what the canvas holds: the
  placements meeting the device's screen and half a screen around it (paper with its pattern, ink
  capsules, fills, pictures by key; `canvas::cast`, `canvas_service::cast_note`), placed with the
  canvas's own surface transform (camera packets, sent when it moves), filling the window's width (it
  follows the pen where the window is shorter than the device's screen) or the device's whole screen
  (the HUD's button). Each viewer's connection keeps the pages it was sent and gets only the bytes
  that changed, in pieces (crates/remote `note.rs`, compared every `NOTE_EVERY`): a stroke is 20 KB,
  where the whole view again was 514 KB until 3.2.4. Pictures (PDF pages, text, formulas, images) go by key:
  the viewer fetches `/pic/<key>` with the PIN (`Library::for_viewer`). Until 3.2.2 they were left
  out, a cast stopped and started again at the same place never sent its camera (a blank PC:
  LAST_CAMERA kept the old one), the live stroke was near black whatever the pen, and a locked device
  ended it: now the camera is seeded at `mirror_start`, the live stroke carries its colour and width,
  the PIN is one per app run (6 digits from the system's randomness; an address with `WRONG_PINS`
  wrong ones is refused for `REFUSED_FOR`), the device stays awake while casting (`keepAwake`), `mirrorWake`
  listens again when the app returns, and the viewer reconnects. `--native --only nativepdf` and
  `nativeblocks` compare the cast with the canvas, twice with a stop between (`castMatches`).
  Ink being written is cast as the device draws it, not as raw pen samples: the shells' Rust line
  (`LiveHandle`), and for all else (highlighter, Smart pen, finger, lasso) the very messages
  `NativeInk` sends the shells (`NativeInk.cast` → rustCore `mirrorInk` → `mirror_ink`). A new kind of
  live drawing goes through `NativeInk` and is then cast too. A lifted line stays on the PC until
  the note sent holds its stroke (`StrokeEnd` waits for it): cleared at the lift, every stroke
  vanished for ~105 ms until 3.2.4. `Alive` every 2 s lets the viewer tell a dead connection from a
  quiet one. `--native --only castlive [--shots <dir>]` (~1 min: no frame without the stroke after a
  lift, KB a stroke, the other tools live, erase and undo, a page grown piece by piece the same as
  drawn whole, wrong PIN, ended cast). Clean presentation (the cast popover) hides the
  viewer's HUD only (`CAMERA_FLAG_CLEAN` on camera packets, `mirrorClean`); the device keeps its
  UI (3.0.9 hid the tablet's zoom pill instead). The viewer plays the camera back `PLAYOUT_MS` late,
  interpolated by the device's timestamps (Wi-Fi delivers in bursts), and shows each page from a
  bitmap drawn a slice at a time (`SLICE` capsules, ~5 ms a frame, the old bitmap up until then;
  exact again once the camera rests; ink added to a page is painted onto its bitmap). 3.0.6 drew every capsule as vectors per packet (a few fps on a large window); a
  worker's OffscreenCanvas took seconds a page (no GPU there). `--native --only nativecanvas`
  opens the cast in a browser: paper and ink shown, a stroke written while casting reaching it,
  and a 1920x1080 viewer's frames while the camera moves at 120 Hz (60 fps, gaps <= 17 ms).
  Its "unlimited" check on the GPU asks 144 fps, which this PC's browser does not always offer.
- Launch screens follow the UI theme: the app sends it at start and on change (`setLaunchTheme`,
  platform.ts) to `OpenNoteLaunchPlugin` (Android: SharedPreferences, `setSplashScreenTheme` with
  the `Launch.<Theme>` styles from Android 13, the app's night mode on Android 12, window and WebView
  colour in MainActivity) and to the iOS shell (`OpenNoteLaunchColor`, window and web view colour).
  A failed call logs `launch-theme-failed` to the crash report. Before Android 12 a launch preview
  can only have its one manifest colour, so there is none: the launch theme is see-through
  (`windowIsTranslucent` + `windowDisablePreview`, values/ only; ColorOS drew the preview even with
  it disabled), MainActivity's window is the theme's colour with the logo as a centred view (at the
  middle of the screen; as the window background it moved with the bars) over a see-through WebView
  until the page's first frame, which draws the same vector logo at the same place (index.html, then
  App's loading screen, 128 px), then the activity is made opaque (`becomeOpaque`). The launcher
  icon is vector too (`ic_launcher_gradient` + `ic_launcher_mark`). The mark (`launch_icon.xml`, from
  public/favicon.svg) is centred at its own size on every screen shape: the old full-screen
  splash.png was stretched on 20:9 phones.
- The safe area is `--sa-top/right/bottom/left` (index.css), never `env(safe-area-inset-*)`: iOS
  fills them from env(), the Android shell from system bars that stay shown (MainActivity
  `keepClearOfSystemBars`; Android's WebView gives no env() values). A camera cutout is not a band
  kept free: Android reports one as a whole strip (a waterdrop notch: the status bar's height across
  the width), which left empty bands above the top bars and beside them sideways. The shell sends
  the cutout's outline (`window.OpenNoteCutout`, CSS px) and `src/services/cutout.ts` moves only a
  control it would cover, in parts marked `data-cutout-clear` (top bars, brand row, sidebar, pages
  panel, corner buttons): a margin within its row (never overflowing the row, off the bar or onto
  another control), more padding in a row of a list, a cut-off text (the note's title, "All notes")
  giving up room, and as the last resort a `data-cutout-bar` going down by the cutout's own depth.
  New edge UI gets `data-cutout-clear` (text in it that must stay visible: `data-cutout-item`).
  `--only cutout [--shots <dir>]` (waterdrop notch, wide notch, corner hole, sideways). Before
  Android 11 the compat full-screen call adds LAYOUT_STABLE (insets keep the hidden bars):
  MainActivity clears it. Capacitor's SystemBars must keep `insetsHandling: 'disable'` (capacitor.config.ts): on WebViews without
  safe-area support it padded the window by the cutout and bars, and repainted it with the static
  theme's colour (grey bands on 20:9 phones, a light start before an OLED app); MainActivity
  re-applies the theme's colour after it. An emulator (`~/.android/avd/on20x9`, Pixel 7, API 35,
  headless) shows the launch and insets; driving the WebView: `adb forward` its
  `webview_devtools_remote_<pid>` and raw CDP (Playwright cannot attach). Headless qemu crashes on
  any display change (rotation, cutout overlays on API 35). Android 10 (the owner's Oppo A53s):
  AVD `a53s` (720x1600, API 29, the "tall" cutout overlay); its WebView is Chrome 74, so test with
  `npx vite build --target chrome74` + `npx cap sync android` + assembleDebug (never release that).
- Movement (all by transform and opacity, so the compositor's; `prefers-reduced-motion` honoured):
  `elastic.ts` is the one spring of the glass (`useElastic(ref)`: a bar gives under the finger, leans
  after it and springs back); `GlassSlider.tsx` every slider, `Switch.tsx`, `Segmented.tsx`
  (both also dragged: the knob, a lens while held, on springs) and `GlassButton.tsx` (the library's +, a
  sheet's ✓ and X; `tint` for the main one) the other controls of glass; `popMotion.ts` how menus, dialogs and
  sheets come and go: a menu (`OnScreen`) grows out of the tap, a scrim carries the class `scrim`,
  and one React took out is put back for the 0.2 s it takes to leave (`data-leaving`): nothing to do
  in each. An animation keeps the element's own transform (a menu centred by `translate` jumped half its
  width), one made again in its place does not move, and `fitOnScreen` measures past the opening and
  the dock's glide (`data-rest`): measured mid-way, a phone's menu ended half off the screen. Every button of glass is the class `.glass-button` (look.ts `GLASS`, `BTN_PRIMARY`,
  `BTN_SECONDARY`, `BTN_DESTRUCTIVE`; `.glass-flat` on a sheet or a grouped row): its movement is delegated
  (elastic.ts `startGlassButtons`, main.tsx), nothing to do in each; no plain grey button is left in the
  sheets. The springs are calm: they settle with hardly a swing (`BOUNCY`, `SNAPPY`, `JELLY`), their clock never
  goes back (a pointer event's time is later than its frame's: until 3.2.8 that time was stepped twice, and
  the glass shook under the finger), and the stretch is smooth through rest. `GlassSlider.tsx`'s knob has a
  body of its own (`JELLY`): it stretches with its speed and stops without shaking. The dock (`DockFrame`) turns 90° in the hand, its tools upright
  (`--turn`), as it comes near an edge it stands along the other way, and glides from exactly there to
  its place; shrinking to its circle and back is the same glide. While it moves (`data-loose`,
  `data-gliding`) it is out of the canvas's glass list and wears a veil of its own: the canvas's glass
  follows the page a frame or two late and shook around the tools. `--only motion [--shots <dir>]`
  reads every frame: turn, glide, shrink, slider.
- Opening a note (`noteZoom.ts`): what grows out of the card is the note as it was left, the pages in
  view at their place and zoom (`editor/noteView.ts` `placedView`: it repeats where useViewport puts a
  saved view), the ink drawn by Rust when it was left (`thumbCache.keepView`, 12 notes, IndexedDB
  `thumbs` with `part`); the card's first page fades from it in 110 ms. The cover goes once the editor
  has put the note there (`NOTE_PLACED`) and the canvas shows all in view (`canvasStats` `pages.shown`).
  Until 3.2.6 the first page grew, then the note jumped to where it was left. `--native --only
  notezoom [--shots <dir>]`: the cover against the note once open (0.25 of 255; 2.5 zoomed in).
- The pages panel moves the note aside at any zoom (useViewport `moveAside`): fitted to the width it is
  fitted again; zoomed in, the middle stays the middle; a page wholly in view stays so; all back as it
  closes. Until 3.2.6 only a note fitted to the width moved. `--native --only glass`.
- A long page goes to Rust's copy in parts (rustCore `docSendWhole`, `more`): its blocks at once,
  its strokes once the note's ink is drawn. One call of 21 MB held the main thread 0.67 s (CPU 4x)
  as the bench note opened, and everything asked of Rust after it. Text pictures wait for the
  blocks only (`docBlocks`), all else for the whole.
- The content has room above the first page for the bars (Editor `top`, `BAR_ROOM`): a note's first
  line, a PDF's title, lay under them. A jump to a page puts its top below them too.
- The on-screen keyboard's height is `services/keyboard.ts` (`window.OpenNoteKeyboard(px)`: MainActivity
  sends it with the insets; elsewhere the visual viewport). The text bar stands on it, as iOS's
  input accessory, and the line being written is scrolled above both, the last page's too (room
  under the content meanwhile). `--native --only glass`. With the Text tool a finger places and opens
  boxes also where fingers only scroll (CanvasPage `fingerTap`); the device's back ends the writing first.
- The device's back (Android button or gesture) goes back one step: whatever can be closed
  registers with `useBack(active, close)` (src/services/backStack.ts) while shown, MainActivity
  asks `window.OpenNoteBack()`, which closes the newest (menus, popovers, dialogs, sheets, the pages
  panel, the selection, then the note as its back button), and moves the app to the background
  only when nothing was open. New closable UI must call useBack. `--only back`.
- SVG export (`src/services/svgExport.ts`, `layerSvg` / `svgHead`): the note's pages (ExportModal)
  and a selection (the selection bar's "Export as SVG", `SelectionExportModal`: only the selected
  items, framed by the selection, no paper) are written by the same code, and vectors stay vectors:
  strokes are paths, TikZ its own SVG (its own size attributes replaced, repeated they made invalid
  XML), text boxes and formulas XHTML in foreignObjects (serialized with XMLSerializer in the XHTML
  namespace, so the file is well-formed XML), styled by RICH_TEXT_CSS and KaTeX's style sheet with
  its woff2 fonts inside (only when a formula is in it), pictures as images. `--only selsvg --latex
  --shots <dir>` (well-formed, counts of paths / text / images, rendered on its own; the whole note too).
- Exports go through `exportFile` (platform.ts): the system save dialog (iOS Files picker,
  Android `OpenNoteSavePlugin`), with a confirmation of where, or with `mode` 'share' the share
  sheet. In the apps (`exportOffersBoth`: iOS and Android) every export offers both, "Save to…" and
  "Share" (ExportModal's `Format`, Settings' backup buttons); there is no setting for it any more.
  Android: never put file contents in a plugin call that starts an activity. Capacitor saves that
  call's data in the activity's saved state when the app goes to the background (over ~1 MB:
  TransactionTooLargeException, app killed, the chosen file left 0 B). The file is staged in chunks
  first (`stage`), and `save` carries only its id. Exports log `export` / `export-saved` to the crash report.
- Zoomed in, memory must follow the screen, not the zoom: page canvases stay
  at the fit-width zoom and SharpInk's tiles (no canvas where there is no ink) draw the rest.
- Finished ink is drawn as vectors by default (`src/ink/vectorInk.ts`, Settings > Pencil & input >
  Vector ink): each page's strokes are an SVG (`VectorInk` in CanvasPage, one memoized element per
  stroke from `strokeSvgParts`, in drawStrokes' order), painted by WebKit at the screen's resolution
  at every zoom, so no SharpInk. The bitmaps below (page canvases, SharpInk) are the fallback (setting
  off, `BENCH_VECTOR=off`) and for layers with a "hole" fill. The user saw the bitmap ink go soft at
  lift even when it was 1:1. `--only svgcompare` (SVG against the canvas, every kind of stroke).
  Each page's SVG is laid out at its size on screen (zoom x page, `layoutZoom`) and scaled back by
  1/zoom as a layer of its own (Blocks.tsx `ScreenScaled`, as formulas): WebKit rasterises a layer
  inside the CSS-scaled page at its laid-out size and stretches it, so the 2.4.11-2.8.1 SVG, laid
  out at page size, was a bitmap magnified by the zoom on the iPad (pixelated zoomed in). Headless
  Chromium re-rasterises and never shows it: `--only liftshots` prints each page's `vector ink on
  screen` scale, which must be 1.0000 at every zoom (the old layout measured 3.81 at 381%); the
  crash log's `ink-grid` carries the same (`vectorScale`) from the device.
- Visible ink is never resampled: the page canvases are drawn at exactly the zoom fitting the width
  uses (`fitZoom` in CanvasPage = useViewport's `FIT_MARGIN` formula, `canvasRatio(..., exact)`), and
  SharpInk takes over as soon as the zoom is above it. Rounded to a quarter, an 816 px note view
  (iPad Pro 13" with a panel open) fit at 1.02 over canvases drawn for 1.00: every finished stroke
  was stretched 2%, soft next to the shell's native live ink (crisp while writing, blurry at lift);
  shrinking softens too. `--only liftshots [--native] [--width N] [--shots <dir>]`: the frames after
  a lift (sharpness, movement) and each page canvas's scale and device-pixel offset (`1.0000x off 0,0`
  is 1:1); the same goes to the crash report after a native stroke (`ink-grid`, every 10 s at most).
  `--zsteps a,b` picks the zooms, `--scroll N` other pages. Page tops sit at zoom x page height, a
  fraction of a device px (2.4.7 at 126%, the iPad Pro's full width: 0.16-0.39 px off, every finished
  stroke resampled): each page canvas nudges itself onto whole device px (`align` in InkTile, under
  half a px, again after each zoom: useViewport's `CONTENT_PLACED` event), as SharpInk's tiles do
  with their origin.
  Zoomed in over empty paper there are no tiles and the page canvases are hidden: SharpInk must
  still paint a new stroke there (it once returned early without tiles: the stroke stayed invisible
  after the shell's line cleared; `--native --blank --only liftshots`).
- Fountain-pen width (`src/ink/inkWidth.ts`, outside the engine): pressure 0.61x-1.55x, calibrated
  on the owner's recordings so everyday writing keeps its weight (the engine's `pressureWidth` is
  only its own painter's), from the force averaged along the line (`PRESSURE_SIGMA`, 2 px).
  2.9.0 also narrowed fast strokes (speed over a few px): the Pencil's timing jitter made the width
  twitch (roughness 1.8x 2.8.2's) and the line's end near the pen wriggle as it settled (the user's
  "serpent"); 2.9.1 removed it: roughness a quarter of 2.8.2's, the end settling no more than 2.8.2's.
  2.9.3 adds the nib (the owner found the ink "rigid", a felt tip): an elliptical nib (`NIB_RATIO`
  1.9, edge `NIB_ANGLE` 28° as a right hand holds it) makes downstrokes full and joining strokes
  fine; scaled by the direction mix of real writing (`WRITING_DIRECTIONS`) so the weight stays
  within 1%. The direction is causal (the line behind the point only): measured on both sides, the
  end of the line changed width while writing (the serpent again). The widths are drawn as
  inkWidth.ts makes them: `smoothLine` moves points but no longer averages widths (averaged again,
  the settled end changed width once more). A point's width depends on `WIDTH_AHEAD` of line after
  it (`SMOOTH_SETTLE` covers 3 sigma + it, so the live line's final part, and the native ink, which
  draws its widths, is the finished stroke exactly) and `WIDTH_BEHIND` before it (the context a run
  of the line needs, smoothLiveStroke); widths are computed on the whole modelled line, then thinned.
  The last `SMOOTH_SETTLE` of a line stays as modelled, live and finished: smoothing it (with a
  narrowing window, or a local linear fit) turned curled ends into hooks or made the end swing.
  Stronger `SMOOTH_SIGMA` costs accuracy for little smoothness. The smoothing is as wide as the
  samples are apart there (`smoothSigma`: the line's speed x the Pencil's 4.17 ms, 1.25x, between
  0.25 and `SMOOTH_SIGMA` page px): it only rounds the engine's corners at the samples. At one
  width for all, ink written zoomed in lost the hand's detail, and the line jumped to its smoothed
  place as each point settled: the user's "serpent" in the last 1-2.5 cm at 350-500% (5 device px,
  now 1.3; measure with a recording's own zoom, its samples carry it). `npm run bench:look`: accuracy,
  wobble, width range, nervousness (width roughness: counts the nib's thick and thin too), ripple
  (width jitter within 3 px only), the end moving while writing and live = finished (both point
  for point: matched by place, a letter crossing itself paired different passes), on the
  recordings; `npm run bench:hooks` for the ends. Thumbnails carry the look (`thumbCache`
  `INK_LOOK`): bump it when the ink's look changes.
- Line styles (`LineStyle`: solid, dashed, long dashes, dotted, dash-dot) for the pen (tool option
  `penLineStyle`), the Draw tool and the selection bar (`components/LineStyles.tsx`). One pattern
  (`dashPattern` in strokeRenderer.ts, TikZ too) and one walker (`dashRuns`: the line's runs, cut at
  the pattern's ends) for canvas, SVG, GPU and live ink: dashed handwriting keeps the fountain pen's
  width in its dashes, its dots 1.25x the ink there; stroked lines (shapes, highlighters) keep the
  canvas's dashes (dots a 0.1 px dash, so the GPU matches the canvas). Dashed pen strokes are drawn
  live whole each frame (SmoothLiveStroke `paintDashes`; the shells get them as a drawing, `d`
  messages: no lead). Precision-eraser pieces carry their place in the pattern (`dashOffset`).
  `--only svgcompare` / `glcompare` include pen dashes and dots.
- Shapes are picked up by a tap, whatever the tool (CanvasPage `tapShape`): the Draw tool's own tap
  (it would have drawn nothing), or one finger's (`GestureBus.onTap`, from useViewport: no palm, no
  finger stopping a glide, none within `PALM_AFTER_PEN_MS` of the pen). With "Finger ink" on, a
  finger's tap on a shape's line takes the tap from the pen's dot. A line, an arrow, a point, a
  circle and an ellipse then show their own handles alone, without the selection's frame
  (`handlesOnly`): a line its two ends; a circle its centre (moves it) and four points, each making
  it larger or smaller, always a circle; an ellipse both ends of each axis. A closed curve's
  closing point is the filled handle (`closesAt`). shapeEdit.ts and crates/shapes edit.rs change
  together (`bench:rustref -- bench/rust-ref/selection.json --module selection`, `cargo test -p
  shapes`). `--only shapetap [--shots <dir>]`; `doccheck` handles applied.
- Selected alone, a handwritten stroke (pen, highlighter, open) has a handle at each end of its
  drawn line (shapeEdit.ts role 'end'): dragging one moves that end, the stroke turned and scaled
  about the other end (its width kept), snapping to other shapes as shape handles do. `--only
  endhandles`.
- A shape is changed without the lasso: a line or circle made with the pen (snapped by holding, or along
  the ruler) shows its handles by itself for `FRESH_MS` (Selection `fresh`: no selection bar, its body lets
  touches through, the pen takes a handle only within `FRESH_REACH` of it, else it writes on), and the pen
  held still on a shape's line for `PICK_HOLD_MS` picks it up (a dot there stays a dot). Not after the
  Draw tool: a chain of lines begins where the last one ended; its own tap picks a line up.
- The ruler (Ruler.tsx, the dock's button, `tools.ruler`, never kept between starts): a strip lying on the
  screen, the note moving under it. One finger moves it, two turn it (stopping within
  `STOP_WITHIN` 0.8° of every 45°), a mouse's wheel turns it (Alt: 0.1°), a tap on its angle, shown to 0.1°,
  goes to the next 45°. Its scale is the page's (editor/rulerScale.ts: 96 px an inch, at the note's zoom, finer
  marks as it grows; numbers on both edges), in cm, mm or inches: the button beside the angle, or
  Settings > Pencil & input (localStorage `opennote_ruler_unit`; by region until chosen). A line drawn along it
  shows its length (`rulerLength`). A pen landing by an edge (`rulerEdgeAt`: 26 px
  outside, 15 px of rim inside, where the strip hands its pointerdown on to the note) draws a line snapped
  from its first sample (`ruled`, `drawAlongRuler`): an ordinary line shape, sent to the shells as a
  drawing, with no `documentSnap` / `documentPen` (Rust would compute it from the unprojected samples).
  `--only ruler [--native] [--shots <dir>]`.
- A finger on something held (a selection and its handles, the ruler) and the note: one of them moves,
  never both. The page tells the Rust camera where they are (`Layout.grips` / `grip_line`, from the elements
  marked `data-grip`, sent again on `GRIPS_MOVED`; `viewportRuler` for the ruler, in client px) and
  viewport_service parks a finger landing there (`Contact.parked`): the note stays still. A later finger on
  the note takes over: the drag is given up, what was held goes back to where it was taken from, and the
  note moves; landed together (`TOGETHER_MS`) the two are a pinch. A finger landing while the note moves is
  the note's and picks up nothing (`gestures.caught`). The browser's gestures (useViewport.ts) follow the same
  rules. Until 3.2.8 a selection's finger moved the camera too: the line's end ran away under the finger. New
  things that a finger drags over the note carry `data-grip`. `--native --only grips [--shots <dir>]`,
  `a_finger_on_a_handle_leaves_the_note_still_until_another_moves_it`.
- `npm run bench:pen` — synthetic pen benchmark; `npm run bench:replay -- bench/recordings/<file>.json` — real recordings (Settings → Diagnostics → Record pen strokes → Send to PC)
- `npm run bench:overshoot` — real recordings through the whole pen pipeline (densify, engine, smoothing): how far the ink strays from the pen's path, and corners after the pen rests
- `npm run bench:hooks` — real recordings: a stroke's end turning back where the pen did not. The points given to the engine (strokeRenderer.ts `enginePoints`) leave out a pressured stroke's trailing samples without force (the Pencil in the air after its lift) and a finger / mouse stroke's lift sample when it turns back (Android reports it ~25 ms late, a few px back along the path): both made a hook at the end of quick strokes
- `npm run test:rust` — the Rust port's crates (`crates/`; what each is checked
  against: docs/rust-status.md). Not part of `npm run build`: the app does not use them yet.
- `npm run bench:rustref -- <out.json> [--per N]` — reference outputs of the ink pipeline on the
  recordings (densify, enginePoints, nibStroke, inkWidths, strokeGeometry, live line, dash runs,
  precision eraser) for the Rust port (branch `opennote-rs`): its
  tests compare with these, not with themselves. Exported helpers it reads (`enginePoints`, `inkRuns`)
  stay exported.
- `/home/ds/AI/OpenNote_release.sh` — builds APK + IPA, tags and publishes the GitHub release
  (procedure for every agent: docs/releasing.md; `node scripts/release.mjs bump|verify X.Y.Z` writes the
  version everywhere and checks the published release)
