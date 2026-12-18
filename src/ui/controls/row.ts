import type { SettingKey } from '../../app/settings.ts';
import type { UiContext } from '../types.ts';

/** One line of the panel, bound to one setting. */
export interface Row {
  readonly key: SettingKey;
  readonly element: HTMLElement;
  /** Brings the display in line with the setting. */
  refresh(): void;
}

export interface RowHost extends UiContext {
  /** A drag began on this row, or ended with null: everything else steps back so the scene is visible. */
  scrub(row: HTMLElement | null): void;
  /** The list is longer than the screen. The wheel then scrolls unless the row has the focus. */
  scrollable(): boolean;
}

/** Clicking with the mouse must not take the keyboard away from the scene; the Tab key still reaches everything. */
export function keepFocus(element: HTMLElement, signal: AbortSignal): void {
  element.addEventListener('mousedown', (event) => event.preventDefault(), { signal });
}

/** Arrow keys inside a group of options, returns the new index or null. */
export function arrowTarget(event: KeyboardEvent, index: number, count: number): number | null {
  switch (event.key) {
    case 'ArrowRight': case 'ArrowDown': return (index + 1) % count;
    case 'ArrowLeft': case 'ArrowUp': return (index - 1 + count) % count;
    case 'Home': return 0;
    case 'End': return count - 1;
    default: return null;
  }
}
