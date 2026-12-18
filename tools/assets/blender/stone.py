"""blender -b -P stone.py -- config.json out_dir

Scan to finished stone: sculpt, dress, retopologise, unwrap, bake. See export.py for the output files.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy
import numpy as np
import bake as bk
import sculpt
import surface
from export import Writer, bake_maps
from kit import *

cfg = json.load(open(args()[0], encoding='utf8'))
out = args()[1]
res = cfg['texture']

reset()
scan = import_scan(cfg['gltf'], cfg['source'].get('object'))
log(cfg['id'], 'scan', len(scan['tris']), 'triangles')
field, base = sculpt.worn_field(scan, cfg)
src = surface.Scan(scan)
high, v0, q0 = sculpt.build_high(cfg, field, base)

# Average texel size of the final texture, used to scale the micro relief.
tri_area = np.linalg.norm(np.cross(v0[q0[:, 1]] - v0[q0[:, 0]], v0[q0[:, 2]] - v0[q0[:, 0]]), axis=1).sum()
cfg['texel'] = float(np.sqrt(tri_area / 0.65) / res)
log('area', round(float(tri_area), 2), 'm2, texel', round(cfg['texel'] * 1000, 2), 'mm')
surface.dress(high, cfg, base, src)

low = bk.decimated(v0, q0, cfg['lod0'])
tris, v = get_tris(low.data), get_verts(low.data)
ctr = v[tris].mean(1)
smooth_n = field.blur(cfg.get('chartBlur', 0.05 * cfg['size'])).gradient_at(ctr)
fn = np.cross(v[tris[:, 1]] - v[tris[:, 0]], v[tris[:, 2]] - v[tris[:, 0]])
fn /= np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-12)
cleft = (base.sample(ctr) < -0.6 * cfg['voxel']) & (np.einsum('ij,ij->i', fn, smooth_n) < 0.72)
lab = bk.charts(low, smooth_n, cfg.get('charts', 8), seed=cfg['seed'], cleft=cleft if cfg.get('joints') else None)
bk.unwrap(low, lab)
rep = bk.uv_report(low)
log('low', len(tris), 'triangles, charts', np.bincount(lab).tolist(), 'uv', rep)

cage = cfg.get('cage', max(0.006 * cfg['size'], 3 * cfg['voxel']))
maps = bake_maps(low, high, res, cfg.get('supersample', 2), cage, cfg.get('aoDistance', 0.3 * cfg['size']))
w = Writer(out)
w.maps(*maps, bk.coverage(low, res))
w.mesh(low)
w.meta(id=cfg['id'], vertices=len(v), triangles=len(tris), texture=res, area=float(tri_area), texel=cfg['texel'], uv=rep)
if cfg.get('keepBlend'):
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out, 'debug.blend'), compress=True)
log('done')
