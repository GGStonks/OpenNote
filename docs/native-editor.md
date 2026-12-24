# The native editor: WebKit out of the open note

Status: approved (2026-11-30, rust/DECISIONS.md ADR-011). It extends docs/rust-native-canvas.md
(N4-N7) and replaces rust/DECISIONS.md ADR-001 ("finish the hybrid, not a pure Rust UI") for the
open note: WebKit keeps the library, settings and dialogs, and nothing else.

Progress: S1 step 1 (a page that shows nothing the canvas does not draw stays out of gestures:
Layout `follow`) and step 2 (PDF pages drawn by the canvas: pdf.js renders at rest, the canvas
shows them as pictures; notes with PDF pages are no longer the page's) are in (3.0.12). Step 3:
text boxes, formulas and TikZ drawn by the canvas as pictures the page renders at rest from the
SVG export's own markup (services/blockPictures.ts; not the system's web-view snapshot, which
would catch the toolbar over a block): every note leaves WebKit's gestures unless a box is
edited (its caret and keyboard). S2 step 1 is in: Rust's copy of the open page answers the
lasso (`doccheck`). A selection's frame and handles hide while the view moves and
return at rest; drawing them natively (visible mid-scroll) is left for later.

## Why

The owner's iPad report of 2026-11-29 (3.0.9) shows the Rust canvas is not the bottleneck: a
frame costs it about 1 ms of an 8.3 ms budget. The frames lost while scrolling and pinching come
from WebKit being in the loop:

- **Held frames** (126 in 35 gestures) and the **trail** (11-18 ms behind the fingers): the
  canvas waits for the page so the page's text, formulas and selection stay on the ink (ADR-008).
- **A camera at 60 Hz with a moving finger** (scrolls 19, 23: half the refreshes drawn at 110-136
  finger events a second): finger samples reach Rust through the main thread, which WebKit keeps
  busy following the camera; a finger whose newest sample is over three intervals old is held
  still, then jumps.
- **Drawables at 60 Hz for a whole gesture** (11, 22, 87, 94, 941: every frame waited a refresh
  or more, `workP95` 8.4-17 ms, `gpuLate` 0): the system presented the canvas at 60 Hz or less
  while the page laid out under it.
- **Rebases** (1-3 per long pinch): React lays the page out again mid-pinch so its text is sharp.

Every one of these exists because something on the page is still drawn or decided by WebKit.

## What WebKit does in an open note today

| Part | Where | Already in Rust |
|---|---|---|
| Paper, ink, fills, arrowheads, pictures | crates/canvas | yes (drawn) |
| Camera: scroll, pinch, glide, rubber band | crates/viewport | yes (leads; the page mirrors it) |
| Live pen line | shells + crates/native `live.rs` | yes |
| Text boxes (rich text, lists, checkboxes, editing) | richText.ts, Blocks.tsx, contenteditable | no |
| Formulas (KaTeX), TikZ (TikZJax) | latexRender.ts, tikzEngine.ts | no |
| PDF pages | pdf.js, PdfBackground.tsx | no (whole note falls back to the page) |
| Tools: pen logic, highlighter, erasers, lasso, shapes, hold to snap, text, laser | CanvasPage.tsx (3,500 lines) | logic ported in crates/shapes, crates/ink; not wired |
| Selection: frame, handles, move, resize, rotate, glow | CanvasPage.tsx, Blocks.tsx | selection maths in crates/shapes; not wired |
| Undo / redo, edits, autosave | useNoteEditor.ts, db.ts (IndexedDB) | crates/store (SQLite), not used by the app |
| Conversion (server), export, print, import | Editor.tsx, services/ | crates/svg, crates/import partly |
| Toolbar, lasso bar, popovers, menus | Toolbar.tsx, SelectionBar.tsx | crates/ui (components, unwired) |

## The stages

Each stage is a release of its own, shippable and measured on the owner's iPad (crash report)
and an Android tablet before the next begins. Nothing is removed from the page until its
replacement has shipped and matched it.

### S1. WebKit out of gestures (first, biggest gain for the frames)

- The canvas draws everything on the page: PDF pages from the platform (PDFKit on iOS,
  PdfRenderer on Android: rust-native-canvas.md N4), text boxes, formulas and TikZ from
  snapshots of the page's own elements taken at rest by the system's web-view snapshot
  (WKWebView `takeSnapshot`, Android `WebView.draw`), the selection frame and handles natively.
- While a pan, pinch or glide runs, the page does not follow: its layers are hidden, the canvas
  never waits (no hold, no trail), no rebases. At rest the page is placed once and editing and
  hit-testing continue as today.
- The camera does not stop for late samples of a finger that is clearly moving.
- The crash report counts frames over moving ticks only and records how late finger samples
  arrived.
- Cost: text and formulas are slightly soft while zooming in (snapshots scaled), sharp at rest.
- **Acceptance** (iPad Pro 120 Hz): `held` 0, `rebases` 0, drawn / moving ticks ≥ 0.96,
  `worstFps` ≥ 100 on scrolls and pinches; `cameracoherence` and `rustcamera` at rest as today;
  PDF notes drawn by the canvas (`pdfimport` shots match).

### S2. Input and tools in Rust

- The shells hand pen and finger samples to Rust for every tool, not only the camera and the live
  pen line: stroke building, erasers, lasso and hit-testing, shapes and hold to snap (already
  ported, checked against the page: crates/shapes, crates/ink), the laser.
- The document of record for the open note lives in Rust: edits, undo / redo, z-order. The page
  receives the changes to save them (IndexedDB stays the storage in this stage).
- **Acceptance**: the tool benches (`penhold`, `toolhold`, `endhandles`, `resize8`, `boxes`,
  `selshots`) reproduced against the Rust tools; pen-to-ink latency unchanged or lower.
- Steps (each checked on the PC through the stand-in shell; shell code marked for the devices):
  1. The open note's document in Rust (crates/native `document`): the page hands it the note's
     pages when it opens and each commit's changed items (binary points, as the canvas's scenes);
     Rust answers the lasso and rectangle selections (crates/shapes `lasso_select_page`, checked
     against the page's `selectInLasso` on the recordings). The page still owns undo and saving.
  2. The pen's finished stroke made in Rust from the shell's own samples (live.rs already has the
     page's points): the stored stroke (points, pen end, hold to snap through crates/shapes), put
     in the canvas's scene at the lift and handed to the page to save; the shell's live line is
     replaced by it in the same frame. Devices: ONInkView, InkOverlay.
     The stored points Rust's (in): a pen or highlighter stroke of the shell's samples from its
     first keeps them as the shell sent them (CanvasPage `shell`: x, y, force, page time, angles,
     with the canvas rect and the stroke's start), and as it commits the page asks Rust
     (`documentPen`: live.rs's session, `Live::add_at`, the very points the shell's live line was
     drawn from) and stores Rust's stroke when it is its own within 1e-6 (`doccheck`: a pen and a
     highlighter stroke of 240 Hz shell samples, 2 of 2 applied). Porting it found the session's
     densifier resting threshold scaled by the zoom (a Rust-only change of 2026-11-21): past
     175 % the shell's live and finished line kept samples the page drops; reverted
     (crates/native/tests/live.rs runs every reference stroke at 1x and 4x: 22 lines differed).
     The shells still hand their samples to the page, which hands them to Rust; the shells
     handing them to Rust directly (and Rust putting the stroke in the scene at the lift) waits
     for the shells' input to go to Rust for every tool.
  3. Erasers (stroke, precision: crates/ink) and the highlighter the same way. First in shadow
     (in): with `opennote_doc_check` each eraser gesture is redone by Rust on its copy of the
     page as it was before it and compared with the page's result (`documentEraseCheck`, pieces
     matched by what they hold; `doccheck`: both modes, 11 pieces cut, 0 differing). Then Rust's
     result applied (in): as an eraser gesture ends the editor asks Rust (`documentErase`: the
     gesture done on its copy of the page as it was before it, the kept strokes answered by the
     page's keys, the pieces whole) and, when that is its own result (pieces within 1e-6 page px),
     puts Rust's strokes in place of its own before the gesture becomes an undo step; changes
     made meanwhile wait, as for undo (`doccheck`: 2 of 2 applied, the longest wait 118 ms on the
     bench's 3,000-stroke page). The page still draws the gesture's previews itself.
  4. Undo / redo and z-order in Rust; the page only saves what Rust changed. First in shadow
     (in): Rust keeps the history by the editor's rules from ordered edits and checks every undo
     and redo against the page's own result; then Rust's result becomes the one applied (in):
     Rust's copy holds the whole note (its fields and pages too), each object the page hands over
     carries the page's key for it, and undo / redo answer with what to apply, naming the page's
     own objects; the editor applies Rust's answer when it is its own result object for object
     (changes made while it waits follow it), else its own and Rust's copy is sent again
     (`doccheck`: 34 of 34 applied, the longest wait 19 ms). Next: the page's own stacks go
     (Rust's answer alone, the page keeping the objects Rust's history names), then tools whose
     work Rust does answer the same way (erasers: in, step 3; transforms: in, step 5), so the page
     applies Rust's changes instead of making them.
  5. Shapes, the Draw tool, text placement, the laser; selection moves (crates/shapes). Selection
     moves in shadow (in): with `opennote_doc_check` each committed move, resize, stretch or turn
     is redone by Rust (`transform_selection`) on the page as it was before it and compared with
     the page's result (`documentTransformCheck`; `doccheck`: 4 of 4, a 37° turn among them).
     Then Rust's result applied (in): as the page commits a move, resize, stretch or turn it asks
     Rust (`documentTransform`: `transform_selection` on its copy of the page, the selected items
     answered whole, the others by the page's keys) and, when that is its own result (within 1e-6
     page px), commits Rust's items in place of its own; changes made meanwhile wait (`doccheck`:
     4 of 4 applied, the longest wait 30 ms).
     Hold to snap in shadow (in): each pen stroke snapped by a held pen is made again by Rust
     (`detect_shape`, `snap_width`, `adjust_snapped_shape`) from the points the hold snapped and
     the pen's last sizing, against the stroke as Rust's copy holds it (`documentSnapCheck`;
     `doccheck`: a line sized after its snap and a triangle, 0 differing). TikZ stays the page's
     picture for now: its SVG writes its labels as `<text>` in TeX's woff2 fonts (public/tikzjax),
     which the canvas's resvg cannot draw without them.
     The Draw tool in Rust (crates/shapes `draw_tool`, point for point the page's smartPen.ts on
     729 recorded and synthetic drawings) and in shadow (in): each Draw stroke is made again by
     Rust from the samples the page's tool was fed, snapping to the page as it was before it
     (`documentDrawCheck`; `doccheck`: a retraced curve, a closed loop, a line, a circle, 0
     differing). Porting it brought two of Rust's helpers back to the page's: an open curve's
     Catmull-Rom ends (mirrored phantom points; 2.9.4-rs had clamped them, so the canvas drew a
     Draw curve's ends unlike the page) and the snap cache (curves' outlines and key points,
     crossings swept as the page sweeps them). The shape eraser makes every piece a polyline,
     as the page does (Rust had kept a cut line a line and an arrow an arrow).
     Then Rust's Draw stroke applied (in): as the page commits a Draw stroke it asks Rust
     (`documentDraw`: `draw_tool` on its copy of the page from the same samples, the page's
     strokes answered by key, its own whole) and, when that is its own stroke (within 1e-6
     page px), commits Rust's in its place (`doccheck`: 4 of 4 applied, the longest wait 9 ms).
     Hold to snap applied (in): a stroke snapped by holding (the pen, the highlighter, the Draw
     tool) is made by Rust as it commits (`documentSnap`: the shape found in the points the hold
     snapped, sized where the pen last moved it from where it was at the snap; the pen's width
     the handwriting's, `snap_width`) and Rust's committed when it is the page's own (`doccheck`:
     4 of 4: two pen strokes, a Draw tool triangle, a highlighter line). The held eraser and lasso
     were already Rust's (`documentErase` replays the gesture the hold restarted; `documentSelect`
     takes the snapped loop).
     Shape handles applied (in): a shape's handle dragged (a vertex, a handwritten stroke's end)
     is done again by Rust on its copy as it commits (`documentHandle`: the page's snapping to
     shapes and the lattice, `build_snap_cache` / `find_snap_kind`, else along 45° from its
     anchor, crates/shapes `angle_snap`, then `drag_handle`) and Rust's shape committed when it is
     the page's own (`doccheck`: 2 of 2).
     Text placement stays the page's: a new box's width comes from the sheet layout, which Rust
     does not hold.
     The laser drawn by the shells (in): their native ink layer shows the trail and the dot (`d`
     drawings, as the lasso), the page no longer paints an SVG with a glow filter each frame
     (`--native --only pen`). From their own samples (in): a shell with `shellLaser` draws a
     pen's laser from the Pencil's / stylus's samples on every touch event once the page's `L,1`
     names the touch a laser (sent at its pointerdown, with the canvas's rect and size, the
     transform, the look and the trail's time; `L,0` when the tool is put down), and hands each
     sample to Rust (`opennote_laser`, JNI `laser`), which makes the page's point of it and
     mirrors it to the cast as `mirrorLaser` did (`the_shells_laser_mirrors_what_the_page_did`:
     the same packet for the same sample). The page then neither paints nor mirrors a pen's
     laser; a finger's stays the page's. Built for both shells and checked on the PC (the Rust
     test, the JNI entry from a JVM, the shell compiled); the drawing itself, its fade and the
     cast's pointer are still to be confirmed on an iPad and an Android tablet.

### S3. Text in Rust

- Text boxes laid out, shaped and drawn by Rust (a text crate: decision 3), rich text as the
  page has it (spans, lists, checkboxes, alignment, padding); a native input proxy for the
  keyboard (UITextInput on iOS, an InputConnection on Android) for typing, IME, dictation,
  autocorrect, paste.
- Formulas and TikZ rendered off the hot path (decision 4) into textures, laid out at
  `MATH_LAYOUT` as today. (in: S1 step 3's pictures, drawn by the page at rest; TikZ on dark
  paper too, its picture darkened as the page's filter darkens it, blockPictures `darkenTikz`)
- Steps:
  1. (in) Plain boxes laid out by Rust as WebKit lays them out, line for line (crates/text,
     `--only textlayout`: 308 of 308 boxes, every line start, in WebKit 26.5 and Chromium 156,
     with the same font files): cosmic-text shapes, WebKit's line-breaking procedure breaks.
  2. (lines in) Styled words (spans: weight, slant, size, typeface), lists and their markers,
     checkboxes, alignment: 508 of 508 boxes (200 rich) line for line as WebKit, markers as the
     page numbers them; every paragraph's height and the box's as WebKit's to the 1/64 px
     (mixed sizes, checkboxes, a marker alone on its line). Padding and background come with
     the drawing.
  3. The devices' fonts: the system's (iOS: CoreText's font files; Android: /system/fonts) given
     to Rust as the page's font stacks resolve them; checked on the devices. (in, the check on
     the devices pending) The apps' libraries carry the text engine; crates/text loads the
     folders the font census found (iOS: /System/Library/Fonts, 263 files, and FontServices;
     Android: /system/fonts, /product/fonts) with each web view's generic families. Each device
     checks Rust's layout against WebKit's own (every box near the view, once: where its lines
     start) and lets Rust draw the boxes after 8 alike and none differing (rustCore
     `textTrusted`); the crash report carries the counts and any difference.
  4. Drawn by the canvas in place of the pictures of S1 step 3; editing still in the page's
     contenteditable until the input proxy. (4a in) crates/text draws a box as WebKit does
     (`--only textlayout --draw`: ink 0.33 device px from WebKit's on average, as heavy within
     1 %), underline and strike-through included. (4b in, where the library has the text engine:
     the bench's stand-in shell; the apps once step 3 gives them their fonts) The canvas draws
     each text box near the view from Rust's copy of the note (crates/native `textPicture`,
     crates/canvas picture.rs `Kind::Drawn`): no bitmap from the page, drawn again at the size
     the zoom needs (pinches too); `--native --only nativeblocks`: fit 0.29 % from the page
     (Chromium's whole-px advances make its lines 1.4 % wider), 244 % 0.05 %.
  5. Caret geometry, selection highlight rects, hit-testing, checkbox hitboxes and rich-text edits in
     Rust (`crates/text` cursor module + `crates/native` `textHit`, `textCaret`, `textEdit`; unit
     tests + `nativeblocks` cursor & edit check). The page does not use them yet: a tap must open the
     box's editor within the touch itself (an answer awaited from Rust lost iOS's keyboard). Native input proxy (`UITextInput` on iOS, `InputConnection` on Android) to retire
     `contenteditable` during active typing stays next.
  6. PDF pages in Rust (`crates/native/src/pdf_service.rs`, `hayro 0.9.0`: `pdfRegister`,
     `pdfPicture`, `pdfImage`, `pdfForget`; annotations without an appearance of their own in
     `pdf_annotations.rs`): the page at the fit zoom, the part in view zoomed in, the thumbnails'
     previews. pdf.js draws what Rust cannot (any hayro warning, a FreeText note without an
     appearance) and the browser's pages. hayro against poppler on 528 pages of 219 PDFs: 2 pages
     over 1 % apart, for annotations only. Also extended GPU overlays
     (`crates/canvas/src/overlay.rs` `RectOverlay`, `HandleOverlay`, `CaretOverlay`), and pure-Rust
     multi-tool canvas editor (`crates/native/src/editor_service.rs`: `editorConfig`, `editorTouch`,
     `editorKey`, `editorState`, C ABI `opennote_editor_*`).
     **Not reachable from the app**: nothing in `src/` turns the native editor (or its chrome,
     `OpenNoteNativeChrome` / `ONNativeChromeView`) on, and the shells still open its note from the
     SQLite store, which nobody fills. `math_service.rs` (formulas in Rust) is not used either:
     decision 4 keeps KaTeX.
  7. The native editor on the note the page holds open (in): it edits the copy the page mirrors
     (document_service.rs), and the page takes each change and saves it.
     - One history: an edit is a step of the note's undo history beside the page's own
       (`native_before` / `native_commit`), so undo and redo from either side go through both.
       The page takes what was done with `documentTake` (rustCore `documentNative`, useNoteEditor
       `native`): objects Rust made come whole, changed ones as the fields that changed, on the
       page's own object (a picture's pixels are only there). A change stays with Rust until the
       page names it as taken.
     - Until then Rust refuses the page's changes (`native`): the page takes first, keeps both and
       sends the copy whole again. While the page is in a gesture the native editor stays out.
     - A touch goes to the note's surface (viewport_service `surface_point`): the ink is stored in
       surface px on `pages[0]`, whatever page it is on. It went to px of the page under the pen,
       read from the wrong numbers of `surface_at`.
     - New items carry `createdAt` (their place in the z-order), ids no other run of the app gives
       and the fields the page's strokes have; a cancelled eraser gesture puts the ink back.
     - `--native --only nativeedit`: a native stroke within 0.4 page px of the page's through the
       same glass points on the third page at 200 %, undone and redone from both sides, an erase,
       both editing at once.
  8. A native edit on the canvas at once (in): the scenes the page sent take the edit's strokes in
     Rust (canvas_service `show_native_ink`), before the page has taken it, drawn it and sent the
     sheets again.
     - The page names a stroke to the canvas and to Rust's copy by one key (rustCore `itemKey`),
       so Rust knows which strokes of a scene an edit took and where those it brought go: the
       sheet that owns them (canvasPages.ts `sheetOf`), after the stroke before them on the page,
       over the pictures older than them (each picture carries `t`, when its block was made). An
       eraser shows as it goes; a gesture given up puts the ink back; a dragged selection's strokes
       leave their scenes while the canvas draws them moving (they showed twice).
     - Only strokes an edit took or brought are touched, until the page has taken it; a scene the
       page sends meanwhile, made without the edit, gets it too.
     - An eraser no longer reorders the strokes it only passes near, and a note with pictures no
       longer loses its layers (all pictures under the ink, text drawn twice) at a native edit.
     - The shells tell the page after each edit (`tellPageOfNativeEdit`: a lift, undo, redo, a key),
       compiled for both, not run on a device.
     - Tests `native_ink_shows_in_the_scenes_the_page_sent_in_its_place`,
       `native_ink_goes_to_the_scene_of_the_sheet_that_owns_it`; `--native --only nativeedit`
       (capsules drawn with the page told of nothing, and after it has merged).
  9. A gesture Rust's from the pen's first sample, the page's toolbar staying (in, off by default:
     Settings > Diagnostics > Fast eraser): the eraser, whose page side costs the most.
     - The page decides at the pen's touch, as for the live ink (`r`) and the laser (`L`): with the
       setting on, a shell that advertises `shellEraser` and Rust's copy in step with the note
       (rustCore `documentInStep`: nothing of the page's queued or on its way), it sends `E` (its
       canvas's rect, the eraser's size, mode and hold; src/ink/nativeInk.ts) and does nothing more.
     - The shell (`ONInkView` / `InkOverlay` `eraseBegin`) gives Rust the touch's samples from the
       first (`opennote_shell_erase_*`); crates/native `eraser.rs` cuts the copy as they come, the
       render thread shows the ink going, the ring and a snapped shape's band before each frame
       (`eraser::frame`), and the page takes one edit at the lift.
     - Every `E` is answered once (`__opennoteShellErase`): 'done' with its samples and hits (the
       crash log's `erase`, `shell: true`), or 'refused', and the page then erases along the same
       places itself when the pen lifts.
     - The eraser is the page's: its size in page px (the native editor's was in view px), each
       sample, hold to snap and the shape sized by the pen, erased along once a frame. It also
       erases between samples, where the page's leaves ink under a fast pen.
     - `--native --only shellerase [--part stroke|partial|rest]` (a zigzag of 1.2 s at 150 % over
       3,031 strokes, page CPU 4x slower): the same strokes gone and the same cuts as the page's
       (169,108 and 170,395 page px of ink left by both), main thread 4,287 -> 103 ms (whole
       strokes) and 6,661 -> 113 ms (precision), longest frame 66.7 and 100 -> 16.8 ms; undone in
       one step, snapped, refused, twice in a row. Tests in `eraser.rs`; `tests/jni/run.sh`. Not run
       on a device yet: the setting stays off until it has been.
     - Next by the same route: the lasso and a selection's drag, then the pen (its line is Rust's
       already; its commit is still the page's).
     Next, before the shells can turn the whole editor on: the web view stays shown and streams the sheets as they
     come near (hidden, it gets no frames, so a sheet scrolled to would have no ink); pictures and
     text boxes moved or edited natively show once the page has drawn them again; the shells stop
     opening a note from the store; the text keyboard.
- **Acceptance**: `richtext`, `boxes`, `latexshift` against the page; the owner's notes open and
  look the same as their PDF exports; old notes load unchanged (the stored format does not change).

### S4. Native chrome

- Toolbar, tool popovers, lasso bar, page indicator and zoom, conversion progress: native
  (decision 2). The web view no longer shows anything over an open note.
- **Acceptance**: `header`, `popups`, `selbar` equivalents on the native views; back gesture and
  safe areas as today.

### S5. Storage in Rust

- crates/store (SQLite) becomes the storage; the app's IndexedDB data is migrated once, kept
  read-only until the owner confirms, and exportable both ways (rollback). Backups and
  `.opennote` files keep their format.
- **Acceptance**: every note of the owner's library migrated and compared stroke for stroke
  (the storage round-trip test, run on the real data); a rollback release proven before it.

### S6. WebKit detached from the open note

- Opening a note hides and pauses the web view; it is used for the library, settings and dialogs
  only. Export, print and import move to the native side or run off the hot path.
- The page's rendering is retired (rust-native-canvas.md N7), CLAUDE.md rewritten.

## Decisions for the owner

Decided 2026-11-30: 1 yes (ADR-011); 2 platform views (UIKit / SwiftUI, Android Views); 3
cosmic-text, the system's fonts; 4 a hidden web view kept as the formula and TikZ renderer (KaTeX
and TikZJax as today, pictures for the canvas); 5 storage last, in a release of its own with a
proven rollback.

1. **Replace ADR-001** for the open note: WebKit leaves the editor; it keeps library, settings,
   dialogs.
2. **Native chrome (S4)**: platform views (UIKit / SwiftUI and Android Views / Compose: two
   codebases, the systems' own glass and gestures) or drawn by Rust in the canvas (one codebase,
   crates/ui; accessibility and text input built by us).
3. **Text engine (S3)**: cosmic-text (shaping, wrapping, editing helpers) or parley (layout of
   rich text, the Linebender stack); both pure Rust. The fonts: the system's (as today) or bundled.
4. **Formulas and TikZ (S3)**: a hidden web view kept only as a renderer (KaTeX and TikZJax as
   today, off the hot path, exact same look), or a Rust math layout (no WebKit at all, a new look
   to check formula by formula).
5. **Storage (S5)**: when to move the library to SQLite (the one stage that touches the owner's
   data).

## Risks

- **Parity**: the editor has years of fixes recorded in CLAUDE.md; each stage carries its benches
  over before the page's code goes.
- **Two shells**: everything native is written twice (iOS, Android) unless drawn by Rust.
- **Data** (S5): the migration is the only irreversible step; it ships alone, with a rollback.
- **Unknown cause of the 60 Hz drawables**: S1 removes the page's work during gestures; if the
  drawables still come back at 60 Hz, the cause is elsewhere and is measured before S2.
