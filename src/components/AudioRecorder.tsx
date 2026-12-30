import React, { useCallback, useEffect, useRef, useState } from 'react';
import { dialog } from './Dialog';
import { Mic, Square, Play, Pause, Trash2, ListMusic } from 'lucide-react';
import { AudioRecording, newId } from '../types';
import { OnScreen } from './onScreen';
import { deleteRecording, getRecordingBlob, listRecordings, saveRecording } from '../storage/db';
import { useBack } from '../services/backStack';

/**
 * Per-note audio recording (Notability's signature feature, simplified: recordings are stored with
 * the note and can be replayed; ink is not time-synced to the audio).
 */

function pickMime(): string {
  const candidates = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
  for (const m of candidates) if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(m)) return m;
  return '';
}

function fmt(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const AudioRecorder: React.FC<{ noteId: string; onError: (msg: string) => void }> = React.memo(({ noteId, onError }) => {
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [list, setList] = useState<AudioRecording[]>([]);
  const [open, setOpen] = useState(false);
  useBack(open, () => setOpen(false));
  const [playing, setPlaying] = useState<string | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const startedAt = useRef(0);
  const audioEl = useRef<HTMLAudioElement | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(() => {
    listRecordings(noteId).then(setList).catch(() => setList([]));
  }, [noteId]);
  useEffect(refresh, [refresh]);
  // The last recording deleted: the list window closes (it would only show an empty box).
  useEffect(() => {
    if (!list.length) setOpen(false);
  }, [list.length]);

  useEffect(() => {
    if (!recording) return;
    const t = setInterval(() => setElapsed(Date.now() - startedAt.current), 250);
    return () => clearInterval(t);
  }, [recording]);

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', close, true);
    return () => window.removeEventListener('pointerdown', close, true);
  }, [open]);

  useEffect(() => () => {
    recorder.current?.state === 'recording' && recorder.current.stop();
    audioEl.current?.pause();
  }, []);

  const start = async () => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Audio recording is not available in this WebView');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickMime();
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      chunks.current = [];
      rec.ondataavailable = (e) => e.data.size && chunks.current.push(e.data);
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks.current, { type: rec.mimeType || mime || 'audio/webm' });
        const meta: AudioRecording = { id: newId('audio'), noteId, createdAt: startedAt.current, durationMs: Date.now() - startedAt.current, mimeType: blob.type };
        await saveRecording(meta, blob);
        refresh();
      };
      rec.start(1000);
      recorder.current = rec;
      startedAt.current = Date.now();
      setElapsed(0);
      setRecording(true);
    } catch (err) {
      onError(`Microphone: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const stop = () => {
    recorder.current?.stop();
    recorder.current = null;
    setRecording(false);
  };

  const play = async (r: AudioRecording) => {
    if (playing === r.id) {
      audioEl.current?.pause();
      setPlaying(null);
      return;
    }
    const blob = await getRecordingBlob(r.id);
    if (!blob) return;
    audioEl.current?.pause();
    const a = new Audio(URL.createObjectURL(blob));
    a.onended = () => setPlaying(null);
    audioEl.current = a;
    await a.play().catch((e) => onError(String(e)));
    setPlaying(r.id);
  };

  return (
    <div ref={wrapRef} className="relative flex items-center">
      {recording ? (
        <button onClick={stop} className="flex items-center gap-1.5 bg-red-500 text-white px-2.5 h-10 sm:h-9 rounded-xl text-xs font-semibold tabular-nums active:scale-95 transition" title="Stop recording">
          <Square className="w-3 h-3 fill-current" />
          {fmt(elapsed)}
        </button>
      ) : (
        <button onClick={start} className="min-w-[40px] h-10 sm:min-w-[36px] sm:h-9 flex items-center justify-center rounded-xl text-gray-700 dark:text-gray-200 hover:bg-black/5 dark:hover:bg-white/10 active:scale-95 transition" title="Record audio" aria-label="Record audio">
          <Mic className="w-[18px] h-[18px]" />
        </button>
      )}
      {list.length > 0 && (
        <button onClick={() => setOpen(!open)} className="min-w-[40px] h-10 sm:min-w-[36px] sm:h-9 flex items-center justify-center rounded-xl text-gray-700 dark:text-gray-200 hover:bg-black/5 dark:hover:bg-white/10 active:scale-95 transition relative" title="Recordings" aria-label="Recordings">
          <ListMusic className="w-[18px] h-[18px]" />
          <span className="absolute top-1 right-0.5 text-[11px] bg-blue-600 text-white rounded-full px-1">{list.length}</span>
        </button>
      )}
      {open && (
        <OnScreen className="absolute top-11 right-0 z-50 glass-panel rounded-[26px] p-2 w-72 max-h-[calc(100dvh-5rem)] overflow-y-auto">
          {list.map((r) => (
            <div key={r.id} className="flex items-center gap-1 pl-1 text-[15px] text-gray-900 dark:text-gray-100">
              <button onClick={() => play(r)} title={playing === r.id ? 'Pause' : 'Play'}
                aria-label={playing === r.id ? 'Pause' : 'Play'}
                className="w-11 h-11 flex-shrink-0 flex items-center justify-center text-blue-600 dark:text-blue-400">
                {playing === r.id ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5" />}
              </button>
              <div className="flex-1">
                <div>{new Date(r.createdAt).toLocaleString()}</div>
                <div className="text-[13px] tabular-nums text-gray-500 dark:text-gray-400">{fmt(r.durationMs)}</div>
              </div>
              <button
                onClick={async () => {
                  if (!(await dialog.confirm('It cannot be brought back.', 'Delete recording?', { confirmText: 'Delete', destructive: true }))) return;
                  if (playing === r.id) {
                    audioEl.current?.pause();
                    setPlaying(null);
                  }
                  await deleteRecording(r.id);
                  refresh();
                }}
                title="Delete recording"
                aria-label="Delete recording"
                className="w-11 h-11 flex-shrink-0 flex items-center justify-center text-red-600 dark:text-red-400"
              >
                <Trash2 className="w-5 h-5" strokeWidth={1.75} />
              </button>
            </div>
          ))}
        </OnScreen>
      )}
    </div>
  );
});
