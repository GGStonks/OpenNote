/**
 * App updates from OpenNote's GitHub releases.
 *
 * At start (unless switched off in Settings) the latest release is looked up; when it is newer
 * than the running version the user is asked, and on yes the package for this platform is
 * downloaded in the background:
 *  - Android: the release's .apk, opened in the system installer (OpenNoteUpdatePlugin);
 *  - iOS: the release's .ipa, offered in the share sheet (an app cannot install an app on iOS: the
 *    user opens it in the installer they sideload with), ios-native/OpenNoteShell.m.
 * Downloads go to an update folder of the app's own temporary files, deleted at every start (so
 * once the updated app runs, the package is gone) and, on iOS, as soon as the share sheet closes.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { httpRequest, platformKind } from '../platform';

const REPO = 'GGStonks/OpenNote';

export interface AppRelease {
  version: string;
  tag: string;
  url: string;
  mode: 'ota' | 'package';
  sha256?: string;
  minNative?: string;
  asset: { name: string; url: string; size: number };
}

interface NativeOtaInfo {
  version?: string;
  otaSupported?: boolean;
  otaVersion?: string | null;
}

function nativeBridgeInfo(): NativeOtaInfo {
  return (window as unknown as { OpenNoteNative?: NativeOtaInfo }).OpenNoteNative ?? {};
}

export function otaSupported(): boolean {
  return platformKind() === 'ios' && Boolean(nativeBridgeInfo().otaSupported);
}

export function nativeAppVersion(): string {
  return nativeBridgeInfo().version || __APP_VERSION__;
}

export async function otaStatus(): Promise<{ supported: boolean; nativeVersion: string; otaVersion: string | null }> {
  const info = nativeBridgeInfo();
  if (platformKind() !== 'ios' || !info.otaSupported) {
    return { supported: false, nativeVersion: info.version || __APP_VERSION__, otaVersion: null };
  }
  try {
    const res = await window.webkit!.messageHandlers!.opennote!.postMessage({ cmd: 'otaStatus' });
    return {
      supported: Boolean(res?.supported),
      nativeVersion: typeof res?.nativeVersion === 'string' ? res.nativeVersion : (info.version || __APP_VERSION__),
      otaVersion: typeof res?.otaVersion === 'string' ? res.otaVersion : null,
    };
  } catch {
    return { supported: true, nativeVersion: info.version || __APP_VERSION__, otaVersion: info.otaVersion ?? null };
  }
}

export async function confirmOtaBoot(): Promise<void> {
  if (!otaSupported()) return;
  try {
    await window.webkit!.messageHandlers!.opennote!.postMessage({ cmd: 'otaConfirm' });
  } catch {
    /* ignore */
  }
}

interface UpdatePlugin {
  download(opts: { url: string; fileName: string }): Promise<{ path: string }>;
  install(opts: { path: string }): Promise<void>;
  cleanup(): Promise<void>;
  addListener(event: 'progress', fn: (p: { received: number; total: number }) => void): Promise<{ remove: () => Promise<void> }>;
}

type Target = 'android' | 'ios';

function target(): Target | null {
  if (platformKind() === 'ios') return 'ios';
  if (platformKind() === 'capacitor' && Capacitor.getPlatform() === 'android') return 'android';
  return null;
}

/** The app can update itself (the apps; not the browser). */
export function canUpdate(): boolean {
  return target() !== null;
}

let updatePlugin: UpdatePlugin | null = null;
/**
 * Registered once: every registration makes a new proxy, and events go to the listeners of one.
 * Synchronous on purpose: a Capacitor plugin proxy answers every property, `then` included, so
 * returning it from an async function (or awaiting it) makes the promise wait forever for a
 * native "then" method. That is what kept the update download from ever starting.
 */
function plugin(): UpdatePlugin {
  if (!updatePlugin) updatePlugin = registerPlugin<UpdatePlugin>('OpenNoteUpdate');
  return updatePlugin;
}

/** -1, 0, 1: version a older than, equal to, newer than b ("v2.1.5", "2.1.5"). */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => v.replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

interface OtaManifestJson {
  version?: string;
  minNative?: string;
  webAsset?: string;
  sha256?: string;
  size?: number;
}

/** The latest release, when it is newer than the running app and has a compatible OTA or package. */
export async function findUpdate(current = __APP_VERSION__): Promise<AppRelease | null> {
  const t = target();
  if (!t) return null;
  const res = await httpRequest({
    url: `https://api.github.com/repos/${REPO}/releases/latest`,
    headers: { Accept: 'application/vnd.github+json' },
    timeoutMs: 15000,
  });
  if (res.status !== 200 || !res.data || typeof res.data !== 'object') return null;
  const rel = res.data as { tag_name?: string; html_url?: string; draft?: boolean; prerelease?: boolean; assets?: { name: string; browser_download_url: string; size: number }[] };
  if (!rel.tag_name || rel.draft || rel.prerelease) return null;
  if (compareVersions(rel.tag_name, current) <= 0) return null;
  const assets = rel.assets ?? [];

  if (t === 'ios') {
    const ota = await otaStatus();
    const manifestAsset = ota.supported ? assets.find((a) => a.name.toLowerCase() === 'opennote-ota.json') : undefined;
    if (manifestAsset) {
      try {
        const mRes = await httpRequest({
          url: manifestAsset.browser_download_url,
          headers: { Accept: 'application/json' },
          timeoutMs: 10000,
        });
        const m = (typeof mRes.data === 'string' ? JSON.parse(mRes.data) : mRes.data) as OtaManifestJson | null;
        if (
          mRes.status === 200 &&
          m &&
          typeof m.version === 'string' &&
          typeof m.minNative === 'string' &&
          typeof m.sha256 === 'string' &&
          /^[0-9a-f]{64}$/i.test(m.sha256) &&
          compareVersions(m.version, current) > 0 &&
          compareVersions(ota.nativeVersion, m.minNative) >= 0
        ) {
          const webName = (m.webAsset || 'OpenNote-web.zip').toLowerCase();
          const webAsset = assets.find((a) => a.name.toLowerCase() === webName);
          if (webAsset) {
            return {
              version: m.version.replace(/^v/i, ''),
              tag: rel.tag_name,
              url: rel.html_url ?? `https://github.com/${REPO}/releases`,
              mode: 'ota',
              sha256: m.sha256.toLowerCase(),
              minNative: m.minNative,
              asset: { name: webAsset.name, url: webAsset.browser_download_url, size: webAsset.size || m.size || 0 },
            };
          }
        }
      } catch {
        /* Fall back cleanly to package update check */
      }
    }
  }

  const ext = t === 'android' ? '.apk' : '.ipa';
  const asset = assets.find((a) => a.name.toLowerCase().endsWith(ext));
  if (!asset) return null;
  return {
    version: rel.tag_name.replace(/^v/i, ''),
    tag: rel.tag_name,
    url: rel.html_url ?? `https://github.com/${REPO}/releases`,
    mode: 'package',
    asset: { name: asset.name, url: asset.browser_download_url, size: asset.size },
  };
}

export interface UpdateProgress {
  received: number;
  /** Bytes in all; the release's size when the server does not say (0 if neither is known). */
  total: number;
}

/** Downloads the release's package in the background and returns its path in the update folder. */
export async function downloadUpdate(rel: AppRelease, onProgress: (p: UpdateProgress) => void): Promise<string> {
  const t = target();
  const fileName = `OpenNote-${rel.version}${t === 'android' ? '.apk' : '.ipa'}`;
  const report = (received: number, total: number) => onProgress({ received: Math.max(0, received), total: total > 0 ? total : rel.asset.size || 0 });
  if (t === 'android') {
    const p = plugin();
    const sub = await p.addListener('progress', ({ received, total }) => report(received, total));
    try {
      return (await p.download({ url: rel.asset.url, fileName })).path;
    } finally {
      void sub.remove();
    }
  }
  if (t === 'ios') {
    const w = window as unknown as { __opennoteUpdateProgress?: (r: number, total: number) => void };
    w.__opennoteUpdateProgress = report;
    try {
      if (rel.mode === 'ota') {
        const res = await window.webkit!.messageHandlers!.opennote!.postMessage({
          cmd: 'otaDownload',
          url: rel.asset.url,
          version: rel.version,
          minNative: rel.minNative ?? rel.version,
          sha256: rel.sha256 ?? '',
        });
        if (res?.error) throw new Error(String(res.error));
        return 'ota-staged';
      }
      const res = await window.webkit!.messageHandlers!.opennote!.postMessage({ cmd: 'updateDownload', url: rel.asset.url, fileName });
      if (res?.error) throw new Error(String(res.error));
      return String(res.path);
    } finally {
      delete w.__opennoteUpdateProgress;
    }
  }
  throw new Error('Updates are only available in the app');
}

/**
 * Hands the downloaded package over: Android's installer, or iOS's share sheet (the download is
 * deleted when it closes). Rejects with code 'permission' when Android first needs the user to
 * allow installs from OpenNote (its settings page has been opened).
 */
export async function installUpdate(path: string, rel?: AppRelease): Promise<void> {
  const t = target();
  if (t === 'android') return plugin().install({ path });
  if (t === 'ios') {
    if (rel?.mode === 'ota' || path === 'ota-staged') {
      const res = await window.webkit!.messageHandlers!.opennote!.postMessage({ cmd: 'otaApply' });
      if (res?.error) throw new Error(String(res.error));
      return;
    }
    const res = await window.webkit!.messageHandlers!.opennote!.postMessage({ cmd: 'updateShare', path });
    if (res?.error && res.error !== 'cancelled') throw new Error(String(res.error));
  }
}

/** Deletes the update folder (called at every start). */
export async function cleanupUpdates(): Promise<void> {
  const t = target();
  try {
    if (t === 'android') await plugin().cleanup();
    else if (t === 'ios') await window.webkit!.messageHandlers!.opennote!.postMessage({ cmd: 'updateCleanup' });
  } catch {
    /* nothing to clean */
  }
}
