/**
 * Coordination between the scroll/zoom viewport and the drawing canvases.
 * The viewport owns touch navigation (pan, pinch); canvases ask it whether a touch belongs to them
 * and are told to cancel an in-progress finger stroke when a second finger turns it into a pinch.
 */
export class GestureBus {
  /** Number of touch pointers currently down on the viewport. */
  touches = 0;
  /** True while the viewport is panning/zooming. */
  navigating = false;
  /** The finger that came down stopped the note gliding: it picks up nothing it landed on. */
  caught = false;
  private dragNow = false;
  private dragListeners = new Set<(dragging: boolean) => void>();
  /** True while a selection or shape handle is being dragged: the page must not scroll. */
  get dragging(): boolean {
    return this.dragNow;
  }
  set dragging(v: boolean) {
    if (v === this.dragNow) return;
    this.dragNow = v;
    this.dragListeners.forEach((fn) => fn(v));
  }

  /** Told when a drag of a selection or shape handle starts and ends (the selection bar hides). */
  onDragging(fn: (dragging: boolean) => void): () => void {
    this.dragListeners.add(fn);
    return () => this.dragListeners.delete(fn);
  }
  /** True while a pen / highlighter / shape / eraser stroke is in progress (autosave waits). */
  inking = false;
  /** Pointer type of the stroke in progress ('pen': fingers touching the glass meanwhile are a palm). */
  inkingWith = '';
  private cancelHandlers = new Set<() => void>();
  private tapHandlers = new Set<(clientX: number, clientY: number) => void>();

  /** Told where one finger tapped the note, before the canvas hears that it lifted. */
  onTap(fn: (clientX: number, clientY: number) => void): () => void {
    this.tapHandlers.add(fn);
    return () => this.tapHandlers.delete(fn);
  }

  tapped(clientX: number, clientY: number): void {
    this.tapHandlers.forEach((fn) => fn(clientX, clientY));
  }
  private dragCancelHandlers = new Set<() => void>();

  onCancel(fn: () => void): () => void {
    this.cancelHandlers.add(fn);
    return () => this.cancelHandlers.delete(fn);
  }

  cancelStrokes(): void {
    this.cancelHandlers.forEach((fn) => fn());
  }

  /** Registers what aborts a selection / handle drag (it goes back to where it started). */
  onDragCancel(fn: () => void): () => void {
    this.dragCancelHandlers.add(fn);
    return () => this.dragCancelHandlers.delete(fn);
  }

  /** Two fingers are down: any drag of a selection or shape handle is abandoned for scrolling. */
  cancelDrags(): void {
    this.dragCancelHandlers.forEach((fn) => fn());
    this.dragging = false;
  }
}
