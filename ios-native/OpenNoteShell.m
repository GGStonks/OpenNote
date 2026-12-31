// OpenNote iOS shell.
//
// A minimal native host for the OpenNote web app that can be compiled on Linux (clang + ld64.lld +
// an iPhoneOS SDK) without Xcode. It replaces the stub binary of v1.0's release script, which had no
// app delegate and no web view and therefore could not show the app.
//
//  - Serves the bundled web app from <App>.app/public through the custom scheme opennote://app/
//    (module scripts, Web Workers, WebAssembly and IndexedDB need a real origin, not file://).
//  - Exposes window.webkit.messageHandlers.opennote (reply handler) for:
//      http   native NSURLSession requests (the Qwen3-VL server is plain http on LAN/Tailscale,
//             which a WebView would block as mixed content / CORS),
//      share  writes an exported file and opens the share sheet (Save to Files, AirDrop, ...),
//      print  prints the web view (print layout) -> "Save to Files" gives a PDF.
//      pdfPage the print layout as a PDF without the dialog (PDF export); printPdf prints a PDF.
//      haptic UIImpactFeedbackGenerator tick (smart-pen snapping).
//      rust   runs a method of the app's Rust library (crates/native, linked statically) on a
//             framed request, off the main thread, base64 (the fallback: the page posts binary to
//             opennote://app/__rust/<method>, ONSchemeHandler); src/services/rustCore.ts.
//  - Apple Pencil double-tap is forwarded as the DOM event "opennote:pencilDoubleTap".
//  - 240 Hz Pencil input: WKWebView delivers pointer events once per display frame and has no
//    getCoalescedEvents, so the window (ONWindow sendEvent:, ahead of all gesture recognizers and
//    without changing the event) forwards every coalesced UITouch sample (precise location, force, altitude, azimuth,
//    timestamp) to window.__opennotePencil (src/ink/nativePencil.ts); the app models and predicts
//    the ink itself.
//  - iPadOS Scribble is removed from the web view: it holds back Pencil strokes while deciding
//    whether they are handwriting for a text field, which dropped/delayed ink on the canvas.
//  - Full refresh rate: while the screen is touched, a display link asks for the display's maximum
//    rate (120 Hz on ProMotion iPads, nothing to do on 60 Hz ones). WebKit's "near 60 fps" page
//    rendering is lifted only where the display is faster than 60 Hz (kPageRateKey "auto"): lifted
//    on a 60 Hz iPad it left every page drawing at 30 fps. If the page then measures under 50 fps
//    (src/services/frameRate.ts), it says so (kPageUnlockFailedKey) and the next start keeps the cap.
//  - Pinch zoom at the display's rate (ONPinchOverlay): WebKit draws the page at 30 fps in Low Power
//    Mode or when the iPad is hot, so while two fingers zoom the shell shows a snapshot of the
//    canvas and scales it itself (src/editor/nativePinch.ts).
//  - With the native canvas, scroll and pinch are Rust's (rust/DECISIONS.md ADR-006): the window
//    hands every finger touch that starts over the note to crates/viewport (opennote_viewport_touch,
//    before the web view sees it; the camera moves once two are down), the canvas thread advances
//    the camera and draws at the display's best rate, then pushes the camera to the page
//    (window.__opennoteCamera, at most once per page frame), which mirrors it.
//  - JS alert/confirm/prompt panels and microphone permission (audio notes) are implemented.

#include <stdatomic.h>
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <QuartzCore/QuartzCore.h>
#import <QuartzCore/CAMetalLayer.h>
#import <Metal/Metal.h>
#import <objc/message.h>
#include <execinfo.h>
#include <fcntl.h>
#include <signal.h>
#include <unistd.h>
#include <mach-o/dyld.h>

#pragma mark - Native crash capture

// A crash in the shell or the Rust library (an Objective-C exception, a fatal signal, a Rust
// panic) is written to a file as it happens and handed to the page at the next start
// (OpenNoteNative.nativeCrash): the crash report then names it. The page's own log only saw
// "the app restarted moments after".
extern void opennote_set_crash_file(const char *path);
static int gCrashFd = -1;
static char gCrashSlide[64];

static NSString *ONCrashPath(void) {
    NSString *caches = NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES).firstObject;
    return [caches stringByAppendingPathComponent:@"opennote-native-crash.txt"];
}

static void ONCrashWrite(const char *str) {
    if (gCrashFd >= 0 && str) write(gCrashFd, str, strlen(str));
}

// Async-signal-safe: write, backtrace, backtrace_symbols_fd only.
static void ONCrashSignal(int sig) {
    char head[48] = "\nfatal signal ";
    size_t n = strlen(head);
    int v = sig;
    char digits[8];
    int d = 0;
    do { digits[d++] = (char)('0' + v % 10); v /= 10; } while (v && d < 7);
    while (d) head[n++] = digits[--d];
    head[n++] = '\n';
    head[n] = 0;
    ONCrashWrite(head);
    ONCrashWrite(gCrashSlide);
    void *frames[64];
    int count = backtrace(frames, 64);
    if (gCrashFd >= 0) backtrace_symbols_fd(frames, count, gCrashFd);
    signal(sig, SIG_DFL);
    raise(sig);
}

static void ONCrashException(NSException *e) {
    NSString *text = [NSString stringWithFormat:@"\nexception %@: %@\n%s%@\n", e.name, e.reason, gCrashSlide, [e.callStackSymbols componentsJoinedByString:@"\n"]];
    ONCrashWrite(text.UTF8String);
}

/** The last run's crash (or nil), taken once: the file is emptied for this run. */
static NSString *ONTakeNativeCrash(void) {
    NSString *path = ONCrashPath();
    NSString *text = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
    [[NSFileManager defaultManager] removeItemAtPath:path error:nil];
    text = [text stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    return text.length ? text : nil;
}

static void ONInstallCrashCapture(NSString *version) {
    NSString *path = ONCrashPath();
    gCrashFd = open(path.fileSystemRepresentation, O_WRONLY | O_CREAT | O_APPEND, 0644);
    snprintf(gCrashSlide, sizeof gCrashSlide, "app %s slide 0x%lx\n", version.UTF8String, (unsigned long)_dyld_get_image_vmaddr_slide(0));
    NSSetUncaughtExceptionHandler(ONCrashException);
    int sigs[] = { SIGSEGV, SIGBUS, SIGABRT, SIGILL, SIGFPE, SIGTRAP };
    for (size_t i = 0; i < sizeof sigs / sizeof sigs[0]; i++) {
        struct sigaction sa;
        memset(&sa, 0, sizeof sa);
        sa.sa_handler = ONCrashSignal;
        sigemptyset(&sa.sa_mask);
        sigaction(sigs[i], &sa, NULL);
    }
    opennote_set_crash_file(path.fileSystemRepresentation);
}

static NSString *const kScheme = @"opennote";
static NSString *const kHost = @"app";
static NSString *const kVersion = @"3.2.8";
/** NSUserDefaults: the page's frame rate, "auto" (default), "60" or "max" (Settings > Diagnostics; next start). */
static NSString *const kPageRateKey = @"OpenNotePageRate";
/** NSUserDefaults: lifting the cap left the page under 50 fps here ("auto" keeps the cap since). */
static NSString *const kPageUnlockFailedKey = @"OpenNotePageUnlockFailed";
/** Before 2.3.13: the "unlocked page frame rate" switch (on = "max"). */
static NSString *const kPage120Key = @"OpenNotePage120Hz";
/** NSUserDefaults: the UI theme's background ("#RRGGBB", setLaunchTheme), shown until the page paints. */
static NSString *const kLaunchColorKey = @"OpenNoteLaunchColor";
// The native canvas (Rust, under a see-through web view) draws the page's ink and paper on every
// run (docs/rust-native-canvas.md N2), except the one after a native crash: that run the page draws
// them itself, so a canvas that crashed at start can never keep the app from opening.

/** The app's theme background (the system's before the app has sent one): window and web view at start. */
static UIColor *ONLaunchColor(void) {
    NSString *hex = [[NSUserDefaults standardUserDefaults] stringForKey:kLaunchColorKey];
    unsigned int rgb = 0;
    if (hex.length == 7 && [hex hasPrefix:@"#"] && [[NSScanner scannerWithString:[hex substringFromIndex:1]] scanHexInt:&rgb]) {
        return [UIColor colorWithRed:((rgb >> 16) & 255) / 255.0 green:((rgb >> 8) & 255) / 255.0 blue:(rgb & 255) / 255.0 alpha:1];
    }
    return [UIColor systemGroupedBackgroundColor];
}

@interface ONFrameRateBooster : NSObject
- (void)poke;
@end

@interface ONInkView : UIView
@property (nonatomic, readonly) BOOL active;
- (void)handleMessage:(NSString *)msg;
- (void)leadTo:(CGPoint)p;
- (void)dropLead;
- (void)touchEnded;
// The Pencil's samples as the page gets them (native live ink in Rust: "r" messages).
- (void)pencilBegan;
- (void)pencilSampleX:(double)x y:(double)y force:(double)force time:(double)t;
- (void)pencilBatchDone;
- (void)pencilEnded;
// The Pencil leaves the glass (the event's samples are the laser's last, "on" false).
- (void)pencilLifting;
@end

// The Rust camera (crates/native viewport_service.rs): fingers in, the camera out for the page.
extern bool opennote_viewport_touch(int64_t id, int32_t phase, double x, double y);
extern int32_t opennote_viewport_touches(const double *samples, int32_t n);
extern void opennote_viewport_display_hz(double hz);
extern void opennote_viewport_link(double duration, double lead);
extern bool opennote_viewport_busy(void);
extern bool opennote_viewport_has_push(void);
extern char *opennote_viewport_poll(void);
extern char *opennote_viewport_pen(bool down);
extern void opennote_viewport_free(char *p);

// Verified OTA web-bundle manager (crates/native ota_service.rs).
extern char *opennote_ota_boot_root(const char *ota_dir, const char *native_ver, char **out_version, bool *out_rolled_back);
extern bool opennote_ota_install_zip(const char *zip_path, const char *ota_dir, const char *version, const char *min_native, const char *expected_sha256, const char *native_ver, char **out_err);
extern bool opennote_ota_confirm(const char *ota_dir);
extern bool opennote_ota_mark_booting(const char *ota_dir, const char *version);
extern void opennote_ota_clear(const char *ota_dir);
extern char *opennote_ota_active_version(const char *ota_dir, const char *native_ver);
extern void opennote_ota_free(char *p);

extern bool opennote_editor_config(const char *json_ptr);
extern int32_t opennote_editor_touch(int32_t phase, double x, double y, double force, double t_ms);
extern bool opennote_editor_key(const char *json_ptr);
extern bool opennote_editor_undo(void);
extern bool opennote_editor_redo(void);

extern bool opennote_store_open(const char *path_ptr);
extern char *opennote_store_list_notes(void);
extern char *opennote_store_open_note_in_canvas(const char *id_ptr, double width, double height, double dpr, bool dark_desk);
extern bool opennote_store_save_active(void);
extern void opennote_store_free(char *p);

/** Not in Documents: the Files app shows that folder. */
static NSString *ONStorePath(void) {
    NSString *dir = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject
        ?: NSTemporaryDirectory();
    [NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    return [dir stringByAppendingPathComponent:@"opennote.sqlite"];
}

static NSString *ONOtaDir(void) {
    NSString *appSupport = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject
        ?: NSTemporaryDirectory();
    return [[appSupport stringByAppendingPathComponent:@"OpenNote"] stringByAppendingPathComponent:@"ota"];
}
/** The web view the camera is pushed to (the canvas thread evaluates it on the main thread). */
static __weak WKWebView *gCameraWebView;

// The camera to the page, one evaluation at a time (main thread): a push asked for while the last
// is still running in the page is sent, with the newest camera, once that one has run. Never a
// queue of stale cameras, never more than one evaluateJavaScript in flight.
static BOOL gCameraInFlight = NO;
static BOOL gCameraAgain = NO;
static void ONPushCamera(void) {
    if (gCameraInFlight) { gCameraAgain = YES; return; }
    WKWebView *web = gCameraWebView;
    if (!web) return;
    char *cam = opennote_viewport_poll();
    if (!cam) return;
    NSString *json = [NSString stringWithUTF8String:cam];
    opennote_viewport_free(cam);
    if (!json) return;
    gCameraInFlight = YES;
    NSString *js = [NSString stringWithFormat:@"window.__opennoteCamera&&window.__opennoteCamera(%@)", json];
    [web evaluateJavaScript:js completionHandler:^(id r, NSError *e) {
        gCameraInFlight = NO;
        if (gCameraAgain) { gCameraAgain = NO; ONPushCamera(); }
    }];
}
/** Set by the canvas thread, cleared on the main thread: one dispatch per push at most. */
static atomic_bool gCameraPushQueued;
/** True while the pure-Rust UIKit/Metal native editor owns input & chrome (zero WebKit). */
static atomic_bool gNativeEditorActive;

#pragma mark - 240 Hz Apple Pencil samples

// The samples are taken in the window's sendEvent:, which every touch event passes through before
// any gesture recognizer. v1.7 used a passive gesture recognizer on the web view instead, but
// WebKit fails the web view's other recognizers once the page handles the touch (preventDefault on
// pointerdown, ~10 ms later): the recognizer stopped receiving samples and every stroke was cut
// off after its first few milliseconds.
@class ONRustCanvasView;
@class ONNativeChromeView;

@interface ONWindow : UIWindow
@property (nonatomic, weak) WKWebView *webView;
@property (nonatomic, strong) ONFrameRateBooster *booster;
@property (nonatomic, weak) ONInkView *inkView;
@property (nonatomic, weak) ONRustCanvasView *rustCanvasView;
@property (nonatomic, weak) ONNativeChromeView *nativeChromeView;
@property (nonatomic, assign) BOOL nativeEditorActive;
/// The native editor changed the note the page holds: the page takes the change and saves it
/// (rustCore.ts documentNative).
- (void)tellPageOfNativeEdit;
@end

@implementation ONWindow {
    __weak UITouch *_pencil;
    __weak UITouch *_nativeFinger;
}

// A number as the page reads it: printed as ONAppendTouch prints it, parsed back.
static double ONAsSent(const char *format, double v) {
    char buf[64];
    snprintf(buf, sizeof buf, format, v);
    return strtod(buf, NULL);
}

static void ONAppendTouch(NSMutableString *js, UITouch *t, UIView *view) {
    CGPoint p = [t preciseLocationInView:view];
    CGFloat maxForce = t.maximumPossibleForce > 0 ? t.maximumPossibleForce : 1;
    [js appendFormat:@"%.3f,%.3f,%.4f,%.5f,%.4f,%.4f,", p.x, p.y, t.force / maxForce, t.timestamp,
                     t.altitudeAngle, [t azimuthAngleInView:view]];
}

- (void)sendEvent:(UIEvent *)event {
    if (event.type == UIEventTypeTouches) {
        [self.booster poke];
        if (self.nativeEditorActive && self.rustCanvasView) {
            [self forwardNativeEditorTouches:event];
            [self forwardFingers:event];
            [super sendEvent:event];
            return;
        }
        if (self.webView) [self forwardPencil:event];
        if (self.webView && self.rustCanvasView) [self forwardFingers:event];
    }
    [super sendEvent:event];
}

- (void)tellPageOfNativeEdit {
    [self.webView evaluateJavaScript:@"window.__opennoteNativeEdits&&void window.__opennoteNativeEdits()" completionHandler:nil];
}

// Pure-Rust canvas input (zero WKWebView): routes Apple Pencil (and single-finger draw/select
// when no pinch is active and outside Liquid Glass chrome controls) straight to opennote_editor_touch.
- (void)forwardNativeEditorTouches:(UIEvent *)event {
    UIView *canvas = (UIView *)self.rustCanvasView;
    if (!canvas) return;
    UIView *chrome = (UIView *)self.nativeChromeView;
    NSInteger directCount = 0;
    for (UITouch *t in event.allTouches) {
        if (t.type == UITouchTypeDirect && t.phase != UITouchPhaseEnded && t.phase != UITouchPhaseCancelled) {
            directCount++;
        }
    }
    for (UITouch *touch in event.allTouches) {
        BOOL isPencil = touch.type == UITouchTypePencil;
        if (!isPencil && touch.type != UITouchTypeDirect) continue;
        int phase;
        switch (touch.phase) {
            case UITouchPhaseBegan: phase = 0; break;
            case UITouchPhaseMoved: phase = 1; break;
            case UITouchPhaseEnded: phase = 2; break;
            case UITouchPhaseCancelled: phase = 3; break;
            default: continue;
        }
        if (phase == 0) {
            UIView *hit = touch.view ?: [self hitTest:[touch locationInView:self] withEvent:event];
            if (chrome && [hit isDescendantOfView:chrome]) continue;
            CGPoint pt = [touch locationInView:canvas];
            if (!CGRectContainsPoint(canvas.bounds, pt)) continue;
            if (isPencil) {
                _pencil = touch;
            } else {
                if (_pencil || directCount > 1) continue;
                _nativeFinger = touch;
            }
        } else if (isPencil) {
            if (touch != _pencil) continue;
        } else {
            if (touch != _nativeFinger) continue;
        }
        NSArray<UITouch *> *samples = (phase == 1) ? [event coalescedTouchesForTouch:touch] : nil;
        if (!samples.count) samples = @[ touch ];
        for (UITouch *c in samples) {
            CGPoint p = [c preciseLocationInView:canvas];
            CGFloat maxF = c.maximumPossibleForce > 0 ? c.maximumPossibleForce : 1.0;
            opennote_editor_touch(phase, p.x, p.y, c.force / maxF, c.timestamp * 1000.0);
        }
        if (phase >= 2) {
            [self tellPageOfNativeEdit];
            if (isPencil) _pencil = nil;
            else _nativeFinger = nil;
        }
    }
}

// Fingers to the Rust camera (ADR-006 / ADR-010), before the web view and every gesture recognizer:
// the web view delegates note touch scrolling to Rust at 120 Hz. Rust takes touches that start
// over the note and moves the camera (one finger in stylus-only mode, or two fingers).
// A finger landing while the Pencil writes is the hand resting.
- (void)forwardFingers:(UIEvent *)event {
    UIView *coordView = (self.nativeEditorActive && self.rustCanvasView)
        ? (UIView *)self.rustCanvasView
        : (UIView *)self.webView;
    if (!coordView) return;
    UIView *chrome = (UIView *)self.nativeChromeView;
    // Every finger of the event at once, each sample with its own time (UITouch.timestamp, the
    // clock Rust and the display link share) and the coalesced ones between events: the camera is
    // resampled at each display frame's time, so the main thread's delivery jitter never shows.
    double buf[6 * 64];
    int n = 0;
    for (UITouch *touch in event.allTouches) {
        if (touch.type != UITouchTypeDirect) continue;
        int phase;
        switch (touch.phase) {
            case UITouchPhaseBegan: phase = 0; break;
            case UITouchPhaseMoved: phase = 1; break;
            case UITouchPhaseEnded: phase = 2; break;
            case UITouchPhaseCancelled: phase = 3; break;
            default: continue; // stationary
        }
        if (phase == 0) {
            if (_pencil) continue;
            UIView *hit = touch.view ?: [self hitTest:[touch locationInView:self] withEvent:event];
            if (self.nativeEditorActive) {
                if (chrome && [hit isDescendantOfView:chrome]) continue;
                if (!CGRectContainsPoint(coordView.bounds, [touch locationInView:coordView])) continue;
            } else if (![hit isDescendantOfView:self.webView] && ![hit isDescendantOfView:(UIView *)self.rustCanvasView]) {
                continue;
            }
        }
        double ident = (double)(int64_t)(uintptr_t)(__bridge void *)touch;
        NSArray<UITouch *> *samples = phase == 1 ? [event coalescedTouchesForTouch:touch] : nil;
        if (samples.count == 0) samples = @[touch];
        for (UITouch *c in samples) {
            if (n >= 64) break;
            CGPoint p = [c preciseLocationInView:coordView];
            buf[6 * n] = ident;
            buf[6 * n + 1] = phase;
            buf[6 * n + 2] = p.x;
            buf[6 * n + 3] = p.y;
            buf[6 * n + 4] = c.timestamp;
            // The hand resting to write is told from a finger by its size (viewport_service.rs).
            buf[6 * n + 5] = c.majorRadius;
            n++;
        }
    }
    if (n > 0) opennote_viewport_touches(buf, n);
}

/// Where the Pencil last was (the view's points): its palette's place without a hover pose, its ticks'.
static CGPoint gPencilAt;

// phase: 0 began, 1 moved, 2 ended, 3 cancelled. Samples: x, y, force 0..1, time (s), altitude, azimuth.
- (void)forwardPencil:(UIEvent *)event {
    WKWebView *view = self.webView;
    for (UITouch *touch in event.allTouches) {
        if (touch.type != UITouchTypePencil) continue;
        int phase;
        switch (touch.phase) {
            case UITouchPhaseBegan: phase = 0; break;
            case UITouchPhaseMoved: phase = 1; break;
            case UITouchPhaseEnded: phase = 2; break;
            case UITouchPhaseCancelled: phase = 3; break;
            default: continue; // stationary, hover
        }
        if (phase == 0) {
            // Only touches on the web content (not on a share sheet or an alert over it).
            UIView *hit = touch.view ?: [self hitTest:[touch locationInView:self] withEvent:event];
            if (![hit isDescendantOfView:view] && (!self.rustCanvasView || ![hit isDescendantOfView:(UIView *)self.rustCanvasView])) continue;
            _pencil = touch;
            // The pen pins the Rust camera (a palm taken for a scroll, a glide): it stops where
            // it shows until the lift, and the page is given that camera before the pen's first
            // sample, so it places its content there before it reads where the pen is.
            if (self.rustCanvasView) {
                char *cam = opennote_viewport_pen(true);
                NSString *json = cam ? [NSString stringWithUTF8String:cam] : nil;
                if (cam) opennote_viewport_free(cam);
                if (json) [view evaluateJavaScript:[NSString stringWithFormat:@"window.__opennoteCamera&&window.__opennoteCamera(%@)", json] completionHandler:nil];
            }
        } else if (touch != _pencil) {
            continue;
        }
        gPencilAt = [touch locationInView:view];
        NSMutableString *js = [NSMutableString stringWithFormat:@"window.__opennotePencil&&window.__opennotePencil(%d,%.5f,[",
                                                                phase, [NSProcessInfo processInfo].systemUptime];
        NSArray<UITouch *> *samples = [event coalescedTouchesForTouch:touch];
        if (!samples.count) samples = @[ touch ];
        for (UITouch *t in samples) ONAppendTouch(js, t, view);
        // The same samples, as the page reads them, to the native live ink (Rust, "r").
        ONInkView *liveInk = self.inkView;
        if (phase == 0) [liveInk pencilBegan];
        if (phase >= 2) [liveInk pencilLifting];
        for (UITouch *t in samples) {
            CGPoint p = [t preciseLocationInView:view];
            CGFloat maxForce = t.maximumPossibleForce > 0 ? t.maximumPossibleForce : 1;
            [liveInk pencilSampleX:ONAsSent("%.3f", p.x) y:ONAsSent("%.3f", p.y) force:ONAsSent("%.4f", t.force / maxForce)
                              time:ONAsSent("%.5f", t.timestamp)];
        }
        [liveInk pencilBatchDone];
        // The Pencil lifted: the finished line, made here from the same samples (Rust), at once.
        if (phase == 2) [liveInk pencilEnded];
        // No predictedTouches: the web app's ink engine (src/ink/nib.ts) predicts the pen itself.
        [js appendString:@"],[])"];
        [view evaluateJavaScript:js completionHandler:nil];
        // Native live ink: the line reaches the pen's newest position now, not after the page. Not
        // to samples without force: the Pencil leaving the glass, which the ink engine leaves out of
        // the ink (the line ends where it lifted); drawing the lead to them made the ink overshoot
        // past its end until the page took the stroke over. Nor to an older sample once one without
        // force came: the line runs on past it, and the lead back to it showed as a chord. The page
        // keeps the same lead (src/ink/nativePencil.ts): its finished stroke ends there.
        ONInkView *ink = self.inkView;
        UITouch *newest = samples.lastObject;
        CGFloat maxForce = newest.maximumPossibleForce > 0 ? newest.maximumPossibleForce : 1;
        CGFloat normForce = newest.force / maxForce;
        if (ink.active && phase == 1) {
            if (normForce >= 0.05) [ink leadTo:[newest preciseLocationInView:view]];
            else [ink dropLead];
        }
        if (phase >= 2) {
            _pencil = nil;
            char *cam = opennote_viewport_pen(false);
            if (cam) opennote_viewport_free(cam);
            [ink dropLead];
            [ink touchEnded];
        }
    }
}

@end

#pragma mark - Files opened in OpenNote ("Open in…", the share sheet, Files)

/**
 * Files other apps hand to OpenNote (Info.plist CFBundleDocumentTypes: PDF, Word, pictures, text,
 * .opennote, Notability) are copied here, one folder per file, and served to the page at
 * opennote://app/__inbox/<id>/<name> (ONSchemeHandler); the page fetches and imports them
 * (src/platform.ts listenForOpenedFiles) and says when it is done ("inboxDone"). Emptied at launch.
 */
static NSString *ONInboxDir(void) {
    return [NSTemporaryDirectory() stringByAppendingPathComponent:@"inbox"];
}

#pragma mark - Bundled web app over opennote://app/

// The app's Rust library (crates/native/src/lib.rs: methods and framing).
extern uint8_t *opennote_rs_call(const char *method, const uint8_t *input, size_t len, size_t *out_len);
extern void opennote_rs_free(uint8_t *ptr, size_t len);
// Native live ink (crates/native/src/live.rs).
typedef struct LiveHandle LiveHandle;
extern LiveHandle *opennote_live_new(const double *params, size_t n);
extern bool opennote_live_add(LiveHandle *h, double x, double y, double force, double t);
extern const double *opennote_live_update(LiveHandle *h, size_t *fresh, size_t *n);
extern void opennote_live_free(LiveHandle *h);
extern const double *opennote_live_finished(LiveHandle *h, const char *pen_style, double width, size_t *n);
// The laser drawn here from the Pencil's samples ("L"), mirrored to the cast (crates/native lib.rs).
extern bool opennote_laser(const double *params, size_t n, double x, double y, bool on, double *out);
extern bool opennote_shell_erase_begin(const double *params, size_t n, bool partial, bool hold);
extern int32_t opennote_shell_erase_add(double x, double y);
extern bool opennote_shell_erase_end(uint32_t *out);

// Native GPU Canvas (crates/canvas, crates/native canvas_service.rs). The library owns the canvas:
// the shell holds no handle, only whether it is attached.
extern bool opennote_canvas_attach_layer(void *layer, uint32_t w, uint32_t h);
extern void opennote_canvas_resize(uint32_t w, uint32_t h);
/** Synchronous: when it returns no draw uses the layer. */
extern void opennote_canvas_detach(void);
extern bool opennote_canvas_draw_active(void);
extern bool opennote_canvas_draw_at(double present_s);


// One Rust call at a time, in order, never on the main thread.
static dispatch_queue_t ONRustQueue(void) {
    static dispatch_queue_t q;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        q = dispatch_queue_create("opennote.rust", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
    });
    return q;
}

// Runs a Rust method on a framed request (on ONRustQueue); the framed reply.
static NSData *ONRustRun(NSString *method, NSData *request) {
    size_t outLen = 0;
    uint8_t *out = opennote_rs_call(method.UTF8String, request.bytes, request.length, &outLen);
    NSData *reply = [NSData dataWithBytes:out length:outLen];
    opennote_rs_free(out, outLen);
    return reply;
}

// A request's body: WebKit gives it as HTTPBody or as a stream.
static NSData *ONRequestBody(NSURLRequest *req) {
    if (req.HTTPBody) return req.HTTPBody;
    NSInputStream *in = req.HTTPBodyStream;
    if (!in) return nil;
    NSMutableData *body = [NSMutableData data];
    uint8_t buf[65536];
    [in open];
    NSInteger n;
    while ((n = [in read:buf maxLength:sizeof buf]) > 0) [body appendBytes:buf length:(NSUInteger)n];
    [in close];
    return n < 0 ? nil : body;
}

// Scheme tasks still running (main thread only): a stopped task must not be answered.
static NSMutableSet *ONLiveTasks(void) {
    static NSMutableSet *s;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ s = [NSMutableSet set]; });
    return s;
}

@interface ONSchemeHandler : NSObject <WKURLSchemeHandler>
@property (nonatomic, copy) NSString *root;
@end

@implementation ONSchemeHandler

static NSString *ONMimeType(NSString *ext) {
    static NSDictionary<NSString *, NSString *> *map;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        map = @{
            @"html": @"text/html", @"js": @"text/javascript", @"mjs": @"text/javascript", @"css": @"text/css",
            @"json": @"application/json", @"svg": @"image/svg+xml", @"png": @"image/png", @"jpg": @"image/jpeg",
            @"jpeg": @"image/jpeg", @"gif": @"image/gif", @"webp": @"image/webp", @"ico": @"image/x-icon",
            @"woff": @"font/woff", @"woff2": @"font/woff2", @"ttf": @"font/ttf", @"otf": @"font/otf",
            @"wasm": @"application/wasm", @"gzb": @"application/octet-stream", @"gz": @"application/octet-stream",
            @"txt": @"text/plain", @"map": @"application/json",
        };
    });
    return map[ext.lowercaseString] ?: @"application/octet-stream";
}

- (void)webView:(WKWebView *)webView startURLSchemeTask:(id<WKURLSchemeTask>)task {
    NSURL *url = task.request.URL;
    NSString *path = url.path.length > 1 ? url.path : @"/index.html";
    path = [path stringByRemovingPercentEncoding] ?: path;
    if ([path hasPrefix:@"/__rust/"] && [task.request.HTTPMethod isEqualToString:@"POST"]) {
        // The app's Rust library, binary both ways (src/services/rustCore.ts): no base64, no JSON.
        NSString *method = [path substringFromIndex:8];
        NSData *request = ONRequestBody(task.request);
        [ONLiveTasks() addObject:task];
        dispatch_async(ONRustQueue(), ^{
            NSData *reply = request ? ONRustRun(method, request) : nil;
            dispatch_async(dispatch_get_main_queue(), ^{
                if (![ONLiveTasks() containsObject:task]) return;
                [ONLiveTasks() removeObject:task];
                NSInteger status = reply ? 200 : 400;
                NSData *body = reply ?: [NSData data];
                NSHTTPURLResponse *response = [[NSHTTPURLResponse alloc] initWithURL:url statusCode:status HTTPVersion:@"HTTP/1.1" headerFields:@{
                    @"Content-Type": @"application/octet-stream",
                    @"Content-Length": [NSString stringWithFormat:@"%lu", (unsigned long)body.length],
                    @"Cache-Control": @"no-store",
                }];
                [task didReceiveResponse:response];
                [task didReceiveData:body];
                [task didFinish];
            });
        });
        return;
    }
    NSString *file = [[self.root stringByAppendingPathComponent:path] stringByStandardizingPath];

    NSData *data = nil;
    BOOL isDir = NO;
    if ([path hasPrefix:@"/__inbox/"]) {
        // A file opened in OpenNote: only from the inbox folder.
        NSString *inbox = [ONInboxDir() stringByStandardizingPath];
        NSString *opened = [[inbox stringByAppendingPathComponent:[path substringFromIndex:9]] stringByStandardizingPath];
        if ([opened hasPrefix:[inbox stringByAppendingString:@"/"]] && [[NSFileManager defaultManager] fileExistsAtPath:opened isDirectory:&isDir] && !isDir) {
            data = [NSData dataWithContentsOfFile:opened options:NSDataReadingMappedIfSafe error:nil];
        }
        file = opened;
    }
    // Never serve anything outside the bundled web root (or the inbox).
    else if ([file hasPrefix:self.root] && [[NSFileManager defaultManager] fileExistsAtPath:file isDirectory:&isDir] && !isDir) {
        data = [NSData dataWithContentsOfFile:file];
    }
    NSInteger status = data ? 200 : 404;
    if (!data) data = [NSData data];
    NSDictionary *headers = @{
        @"Content-Type": ONMimeType(file.pathExtension),
        @"Content-Length": [NSString stringWithFormat:@"%lu", (unsigned long)data.length],
        @"Cache-Control": @"no-cache",
        @"Access-Control-Allow-Origin": @"*",
    };
    NSHTTPURLResponse *response = [[NSHTTPURLResponse alloc] initWithURL:url statusCode:status HTTPVersion:@"HTTP/1.1" headerFields:headers];
    [task didReceiveResponse:response];
    [task didReceiveData:data];
    [task didFinish];
}

- (void)webView:(WKWebView *)webView stopURLSchemeTask:(id<WKURLSchemeTask>)task {
    [ONLiveTasks() removeObject:task];
}

@end

#pragma mark - Full display refresh rate

// WebKit runs requestAnimationFrame, and with it the app's scrolling, momentum and live ink, at
// 60 fps even on a 120 Hz ProMotion display: the internal feature "Prefer Page Rendering Updates
// near 60fps" (Safari > Feature Flags) is on by default. It is switched off through WebKit's
// feature-flag SPI, whose spelling changed between iOS versions; each form is tried and checked at
// runtime. Returns YES if the flag was found and turned off. The key is matched loosely too
// ("...Near60FPS..."), as WebKit has renamed flags before.
static BOOL ONEnableFullFrameRate(WKPreferences *prefs) {
    NSString *const key = @"PreferPageRenderingUpdatesNear60FPSEnabled";
    NSArray<NSArray<NSString *> *> *spis = @[
        @[ @"_features", @"_setEnabled:forFeature:" ],
        @[ @"_internalDebugFeatures", @"_setEnabled:forInternalDebugFeature:" ],
        @[ @"_experimentalFeatures", @"_setEnabled:forExperimentalFeature:" ],
    ];
    for (NSArray<NSString *> *spi in spis) {
        SEL list = NSSelectorFromString(spi[0]), set = NSSelectorFromString(spi[1]);
        if (![WKPreferences respondsToSelector:list] || ![prefs respondsToSelector:set]) continue;
        NSArray *features = ((NSArray * (*)(id, SEL))objc_msgSend)([WKPreferences class], list);
        id loose = nil;
        for (id feature in features) {
            NSString *featureKey = nil;
            @try {
                featureKey = [feature valueForKey:@"key"];
            } @catch (NSException *e) {
                continue;
            }
            if (![featureKey isKindOfClass:[NSString class]]) continue;
            if ([featureKey isEqualToString:key]) {
                ((void (*)(id, SEL, BOOL, id))objc_msgSend)(prefs, set, NO, feature);
                return YES;
            }
            if (!loose && [featureKey rangeOfString:@"Near60FPS" options:NSCaseInsensitiveSearch].location != NSNotFound) loose = feature;
        }
        if (loose) {
            ((void (*)(id, SEL, BOOL, id))objc_msgSend)(prefs, set, NO, loose);
            return YES;
        }
    }
    return NO;
}

/** The fastest refresh rate of the device's display: 60 on most iPads, 120 on ProMotion ones. */
static NSInteger ONMaxFramesPerSecond(void) {
    NSInteger fps = [UIScreen mainScreen].maximumFramesPerSecond;
    return fps > 0 ? fps : 60;
}

// A ProMotion panel runs at the highest rate any client asks for and drops to a low rate when
// nothing does, so WebKit's own requests are backed up by the shell's. While a finger or the Pencil is on the screen, and for a few seconds after (scroll
// momentum, the ink settling), a display link asks for the display's maximum rate. On a 60 Hz
// iPad there is nothing to raise and the link is never created.
@implementation ONFrameRateBooster {
    CADisplayLink *_link;
    CFTimeInterval _until;
    NSInteger _maxFps;
}

static const CFTimeInterval kBoostLinger = 3.0;

- (instancetype)init {
    if ((self = [super init])) _maxFps = ONMaxFramesPerSecond();
    return self;
}

- (void)poke {
    if (_maxFps <= 60) return;
    _until = CACurrentMediaTime() + kBoostLinger;
    if (_link) return;
    _link = [CADisplayLink displayLinkWithTarget:self selector:@selector(tick:)];
    if ([_link respondsToSelector:@selector(setPreferredFrameRateRange:)]) {
        float max = (float)_maxFps;
        _link.preferredFrameRateRange = CAFrameRateRangeMake(max, max, max);
    } else {
        _link.preferredFramesPerSecond = _maxFps;
    }
    [_link addToRunLoop:[NSRunLoop mainRunLoop] forMode:NSRunLoopCommonModes];
}

- (void)tick:(CADisplayLink *)link {
    if (CACurrentMediaTime() < _until) return;
    [_link invalidate];
    _link = nil;
}

@end

#pragma mark - Native live ink

// The stroke being written, drawn natively above the web view (src/ink/nativeInk.ts): the page
// sends the ink engine's modelled points as it models them, and this layer shows them without
// waiting for the web view's rendering (its next frame, paint and layer hand-off), which made the
// pen trail visibly on 60 Hz iPads. The geometry is the engine's (src/ink/engine/geometry.ts,
// addCapsule): fountain pen = union of capsules between consecutive points (nonzero fill, all
// wound the same way), ballpoint = round-capped line. The page keeps drawing the stroke too and
// says when its own copy is on screen ("e"); only then is this layer cleared.

typedef struct { CGFloat x, y, r; } ONInkPt;

/** One capsule exactly as addCapsule draws it (angles decreasing = canvas anticlockwise). */
static void ONAddCapsule(CGMutablePathRef path, ONInkPt a, ONInkPt b) {
    CGFloat dx = b.x - a.x, dy = b.y - a.y, d = hypot(dx, dy);
    if (d <= fabs(a.r - b.r) + 1e-6) {
        ONInkPt c = a.r >= b.r ? a : b;
        CGPathMoveToPoint(path, NULL, c.x + c.r, c.y);
        CGPathAddArc(path, NULL, c.x, c.y, c.r, 0, -M_PI, YES);
        CGPathAddArc(path, NULL, c.x, c.y, c.r, -M_PI, -2 * M_PI, YES);
        CGPathCloseSubpath(path);
        return;
    }
    CGFloat th = atan2(dy, dx), ph = acos((a.r - b.r) / d);
    CGPathMoveToPoint(path, NULL, a.x + a.r * cos(th + ph), a.y + a.r * sin(th + ph));
    CGPathAddLineToPoint(path, NULL, b.x + b.r * cos(th + ph), b.y + b.r * sin(th + ph));
    CGPathAddArc(path, NULL, b.x, b.y, b.r, th + ph, th - ph, YES);
    CGPathAddLineToPoint(path, NULL, a.x + a.r * cos(th - ph), a.y + a.r * sin(th - ph));
    CGPathAddArc(path, NULL, a.x, a.y, a.r, th - ph, th + ph - 2 * M_PI, YES);
    CGPathCloseSubpath(path);
}

/** Settled ink is split into layers of this many points: a full one is never redrawn. */
static const NSUInteger kInkChunk = 64;

/**
 * A whole live drawing (Draw tool shapes, snapped pen shapes, the snap dot) replayed from the
 * page's drawing commands (src/ink/inkRecorder.ts) with Core Graphics: what the page's canvas
 * draws, call for call. Only the area that changed is redrawn.
 */
@interface ONSceneView : UIView
- (void)showCommands:(NSArray<NSString *> *)tokens from:(NSUInteger)start clip:(CGRect)clip;
- (void)clearScene;
@end

@implementation ONSceneView {
    NSArray<NSString *> *_tokens;
    NSUInteger _start;
    CGRect _clip, _shown;
}

- (instancetype)initWithFrame:(CGRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.userInteractionEnabled = NO;
        self.opaque = NO;
        self.backgroundColor = UIColor.clearColor;
        self.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        self.contentMode = UIViewContentModeRedraw;
        _shown = CGRectNull;
    }
    return self;
}

/** Bounds of every coordinate in the commands, padded by the widest line. */
static CGRect ONSceneBounds(NSArray<NSString *> *t, NSUInteger i) {
    __block CGFloat minX = INFINITY, minY = INFINITY, maxX = -INFINITY, maxY = -INFINITY;
    CGFloat pad = 2;
    void (^add)(CGFloat, CGFloat, CGFloat) = ^(CGFloat x, CGFloat y, CGFloat r) {
        minX = MIN(minX, x - r); minY = MIN(minY, y - r); maxX = MAX(maxX, x + r); maxY = MAX(maxY, y + r);
    };
    NSUInteger n = t.count;
    while (i < n) {
        NSString *op = t[i++];
        unichar c = op.length ? [op characterAtIndex:0] : 0;
        switch (c) {
            case 'M': case 'L': if (i + 1 < n) add(t[i].doubleValue, t[i + 1].doubleValue, 0); i += 2; break;
            case 'Q': for (int k = 0; k < 2 && i + 1 < n; k++, i += 2) add(t[i].doubleValue, t[i + 1].doubleValue, 0); break;
            case 'C': for (int k = 0; k < 3 && i + 1 < n; k++, i += 2) add(t[i].doubleValue, t[i + 1].doubleValue, 0); break;
            case 'E': if (i + 2 < n) add(t[i].doubleValue, t[i + 1].doubleValue, t[i + 2].doubleValue); i += 6; break;
            case 'X': if (i + 3 < n) { add(t[i].doubleValue, t[i + 1].doubleValue, 0); add(t[i].doubleValue + t[i + 2].doubleValue, t[i + 1].doubleValue + t[i + 3].doubleValue, 0); } i += 4; break;
            case 'W': if (i < n) pad = MAX(pad, t[i].doubleValue + 2); i += 1; break;
            case 'F': case 'K': i += 4; break;
            case 'A': case 'f': case 'x': i += 1; break;
            case 'P': i += 2; break;
            case 'D': { NSUInteger cnt = i < n ? (NSUInteger)MAX(0, t[i].integerValue) : 0; i += cnt + 2; break; }
            default: break;
        }
    }
    if (minX > maxX) return CGRectNull;
    return CGRectInset(CGRectMake(minX, minY, maxX - minX, maxY - minY), -pad, -pad);
}

- (void)showCommands:(NSArray<NSString *> *)tokens from:(NSUInteger)start clip:(CGRect)clip {
    CGRect now = CGRectIntersection(ONSceneBounds(tokens, start), clip);
    CGRect dirty = CGRectUnion(_shown, now);
    _tokens = tokens;
    _start = start;
    _clip = clip;
    _shown = now;
    if (!CGRectIsNull(dirty)) [self setNeedsDisplayInRect:CGRectIntegral(dirty)];
}

- (void)clearScene {
    if (!_tokens) return;
    _tokens = nil;
    if (!CGRectIsNull(_shown)) [self setNeedsDisplayInRect:CGRectIntegral(_shown)];
    _shown = CGRectNull;
}

static CGColorRef ONColor(NSArray<NSString *> *t, NSUInteger i) {
    return [UIColor colorWithRed:t[i].doubleValue / 255 green:t[i + 1].doubleValue / 255 blue:t[i + 2].doubleValue / 255 alpha:t[i + 3].doubleValue].CGColor;
}

/** canvas arc(): a sweep of 2pi or more is a full circle; otherwise CG's own arc (same direction convention). */
static void ONArc(CGMutablePathRef p, CGFloat cx, CGFloat cy, CGFloat r, CGFloat a0, CGFloat a1, BOOL ccw) {
    if (fabs(a1 - a0) >= 2 * M_PI - 1e-4) {
        CGFloat dir = ccw ? -1 : 1;
        CGPoint start = CGPointMake(cx + r * cos(a0), cy + r * sin(a0));
        if (CGPathIsEmpty(p)) CGPathMoveToPoint(p, NULL, start.x, start.y);
        else CGPathAddLineToPoint(p, NULL, start.x, start.y);
        CGPathAddArc(p, NULL, cx, cy, r, a0, a0 + dir * M_PI, ccw);
        CGPathAddArc(p, NULL, cx, cy, r, a0 + dir * M_PI, a0 + dir * 2 * M_PI, ccw);
        return;
    }
    CGPathAddArc(p, NULL, cx, cy, r, a0, a1, ccw);
}

- (void)drawRect:(CGRect)rect {
    NSArray<NSString *> *t = _tokens;
    if (!t) return;
    CGContextRef g = UIGraphicsGetCurrentContext();
    CGContextSaveGState(g);
    CGContextClipToRect(g, _clip);
    CGMutablePathRef path = CGPathCreateMutable();
    NSUInteger i = _start, n = t.count;
    static const CGLineCap caps[] = { kCGLineCapButt, kCGLineCapRound, kCGLineCapSquare };
    static const CGLineJoin joins[] = { kCGLineJoinMiter, kCGLineJoinRound, kCGLineJoinBevel };
    while (i < n) {
        NSString *op = t[i++];
        unichar c = op.length ? [op characterAtIndex:0] : 0;
        switch (c) {
            case 'S': CGContextSaveGState(g); break;
            case 'R': CGContextRestoreGState(g); break;
            case 'F': if (i + 3 < n) CGContextSetFillColorWithColor(g, ONColor(t, i)); i += 4; break;
            case 'K': if (i + 3 < n) CGContextSetStrokeColorWithColor(g, ONColor(t, i)); i += 4; break;
            case 'A': if (i < n) CGContextSetAlpha(g, t[i].doubleValue); i += 1; break;
            case 'W': if (i < n) CGContextSetLineWidth(g, t[i].doubleValue); i += 1; break;
            case 'P': if (i + 1 < n) { CGContextSetLineCap(g, caps[MIN(2, MAX(0, t[i].intValue))]); CGContextSetLineJoin(g, joins[MIN(2, MAX(0, t[i + 1].intValue))]); } i += 2; break;
            case 'D': {
                NSUInteger cnt = i < n ? (NSUInteger)MAX(0, t[i].integerValue) : 0;
                if (i + cnt + 1 >= n) { i = n; break; }
                CGFloat lengths[16];
                NSUInteger m = MIN(cnt, (NSUInteger)16);
                for (NSUInteger k = 0; k < m; k++) lengths[k] = t[i + 1 + k].doubleValue;
                CGContextSetLineDash(g, t[i + 1 + cnt].doubleValue, m ? lengths : NULL, m);
                i += cnt + 2;
                break;
            }
            case 'N': CGPathRelease(path); path = CGPathCreateMutable(); break;
            case 'M': if (i + 1 < n) CGPathMoveToPoint(path, NULL, t[i].doubleValue, t[i + 1].doubleValue); i += 2; break;
            case 'L':
                if (i + 1 < n) {
                    if (CGPathIsEmpty(path)) CGPathMoveToPoint(path, NULL, t[i].doubleValue, t[i + 1].doubleValue);
                    else CGPathAddLineToPoint(path, NULL, t[i].doubleValue, t[i + 1].doubleValue);
                }
                i += 2;
                break;
            case 'Q': if (i + 3 < n && !CGPathIsEmpty(path)) CGPathAddQuadCurveToPoint(path, NULL, t[i].doubleValue, t[i + 1].doubleValue, t[i + 2].doubleValue, t[i + 3].doubleValue); i += 4; break;
            case 'C': if (i + 5 < n && !CGPathIsEmpty(path)) CGPathAddCurveToPoint(path, NULL, t[i].doubleValue, t[i + 1].doubleValue, t[i + 2].doubleValue, t[i + 3].doubleValue, t[i + 4].doubleValue, t[i + 5].doubleValue); i += 6; break;
            case 'E': if (i + 5 < n) ONArc(path, t[i].doubleValue, t[i + 1].doubleValue, t[i + 2].doubleValue, t[i + 3].doubleValue, t[i + 4].doubleValue, t[i + 5].intValue != 0); i += 6; break;
            case 'X': if (i + 3 < n) CGPathAddRect(path, NULL, CGRectMake(t[i].doubleValue, t[i + 1].doubleValue, t[i + 2].doubleValue, t[i + 3].doubleValue)); i += 4; break;
            case 'Z': if (!CGPathIsEmpty(path)) CGPathCloseSubpath(path); break;
            case 'f':
                CGContextAddPath(g, path);
                if (i < n && t[i].intValue == 1) CGContextEOFillPath(g); else CGContextFillPath(g);
                i += 1;
                break;
            case 's': CGContextAddPath(g, path); CGContextStrokePath(g); break;
            case 'x':
                CGContextAddPath(g, path);
                if (i < n && t[i].intValue == 1) CGContextEOClip(g); else CGContextClip(g);
                i += 1;
                break;
            default: break;
        }
    }
    CGPathRelease(path);
    CGContextRestoreGState(g);
}

@end

@implementation ONInkView {
    CALayer *_clip;
    NSMutableArray<CAShapeLayer *> *_chunks;
    CAShapeLayer *_tail, *_lead;
    NSMutableData *_settled; // ONInkPt
    NSUInteger _chunkStart;  // index of the open chunk's first point
    NSMutableData *_tailPts;
    BOOL _variable;
    CGColorRef _color;
    BOOL _hasRaw;
    CGPoint _raw;
    /** The pen lifted from the stroke shown: the next touch's samples are not its lead. */
    BOOL _lifted;
    NSUInteger _generation;
    ONSceneView *_scene;
    /** The page's id of the stroke shown ("b"'s last field; 0: none or a drawing). */
    NSInteger _currentId;
    /** Finished strokes kept on screen while the next is written, until their own "e,id". */
    NSMutableDictionary<NSNumber *, CALayer *> *_retired;
    /** The current Pencil touch's samples as the page read them: x, y, force, time (double each). */
    NSMutableData *_touch;
    /** The stroke's line computed here ("r"), from those samples; NULL: the page sends it ("u"). */
    LiveHandle *_live;
    /** The pen's style and stored width from "r" (nil: the page's "f" ends the stroke). */
    NSString *_finishStyle;
    double _finishWidth;
    /** The Pencil is on the glass (pencilBegan until pencilLifting). */
    BOOL _pencilDown;
    // The laser ("L"): drawn from the Pencil's own samples once the page says the touch is one.
    CALayer *_laserClip;
    CAShapeLayer *_laserTrail, *_laserHalo, *_laserDot;
    CADisplayLink *_laserLink;
    /** The trail: view x, y and the sample's time (s), oldest first. */
    NSMutableData *_laserPts;
    /** This touch is the laser (its samples are drawn and mirrored); its pen is down. */
    BOOL _laserOn, _laserDown;
    /** This touch erases ("E"): its samples are Rust's (crates/native eraser.rs). */
    BOOL _erasing;
    /** The page's left, top, w, rw, h, rh (toPoint) and ox, oy, k (page px to view units). */
    double _laserParams[6], _laserTf[3];
    double _laserMs, _laserHaloR, _laserDotR;
}

typedef struct { double x, y, t; } ONLaserPt;

/**
 * A finished stroke stays this long after the page says its own copy is drawn ("e"): that copy
 * reaches the screen a frame or two after the page's frame (it is composited by other processes),
 * and clearing at once let the stroke blink out and back, at 60 fps above all.
 */
static const double kInkHoldSeconds = 0.06;

- (instancetype)initWithFrame:(CGRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.userInteractionEnabled = NO;
        self.backgroundColor = UIColor.clearColor;
        self.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        _clip = [CALayer layer];
        _clip.masksToBounds = YES;
        [self.layer addSublayer:_clip];
        _scene = [[ONSceneView alloc] initWithFrame:self.bounds];
        [self addSubview:_scene];
        _chunks = [NSMutableArray array];
        _retired = [NSMutableDictionary dictionary];
        _settled = [NSMutableData data];
        _tailPts = [NSMutableData data];
        // The laser above the ink and drawings, clipped to the page's ink area.
        _laserPts = [NSMutableData data];
        _laserClip = [CALayer layer];
        _laserClip.masksToBounds = YES;
        _laserTrail = [CAShapeLayer layer];
        _laserTrail.fillColor = NULL;
        _laserTrail.lineCap = kCALineCapRound;
        _laserTrail.lineJoin = kCALineJoinRound;
        _laserHalo = [CAShapeLayer layer];
        _laserDot = [CAShapeLayer layer];
        for (CAShapeLayer *l in @[ _laserTrail, _laserHalo, _laserDot ]) {
            l.contentsScale = UIScreen.mainScreen.scale;
            [_laserClip addSublayer:l];
        }
        [self.layer addSublayer:_laserClip];
    }
    return self;
}

- (void)dealloc {
    if (_color) CGColorRelease(_color);
    if (_live) opennote_live_free(_live);
}

- (void)endLive {
    if (_live) opennote_live_free(_live);
    _live = NULL;
}

- (void)pencilBegan {
    [self eraseEnd]; // one whose lift never came
    if (!_touch) _touch = [NSMutableData data];
    _touch.length = 0;
    _pencilDown = YES;
    // A new touch is the laser only once the page says so ("L,1"); the last one's trail fades.
    _laserOn = NO;
    _laserDown = NO;
}

- (void)pencilLifting {
    _pencilDown = NO;
    if (_laserOn) _laserDown = NO;
}

- (void)pencilSampleX:(double)x y:(double)y force:(double)force time:(double)t {
    if (!_touch) _touch = [NSMutableData data];
    double s[4] = { x, y, force, t };
    [_touch appendBytes:s length:sizeof s];
    if (_live && !opennote_live_add(_live, x, y, force, t)) [self endLive];
    if (_laserOn) [self laserSampleX:x y:y time:t];
    if (_erasing) [self eraseSampleX:x y:y];
}

#pragma mark Eraser

/**
 * An eraser gesture the page gave to Rust ("E", CanvasPage shellErase): this touch's samples go
 * there from the first, the canvas shows the ink going (its render thread asks Rust each frame),
 * and each "E" is answered once, by 'refused' (the page erases itself) or 'done'.
 */
- (void)eraseBegin:(NSArray<NSString *> *)f {
    [self eraseEnd];
    double params[8];
    for (int i = 0; i < 8; i++) params[i] = strtod(f[1 + i].UTF8String, NULL);
    if (!opennote_shell_erase_begin(params, 8, [f[9] isEqualToString:@"1"], [f[10] isEqualToString:@"1"])) {
        [self tellPageOfErase:@"'refused'"];
        return;
    }
    _erasing = YES;
    const double *s = _touch.bytes;
    NSUInteger n = _touch.length / (4 * sizeof(double));
    for (NSUInteger i = 0; i < n && _erasing; i++) [self eraseSampleX:s[i * 4] y:s[i * 4 + 1]];
    // A tap: it had lifted before the page's message came.
    if (!_pencilDown) [self eraseEnd];
}

- (void)eraseSampleX:(double)x y:(double)y {
    int32_t did = opennote_shell_erase_add(x, y);
    if (did == 2) [self tellPageOfErase:@"'snapped'"];
    if (did) return;
    _erasing = NO;
    [self tellPageOfErase:@"'refused'"];
}

- (void)eraseEnd {
    if (!_erasing) return;
    _erasing = NO;
    uint32_t out[2] = { 0, 0 };
    if (opennote_shell_erase_end(out)) [self tellPageOfErase:[NSString stringWithFormat:@"'done',%u,%u", out[0], out[1]]];
    else [self tellPageOfErase:@"'refused'"];
}

- (void)tellPageOfErase:(NSString *)args {
    // The overlay lies in the web view.
    WKWebView *web = [self.superview isKindOfClass:[WKWebView class]] ? (WKWebView *)self.superview : nil;
    [web evaluateJavaScript:[NSString stringWithFormat:@"window.__opennoteShellErase&&void window.__opennoteShellErase(%@)", args] completionHandler:nil];
}

#pragma mark Laser

/**
 * The laser pointer ("L", the page's laser tool, CanvasPage drawLaser): a trail fading over the
 * page's trail time, and while the Pencil is down a dot with its halo, drawn here from the Pencil's
 * own samples on every touch event instead of the page's frames. Each sample also goes to Rust,
 * which turns it into the page's point (toPoint) and mirrors it to the cast as the page's
 * mirrorLaser did (opennote_laser); it is drawn through the page's transform, as its drawing was.
 */
- (void)laserSampleX:(double)x y:(double)y time:(double)t {
    double page[2];
    if (!opennote_laser(_laserParams, 6, x, y, _laserDown, page)) return;
    ONLaserPt p = { _laserTf[0] + page[0] * _laserTf[2], _laserTf[1] + page[1] * _laserTf[2], t };
    [_laserPts appendBytes:&p length:sizeof p];
}

/** "L,1": this Pencil touch (down, or just lifted) is the laser, from its first sample. */
- (void)laserBegin:(NSArray<NSString *> *)f {
    for (int i = 0; i < 6; i++) _laserParams[i] = strtod(f[2 + i].UTF8String, NULL);
    for (int i = 0; i < 3; i++) _laserTf[i] = strtod(f[8 + i].UTF8String, NULL);
    _laserClip.frame = CGRectMake(f[11].doubleValue, f[12].doubleValue, f[13].doubleValue, f[14].doubleValue);
    _laserClip.sublayerTransform = CATransform3DMakeTranslation(-_laserClip.frame.origin.x, -_laserClip.frame.origin.y, 0);
    _laserMs = f[15].doubleValue;
    _laserTrail.lineWidth = f[16].doubleValue;
    _laserHaloR = f[17].doubleValue;
    _laserDotR = f[18].doubleValue;
    CAShapeLayer *layers[3] = { _laserTrail, _laserHalo, _laserDot };
    for (int i = 0; i < 3; i++) {
        int c = 19 + i * 4;
        UIColor *color = [UIColor colorWithRed:f[c].doubleValue / 255 green:f[c + 1].doubleValue / 255
                                          blue:f[c + 2].doubleValue / 255 alpha:f[c + 3].doubleValue];
        if (i == 0) layers[i].strokeColor = color.CGColor;
        else layers[i].fillColor = color.CGColor;
    }
    // The page's new laser replaces the last (its trail too), from this touch's first sample.
    _laserPts.length = 0;
    _laserOn = YES;
    const double *s = _touch.bytes;
    NSUInteger n = _touch.length / (4 * sizeof(double));
    // The samples so far, the pen down at each but the last of a touch that has lifted.
    for (NSUInteger i = 0; i < n; i++) {
        _laserDown = _pencilDown || i + 1 < n;
        [self laserSampleX:s[i * 4] y:s[i * 4 + 1] time:s[i * 4 + 3]];
    }
    _laserDown = _pencilDown;
    [self laserTick:nil];
}

/** "L,0", the laser tool put down: the laser goes at once. */
- (void)laserEnd {
    _laserOn = NO;
    _laserDown = NO;
    _laserPts.length = 0;
    [self laserTick:nil];
}

/** Each display frame while the laser shows: the trail's old part goes (the head stays while down). */
- (void)laserTick:(CADisplayLink *)link {
    double now = CACurrentMediaTime();
    NSUInteger n = _laserPts.length / sizeof(ONLaserPt), from = 0;
    const ONLaserPt *p = _laserPts.bytes;
    while (from < n && now - p[from].t >= _laserMs / 1000.0 && !(_laserDown && from == n - 1)) from++;
    if (from) {
        [_laserPts replaceBytesInRange:NSMakeRange(0, from * sizeof(ONLaserPt)) withBytes:NULL length:0];
        n -= from;
        p = _laserPts.bytes;
    }
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    CGMutablePathRef trail = CGPathCreateMutable();
    if (n > 1) {
        CGPathMoveToPoint(trail, NULL, p[0].x, p[0].y);
        for (NSUInteger i = 1; i < n; i++) CGPathAddLineToPoint(trail, NULL, p[i].x, p[i].y);
    }
    _laserTrail.path = trail;
    CGPathRelease(trail);
    if (_laserDown && n) {
        CGPathRef halo = CGPathCreateWithEllipseInRect(CGRectMake(p[n - 1].x - _laserHaloR, p[n - 1].y - _laserHaloR, 2 * _laserHaloR, 2 * _laserHaloR), NULL);
        CGPathRef dot = CGPathCreateWithEllipseInRect(CGRectMake(p[n - 1].x - _laserDotR, p[n - 1].y - _laserDotR, 2 * _laserDotR, 2 * _laserDotR), NULL);
        _laserHalo.path = halo;
        _laserDot.path = dot;
        CGPathRelease(halo);
        CGPathRelease(dot);
    } else {
        _laserHalo.path = NULL;
        _laserDot.path = NULL;
    }
    [CATransaction commit];
    BOOL showing = n > 0 || _laserDown;
    if (showing && !_laserLink) {
        _laserLink = [CADisplayLink displayLinkWithTarget:self selector:@selector(laserTick:)];
        if ([_laserLink respondsToSelector:@selector(setPreferredFrameRateRange:)]) {
            float max = (float)UIScreen.mainScreen.maximumFramesPerSecond;
            _laserLink.preferredFrameRateRange = CAFrameRateRangeMake(60, max, max);
        }
        [_laserLink addToRunLoop:[NSRunLoop mainRunLoop] forMode:NSRunLoopCommonModes];
    } else if (!showing && _laserLink) {
        [_laserLink invalidate];
        _laserLink = nil;
    }
}

/**
 * The Pencil lifted: the stroke's finished line (what the page's "f" brings a frame or two later,
 * the same numbers before their rounding: crates/native opennote_live_finished) replaces the live
 * line now, as "f" does; "f" then replaces it with itself. Not for a stroke without a style from
 * "r", nor one a drawing ("d": it snapped) already ended.
 */
- (void)pencilEnded {
    if (!_live || !_active || !_finishStyle) return;
    size_t n = 0;
    const double *v = opennote_live_finished(_live, _finishStyle.UTF8String, _finishWidth, &n);
    if (!v || !n) return;
    NSMutableData *pts = [NSMutableData dataWithLength:n * sizeof(ONInkPt)];
    ONInkPt *q = pts.mutableBytes;
    for (size_t i = 0; i < n; i++) q[i] = (ONInkPt){ v[i * 3], v[i * 3 + 1], v[i * 3 + 2] };
    [self endLive];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    [self clear];
    _active = YES;
    [self applyFresh:n points:q count:n];
    [CATransaction commit];
}
- (void)pencilBatchDone {
    if (_live && _active) [self liveApply];
    if (_laserOn) [self laserTick:nil];
}

/** Draws the Rust line now (as a "u" message would). */
- (void)liveApply {
    size_t fresh = 0, n = 0;
    const double *v = opennote_live_update(_live, &fresh, &n);
    if (!v) {
        [self endLive];
        return;
    }
    NSMutableData *pts = [NSMutableData dataWithLength:n * sizeof(ONInkPt)];
    ONInkPt *q = pts.mutableBytes;
    for (size_t i = 0; i < n; i++) q[i] = (ONInkPt){ v[i * 3], v[i * 3 + 1], v[i * 3 + 2] };
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    [self applyFresh:fresh points:q count:n];
    [CATransaction commit];
}

/**
 * The line's update: `fresh` newly settled points, then the rest (still changing), drawn after the
 * line's settled part; then the lead from its end to the pen.
 */
- (void)applyFresh:(NSUInteger)fresh points:(const ONInkPt *)pts count:(NSUInteger)total {
    fresh = MIN(fresh, total);
    for (NSUInteger i = 0; i < total; i++) {
        ONInkPt q = pts[i];
        if (i < fresh) [_settled appendBytes:&q length:sizeof q];
        else {
            if (i == fresh) _tailPts.length = 0;
            [_tailPts appendBytes:&q length:sizeof q];
        }
    }
    if (fresh == total) _tailPts.length = 0;
    NSUInteger ns = self.settledCount;
    if (fresh) {
        // The open chunk runs from its first point to the end. Once it holds kInkChunk points it
        // is left as it is, and the next one starts at its last point, so the line continues.
        NSUInteger drawn = ns - fresh;
        if (!_chunks.count) {
            _chunkStart = 0;
            [_chunks addObject:[self newShape]];
        } else if (drawn - _chunkStart >= kInkChunk) {
            _chunkStart = drawn - 1;
            [_chunks addObject:[self newShape]];
        }
        [self setShape:_chunks.lastObject points:self.settled + _chunkStart count:ns - _chunkStart];
    }
    // The tail continues from the last settled point.
    [self drawTail];
    [self drawLead];
}

- (CAShapeLayer *)newShape {
    CAShapeLayer *l = [CAShapeLayer layer];
    l.contentsScale = UIScreen.mainScreen.scale;
    if (_variable) {
        l.fillColor = _color;
        l.strokeColor = NULL;
    } else {
        l.fillColor = NULL;
        l.strokeColor = _color;
        l.lineCap = kCALineCapRound;
        l.lineJoin = kCALineJoinRound;
    }
    [_clip addSublayer:l];
    return l;
}

/** Path through pts[0..n): capsules (fountain pen) or a polyline (ballpoint, stroked 2r wide). */
- (CGPathRef)newPath:(const ONInkPt *)pts count:(NSUInteger)n width:(CGFloat *)width {
    CGMutablePathRef path = CGPathCreateMutable();
    if (!n) return path;
    if (_variable) {
        if (n == 1) ONAddCapsule(path, pts[0], pts[0]);
        for (NSUInteger i = 1; i < n; i++) ONAddCapsule(path, pts[i - 1], pts[i]);
    } else {
        CGPathMoveToPoint(path, NULL, pts[0].x, pts[0].y);
        if (n == 1) CGPathAddLineToPoint(path, NULL, pts[0].x + 0.01, pts[0].y);
        for (NSUInteger i = 1; i < n; i++) CGPathAddLineToPoint(path, NULL, pts[i].x, pts[i].y);
    }
    if (width) *width = pts[n - 1].r * 2;
    return path;
}

- (void)setShape:(CAShapeLayer *)layer points:(const ONInkPt *)pts count:(NSUInteger)n {
    CGFloat w = 0;
    CGPathRef path = [self newPath:pts count:n width:&w];
    layer.path = path;
    if (!_variable) layer.lineWidth = w;
    CGPathRelease(path);
}

- (void)clear {
    for (CAShapeLayer *l in _chunks) [l removeFromSuperlayer];
    [_chunks removeAllObjects];
    [_tail removeFromSuperlayer];
    [_lead removeFromSuperlayer];
    _tail = _lead = nil;
    _settled.length = 0;
    _tailPts.length = 0;
    _chunkStart = 0;
    _hasRaw = NO;
    _active = NO;
    [_scene clearScene];
}

/**
 * The next stroke begins while this one is still shown: it stays on screen, in a layer of its own,
 * until its own "e,id" (clearing it here, before the page had drawn it, made quick writing blink).
 */
- (void)retire {
    if (!_active || !_currentId || (!_chunks.count && !_tail)) return;
    CALayer *held = [CALayer layer];
    held.frame = _clip.frame;
    held.masksToBounds = YES;
    held.sublayerTransform = _clip.sublayerTransform;
    for (CAShapeLayer *l in _chunks) {
        [l removeFromSuperlayer];
        [held addSublayer:l];
    }
    if (_tail) {
        [_tail removeFromSuperlayer];
        [held addSublayer:_tail];
    }
    // The lead too: the pen lifted where it reaches (the page's stroke ends there, "l").
    if (_lead) {
        [_lead removeFromSuperlayer];
        if (_hasRaw) [held addSublayer:_lead];
    }
    [_chunks removeAllObjects];
    _tail = _lead = nil;
    [self.layer insertSublayer:held below:_clip];
    NSNumber *key = @(_currentId);
    [_retired[key] removeFromSuperlayer];
    _retired[key] = held;
    // Safety net, as touchEnded's.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        if (self->_retired[key] == held) [self releaseStroke:key.integerValue];
    });
}

/** Stroke `sid` is on screen in the page: its ink here goes. */
- (void)releaseStroke:(NSInteger)sid {
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    CALayer *held = _retired[@(sid)];
    if (held) {
        [held removeFromSuperlayer];
        [_retired removeObjectForKey:@(sid)];
    } else if (_active && _currentId == sid) {
        _generation++;
        [self clear];
        _currentId = 0;
    }
    [CATransaction commit];
}

- (const ONInkPt *)settled {
    return (const ONInkPt *)_settled.bytes;
}

- (NSUInteger)settledCount {
    return _settled.length / sizeof(ONInkPt);
}

/** The end of the modelled line (where the lead starts). */
- (BOOL)lineEnd:(ONInkPt *)out {
    NSUInteger nt = _tailPts.length / sizeof(ONInkPt), ns = self.settledCount;
    if (nt) *out = ((const ONInkPt *)_tailPts.bytes)[nt - 1];
    else if (ns) *out = self.settled[ns - 1];
    else return NO;
    return YES;
}

- (void)drawLead {
    ONInkPt end;
    if (!_hasRaw || ![self lineEnd:&end]) {
        _lead.path = NULL;
        return;
    }
    if (!_lead) _lead = [self newShape];
    ONInkPt seg[2] = { end, { _raw.x, _raw.y, end.r } };
    [self setShape:_lead points:seg count:2];
}

- (void)leadTo:(CGPoint)p {
    if (_lifted) return;
    _raw = p;
    _hasRaw = YES;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    [self drawLead];
    [CATransaction commit];
}

- (void)dropLead {
    if (!_hasRaw) return;
    _hasRaw = NO;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _lead.path = NULL;
    [CATransaction commit];
}

/** The line's last piece (from the last settled point through the provisional tail). */
- (void)drawTail {
    NSUInteger nt = _tailPts.length / sizeof(ONInkPt), ns = self.settledCount;
    if (!_tail) _tail = [self newShape];
    NSMutableData *seq = [NSMutableData dataWithCapacity:(nt + 1) * sizeof(ONInkPt)];
    if (ns) [seq appendBytes:self.settled + ns - 1 length:sizeof(ONInkPt)];
    [seq appendData:_tailPts];
    [self setShape:_tail points:(const ONInkPt *)seq.bytes count:seq.length / sizeof(ONInkPt)];
}

- (void)touchEnded {
    [self eraseEnd];
    _lifted = YES;
    [self dropLead];
    // Safety net: the page normally clears the layer ("e"); if it never does, do not leave ink.
    NSUInteger gen = _generation;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        if (self->_generation == gen && self->_active) {
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            [self clear];
            [CATransaction commit];
        }
    });
}

- (void)handleMessage:(NSString *)msg {
    NSArray<NSString *> *f = [msg componentsSeparatedByString:@","];
    if (!f.count) return;
    NSString *kind = f[0];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    if (([kind isEqualToString:@"b"] && f.count >= 10) || ([kind isEqualToString:@"r"] && f.count >= 24)) {
        // The same id again: the stroke restarts (its style or place changed), nothing to keep.
        [self endLive];
        NSInteger sid = f.count > 10 ? f[10].integerValue : 0;
        if (sid != _currentId) [self retire];
        [self clear];
        _generation++;
        _currentId = sid;
        _lifted = NO;
        if (_color) CGColorRelease(_color);
        _color = CGColorRetain([UIColor colorWithRed:f[1].doubleValue / 255 green:f[2].doubleValue / 255 blue:f[3].doubleValue / 255 alpha:f[4].doubleValue].CGColor);
        _variable = f[5].intValue != 0;
        _clip.frame = CGRectMake(f[6].doubleValue, f[7].doubleValue, f[8].doubleValue, f[9].doubleValue);
        _clip.sublayerTransform = CATransform3DMakeTranslation(-_clip.frame.origin.x, -_clip.frame.origin.y, 0);
        _active = YES;
        if ([kind isEqualToString:@"r"]) {
            // "r": the line is computed here, in Rust, from this touch's samples (live.rs), with the
            // page's numbers (exact: strtod of the page's shortest round-trip form): left, top, w,
            // rw, h, rh, offset, start, ox, oy, k, width, variable.
            double params[17];
            for (int i = 0; i < 13; i++) params[i] = strtod(f[11 + i].UTF8String, NULL);
            for (int i = 0; i < 4; i++) params[13 + i] = f[1 + i].doubleValue; // the colour, for the cast
            _live = opennote_live_new(params, 17);
            // Then the pen's style and stored width (pages since 3.0.14): the finished line at the lift.
            _finishStyle = f.count >= 26 ? f[24] : nil;
            _finishWidth = f.count >= 26 ? strtod(f[25].UTF8String, NULL) : 0;
            // From the stroke's first sample: the one whose page time is `start`.
            const double *s = _touch.bytes;
            NSUInteger n = _touch.length / (4 * sizeof(double)), from = n;
            double bestDiff = 2.0; // 2 ms tolerance (samples are ~4.17 ms apart; absorbs FMA vs separate rounding)
            for (NSUInteger i = 0; i < n; i++) {
                double diff = fabs((s[i * 4 + 3] * 1000.0 + params[6]) - params[7]);
                if (diff < bestDiff) {
                    bestDiff = diff;
                    from = i;
                }
            }
            if (from == n && n > 0) from = 0; // fallback to start of current touch
            if (from == n) [self endLive]; // no touch samples available: the page's ink only
            for (NSUInteger i = from; _live && i < n; i++) {
                if (!opennote_live_add(_live, s[i * 4], s[i * 4 + 1], s[i * 4 + 2], s[i * 4 + 3])) [self endLive];
            }
            if (_live) {
                [CATransaction commit];
                [self liveApply];
                return;
            }
        }
    } else if ([kind isEqualToString:@"u"] && _active && f.count >= 2) {
        NSUInteger total = (f.count - 2) / 3;
        NSMutableData *pts = [NSMutableData dataWithLength:total * sizeof(ONInkPt)];
        ONInkPt *q = pts.mutableBytes;
        for (NSUInteger i = 0; i < total; i++) q[i] = (ONInkPt){ f[2 + i * 3].doubleValue, f[3 + i * 3].doubleValue, f[4 + i * 3].doubleValue };
        [self applyFresh:(NSUInteger)MAX(0, f[1].integerValue) points:q count:total];
    } else if ([kind isEqualToString:@"l"] && _active && f.count >= 2 && f[1].integerValue == _currentId) {
        _hasRaw = NO;
        _lead.path = NULL;
        [self endLive];
    } else if ([kind isEqualToString:@"f"] && _active && f.count >= 2 && f[1].integerValue == _currentId) {
        // The pen lifted: the stroke the page saves (its finished line, pen end included) replaces
        // the live line, which ended on the engine's provisional tail; the page's copy, drawn from
        // the same points, then takes over without anything moving.
        [self endLive];
        NSUInteger total = (f.count - 2) / 3;
        NSMutableData *pts = [NSMutableData dataWithLength:total * sizeof(ONInkPt)];
        ONInkPt *q = pts.mutableBytes;
        for (NSUInteger i = 0; i < total; i++) q[i] = (ONInkPt){ f[2 + i * 3].doubleValue, f[3 + i * 3].doubleValue, f[4 + i * 3].doubleValue };
        [self clear];
        _active = YES;
        if (total) [self applyFresh:total points:q count:total];
    } else if ([kind isEqualToString:@"d"] && f.count >= 5) {
        [self endLive];
        // A whole drawing: replaces the stroke (a pen stroke that snapped to a shape) or the last drawing.
        BOOL wasScene = _active && !_chunks.count && !_tail;
        if (!wasScene) {
            [self clear];
            _generation++;
        }
        _active = YES;
        CGRect clip = CGRectMake(f[1].doubleValue, f[2].doubleValue, f[3].doubleValue, f[4].doubleValue);
        [_scene showCommands:f from:5 clip:clip];
    } else if ([kind isEqualToString:@"L"] && f.count >= 31 && [f[1] isEqualToString:@"1"]) {
        [CATransaction commit];
        [self laserBegin:f];
        return;
    } else if ([kind isEqualToString:@"L"]) {
        [CATransaction commit];
        [self laserEnd];
        return;
    } else if ([kind isEqualToString:@"E"] && f.count >= 11) {
        [CATransaction commit];
        [self eraseBegin:f];
        return;
    } else if ([kind isEqualToString:@"e"] && f.count > 1) {
        NSInteger sid = f[1].integerValue;
        __weak ONInkView *weakSelf = self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(kInkHoldSeconds * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            [weakSelf releaseStroke:sid];
        });
    } else if ([kind isEqualToString:@"e"] || [kind isEqualToString:@"c"]) {
        [self endLive];
        _generation++;
        [self clear];
        _currentId = 0;
    }
    [CATransaction commit];
}

@end

#pragma mark - Native pinch

// Two fingers zooming the note (src/editor/nativePinch.ts). WebKit renders the page at 30 fps in
// Low Power Mode and under thermal pressure (ThrottlingReason::LowPowerMode / ThermalMitigation,
// read by the web content process itself: no setting turns it off), while native scrolling stays
// at the display's rate; the pinch, drawn by the page, went at half speed. As a native scroll view
// zooms (the rendered content scaled while the fingers move, drawn again once they lift): when the page starts a pinch, a snapshot of the canvas area (what is on screen,
// taken by the system compositor without waiting for the page) is laid over it and scaled on
// every finger event the page forwards; the page draws the new zoom once the fingers lift and then
// says so ("e"), and the snapshot goes. The page stays still under it and the snapshot sits on the
// desk's colour: it is the only picture while the fingers move (the page scaled under it too, at
// its own slower rate, showed out of step beside it).
//
// Messages: b,id,x,y,w,h,c0x,c0y[,r,g,b]   begin: the canvas area (points), the point first between
//                                  the fingers (relative to the area), the desk's colour
//           m,id,k,cx,cy           the scale so far and the point between the fingers now
//           e,id[,k,cx,cy]         the page shows the new zoom: remove (after gliding to the scale
//                                  and place of the first centre the page really has)
@interface ONPinchOverlay : NSObject
- (instancetype)initWithHost:(UIView *)host;
- (void)handleMessage:(NSString *)msg;
@end

@implementation ONPinchOverlay {
    __weak UIView *_host;
    UIView *_clip;
    UIView *_snap;
    CGAffineTransform _base;
    CGPoint _c0;
    NSInteger _id;
    NSTimer *_watchdog;
}

- (instancetype)initWithHost:(UIView *)host {
    if ((self = [super init])) _host = host;
    return self;
}

- (void)remove {
    [_watchdog invalidate];
    _watchdog = nil;
    [_clip removeFromSuperview];
    _clip = nil;
    _snap = nil;
}

// A pinch whose end never arrives (the page reloaded, an error): the page under the snapshot shows
// the same thing, so removing it is safe.
- (void)arm {
    [_watchdog invalidate];
    __weak ONPinchOverlay *weakSelf = self;
    _watchdog = [NSTimer scheduledTimerWithTimeInterval:2.0 repeats:NO block:^(NSTimer *t) { [weakSelf remove]; }];
}

- (void)handleMessage:(NSString *)msg {
    NSArray<NSString *> *t = [msg componentsSeparatedByString:@","];
    if (t.count < 2) return;
    NSString *kind = t[0];
    NSInteger pid = t[1].integerValue;
    UIView *host = _host;
    if ([kind isEqualToString:@"b"] && t.count >= 8 && host) {
        CGRect r = CGRectMake(t[2].doubleValue, t[3].doubleValue, t[4].doubleValue, t[5].doubleValue);
        _c0 = CGPointMake(t[6].doubleValue, t[7].doubleValue);
        _id = pid;
        if (_clip && CGRectEqualToRect(_clip.frame, r)) {
            // A pinch right after the last, before the page drew it: the snapshot is still shown
            // (a new one would contain it); this pinch continues from where it is.
            _base = _snap.transform;
        } else {
            [self remove];
            UIView *snap = [host resizableSnapshotViewFromRect:r afterScreenUpdates:NO withCapInsets:UIEdgeInsetsZero];
            if (!snap) return;
            UIView *clip = [[UIView alloc] initWithFrame:r];
            clip.clipsToBounds = YES;
            clip.userInteractionEnabled = NO;
            clip.backgroundColor = t.count >= 11
                ? [UIColor colorWithRed:t[8].doubleValue / 255 green:t[9].doubleValue / 255 blue:t[10].doubleValue / 255 alpha:1]
                : [UIColor systemGroupedBackgroundColor];
            snap.userInteractionEnabled = NO;
            snap.layer.anchorPoint = CGPointZero;
            snap.bounds = CGRectMake(0, 0, r.size.width, r.size.height);
            snap.layer.position = CGPointZero;
            [clip addSubview:snap];
            [host addSubview:clip];
            _clip = clip;
            _snap = snap;
            _base = CGAffineTransformIdentity;
        }
        [self arm];
    } else if ([kind isEqualToString:@"m"] && t.count >= 5 && pid == _id && _snap) {
        CGFloat k = t[2].doubleValue, cx = t[3].doubleValue, cy = t[4].doubleValue;
        // The point first between the fingers goes where they are now, scaled k about it.
        CGAffineTransform pinch = CGAffineTransformMake(k, 0, 0, k, cx - k * _c0.x, cy - k * _c0.y);
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        _snap.transform = CGAffineTransformConcat(_base, pinch);
        [CATransaction commit];
        [self arm];
    } else if ([kind isEqualToString:@"e"] && pid == _id && _snap) {
        // The page's new frame is committed; it reaches the screen with the next display frame.
        __weak ONPinchOverlay *weakSelf = self;
        void (^removeSoon)(void) = ^{
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.034 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                ONPinchOverlay *me = weakSelf;
                if (me && me->_id == pid) [me remove];
            });
        };
        if (t.count < 5) {
            removeSoon();
            return;
        }
        // Where the page really put the first centre (the scroll range can stop it short of the
        // fingers): the snapshot glides there first, like a scroll view settling after a zoom.
        CGFloat k = t[2].doubleValue, cx = t[3].doubleValue, cy = t[4].doubleValue;
        CGAffineTransform settled = CGAffineTransformConcat(_base, CGAffineTransformMake(k, 0, 0, k, cx - k * _c0.x, cy - k * _c0.y));
        CGAffineTransform now = _snap.transform;
        if (fabs(settled.tx - now.tx) < 0.5 && fabs(settled.ty - now.ty) < 0.5 && fabs(settled.a - now.a) < 0.001 * now.a) {
            removeSoon();
            return;
        }
        [self arm];
        UIView *snap = _snap;
        [UIView animateWithDuration:0.18 delay:0 options:UIViewAnimationOptionCurveEaseOut | UIViewAnimationOptionBeginFromCurrentState
                         animations:^{ snap.transform = settled; }
                         completion:^(BOOL finished) {
                             ONPinchOverlay *me = weakSelf;
                             if (me && me->_id == pid) [me remove];
                         }];
    }
}

@end

#pragma mark - Native Rust Canvas & Transparent WebView

// The canvas is drawn on a thread of its own, at the display's rate. Drawing waits for the Metal
// layer's next drawable (two of them, display-synced); on the main thread, as until rs.26, that
// wait held up the touches and the web view's own frames: the whole note at 60 fps on a 120 Hz
// iPad. The library draws its canvas under its own lock (opennote_canvas_draw_active), so a canvas
// detached meanwhile is never drawn.
@interface ONCanvasTicker : NSObject
@property (nonatomic, strong) CADisplayLink *link;
- (void)tick:(CADisplayLink *)link;
- (void)applyPaused:(NSNumber *)paused;
@end

@implementation ONCanvasTicker
- (void)applyPaused:(NSNumber *)paused {
    self.link.paused = paused.boolValue;
}
- (void)tick:(CADisplayLink *)link {
    @autoreleasepool {
        // The link asks the display's best rate all the time (ONStartCanvasThread), at rest too.
        // Relaxed at rest (until 3.0.8, after 0.5 s then 5 s), the display dropped to its idle
        // rate, and after 20 s or more the next movement could stay at 60 Hz for its whole length:
        // the link ticking at 120 but each drawable taking a 60 Hz refresh to come back
        // (`acquireMax` 16.5 ms, 12.6 s of it in one pinch on the owner's iPad Pro M4). A tick at
        // rest draws nothing (no change, no frame), so the cost is the display's refresh rate.
        // What the link really gives (its interval) and how far ahead of the frame it runs, for
        // the gesture's crash-log entry; then the frame drawn for its presentation time.
        opennote_viewport_link(link.duration, link.targetTimestamp - CACurrentMediaTime());
        opennote_canvas_draw_at(link.targetTimestamp);
        // The camera the canvas just advanced, for the page to mirror: one push in flight at a
        // time (ONPushCamera), woken on the main thread only when viewport_service has an update.
        if (!atomic_load(&gNativeEditorActive) && opennote_viewport_has_push() && !atomic_exchange(&gCameraPushQueued, true)) {
            dispatch_async(dispatch_get_main_queue(), ^{
                atomic_store(&gCameraPushQueued, false);
                ONPushCamera();
            });
        }
    }
}
@end

static void ONStartCanvasThread(void) {
    static NSThread *thread;
    static ONCanvasTicker *ticker;
    if (thread) return;
    NSInteger fps = ONMaxFramesPerSecond();
    // The display's best rate, whatever it is (60 on most iPads, 120 on ProMotion): asked for, never
    // assumed; the system may lower it (Low Power Mode, heat) down to half. Recorded with each
    // gesture beside the rate achieved.
    opennote_viewport_display_hz((double)fps);
    BOOL startPaused = ([UIApplication sharedApplication].applicationState != UIApplicationStateActive);
    ticker = [ONCanvasTicker new];
    thread = [[NSThread alloc] initWithBlock:^{
        CADisplayLink *link = [CADisplayLink displayLinkWithTarget:ticker selector:@selector(tick:)];
        ticker.link = link;
        if ([link respondsToSelector:@selector(setPreferredFrameRateRange:)]) {
            // The display's best rate, at rest too (ONCanvasTicker; Low Power Mode caps it itself).
            float max = (float)fps;
            link.preferredFrameRateRange = CAFrameRateRangeMake(max, max, max);
        } else {
            link.preferredFramesPerSecond = fps;
        }
        link.paused = startPaused;
        [link addToRunLoop:[NSRunLoop currentRunLoop] forMode:NSDefaultRunLoopMode];
        for (;;) {
            @autoreleasepool { [[NSRunLoop currentRunLoop] runMode:NSDefaultRunLoopMode beforeDate:[NSDate distantFuture]]; }
        }
    }];
    thread.name = @"opennote-canvas";
    thread.qualityOfService = NSQualityOfServiceUserInteractive;
    [thread start];
    // Pause Metal draws while inactive or backgrounded so nextDrawable() cannot block for 1 s.
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    [nc addObserverForName:UIApplicationWillResignActiveNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification *n) {
        [ticker performSelector:@selector(applyPaused:) onThread:thread withObject:@YES waitUntilDone:NO];
    }];
    [nc addObserverForName:UIApplicationDidEnterBackgroundNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification *n) {
        [ticker performSelector:@selector(applyPaused:) onThread:thread withObject:@YES waitUntilDone:NO];
    }];
    [nc addObserverForName:UIApplicationDidBecomeActiveNotification object:nil queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification *n) {
        [ticker performSelector:@selector(applyPaused:) onThread:thread withObject:@NO waitUntilDone:NO];
    }];
}

@interface ONRustCanvasView : UIView
@property (nonatomic, assign) BOOL canvasAttached;
- (void)attachIfReady;
@end

/**
 * The Rust GPU canvas (crates/canvas CanvasHost on a CAMetalLayer) under the see-through web view.
 * It takes no touches: the page keeps writing, selecting, scrolling and pinching, and tells the
 * canvas what to draw (`canvasScene`, `canvasFrame` through the rust bridge, src/services/rustCore.ts).
 * In rs.18 the web view handed the page's touches to this view, whose engine had no strokes and
 * did nothing for the pen: nothing could be written.
 */
@implementation ONRustCanvasView

+ (Class)layerClass {
    return [CAMetalLayer class];
}

- (instancetype)initWithFrame:(CGRect)frame {
    self = [super initWithFrame:frame];
    if (self) {
        self.backgroundColor = ONLaunchColor();
        self.opaque = YES;
        self.userInteractionEnabled = NO;
    }
    return self;
}

- (void)layoutSubviews {
    [super layoutSubviews];
    [self attachIfReady];
}

- (void)attachIfReady {
    CGSize sz = self.bounds.size;
    if (sz.width <= 0 || sz.height <= 0) return;
    CGFloat scale = [UIScreen mainScreen].scale;
    CAMetalLayer *metalLayer = (CAMetalLayer *)self.layer;
    metalLayer.contentsScale = scale;
    metalLayer.pixelFormat = MTLPixelFormatBGRA8Unorm;
    metalLayer.framebufferOnly = YES;  // the surface is only rendered to (wgpu RENDER_ATTACHMENT); 3.0.1 set NO for nothing
    metalLayer.opaque = YES;
    metalLayer.presentsWithTransaction = NO;
    metalLayer.maximumDrawableCount = 3;
    uint32_t w = (uint32_t)(sz.width * scale);
    uint32_t h = (uint32_t)(sz.height * scale);
    if (!self.canvasAttached) self.canvasAttached = opennote_canvas_attach_layer((__bridge void *)metalLayer, w, h);
    else opennote_canvas_resize(w, h);
}

- (void)dealloc {
    if (self.canvasAttached) {
        opennote_canvas_detach();
        self.canvasAttached = NO;
    }
}

@end

#pragma mark - Apple HIG Liquid Glass Native Chrome + OS Keyboard Proxy

@interface ONNativeTextProxy : UIView <UIKeyInput>
@property (nonatomic, copy) void (^onKeyAction)(NSDictionary *payload);
@end

@implementation ONNativeTextProxy

- (BOOL)canBecomeFirstResponder {
    return YES;
}

- (BOOL)hasText {
    return YES;
}

- (void)insertText:(NSString *)text {
    if (text.length && self.onKeyAction) {
        self.onKeyAction(@{ @"insert": text });
    }
}

- (void)deleteBackward {
    if (self.onKeyAction) {
        self.onKeyAction(@{ @"backspace": @YES });
    }
}

- (NSArray<UIKeyCommand *> *)keyCommands {
    return @[
        [UIKeyCommand keyCommandWithInput:UIKeyInputLeftArrow modifierFlags:0 action:@selector(onArrowLeft)],
        [UIKeyCommand keyCommandWithInput:UIKeyInputRightArrow modifierFlags:0 action:@selector(onArrowRight)],
        [UIKeyCommand keyCommandWithInput:UIKeyInputUpArrow modifierFlags:0 action:@selector(onArrowUp)],
        [UIKeyCommand keyCommandWithInput:UIKeyInputDownArrow modifierFlags:0 action:@selector(onArrowDown)],
    ];
}

- (void)onArrowLeft { if (self.onKeyAction) self.onKeyAction(@{ @"moveDir": @"left" }); }
- (void)onArrowRight { if (self.onKeyAction) self.onKeyAction(@{ @"moveDir": @"right" }); }
- (void)onArrowUp { if (self.onKeyAction) self.onKeyAction(@{ @"moveDir": @"up" }); }
- (void)onArrowDown { if (self.onKeyAction) self.onKeyAction(@{ @"moveDir": @"down" }); }

@end

static UIView *ONMakeLiquidGlassPill(CGFloat radius, BOOL dark) {
    UIVisualEffectView *glass = [[UIVisualEffectView alloc] initWithEffect:[UIBlurEffect effectWithStyle:UIBlurEffectStyleSystemUltraThinMaterial]];
    glass.layer.cornerRadius = radius;
    glass.layer.cornerCurve = kCACornerCurveContinuous;
    glass.clipsToBounds = YES;
    glass.layer.borderWidth = 1.0;
    glass.layer.borderColor = [UIColor colorWithWhite:1.0 alpha:(dark ? 0.08 : 0.22)].CGColor;

    UIView *wrap = [[UIView alloc] initWithFrame:CGRectZero];
    wrap.layer.cornerRadius = radius;
    wrap.layer.cornerCurve = kCACornerCurveContinuous;
    wrap.layer.shadowColor = UIColor.blackColor.CGColor;
    wrap.layer.shadowOpacity = dark ? 0.35 : 0.12;
    wrap.layer.shadowRadius = 18.0;
    wrap.layer.shadowOffset = CGSizeMake(0, 6);
    glass.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    [wrap addSubview:glass];
    return wrap;
}

static UIColor *ONColorFromHex(NSString *hex) {
    unsigned rgb = 0;
    NSString *clean = [hex stringByReplacingOccurrencesOfString:@"#" withString:@""];
    [[NSScanner scannerWithString:clean] scanHexInt:&rgb];
    return [UIColor colorWithRed:((rgb >> 16) & 0xFF) / 255.0
                           green:((rgb >> 8) & 0xFF) / 255.0
                            blue:(rgb & 0xFF) / 255.0
                           alpha:1.0];
}

@interface ONNativeChromeView : UIView
@property (nonatomic, copy) void (^onExitNative)(void);
@property (nonatomic, copy) void (^onToolChanged)(NSString *tool, NSString *color);
@property (nonatomic, strong) ONNativeTextProxy *textProxy;
@property (nonatomic, strong) NSString *activeTool;
@property (nonatomic, strong) NSString *activeColor;
- (void)setTitleText:(NSString *)title;
- (void)togglePenEraser;
@end

@implementation ONNativeChromeView {
    UIView *_topNav;
    UIView *_dock;
    UIView *_activeIndicator;
    UILabel *_titleLabel;
    NSArray<UIButton *> *_toolButtons;
    NSArray<NSString *> *_toolIds;
    NSArray<UIButton *> *_swatchButtons;
    NSArray<NSString *> *_swatchHexes;
}

- (instancetype)initWithFrame:(CGRect)frame {
    if (!(self = [super initWithFrame:frame])) return nil;
    self.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.backgroundColor = [UIColor clearColor];
    _activeTool = @"pen";
    _activeColor = @"#1D1D1F";
    BOOL dark = (self.traitCollection.userInterfaceStyle == UIUserInterfaceStyleDark);

    // 1. OS Keyboard proxy (`UIKeyInput`)
    _textProxy = [[ONNativeTextProxy alloc] initWithFrame:CGRectZero];
    __weak ONNativeChromeView *weakSelf = self;
    _textProxy.onKeyAction = ^(NSDictionary *payload) {
        NSData *d = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
        if (d) {
            NSString *s = [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding];
            if (s) opennote_editor_key(s.UTF8String);
            [(ONWindow *)weakSelf.window tellPageOfNativeEdit];
        }
    };
    [self addSubview:_textProxy];

    // 2. Top-left Floating Liquid Glass Navigation + Undo/Redo Capsule
    _topNav = ONMakeLiquidGlassPill(24.0, dark);
    UIButton *backBtn = [self makeSymbolButton:@"chevron.left" tint:dark ? UIColor.whiteColor : ONColorFromHex(@"#1D1D1F")];
    [backBtn addTarget:self action:@selector(handleBackTap) forControlEvents:UIControlEventTouchUpInside];
    _titleLabel = [[UILabel alloc] init];
    _titleLabel.font = [UIFont systemFontOfSize:15 weight:UIFontWeightSemibold];
    _titleLabel.textColor = dark ? ONColorFromHex(@"#F5F5F7") : ONColorFromHex(@"#1D1D1F");
    _titleLabel.text = @"OpenNote";
    UIButton *undoBtn = [self makeSymbolButton:@"arrow.uturn.backward" tint:ONColorFromHex(@"#6E6E73")];
    [undoBtn addTarget:self action:@selector(handleUndoTap) forControlEvents:UIControlEventTouchUpInside];
    UIButton *redoBtn = [self makeSymbolButton:@"arrow.uturn.forward" tint:ONColorFromHex(@"#6E6E73")];
    [redoBtn addTarget:self action:@selector(handleRedoTap) forControlEvents:UIControlEventTouchUpInside];
    backBtn.frame = CGRectMake(8, 4, 40, 40);
    _titleLabel.frame = CGRectMake(50, 4, 150, 40);
    undoBtn.frame = CGRectMake(204, 4, 40, 40);
    redoBtn.frame = CGRectMake(246, 4, 40, 40);
    for (UIView *v in @[backBtn, _titleLabel, undoBtn, redoBtn]) [_topNav addSubview:v];
    [self addSubview:_topNav];

    // 3. Bottom Floating Liquid Glass Tool + Color Pill (56pt capsule)
    _dock = ONMakeLiquidGlassPill(28.0, dark);
    _activeIndicator = [[UIView alloc] initWithFrame:CGRectMake(8, 6, 44, 44)];
    _activeIndicator.backgroundColor = [ONColorFromHex(@"#D97706") colorWithAlphaComponent:0.16];
    _activeIndicator.layer.cornerRadius = 22.0;
    _activeIndicator.layer.cornerCurve = kCACornerCurveContinuous;
    [_dock addSubview:_activeIndicator];

    _toolIds = @[@"pen", @"highlighter", @"eraser", @"lasso", @"shape", @"text", @"laser"];
    NSArray<NSString *> *syms = @[@"pencil.tip", @"highlighter", @"eraser", @"lasso", @"circle.square", @"character.cursor.ibeam", @"scope"];
    NSMutableArray *tBtns = [NSMutableArray array];
    for (NSUInteger i = 0; i < _toolIds.count; i++) {
        UIButton *b = [self makeSymbolButton:syms[i] tint:(i == 0 ? ONColorFromHex(@"#D97706") : ONColorFromHex(@"#6E6E73"))];
        b.tag = (NSInteger)i;
        b.frame = CGRectMake(8 + (CGFloat)i * 46, 6, 44, 44);
        [b addTarget:self action:@selector(handleToolTap:) forControlEvents:UIControlEventTouchUpInside];
        [_dock addSubview:b];
        [tBtns addObject:b];
    }
    _toolButtons = tBtns;

    _swatchHexes = @[@"#1D1D1F", @"#D97706", @"#2563EB", @"#DC2626", @"#059669"];
    NSMutableArray *sBtns = [NSMutableArray array];
    CGFloat sx0 = 8 + (CGFloat)_toolIds.count * 46 + 10;
    for (NSUInteger i = 0; i < _swatchHexes.count; i++) {
        UIButton *sb = [UIButton buttonWithType:UIButtonTypeCustom];
        sb.tag = (NSInteger)i;
        sb.frame = CGRectMake(sx0 + (CGFloat)i * 30, 16, 24, 24);
        sb.layer.cornerRadius = 12.0;
        sb.backgroundColor = ONColorFromHex(_swatchHexes[i]);
        sb.layer.borderWidth = i == 0 ? 2.5 : 1.0;
        sb.layer.borderColor = (i == 0 ? ONColorFromHex(@"#D97706") : [UIColor colorWithWhite:1.0 alpha:0.35]).CGColor;
        [sb addTarget:self action:@selector(handleSwatchTap:) forControlEvents:UIControlEventTouchUpInside];
        [_dock addSubview:sb];
        [sBtns addObject:sb];
    }
    _swatchButtons = sBtns;
    [self addSubview:_dock];
    [self syncConfig];
    return self;
}

- (UIView *)hitTest:(CGPoint)point withEvent:(UIEvent *)event {
    UIView *v = [super hitTest:point withEvent:event];
    // Pass touches outside floating Liquid Glass pills directly through to the Metal canvas.
    return (v == self) ? nil : v;
}

- (void)layoutSubviews {
    [super layoutSubviews];
    UIEdgeInsets sa = self.safeAreaInsets;
    CGFloat w = self.bounds.size.width;
    CGFloat h = self.bounds.size.height;
    _topNav.frame = CGRectMake(MAX(16.0, sa.left + 12.0), MAX(14.0, sa.top + 8.0), 294.0, 48.0);
    CGFloat dockW = MIN(w - 24.0, 8.0 + (CGFloat)_toolIds.count * 46.0 + 10.0 + (CGFloat)_swatchHexes.count * 30.0 + 8.0);
    _dock.frame = CGRectMake((w - dockW) * 0.5, h - MAX(20.0, sa.bottom + 14.0) - 56.0, dockW, 56.0);
}

- (UIButton *)makeSymbolButton:(NSString *)name tint:(UIColor *)tint {
    UIButton *b = [UIButton buttonWithType:UIButtonTypeSystem];
    UIImageSymbolConfiguration *cfg = [UIImageSymbolConfiguration configurationWithPointSize:17.0 weight:UIImageSymbolWeightMedium];
    UIImage *img = [UIImage systemImageNamed:name withConfiguration:cfg];
    [b setImage:img forState:UIControlStateNormal];
    b.tintColor = tint;
    return b;
}

- (void)setTitleText:(NSString *)title {
    _titleLabel.text = title.length ? title : @"OpenNote";
}

- (void)syncConfig {
    NSDictionary *cfg = @{
        @"tool": _activeTool,
        @"color": _activeColor,
        @"width": [_activeTool isEqualToString:@"highlighter"] ? @14.0 : @2.4,
        @"eraserMode": @"partial",
        @"eraserRadius": @14.0,
    };
    NSData *d = [NSJSONSerialization dataWithJSONObject:cfg options:0 error:nil];
    if (d) {
        NSString *s = [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding];
        if (s) opennote_editor_config(s.UTF8String);
    }
    if (self.onToolChanged) self.onToolChanged(_activeTool, _activeColor);
}

- (void)selectToolAtIndex:(NSUInteger)idx {
    if (idx >= _toolIds.count) return;
    _activeTool = _toolIds[idx];
    if ([_activeTool isEqualToString:@"text"]) [_textProxy becomeFirstResponder];
    else [_textProxy resignFirstResponder];

    UIButton *target = _toolButtons[idx];
    [UIView animateWithDuration:0.32 delay:0 usingSpringWithDamping:1.0 initialSpringVelocity:0 options:UIViewAnimationOptionBeginFromCurrentState animations:^{
        self->_activeIndicator.frame = target.frame;
        for (NSUInteger i = 0; i < self->_toolButtons.count; i++) {
            self->_toolButtons[i].tintColor = (i == idx) ? ONColorFromHex(@"#D97706") : ONColorFromHex(@"#6E6E73");
        }
    } completion:nil];
    [[[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight] impactOccurred];
    [self syncConfig];
}

- (void)togglePenEraser {
    NSUInteger idx = [_activeTool isEqualToString:@"eraser"] ? 0 : 2;
    [self selectToolAtIndex:idx];
}

- (void)handleToolTap:(UIButton *)sender {
    [self selectToolAtIndex:(NSUInteger)sender.tag];
}

- (void)handleSwatchTap:(UIButton *)sender {
    NSUInteger idx = (NSUInteger)sender.tag;
    if (idx >= _swatchHexes.count) return;
    _activeColor = _swatchHexes[idx];
    for (NSUInteger i = 0; i < _swatchButtons.count; i++) {
        _swatchButtons[i].layer.borderWidth = (i == idx) ? 2.5 : 1.0;
        _swatchButtons[i].layer.borderColor = ((i == idx) ? ONColorFromHex(@"#D97706") : [UIColor colorWithWhite:1.0 alpha:0.35]).CGColor;
    }
    [self syncConfig];
}

- (void)handleUndoTap {
    opennote_editor_undo();
    [(ONWindow *)self.window tellPageOfNativeEdit];
    [[[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight] impactOccurred];
}

- (void)handleRedoTap {
    opennote_editor_redo();
    [(ONWindow *)self.window tellPageOfNativeEdit];
    [[[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight] impactOccurred];
}

- (void)handleBackTap {
    [_textProxy resignFirstResponder];
    opennote_store_save_active();
    if (self.onExitNative) self.onExitNative();
}

@end

#pragma mark - View controller

@interface ONViewController : UIViewController <WKScriptMessageHandlerWithReply, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate, UIPencilInteractionDelegate, UIDocumentPickerDelegate>
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) ONRustCanvasView *rustCanvasView;
@property (nonatomic, strong) id canvasFeedback; // UICanvasFeedbackGenerator (hapticTick:)
@property (nonatomic, strong) ONNativeChromeView *nativeChromeView;
@property (nonatomic, strong) ONSchemeHandler *schemeHandler;
@property (nonatomic, strong) NSURLSession *session;
@property (nonatomic, strong) ONInkView *inkView;
@property (nonatomic, strong) ONPinchOverlay *pinchOverlay;
/** The page's "saveFile" waiting for the folder picker (exports, src/platform.ts exportFile). */
@property (nonatomic, copy) void (^saveReply)(id, NSString *);
/** In-flight bridge HTTP requests by the page's request id (main thread only), for httpCancel. */
@property (nonatomic, strong) NSMutableDictionary<NSString *, NSURLSessionTask *> *httpTasks;
/** Files opened in OpenNote that the page has not taken yet ("pendingFiles"). */
@property (nonatomic, strong) NSMutableArray<NSDictionary *> *pendingFiles;
- (BOOL)receiveFile:(NSURL *)url;
@end

@implementation ONViewController

- (void)loadView {
    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    self.schemeHandler = [[ONSchemeHandler alloc] init];
    NSString *bundledRoot = [[[NSBundle mainBundle].resourcePath stringByAppendingPathComponent:@"public"] stringByStandardizingPath];
    char *otaVerC = NULL;
    bool otaRolledBack = false;
    char *otaRootC = opennote_ota_boot_root(ONOtaDir().UTF8String, kVersion.UTF8String, &otaVerC, &otaRolledBack);
    NSString *otaVer = otaVerC ? [NSString stringWithUTF8String:otaVerC] : nil;
    NSString *otaRoot = otaRootC ? [NSString stringWithUTF8String:otaRootC] : nil;
    if (otaVerC) opennote_ota_free(otaVerC);
    if (otaRootC) opennote_ota_free(otaRootC);
    self.schemeHandler.root = (otaRoot.length > 0) ? [otaRoot stringByStandardizingPath] : bundledRoot;
    [config setURLSchemeHandler:self.schemeHandler forURLScheme:kScheme];
    config.allowsInlineMediaPlayback = YES;
    config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    config.websiteDataStore = [WKWebsiteDataStore defaultDataStore];

    NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
    NSString *nativeCrash = ONTakeNativeCrash();
    BOOL nativeCanvas = nativeCrash == nil;
    ONInstallCrashCapture(kVersion);
    NSString *nativeCrashJs = @"null";
    if (nativeCrash) {
        NSData *json = [NSJSONSerialization dataWithJSONObject:@[ nativeCrash ] options:0 error:nil];
        NSString *arr = json ? [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] : nil;
        if (arr.length > 2) nativeCrashJs = [arr substringWithRange:NSMakeRange(1, arr.length - 2)];
    }
    NSString *pageRate = [defaults stringForKey:kPageRateKey];
    if (!pageRate) pageRate = [defaults boolForKey:kPage120Key] ? @"max" : @"auto";
    BOOL unlockFailed = [defaults boolForKey:kPageUnlockFailedKey];
    BOOL unlock = [pageRate isEqualToString:@"max"] || ([pageRate isEqualToString:@"auto"] && ONMaxFramesPerSecond() > 60 && !unlockFailed);
    BOOL fullFrameRate = unlock && ONEnableFullFrameRate(config.preferences);

    WKUserContentController *ucc = config.userContentController;
    NSProcessInfo *info = [NSProcessInfo processInfo];
    NSString *otaVerJs = @"null";
    if (otaVer.length > 0) {
        NSData *oj = [NSJSONSerialization dataWithJSONObject:@[ otaVer ] options:0 error:nil];
        NSString *oa = oj ? [[NSString alloc] initWithData:oj encoding:NSUTF8StringEncoding] : nil;
        if (oa.length > 2) otaVerJs = [oa substringWithRange:NSMakeRange(1, oa.length - 2)];
    }
    // Settings > Apple Pencil: whether a hovering Pencil shows what it will draw (iPadOS 17.5).
    SEL hoverPref = NSSelectorFromString(@"prefersHoverToolPreview");
    BOOL pencilHover = ![UIPencilInteraction respondsToSelector:hoverPref]
        || ((BOOL (*)(id, SEL))objc_msgSend)([UIPencilInteraction class], hoverPref);
    NSString *bootstrap = [NSString stringWithFormat:@"window.OpenNoteNative = { platform: 'ios', version: '%@', fullFrameRate: %@, pageRate: '%@', unlockFailed: %@, maxFps: %ld, nativePinch: true, rustInk: true, shellLaser: true, shellEraser: true, pencilHover: %@, nativeCanvas: %@, nativeViewport: %@, lowPower: %@, thermal: %ld, nativeCrash: %@, otaSupported: true, otaVersion: %@, otaRolledBack: %@ };",
                                                     kVersion, fullFrameRate ? @"true" : @"false", pageRate, unlockFailed ? @"true" : @"false", (long)ONMaxFramesPerSecond(),
                                                     pencilHover ? @"true" : @"false", nativeCanvas ? @"true" : @"false", nativeCanvas ? @"true" : @"false", info.lowPowerModeEnabled ? @"true" : @"false", (long)info.thermalState, nativeCrashJs,
                                                     otaVerJs, otaRolledBack ? @"true" : @"false"];
    [ucc addUserScript:[[WKUserScript alloc] initWithSource:bootstrap injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    [ucc addScriptMessageHandlerWithReply:self contentWorld:[WKContentWorld pageWorld] name:@"opennote"];
    // Native live ink (fire and forget: no reply, so no round trip).
    [ucc addScriptMessageHandler:self contentWorld:[WKContentWorld pageWorld] name:@"opennoteInk"];
    [ucc addScriptMessageHandler:self contentWorld:[WKContentWorld pageWorld] name:@"opennotePinch"];

    self.webView = [[WKWebView alloc] initWithFrame:[UIScreen mainScreen].bounds configuration:config];
    self.webView.UIDelegate = self;
    self.webView.navigationDelegate = self;
    self.webView.allowsLinkPreview = NO;
    self.webView.allowsBackForwardNavigationGestures = NO;
    self.webView.scrollView.scrollEnabled = NO;
    self.webView.scrollView.bounces = NO;
    self.webView.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    self.webView.opaque = NO;
    self.webView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    // Safari > Develop for debugging (iOS 16.4+). respondsToSelector instead of @available: the
    // Linux toolchain has no compiler-rt for ___isPlatformVersionAtLeast.
    if ([self.webView respondsToSelector:@selector(setInspectable:)]) self.webView.inspectable = YES;
    if (nativeCanvas) {
        // The Rust canvas under the see-through web view, drawn from a display link at the
        // display's rate when the page changed what it shows.
        UIView *container = [[UIView alloc] initWithFrame:[UIScreen mainScreen].bounds];
        container.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        self.rustCanvasView = [[ONRustCanvasView alloc] initWithFrame:container.bounds];
        self.rustCanvasView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        [container addSubview:self.rustCanvasView];
        self.webView.frame = container.bounds;
        [container addSubview:self.webView];
        self.view = container;
        gCameraWebView = self.webView;
        ONStartCanvasThread();
    } else {
        self.view = self.webView;
    }
    [self applyLaunchColor];
    self.inkView = [[ONInkView alloc] initWithFrame:self.webView.bounds];
    [self.webView addSubview:self.inkView];
    self.pinchOverlay = [[ONPinchOverlay alloc] initWithHost:self.webView];

    if (self.rustCanvasView) {
        self.nativeChromeView = [[ONNativeChromeView alloc] initWithFrame:self.view.bounds];
        self.nativeChromeView.hidden = YES;
        __weak typeof(self) weakSelf = self;
        self.nativeChromeView.onExitNative = ^{
            [weakSelf setNativeEditorMode:NO noteId:nil];
        };
        [self.view addSubview:self.nativeChromeView];
    }

    UIPencilInteraction *pencil = [[UIPencilInteraction alloc] init];
    pencil.delegate = self;
    [self.view addInteraction:pencil];

    NSURLSessionConfiguration *sc = [NSURLSessionConfiguration defaultSessionConfiguration];
    sc.timeoutIntervalForRequest = 300;
    sc.timeoutIntervalForResource = 900;
    sc.waitsForConnectivity = NO;
    self.session = [NSURLSession sessionWithConfiguration:sc];
    self.httpTasks = [NSMutableDictionary dictionary];
}

/**
 * The theme's colour (ONLaunchColor) behind the page. Without the native canvas it is the web
 * view's own background. With it, the web view must stay see-through (the canvas under it draws
 * the desk, the pages and the ink) and the colour goes behind the canvas, shown until its first
 * frame. setLaunchTheme, sent by the page at every start, used to paint the web view itself: a
 * solid sheet over the canvas, black in a dark theme, where every stroke vanished at lift (the
 * page hides its own copy of what the canvas draws).
 */
- (void)applyLaunchColor {
    UIColor *color = ONLaunchColor();
    self.view.window.backgroundColor = color;
    if (self.rustCanvasView) {
        self.view.backgroundColor = color;
        self.rustCanvasView.backgroundColor = color;
        self.webView.backgroundColor = [UIColor clearColor];
        self.webView.scrollView.backgroundColor = [UIColor clearColor];
    } else {
        self.webView.backgroundColor = color;
    }
}

- (void)viewDidLoad {
    [super viewDidLoad];
    [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(powerChanged) name:NSProcessInfoPowerStateDidChangeNotification object:nil];
    [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(powerChanged) name:NSProcessInfoThermalStateDidChangeNotification object:nil];
    NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"%@://%@/index.html", kScheme, kHost]];
    [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
}

- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    [self.rustCanvasView attachIfReady];
}

- (UIStatusBarStyle)preferredStatusBarStyle {
    return UIStatusBarStyleDefault;
}

// Immersive fullscreen: no status bar, the home indicator fades out, and a swipe from a screen
// edge (often the Pencil or the palm while writing) must be repeated before the system acts on it.
- (BOOL)prefersStatusBarHidden {
    return YES;
}

- (BOOL)prefersHomeIndicatorAutoHidden {
    return YES;
}

- (UIRectEdge)preferredScreenEdgesDeferringSystemGestures {
    return UIRectEdgeAll;
}

#pragma mark Opened files

/**
 * A file another app gave OpenNote: copied into the inbox (from a security-scoped URL when it is
 * opened in place), offered to the page. Returns NO when it could not be read.
 */
- (BOOL)receiveFile:(NSURL *)url {
    if (!url.isFileURL) return NO;
    BOOL scoped = [url startAccessingSecurityScopedResource];
    NSString *fid = [[NSUUID UUID] UUIDString];
    NSString *name = url.lastPathComponent.length ? url.lastPathComponent : @"Imported";
    NSString *dir = [ONInboxDir() stringByAppendingPathComponent:fid];
    NSFileManager *fm = [NSFileManager defaultManager];
    [fm createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *dest = [dir stringByAppendingPathComponent:name];
    NSError *err = nil;
    // A coordinated read: the file may live in iCloud Drive or another app's provider.
    __block BOOL copied = NO;
    NSFileCoordinator *coord = [[NSFileCoordinator alloc] initWithFilePresenter:nil];
    [coord coordinateReadingItemAtURL:url options:NSFileCoordinatorReadingWithoutChanges error:&err byAccessor:^(NSURL *readURL) {
        copied = [fm copyItemAtURL:readURL toURL:[NSURL fileURLWithPath:dest] error:nil];
    }];
    if (scoped) [url stopAccessingSecurityScopedResource];
    // A copy iOS made for us in Documents/Inbox is ours to remove.
    if ([url.path rangeOfString:@"/Documents/Inbox/"].location != NSNotFound) [fm removeItemAtURL:url error:nil];
    if (!copied) {
        [fm removeItemAtPath:dir error:nil];
        return NO;
    }
    NSString *path = [NSString stringWithFormat:@"/__inbox/%@/%@", fid,
                                                [name stringByAddingPercentEncodingWithAllowedCharacters:[NSCharacterSet URLPathAllowedCharacterSet]]];
    if (!self.pendingFiles) self.pendingFiles = [NSMutableArray array];
    [self.pendingFiles addObject:@{ @"id": fid, @"name": name, @"url": [NSString stringWithFormat:@"%@://%@%@", kScheme, kHost, path] }];
    // A page already running takes it now; one still starting asks at start.
    [self.webView evaluateJavaScript:@"window.dispatchEvent(new Event('opennote:openFiles'))" completionHandler:nil];
    return YES;
}

#pragma mark Bridge

- (void)userContentController:(WKUserContentController *)ucc didReceiveScriptMessage:(WKScriptMessage *)message {
    if (![message.body isKindOfClass:[NSString class]]) return;
    if ([message.name isEqualToString:@"opennoteInk"]) [self.inkView handleMessage:message.body];
    else if ([message.name isEqualToString:@"opennotePinch"]) [self.pinchOverlay handleMessage:message.body];
}

// Low Power Mode and heat (they make WebKit draw the page at 30 fps), for the crash report.
- (void)powerChanged {
    dispatch_async(dispatch_get_main_queue(), ^{
        NSProcessInfo *info = [NSProcessInfo processInfo];
        NSString *js = [NSString stringWithFormat:@"window.OpenNoteNative&&(OpenNoteNative.lowPower=%@,OpenNoteNative.thermal=%ld)",
                                                  info.lowPowerModeEnabled ? @"true" : @"false", (long)info.thermalState];
        [self.webView evaluateJavaScript:js completionHandler:nil];
    });
}

// The `rust` command: base64 over the message handler. The page uses it only where the binary
// route (POST opennote://app/__rust/<method>, ONSchemeHandler) failed.
- (void)handleRust:(NSDictionary *)msg reply:(void (^)(id, NSString *))reply {
    NSString *method = [msg[@"method"] description] ?: @"";
    NSString *b64 = [msg[@"data"] isKindOfClass:[NSString class]] ? msg[@"data"] : @"";
    dispatch_async(ONRustQueue(), ^{
        NSData *request = [[NSData alloc] initWithBase64EncodedString:b64 options:0];
        if (!request) {
            dispatch_async(dispatch_get_main_queue(), ^{ reply(@{@"error": @"Request is not base64"}, nil); });
            return;
        }
        NSString *data = [ONRustRun(method, request) base64EncodedStringWithOptions:0];
        dispatch_async(dispatch_get_main_queue(), ^{ reply(@{@"data": data ?: @""}, nil); });
    });
}

- (void)userContentController:(WKUserContentController *)ucc
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id _Nullable, NSString *_Nullable))replyHandler {
    NSDictionary *msg = [message.body isKindOfClass:[NSDictionary class]] ? message.body : @{};
    NSString *cmd = msg[@"cmd"];
    if ([cmd isEqualToString:@"http"]) {
        [self handleHttp:msg reply:replyHandler];
    } else if ([cmd isEqualToString:@"httpCancel"]) {
        // Closing the connection makes llama-server stop generating (the reply was streamed).
        NSString *rid = [msg[@"id"] description];
        if (rid) [self.httpTasks[rid] cancel];
        replyHandler(@{}, nil);
    } else if ([cmd isEqualToString:@"pendingFiles"]) {
        // The files opened in OpenNote since the page last asked (at start, and on opennote:openFiles).
        NSArray *files = [self.pendingFiles copy] ?: @[];
        [self.pendingFiles removeAllObjects];
        replyHandler(@{ @"files": files }, nil);
    } else if ([cmd isEqualToString:@"inboxDone"]) {
        NSString *fid = [msg[@"id"] description];
        if (fid.length && [fid rangeOfString:@"/"].location == NSNotFound && ![fid hasPrefix:@"."])
            [[NSFileManager defaultManager] removeItemAtPath:[ONInboxDir() stringByAppendingPathComponent:fid] error:nil];
        replyHandler(@{}, nil);
    } else if ([cmd isEqualToString:@"share"]) {
        [self handleShare:msg reply:replyHandler];
    } else if ([cmd isEqualToString:@"saveFile"]) {
        [self handleSaveFile:msg reply:replyHandler];
    } else if ([cmd isEqualToString:@"updateDownload"]) {
        [self handleUpdateDownload:msg reply:replyHandler];
    } else if ([cmd isEqualToString:@"updateShare"]) {
        [self handleUpdateShare:msg reply:replyHandler];
    } else if ([cmd isEqualToString:@"updateCleanup"]) {
        [[NSFileManager defaultManager] removeItemAtPath:ONUpdatesDir() error:nil];
        replyHandler(@{}, nil);
    } else if ([cmd isEqualToString:@"otaStatus"]) {
        char *av = opennote_ota_active_version(ONOtaDir().UTF8String, kVersion.UTF8String);
        NSString *ver = av ? [NSString stringWithUTF8String:av] : nil;
        if (av) opennote_ota_free(av);
        replyHandler(@{@"supported": @YES, @"nativeVersion": kVersion, @"otaVersion": ver ?: [NSNull null]}, nil);
    } else if ([cmd isEqualToString:@"otaDownload"]) {
        [self handleOtaDownload:msg reply:replyHandler];
    } else if ([cmd isEqualToString:@"otaApply"]) {
        char *av = opennote_ota_active_version(ONOtaDir().UTF8String, kVersion.UTF8String);
        NSString *ver = av ? [NSString stringWithUTF8String:av] : nil;
        if (av) opennote_ota_free(av);
        if (!ver.length) {
            replyHandler(@{@"error": @"No verified OTA bundle staged"}, nil);
            return;
        }
        NSString *otaCurrent = [[ONOtaDir() stringByAppendingPathComponent:@"current"] stringByStandardizingPath];
        opennote_ota_mark_booting(ONOtaDir().UTF8String, ver.UTF8String);
        self.schemeHandler.root = otaCurrent;
        replyHandler(@{@"ok": @YES, @"version": ver}, nil);
        dispatch_async(dispatch_get_main_queue(), ^{
            NSURL *appURL = [NSURL URLWithString:[NSString stringWithFormat:@"%@://app/", kScheme]];
            [self.webView loadRequest:[NSURLRequest requestWithURL:appURL]];
        });
    } else if ([cmd isEqualToString:@"otaConfirm"]) {
        bool ok = opennote_ota_confirm(ONOtaDir().UTF8String);
        replyHandler(@{@"ok": @(ok)}, nil);
    } else if ([cmd isEqualToString:@"otaClear"]) {
        opennote_ota_clear(ONOtaDir().UTF8String);
        self.schemeHandler.root = [[[NSBundle mainBundle].resourcePath stringByAppendingPathComponent:@"public"] stringByStandardizingPath];
        replyHandler(@{@"ok": @YES}, nil);
    } else if ([cmd isEqualToString:@"print"]) {
        [self handlePrint:msg reply:replyHandler];
    } else if ([cmd isEqualToString:@"pdfPage"]) {
        [self handlePdfPage:msg reply:replyHandler];
    } else if ([cmd isEqualToString:@"printPdf"]) {
        [self handlePrintPdf:msg reply:replyHandler];
    } else if ([cmd isEqualToString:@"setPageRate"]) {
        NSString *rate = [msg[@"rate"] description];
        if ([@[ @"auto", @"60", @"max" ] containsObject:rate]) {
            [[NSUserDefaults standardUserDefaults] setObject:rate forKey:kPageRateKey];
            // Choosing again also tries the display's rate again.
            [[NSUserDefaults standardUserDefaults] removeObjectForKey:kPageUnlockFailedKey];
        }
        replyHandler(@{}, nil);
    } else if ([cmd isEqualToString:@"setLaunchTheme"]) {
        NSString *hex = [msg[@"background"] description];
        if (hex.length == 7 && [hex hasPrefix:@"#"]) {
            [[NSUserDefaults standardUserDefaults] setObject:hex forKey:kLaunchColorKey];
            [self applyLaunchColor];
        }
        replyHandler(@{}, nil);
    } else if ([cmd isEqualToString:@"keepAwake"]) {
        // Casting: a locked iPad stops serving the PC.
        [UIApplication sharedApplication].idleTimerDisabled = [msg[@"on"] boolValue];
        replyHandler(@{}, nil);
    } else if ([cmd isEqualToString:@"pageUnlockFailed"]) {
        [[NSUserDefaults standardUserDefaults] setBool:YES forKey:kPageUnlockFailedKey];
        replyHandler(@{}, nil);
    } else if ([cmd isEqualToString:@"haptic"]) {
        [self hapticTick:[msg[@"style"] isKindOfClass:[NSString class]] ? msg[@"style"] : @"snap"];
        replyHandler(@{}, nil);
    } else if ([cmd isEqualToString:@"nativeEditor"]) {
        BOOL open = [msg[@"open"] boolValue];
        NSString *noteId = [msg[@"noteId"] isKindOfClass:[NSString class]] ? msg[@"noteId"] : nil;
        [self setNativeEditorMode:open noteId:noteId];
        replyHandler(@{@"ok": @YES, @"open": @(open)}, nil);
    } else if ([cmd isEqualToString:@"rust"]) {
        [self handleRust:msg reply:replyHandler];
    } else {
        replyHandler(@{@"error": [NSString stringWithFormat:@"Unknown command %@", cmd]}, nil);
    }
}

- (void)handleHttp:(NSDictionary *)msg reply:(void (^)(id, NSString *))reply {
    NSURL *url = [NSURL URLWithString:msg[@"url"] ?: @""];
    if (!url || !url.scheme) {
        reply(@{@"error": @"Invalid URL"}, nil);
        return;
    }
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = msg[@"method"] ?: @"GET";
    NSNumber *timeout = msg[@"timeout"];
    req.timeoutInterval = timeout ? timeout.doubleValue : 60;
    NSDictionary *headers = msg[@"headers"];
    if ([headers isKindOfClass:[NSDictionary class]]) {
        [headers enumerateKeysAndObjectsUsingBlock:^(id key, id value, BOOL *stop) {
            [req setValue:[value description] forHTTPHeaderField:[key description]];
        }];
    }
    id body = msg[@"body"];
    if ([body isKindOfClass:[NSString class]]) req.HTTPBody = [(NSString *)body dataUsingEncoding:NSUTF8StringEncoding];

    NSString *rid = [msg[@"id"] isKindOfClass:[NSString class]] ? msg[@"id"] : nil;
    NSURLSessionDataTask *task = [self.session dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (rid) [self.httpTasks removeObjectForKey:rid];
            if (error) {
                reply(@{@"error": error.localizedDescription ?: @"Network error"}, nil);
                return;
            }
            NSInteger status = [response isKindOfClass:[NSHTTPURLResponse class]] ? ((NSHTTPURLResponse *)response).statusCode : 0;
            NSString *text = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"";
            reply(@{@"status": @(status), @"body": text ?: @""}, nil);
        });
    }];
    if (rid) self.httpTasks[rid] = task;
    [task resume];
}

#pragma mark App updates

// App updates from GitHub releases (src/services/updater.ts). iOS lets no app install an app
// package itself: the release's IPA is downloaded in the background into tmp/opennote-update and
// then offered in the share sheet, to open in the installer the user sideloads with (AltStore,
// SideStore, TrollStore, Files...). The folder is deleted when the share sheet closes, and at
// every start (updateCleanup).
static NSString *ONUpdatesDir(void) {
    return [NSTemporaryDirectory() stringByAppendingPathComponent:@"opennote-update"];
}

- (void)handleUpdateDownload:(NSDictionary *)msg reply:(void (^)(id, NSString *))reply {
    NSURL *url = [NSURL URLWithString:msg[@"url"] ?: @""];
    NSString *name = [[msg[@"fileName"] description] lastPathComponent] ?: @"OpenNote.ipa";
    if (!url || ![url.scheme isEqualToString:@"https"]) {
        reply(@{@"error": @"Invalid download URL"}, nil);
        return;
    }
    __weak ONViewController *weakSelf = self;
    __block NSTimer *progressTimer = nil;
    // Its own session: given up after 45 s without data (the shared one waits 5 minutes).
    NSURLSessionConfiguration *sc = [NSURLSessionConfiguration defaultSessionConfiguration];
    sc.timeoutIntervalForRequest = 45;
    sc.timeoutIntervalForResource = 1800;
    NSURLSession *session = [NSURLSession sessionWithConfiguration:sc];
    NSURLSessionDownloadTask *task = [session downloadTaskWithURL:url completionHandler:^(NSURL *location, NSURLResponse *response, NSError *error) {
        NSString *dest = [ONUpdatesDir() stringByAppendingPathComponent:name];
        NSString *failure = nil;
        NSInteger status = [response isKindOfClass:[NSHTTPURLResponse class]] ? ((NSHTTPURLResponse *)response).statusCode : 0;
        if (error) failure = error.localizedDescription ?: @"Download failed";
        else if (status / 100 != 2) failure = [NSString stringWithFormat:@"HTTP %ld", (long)status];
        else {
            NSFileManager *fm = [NSFileManager defaultManager];
            [fm createDirectoryAtPath:ONUpdatesDir() withIntermediateDirectories:YES attributes:nil error:nil];
            [fm removeItemAtPath:dest error:nil];
            NSError *moveError = nil;
            if (![fm moveItemAtURL:location toURL:[NSURL fileURLWithPath:dest] error:&moveError]) failure = moveError.localizedDescription ?: @"Could not save the update";
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            [progressTimer invalidate];
            [session finishTasksAndInvalidate];
            reply(failure ? @{@"error": failure} : @{@"path": dest}, nil);
        });
    }];
    // Progress for the page (window.__opennoteUpdateProgress(received, total)).
    // In the common run-loop modes: a timer in the default mode stops while a finger is on the screen.
    progressTimer = [NSTimer timerWithTimeInterval:0.4 repeats:YES block:^(NSTimer *t) {
        NSString *js = [NSString stringWithFormat:@"window.__opennoteUpdateProgress&&window.__opennoteUpdateProgress(%lld,%lld)",
                                                  task.countOfBytesReceived, task.countOfBytesExpectedToReceive];
        [weakSelf.webView evaluateJavaScript:js completionHandler:nil];
    }];
    [[NSRunLoop mainRunLoop] addTimer:progressTimer forMode:NSRunLoopCommonModes];
    [task resume];
}

- (void)handleUpdateShare:(NSDictionary *)msg reply:(void (^)(id, NSString *))reply {
    NSString *path = [[msg[@"path"] description] stringByStandardizingPath];
    if (!path || ![path hasPrefix:[ONUpdatesDir() stringByStandardizingPath]] || ![[NSFileManager defaultManager] fileExistsAtPath:path]) {
        reply(@{@"error": @"Update file missing"}, nil);
        return;
    }
    UIActivityViewController *avc = [[UIActivityViewController alloc] initWithActivityItems:@[[NSURL fileURLWithPath:path]] applicationActivities:nil];
    avc.popoverPresentationController.sourceView = self.view;
    avc.popoverPresentationController.sourceRect = CGRectMake(CGRectGetMidX(self.view.bounds), 60, 1, 1);
    avc.completionWithItemsHandler = ^(UIActivityType type, BOOL completed, NSArray *items, NSError *error) {
        // The receiving app has its copy (or the user closed the sheet): the download is deleted.
        [[NSFileManager defaultManager] removeItemAtPath:ONUpdatesDir() error:nil];
        reply(completed ? @{@"ok": @YES} : @{@"error": @"cancelled"}, nil);
    };
    [self presentViewController:avc animated:YES completion:nil];
}

- (void)handleOtaDownload:(NSDictionary *)msg reply:(void (^)(id, NSString *))reply {
    NSURL *url = [NSURL URLWithString:msg[@"url"] ?: @""];
    NSString *version = [msg[@"version"] isKindOfClass:[NSString class]] ? msg[@"version"] : @"";
    NSString *minNative = [msg[@"minNative"] isKindOfClass:[NSString class]] ? msg[@"minNative"] : @"";
    NSString *sha256 = [msg[@"sha256"] isKindOfClass:[NSString class]] ? msg[@"sha256"] : @"";
    if (!url || ![url.scheme isEqualToString:@"https"] || !version.length || !minNative.length || sha256.length != 64) {
        reply(@{@"error": @"Invalid OTA update request"}, nil);
        return;
    }
    __weak ONViewController *weakSelf = self;
    __block NSTimer *progressTimer = nil;
    NSURLSessionConfiguration *sc = [NSURLSessionConfiguration defaultSessionConfiguration];
    sc.timeoutIntervalForRequest = 45;
    sc.timeoutIntervalForResource = 600;
    NSURLSession *session = [NSURLSession sessionWithConfiguration:sc];
    NSURLSessionDownloadTask *task = [session downloadTaskWithURL:url completionHandler:^(NSURL *location, NSURLResponse *response, NSError *error) {
        NSInteger status = [response isKindOfClass:[NSHTTPURLResponse class]] ? ((NSHTTPURLResponse *)response).statusCode : 0;
        if (error || status / 100 != 2 || !location) {
            NSString *failure = error ? (error.localizedDescription ?: @"Download failed") : [NSString stringWithFormat:@"HTTP %ld", (long)status];
            dispatch_async(dispatch_get_main_queue(), ^{
                [progressTimer invalidate];
                [session finishTasksAndInvalidate];
                reply(@{@"error": failure}, nil);
            });
            return;
        }
        NSString *tempZip = [NSTemporaryDirectory() stringByAppendingPathComponent:@"opennote-ota-download.zip"];
        NSFileManager *fm = [NSFileManager defaultManager];
        [fm removeItemAtPath:tempZip error:nil];
        NSError *mvErr = nil;
        if (![fm moveItemAtURL:location toURL:[NSURL fileURLWithPath:tempZip] error:&mvErr]) {
            NSString *failure = mvErr.localizedDescription ?: @"Could not stage archive";
            dispatch_async(dispatch_get_main_queue(), ^{
                [progressTimer invalidate];
                [session finishTasksAndInvalidate];
                reply(@{@"error": failure}, nil);
            });
            return;
        }
        dispatch_async(ONRustQueue(), ^{
            char *errC = NULL;
            bool ok = opennote_ota_install_zip(tempZip.UTF8String, ONOtaDir().UTF8String, version.UTF8String, minNative.UTF8String, sha256.UTF8String, kVersion.UTF8String, &errC);
            [fm removeItemAtPath:tempZip error:nil];
            NSString *errMsg = errC ? [NSString stringWithUTF8String:errC] : nil;
            if (errC) opennote_ota_free(errC);
            dispatch_async(dispatch_get_main_queue(), ^{
                [progressTimer invalidate];
                [session finishTasksAndInvalidate];
                reply(ok ? @{@"ok": @YES, @"version": version} : @{@"error": errMsg ?: @"OTA verification failed"}, nil);
            });
        });
    }];
    progressTimer = [NSTimer timerWithTimeInterval:0.25 repeats:YES block:^(NSTimer *t) {
        NSString *js = [NSString stringWithFormat:@"window.__opennoteUpdateProgress&&window.__opennoteUpdateProgress(%lld,%lld)",
                                                  task.countOfBytesReceived, task.countOfBytesExpectedToReceive];
        [weakSelf.webView evaluateJavaScript:js completionHandler:nil];
    }];
    [[NSRunLoop mainRunLoop] addTimer:progressTimer forMode:NSRunLoopCommonModes];
    [task resume];
}

- (void)handleShare:(NSDictionary *)msg reply:(void (^)(id, NSString *))reply {
    NSString *name = [msg[@"filename"] lastPathComponent] ?: @"export";
    NSData *data = [[NSData alloc] initWithBase64EncodedString:msg[@"base64"] ?: @"" options:NSDataBase64DecodingIgnoreUnknownCharacters];
    if (!data) {
        reply(@{@"error": @"Invalid file data"}, nil);
        return;
    }
    NSString *dir = [NSTemporaryDirectory() stringByAppendingPathComponent:@"exports"];
    [[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    NSURL *fileURL = [NSURL fileURLWithPath:[dir stringByAppendingPathComponent:name]];
    NSError *err = nil;
    if (![data writeToURL:fileURL options:NSDataWritingAtomic error:&err]) {
        reply(@{@"error": err.localizedDescription ?: @"Write failed"}, nil);
        return;
    }
    UIActivityViewController *avc = [[UIActivityViewController alloc] initWithActivityItems:@[fileURL] applicationActivities:nil];
    avc.popoverPresentationController.sourceView = self.view;
    avc.popoverPresentationController.sourceRect = CGRectMake(CGRectGetMidX(self.view.bounds), 60, 1, 1);
    avc.completionWithItemsHandler = ^(UIActivityType type, BOOL completed, NSArray *items, NSError *error) {
        reply(completed ? @{@"ok": @YES} : @{@"error": @"cancelled"}, nil);
    };
    [self presentViewController:avc animated:YES completion:nil];
}

// Exports: Files' folder picker, so the user chooses (and knows) where the file goes; the reply says
// the file's name and folder for the page's confirmation.
- (void)handleSaveFile:(NSDictionary *)msg reply:(void (^)(id, NSString *))reply {
    NSString *name = [msg[@"filename"] lastPathComponent] ?: @"export";
    NSData *data = [[NSData alloc] initWithBase64EncodedString:msg[@"base64"] ?: @"" options:NSDataBase64DecodingIgnoreUnknownCharacters];
    if (!data) {
        reply(@{@"error": @"Invalid file data"}, nil);
        return;
    }
    NSString *dir = [NSTemporaryDirectory() stringByAppendingPathComponent:@"exports"];
    [[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    NSURL *fileURL = [NSURL fileURLWithPath:[dir stringByAppendingPathComponent:name]];
    NSError *err = nil;
    if (![data writeToURL:fileURL options:NSDataWritingAtomic error:&err]) {
        reply(@{@"error": err.localizedDescription ?: @"Write failed"}, nil);
        return;
    }
    if (self.saveReply) self.saveReply(@{@"cancelled": @YES}, nil);
    self.saveReply = reply;
    UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc] initForExportingURLs:@[ fileURL ] asCopy:YES];
    picker.delegate = self;
    picker.modalPresentationStyle = UIModalPresentationFormSheet;
    [self presentViewController:picker animated:YES completion:nil];
}

- (void)documentPicker:(UIDocumentPickerViewController *)controller didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls {
    void (^reply)(id, NSString *) = self.saveReply;
    self.saveReply = nil;
    if (!reply) return;
    NSURL *u = urls.firstObject;
    if (!u) {
        reply(@{@"cancelled": @YES}, nil);
        return;
    }
    reply(@{@"name": u.lastPathComponent ?: @"", @"folder": u.URLByDeletingLastPathComponent.lastPathComponent ?: @""}, nil);
}

- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)controller {
    void (^reply)(id, NSString *) = self.saveReply;
    self.saveReply = nil;
    if (reply) reply(@{@"cancelled": @YES}, nil);
}

- (void)handlePrint:(NSDictionary *)msg reply:(void (^)(id, NSString *))reply {
    UIPrintInteractionController *pc = [UIPrintInteractionController sharedPrintController];
    UIPrintInfo *info = [UIPrintInfo printInfo];
    info.outputType = UIPrintInfoOutputGeneral;
    info.jobName = msg[@"name"] ?: @"OpenNote";
    pc.printInfo = info;
    pc.printingItem = nil;
    pc.printFormatter = self.webView.viewPrintFormatter;
    void (^done)(UIPrintInteractionController *, BOOL, NSError *) = ^(UIPrintInteractionController *c, BOOL completed, NSError *error) {
        reply(error ? @{@"error": error.localizedDescription} : @{@"ok": @(completed)}, nil);
    };
    if (UIDevice.currentDevice.userInterfaceIdiom == UIUserInterfaceIdiomPad) {
        [pc presentFromRect:CGRectMake(CGRectGetMidX(self.view.bounds), 60, 1, 1) inView:self.view animated:YES completionHandler:done];
    } else {
        [pc presentAnimated:YES completionHandler:done];
    }
}

/**
 * The print layout as a PDF without the print dialog (the PDF export): WebKit's print formatter
 * draws it into a PDF context, as vectors, on pages of exactly widthPx x heightPx (CSS px, 0.75 pt
 * each). The web app shows only the pages to print, all of that size, and measures once how WebKit
 * placed a page on the sheet (src/services/printCalibration.ts): it corrects any scale or offset
 * when joining the pages, and falls back to the print dialog if the pages do not come out as laid
 * out. Replies { base64, pages }.
 */
- (void)handlePdfPage:(NSDictionary *)msg reply:(void (^)(id, NSString *))reply {
    double w = [msg[@"widthPx"] doubleValue], h = [msg[@"heightPx"] doubleValue];
    if (!(w > 0 && h > 0)) {
        reply(@{@"error": @"Page size missing"}, nil);
        return;
    }
    @try {
        CGRect sheet = CGRectMake(0, 0, w * 0.75, h * 0.75);
        UIPrintPageRenderer *renderer = [[UIPrintPageRenderer alloc] init];
        UIViewPrintFormatter *formatter = self.webView.viewPrintFormatter;
        formatter.perPageContentInsets = UIEdgeInsetsZero;
        [renderer addPrintFormatter:formatter startingAtPageAtIndex:0];
        // Read-only properties a renderer normally gets from the print dialog's paper.
        [renderer setValue:[NSValue valueWithCGRect:sheet] forKey:@"paperRect"];
        [renderer setValue:[NSValue valueWithCGRect:sheet] forKey:@"printableRect"];
        NSInteger pages = renderer.numberOfPages;
        NSMutableData *data = [NSMutableData data];
        UIGraphicsBeginPDFContextToData(data, sheet, @{});
        [renderer prepareForDrawingPages:NSMakeRange(0, pages)];
        for (NSInteger i = 0; i < pages; i++) {
            UIGraphicsBeginPDFPageWithInfo(sheet, @{});
            [renderer drawPageAtIndex:i inRect:sheet];
        }
        UIGraphicsEndPDFContext();
        reply(@{@"base64": [data base64EncodedStringWithOptions:0], @"pages": @(pages)}, nil);
    } @catch (NSException *e) {
        reply(@{@"error": [NSString stringWithFormat:@"PDF export unavailable: %@", e.reason ?: e.name]}, nil);
    }
}

/** Prints a PDF the web app made (Print…: the same vector PDF as the export) with the print dialog. */
- (void)handlePrintPdf:(NSDictionary *)msg reply:(void (^)(id, NSString *))reply {
    NSData *pdf = [[NSData alloc] initWithBase64EncodedString:[msg[@"base64"] description] ?: @"" options:0];
    if (!pdf.length || ![UIPrintInteractionController canPrintData:pdf]) {
        reply(@{@"error": @"Nothing to print"}, nil);
        return;
    }
    UIPrintInteractionController *pc = [UIPrintInteractionController sharedPrintController];
    UIPrintInfo *info = [UIPrintInfo printInfo];
    info.outputType = UIPrintInfoOutputGeneral;
    info.jobName = msg[@"name"] ?: @"OpenNote";
    pc.printInfo = info;
    pc.printFormatter = nil;
    pc.printingItem = pdf;
    void (^done)(UIPrintInteractionController *, BOOL, NSError *) = ^(UIPrintInteractionController *c, BOOL completed, NSError *error) {
        c.printingItem = nil;
        reply(error ? @{@"error": error.localizedDescription} : @{@"ok": @(completed)}, nil);
    };
    if (UIDevice.currentDevice.userInterfaceIdiom == UIUserInterfaceIdiomPad) {
        [pc presentFromRect:CGRectMake(CGRectGetMidX(self.view.bounds), 60, 1, 1) inView:self.view animated:YES completionHandler:done];
    } else {
        [pc presentAnimated:YES completionHandler:done];
    }
}

#pragma mark Apple Pencil

// WKContentView installs Scribble interactions; with them the system first tries to recognise Pencil
// strokes as handwriting for text inputs, which delays and sometimes swallows strokes on the canvas.
static void ONRemoveScribble(UIView *view) {
    for (id<UIInteraction> interaction in [view.interactions copy]) {
        if ([NSStringFromClass([(NSObject *)interaction class]) containsString:@"Scribble"]) [view removeInteraction:interaction];
    }
    for (UIView *sub in view.subviews) ONRemoveScribble(sub);
}

- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
    ONRemoveScribble(self.webView);
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    ONRemoveScribble(webView);
    [self powerChanged];
}

- (void)setNativeEditorMode:(BOOL)active noteId:(NSString *)noteId {
    ONWindow *win = (ONWindow *)self.view.window;
    if (!self.rustCanvasView || !self.nativeChromeView) return;
    if (active) {
        if (noteId.length > 0) {
            // The store is opened with the first note asked of it, not at every start of the app.
            static BOOL storeOpen = NO;
            if (!storeOpen) storeOpen = opennote_store_open(ONStorePath().UTF8String);
            CGSize sz = self.view.bounds.size;
            CGFloat sc = self.view.window.screen.scale ?: [UIScreen mainScreen].scale;
            BOOL dark = (self.traitCollection.userInterfaceStyle == UIUserInterfaceStyleDark);
            char *resC = opennote_store_open_note_in_canvas(noteId.UTF8String, sz.width, sz.height, sc, dark);
            NSDictionary *info = nil;
            if (resC) {
                NSData *d = [NSData dataWithBytes:resC length:strlen(resC)];
                opennote_store_free(resC);
                info = [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];
            }
            // A note the store does not hold stays in the page.
            if (![info isKindOfClass:[NSDictionary class]] || ![info[@"ok"] boolValue]) return;
            if ([info[@"title"] isKindOfClass:[NSString class]]) [self.nativeChromeView setTitleText:info[@"title"]];
        }
        atomic_store(&gNativeEditorActive, true);
        self.inkView.hidden = YES;
        self.webView.hidden = YES;
        self.nativeChromeView.hidden = NO;
        win.nativeEditorActive = YES;
    } else {
        atomic_store(&gNativeEditorActive, false);
        win.nativeEditorActive = NO;
        self.nativeChromeView.hidden = YES;
        self.webView.hidden = NO;
        self.inkView.hidden = NO;
    }
}

/// A double tap or a squeeze: the page is told what the user chose for it in the iPad's Settings >
/// Apple Pencil (`action`: UIPencilPreferredAction: 0 nothing, 1 eraser, 2 last tool, 3 colours,
/// 4 ink attributes, 5 the palette, 6 a shortcut, which the system runs) and where the tip is: its
/// hover pose, else where it last touched.
- (void)pencilGesture:(NSString *)kind action:(NSInteger)action pose:(id)pose {
    ONWindow *win = (ONWindow *)self.view.window;
    if (win.nativeEditorActive) {
        if (action == 1 || action == 2) [self.nativeChromeView togglePenEraser];
        return;
    }
    CGPoint p = pose ? [[pose valueForKey:@"location"] CGPointValue] : gPencilAt;
    [self.webView evaluateJavaScript:[NSString stringWithFormat:@"window.dispatchEvent(new CustomEvent('opennote:pencil',{detail:{gesture:'%@',action:%ld,x:%.1f,y:%.1f}}))",
                                                                kind, (long)action, p.x, p.y]
                   completionHandler:nil];
}

/// Before iPadOS 17.5 (the two methods below replace it there).
- (void)pencilInteractionDidTap:(UIPencilInteraction *)interaction {
    [self pencilGesture:@"tap" action:UIPencilInteraction.preferredTapAction pose:nil];
}

// iPadOS 17.5's, by name: the SDK this is built with has no UIPencilInteractionTap / Squeeze.
- (void)pencilInteraction:(UIPencilInteraction *)interaction didReceiveTap:(id)tap {
    [self pencilGesture:@"tap" action:UIPencilInteraction.preferredTapAction pose:[tap valueForKey:@"hoverPose"]];
}

- (void)pencilInteraction:(UIPencilInteraction *)interaction didReceiveSqueeze:(id)squeeze {
    if ([[squeeze valueForKey:@"phase"] integerValue] != 2) return; // ended: one squeeze, one action
    SEL preferred = NSSelectorFromString(@"preferredSqueezeAction");
    NSInteger action = [UIPencilInteraction respondsToSelector:preferred]
        ? ((NSInteger (*)(id, SEL))objc_msgSend)([UIPencilInteraction class], preferred) : 5;
    [self pencilGesture:@"squeeze" action:action pose:[squeeze valueForKey:@"hoverPose"]];
}

/// A tick felt in the hand: an Apple Pencil Pro's own (iPadOS 17.5: a snap, a finished shape), at
/// the tip. An iPad has no vibration motor: the impact generators below play nothing on one.
- (void)hapticTick:(NSString *)style {
    Class canvas = NSClassFromString(@"UICanvasFeedbackGenerator");
    SEL make = NSSelectorFromString(@"feedbackGeneratorForView:");
    BOOL success = [style isEqualToString:@"success"];
    if (canvas && [canvas respondsToSelector:make]) {
        if (!self.canvasFeedback) self.canvasFeedback = ((id (*)(id, SEL, id))objc_msgSend)(canvas, make, self.view);
        SEL play = NSSelectorFromString(success ? @"pathCompletedAtLocation:" : @"alignmentOccurredAtLocation:");
        if ([self.canvasFeedback respondsToSelector:play]) {
            ((void (*)(id, SEL, CGPoint))objc_msgSend)(self.canvasFeedback, play, gPencilAt);
            return;
        }
    }
    if (success) {
        [[[UINotificationFeedbackGenerator alloc] init] notificationOccurred:UINotificationFeedbackTypeSuccess];
    } else {
        [[[UIImpactFeedbackGenerator alloc] initWithStyle:[style isEqualToString:@"light"] ? UIImpactFeedbackStyleLight : UIImpactFeedbackStyleMedium] impactOccurred];
    }
}

#pragma mark WKUIDelegate (JS dialogs, microphone)

- (void)webView:(WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))completionHandler {
    UIAlertController *a = [UIAlertController alertControllerWithTitle:nil message:message preferredStyle:UIAlertControllerStyleAlert];
    [a addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *x) { completionHandler(); }]];
    [self presentViewController:a animated:YES completion:nil];
}

- (void)webView:(WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completionHandler {
    UIAlertController *a = [UIAlertController alertControllerWithTitle:nil message:message preferredStyle:UIAlertControllerStyleAlert];
    [a addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *x) { completionHandler(NO); }]];
    [a addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDestructive handler:^(UIAlertAction *x) { completionHandler(YES); }]];
    [self presentViewController:a animated:YES completion:nil];
}

- (void)webView:(WKWebView *)webView runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt defaultText:(NSString *)defaultText initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSString *))completionHandler {
    UIAlertController *a = [UIAlertController alertControllerWithTitle:nil message:prompt preferredStyle:UIAlertControllerStyleAlert];
    [a addTextFieldWithConfigurationHandler:^(UITextField *f) { f.text = defaultText; }];
    [a addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *x) { completionHandler(nil); }]];
    [a addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *x) { completionHandler(a.textFields.firstObject.text); }]];
    [self presentViewController:a animated:YES completion:nil];
}

- (void)webView:(WKWebView *)webView requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin initiatedByFrame:(WKFrameInfo *)frame type:(WKMediaCaptureType)type decisionHandler:(void (^)(WKPermissionDecision))decisionHandler API_AVAILABLE(ios(15.0)) {
    decisionHandler(type == WKMediaCaptureTypeMicrophone ? WKPermissionDecisionGrant : WKPermissionDecisionPrompt);
}

#pragma mark WKNavigationDelegate

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    // The web content process was killed (memory pressure): reload; notes are persisted in IndexedDB.
    [webView reload];
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *url = action.request.URL;
    if ([url.scheme isEqualToString:kScheme] || [url.scheme isEqualToString:@"about"] || [url.scheme isEqualToString:@"blob"] || [url.scheme isEqualToString:@"data"]) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }
    // External links open in Safari.
    if (action.navigationType == WKNavigationTypeLinkActivated) [[UIApplication sharedApplication] openURL:url options:@{} completionHandler:nil];
    decisionHandler(WKNavigationActionPolicyCancel);
}

@end

#pragma mark - App delegate

@interface ONAppDelegate : UIResponder <UIApplicationDelegate>
@property (nonatomic, strong) UIWindow *window;
@property (nonatomic, strong) ONViewController *controller;
@end

@implementation ONAppDelegate

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions {
    // Files opened before and not imported (the app ended first) go: iOS gives them again if asked.
    [[NSFileManager defaultManager] removeItemAtPath:ONInboxDir() error:nil];
    ONWindow *window = [[ONWindow alloc] initWithFrame:[UIScreen mainScreen].bounds];
    window.backgroundColor = ONLaunchColor();
    ONViewController *vc = [[ONViewController alloc] init];
    self.controller = vc;
    window.rootViewController = vc;
    // The web view, never vc.view: with the native canvas on, that is the container holding the
    // Metal view and the web view, and the first Pencil event sent it evaluateJavaScript (crash).
    [vc loadViewIfNeeded];
    window.webView = vc.webView;
    window.booster = [[ONFrameRateBooster alloc] init];
    window.inkView = vc.inkView;
    window.rustCanvasView = vc.rustCanvasView;
    window.nativeChromeView = vc.nativeChromeView;
    self.window = window;
    [self.window makeKeyAndVisible];
    return YES;
}

/** A file given to OpenNote ("Open in…", the share sheet, Files; Info.plist CFBundleDocumentTypes). */
- (BOOL)application:(UIApplication *)app openURL:(NSURL *)url options:(NSDictionary<UIApplicationOpenURLOptionsKey, id> *)options {
    return [self.controller receiveFile:url];
}

@end

int main(int argc, char *argv[]) {
    @autoreleasepool {
        return UIApplicationMain(argc, argv, nil, NSStringFromClass([ONAppDelegate class]));
    }
}
