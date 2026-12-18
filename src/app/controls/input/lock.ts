/**
 * The captured mouse (Pointer Lock), as browser games use it: a click into the picture takes the mouse, which then
 * turns the view by its raw movement without any button held and has no pointer that could leave the window; Escape
 * gives it back, and the browser lets the page take it again only with the next click or key press.
 *
 * Under automation the real lock must never be taken: it would catch the mouse of whoever works at the machine. There
 * playPointerLock() acts the lock out inside the page, through the same interface that the page uses anyway:
 * requestPointerLock() locks at once and sends pointerlockchange, document.pointerLockElement answers, and Escape
 * releases it as the browser does. Mouse moves keep their movementX and movementY.
 */

type LockOptions = { unadjustedMovement?: boolean };
type Requesting = Element & { requestPointerLock(options?: LockOptions): Promise<void> | void };

/** True where the browser has pointer lock at all (not on iOS, for example). */
export function canLock(element: Element): boolean {
  return typeof (element as Partial<Requesting>).requestPointerLock === 'function';
}

/**
 * Asks for the lock; only works during a click or key press, or shortly after one. Raw mouse movement where the
 * browser offers it, without the acceleration of the system, as a game wants it; otherwise plain. Resolves to
 * whether the lock was taken.
 */
export async function requestLock(element: Element): Promise<boolean> {
  if (!canLock(element)) return false;
  if (document.pointerLockElement === element) return true;
  const ask = (options?: LockOptions): Promise<void> => {
    try { return Promise.resolve((element as Requesting).requestPointerLock(options)); } catch (error) { return Promise.reject(error); }
  };
  try {
    await ask({ unadjustedMovement: true });
  } catch (error) {
    // Some systems have no raw movement: plain movement then. Other refusals (too soon after Escape) stay refusals.
    if ((error as DOMException)?.name !== 'NotSupportedError') return false;
    try { await ask(); } catch { return false; }
  }
  return document.pointerLockElement === element || (await changed(element));
}

/** Older browsers return nothing from the request: their answer is the next pointerlockchange or pointerlockerror. */
function changed(element: Element): Promise<boolean> {
  return new Promise((done) => {
    const finish = (ok: boolean): void => {
      document.removeEventListener('pointerlockchange', yes);
      document.removeEventListener('pointerlockerror', no);
      clearTimeout(timer);
      done(ok);
    };
    const yes = (): void => finish(document.pointerLockElement === element);
    const no = (): void => finish(false);
    const timer = setTimeout(() => finish(document.pointerLockElement === element), 400);
    document.addEventListener('pointerlockchange', yes);
    document.addEventListener('pointerlockerror', no);
  });
}

export function releaseLock(): void {
  if (document.pointerLockElement) document.exitPointerLock();
}

let played = false;

/**
 * Replaces the pointer lock of this page by a play of it, see the top of the file. For tests under automation, and
 * with the address flag ?lock=play.
 */
export function playPointerLock(): void {
  if (played) return;
  played = true;
  let locked: Element | null = null;
  const change = (to: Element | null): void => {
    if (to === locked) return;
    locked = to;
    // The browser announces the change in a task of its own.
    setTimeout(() => document.dispatchEvent(new Event('pointerlockchange')), 0);
  };
  Object.defineProperty(Document.prototype, 'pointerLockElement', { configurable: true, get: () => locked });
  Object.defineProperty(Element.prototype, 'requestPointerLock', {
    configurable: true, writable: true,
    value(this: Element): Promise<void> { change(this); return Promise.resolve(); },
  });
  Object.defineProperty(Document.prototype, 'exitPointerLock', { configurable: true, writable: true, value: () => change(null) });
  // The browser keeps Escape for itself while the mouse is captured, and gives the mouse back.
  addEventListener('keydown', (event) => {
    if (event.code !== 'Escape' || !locked) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    change(null);
  }, { capture: true });
}
