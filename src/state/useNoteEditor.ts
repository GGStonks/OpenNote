import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NoteDocument, NotePage } from '../types';
import { saveNote } from '../storage/db';
import { documentHistory, documentMirror, inheritItemKey, NativeApply, setDocumentSource } from '../services/rustCore';

/**
 * Note editing state: immutable document + undo/redo with structural sharing (no JSON deep
 * copies), gesture transactions (a whole drag/erase = one undo step, no history entry or DB write
 * per pointermove) and debounced autosave that is flushed when the app goes to background.
 *
 * Where Rust holds the whole note (the native canvas: services/rustCore.ts), undo and redo are
 * Rust's (docs/native-editor.md S2 step 4): the editor applies the note Rust's answer makes, a few
 * ms later, when it is the editor's own result object for object, else its own (and Rust's copy is
 * sent whole again). Changes made while an answer is awaited wait for it and follow in order. What the
 * native editor does to Rust's copy comes in the same way (`native`): one history, one saved note.
 */

const HISTORY_LIMIT = 200;
const SAVE_DELAY_MS = 700;
/** While the pen is on the page the save waits (copying a long note into IndexedDB takes a frame or more). */
const BUSY_RETRY_MS = 250;
/** ... but never longer than this after the first unsaved change. */
const MAX_SAVE_DELAY_MS = 5000;

export type PageUpdater = (page: NotePage) => NotePage;

/**
 * Asked as a gesture ends, with the document as the editor made it: Rust's result for the gesture
 * when it is the editor's own (null when it is not), undefined when Rust cannot answer.
 */
export type GestureAnswer = (own: NoteDocument) => Promise<NoteDocument | null> | undefined;

/** Asked as a change commits, with the document after it as the editor made it and before it: as GestureAnswer. */
export type CommitAnswer = (own: NoteDocument, before: NoteDocument) => Promise<NoteDocument | null> | undefined;

/** The page-level operations; a stable object, so memoised pages do not re-render on every edit. */
export interface PageOps {
  commitPage: (pageId: string, updater: PageUpdater, answer?: CommitAnswer, after?: () => void) => void;
  beginGesture: () => void;
  previewPage: (pageId: string, updater: PageUpdater) => void;
  endGesture: (answer?: GestureAnswer, after?: () => void) => void;
  /** Ends a gesture leaving no trace: the document goes back to how it was before it began. */
  cancelGesture: () => void;
  silentPage: (pageId: string, updater: PageUpdater) => void;
}

/**
 * What made the latest change of the document: an edit ('commit'), a gesture in progress
 * ('gesture'), undo / redo ('history') or non-undoable bookkeeping ('silent').
 */
export type ChangeKind = 'commit' | 'gesture' | 'history' | 'silent';

export interface NoteEditor {
  doc: NoteDocument;
  ops: PageOps;
  canUndo: boolean;
  canRedo: boolean;
  /** One undoable change. */
  commit: (updater: (d: NoteDocument) => NoteDocument) => void;
  commitPage: (pageId: string, updater: PageUpdater, answer?: CommitAnswer, after?: () => void) => void;
  /** Start of a continuous gesture (drag, erase, scale); changes until endGesture are one undo step. */
  beginGesture: () => void;
  previewPage: (pageId: string, updater: PageUpdater) => void;
  endGesture: (answer?: GestureAnswer, after?: () => void) => void;
  cancelGesture: () => void;
  /** What made the current document (see ChangeKind). */
  lastChange: () => ChangeKind;
  /** Non-undoable bookkeeping (render caches, measured sizes). */
  silentPage: (pageId: string, updater: PageUpdater) => void;
  /** Non-undoable change of the whole document (e.g. the automatic blank page at the end). */
  silent: (updater: (d: NoteDocument) => NoteDocument) => void;
  undo: () => void;
  redo: () => void;
  flush: () => Promise<void>;
}

/**
 * `mapPage` for a snapshot the editor patches (silentPage): each item the updater replaced answers
 * to the key of the one it was made from (Rust's copy names the objects undo puts back by key).
 */
function patchSnapshot(d: NoteDocument, pageId: string, updater: PageUpdater): NoteDocument {
  const next = mapPage(d, pageId, updater);
  if (next === d) return d;
  const before = d.pages.find((p) => p.id === pageId), after = next.pages.find((p) => p.id === pageId);
  if (before && after && before !== after) {
    for (const k of ['strokes', 'latexBlocks', 'textBlocks', 'imageBlocks'] as const) {
      const a = before[k] ?? [], b = after[k] ?? [];
      if (a === b || a.length !== b.length) continue;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && a[i].id === b[i].id) inheritItemKey(b[i], a[i]);
    }
  }
  return next;
}

function mapPage(d: NoteDocument, pageId: string, updater: PageUpdater): NoteDocument {
  let changed = false;
  const pages = d.pages.map((p) => {
    if (p.id !== pageId) return p;
    const np = updater(p);
    if (np !== p) changed = true;
    return np;
  });
  return changed ? { ...d, pages } : d;
}

export function useNoteEditor(initial: NoteDocument, onSaved: (d: NoteDocument) => void, isBusy?: () => boolean): NoteEditor {
  const [doc, setDocState] = useState(initial);
  const docRef = useRef(initial);
  const undoStack = useRef<NoteDocument[]>([]);
  const redoStack = useRef<NoteDocument[]>([]);
  const gestureBase = useRef<NoteDocument | null>(null);
  const [, setHistoryVersion] = useState(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirty = useRef(false);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  /** Saves run one after another, so an older version can never be written after a newer one. */
  const saving = useRef<Promise<void>>(Promise.resolve());
  const dirtySince = useRef(0);
  /** Something the user did is unsaved: silent sizes alone (a formula measured as the note opens) do not make the note newer. */
  const touched = useRef(false);
  const isBusyRef = useRef(isBusy);
  isBusyRef.current = isBusy;
  const changeKind = useRef<ChangeKind>('silent');
  const lastChange = useCallback(() => changeKind.current, []);
  /** An undo / redo awaiting Rust's answer, and the changes made meanwhile (run after it, in order). */
  const awaiting = useRef(false);
  const held = useRef<(() => void)[]>([]);
  const whenFree = useCallback((f: () => void) => {
    if (awaiting.current) held.current.push(f);
    else f();
  }, []);
  const drain = useCallback(() => {
    while (held.current.length && !awaiting.current) held.current.shift()!();
  }, []);

  const flush = useCallback(async () => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const run = saving.current.then(async () => {
      if (!dirty.current) return;
      dirty.current = false;
      const touch = touched.current;
      touched.current = false;
      const snapshot = docRef.current;
      try {
        const saved = await saveNote(snapshot, touch);
        onSavedRef.current(saved);
      } catch (err) {
        dirty.current = true;
        touched.current ||= touch;
        console.error('OpenNote: saving failed', err);
      }
    });
    saving.current = run;
    await run;
  }, []);

  const scheduleSave = useCallback((touch = true) => {
    touched.current ||= touch;
    if (!dirty.current) dirtySince.current = performance.now();
    dirty.current = true;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    const tick = () => {
      saveTimer.current = null;
      if (isBusyRef.current?.() && performance.now() - dirtySince.current < MAX_SAVE_DELAY_MS) {
        saveTimer.current = setTimeout(tick, BUSY_RETRY_MS);
        return;
      }
      void flush();
    };
    saveTimer.current = setTimeout(tick, SAVE_DELAY_MS);
  }, [flush]);

  const setDoc = useCallback((next: NoteDocument) => {
    docRef.current = next;
    setDocState(next);
  }, []);

  const pushUndo = (snapshot: NoteDocument) => {
    undoStack.current.push(snapshot);
    if (undoStack.current.length > HISTORY_LIMIT) undoStack.current.shift();
    redoStack.current = [];
    setHistoryVersion((v) => v + 1);
  };

  const commit = useCallback(
    (updater: (d: NoteDocument) => NoteDocument, answer?: CommitAnswer, after?: () => void) => whenFree(() => {
      const prev = docRef.current;
      const next = updater(prev);
      if (next === prev) return;
      if (!gestureBase.current) pushUndo(prev);
      changeKind.current = gestureBase.current ? 'gesture' : 'commit';
      setDoc(next);
      // The change as Rust made it, when it is the editor's own (a selection's transform:
      // services/rustCore.ts documentTransform): shown at once as the editor made it, then Rust's
      // in its place; Rust's copy hears of it, and changes made meanwhile run, once it answered.
      const pending = answer?.(next, prev);
      const done = (d: NoteDocument) => {
        if (d !== docRef.current) setDoc(d);
        // Rust's copy of the note and its history follow every change (services/rustCore.ts).
        documentMirror('commit', d);
        scheduleSave();
        after?.();
      };
      if (!pending) return done(next);
      awaiting.current = true;
      void pending
        .catch(() => null)
        .then((got) => {
          awaiting.current = false;
          done(got && docRef.current === next ? got : docRef.current);
          drain();
        });
    }),
    [drain, scheduleSave, setDoc, whenFree]
  );

  const commitPage = useCallback(
    (pageId: string, updater: PageUpdater, answer?: CommitAnswer, after?: () => void) => commit((d) => mapPage(d, pageId, updater), answer, after),
    [commit]
  );

  const beginGesture = useCallback(() => whenFree(() => {
    if (gestureBase.current) return;
    gestureBase.current = docRef.current;
    documentMirror('begin');
  }), [whenFree]);

  const previewPage = useCallback(
    (pageId: string, updater: PageUpdater) => whenFree(() => {
      const next = mapPage(docRef.current, pageId, updater);
      if (next === docRef.current) return;
      changeKind.current = 'gesture';
      setDoc(next);
      documentMirror('preview', next);
    }),
    [setDoc, whenFree]
  );

  const endGesture = useCallback((answer?: GestureAnswer, after?: () => void) => whenFree(() => {
    const finish = () => {
      const base = gestureBase.current;
      gestureBase.current = null;
      if (base) documentMirror('end', undefined, base !== docRef.current);
      if (base && base !== docRef.current) {
        pushUndo(base);
        scheduleSave();
      }
    };
    // The gesture's result as Rust made it, when it is the editor's own (an eraser: services/
    // rustCore.ts documentErase): put in place of the editor's before the gesture ends, changes
    // made meanwhile held until then, as for undo / redo.
    const pending = gestureBase.current ? answer?.(docRef.current) : undefined;
    if (!pending) {
      finish();
      after?.();
      return;
    }
    awaiting.current = true;
    void pending
      .catch(() => null)
      .then((got) => {
        awaiting.current = false;
        if (got && got !== docRef.current) {
          changeKind.current = 'gesture';
          setDoc(got);
          documentMirror('preview', got);
        }
        finish();
        after?.();
        drain();
      });
  }), [drain, scheduleSave, setDoc, whenFree]);

  const cancelGesture = useCallback(() => whenFree(() => {
    const base = gestureBase.current;
    gestureBase.current = null;
    if (base && base !== docRef.current) {
      changeKind.current = 'history';
      setDoc(base);
    }
    if (base) documentMirror('cancel', base);
  }), [setDoc, whenFree]);

  const silentPage = useCallback(
    (pageId: string, updater: PageUpdater) => whenFree(() => {
      const next = mapPage(docRef.current, pageId, updater);
      if (next === docRef.current) return;
      // Keep the cache in history snapshots too, so undo does not throw it away.
      const patch = (d: NoteDocument) => patchSnapshot(d, pageId, updater);
      undoStack.current = undoStack.current.map((d) => (d.pages.some((p) => p.id === pageId) ? patch(d) : d));
      if (gestureBase.current) gestureBase.current = patch(gestureBase.current);
      changeKind.current = 'silent';
      setDoc(next);
      documentMirror('silent', next);
      scheduleSave(false);
    }),
    [scheduleSave, setDoc, whenFree]
  );

  const silent = useCallback(
    (updater: (d: NoteDocument) => NoteDocument) => whenFree(() => {
      const next = updater(docRef.current);
      if (next === docRef.current) return;
      changeKind.current = 'silent';
      setDoc(next);
      documentMirror('silentDoc', next);
      scheduleSave();
    }),
    [scheduleSave, setDoc, whenFree]
  );

  /** Applies an undo / redo's result: Rust's when it answers with the editor's own (`own`), else `own`. */
  const history = useCallback(
    (kind: 'undo' | 'redo', own: NoteDocument, before: NoteDocument) => {
      changeKind.current = 'history';
      const apply = (d: NoteDocument) => {
        setDoc(d);
        setHistoryVersion((v) => v + 1);
        scheduleSave();
      };
      const answer = documentHistory(kind, own, before);
      if (!answer) {
        apply(own);
        documentMirror(kind, own, undefined, before);
        return;
      }
      awaiting.current = true;
      void answer.then(
        (got) => {
          awaiting.current = false;
          apply(got ?? own);
          drain();
        },
        () => {
          awaiting.current = false;
          apply(own);
          drain();
        }
      );
    },
    [drain, scheduleSave, setDoc]
  );

  const undo = useCallback(() => whenFree(() => {
    const prev = undoStack.current.pop();
    if (!prev) return;
    const before = docRef.current;
    redoStack.current.push(before);
    history('undo', prev, before);
  }), [history, whenFree]);

  const redo = useCallback(() => whenFree(() => {
    const next = redoStack.current.pop();
    if (!next) return;
    const before = docRef.current;
    undoStack.current.push(before);
    history('redo', next, before);
  }), [history, whenFree]);

  /** A change the native editor made on Rust's copy of the note (NativeApply): Rust has it already. */
  const native = useCallback<NativeApply>((kind, apply) => {
    if (awaiting.current) return false;
    const prev = docRef.current;
    const from = kind === 'undo' ? undoStack.current.pop() : kind === 'redo' ? redoStack.current.pop() : undefined;
    const next = apply(prev, from);
    if (kind === 'undo') redoStack.current.push(prev);
    else if (kind === 'redo') undoStack.current.push(prev);
    else if (next === prev) return true;
    // In a gesture of the page's: under it, so ending or cancelling the gesture keeps it.
    else if (gestureBase.current) gestureBase.current = apply(gestureBase.current);
    else pushUndo(prev);
    changeKind.current = kind === 'commit' ? 'commit' : 'history';
    setDoc(next);
    setHistoryVersion((v) => v + 1);
    scheduleSave();
    return true;
  }, [scheduleSave, setDoc]);

  // Rust's copy of the note reads its fields and pages (sheets) from here when it starts, and hands
  // over here what the native editor does to it.
  useEffect(() => {
    const get = () => docRef.current;
    setDocumentSource(get, native);
    return () => setDocumentSource(null);
  }, [native]);

  // Flush on background / close; flush on unmount.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void flush();
    };
    const onPageHide = () => void flush();
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      void flush();
    };
  }, [flush]);

  const ops = useMemo<PageOps>(
    () => ({ commitPage, beginGesture, previewPage, endGesture, cancelGesture, silentPage }),
    [commitPage, beginGesture, previewPage, endGesture, cancelGesture, silentPage]
  );

  return {
    doc,
    ops,
    canUndo: undoStack.current.length > 0,
    canRedo: redoStack.current.length > 0,
    commit,
    commitPage,
    beginGesture,
    previewPage,
    endGesture,
    cancelGesture,
    lastChange,
    silentPage,
    silent,
    undo,
    redo,
    flush,
  };
}
