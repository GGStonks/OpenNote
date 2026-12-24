package com.opennote.app;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.text.Editable;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.animation.OvershootInterpolator;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

/**
 * Google Material 3 Expressive Native Chrome + Android IME InputConnection Proxy.
 *
 * Follows `crates/ui` expressive design tokens: tonal surface ladder (zero 1px divider borders),
 * expressive squircles (22dp bars, 16dp/8dp morphing chips with spring overshoot), clean vector
 * icons, and zero WebKit dependencies.
 */
public class OpenNoteNativeChrome extends FrameLayout {

    public interface Listener {
        void onExitNative();
        /** The native editor changed the note (undo, redo, typing). */
        void onNativeEdit();
    }

    private final Listener listener;
    private final LinearLayout topBar;
    private final FrameLayout dockWrap;
    private final TextView titleView;
    private final NativeImeHost imeHost;

    private String activeTool = "pen";
    private String activeColor = "#1D1D1F";

    private static final String[] TOOLS = {"pen", "highlighter", "eraser", "lasso", "shape", "text", "laser"};
    private static final String[] SWATCHES = {"#1D1D1F", "#2563EB", "#D97706", "#DC2626", "#059669"};

    private final ChipButton[] toolButtons = new ChipButton[TOOLS.length];
    private final View[] swatchViews = new View[SWATCHES.length];

    private final boolean isDark;
    private final int colSurfaceLow;
    private final int colSurfaceHigh;
    private final int colTextPrimary;
    private final int colTextMuted;
    private final int colAccent;
    private final int colAccentContainer;

    public OpenNoteNativeChrome(Context ctx, Listener listener) {
        super(ctx);
        this.listener = listener;
        int night = ctx.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        this.isDark = night == Configuration.UI_MODE_NIGHT_YES;

        // Material 3 Expressive Tonal Ladder (matches crates/ui/src/theme/tokens.rs)
        this.colSurfaceLow = Color.parseColor(isDark ? "#171A21" : "#F4F6FA");
        this.colSurfaceHigh = Color.parseColor(isDark ? "#222630" : "#E8ECF4");
        this.colTextPrimary = Color.parseColor(isDark ? "#E2E2E9" : "#1B1B1F");
        this.colTextMuted = Color.parseColor(isDark ? "#9CA3AF" : "#5F6368");
        this.colAccent = Color.parseColor(isDark ? "#93C5FD" : "#2563EB");
        this.colAccentContainer = Color.parseColor(isDark ? "#1E3A8A" : "#DBEAFE");
        if (isDark) this.activeColor = "#E2E2E9";

        setClipToPadding(false);

        // 1. Focusable InputConnection host for hardware & soft IME typing cleanly into Rust `editorKey`
        imeHost = new NativeImeHost(ctx);
        addView(imeHost, new LayoutParams(1, 1));

        // 2. Top-left Expressive Tonal Navigation Pill (Back + Title + Undo / Redo)
        topBar = new LinearLayout(ctx);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(dp(8), dp(6), dp(10), dp(6));
        topBar.setBackground(pillDrawable(colSurfaceLow, dp(22)));
        topBar.setElevation(dp(6));

        ChipButton backBtn = new ChipButton(ctx, IconKind.BACK, colTextPrimary, Color.TRANSPARENT);
        backBtn.setOnClickListener(v -> exitNative());
        topBar.addView(backBtn, new LinearLayout.LayoutParams(dp(40), dp(40)));

        titleView = new TextView(ctx);
        titleView.setText("OpenNote");
        titleView.setTextColor(colTextPrimary);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        titleView.setTypeface(android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL));
        titleView.setPadding(dp(6), 0, dp(12), 0);
        topBar.addView(titleView, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        ChipButton undoBtn = new ChipButton(ctx, IconKind.UNDO, colTextMuted, Color.TRANSPARENT);
        undoBtn.setOnClickListener(v -> {
            OpenNoteRustPlugin.editorUndo();
            listener.onNativeEdit();
        });
        topBar.addView(undoBtn, new LinearLayout.LayoutParams(dp(40), dp(40)));

        ChipButton redoBtn = new ChipButton(ctx, IconKind.REDO, colTextMuted, Color.TRANSPARENT);
        redoBtn.setOnClickListener(v -> {
            OpenNoteRustPlugin.editorRedo();
            listener.onNativeEdit();
        });
        topBar.addView(redoBtn, new LinearLayout.LayoutParams(dp(40), dp(40)));

        LayoutParams topLp = new LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(52), Gravity.TOP | Gravity.START);
        topLp.setMargins(dp(16), dp(14), dp(16), 0);
        addView(topBar, topLp);

        // 3. Bottom Expressive Floating Tonal Dock (64dp height, 22dp squircle, morphing chips)
        dockWrap = new FrameLayout(ctx);
        dockWrap.setBackground(pillDrawable(colSurfaceLow, dp(22)));
        dockWrap.setElevation(dp(8));
        dockWrap.setPadding(dp(10), dp(8), dp(10), dp(8));

        HorizontalScrollView scroller = new HorizontalScrollView(ctx);
        scroller.setHorizontalScrollBarEnabled(false);
        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);

        IconKind[] icons = {
                IconKind.PEN, IconKind.HIGHLIGHTER, IconKind.ERASER,
                IconKind.LASSO, IconKind.SHAPE, IconKind.TEXT, IconKind.LASER
        };
        for (int i = 0; i < TOOLS.length; i++) {
            final int idx = i;
            boolean sel = i == 0;
            ChipButton btn = new ChipButton(
                    ctx,
                    icons[i],
                    sel ? colAccent : colTextMuted,
                    sel ? colAccentContainer : colSurfaceHigh
            );
            btn.setSelectedShape(sel);
            btn.setOnClickListener(v -> selectTool(idx));
            LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(dp(46), dp(46));
            blp.setMarginEnd(dp(6));
            row.addView(btn, blp);
            toolButtons[i] = btn;
        }

        // Tonal spacer gap instead of divider lines (per Material 3 Expressive tokens)
        View gap = new View(ctx);
        row.addView(gap, new LinearLayout.LayoutParams(dp(10), dp(1)));

        for (int i = 0; i < SWATCHES.length; i++) {
            final int sIdx = i;
            String hex = (i == 0 && isDark) ? "#E2E2E9" : SWATCHES[i];
            View sw = new View(ctx);
            sw.setBackground(swatchDrawable(Color.parseColor(hex), i == 0));
            sw.setOnClickListener(v -> selectSwatch(sIdx));
            LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(dp(26), dp(26));
            slp.setMarginEnd(dp(8));
            row.addView(sw, slp);
            swatchViews[i] = sw;
        }

        scroller.addView(row);
        dockWrap.addView(scroller, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        LayoutParams dockLp = new LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(64), Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        dockLp.setMargins(dp(14), 0, dp(14), dp(18));
        addView(dockWrap, dockLp);

        syncConfig();
    }

    public boolean isPointInsideChrome(float rawX, float rawY) {
        return hitView(topBar, rawX, rawY) || hitView(dockWrap, rawX, rawY);
    }

    private boolean hitView(View v, float rx, float ry) {
        if (v == null || v.getVisibility() != VISIBLE) return false;
        int[] loc = new int[2];
        v.getLocationOnScreen(loc);
        return rx >= loc[0] && rx <= loc[0] + v.getWidth() && ry >= loc[1] && ry <= loc[1] + v.getHeight();
    }

    public void setTitleText(String title) {
        titleView.setText(title != null && !title.isEmpty() ? title : "OpenNote");
    }

    private void selectTool(int idx) {
        activeTool = TOOLS[idx];
        for (int i = 0; i < TOOLS.length; i++) {
            boolean sel = (i == idx);
            toolButtons[i].setColors(sel ? colAccent : colTextMuted, sel ? colAccentContainer : colSurfaceHigh);
            toolButtons[i].setSelectedShape(sel);
            if (sel) {
                toolButtons[i].setScaleX(0.86f);
                toolButtons[i].setScaleY(0.86f);
                toolButtons[i].animate().scaleX(1f).scaleY(1f).setDuration(260)
                        .setInterpolator(new OvershootInterpolator(2.2f)).start();
            }
        }
        if ("text".equals(activeTool)) {
            imeHost.requestImeFocus();
        } else {
            imeHost.clearImeFocus();
        }
        syncConfig();
    }

    private void selectSwatch(int idx) {
        activeColor = (idx == 0 && isDark) ? "#E2E2E9" : SWATCHES[idx];
        for (int i = 0; i < SWATCHES.length; i++) {
            String hex = (i == 0 && isDark) ? "#E2E2E9" : SWATCHES[i];
            swatchViews[i].setBackground(swatchDrawable(Color.parseColor(hex), i == idx));
            swatchViews[i].animate().scaleX(i == idx ? 1.15f : 1f).scaleY(i == idx ? 1.15f : 1f).setDuration(180).start();
        }
        syncConfig();
    }

    private void syncConfig() {
        try {
            JSONObject cfg = new JSONObject();
            cfg.put("tool", activeTool);
            cfg.put("color", activeColor);
            cfg.put("width", "highlighter".equals(activeTool) ? 14.0 : 2.4);
            cfg.put("eraserMode", "partial");
            cfg.put("eraserRadius", 14.0);
            OpenNoteRustPlugin.editorConfig(cfg.toString());
        } catch (Throwable ignored) {}
    }

    private void exitNative() {
        imeHost.clearImeFocus();
        OpenNoteRustPlugin.storeSaveActive();
        listener.onExitNative();
    }

    private GradientDrawable pillDrawable(int color, float radius) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(radius);
        return d;
    }

    private GradientDrawable swatchDrawable(int color, boolean selected) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(color);
        if (selected) d.setStroke(dp(2.5f), colAccent);
        return d;
    }

    private int dp(float v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private enum IconKind {
        BACK, UNDO, REDO, PEN, HIGHLIGHTER, ERASER, LASSO, SHAPE, TEXT, LASER
    }

    private class ChipButton extends View {
        private final IconKind kind;
        private int fg;
        private int bg;
        private float cornerDp = 8f;
        private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint strokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);

        ChipButton(Context ctx, IconKind kind, int fg, int bg) {
            super(ctx);
            this.kind = kind;
            this.fg = fg;
            this.bg = bg;
            strokePaint.setStyle(Paint.Style.STROKE);
            strokePaint.setStrokeCap(Paint.Cap.ROUND);
            strokePaint.setStrokeJoin(Paint.Join.ROUND);
            strokePaint.setStrokeWidth(dp(1.8f));
        }

        void setColors(int fg, int bg) {
            this.fg = fg;
            this.bg = bg;
            invalidate();
        }

        void setSelectedShape(boolean selected) {
            this.cornerDp = selected ? 16f : 12f;
            invalidate();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float w = getWidth(), h = getHeight();
            if (bg != Color.TRANSPARENT) {
                fillPaint.setColor(bg);
                float r = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, cornerDp, getResources().getDisplayMetrics());
                canvas.drawRoundRect(0, 0, w, h, r, r, fillPaint);
            }
            strokePaint.setColor(fg);
            float cx = w * 0.5f, cy = h * 0.5f, u = Math.min(w, h) * 0.23f;
            Path p = new Path();
            switch (kind) {
                case BACK:
                    p.moveTo(cx + u * 0.35f, cy - u * 0.8f);
                    p.lineTo(cx - u * 0.45f, cy);
                    p.lineTo(cx + u * 0.35f, cy + u * 0.8f);
                    break;
                case UNDO:
                    p.moveTo(cx - u * 0.8f, cy - u * 0.1f);
                    p.lineTo(cx - u * 0.3f, cy - u * 0.6f);
                    p.moveTo(cx - u * 0.8f, cy - u * 0.1f);
                    p.lineTo(cx - u * 0.3f, cy + u * 0.4f);
                    p.moveTo(cx - u * 0.8f, cy - u * 0.1f);
                    p.lineTo(cx + u * 0.4f, cy - u * 0.1f);
                    p.quadTo(cx + u * 0.9f, cy - u * 0.1f, cx + u * 0.9f, cy + u * 0.6f);
                    break;
                case REDO:
                    p.moveTo(cx + u * 0.8f, cy - u * 0.1f);
                    p.lineTo(cx + u * 0.3f, cy - u * 0.6f);
                    p.moveTo(cx + u * 0.8f, cy - u * 0.1f);
                    p.lineTo(cx + u * 0.3f, cy + u * 0.4f);
                    p.moveTo(cx + u * 0.8f, cy - u * 0.1f);
                    p.lineTo(cx - u * 0.4f, cy - u * 0.1f);
                    p.quadTo(cx - u * 0.9f, cy - u * 0.1f, cx - u * 0.9f, cy + u * 0.6f);
                    break;
                case PEN:
                    p.moveTo(cx - u * 0.7f, cy + u * 0.7f);
                    p.lineTo(cx + u * 0.55f, cy - u * 0.55f);
                    p.lineTo(cx + u * 0.85f, cy - u * 0.25f);
                    p.lineTo(cx - u * 0.4f, cy + u * 0.8f);
                    p.close();
                    break;
                case HIGHLIGHTER:
                    p.moveTo(cx - u * 0.8f, cy + u * 0.8f);
                    p.lineTo(cx - u * 0.2f, cy + u * 0.8f);
                    p.lineTo(cx + u * 0.8f, cy - u * 0.2f);
                    p.lineTo(cx + u * 0.3f, cy - u * 0.7f);
                    p.lineTo(cx - u * 0.7f, cy + u * 0.3f);
                    p.close();
                    break;
                case ERASER:
                    p.addRoundRect(cx - u * 0.7f, cy - u * 0.5f, cx + u * 0.7f, cy + u * 0.5f, u * 0.25f, u * 0.25f, Path.Direction.CW);
                    break;
                case LASSO:
                    p.addOval(cx - u * 0.8f, cy - u * 0.6f, cx + u * 0.8f, cy + u * 0.5f, Path.Direction.CW);
                    p.moveTo(cx + u * 0.1f, cy + u * 0.5f);
                    p.lineTo(cx + u * 0.5f, cy + u * 0.9f);
                    break;
                case SHAPE:
                    p.addRect(cx - u * 0.75f, cy - u * 0.55f, cx + u * 0.25f, cy + u * 0.45f, Path.Direction.CW);
                    p.addCircle(cx + u * 0.35f, cy + u * 0.2f, u * 0.48f, Path.Direction.CW);
                    break;
                case TEXT:
                    p.moveTo(cx - u * 0.65f, cy - u * 0.7f);
                    p.lineTo(cx + u * 0.65f, cy - u * 0.7f);
                    p.moveTo(cx, cy - u * 0.7f);
                    p.lineTo(cx, cy + u * 0.8f);
                    p.moveTo(cx - u * 0.3f, cy + u * 0.8f);
                    p.lineTo(cx + u * 0.3f, cy + u * 0.8f);
                    break;
                case LASER:
                    p.addCircle(cx, cy, u * 0.55f, Path.Direction.CW);
                    p.moveTo(cx - u * 0.9f, cy); p.lineTo(cx + u * 0.9f, cy);
                    p.moveTo(cx, cy - u * 0.9f); p.lineTo(cx, cy + u * 0.9f);
                    break;
            }
            canvas.drawPath(p, strokePaint);
        }
    }

    private class NativeImeHost extends View {
        NativeImeHost(Context ctx) {
            super(ctx);
            setFocusable(true);
            setFocusableInTouchMode(true);
        }

        void requestImeFocus() {
            requestFocus();
            InputMethodManager imm = (InputMethodManager) getContext().getSystemService(Context.INPUT_METHOD_SERVICE);
            if (imm != null) imm.showSoftInput(this, InputMethodManager.SHOW_IMPLICIT);
        }

        void clearImeFocus() {
            clearFocus();
            InputMethodManager imm = (InputMethodManager) getContext().getSystemService(Context.INPUT_METHOD_SERVICE);
            if (imm != null) imm.hideSoftInputFromWindow(getWindowToken(), 0);
        }

        @Override
        public boolean onCheckIsTextEditor() {
            return true;
        }

        @Override
        public InputConnection onCreateInputConnection(EditorInfo outAttrs) {
            outAttrs.inputType = EditorInfo.TYPE_CLASS_TEXT | EditorInfo.TYPE_TEXT_FLAG_MULTI_LINE;
            outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI;
            return new BaseInputConnection(this, false) {
                @Override
                public boolean commitText(CharSequence text, int newCursorPosition) {
                    if (text != null && text.length() > 0) sendKey("insert", text.toString());
                    return true;
                }

                @Override
                public boolean deleteSurroundingText(int beforeLength, int afterLength) {
                    if (beforeLength > 0) sendKey("backspace", true);
                    else if (afterLength > 0) sendKey("delete", true);
                    return true;
                }

                @Override
                public boolean sendKeyEvent(KeyEvent event) {
                    if (event.getAction() == KeyEvent.ACTION_DOWN) {
                        int code = event.getKeyCode();
                        if (code == KeyEvent.KEYCODE_DEL) sendKey("backspace", true);
                        else if (code == KeyEvent.KEYCODE_FORWARD_DEL) sendKey("delete", true);
                        else if (code == KeyEvent.KEYCODE_DPAD_LEFT) sendKey("moveDir", "left");
                        else if (code == KeyEvent.KEYCODE_DPAD_RIGHT) sendKey("moveDir", "right");
                        else if (code == KeyEvent.KEYCODE_DPAD_UP) sendKey("moveDir", "up");
                        else if (code == KeyEvent.KEYCODE_DPAD_DOWN) sendKey("moveDir", "down");
                    }
                    return true;
                }
            };
        }

        private void sendKey(String k, Object v) {
            try {
                JSONObject o = new JSONObject();
                o.put(k, v);
                OpenNoteRustPlugin.editorKey(o.toString());
                listener.onNativeEdit();
            } catch (Throwable ignored) {}
        }
    }
}
