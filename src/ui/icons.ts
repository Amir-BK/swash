/** Thin-line icons, drawn for this project. Actions use a 24 unit grid, tools a 32 unit grid. */
import { fromMarkup } from './dom.ts';

const ACTIONS = {
  /** Two waves that are two sliders. */
  tune: `<path d="M3.2 8.9c1.5-1.2 2.9-1.4 4.5-.7M12.2 8.9c1.5.9 2.9 1 4.4-.1 1.4-1 2.7-1.1 4.2-.3"/><circle cx="9.9" cy="8.6" r="2.2"/>
    <path d="M3.2 15.2c1.4-.8 2.8-.7 4.2.3 1.5 1.1 2.9 1 4.4.1M16.3 15.8c1.6.7 3 .5 4.5-.7"/><circle cx="14.1" cy="15.4" r="2.2"/>`,
  close: `<path d="M7.2 7.2l9.6 9.6M16.8 7.2l-9.6 9.6"/>`,
  back: `<path d="M14.2 6.2L8.4 12l5.8 5.8"/>`,
  more: `<path d="M7.4 10.2l4.6 4.6 4.6-4.6"/>`,
  photo: `<path d="M8.3 7l1.1-1.7c.3-.5.8-.8 1.4-.8h2.4c.6 0 1.1.3 1.4.8L15.7 7h2.1c1.2 0 2.2 1 2.2 2.2v7.6c0 1.2-1 2.2-2.2 2.2H6.2C5 19 4 18 4 16.8V9.2C4 8 5 7 6.2 7z"/><circle cx="12" cy="12.8" r="3.3"/>`,
  fullscreen: `<path d="M4.6 9V6.2c0-.9.7-1.6 1.6-1.6H9M15 4.6h2.8c.9 0 1.6.7 1.6 1.6V9M19.4 15v2.8c0 .9-.7 1.6-1.6 1.6H15M9 19.4H6.2c-.9 0-1.6-.7-1.6-1.6V15"/>`,
  leaveFullscreen: `<path d="M9.2 4.6v3c0 .9-.7 1.6-1.6 1.6h-3M19.4 9.2h-3c-.9 0-1.6-.7-1.6-1.6v-3M14.8 19.4v-3c0-.9.7-1.6 1.6-1.6h3M4.6 14.8h3c.9 0 1.6.7 1.6 1.6v3"/>`,
  /** A turn back, and the wave that smooths the beach. */
  reset: `<path d="M5.3 8.1A7.7 7.7 0 1 1 4.3 12.5"/><path d="M4.7 4.3l.4 4.1 4.1-.5"/><path d="M8 12.9c1.3-1.1 2.7-1.1 4 0s2.7 1.1 4 0"/>`,
  help: `<circle cx="12" cy="12" r="7.9"/><path d="M9.7 9.9c.1-1.3 1.1-2.1 2.4-2.1s2.3.8 2.3 2c0 1.7-2.3 1.9-2.3 3.7"/><path d="M12.05 16.1v.05" stroke-width="1.9"/>`,
  sound: `<path d="M4.3 10.3v3.4c0 .4.3.7.7.7h2.6l3.7 3.1c.3.3.8.1.8-.4V6.9c0-.5-.5-.7-.8-.4L7.6 9.6H5c-.4 0-.7.3-.7.7z"/><path d="M15 9.5c1.5 1.4 1.5 3.6 0 5M17.5 7.1c2.9 2.8 2.9 7 0 9.8"/>`,
  check: `<path d="M5.6 12.6l4.1 4.1 8.7-9.2"/>`,
  alert: `<circle cx="12" cy="12" r="7.9"/><path d="M12 8v4.7"/><path d="M12 15.9v.05" stroke-width="1.9"/>`,
  reload: `<path d="M18.7 8.1A7.7 7.7 0 1 0 19.7 12.5"/><path d="M19.3 4.3l-.4 4.1-4.1-.5"/>`,
  link: `<path d="M9.4 14.6l5.2-5.2M10.6 7.3l1.7-1.7c1.7-1.7 4.4-1.7 6.1 0s1.7 4.4 0 6.1l-1.7 1.7M13.4 16.7l-1.7 1.7c-1.7 1.7-4.4 1.7-6.1 0s-1.7-4.4 0-6.1l1.7-1.7"/>`,
  hide: `<path d="M4 12.2c2-3.6 4.7-5.4 8-5.4s6 1.8 8 5.4c-2 3.6-4.7 5.4-8 5.4s-6-1.8-8-5.4z"/><path d="M5.5 18.5l13-13"/>`,
  /** Carry on: a rounded triangle. */
  play: `<path d="M8.6 6.6c0-.9 1-1.5 1.8-1l7.9 4.9c.8.5.8 1.6 0 2.1l-7.9 4.9c-.8.5-1.8-.1-1.8-1z"/>`,

  mouseLeft: `<path class="sw-solid" d="M12 3.8v6.4H7V8.8c0-2.8 2.2-5 5-5z"/><rect x="7" y="3.8" width="10" height="16.4" rx="5"/><path d="M7 10.2h10M12 3.8v6.4"/>`,
  mouseRight: `<path class="sw-solid" d="M12 3.8v6.4h5V8.8c0-2.8-2.2-5-5-5z"/><rect x="7" y="3.8" width="10" height="16.4" rx="5"/><path d="M7 10.2h10M12 3.8v6.4"/>`,
  mouseWheel: `<rect x="7" y="3.8" width="10" height="16.4" rx="5"/><rect class="sw-solid" x="11" y="6.7" width="2" height="4.4" rx="1"/>`,
  mouseMove: `<rect x="8.4" y="6.6" width="7.2" height="10.8" rx="3.6"/><path d="M12 6.6v3.6M5.4 9.6L3 12l2.4 2.4M18.6 9.6L21 12l-2.4 2.4"/>`,
  arrowUp: `<path d="M12 18V6.4M7.2 11L12 6.2l4.8 4.8"/>`,
  arrowDown: `<path d="M12 6v11.6M7.2 13l4.8 4.8 4.8-4.8"/>`,
  arrowLeft: `<path d="M18 12H6.4M11 7.2L6.2 12l4.8 4.8"/>`,
  arrowRight: `<path d="M6 12h11.6M13 7.2l4.8 4.8-4.8 4.8"/>`,
  touch: `<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7.4" stroke-dasharray="3 2.81"/>`,
};

const TOOLS = {
  hand: `<path d="M11.3 17.7V8.9a1.85 1.85 0 0 1 3.7 0v6.3M15 14.6V6.7a1.85 1.85 0 0 1 3.7 0v7.9M18.7 15V8.3a1.85 1.85 0 0 1 3.7 0v7.5M22.4 16v-3.7a1.8 1.8 0 0 1 3.6 0v7.3c0 5-3.2 8.3-7.7 8.3-3.6 0-5.7-1.5-7.6-4.4l-4.5-6.9c-.7-1.1-.4-2.2.5-2.7.8-.5 1.8-.3 2.5.5l2.1 2.6"/>`,
  shovel: `<path d="M21.7 10.3l-7.6 7.6"/><path d="M19.6 8.2l4.2 4.2c.3.3.8.3 1.1 0l1.5-1.5c1.5-1.5 1.5-3.8 0-5.3s-3.8-1.5-5.3 0l-1.5 1.5c-.3.3-.3.8 0 1.1z"/><path d="M11.2 15l5.8 5.8c.6.6.6 1.6 0 2.2-3 3-6.8 4.5-11.7 4.3-.3 0-.6-.3-.6-.6-.2-4.9 1.3-8.7 4.3-11.7.6-.6 1.6-.6 2.2 0z"/>`,
  pour: `<path d="M4.3 12.6L17.3 5.1M4.3 12.6c-.5.3-.6.9-.2 1.3l6.9 7.5c.5.5 1.2.6 1.8.3l8-4.6c.6-.4.9-1 .7-1.7L18.3 5.6c-.2-.6-.6-.8-1-.5"/><path d="M6.7 11.2C4.9 5.9 11.4 2.2 14.9 6.5"/><path d="M22.3 14.7v.05M23.9 18.2v.05M21.9 20.3v.05M24.7 22.2v.05M22.7 24v.05" stroke-width="1.9"/><path d="M15.8 28.3c2.2-2.3 5-3 8-1.9 1.6.5 2.9 1.2 4 1.9"/>`,
  stick: `<path d="M24.6 4.6L10.2 21.5c-.7.8-.6 1.8.1 2.4.8.6 1.7.5 2.4-.3l7.5-8.9 4.5.1c1.8 0 1.9-2.5.1-2.6l-2.4-.1 4.7-5.5c.7-.8.6-1.8-.1-2.4s-1.7-.5-2.4.4z"/><path d="M3.8 27.8c2-1.7 3.9-1.7 5.9 0s3.9 1.7 5.9 0 3.9-1.7 5.9 0"/>`,
  ball: `<circle cx="16" cy="16" r="11.2"/><circle cx="12.9" cy="11.3" r="1.7"/><path d="M14.5 10.5c3.8-1.3 7.5-.9 10.9.1M14.3 12.5c4 2.5 6.9 6.3 8.7 10.4M12.8 13c.5 4.8-.3 9.4-2.4 12.8M11.2 11.7c-2.3 1-4.6 1.3-6 1.1M12.5 9.6c-.2-1.7.1-3.1.6-4.4"/>`,
  wall: `<path d="M4.5 24.5V15.8c0-.6.4-1 1-1h1.6v-2.3c0-.6.4-1 1-1h1.8c.6 0 1 .4 1 1v2.3h2.4v-2.3c0-.6.4-1 1-1h1.8c.6 0 1 .4 1 1v2.3h1.6c.6 0 1 .4 1 1v8.7"/><path d="M4.5 19.4h16"/><path d="M23.6 19.4h4.6M26.2 17l2.4 2.4-2.4 2.4"/><path d="M3.8 27.8c2-1.7 3.9-1.7 5.9 0s3.9 1.7 5.9 0 3.9-1.7 5.9 0 3.9-1.7 5.9 0"/>`,
  bucket: `<path d="M8.3 12.6l1.9 12.7c.2 1.2 1.2 2.1 2.4 2.1h6.8c1.2 0 2.2-.9 2.4-2.1l1.9-12.7M7.2 12.6h17.6M8.6 12.4c0-6.6 14.8-6.6 14.8 0"/><path d="M9.9 17.8c1.6-1 3.2-1 4.8 0s3.2 1 4.8 0c.9-.6 1.7-.8 2.5-.6"/>`,
  /** A ball of water over the sea, drops still rising into it. */
  orb: `<circle cx="16" cy="12.2" r="7.9"/><path d="M11.7 10.3c.6-1.6 1.9-2.7 3.6-3.1"/><path d="M16 22.3v.05M13.3 24.4v.05M18.7 24.6v.05" stroke-width="1.9"/><path d="M3.8 27.8c2-1.7 3.9-1.7 5.9 0s3.9 1.7 5.9 0 3.9-1.7 5.9 0 3.9-1.7 5.9 0"/>`,
};

export const ICONS = { ...ACTIONS, ...TOOLS };
export type IconName = keyof typeof ICONS;

export const isIcon = (name: string): name is IconName => name in ICONS;

/** Accepts a name from the set or raw SVG markup. */
export function icon(name: IconName | string, className = 'sw-icon'): SVGSVGElement {
  if (!isIcon(name)) {
    const own = fromMarkup(name.trimStart().startsWith('<svg') ? name : `<svg viewBox="0 0 24 24">${name}</svg>`);
    own.classList.add(className);
    own.setAttribute('aria-hidden', 'true');
    return own;
  }
  const size = name in TOOLS ? 32 : 24;
  return fromMarkup(`<svg class="${className}" viewBox="0 0 ${size} ${size}" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`);
}
