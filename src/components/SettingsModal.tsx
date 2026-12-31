import React, { useEffect, useRef, useState } from 'react';
import { canUpdate, nativeAppVersion, otaSupported } from '../services/updater';
import { Check, X, Loader2, Wifi, AlertCircle, Download, Upload, FolderDown, Share2 } from 'lucide-react';
import { THEMES, THEME_IDS, applyTheme } from '../theme';
import { penRecorder } from '../ink/penRecorder';
import { shellErases } from '../ink/nativeInk';
import { crashLog } from '../services/crashLog';
import { frameProbe } from '../services/frameProbe';
import { AppSettings, DEFAULT_SERVER, resolveChatUrl } from '../settings';
import { testConnection } from '../services/vlmService';
import { autoDeviceName } from '../services/serverAuth';
import { setVectorInk, vectorInkEnabled } from '../ink/vectorInk';
import { RULER_UNITS, rulerUnit, setRulerUnit } from '../editor/rulerScale';
import { Segmented } from './Segmented';
import { ExportMode, PageRate, exportOffersBoth, hasNativeCanvas, platformKind, setPageRate, shareFile } from '../platform';
import { frameRate } from '../services/frameRate';
import { useBack } from '../services/backStack';
import { rustGetCanvasStats } from '../services/rustCore';
import { GlassButton } from './GlassButton';
import { Switch } from './Switch';
import { GLASS } from './look';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: AppSettings;
  onSave: (s: AppSettings) => void;
  /** Exports the whole library as one .opennote archive. */
  onBackup: (mode?: ExportMode) => void;
  /** Imports a .opennote archive or note. */
  onImport: (file: File) => void;
}

const FIELD = 'w-full h-11 px-3 bg-ui-raised border border-transparent rounded-xl font-mono text-[13px] focus:ring-2 focus:ring-blue-500 focus:outline-none text-gray-800 dark:text-gray-200 select-text';
const LABEL = 'text-[15px] text-gray-900 dark:text-gray-100 block mb-1.5';
const NOTE = 'text-[13px] leading-snug text-gray-500 dark:text-gray-400';
const TITLE = 'text-[17px] leading-snug text-gray-900 dark:text-gray-100';
const BUTTON = `${GLASS} gap-2 h-11 px-4 text-[15px] font-medium`;

/** A titled group of settings: rows in one panel, a line between them. */
const Group: React.FC<{ title: string; note?: React.ReactNode; children: React.ReactNode }> = ({ title, note, children }) => (
  <section>
    <h4 className="px-5 mb-2 text-[17px] font-semibold text-gray-900 dark:text-gray-100">{title}</h4>
    <div className="rounded-[26px] bg-ui-panel divide-y divide-gray-200/70 dark:divide-white/10 overflow-hidden">{children}</div>
    {note && <p className={`${NOTE} px-5 mt-2`}>{note}</p>}
  </section>
);

const Row: React.FC<{ children: React.ReactNode }> = ({ children }) => <div className="px-5 py-3.5">{children}</div>;

const Toggle: React.FC<{ checked: boolean; onChange: (v: boolean) => void; title: string; sub?: string }> = ({ checked, onChange, title, sub }) => (
  <label className="flex items-center justify-between gap-4 px-5 py-3 min-h-[52px] cursor-pointer">
    <span className="min-w-0">
      <span className={`${TITLE} block`}>{title}</span>
      {sub && <span className={`${NOTE} block mt-0.5`}>{sub}</span>}
    </span>
    <Switch checked={checked} onChange={onChange} />
  </label>
);

export const SettingsModal: React.FC<SettingsModalProps> = ({ isOpen, onClose: close, settings, onSave, onBackup, onImport }) => {
  const importRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(settings);
  const [test, setTest] = useState<{ state: 'idle' | 'busy' | 'ok' | 'error'; msg?: string }>({ state: 'idle' });
  const [rec, setRec] = useState({ on: penRecorder.enabled, count: penRecorder.count });
  const [recMsg, setRecMsg] = useState<{ ok: boolean; msg: string } | null>(null);
  const [crash, setCrash] = useState(crashLog.lastCrash);
  const probe = isOpen ? frameProbe.last : null;
  const [pageRate, setPageRateState] = useState<PageRate>(window.OpenNoteNative?.pageRate ?? 'auto');
  const [vectorInk, setVectorInkState] = useState(vectorInkEnabled);
  const [unit, setUnit] = useState(rulerUnit);
  const [crashMsg, setCrashMsg] = useState<{ ok: boolean; msg: string } | null>(null);
  // The native canvas's state in this run (shown under its switch): GPU, frames drawn, or why none.
  const [canvasState, setCanvasState] = useState<string | null>(null);
  useEffect(() => {
    if (!hasNativeCanvas()) return;
    void rustGetCanvasStats().then((st) => {
      if (!st) return setCanvasState('The app\'s Rust library did not answer.');
      const parts = [st.attached ? `Running on ${st.adapter ?? 'the GPU'}, ${st.frames ?? 0} frames drawn` : 'Not running'];
      if (st.error) parts.push(`last error: ${st.error}`);
      setCanvasState(parts.join('; ') + '.');
    });
  }, []);
  useEffect(() => crashLog.subscribe(() => setCrash(crashLog.lastCrash)), []);
  useEffect(() => penRecorder.subscribe(() => setRec({ on: penRecorder.enabled, count: penRecorder.count })), []);

  useEffect(() => {
    if (isOpen) {
      setDraft(settings);
      setTest({ state: 'idle' });
      setRecMsg(null);
    }
  }, [isOpen, settings]);

  useBack(isOpen, close);
  if (!isOpen) return null;
  // The theme is previewed as soon as it is picked; closing without saving puts the saved one back.
  const onClose = () => {
    applyTheme(settings.theme);
    close();
  };
  const set = (patch: Partial<AppSettings>) => setDraft((d) => ({ ...d, ...patch }));

  const runTest = async () => {
    setTest({ state: 'busy' });
    try {
      setTest({ state: 'ok', msg: await testConnection(draft) });
    } catch (err) {
      setTest({ state: 'error', msg: err instanceof Error ? err.message : String(err) });
    }
  };

  const sendRecording = async () => {
    setRecMsg({ ok: true, msg: 'Sending…' });
    try {
      setRecMsg({ ok: true, msg: `Saved on the PC: ${await penRecorder.sendToPc(draft, platformKind())}` });
    } catch (err) {
      setRecMsg({ ok: false, msg: err instanceof Error ? err.message : String(err) });
    }
  };

  const shareRecording = async () => {
    try {
      const data = JSON.stringify(penRecorder.snapshot(platformKind()));
      await shareFile(`pen-recording-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, new Blob([data], { type: 'application/json' }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) setRecMsg({ ok: false, msg });
    }
  };

  return (
    <div className="scrim fixed inset-0 bg-black/40 z-[60] flex items-end sm:items-center justify-center sm:p-4 overscroll-contain" data-no-pan data-viewport-hole>
      <div role="dialog" aria-modal="true" aria-label="Settings" className="bg-ui-app rounded-t-[34px] sm:rounded-[34px] w-full sm:max-w-xl shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden max-h-[calc(100dvh-16px)] flex flex-col">
        <div className="flex-shrink-0 px-4 h-[72px] flex items-center justify-between">
          <GlassButton onClick={onClose} title="Cancel" aria-label="Cancel" className="w-12 h-12">
            <X className="w-[22px] h-[22px]" strokeWidth={2.25} />
          </GlassButton>
          <h3 className="font-semibold text-[17px] text-gray-900 dark:text-gray-100">Settings</h3>
          <GlassButton
            tint
            onClick={() => {
              onSave(draft);
              close();
            }}
            title="Save"
            aria-label="Save"
            className="w-12 h-12"
          >
            <Check className="w-6 h-6" strokeWidth={2.5} />
          </GlassButton>
        </div>

        <div className="px-4 sm:px-5 pt-5 pb-[calc(1.5rem_+_var(--sa-bottom))] space-y-7 overflow-y-auto overscroll-contain">
          <Group title="Appearance" note="Changes the whole interface. Note pages keep the paper colour chosen for them.">
            <div className="p-3 grid grid-cols-3 sm:grid-cols-5 gap-2">
              {THEME_IDS.map((id) => {
                const t = THEMES[id];
                const on = draft.theme === id;
                return (
                  <button
                    key={id}
                    onClick={() => {
                      set({ theme: id });
                      applyTheme(id);
                    }}
                    className={`rounded-2xl p-1.5 border-2 text-left transition ${on ? 'border-blue-500' : 'border-transparent hover:border-gray-300 dark:hover:border-gray-600'}`}
                    title={t.label}
                  >
                    <div className="h-12 rounded-xl overflow-hidden flex ring-1 ring-black/10" style={{ backgroundColor: t.preview[0] }}>
                      <div className="w-1/3 h-full" style={{ backgroundColor: t.preview[1] }} />
                      <div className="flex-1 p-1.5 space-y-1">
                        <div className="h-1.5 rounded-full w-3/4" style={{ backgroundColor: t.preview[2], opacity: 0.8 }} />
                        <div className="h-1.5 rounded-full w-1/2" style={{ backgroundColor: t.preview[2], opacity: 0.35 }} />
                      </div>
                    </div>
                    <div className={`text-xs mt-1.5 text-center ${on ? 'font-semibold text-blue-600 dark:text-blue-400' : 'text-gray-600 dark:text-gray-300'}`}>{t.label}</div>
                  </button>
                );
              })}
            </div>
          </Group>

          <Group title="Pencil & input">
            <Toggle checked={draft.stylusOnly} onChange={(v) => set({ stylusOnly: v })} title="Only the pencil draws" sub="Palm rejection: fingers scroll and zoom instead of drawing" />
            <Toggle checked={draft.holdToSnap} onChange={(v) => set({ holdToSnap: v })} title="Draw and hold to snap shapes" sub="With every tool (pen, highlighter, Draw, eraser, lasso): hold still for a moment at the end of a line and it becomes a clean shape: line, arrow, parabola, circle, ellipse, rectangle, triangle, polygon (nearly regular ones made perfect)" />
            <Toggle checked={draft.pencilDoubleTapEraser} onChange={(v) => set({ pencilDoubleTapEraser: v })} title="Apple Pencil double tap and squeeze" sub="Do what you chose in the iPad's Settings > Apple Pencil: the eraser, the last tool, or a palette at the Pencil's tip" />
            <Toggle checked={draft.fingerTapUndo} onChange={(v) => set({ fingerTapUndo: v })} title="Two-finger tap to undo" sub="Three-finger tap redoes" />
            <Toggle
              checked={vectorInk}
              onChange={(v) => {
                setVectorInkState(v);
                setVectorInk(v);
              }}
              title="Vector ink"
              sub="Finished ink drawn as vectors, sharp at every zoom (off: bitmaps). Applies when a note is opened."
            />
            <div className="px-5 py-3 flex items-center justify-between gap-4">
              <div>
                <div className={TITLE}>Ruler</div>
                <p className={`${NOTE} mt-0.5`}>True to the page: finer marks as you zoom in</p>
              </div>
              <Segmented
                value={unit}
                onChange={(u) => {
                  setUnit(u);
                  setRulerUnit(u);
                }}
                options={RULER_UNITS.map((u) => [u, u] as const)}
                label="Ruler unit"
                className="w-44 flex-shrink-0"
              />
            </div>
          </Group>

          <Group title="Library backup" note={<>A backup is one <code className="font-mono">.opennote</code> archive of every note, folder and tag. Importing adds its notes (notes with the same id are replaced).</>}>
            <div className="px-5 py-3 flex flex-wrap gap-2">
              {/* In the apps, saved or shared as each export (exportOffersBoth). */}
              {exportOffersBoth() ? (
                <>
                  <button onClick={() => onBackup('save')} className={BUTTON}>
                    <FolderDown className="w-4 h-4" /> Save backup to…
                  </button>
                  <button onClick={() => onBackup('share')} className={BUTTON}>
                    <Share2 className="w-4 h-4" /> Share backup
                  </button>
                </>
              ) : (
                <button onClick={() => onBackup()} className={BUTTON}>
                  <Download className="w-4 h-4" /> Backup (export .opennote)
                </button>
              )}
              <button onClick={() => importRef.current?.click()} className={BUTTON}>
                <Upload className="w-4 h-4" /> Import .opennote
              </button>
              <input ref={importRef} type="file" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) onImport(f); e.target.value = ''; }} />
            </div>
          </Group>

          {canUpdate() && (
            <Group title="Updates">
              <Toggle
                checked={draft.checkUpdates}
                onChange={(v) => set({ checkUpdates: v })}
                title="Check for updates at startup"
                sub={
                  otaSupported() && nativeAppVersion() !== __APP_VERSION__
                    ? `Looks for a newer OpenNote release on GitHub (web v${__APP_VERSION__}, native v${nativeAppVersion()})`
                    : `Looks for a newer OpenNote release on GitHub (this is v${__APP_VERSION__})`
                }
              />
              {otaSupported() && (
                <Toggle
                  checked={draft.autoInstallOta}
                  onChange={(v) => set({ autoInstallOta: v })}
                  title="Auto-install compatible web updates"
                  sub="Downloads and SHA-256 verifies UI/editor updates in the background without reinstalling the IPA."
                />
              )}
            </Group>
          )}

          <Group title="Conversion server">
            <Row>
              <label className={LABEL}>Address</label>
              <input className={FIELD} value={draft.vlmEndpoint} onChange={(e) => set({ vlmEndpoint: e.target.value })} placeholder={DEFAULT_SERVER} autoCapitalize="off" autoCorrect="off" />
              <p className={`${NOTE} mt-1.5`}>
                The default, <code className="font-mono break-all">{DEFAULT_SERVER}</code>, works from any device with internet access, no VPN needed. Requests go to <code className="font-mono break-all">{resolveChatUrl(draft.vlmEndpoint)}</code>.
              </p>
            </Row>
            <div className="px-5 py-3 grid grid-cols-2 gap-3">
              <div>
                <label className={LABEL}>Model</label>
                <input className={FIELD} value={draft.modelName} onChange={(e) => set({ modelName: e.target.value })} placeholder="qwen4-35b-a3b" autoCapitalize="off" />
              </div>
              <div>
                <label className={LABEL}>Timeout (s)</label>
                <input className={FIELD} type="number" min={20} max={900} value={draft.vlmTimeoutSec} onChange={(e) => set({ vlmTimeoutSec: Math.max(20, +e.target.value || 180) })} />
              </div>
            </div>
            <Row>
              <label className={LABEL}>API key</label>
              <input
                className={FIELD}
                value={draft.apiKey}
                onChange={(e) => set({ apiKey: e.target.value.trim() })}
                placeholder="Key issued for this device"
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
              />
              <p className={`${NOTE} mt-1.5`}>Each device needs its own key from the server’s owner. Without one, Test connection asks the owner to approve this device.</p>
            </Row>
            <Row>
              <label className={LABEL}>Device name</label>
              <input className={FIELD} value={draft.deviceName} onChange={(e) => set({ deviceName: e.target.value })} placeholder={autoDeviceName()} maxLength={60} />
              <p className={`${NOTE} mt-1.5`}>How the server’s owner sees this device.</p>
            </Row>
            <Row>
              <button onClick={runTest} disabled={test.state === 'busy'} className={BUTTON}>
                {test.state === 'busy' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Wifi className="w-4 h-4" />}
                Test connection
              </button>
              {test.msg && (
                <div className={`text-[13px] mt-3 rounded-xl px-3 py-2 flex gap-2 ${test.state === 'ok' ? 'bg-green-50 text-green-800 dark:bg-green-900/30 dark:text-green-300' : 'bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300'}`}>
                  {test.state === 'ok' ? <Check className="w-4 h-4 flex-shrink-0" /> : <AlertCircle className="w-4 h-4 flex-shrink-0" />}
                  <span className="break-all">{test.msg}</span>
                </div>
              )}
            </Row>
          </Group>

          <Group title="Diagnostics">
            <Toggle
              checked={Boolean(draft.showFps)}
              onChange={(v) => set({ showFps: v })}
              title="Live frame rate"
              sub="Shows a live frames-per-second counter over the app."
            />
            {shellErases() && (
              <Toggle
                checked={Boolean(draft.rustEraser)}
                onChange={(v) => set({ rustEraser: v })}
                title="Fast eraser (experimental)"
                sub="The pen's eraser runs in the app's native code instead of the page. If anything is erased wrongly, undo it, turn this off and send a crash report."
              />
            )}
            <Toggle
              checked={rec.on}
              onChange={(v) => penRecorder.setEnabled(v)}
              title="Record pen strokes"
              sub={`Raw Pencil samples of pen strokes, to tune the ink engine. ${rec.count} stroke${rec.count === 1 ? '' : 's'} recorded (kept until the app closes).`}
            />
            {rec.count > 0 && (
              <div className="px-5 py-3 flex flex-wrap gap-2">
                <button onClick={sendRecording} className={BUTTON}>Send to PC</button>
                <button onClick={shareRecording} className={BUTTON}>Share file</button>
                <button onClick={() => penRecorder.clear()} className={`${BUTTON} !text-red-600 dark:!text-red-400`}>Clear</button>
              </div>
            )}
            {recMsg && <p className={`text-[13px] px-4 py-3 break-all ${recMsg.ok ? 'text-gray-500 dark:text-gray-400' : 'text-red-600 dark:text-red-400'}`}>{recMsg.msg}</p>}
            <Row>
              <div className={TITLE}>Crash report</div>
              <p className={`${NOTE} mt-0.5`}>
                {crash
                  ? `The app ended unexpectedly on ${new Date(crash.lastAt).toLocaleString()} (${crash.reason}). The report holds what it was doing just before, to find the cause.`
                  : 'No unexpected end recorded. The report still holds what the app did recently.'}
              </p>
              <div className="flex flex-wrap gap-2 mt-2.5">
                <button
                  className={BUTTON}
                  onClick={async () => {
                    setCrashMsg({ ok: true, msg: 'Sending…' });
                    try {
                      setCrashMsg({ ok: true, msg: `Saved on the PC: ${await crashLog.sendToPc(draft)}` });
                    } catch (err) {
                      setCrashMsg({ ok: false, msg: err instanceof Error ? err.message : String(err) });
                    }
                  }}
                >
                  Send to PC
                </button>
                <button
                  className={BUTTON}
                  onClick={async () => {
                    try {
                      await shareFile(`opennote-crash-report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, new Blob([JSON.stringify(crashLog.report())], { type: 'application/json' }));
                    } catch (err) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (!/cancel/i.test(msg)) setCrashMsg({ ok: false, msg });
                    }
                  }}
                >
                  Share file
                </button>
                {crash && <button onClick={() => crashLog.clear()} className={`${BUTTON} !text-red-600 dark:!text-red-400`}>Clear</button>}
              </div>
              {crashMsg && <p className={`text-[13px] mt-2 break-all ${crashMsg.ok ? 'text-gray-500 dark:text-gray-400' : 'text-red-600 dark:text-red-400'}`}>{crashMsg.msg}</p>}
            </Row>
            {canvasState && (
              <Row>
                <div className={TITLE}>Native canvas</div>
                <p className={`${NOTE} mt-0.5 break-all`}>{canvasState}</p>
              </Row>
            )}
            <div className="px-5 py-3 flex items-center justify-between gap-4">
              <div>
                <div className={TITLE}>Page frame rate</div>
                <p className={`${NOTE} mt-0.5`}>
                  {`Now ${frameRate.measured ? Math.round(frameRate.hz) + ' fps' : 'not measured yet'}${window.OpenNoteNative?.maxFps ? `, display ${window.OpenNoteNative.maxFps} Hz` : ''}.`}
                  {platformKind() === 'ios' &&
                    ` Automatic uses the display's rate where it is faster than 60 Hz and the page keeps up${window.OpenNoteNative?.unlockFailed ? ' (it did not here: 60 Hz)' : ''}. Applies after restarting the app.`}
                </p>
              </div>
              {platformKind() === 'ios' && (
                <select
                  value={pageRate}
                  onChange={(e) => {
                    const v = e.target.value as PageRate;
                    setPageRateState(v);
                    void setPageRate(v).catch(() => undefined);
                  }}
                  className={`${GLASS} h-11 px-4 text-[15px] font-medium appearance-none`}
                >
                  <option value="auto">Automatic</option>
                  <option value="60">60 Hz</option>
                  <option value="max">Display maximum</option>
                </select>
              )}
            </div>
            <Row>
              <div className={TITLE}>Frame-rate test</div>
              <p className={`${NOTE} mt-0.5`}>
                Measures how fast this device draws the open note, WebGL and canvas drawing (7 s; open a note first). The result goes into the crash report.
                {probe && ` Last: ${Object.entries(probe.phases).map(([k, v]) => `${k} ${v ? v.fps + ' fps' : '–'}`).join(', ')}.`}
              </p>
              <div className="flex flex-wrap gap-2 mt-2.5">
                <button
                  className={BUTTON}
                  onClick={() => {
                    onClose();
                    setTimeout(() => void frameProbe.run(), 500);
                  }}
                >
                  Run test
                </button>
              </div>
            </Row>
          </Group>
        </div>
      </div>
    </div>
  );
};
