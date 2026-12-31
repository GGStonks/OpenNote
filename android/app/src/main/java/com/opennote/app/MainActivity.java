package com.opennote.app;

import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.widget.ImageView;

import androidx.activity.OnBackPressedCallback;

import androidx.core.view.WindowCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.DisplayCutoutCompat;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(OpenNotePrintPlugin.class);
        registerPlugin(OpenNoteInkPlugin.class);
        registerPlugin(OpenNoteUpdatePlugin.class);
        registerPlugin(OpenNoteSavePlugin.class);
        registerPlugin(OpenNoteLaunchPlugin.class);
        registerPlugin(OpenNoteRustPlugin.class);
        super.onCreate(savedInstanceState);
        launchColors();
        // Capacitor's SystemBars paints the window with the static theme's colour just after start
        // (and on configuration changes): the app's own again after it.
        getWindow().getDecorView().post(this::launchColors);
        enterImmersive();
        keepClearOfSystemBars();
        handleBack();
    }

    /** The safe area for the page, as CSS (`--sa-*`, index.css), or null before the first insets. */
    private String insetsCss;

    /**
     * The app takes the whole screen, under a display cutout too. The page is told, in CSS px,
     * where system bars that stay shown are (its `--sa-*` variables; Android's WebView gives no
     * `env(safe-area-inset-*)`) and the cutout's own outline (`window.OpenNoteCutout`, rectangles):
     * only a control the cutout would cover moves aside (src/services/cutout.ts). The cutout's
     * inset is a whole band (a waterdrop notch reports the status bar's height across the full
     * width), and keeping it free left empty bands above the top bars, or beside them sideways.
     */
    private void keepClearOfSystemBars() {
        View content = findViewById(android.R.id.content);
        ViewCompat.setOnApplyWindowInsetsListener(content, (v, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars());
            float d = getResources().getDisplayMetrics().density;
            StringBuilder cut = new StringBuilder("[");
            DisplayCutoutCompat cutout = insets.getDisplayCutout();
            if (cutout != null) {
                for (Rect r : cutout.getBoundingRects()) {
                    if (cut.length() > 1) cut.append(',');
                    cut.append(String.format(java.util.Locale.ROOT, "[%.1f,%.1f,%.1f,%.1f]", r.left / d, r.top / d, r.right / d, r.bottom / d));
                }
            }
            cut.append(']');
            insetsCss = String.format(java.util.Locale.ROOT,
                "(function(s){s.setProperty('--sa-top','%.1fpx');s.setProperty('--sa-right','%.1fpx');s.setProperty('--sa-bottom','%.1fpx');s.setProperty('--sa-left','%.1fpx')})(document.documentElement.style);"
                    + "window.OpenNoteCutout=%s;window.dispatchEvent(new Event('opennote-cutout'));"
                    // The on-screen keyboard's height: the window goes under it (src/services/keyboard.ts).
                    + "if(window.OpenNoteKeyboard)window.OpenNoteKeyboard(%.1f)",
                bars.top / d, bars.right / d, bars.bottom / d, bars.left / d, cut,
                insets.getInsets(WindowInsetsCompat.Type.ime()).bottom / d);
            v.setPadding(0, 0, 0, 0);
            sendInsets();
            return WindowInsetsCompat.CONSUMED;
        });
        // Again once a page is there (the first insets come before it).
        getBridge().addWebViewListener(new WebViewListener() {
            @Override
            public void onPageCommitVisible(WebView view, String url) {
                sendInsets();
                if (!pagePainted) {
                    pagePainted = true;
                    launchColors();
                    becomeOpaque();
                }
            }

            @Override
            public void onPageLoaded(WebView webView) {
                sendInsets();
            }
        });
    }

    private void sendInsets() {
        if (insetsCss != null && getBridge() != null) getBridge().getWebView().evaluateJavascript(insetsCss, null);
    }

    /**
     * The device's back (button or gesture) goes back in the app, as its own back buttons: the page
     * closes what was opened last (src/services/backStack.ts). Only with nothing open does the app
     * go to the background, as Android does with an app's first screen; it used to close the app
     * from anywhere, the note being edited included.
     */
    private void handleBack() {
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView web = getBridge() != null ? getBridge().getWebView() : null;
                if (web == null) {
                    moveTaskToBack(true);
                    return;
                }
                web.evaluateJavascript("(window.OpenNoteBack ? window.OpenNoteBack() : false)", (handled) -> {
                    if (!"true".equals(handled)) moveTaskToBack(true);
                });
            }
        });
    }

    /** The page has drawn its first frame (until then the launch logo is shown over it). */
    private boolean pagePainted;
    private ImageView launchLogo;
    private SurfaceView rustCanvasSurface;
    private OpenNoteNativeChrome nativeChrome;
    private boolean nativeEditorActive = false;
    private boolean nativeStoreOpen = false;
    private int nativePointerId = -1;

    public void setNativeEditorMode(boolean active, String noteId) {
        WebView web = getBridge() != null ? getBridge().getWebView() : null;
        if (rustCanvasSurface == null || nativeChrome == null) return;
        if (active) {
            if (noteId != null && !noteId.isEmpty()) {
                float density = getResources().getDisplayMetrics().density;
                View root = findViewById(android.R.id.content);
                double w = root != null ? root.getWidth() / density : 800.0;
                double h = root != null ? root.getHeight() / density : 1000.0;
                int night = getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK;
                boolean dark = night == android.content.res.Configuration.UI_MODE_NIGHT_YES;
                // The store is opened with the first note asked of it, not at every start of the app.
                if (!nativeStoreOpen) nativeStoreOpen = OpenNoteRustPlugin.storeOpen(new java.io.File(getFilesDir(), "opennote.sqlite").getAbsolutePath());
                String res = OpenNoteRustPlugin.storeOpenNoteInCanvas(noteId, w, h, density, dark);
                try {
                    org.json.JSONObject info = new org.json.JSONObject(res);
                    // A note the store does not hold stays in the page.
                    if (!info.optBoolean("ok")) return;
                    if (info.has("title")) nativeChrome.setTitleText(info.getString("title"));
                } catch (Throwable ignored) {
                    return;
                }
            }
            nativeEditorActive = true;
            OpenNoteRustPlugin.nativeEditorActive = true;
            if (web != null) web.setVisibility(View.GONE);
            if (OpenNoteInkPlugin.overlay != null) OpenNoteInkPlugin.overlay.setVisibility(View.GONE);
            nativeChrome.setVisibility(View.VISIBLE);
        } else {
            nativeEditorActive = false;
            OpenNoteRustPlugin.nativeEditorActive = false;
            nativePointerId = -1;
            nativeChrome.setVisibility(View.GONE);
            if (OpenNoteInkPlugin.overlay != null) OpenNoteInkPlugin.overlay.setVisibility(View.VISIBLE);
            if (web != null) web.setVisibility(View.VISIBLE);
        }
    }

    /**
     * Until the page has painted, the screen is the launch screen of the app's own theme: its colour
     * (saved by OpenNoteLaunchPlugin; the system's light or dark before the app has sent one) behind
     * a see-through WebView, and the logo in the middle of the screen, where index.html draws it, so
     * the page takes over without a jump (as the window's background it moved with the system bars).
     * Before Android 12 this is the launch screen itself (no system preview, styles.xml): a preview
     * can only have one fixed colour, and an OLED Black app started on light grey.
     */
    private void launchColors() {
        SharedPreferences saved = OpenNoteLaunchPlugin.saved(this);
        int color = saved != null ? saved.getInt(OpenNoteLaunchPlugin.BACKGROUND, Color.WHITE) : getColor(R.color.launch_background);
        getWindow().setBackgroundDrawable(new ColorDrawable(color));
        WebView web = getBridge() != null ? getBridge().getWebView() : null;
        // The native canvas (Settings > Diagnostics, from the next start) draws under a see-through
        // web view; without it the web view is the page as before (rs.18 made it see-through
        // always, over a SurfaceView nothing drew into).
        boolean nativeCanvas = OpenNoteRustPlugin.nativeCanvasEnabled(this);
        if (web != null) web.setBackgroundColor(pagePainted ? OpenNoteLaunchPlugin.webViewBackground(this, color) : Color.TRANSPARENT);
        if (nativeCanvas && rustCanvasSurface == null && findViewById(android.R.id.content) != null) {
            SurfaceView surfaceView = new SurfaceView(this);
            surfaceView.setZOrderOnTop(false);
            surfaceView.setZOrderMediaOverlay(false);
            surfaceView.getHolder().addCallback(new SurfaceHolder.Callback() {
                @Override
                public void surfaceCreated(SurfaceHolder holder) {
                    OpenNoteRustPlugin.onSurfaceCreated(holder.getSurface());
                }
                @Override
                public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
                    OpenNoteRustPlugin.onSurfaceChanged(holder.getSurface(), width, height);
                }
                @Override
                public void surfaceDestroyed(SurfaceHolder holder) {
                    OpenNoteRustPlugin.onSurfaceDestroyed();
                }
            });
            ViewGroup root = (ViewGroup) findViewById(android.R.id.content);
            if (root != null) {
                root.addView(surfaceView, 0, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                rustCanvasSurface = surfaceView;
                nativeChrome = new OpenNoteNativeChrome(this, new OpenNoteNativeChrome.Listener() {
                    @Override
                    public void onExitNative() {
                        setNativeEditorMode(false, null);
                    }

                    @Override
                    public void onNativeEdit() {
                        tellPageOfNativeEdit();
                    }
                });
                nativeChrome.setVisibility(View.GONE);
                root.addView(nativeChrome, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                preferFastestMode();
            }
        }
        if (!pagePainted && launchLogo == null) {
            launchLogo = new ImageView(this);
            launchLogo.setImageResource(R.drawable.launch_icon);
            int size = Math.round(288 * getResources().getDisplayMetrics().density);
            ((FrameLayout) findViewById(android.R.id.content)).addView(launchLogo, new FrameLayout.LayoutParams(size, size, Gravity.CENTER));
        } else if (pagePainted && launchLogo != null) {
            ((ViewGroup) launchLogo.getParent()).removeView(launchLogo);
            launchLogo = null;
        }
    }

    /**
     * Before Android 12 the activity starts see-through (styles.xml, so that nothing is drawn
     * before its own themed window); once the page is up it is made opaque again, so the screen
     * behind it is no longer kept drawn. Android 10 has only the hidden call for it.
     */
    private void becomeOpaque() {
        if (Build.VERSION.SDK_INT >= 31) return;
        if (Build.VERSION.SDK_INT >= 30) {
            setTranslucent(false);
            return;
        }
        try {
            java.lang.reflect.Method m = android.app.Activity.class.getDeclaredMethod("convertFromTranslucent");
            m.setAccessible(true);
            m.invoke(this);
        } catch (Throwable ignored) {
            // Stays see-through: still drawn opaque (the window itself is), only the screen behind is kept.
        }
    }

    @Override
    public void onConfigurationChanged(android.content.res.Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        launchColors();
    }

    /** Native live ink / pure-Rust editor pointer routing. */
    @Override
    public boolean dispatchTouchEvent(MotionEvent ev) {
        if (nativeEditorActive && rustCanvasSurface != null) {
            OpenNoteRustPlugin.onTouch(ev, rustCanvasSurface);
            if (forwardNativeEditorMotion(ev)) {
                return true;
            }
            return super.dispatchTouchEvent(ev);
        }
        // Every sample as it comes: Android otherwise keeps a gesture's samples for the next frame.
        if (rustCanvasSurface != null && ev.getActionMasked() == MotionEvent.ACTION_DOWN) {
            getWindow().getDecorView().requestUnbufferedDispatch(ev);
        }
        OpenNoteRustPlugin.onPen(ev, getBridge() != null ? getBridge().getWebView() : null);
        OpenNoteInkPlugin.onTouch(ev);
        // Fingers to the Rust camera (native canvas only), after the stylus is known.
        if (rustCanvasSurface != null) OpenNoteRustPlugin.onTouch(ev, getBridge() != null ? getBridge().getWebView() : null);
        return super.dispatchTouchEvent(ev);
    }

    private boolean forwardNativeEditorMotion(MotionEvent ev) {
        if (nativeChrome != null && ev.getActionMasked() == MotionEvent.ACTION_DOWN
                && nativeChrome.isPointInsideChrome(ev.getRawX(), ev.getRawY())) {
            return false;
        }
        int action = ev.getActionMasked();
        int idx = ev.getActionIndex();
        float density = getResources().getDisplayMetrics().density;
        int phase = -1;
        if (action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_POINTER_DOWN) {
            if (nativePointerId >= 0 || ev.getPointerCount() > 1 && ev.getToolType(idx) != MotionEvent.TOOL_TYPE_STYLUS) return false;
            nativePointerId = ev.getPointerId(idx);
            phase = 0;
        } else if (action == MotionEvent.ACTION_MOVE) {
            phase = 1;
        } else if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_POINTER_UP) {
            if (ev.getPointerId(idx) == nativePointerId) phase = 2;
        } else if (action == MotionEvent.ACTION_CANCEL) {
            phase = 3;
        }
        if (phase < 0 || nativePointerId < 0) return false;
        int pIdx = ev.findPointerIndex(nativePointerId);
        if (pIdx < 0) {
            nativePointerId = -1;
            return false;
        }
        if (phase == 1) {
            for (int h = 0; h < ev.getHistorySize(); h++) {
                OpenNoteRustPlugin.editorTouch(1, ev.getHistoricalX(pIdx, h) / density, ev.getHistoricalY(pIdx, h) / density,
                        ev.getHistoricalPressure(pIdx, h), (double) ev.getHistoricalEventTime(h));
            }
        }
        OpenNoteRustPlugin.editorTouch(phase, ev.getX(pIdx) / density, ev.getY(pIdx) / density,
                ev.getPressure(pIdx), (double) ev.getEventTime());
        if (phase >= 2) {
            nativePointerId = -1;
            tellPageOfNativeEdit();
        }
        return true;
    }

    /**
     * The native editor changed the note the page holds: the page takes the change and saves it
     * (rustCore.ts documentNative).
     */
    private void tellPageOfNativeEdit() {
        WebView web = getBridge() != null ? getBridge().getWebView() : null;
        if (web != null) web.evaluateJavascript("window.__opennoteNativeEdits&&void window.__opennoteNativeEdits()", null);
    }

    /**
     * The native canvas asks for the display's best refresh rate at its resolution (never an
     * assumed 60 or 120): the window's display mode with the same size and the highest rate
     * (Android 6+), and on Android 11+ the canvas's surface too (OpenNoteRustPlugin). A 60 Hz
     * display stays at 60. The rate goes to Rust for the gestures' record (achieved vs possible).
     */
    private void preferFastestMode() {
        android.view.Display display = getWindowManager().getDefaultDisplay();
        if (display == null) return;
        android.view.Display.Mode current = display.getMode();
        android.view.Display.Mode best = current;
        for (android.view.Display.Mode m : display.getSupportedModes()) {
            if (m.getPhysicalWidth() == current.getPhysicalWidth() && m.getPhysicalHeight() == current.getPhysicalHeight()
                    && m.getRefreshRate() > best.getRefreshRate() + 0.5f) best = m;
        }
        WindowManager.LayoutParams lp = getWindow().getAttributes();
        if (lp.preferredDisplayModeId != best.getModeId()) {
            lp.preferredDisplayModeId = best.getModeId();
            getWindow().setAttributes(lp);
        }
        OpenNoteRustPlugin.setSurfaceRate(best.getRefreshRate());
        OpenNoteRustPlugin.setDisplayHz(best.getRefreshRate());
    }

    @Override
    public void onResume() {
        super.onResume();
        enterImmersive();
        preferFastestMode();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        // Dialogs, the share sheet or the keyboard can bring the bars back: hide them again.
        if (hasFocus) enterImmersive();
    }

    /**
     * Immersive fullscreen: no status bar, no navigation bar, content drawn edge to edge (also
     * under a display cutout). A swipe from an edge shows the bars for a moment; they hide again
     * by themselves.
     */
    private void enterImmersive() {
        Window window = getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.layoutInDisplayCutoutMode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            window.setAttributes(lp);
        }
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
        controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        controller.hide(WindowInsetsCompat.Type.systemBars());
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            // Before Android 11 the compat call above also sets LAYOUT_STABLE, with which the insets
            // keep the hidden status and navigation bars: the page kept their room free (bands at
            // the top and bottom, or the sides held sideways, on an Android 10 phone).
            View decor = window.getDecorView();
            decor.setSystemUiVisibility(decor.getSystemUiVisibility() & ~View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        }
    }
}
