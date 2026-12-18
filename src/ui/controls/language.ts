/**
 * The language switch: EN and DE side by side, the chosen one lit. It sits in the head of the settings and of the
 * pause menu. Choosing builds the interface again in the other language at once, without reloading the page.
 */
import { h } from '../dom.ts';
import { LANGUAGES, STRINGS } from '../language.ts';
import type { UiContext } from '../types.ts';
import { arrowTarget, keepFocus } from './row.ts';

export function languageSwitch(context: UiContext): HTMLElement {
  const { signal } = context;
  const buttons = LANGUAGES.map((language) => {
    const on = language.id === context.language;
    const button = h('button', {
      class: 'sw-lang__option', type: 'button', role: 'radio', lang: language.id, 'data-language': language.id,
      'aria-checked': String(on), 'aria-label': language.name, title: language.name, tabindex: on ? 0 : -1,
    }, language.short);
    keepFocus(button, signal);
    button.addEventListener('click', () => context.setLanguage(language.id), { signal });
    return button;
  });
  const group = h('div', { class: 'sw-lang', role: 'radiogroup', 'aria-label': context.text(STRINGS.language) }, ...buttons);
  group.addEventListener('keydown', (event) => {
    const at = LANGUAGES.findIndex((language) => language.id === context.language);
    const next = arrowTarget(event, at, LANGUAGES.length);
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    context.setLanguage(LANGUAGES[next].id);
  }, { signal });
  return group;
}
