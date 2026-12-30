import React, { useEffect, useState } from 'react';
import { BTN_PRIMARY, BTN_SECONDARY } from './look';
import { Switch } from './Switch';
import { Check, ChevronDown, ChevronRight, Copy, RefreshCw } from 'lucide-react';
import { mirrorStart, mirrorStatus, mirrorStop, MirrorStatus } from '../services/rustCore';
import { toast } from './Toast';

/** The cast URL's QR code, encoded by Rust (remote_service.rs), drawn with its 4-module quiet zone. */
const CastQr: React.FC<{ qr: NonNullable<MirrorStatus['qr']> }> = ({ qr }) => (
  <svg viewBox={`-4 -4 ${qr.size + 8} ${qr.size + 8}`} className="w-full h-full" shapeRendering="crispEdges" role="img" aria-label="QR code of the cast address">
    <rect x={-4} y={-4} width={qr.size + 8} height={qr.size + 8} fill="#fff" />
    <path d={qr.d} fill="#000" />
  </svg>
);

export const MirrorPopover: React.FC<{
  /** The cast as it is now (every 2 s while this is open, and as it starts and stops). */
  onStatus: (s: MirrorStatus) => void;
  cleanPresentation: boolean;
  onToggleCleanPresentation: (clean: boolean) => void;
}> = ({ onStatus, cleanPresentation, onToggleCleanPresentation }) => {
  const [status, setStatus] = useState<MirrorStatus>({ active: false, clients: 0 });
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showTether, setShowTether] = useState(false);

  const refresh = async () => {
    try {
      const s = await mirrorStatus();
      setStatus(s);
      onStatus(s);
    } catch {
      // offline
    }
  };

  useEffect(() => {
    refresh();
    const interval = setInterval(refresh, 2000);
    return () => clearInterval(interval);
  }, []);

  const handleToggle = async () => {
    setLoading(true);
    try {
      if (status.active) {
        await mirrorStop();
        toast.info('Casting stopped');
      } else {
        await mirrorStart();
      }
      await refresh();
    } catch (err) {
      toast.error(`Could not cast: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  const handleCopy = async () => {
    if (!status.url) return;
    try {
      await navigator.clipboard.writeText(status.url);
      setCopied(true);
      toast.success('Cast address copied');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Could not copy: type the address shown on the PC');
    }
  };
  const loopback = !!status.url && /\/\/127\.0\.0\.1[:/]/.test(status.url);

  const isLive = status.active;
  const port = status.port ?? 38400;
  const hasClients = (status.clients ?? 0) > 0;

  return (
    <div className="flex flex-col gap-4 text-gray-900 dark:text-gray-100 select-none">
      {/* Header with status pill */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <div className="relative flex items-center justify-center">
            <span className={`w-2.5 h-2.5 rounded-full ${!isLive ? 'bg-gray-400' : hasClients ? 'bg-emerald-500' : 'bg-amber-500'}`} />
          </div>
          <div>
            <h4 className="font-semibold text-[17px] leading-tight">
              Cast note to PC
            </h4>
            <span className="text-[13px] text-gray-500 dark:text-gray-400">
              {isLive
                ? hasClients
                  ? `Live, ${status.clients} ${status.clients === 1 ? 'PC' : 'PCs'} watching`
                  : 'Waiting for a PC'
                : 'Off'}
            </span>
          </div>
        </div>

        <button
          onClick={handleToggle}
          disabled={loading}
          className={isLive ? `${BTN_SECONDARY} !text-red-600 dark:!text-red-400` : BTN_PRIMARY}
        >
          {loading && <RefreshCw className="w-4 h-4 animate-spin" strokeWidth={1.75} />}
          {isLive ? 'Stop' : 'Start'}
        </button>
      </div>

      {isLive && (
        <>
          {/* QR Code and PIN card */}
          <div className="flex items-center gap-4 bg-ui-raised p-3 rounded-[20px]">
            {status.qr && !loopback && (
              <div className="w-28 h-28 rounded-lg overflow-hidden flex-shrink-0">
                <CastQr qr={status.qr} />
              </div>
            )}
            <div className="flex-1 min-w-0 flex flex-col justify-center">
              <span className="text-[13px] font-semibold text-gray-500 dark:text-gray-400">PIN</span>
              <span className="text-[28px] leading-tight font-semibold tracking-wider tabular-nums">
                {status.pin ?? '----'}
              </span>
              <span className="text-[13px] leading-snug text-gray-500 dark:text-gray-400 mt-1">
                On the same Wi-Fi, scan the code or open the address below and enter the PIN.
              </span>
            </div>
          </div>
          {loopback && (
            <p className="text-xs rounded-xl px-3 py-2 bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
              This device has no Wi-Fi address right now: join the same Wi-Fi as the PC, then stop and start casting. Over a USB cable, use the steps below.
            </p>
          )}

          {/* Copy URL button */}
          <button
            onClick={handleCopy}
            className="w-full flex items-center justify-between px-4 min-h-[44px] rounded-full bg-ui-raised text-[13px] transition active:scale-[0.98]"
          >
            <span className="truncate flex-1 text-left text-gray-700 dark:text-gray-300 font-mono">
              {status.url?.split('/?')[0]}
            </span>
            <span className="flex items-center gap-1 text-blue-600 dark:text-blue-400 font-semibold ml-2 flex-shrink-0">
              {copied ? <Check className="w-3.5 h-3.5" strokeWidth={1.75} /> : <Copy className="w-3.5 h-3.5" strokeWidth={1.75} />}
              {copied ? 'Copied' : 'Copy'}
            </span>
          </button>
        </>
      )}

      {/* Options */}
      <div className="flex flex-col border-t border-gray-200/60 dark:border-white/10 pt-1 -mb-2 text-[15px]">
        <label className="flex items-center justify-between cursor-pointer gap-3 min-h-[44px]">
          <span>Hide the viewer's controls on the PC</span>
          <Switch checked={cleanPresentation} onChange={onToggleCleanPresentation} />
        </label>

        {/* Collapsible USB Tethering hint */}
        <div>
          <button
            onClick={() => setShowTether(!showTether)}
            className="w-full flex items-center justify-between min-h-[44px] text-left"
          >
            <span>Over a USB cable</span>
            {showTether ? <ChevronDown className="w-4 h-4 text-gray-400" /> : <ChevronRight className="w-4 h-4 text-gray-400" />}
          </button>
          {showTether && (
            <div className="p-3 mb-2 rounded-[14px] bg-ui-raised text-[11px] font-mono leading-relaxed space-y-1">
              <div className="text-gray-500 dark:text-gray-400 font-sans font-semibold">Android (via USB cable):</div>
              <div className="text-blue-600 dark:text-blue-400 select-all">adb forward tcp:{port} tcp:{port}</div>
              <div className="text-gray-500 dark:text-gray-400 font-sans font-semibold mt-1.5">iOS (via USB cable):</div>
              <div className="text-blue-600 dark:text-blue-400 select-all">iproxy {port} {port}</div>
              <div className="text-gray-500 dark:text-gray-400 font-sans mt-1">Then open <b className="select-all">http://localhost:{port}/{status.pin ? `?pin=${status.pin}` : ''}</b> in your browser.</div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
