/** Full screen explanations for the cases in which the beach cannot be shown. */
import type { Text } from '../app/settings.ts';
import { h, uniqueId } from './dom.ts';
import { icon, type IconName } from './icons.ts';
import { STRINGS } from './language.ts';
import type { UiContext } from './types.ts';
import { waterline, wordmark } from './wordmark.ts';

export const TROUBLE_KINDS = ['webgpu-missing', 'adapter-missing', 'feature-missing', 'device-lost', 'crashed', 'failed'] as const;
export type TroubleKind = (typeof TROUBLE_KINDS)[number];

interface Button { label: Text; icon: IconName; run: 'reload' | 'copy' | 'lower' }
interface Case { title: Text; text: Text; steps: Text[]; buttons: Button[] }

const RELOAD: Button = { label: STRINGS.reload, icon: 'reload', run: 'reload' };
const COPY: Button = { label: STRINGS.copyLink, icon: 'link', run: 'copy' };

const CASES: Record<TroubleKind, Case> = {
  'webgpu-missing': {
    title: { de: 'Dieser Browser kann den Strand nicht zeichnen', en: 'This browser cannot draw the beach' },
    text: {
      de: 'Swash berechnet Wasser, Sand und Licht live auf der Grafikkarte. Dafür braucht der Browser WebGPU, und das fehlt hier oder ist abgeschaltet.',
      en: 'Swash computes water, sand and light live on the graphics card. The browser needs WebGPU for that, and it is missing or switched off here.',
    },
    steps: [
      { de: 'Diese Seite in einer aktuellen Version von Chrome oder Edge öffnen, am besten auf einem Computer.', en: 'Open this page in a current version of Chrome or Edge, ideally on a computer.' },
      { de: 'Ist das schon der Fall, den Browser aktualisieren und neu starten.', en: 'If that is what you are using, update the browser and restart it.' },
    ],
    buttons: [COPY],
  },
  'adapter-missing': {
    title: { de: 'Kein Zugriff auf die Grafikkarte', en: 'No access to the graphics card' },
    text: {
      de: 'Der Browser kennt WebGPU, bekommt aber keine Grafikkarte dafür. Meist ist die Grafikbeschleunigung ausgeschaltet oder der Treiber veraltet.',
      en: 'The browser knows WebGPU but gets no graphics card for it. Usually graphics acceleration is turned off or the driver is out of date.',
    },
    steps: [
      { de: 'In den Browser-Einstellungen unter „System“ die Grafikbeschleunigung einschalten und den Browser neu starten.', en: 'In the browser settings, under System, turn on graphics acceleration and restart the browser.' },
      { de: 'Den Treiber der Grafikkarte aktualisieren.', en: 'Update the driver of the graphics card.' },
    ],
    buttons: [RELOAD],
  },
  'feature-missing': {
    title: { de: 'Diese Grafikkarte reicht nicht aus', en: 'This graphics card is not sufficient' },
    text: {
      de: 'Die Simulation braucht eine Funktion, die ältere und sehr kleine Grafikchips nicht haben.',
      en: 'The simulation needs a feature that older and very small graphics chips do not have.',
    },
    steps: [
      { de: 'Hat der Computer zwei Grafikkarten: den Browser in den Grafikeinstellungen von Windows auf „Hohe Leistung“ stellen.', en: 'If the computer has two graphics cards, set the browser to “High performance” in the graphics settings of Windows.' },
      { de: 'Sonst Swash auf einem neueren Computer öffnen.', en: 'Otherwise open Swash on a newer computer.' },
    ],
    buttons: [RELOAD, COPY],
  },
  'device-lost': {
    title: { de: 'Die Verbindung zur Grafikkarte ist abgerissen', en: 'The connection to the graphics card was lost' },
    text: {
      de: 'Das passiert nach einem Neustart des Treibers, nach dem Ruhezustand oder wenn die Karte überlastet ist. Nach dem Neuladen beginnt der Strand von vorn, die Einstellungen bleiben erhalten.',
      en: 'This happens after the driver restarts, after sleep, or when the card is overloaded. After reloading, the beach starts over and your settings are kept.',
    },
    steps: [{ de: 'Kommt es öfter vor, hilft eine niedrigere Qualität.', en: 'If it keeps happening, a lower quality helps.' }],
    buttons: [RELOAD, { label: { de: 'Mit niedriger Qualität laden', en: 'Load with low quality' }, icon: 'tune', run: 'lower' }],
  },
  // The last load never finished (app/loadGuard.ts): this one waits for a click.
  crashed: {
    title: { de: 'Beim letzten Laden ist die Grafik abgestürzt', en: 'The graphics crashed during the last load' },
    text: {
      de: 'Swash ist beim letzten Mal nicht fertig geladen worden. Meist sind dann der Browser oder der Grafiktreiber abgestürzt, oft wegen eines alten Treibers. Damit das nicht gleich wieder passiert, wartet Swash diesmal auf einen Klick.',
      en: 'Swash did not finish loading last time. Usually the browser or the graphics driver crashed, often because of an old driver. So that it does not happen again right away, Swash waits for a click this time.',
    },
    steps: [
      { de: 'Den Treiber der Grafikkarte auf die neueste Version bringen (von NVIDIA, AMD oder Intel) und den Computer neu starten.', en: 'Update the graphics driver to the latest version (from NVIDIA, AMD or Intel) and restart the computer.' },
      { de: 'Dann Swash mit niedriger Qualität laden. Höher stellen lässt sie sich später in den Einstellungen.', en: 'Then load Swash with low quality. It can be raised later in the settings.' },
    ],
    buttons: [
      { label: { de: 'Mit niedriger Qualität laden', en: 'Load with low quality' }, icon: 'tune', run: 'lower' },
      { label: { de: 'Wie zuletzt laden', en: 'Load as last time' }, icon: 'reload', run: 'reload' },
    ],
  },
  failed: {
    title: { de: 'Swash konnte nicht starten', en: 'Swash could not start' },
    text: { de: 'Beim Aufbau des Strandes ist ein Fehler aufgetreten.', en: 'Something went wrong while the beach was being built.' },
    steps: [{ de: 'Neu laden. Bleibt der Fehler, den Browser aktualisieren und neu starten.', en: 'Reload. If the error stays, update the browser and restart it.' }],
    buttons: [RELOAD],
  },
};

const INSECURE: Text = {
  de: 'Die Adresse muss mit https:// beginnen, sonst schaltet der Browser WebGPU ab.',
  en: 'The address has to start with https://, otherwise the browser switches WebGPU off.',
};

/** Finds the fitting explanation for an error of createGpu() or anything else that stopped the start. */
export function troubleFor(error: unknown): TroubleKind {
  const message = error instanceof Error ? error.message : String(error);
  const known = TROUBLE_KINDS.find((kind) => kind === message);
  if (known) return known;
  if (message.endsWith('-missing')) return 'feature-missing';
  if (/device (was |is )?lost/i.test(message)) return 'device-lost';
  return 'failed';
}

export class TroubleScreen {
  readonly element: HTMLElement;

  constructor(private readonly context: UiContext, kind: TroubleKind, detail: string | undefined, private readonly notify: (text: Text) => void) {
    const content = CASES[kind];
    const title = uniqueId('trouble'), text = uniqueId('trouble');
    const steps = (kind === 'webgpu-missing' && !globalThis.isSecureContext ? [INSECURE, ...content.steps] : content.steps).map((step) => context.text(step));
    const buttons = content.buttons.map((button, index) => {
      const element = h('button', { class: `sw-button ${index ? '' : 'sw-button--main'}`, type: 'button' }, icon(button.icon), h('span', {}, context.text(button.label)));
      element.addEventListener('click', () => this.run(button.run), { signal: context.signal });
      return element;
    });
    this.element = h('div', { class: 'sw-trouble', role: 'alertdialog', 'aria-modal': 'true', tabindex: -1, 'aria-labelledby': title, 'aria-describedby': text },
      h('div', { class: 'sw-trouble__page' },
        h('div', { class: 'sw-trouble__mark' }, wordmark(), waterline()),
        h('h1', { class: 'sw-trouble__title', id: title }, context.text(content.title)),
        h('p', { class: 'sw-trouble__text', id: text }, context.text(content.text)),
        steps.length > 1 ? h('ol', { class: 'sw-trouble__steps' }, ...steps.map((step) => h('li', {}, step))) : h('p', { class: 'sw-trouble__steps' }, steps[0]),
        h('div', { class: 'sw-trouble__buttons' }, ...buttons),
        kind === 'failed' && detail && h('code', { class: 'sw-trouble__detail' }, detail.slice(0, 400))));
    // Nothing behind this page works, so the Tab key stays inside.
    this.element.addEventListener('keydown', (event) => {
      if (event.key !== 'Tab') return;
      event.preventDefault();
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(at + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
    }, { signal: context.signal });
  }

  private run(what: Button['run']): void {
    if (what === 'copy') {
      navigator.clipboard?.writeText(location.href).then(() => this.notify(STRINGS.linkCopied), () => { /* no permission: the address bar is right there */ });
      return;
    }
    if (what === 'lower') this.context.settings.set('quality', 'low');
    (this.context.actions.reload ?? (() => location.reload()))();
  }
}
