/**
 * Remembers a load while it runs, so that the next visit knows when the last one never finished: the browser or
 * its graphics driver went down in the middle (a driver reset takes the browser's GPU process with it, and with an
 * old driver the whole browser). The next visit then explains that and waits for a click, instead of running into
 * the same crash again; engines do the same with a safe mode after a crash at start-up.
 *
 * A load the visitor leaves (closing the tab, reloading) or that ends with an error on the page does not count:
 * only a page that disappears without pagehide leaves the mark behind.
 */
const KEY = 'swash.loading.v1';

export interface UnfinishedLoad {
  /** When it started, ms since 1970. */
  since: number;
}

/** The load before this page that never finished, if there was one. */
export function unfinishedLoad(): UnfinishedLoad | null {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? 'null') as UnfinishedLoad | null;
    return value && typeof value.since === 'number' ? value : null;
  } catch {
    return null;
  }
}

const leave = (): void => endLoad();

/** Marks the load of this page as under way. */
export function beginLoad(): void {
  try { localStorage.setItem(KEY, JSON.stringify({ since: Date.now() } satisfies UnfinishedLoad)); } catch { /* private mode: no guard */ }
  addEventListener('pagehide', leave);
}

/** The load came to an end, one way or another, with the page still alive. */
export function endLoad(): void {
  removeEventListener('pagehide', leave);
  try { localStorage.removeItem(KEY); } catch { /* nothing stored */ }
}
