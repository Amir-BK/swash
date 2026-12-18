/**
 * A piece of glass: a polished rim that refracts the picture behind it, a
 * frosted face and a thin edge that catches the light.
 *
 * Only Chromium can run an SVG filter on the backdrop. Elsewhere the rim is left
 * out and the frosted face covers the whole shape.
 */
import { h, uniqueId } from './dom.ts';

const SVG = 'http://www.w3.org/2000/svg';

/** Width of the polished rim in pixels. Keep in step with --sw-bevel. */
export const BEVEL = 6;
/** Depth of glass a ray crosses at the rim; together with the curvature it sets how far the picture shifts. */
const THICKNESS = 22;
const INDEX = 1.5;

export function canRefract(): boolean {
  const brands = (navigator as { userAgentData?: { brands: { brand: string }[] } }).userAgentData?.brands ?? [];
  return brands.some((b) => b.brand === 'Chromium') && CSS.supports('backdrop-filter', 'url(#a) blur(1px)');
}

/** Sideways shift of a vertical ray through a quarter round rim, towards the middle of the glass. */
function shiftAt(distance: number): number {
  if (distance >= BEVEL) return 0;
  const outward = 1 - Math.max(0.02, distance / BEVEL);
  const slope = outward / Math.sqrt(1 - outward * outward);
  const incoming = Math.atan(slope * 0.9);
  const inside = Math.asin(Math.sin(incoming) / INDEX);
  return THICKNESS * Math.tan(incoming - inside);
}
const MAX_SHIFT = shiftAt(0) * 1.02;

type Shift = (x: number, y: number) => [number, number];

/** Draws a shift field into the red and green channel of a small picture. */
function drawField(width: number, height: number, shift: Shift): string {
  const density = 2;
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * density);
  canvas.height = Math.ceil(height * density);
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  const image = context.createImageData(canvas.width, canvas.height);
  for (let j = 0; j < canvas.height; j++) {
    for (let i = 0; i < canvas.width; i++) {
      const [x, y] = shift((i + 0.5) / density, (j + 0.5) / density);
      const at = (j * canvas.width + i) * 4;
      image.data[at] = Math.round(127.5 + (127.5 * x) / MAX_SHIFT);
      image.data[at + 1] = Math.round(127.5 + (127.5 * y) / MAX_SHIFT);
      image.data[at + 2] = 128;
      image.data[at + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

interface Fields { size: number; corners: string[]; sides: string[] }
const fieldCache = new Map<number, Fields>();

/** Four corners and four sides. The sides are one pixel wide and stretch, so resizing the glass needs no new pictures. */
function fieldsFor(radius: number): Fields {
  const cached = fieldCache.get(radius);
  if (cached) return cached;
  const size = Math.ceil(Math.max(radius, BEVEL)) + 1;
  const corner: Shift = (x, y) => {
    if (x < radius && y < radius) {
      const dx = radius - x, dy = radius - y, length = Math.hypot(dx, dy) || 1;
      const shift = shiftAt(Math.max(0, radius - length));
      return [(dx / length) * shift, (dy / length) * shift];
    }
    return x < y ? [shiftAt(x), 0] : [0, shiftAt(y)];
  };
  const fields: Fields = {
    size,
    corners: [
      drawField(size, size, corner),
      drawField(size, size, (x, y) => { const [a, b] = corner(size - x, y); return [-a, b]; }),
      drawField(size, size, (x, y) => { const [a, b] = corner(x, size - y); return [a, -b]; }),
      drawField(size, size, (x, y) => { const [a, b] = corner(size - x, size - y); return [-a, -b]; }),
    ],
    sides: [
      drawField(1, size, (_, y) => [0, shiftAt(y)]),
      drawField(1, size, (_, y) => [0, -shiftAt(size - y)]),
      drawField(size, 1, (x) => [shiftAt(x), 0]),
      drawField(size, 1, (x) => [-shiftAt(size - x), 0]),
    ],
  };
  fieldCache.set(radius, fields);
  return fields;
}

/** SVG filter that bends the backdrop along the rim of a rounded rectangle. */
class Refraction {
  readonly id = uniqueId('refraction');
  private readonly element: SVGFilterElement;
  private readonly images: SVGFEImageElement[];
  private readonly size: number;

  constructor(definitions: SVGSVGElement, radius: number) {
    const fields = fieldsFor(radius);
    this.size = fields.size;
    this.element = document.createElementNS(SVG, 'filter');
    this.element.id = this.id;
    const attributes = { x: '0', y: '0', width: '1', height: '1', primitiveUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' };
    for (const [name, value] of Object.entries(attributes)) this.element.setAttribute(name, value);
    const names = ['c0', 'c1', 'c2', 'c3', 's0', 's1', 's2', 's3'];
    this.element.innerHTML = `<feFlood flood-color="rgb(128,128,128)" result="flat"/>${
      [...fields.corners, ...fields.sides].map((url, i) => `<feImage href="${url}" preserveAspectRatio="none" result="${names[i]}"/>`).join('')
    }<feMerge result="field">${['flat', ...names].map((name) => `<feMergeNode in="${name}"/>`).join('')}</feMerge>
      <feGaussianBlur in="SourceGraphic" stdDeviation="0.6" result="picture"/>
      <feDisplacementMap in="picture" in2="field" scale="${(MAX_SHIFT * 2).toFixed(2)}" xChannelSelector="R" yChannelSelector="G"/>`;
    this.images = [...this.element.querySelectorAll('feImage')];
    definitions.append(this.element);
  }

  resize(width: number, height: number): void {
    const s = this.size;
    const w = Math.max(0.01, width - 2 * s), t = Math.max(0.01, height - 2 * s);
    const boxes = [
      [0, 0, s, s], [width - s, 0, s, s], [0, height - s, s, s], [width - s, height - s, s, s],
      [s, 0, w, s], [s, height - s, w, s], [0, s, s, t], [width - s, s, s, t],
    ];
    boxes.forEach((box, i) => ['x', 'y', 'width', 'height'].forEach((name, k) => this.images[i].setAttribute(name, box[k].toFixed(2))));
  }

  dispose(): void { this.element.remove(); }
}

export interface GlassOptions {
  /** Corner radius in pixels. Half the size makes a circle. */
  radius: number;
  /** Bend the picture along the rim where the browser can do it. */
  refract?: boolean;
  className?: string;
}

export class Glass {
  readonly element: HTMLElement;
  private readonly refraction: Refraction | null = null;

  constructor(definitions: SVGSVGElement, options: GlassOptions) {
    const refract = options.refract !== false && canRefract();
    this.element = h('div', { class: `sw-glass ${options.className ?? ''}`, 'aria-hidden': 'true' },
      refract && h('div', { class: 'sw-glass__rim' }),
      h('div', { class: 'sw-glass__face' }),
      h('div', { class: 'sw-glass__edge' }));
    this.element.style.setProperty('--sw-radius', `${options.radius}px`);
    this.element.classList.toggle('sw-glass--bevel', refract);
    if (refract) {
      this.refraction = new Refraction(definitions, options.radius);
      (this.element.firstElementChild as HTMLElement).style.setProperty('--sw-refraction', `url(#${this.refraction.id})`);
    }
  }

  /** Sets the size in pixels. Glass with a fixed size in CSS only needs this once for the rim. */
  resize(width: number, height: number, apply = true): void {
    if (apply) {
      this.element.style.width = `${width.toFixed(2)}px`;
      this.element.style.height = `${height.toFixed(2)}px`;
    }
    this.refraction?.resize(width, height);
  }

  dispose(): void {
    this.refraction?.dispose();
    this.element.remove();
  }
}

/** Holder of the SVG filters, must live in the same tree as the glass. */
export function createDefinitions(): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'sw-definitions');
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}
