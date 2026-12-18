/**
 * Import this first in a page that uses three/addons. Vite bundles dependencies ahead of time, finds add-ons that only
 * lab pages import too late, and bundles again while the page is loading: the add-ons then extend the classes of a second
 * three.js. Its client would reload the page, but tools/shot.mjs runs without HMR, so the page does it itself.
 * Not needed with `optimizeDeps: { exclude: ['three'] }` in vite.config.ts.
 */
import { Node } from 'three/webgpu';
import BloomNode from 'three/addons/tsl/display/BloomNode.js';
import TAAUNode from 'three/addons/tsl/display/TAAUNode.js';
import TRAANode from 'three/addons/tsl/display/TRAANode.js';

const counter = 'three.reloads';
const reloads = Number(sessionStorage.getItem(counter) ?? 0);
if ([BloomNode, TAAUNode, TRAANode].every((c) => c.prototype instanceof Node)) sessionStorage.removeItem(counter);
else if (reloads >= 5) console.error('two copies of three.js are loaded, see docs/notes/three-cookbook.md');
else {
  sessionStorage.setItem(counter, String(reloads + 1));
  await new Promise((r) => setTimeout(r, 300)); // every add-on may start another round of bundling
  location.reload();
  await new Promise(() => {}); // nothing of this page may run any more
}
