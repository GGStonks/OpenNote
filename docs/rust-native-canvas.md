# The native canvas: the page drawn by Rust on the GPU

Status: in progress since 2026-11-13, on the `opennote-rs` branch. Decisions taken by the owner on
2026-11-13, in this order of priority:

1. **Smoothness first**: pinch and scroll at the display's rate on long notes, no redraw stalls.
   Pen latency and memory follow from the same change and are measured alongside.
2. **A fully native canvas**: everything on the page (paper, PDF pages, pictures, ink, text boxes,
   formulas, TikZ) drawn by the shell; the web view keeps the menus, dialogs, library and settings.
3. **Rust is the ink engine of record**: `crates/nib` + `crates/ink`. The TypeScript engine stays
   as the browser's engine at 2.9.4 quality and is no longer improved; the golden file and the
   benches move to Rust before the first engine change (docs/rust-rewrite-roadmap.md, Phase 6 of
   the old plan folds into this).
4. **The native page is the first checkpoint**: an `-rs` build the owner tests before the next step.

Each step below ships as its own `X.Y.Z-rs.N` prerelease, measured on the PC as stated and on the
devices by the owner (Diagnostics and the crash report carry the numbers). A step that makes
anything worse than 2.9.4 on the owner's devices is fixed before the next starts.

## Why this gives smoothness

Today the page's ink is drawn by WebKit (vector SVG per page, canvases and tiles as the fallback,
WebGL while pinching, three renderers kept in step: CLAUDE.md "Useful commands"). Every zoom
re-rasterises layers in WebKit's own process at its own cadence (30 fps in Low Power Mode, 60 fps
capped otherwise, a frame or two behind the fingers), and long notes hit its canvas memory
limits. A native canvas draws the whole visible page from its vectors on every display frame
(120 Hz on an iPad Pro), from the touch events the shell already sees before the web view, with
no hand-off and no re-rasterisation. The existing pieces it builds on:

- `crates/renderer`: the page's ink as render ops (capsule chains per stroke, fills, arrows,
  highlighters, glow), checked against the app's canvas to within 1 px (docs/rust-status.md).
- `src/ink/glInk.ts`: the page's WebGL ink, whose passes the native canvas mirrors exactly:
  opaque strokes of one colour in a row are one coverage pass (max blend) composited once, so
  overlapping capsules never darken; a see-through stroke alone; fills by even-odd stencil; holes
  erase; hatches are capsules under the stencil.
- `crates/native`: the shells' Rust library and the binary bridge (`rustCore.ts`), and the live
  ink the shells already compute in Rust (`live.rs`).
- `ONPinchOverlay` / `nativePinch.ts`: the shells already receive the pinch (`b` / `m` / `e`) and
  the page's transform; the native canvas takes that protocol over.

## Steps

### N1. `crates/canvas`: the page scene on the GPU (wgpu), tested on the PC

- `Scene::build(layers)` from the page's z-layers (strokes only in N1): the same ops as glInk.
- `GpuCanvas::draw(target, size, scene, transform)`: coverage texture (R8, max blend) +
  compose, stencil fills, hatch, hole, arrows, see-through strokes; scissor per op.
- `render_offscreen` for tests and `opennote_canvas_cli` for the PC harness.
- Paper: the background colour in N1; the patterns (ruled, grid, graph, dots) ported from
  `paper.rs` to WGSL in N2.
- **Acceptance**: on the 36 reference strokes (fountain, ballpoint, highlighter, dashed), the GPU
  image against the CPU renderer and against the app's canvas (`bench:ui`'s page): every inked
  pixel within 1 px of the other's, total ink darkness within 2%, at 1x and 4x. Builds for
  `aarch64-apple-ios` (Metal) and Android (Vulkan / GLES).

### N2. The shells host the canvas under a transparent web view

State (3.0.3): on in the apps (the Settings switch, iOS `OpenNoteNativeCanvas` and Android
`opennote_native_canvas` "on", are gone; iOS skips it for the one run after a native crash).
Until 3.0.2 it was an opt-in test (2.9.4-rs.19). The shells host the
canvas (iOS CAMetalLayer, Android SurfaceView through ANativeWindow) under a see-through web
view; the page keeps every touch and all logic, sends its strokes (`canvasScene`) and, every
animation frame it changed, where they are (`canvasFrame`: from the page's own box, so scroll,
zoom and pinch are followed, device px; each sheet's paper as its own placement) and hides only
its committed ink. Notes with PDF pages keep the page's drawing (they would cover the native ink
until C3); pictures are the canvas's since C2 (N4). rs.18 had made this the default with the page's touches handed to a Rust
view that ignored the pen, a frame that ignored scrolling and pixel density, every sheet
repeating all the ink, and Android drawing offscreen: rs.19 fixed those and made it opt-in.
rs.20: one decision for the whole note (rustCore `nativeCanvasFor`, used by App, Editor and
CanvasPage). In rs.19 a note with a picture or a PDF page kept the page's drawing but still got a
see-through desk over a canvas nobody drew: black. Whenever no note is drawn natively the canvas
shows the desk. The canvas reports its GPU, frames and errors (`canvasStats`; Diagnostics under
its switch, `canvas-status` in the crash report); `crates/native/tests/canvas_frame.rs` draws the
page's own frame messages through the bridge.

- iOS: a `CAMetalLayer` view under the `WKWebView` (`opaque = NO`, clear background);
  Android: a `SurfaceView` under the `WebView` (transparent). wgpu surfaces from both.
- The page sends the open note's strokes once (the binary bridge, from the packed arrays) and
  each change (append, erase, move) as a delta; the shell keeps the scene.
- The page sends its transform (`CONTENT_PLACED`, scroll, zoom); the shell draws the page there,
  and hides nothing yet: the page's own ink stays on top until N3 proves the two identical
  (`inkplace`-style check: the same page point at the same device pixel at every zoom).
- Paper patterns in WGSL; the paper colour from the note.
- **Acceptance**: `bench:ui --native --only canvasplace` (new): shell transform = page's at 100,
  195, 500%, 0.00 device px. On the device: the crash log's `canvas` entries (frame gaps while
  drawing). Nothing visible changes for the owner in this build except Diagnostics.

### N3. The native canvas is the page's ink; pinch and scroll follow the fingers

- The page stops drawing ink (vector SVG, canvases, SharpInk, WebGL pinch ink) when the shell
  has the canvas; its live ink (`live.rs`) draws straight into the same canvas at the end of
  each frame (no separate `ONInkView` layer).
- Pinch and scroll: the canvas is placed by the page's frames only (`canvasFrame`, every
  animation frame it changed, from the page's own box), drawn on the display's next refresh.
  rs.21-25 also moved it from the shells' own pinch and pan recognisers, which ignored the page's
  frames meanwhile: the ink parted from the page's text, selection and live ink while the fingers
  moved (no zoom limits, its own momentum) and jumped back after; nothing on the page read the
  shells' camera. Removed in rs.26. Since N5 (below) Rust leads two-finger gestures and the page
  follows its camera: still one camera, never the two each running their own.
- Memory: no page canvases, no tiles; the scene's GPU buffers are the only ink memory.
- **Acceptance**: `--only pinch`, `zpinch`, `longpinch`, `hlshots`, `zorder` keep their checks
  with the native canvas (a stand-in shell on the PC renders through `opennote_canvas_cli`);
  on the iPad Pro: 120 fps pinch and scroll in the crash log, Low Power Mode included (no
  snapshot pinch any more); `bench:ui --only canvasmem` shows no ink canvases.

### N4. Pictures and PDF pages

- Pictures (C2, done): decoded in Rust, not by the shells (one decoder for both: `image` for
  PNG, JPEG, GIF's first frame, WebP; `resvg` for SVG, the stickies and box colours of
  `solidImage`). The page sends each file once (`canvasImage`: the block's data URL, by a key per
  distinct data URL, rustCore `imageKey`; identical bytes kept once) and the pictures as scene
  items among the ink layers (`canvasSceneBin` `z`: ink layers of `n` strokes and `img` boxes in
  zorder.ts's order; text boxes and formulas only separate ink layers). Nothing is decoded on the
  bridge or the render thread: crates/canvas `picture.rs` decodes on a worker of its own, one
  file at a time, at the size the zoom needs (a raster file halved while that still covers its
  size on screen, an SVG at its size times a power of two, each with area-averaged mip levels,
  premultiplied), and the render thread uploads it at its next frame (`textures.rs`). A texture
  never exceeds `max_texture_dimension_2d` nor half the budget, and textures not drawn go, least
  recently drawn first, while over the budget (max texture side squared bytes, 64-256 MiB); a
  file is decoded again when it comes back into view. Drawn as the page's `<img>`: the block's box
  turned `rotation` degrees clockwise about its centre, the file's part `uv` (crop; a flip swaps
  it; the page's blocks have their crop and flip in their files), trilinear sampling,
  premultiplied over, its edges antialiased; `ImageItem` also takes opacity. The page keeps its
  own `<img>` until the canvas has decoded the file (`canvasImageStatus`; a file the canvas cannot
  read stays the page's), then keeps only the box (`ImageBlockView` `native`: the selection's
  outline); a dragged picture is the page's own `<img>` while it moves (the scene leaves it out,
  as dragged ink). A closed note's files go (`Library::retain`). Checks:
  `crates/canvas/tests/images.rs`, `crates/native/tests/canvas_images.rs`, `bench:ui --native
  --only nativeimages --shots <dir>` (the canvas against the page's own drawing at zoom 1, 2.5, 5:
  placement, mean difference, nothing missing).
- PDF pages: rendered by the platform (PDFKit on iOS, PdfRenderer on Android) into textures at
  the zoom in view, as `PdfBackground` does today, under the ink.
- **Acceptance**: `pdfimport`, `pdfthumb` shots match the web view's; the owner's PDF notes
  open and look the same page by page.

### N5. Text boxes, formulas, TikZ; the shell owns scroll

- Text boxes and formulas are laid out by the web view as today (rich text, KaTeX), rendered
  off screen to bitmaps at the zoom in view and drawn by the canvas in z-order; editing a text
  box shows the web element over the canvas at the box's place, and the bitmap is refreshed on
  blur. TikZ SVGs likewise. Native text layout (parley) is deferred: KaTeX fidelity and the
  rich-text editor are kept.
- Scroll and momentum move to the shell (a native scroll view driving the scene); the page's
  `useViewport` becomes a mirror (fit to width, saved views, pull gestures).
- State (ADR-006, the camera): `crates/viewport` ports useViewport.ts's two-finger gesture (pan,
  pinch about the fingers with REBASE_RATIO commits, momentum at UIScrollView's 0.998 per ms, the
  pull past the last page, fit to width and its FIT_SNAP) and the page's views, constant for
  constant (`src/editor/viewportMath.ts` is the arithmetic both run, compared to 1e-9). The page
  scrolls two fingers in its own code on iOS and Android alike (it cancels the web view's scrolling
  at the second finger; one finger alone scrolls natively, the page's), so that is what the port
  reproduces; there is no rubber band but the pull. crates/native `viewport_service.rs` owns it
  beside the scenes: the shells hand it every finger that starts over the note (iOS `ONWindow
  sendEvent:`, Android `MainActivity.dispatchTouchEvent`, before the web view, which still gets
  them); the render thread advances it to each display frame's presentation time and places
  everything at the camera the page's DOM shows (since ADR-008; 2.9.6 placed the page's last frame
  at the newest camera, `FrameSpec::moved`, and the ink ran ahead of the page's text); after each tick the
  shell pushes the camera to the page (`window.__opennoteCamera`, at most once per page frame),
  whose `useViewport` mirrors it on its own frames (committed zoom and scroll, the rest as one
  measured transform on the content) and sends its layout and its own views (`viewportLayout`,
  `viewportSet`). Each gesture's tick intervals go to the crash report (`pinch`, `gl: 'rust'`,
  `fps` against the display's `hz`) and to `canvasStats.viewport`. Checks:
  `bench:ui --native --only rustcamera` (the page's own gestures and the Rust camera on the same
  finger paths; the DOM against the camera at rest and while moving), `crates/viewport/tests`,
  `crates/native/tests/viewport_canvas.rs`.
- Selection frame, lasso, eraser circle, glow: drawn by the canvas.
- **Acceptance**: the parity list of CLAUDE.md's rendering checks (`selshots`, `dragshots`,
  `tapshots`, `latexshift`, `boxes`, `resize8`) on the native canvas; the owner's notes open
  and look right against their 2.9.x PDF exports.

### N6. Rust as the engine of record; feel

- `npm run test:engine` compares the TypeScript engine with a golden file written by Rust;
  `bench:look`, `hooks`, `overshoot`, `leadend`, `pen` ported to Rust (crates/ink/tests/benches.rs
  grows into them) and run on the recordings before and after every engine change, numbers in
  the commit message, as CLAUDE.md asks.
- Then the feel: the Pencil's predicted touches drawn as the provisional tail, the settling of
  the end at the lift, pressure response; each measured on the device (pen-to-ink latency from
  the display link, recorded strokes).
- **Acceptance**: the owner's judgement on the device, with the numbers.

### N7. Retire the web page's rendering

- Remove the vector ink, page canvases, SharpInk, WebGL pinch ink, `ONInkView` / `InkOverlay`,
  the snapshot pinch; CLAUDE.md rewritten for the native canvas.

## Rules while this runs

- Every step keeps `npm run build`, `cargo test --workspace` and the existing `bench:ui`
  scenarios green; a scenario replaced by a native one is replaced in the same commit.
- The TypeScript engine (`src/ink/engine/**`) is not edited; the Rust crates are.
- Heavy steps (Chromium benches, Gradle, Rust builds) run one at a time with at least 4 GB free
  (`free -m`), from the working copy on disk (`/home/ds/AI/OpenNote-worktrees/rs`), never from
  `/tmp` (tmpfs: the first attempt filled the RAM).
- With the native canvas on, the web view stays see-through for the whole run, whatever the theme:
  the theme's colour goes behind the canvas (iOS `applyLaunchColor`, Android
  `OpenNoteLaunchPlugin.webViewBackground`). Until 2.9.4-rs.25 the theme sent at every start
  painted the web view over the canvas: a black screen in a dark theme, every stroke gone at lift.
  `--only nativecanvas [--zsteps N]` (`BENCH_THEME=dark`) checks what the user sees (the page over
  the canvas, and a stroke written and lifted); the shells' views are not part of it.
- One owner of the canvas (C1, rust/DECISIONS.md ADR-002): crates/native `canvas_service.rs`. The
  GPU objects (`HOST`: the host, its layer or window) are locked only by the render thread for a
  draw and by the surface's lifecycle (`opennote_canvas_attach_layer` / `_resize` / `_detach`,
  Android `canvasSurfaceCreated` / `Changed` / `Destroyed`); what the page sends (`PAGE`: each
  page's scene, the last frame) has a lock of its own that the bridge holds only to swap a value
  in, and the draw takes what changed at its start. The bridge never waits for a draw (a draw
  waits for the surface's next image), and builds each scene on its own thread first. The shells
  hold no host pointer: until rs.27 they held raw `CanvasHost` pointers, shared through an
  `AtomicPtr` by the UI thread, the render thread and the bridge. Detach is synchronous: when it
  returns no draw uses the layer or window, and Android's `ANativeWindow` reference is released
  after the host. `crates/native/tests/canvas_stress.rs` runs the three threads at once.
- Errors never panic. wgpu's default handler panics on any validation error, and a panic inside a
  render pass (its drop panics again while unwinding) aborts the app past every `catch_unwind`:
  each device gets its own handler (crates/canvas `GpuHealth`), which records the error for
  `canvasStats` (Diagnostics, the crash report's `canvas-status`: `errors`, `error`,
  `failedFrames`, `skippedFrames`, `skippedPages`, `lost`, `backend`, `fallback`). Before any GPU
  call: a placement whose transform is not finite or is degenerate is skipped, a paper that is not
  a finite positive box dropped; every texture is sized from its target, never from the zoom,
  within `max_texture_dimension_2d`; no buffer is empty or above `max_buffer_size`; scissors are
  clamped to the pass's own target. The device asks for the adapter's own limits, never wgpu's
  defaults; format, alpha and present mode come from the surface's capabilities. A surface image
  that is outdated or lost reconfigures and skips the frame, a late one skips it. A lost device,
  or a panic caught anyway, drops the host, made again from the same layer or window at a later
  tick. Android: a Vulkan driver that fails to make a device, loses it, or reports errors in its
  first frames is replaced by GLES for the rest of the run (Mali). A driver's segfault ends the
  process past all of that: a run with the canvas on that ended abnormally (Android's exit
  record) makes OpenNoteRustPlugin start every later run on GLES (`canvasPreferGl`, preference
  `gl`), until the canvas is switched in Diagnostics. The release profile keeps
  `panic = unwind`, and every C and JNI entry point wraps `catch_unwind`.
- Scenes are sent by difference (rs.26): each stroke object has a key (rustCore.ts `sceneKey`), its
  style and points go once, then the key alone; Rust keeps each stroke's ops (crates/native
  `SCENE_OPS`, the costly part: its drawn line) and assembles the scene from them
  (`Scene::from_ops`, the same as `Scene::build`). A key the canvas does not hold is answered
  `missing` and the page sends them all. A host made later (Android's surface, back from the
  background; a host made again after its device was lost) is given every scene and the last
  frame at its first draw (`canvas_service` keeps them). The shell's live
  copy of a stroke is cleared only once the canvas has its scene (CanvasPage `finishStroke`).
  `crates/native/tests/canvas_cache.rs`; `--only nativecanvas` checks the lift sends one stroke.
- One camera (ADR-006): while Rust owns a note's camera (`nativeViewportFor`: the canvas draws it
  and the shell says `nativeViewport`), the page never scrolls or zooms the note itself. Its views
  go to Rust (`viewportSet`: fit to width, fit page, saved views, zoom, the wheel, going to a page),
  its own scroll (one finger natively, the wheel, the keyboard) is reported to Rust, and it mirrors
  the camera Rust publishes. A change to useViewport's gestures is made in `crates/viewport` too,
  and the constants live in viewportMath.ts (`npm run bench:rustref -- bench/rust-ref/viewport.json
  --module viewport`). The display's rate is asked for, never assumed: iOS the display link's
  `preferredFrameRateRange` up to `maximumFramesPerSecond`, Android the display mode of the same
  size with the highest rate and `Surface.setFrameRate`; momentum and animations use elapsed time.
- One piece (ADR-008): the page and the canvas move as one. The canvas draws the camera the page's
  DOM shows: the page reports the camera it put on its DOM (`viewportShown`, its seq, each page
  frame it changed), and the render thread draws the camera as far back as the DOM trails it
  (measured each time the DOM shows a new camera, smoothed, from a history of its last 64 ticks):
  as evenly as the camera moves, never in the steps the reports arrive in. A DOM that stops
  reporting (a page stalled by a long frame) is not waited for: the canvas goes on, and the trail
  (at most six page frames) rises gradually when it comes back; never a jump. One transform: every placement of the page's frame (each sheet's
  paper, the scene) carries its place on the surface (`at`, surface px), and `FrameSpec::place` puts
  them all at the surface's transform, computed in f64 from the camera and the layout
  (`Layout::surface_at`: the scroll view's corner, the surface's, dpr, the visual viewport), never
  from the page's last frame shifted by a delta; the page's frame says what is drawn, and where only
  while Rust does not own the camera. While Rust owns it the page sends a frame only when what is
  drawn changes (not per page frame for the note's length, ADR-007). Fingers: every sample with its
  own time on the clock the display link uses (`clock_ms`), coalesced / historical samples included;
  the render thread advances the camera to each frame's presentation time (iOS
  `targetTimestamp`, Android the frame time plus a vsync), the fingers resampled `RESAMPLE_MS`
  (8 ms) before it. Touch points are the web view's own and become the page's client px through the
  visual viewport (`Layout::vv`). `bench:ui --native --only cameracoherence [--big N]` measures, per
  tick, ink against paper, the DOM against the canvas, the page point under the fingers and the
  drawn camera's second difference, 2.9.6's camera ("before", localStorage `opennote_camera_v1`)
  against this one, on iPad sizes. The text boxes, formulas and selection drawn by the canvas (C4)
  will let it draw the newest camera again.
- Never a black page: the page checks `canvasStats` once a second while a note is drawn natively
  (CanvasPage); no host, nothing presented 3 s after its first frame, frames failing or errors
  without frames, a lost device or a silent bridge make it take the note back for the rest of the
  run (rustCore `fallBackFromNativeCanvas`, crash log `canvas-fallback`): it draws its ink and
  paper, the desk is opaque over the canvas, the camera is its own (`bench:ui --only
  canvasfallback`: no host, nothing presented, frames failing). A host proves its pipeline
  before it shows anything on GL and Android Vulkan (`self_test`: a capsule through the coverage
  pass and a sheet's paper, read back) and records the driver, the downlevel flags and the
  self-test (`canvasStats.diag`, `firstError`); an adapter without a blendable R8 coverage target
  or a stencil is refused. A surface that stays suboptimal (Android pre-rotation) is configured
  again once, never on every frame of a gesture; the uniform buffer starts with room for 1,024
  runs (no buffer made in a gesture).
- Over the native canvas the page draws no ink of its own, also while pinching (no WebGL pinch ink:
  usePinchInk is off) and in Low Power Mode (no shell snapshot pinch: it covered the canvas).
- The canvas is drawn on a thread of its own in both shells (iOS `ONStartCanvasThread`, a display
  link on its own run loop; Android's "opennote-canvas" HandlerThread with its own Choreographer),
  through `opennote_canvas_draw_active` (`canvasDrawActive` on Android). Never on the main / UI
  thread: drawing waits for the surface's next image, and there that wait held the touches and
  the web view's frames to 60 fps on a 120 Hz iPad (rs.18-26).
- The paper is the page's CSS paper (`paperBackground`) in page px, scaled with the zoom, each
  pixel covered by its share of a line (`fs_paper`); `compare.rs` checks it against the CSS rules
  sampled 8 x 8 per pixel at 1x-23.7x, deep inside a page larger than the screen. The CPU painter
  (`renderer::paper`, thumbnails) is not the reference: its lines are 1 device px at rounded places.
- Scale (ADR-007, V3): every cost per frame and on open is bounded by what is on screen, never by
  the note's length. What is bounded, and how:
  - The frame: the page sends its sheets once per layout, compact (crates/canvas `FrameSpec::parse`:
    the note's distinct papers, each sheet's id, box and paper, `ink`: the surface whose sheets'
    scenes are `surface:sheet`), then only the surface's place while it places it itself (`keep`).
    The host indexes the placements once per frame message (`cull::BoxTree`: an implicit tree of
    boxes in drawing order, a sheet's box with its scene's own bounds) and each draw takes the
    placements meeting the view, O(found x log n); each drawn placement's transform is made from
    the surface's at the draw (2.9.7 recomputed one per sheet per tick). Strokes belong to the
    sheet holding the middle of their height (sheets.ts `ownership`); one reaching past its sheet is
    drawn wherever its scene's bounds meet the view, and only the draw order of strokes of two
    sheets that overlap differs from one scene (sheet by sheet).
  - The scenes: the page streams them (services/canvasPages.ts `useCanvasPageStream`): the sheets
    near the view (the view, a screen above and below, more ahead of the motion, by binary search
    on the tops), nearest first, one at a time, by difference with `sceneKey` as before; a sheet
    without ink is sent known-empty (`keep`). The canvas names the near sheets it lacks (`missing`
    in the camera it pushes, in view first). A sheet changed far from the view is forgotten
    (`canvasForget`) until it comes near; the note closed, all of them (`prefix`).
  - GPU memory (crates/canvas `pages.rs`): scenes are kept on the CPU and uploaded when they come
    near the view (8 MB per frame ahead of it; one in view at once); beyond the GPU budget the least
    recently used leave the GPU (never one in view). Rust memory (`canvas_service`: the scenes and
    each stroke's ops in `SCENE_OPS`): beyond its budget the scenes longest away from the view go
    with their ops (never one near it), the page is told (`dropped` in the reply) and sends them
    again when they come near. Budgets: GPU a 48th of the device's memory, 32-256 MB; Rust twice
    that (`canvasBudget` sets them for benches and tests). `canvasStats.pages`: held, on the GPU,
    MB against the budgets, uploads, evictions, drawn placements and capsules, time to ink of each
    page entering the view (p50 / p95 / max), `inkCompleteMs` (the last time every page in view
    got its ink, `clock_ms`), `inkReadyMs` (how long that took from the frame being asked for:
    the canvas made or a note's frame set). `telemetry.droppedFramePct` counts a frame dropped
    when it came over 1.5 display intervals late, over moving frames only (gaps over 50 ms are
    the canvas at rest).
  - Never a hole: a page in view whose scene is not there yet shows its paper (its placement is
    drawn), never another page's ink.
  - The page's DOM (CanvasPage `useSheetWindow`): while the canvas draws the note, only the sheets
    within a screen of the view and four more each way keep their DOM (page lines and numbers, their
    blocks unless selected or edited); the content's size is Editor's box, so scrolling, going to a
    page, the pages panel, saved views and export are unchanged. Not on the page's own path.
  - The camera: the page in view is a binary search (`Viewport::current_sheet`, sheets.ts
    `sheetIndexAt`), read with every camera pushed and every scroll event.
  - Checks: `crates/native/tests/canvas_scale.rs` (10,000 sheets: what is drawn, `missing`, time to
    ink, the GPU budget through a 300-page fling, the memory budget's `dropped`), `crates/canvas`
    `cull` tests, `bench:ui --native --only cameracoherence --big 2000` (and `--big 10000`): open
    to ink, ticks with the stand-in waiting for the GPU (`--gpu-wait`), memory every 50 pages of a
    500-page fling with the device's budgets and small ones, time to ink, going to page 1,500.
