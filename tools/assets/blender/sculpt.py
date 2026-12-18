"""Turns an angular desert scan into sea-worn granite.

The scan goes through a dense signed distance field. Blurring that field rounds the form the way surf
does, the relief of the scan is added back as a band of small scales, and joints, spalls and pits are
cut as field operations. The result is closed and free of self intersections by construction.
"""
import numpy as np
import bpy
from kit import *


def normalise(v):
    v = np.asarray(v, np.float64)
    return v / np.linalg.norm(v)


def worn_field(scan, cfg):
    """Returns (field, base): the final field and the smooth base form used for depth and orientation."""
    R = rotation(cfg['source'].get('rotate', [0, 0, 0]))
    stretch = np.array(cfg['source'].get('stretch', [1, 1, 1]), np.float64)
    v = (scan['verts'] @ R.T) * stretch
    v -= (v.min(0) + v.max(0)) / 2
    v *= cfg['size'] / np.max(v.max(0) - v.min(0))
    scan['placed'] = v.astype(np.float32)

    w = cfg['wear']
    h = cfg['voxel']
    band = max(w['round'] * 3.0, w['relief'] * 3.0, 6 * h)
    f = Field.from_mesh(v, scan['tris'], h, band)
    log('sdf', f.d.shape, 'band', round(band, 3))

    # Two blurs: the broad one is the new form, the narrow one isolates the relief that is kept.
    base = f.blur(w['round'])
    # Blurring shrinks convex bodies; move the level so that flat and gently curved areas stay in place.
    meso = f.d - f.blur(w['relief']).d
    near = np.abs(base.d) < max(0.6 * w['round'], 5 * h)
    relief = np.where(meso > 0, w.get('hollows', 0.9), w.get('bumps', 0.45)) * meso
    d = base.d + np.where(near, relief, 0)
    base.d = base.d - w.get('grow', 0.0)
    d = d - w.get('grow', 0.0)
    out = f.like(d.astype(np.float32))

    # Work on the voxels close to the surface only.
    reach = max([j['depth'] for j in cfg.get('joints', [])] + [2.2 * p['radius'] for p in cfg.get('pits', [])] + [0.0]) + 0.02
    mask = (base.d < 6 * h) & (base.d > -max(reach, 6 * h))
    P = f.points(mask)
    D = out.d[mask]
    B = base.d[mask]
    log('active voxels', len(P))

    for s in cfg.get('spalls', []):
        # Onion skin sheets: the surface steps down by `height` where a noise field crosses its level.
        n = noise(P, s.get('freq', 0.8) , detail=s.get('detail', 4), rough=0.55, seed=s['seed'])
        if 'dir' in s:
            n = n + (P @ normalise(s['dir'])) * s.get('tilt', 0.6)
        e = s.get('edge', 0.02) * s.get('freq', 0.8) * 2.2
        D = D + s['height'] * smoothstep(-e, e, n - s.get('level', 0.0))

    for j in cfg.get('joints', []):
        n = normalise(j['normal'])
        warp = noise(P, j.get('warpFreq', 0.5), detail=2, rough=0.45, seed=j['seed']) * j.get('warp', 0.15)
        rag = noise(P, 5.0, detail=4, rough=0.6, seed=j['seed'] + 1) * j.get('ragged', 0.02)
        s = P @ n - j['offset'] + warp + rag
        depth = -B
        fade = np.ones(len(P), np.float32)
        if 'along' in j:
            # The joint dies out along its course, between `from` and `to` on the given axis.
            a = P @ normalise(j['along'])
            fade = smoothstep(j['from'], j['to'], a + noise(P, 1.3, 2, 0.5, seed=j['seed'] + 2) * 0.12)
        var = 1.0 + 0.45 * noise(P, 1.7, detail=2, seed=j['seed'] + 3)
        width = j['width'] * 0.5 * np.clip(1.0 - depth / (j['depth'] * np.maximum(fade, 0.02)), 0.0, 1.0) ** 0.6
        width = width * np.clip(var, 0.4, 1.8) * fade
        if j.get('side'):
            D = D + j['side'] * 0.5 * np.tanh(s / 0.05) * fade
        # Lips are broadly rounded by abrasion before the cleft itself is cut.
        lip = j.get('lip', 0.06)
        D = D + j.get('bevel', 0.02) * np.exp(-(s / lip) ** 2) * fade
        D = smax(D, np.where(fade > 0.03, width - np.abs(s), -1e3).astype(np.float32), j.get('soft', 0.02))

    for p in cfg.get('pits', []):
        # Weathering hollows: shallow, irregular and overlapping, so ridges remain between them. The domain is
        # warped by noise, which keeps them from looking drilled.
        rng = np.random.default_rng(p['seed'])
        r0 = p['radius']
        W = P + noise(P, 0.55 / r0, detail=3, rough=0.55, seed=p['seed'] + 7, color=True) * r0 * p.get('warp', 0.9)
        on_surface = np.abs(D) < h
        surf, wsurf = P[on_surface], W[on_surface]
        score = surf @ normalise(p['dir']) + p.get('scatter', 0.2) * cfg['size'] * noise(surf, p.get('freq', 1.5), seed=p['seed'])
        pool = np.flatnonzero(score > np.quantile(score, 1 - p.get('area', 0.25)))
        centres = []
        for _ in range(6000):
            k = pool[rng.integers(len(pool))]
            r = r0 * float(np.clip(rng.lognormal(0, p.get('spread', 0.45)), 0.35, 2.2))
            if all(np.linalg.norm(surf[k] - q) > p.get('gap', 0.62) * (r + t) for q, _, t in centres):
                centres.append((surf[k], wsurf[k], r))
            if len(centres) >= p['count']:
                break
        for c, cw, r in centres:
            near_c = np.linalg.norm(P - c, axis=1) < 3.5 * r
            g = base.gradient_at(c[None])[0]
            rel = W[near_c] - cw
            up = rel @ g
            side2 = np.einsum('ij,ij->i', rel, rel) - up * up
            depth = p.get('deep', 0.5) * rng.uniform(0.7, 1.25)
            # A flattened bowl whose bottom lies `depth * r` under the surface.
            bowl = r - np.sqrt(side2 + ((up - r * 0.25) / (depth + 0.25)) ** 2)
            D[near_c] = smax(D[near_c], bowl.astype(np.float32), p.get('soft', 0.8) * r)

    out.d[mask] = D
    return out, base


def build_high(cfg, field, base):
    """Quad mesh at voxel resolution plus `subdiv` levels, returned as a Blender object."""
    v, q = field.to_mesh()
    log('surface', len(v), 'verts', len(q), 'quads')
    ob = new_mesh_object('high', v, q)
    md = ob.modifiers.new('s', 'SUBSURF')
    md.levels = md.render_levels = cfg.get('subdiv', 2)
    md.use_limit_surface = False
    apply_modifiers(ob)
    log('high', len(ob.data.vertices))
    return ob, v, q
