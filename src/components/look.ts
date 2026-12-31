/** The classes shared by sheets, alerts and their buttons, so every one of them looks the same. */

/** Behind a sheet: dimmed, never blurred (a full-screen blur is the costliest thing a weak GPU can be asked for). */
export const SCRIM = 'scrim fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center sm:p-4 overscroll-contain';
/** A sheet: up from the bottom on a phone, a centred card elsewhere. Add its width (sm:max-w-…). */
export const SHEET = 'bg-ui-app rounded-t-[34px] sm:rounded-[34px] w-full shadow-2xl dark:ring-1 dark:ring-white/10 overflow-hidden max-h-[calc(100dvh-16px)] flex flex-col text-gray-900 dark:text-gray-100';
/** Rows that belong together, as one inset card. */
export const GROUP = 'rounded-[26px] bg-ui-panel divide-y divide-gray-200/70 dark:divide-white/10 overflow-hidden';

const CAPSULE = 'min-h-[44px] px-5 rounded-full text-[15px] font-semibold flex items-center justify-center gap-2 active:scale-[0.97] transition disabled:opacity-40 disabled:active:scale-100';
export const BTN_PRIMARY = `${CAPSULE} bg-blue-600 hover:bg-blue-700 text-white`;
export const BTN_DESTRUCTIVE = `${CAPSULE} bg-red-600 hover:bg-red-700 text-white`;
export const BTN_SECONDARY = `${CAPSULE} bg-[rgba(120,120,128,0.14)] dark:bg-[rgba(120,120,128,0.28)] text-gray-900 dark:text-gray-100`;

/** A choice in a grid (paper, shapes, line styles): the chosen one tinted and ringed, the rest plain fills. */
export const tile = (on: boolean): string =>
  `rounded-[14px] transition active:scale-95 ${
    on
      ? 'bg-blue-50 text-blue-700 ring-2 ring-inset ring-blue-500 dark:bg-blue-900/30 dark:text-blue-300 dark:ring-blue-400'
      : 'bg-[rgba(118,118,128,0.08)] dark:bg-[rgba(118,118,128,0.18)] text-gray-700 dark:text-gray-300'
  }`;
