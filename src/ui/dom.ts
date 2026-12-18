/** Small helpers to build the interface without a framework. */
type Child = Node | string | null | undefined | false;
type Attributes = Record<string, string | number | boolean | null | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Attributes = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === null || value === undefined || value === false) continue;
    element.setAttribute(name, value === true ? '' : String(value));
  }
  for (const child of children) if (child) element.append(child);
  return element;
}

const parser = document.createElement('template');

/** Parses trusted markup, used for the icons and drawings that ship with the UI. */
export function fromMarkup<T extends Element = SVGSVGElement>(markup: string): T {
  parser.innerHTML = markup.trim();
  return parser.content.firstElementChild!.cloneNode(true) as T;
}

/** Writes only when something changed, so repeated updates cost nothing. */
export function setText(element: Element, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

export function setAttribute(element: Element, name: string, value: string | null): void {
  if (element.getAttribute(name) === value) return;
  if (value === null) element.removeAttribute(name);
  else element.setAttribute(name, value);
}

let serial = 0;
/** Document-wide unique id, needed for ARIA references and SVG filters. */
export const uniqueId = (name: string): string => `sw-${name}-${++serial}`;

export const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (low: number, high: number, x: number): number => {
  const t = clamp((x - low) / (high - low), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Marks a scrolling list whose content goes on above or below, returns whether it scrolls at all. */
export function markOverflow(list: HTMLElement): boolean {
  const rest = list.scrollHeight - list.clientHeight;
  list.classList.toggle('sw-more-above', rest > 1 && list.scrollTop > 2);
  list.classList.toggle('sw-more-below', rest > 1 && list.scrollTop < rest - 2);
  return rest > 1;
}

export const nextFrame = (): Promise<number> => new Promise((done) => requestAnimationFrame(done));
export const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export function safeStorage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}
