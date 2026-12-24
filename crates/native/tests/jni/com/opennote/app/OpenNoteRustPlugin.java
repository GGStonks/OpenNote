package com.opennote.app;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

/**
 * Stand-in for the app's plugin of the same name, to call the JNI entry point from a JVM on the PC
 * (run.sh): `info`, and `geometry` on a three-point stroke. Exits 1 when a reply is wrong.
 */
public class OpenNoteRustPlugin {
    private static native byte[] nativeCall(String method, byte[] request);
    static native long liveNew(double[] params);
    static native boolean liveAdd(long h, double x, double y, double force, double t);
    static native double[] liveUpdate(long h);
    static native double[] liveFinished(long h, String penStyle, double width);
    static native void liveFree(long h);
    static native double[] laser(double[] params, double x, double y, boolean on);
    static native boolean eraseBegin(double[] params, boolean partial, boolean hold);
    static native int eraseAdd(double x, double y);
    static native long eraseEnd();
    static native boolean editorConfig(String json);
    static native int editorTouch(int phase, double x, double y, double force, double tMs);
    static native boolean editorKey(String json);
    static native boolean editorUndo();
    static native boolean editorRedo();
    static native boolean storeOpen(String path);
    static native String storeListNotes();
    static native String storeOpenNoteInCanvas(String id, double width, double height, double dpr, boolean darkDesk);
    static native boolean storeSaveActive();

    static byte[] frame(String meta, double[] data) {
        byte[] m = meta.getBytes(StandardCharsets.UTF_8);
        ByteBuffer b = ByteBuffer.allocate(4 + m.length + data.length * 8).order(ByteOrder.LITTLE_ENDIAN);
        b.putInt(m.length).put(m);
        for (double d : data) b.putDouble(d);
        return b.array();
    }

    static String meta(byte[] reply) {
        int n = ByteBuffer.wrap(reply).order(ByteOrder.LITTLE_ENDIAN).getInt();
        return new String(reply, 4, n, StandardCharsets.UTF_8);
    }

    public static void main(String[] args) {
        System.load(args[0]);
        String info = meta(nativeCall("info", frame("{}", new double[0])));
        System.out.println("info: " + info);
        double[] pts = { 10, 10, 0.5, 0, 20, 12, 0.5, 8, 30, 15, 0.5, 16, 40, 19, 0.5, 24 };
        byte[] reply = nativeCall("geometry", frame("{\"strokes\":[{\"tool\":\"pen\",\"penStyle\":\"fountain\",\"width\":2,\"n\":4}]}", pts));
        String geo = meta(reply);
        System.out.println("geometry: " + geo + " (" + reply.length + " bytes)");
        String bad = meta(nativeCall("nope", frame("{}", new double[0])));
        System.out.println("unknown method: " + bad);
        // Native live ink: a 40-sample stroke (identity placement, k = 2), the line in view units.
        long h = liveNew(new double[] { 0, 0, 1, 1, 1, 1, 0, 1000, 0, 0, 2, 2.8, 1 });
        boolean added = h != 0;
        for (int i = 0; i < 40; i++) added &= liveAdd(h, 100 + i * 2.5, 200 + 10 * Math.sin(i / 5.0), 0.3 + 0.01 * i, 1 + i * 0.004);
        double[] line = liveUpdate(h);
        // The finished line at the lift (the page's "f"): x, y, radius per point; none for a style
        // that is not one.
        double[] fin = liveFinished(h, "fountain", 2.8);
        double[] none = liveFinished(h, "crayon", 2.8);
        liveFree(h);
        boolean finOk = fin != null && fin.length > 30 && fin.length % 3 == 0 && fin[0] > 190 && fin[0] < 220 && none == null;
        System.out.println("live finished: " + (fin == null ? "null" : (fin.length / 3) + " points, first x " + fin[0]) + ", unknown style " + (none == null ? "null" : "a line"));
        boolean liveOk = added && line != null && line.length > 30 && (line.length - 1) % 3 == 0 && line[0] >= 1 && line[1] > 190 && line[1] < 220;
        System.out.println("live: " + (line == null ? "null" : ((line.length - 1) / 3) + " points, " + (int) line[0] + " settled, first x " + line[1]));
        // The laser drawn by the overlay: a sample to the page's point (toPoint), mirrored to the cast
        // (no cast here); a short params array is a bad call.
        double[] lp = laser(new double[] { 10, 20, 1000, 500, 2000, 1000 }, 110, 70, true);
        double[] lbad = laser(new double[] { 10, 20, 1000 }, 110, 70, false);
        boolean laserOk = lp != null && lp.length == 2 && lp[0] == 200 && lp[1] == 100 && lbad == null;
        System.out.println("laser: " + (lp == null ? "null" : lp[0] + ", " + lp[1]) + ", bad call " + (lbad == null ? "null" : "a point"));
        // The overlay's eraser: refused with no note held, or on a bad call; taken on one, a sample
        // and its end (nothing there to erase).
        double[] at = { 0, 0, 1000, 500, 2000, 1000, 8, 1 };
        boolean eraseNone = eraseBegin(at, true, true) || eraseAdd(1, 1) != 0 || eraseEnd() != -1;
        nativeCall("documentPage", frame("{\"only\":true,\"page\":{\"id\":\"jni_e\",\"pageNumber\":1,\"strokes\":[],\"latexBlocks\":[]}}", new double[0]));
        boolean eraseOk = !eraseNone && !eraseBegin(new double[] { 1 }, true, true) && eraseBegin(at, true, true) && eraseAdd(1, 1) == 1 && eraseAdd(9, 9) == 1 && eraseEnd() == 2L << 32 && eraseEnd() == -1;
        System.out.println("eraser: " + eraseOk);
        // Pure-Rust SQLite store + native editor + undo/redo over JNI:
        boolean storeOk = storeOpen(":memory:");
        String noteJson = "{\"id\":\"jni_n1\",\"title\":\"JNI Test\",\"createdAt\":1,\"updatedAt\":1,\"paperStyle\":\"blank\",\"paperColor\":\"white\",\"pages\":[{\"id\":\"jni_p1\",\"pageNumber\":0,\"strokes\":[],\"latexBlocks\":[]}],\"sheets\":[{\"id\":\"jni_s1\"}]}";
        String savedMeta = meta(nativeCall("storeSaveNote", frame(noteJson, new double[0])));
        String listJson = storeListNotes();
        String openedMeta = storeOpenNoteInCanvas("jni_n1", 800, 1000, 2.0, false);
        boolean cfgOk = editorConfig("{\"tool\":\"pen\",\"color\":\"#1D1D1F\",\"width\":3.0,\"activePage\":\"jni_p1\"}");
        int d = editorTouch(0, 120, 120, 0.5, 10);
        int u = editorTouch(2, 220, 140, 0.0, 25);
        boolean undoOk = editorUndo();
        boolean redoOk = editorRedo();
        boolean persistedOk = storeSaveActive();
        boolean editorOk = storeOk && savedMeta.contains("\"ok\":true") && listJson.contains("jni_n1")
                && openedMeta.contains("\"ok\":true") && cfgOk && d == 1 && u == 1 && undoOk && redoOk && persistedOk;
        System.out.println("native store+editor+undo JNI: " + editorOk);
        boolean ok = liveOk && finOk && laserOk && eraseOk && editorOk && info.contains("\"geometry\"") && geo.contains("\"strokes\"") && !geo.contains("error") && bad.contains("error");
        System.out.println(ok ? "JNI OK" : "JNI WRONG");
        if (!ok) System.exit(1);
    }
}
