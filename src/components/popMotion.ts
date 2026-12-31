import { reducedMotion } from './elastic';

/**
 * How menus, popovers, dialogs and sheets come and go, in one place: nothing to do in each of them.
 * A menu or popover (`OnScreen`) grows out of the point that was tapped and goes back into it, as
 * iOS's do; a dialog or sheet (its scrim is `.scrim`: index.css) enters by CSS. React takes a closed
 * one out of the page at once: it is put back for the moment it takes to leave, taking no touches.
 * Transforms and opacity only: the compositor's.
 */
const OUT_MS = 170;
const SHEET_OUT_MS = 240;
const OUT = 'cubic-bezier(0.4, 0, 1, 1)';
const LEAVES = '[data-on-screen], .scrim, .pop-enter';

/** Where the last tap was. */
let tap = { x: 0, y: 0, at: -Infinity };

function ownTransform(el: HTMLElement): string {
  const t = getComputedStyle(el).transform;
  return t === 'none' ? '' : t;
}

function comeIn(el: HTMLElement): void {
  const r = el.getBoundingClientRect();
  if (!r.width) return;
  // Opened by a key or by the app itself: from its middle.
  const tapped = performance.now() - tap.at < 800;
  const near = (v: number, lo: number, size: number) => Math.min(size, Math.max(0, v - lo));
  el.style.transformOrigin = tapped ? `${near(tap.x, r.left, r.width)}px ${near(tap.y, r.top, r.height)}px` : '50% 50%';
  if (reducedMotion()) return void el.animate([{ opacity: 0 }, { opacity: 1 }], 120);
  el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 130, easing: 'ease-out' });
  // Its own transform (a menu centred over its button) stays under the animation's.
  const own = ownTransform(el);
  // Quick, a little past its size and back: a spring, response 0.3 s, damping 0.8.
  el.animate(
    [
      { transform: `${own} scale(0.78)`, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' },
      { transform: `${own} scale(1.012)`, offset: 0.62, easing: 'ease-in-out' },
      { transform: own || 'none' },
    ],
    { duration: 300 }
  );
}

function goOut(el: HTMLElement, parent: Node, before: Node | null): void {
  if (el.dataset.leaving !== undefined || !parent.isConnected || document.visibilityState !== 'visible') return;
  const scrim = el.classList.contains('scrim');
  // Nothing finds it any more: the app's own look-ups, a screen reader, a finger.
  for (const a of ['role', 'aria-label', 'aria-modal', 'data-on-screen', 'data-ui-panel', 'data-viewport-hole', 'data-no-pan']) el.removeAttribute(a);
  el.querySelectorAll('[role="dialog"], [role="alertdialog"]').forEach((x) => x.removeAttribute('role'));
  el.dataset.leaving = '';
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute('inert', '');
  el.style.pointerEvents = 'none';
  el.style.animation = 'none';
  parent.insertBefore(el, before?.parentNode === parent ? before : null);
  // One in the flow would push what took its place.
  if (!/absolute|fixed/.test(getComputedStyle(el).position)) return el.remove();
  const plain = reducedMotion(), ms = scrim && !plain ? SHEET_OUT_MS : OUT_MS;
  const fade = el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: ms, easing: scrim ? 'ease-in' : OUT, fill: 'forwards' });
  if (!plain) {
    const card = scrim ? (el.firstElementChild as HTMLElement | null) : el;
    if (card) card.style.animation = 'none';
    const own = card ? ownTransform(card) : '';
    const up = scrim && window.innerWidth < 640 && getComputedStyle(el).alignItems === 'flex-end';
    card?.animate([{ transform: own || 'none' }, { transform: `${own} ${up ? 'translateY(100%)' : `scale(${scrim ? 0.95 : 0.86})`}` }], { duration: ms, easing: OUT, fill: 'forwards' });
  }
  fade.onfinish = () => el.remove();
}

export function startPopMotion(): void {
  if (!Element.prototype.animate) return;
  window.addEventListener('pointerdown', (e) => (tap = { x: e.clientX, y: e.clientY, at: performance.now() }), { capture: true, passive: true });
  // After React's commit and the layout effects (each menu has found its place), before the paint.
  new MutationObserver((records) => {
    const menus = (list: NodeList) => [...list].filter((n): n is HTMLElement => n instanceof HTMLElement && n.dataset.onScreen !== undefined);
    // One made again in its place (the dock's options, as the dock grows by a tool): it never went.
    const again = new Set<Node>();
    for (const m of records) if (menus(m.removedNodes).length) again.add(m.target);
    for (const t of again) if (!records.some((m) => m.target === t && menus(m.addedNodes).some((n) => n.isConnected))) again.delete(t);
    for (const m of records) {
      for (const n of m.removedNodes) if (n instanceof HTMLElement && !n.isConnected && n.matches(LEAVES) && !again.has(m.target)) goOut(n, m.target, m.nextSibling);
      if (!again.has(m.target)) for (const n of menus(m.addedNodes)) if (n.isConnected) comeIn(n);
    }
  }).observe(document.body, { childList: true, subtree: true });
}
