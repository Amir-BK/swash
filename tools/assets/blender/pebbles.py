"""blender -b -P pebbles.py -- config.json out_dir

A handful of sea-rolled pebbles that share one texture atlas. Each shape gets a square tile.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy
import numpy as np
import bake as bk
from export import Writer, bake_maps, corner_uvs, to_y_up
from kit import *
from sculpt import normalise
from surface import fleck_field, srgb

cfg = json.load(open(args()[0], encoding='utf8'))
res, cols = cfg['texture'], cfg['columns']
tile = res // cols
reset()
sheets = None
cover = np.zeros((res, res), np.uint8)
parts, pos, idx, uvs = [], [], [], []

for k, p in enumerate(cfg['pebbles']):
    rng = np.random.default_rng(cfg['seed'] * 100 + k)
    size = p['size']
    h = size / 60
    half = np.array([1.0, p['width'], p['flat']]) * size / 2
    r = float(half.max()) * 1.25
    n = int(math.ceil(r / h))
    ax = (np.arange(-n, n + 1) * h).astype(np.float32)
    X, Y, Z = np.meshgrid(ax, ax, ax, indexing='ij')
    P = np.stack([X.ravel(), Y.ravel(), Z.ravel()], 1)
    # Superellipsoid, broken along a few random planes, then rolled smooth.
    e = p.get('square', 2.3)
    q = (np.abs(P / half) ** e).sum(1) ** (1 / e)
    d = (q - 1) * float(half.min())
    for _ in range(p.get('facets', 3)):
        nrm = normalise(rng.normal(size=3))
        reach = float(np.sqrt(((nrm * half) ** 2).sum()))
        d = np.maximum(d, P @ nrm - reach * rng.uniform(0.62, 0.9))
    d += noise(P, 2.2 / size, 2, 0.5, seed=k + 3) * 0.05 * size
    f = Field(d.reshape(X.shape).astype(np.float32), [-n * h] * 3, h).blur(p.get('round', 0.07) * size)
    v, quads = f.to_mesh()
    high = new_mesh_object('high', v, quads)
    md = high.modifiers.new('s', 'SUBSURF')
    md.levels = md.render_levels = 1
    apply_modifiers(high)

    me = high.data
    V, N = get_verts(me), get_vertex_normals(me)
    grain = noise(V, 26 / size, 3, 0.6, seed=k + 20)
    mottle = noise(V, 5 / size, 4, 0.55, seed=k + 30)
    me.vertices.foreach_set('co', (V + N * ((0.0035 * grain + 0.006 * mottle) * size * p.get('rough', 1.0))[:, None]).astype(np.float32).ravel())
    me.update()
    pal = [srgb(c) for c in p['palette']]
    t = smoothstep(-0.35, 0.4, mottle)[:, None]
    col = pal[0] * (1 - t) + pal[1] * t
    if 'band' in p:
        s = np.abs(V @ normalise(rng.normal(size=3)) - 0.08 * size + 0.05 * size * noise(V, 3 / size, 3, 0.5, seed=k + 50))
        a = (1 - smoothstep(0.02 * size, 0.045 * size, s))[:, None] * 0.85
        col = col * (1 - a) + srgb(p['band']) * a
    # Tiny stones have no use for the crisp runtime flecks: they are painted straight into the colour.
    if p.get('flecks'):
        z = fleck_field(V, dict(size=size, seed=k + 60, fleck=dict(length=0.05 * size, cluster=0.4, broad=0.3)))
        edge = np.quantile(z, 1 - p['flecks'])
        a = smoothstep(edge - 0.02, edge + 0.02, z)[:, None] * 0.85
        col = col * (1 - a) + srgb(p.get('fleckColour', '#2b2621')) * a
    col = np.clip(col * np.exp(0.22 * grain)[:, None], 0.012, 0.8)
    m = len(V)
    set_attr(me, 'albedo', np.concatenate([col, np.ones((m, 1))], 1), 'FLOAT_COLOR')
    set_attr(me, 'surf', np.stack([np.clip(p.get('gloss', 0.62) + 0.1 * grain, 0.2, 0.95), np.full(m, 0.5), np.zeros(m)], 1), 'FLOAT_VECTOR')
    set_attr(me, 'fleck', np.full((m, 3), 0.5), 'FLOAT_VECTOR')

    low = bk.decimated(v, quads, cfg['lod0'])
    tris, lv = get_tris(low.data), get_verts(low.data)
    lab = bk.charts(low, f.gradient_at(lv[tris].mean(1)), 2, seed=k, smooth=8)
    bk.unwrap(low, lab, rotations=12, grid=56)
    maps = bake_maps(low, high, tile, 4, 0.03 * size, 0.4 * size, ao_samples=16)
    cov = bk.coverage(low, tile)
    if sheets is None:
        sheets = [np.zeros((res, res, a.shape[2]), np.float32) for a in maps]
    x, y = k % cols, k // cols
    here = (slice(y * tile, (y + 1) * tile), slice(x * tile, (x + 1) * tile))
    for sheet, a in zip(sheets, maps):
        sheet[here] = a
    cover[here] = cov
    uv = (corner_uvs(low) + np.array([x, y], np.float32)) / cols
    parts.append(dict(id=p['id'], firstVertex=sum(len(a) for a in pos), vertices=len(lv), firstTriangle=sum(len(a) for a in idx), triangles=len(tris)))
    pos.append(to_y_up(lv))
    idx.append(tris.astype(np.uint32))
    uvs.append(uv)
    delete_object(high)
    delete_object(low)
    log(p['id'], len(tris), 'triangles')

w = Writer(args()[1])
w.maps(*sheets, cover)
w.array('positions.f32', np.concatenate(pos))
w.array('indices.u32', np.concatenate(idx))
w.array('uvs.f32', np.concatenate(uvs))
w.meta(id=cfg['id'], texture=res, parts=parts)
log('done')
