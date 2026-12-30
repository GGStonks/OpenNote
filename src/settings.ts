import { isAndroid, platformKind } from './platform';
import { PenStyle, EraserMode } from './types';
import { UiTheme } from './theme';

export interface AppSettings {
  /** Server base URL or full chat-completions URL; normalised by resolveChatUrl(). */
  vlmEndpoint: string;
  modelName: string;
  /** This device's key for the conversion server, issued by its owner (services/serverAuth.ts). */
  apiKey: string;
  /** Name of this device as the server's owner sees it; empty = autoDeviceName(). */
  deviceName: string;
  /** Request timeout. A cold Qwen4 start through the switchboard can take ~30-60 s. */
  vlmTimeoutSec: number;
  stylusOnly: boolean;
  penStyle: PenStyle;
  eraserMode: EraserMode;
  /** Draw-and-hold shape snapping (Notability behaviour). */
  holdToSnap: boolean;
  /** Apple Pencil double-tap toggles pen/eraser. */
  pencilDoubleTapEraser: boolean;
  /** Notability gestures: two-finger tap undoes, three-finger tap redoes. */
  fingerTapUndo: boolean;
  /** Theme of the interface (never of the note pages, see theme.ts). */
  theme: UiTheme;
  /** Auto-adapt default white paper to dark sheet in dark themes. */
  adaptDarkPaper: boolean;
  /** At start, look for a newer release on GitHub and offer to update (services/updater.ts). */
  checkUpdates: boolean;
  /** Automatically download & verify compatible web-bundle OTA updates on iOS in the background. */
  autoInstallOta: boolean;
  /** Developer setting: show live frame rate (FPS) on-screen while using the app. */
  showFps: boolean;
  /** Developer setting: in the native canvas, the pen's eraser is Rust's from its first sample (docs/native-editor.md S3 step 9). */
  rustEraser: boolean;
}

const KEY = 'opennote_settings_v2';

/** The conversion server, reachable from any device with internet access. */
export const DEFAULT_SERVER = 'https://darksoul.tailf66262.ts.net:10000';
/** The default before v2.2.1 (Tailscale only): moved to DEFAULT_SERVER unless it was changed. */
const OLD_DEFAULT_SERVER = 'http://100.77.212.97:9191';

export const DEFAULT_MODEL = 'qwen4-35b-a3b';
/** Previous defaults migrated automatically to Qwen4 unless the user picked another model. */
const LEGACY_MODELS = new Set(['qwen3-vl', 'qwen3.8-flash-next']);

function defaultEndpoint(): string {
  // In the Vite dev server the /v1 path is proxied to 127.0.0.1:9191.
  if (platformKind() === 'web' && location.port === '5173') return '/v1/chat/completions';
  return DEFAULT_SERVER;
}

export function defaultSettings(): AppSettings {
  return {
    vlmEndpoint: defaultEndpoint(),
    modelName: DEFAULT_MODEL,
    apiKey: '',
    deviceName: '',
    vlmTimeoutSec: 180,
    stylusOnly: true,
    penStyle: 'fountain',
    eraserMode: 'stroke',
    holdToSnap: true,
    pencilDoubleTapEraser: true,
    fingerTapUndo: true,
    theme: 'light',
    adaptDarkPaper: true,
    checkUpdates: true,
    autoInstallOta: true,
    showFps: false,
    rustEraser: false,
  };
}

/**
 * "Only the pencil draws" on an Android device where no stylus was ever used: its owner writes with
 * a finger or a passive stylus (a finger to the system), so no tool did anything: no writing,
 * erasing or selecting. Until a stylus touches the screen the fingers draw there ('auto'); the
 * first one puts the setting back (penUsed). 'set': the user chose, or a stylus was seen.
 */
const FINGER_KEY = 'opennote_finger_ink';
const fingerInk = (): string | null => {
  try {
    return localStorage.getItem(FINGER_KEY);
  } catch {
    return 'set';
  }
};
const setFingerInk = (v: 'auto' | 'set'): void => {
  try {
    localStorage.setItem(FINGER_KEY, v);
  } catch {
    /* storage unavailable */
  }
};

/** A stylus touched the screen: whether "only the pencil draws" goes back on. */
export function penUsed(): boolean {
  if (!isAndroid()) return false;
  const was = fingerInk();
  if (was !== 'set') setFingerInk('set');
  return was === 'auto';
}

export function loadSettings(): AppSettings {
  const s = storedSettings();
  if (!isAndroid()) return s;
  // Off already: the user's own choice, as it is on by default.
  if (!fingerInk()) setFingerInk(s.stylusOnly ? 'auto' : 'set');
  return fingerInk() === 'auto' ? { ...s, stylusOnly: false } : s;
}

function storedSettings(): AppSettings {
  const defaults = defaultSettings();
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const s: AppSettings = { ...defaults, ...JSON.parse(raw) };
      if (typeof s.showFps !== 'boolean') s.showFps = false;
      if (typeof s.adaptDarkPaper !== 'boolean') s.adaptDarkPaper = true;
      if (typeof s.autoInstallOta !== 'boolean') s.autoInstallOta = true;
      // The old placeholder key; the server now issues real ones.
      if (s.apiKey === 'sk-dummy') s.apiKey = '';
      if (s.vlmEndpoint.trim().replace(/\/+$/, '') === OLD_DEFAULT_SERVER) s.vlmEndpoint = DEFAULT_SERVER;
      if (LEGACY_MODELS.has(s.modelName.trim())) s.modelName = DEFAULT_MODEL;
      return s;
    }
    // Migrate the single v1.0 setting.
    const stylus = localStorage.getItem('opennote_stylus_only');
    if (stylus !== null) defaults.stylusOnly = stylus === 'true';
  } catch {
    /* storage unavailable */
  }
  return defaults;
}

export function saveSettings(s: AppSettings): void {
  if (s.stylusOnly && fingerInk() === 'auto') setFingerInk('set');
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}

/**
 * Accepts "host:port", "http://host:port", ".../v1", or a full ".../v1/chat/completions" URL
 * and returns the chat-completions URL. Relative URLs only work in the dev server (proxy).
 */
export function resolveChatUrl(endpoint: string): string {
  let e = endpoint.trim();
  if (!e) e = defaultEndpoint();
  if (e.startsWith('/')) {
    if (platformKind() !== 'web') e = DEFAULT_SERVER + e;
    else return e.includes('/chat/completions') ? e : e.replace(/\/+$/, '') + '/v1/chat/completions';
  }
  if (!/^https?:\/\//i.test(e)) e = 'http://' + e;
  e = e.replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(e)) return e;
  if (/\/v1$/.test(e)) return e + '/chat/completions';
  return e + '/v1/chat/completions';
}

export function resolveModelsUrl(endpoint: string): string {
  return resolveChatUrl(endpoint).replace(/\/chat\/completions$/, '/models');
}
