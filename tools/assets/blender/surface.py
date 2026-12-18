"""Surface stage: micro relief and colour on the dense mesh."""
import numpy as np
from kit import *
from sculpt import normalise

LUM = np.array([0.2126, 0.7152, 0.0722], np.float32)


def edges_of(faces):
    k = faces.shape[1]
    e = np.concatenate([faces[:, [i, (i + 1) % k]] for i in range(k)])
    e.sort(axis=1)
    return np.unique(e, axis=0)


def smooth_on_mesh(n, edges, val, iterations):
    """Laplacian smoothing of per vertex values over the mesh graph. Seam free by construction."""
    deg = np.bincount(edges.ravel(), minlength=n).astype(np.float32)
    val = np.asarray(val, np.float32).reshape(n, -1).copy()
    for _ in range(iterations):
        acc = np.empty_like(val)
        for c in range(val.shape[1]):
            acc[:, c] = np.bincount(edges[:, 0], val[edges[:, 1], c], n) + np.bincount(edges[:, 1], val[edges[:, 0], c], n)
        val = 0.4 * val + 0.6 * acc / np.maximum(deg, 1)[:, None]
    return val


class Scan:
    """The placed scan as a lookup source for colour, roughness and micro height."""

    def __init__(self, scan, lowpass_iterations=160):
        self.v, self.t, self.uv = scan['placed'], scan['tris'], scan['uv']
        self.diff = load_image(scan['images']['diff'], True)
        arm = scan['images'].get('arm') or scan['images'].get('rough')
        self.arm = load_image(arm, False) if arm else None
        nor = load_image(scan['images']['nor_gl'], False)
        # Average size of a source texel on the placed scan, in metres.
        a, b, c = self.v[self.t[:, 0]], self.v[self.t[:, 1]], self.v[self.t[:, 2]]
        area = 0.5 * np.linalg.norm(np.cross(b - a, c - a), axis=1).sum()
        ua, ub, uc = self.uv[:, 0], self.uv[:, 1], self.uv[:, 2]
        uva = 0.5 * np.abs((ub[:, 0] - ua[:, 0]) * (uc[:, 1] - ua[:, 1]) - (ub[:, 1] - ua[:, 1]) * (uc[:, 0] - ua[:, 0])).sum()
        self.area = area
        self.texel = float(np.sqrt(area / max(uva, 1e-9)) / nor.shape[0])
        self.height = height_from_normal_map(nor, 48 * nor.shape[0] / 2048) * self.texel

        # Low frequency colour per vertex, from a blurred copy of the image to avoid aliasing.
        k = max(1, self.diff.shape[0] // 512)
        s = self.diff.shape[0] // k * k
        small = self.diff[:s, :s].reshape(s // k, k, s // k, k, 3).mean((1, 3))
        col = np.zeros((len(self.v), 3), np.float32)
        cnt = np.zeros(len(self.v), np.float32)
        for i in range(3):
            smp = sample_image(small, self.uv[:, i])
            for ch in range(3):
                col[:, ch] += np.bincount(self.t[:, i], smp[:, ch], len(self.v))
            cnt += np.bincount(self.t[:, i], minlength=len(self.v))
        col /= np.maximum(cnt, 1)[:, None]
        self.low = smooth_on_mesh(len(self.v), edges_of(self.t), col, lowpass_iterations)
        ob = new_mesh_object('scan_src', self.v, self.t)
        set_attr(ob.data, 'low', self.low, 'FLOAT_VECTOR')
        uv3 = np.concatenate([self.uv.reshape(-1, 2), np.zeros((len(self.uv) * 3, 1), np.float32)], axis=1)
        set_attr(ob.data, 'uv3', uv3, 'FLOAT_VECTOR', 'CORNER')
        self.ob = ob

    def lookup(self, pts, dirs, reach):
        r = project_on_mesh(pts, dirs, reach, self.ob, {'uv': ('uv3', 'FLOAT_VECTOR'), 'low': ('low', 'FLOAT_VECTOR')})
        uv = r['uv'][:, :2]
        return dict(
            colour=sample_image(self.diff, uv), low=np.maximum(r['low'], 1e-3),
            rough=sample_image(self.arm, uv)[:, 1] if self.arm is not None else np.full(len(pts), 0.8, np.float32),
            height=sample_image(self.height, uv))


def srgb(hexcol):
    c = np.array([int(hexcol[i:i + 2], 16) / 255 for i in (1, 3, 5)], np.float32)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4).astype(np.float32)


def gaussian_rank(x):
    """Monotone remap to a standard normal distribution, so that a threshold means the same coverage on every stone."""
    from statistics import NormalDist
    q = np.linspace(0.0005, 0.9995, 1001)
    xs = np.quantile(x, q)
    xs = np.maximum.accumulate(xs + np.arange(len(xs)) * 1e-9)
    zs = np.array([NormalDist().inv_cdf(float(v)) for v in q])
    return np.interp(x, xs, zs).astype(np.float32)


def fleck_field(P, cfg):
    """Scalar whose level sets are the outlines of dark (high values) and pale (low values) mineral flecks.

    It is stored as a smooth field instead of finished spots: the shader thresholds it, so the outline stays crisp
    far below the texel size. 0.5 is the mean, 0.2 one standard deviation."""
    f = cfg.get('fleck', {})
    length = f.get('length', 0.011 * cfg['size'] ** 0.5)
    axis = normalise(f.get('axis', [0.35, 1.0, 0.25]))
    # Grains line up with the foliation of the rock.
    Q = P - np.outer(P @ axis, axis).astype(np.float32) * (1 - 1 / f.get('stretch', 1.7))
    seed = cfg['seed'] + 40
    # Partial snapping to crystal cells makes the outlines angular.
    cells = 1.15 / length
    jitter = noise(Q, 0.8 / length, 2, 0.5, seed=seed + 1, color=True) * 0.3 * length
    centre = voronoi(Q + jitter, cells, 'F1', seed=seed, out='Position')
    off = np.array([seed * 5.17 % 97.0, seed * 17.31 % 89.0, seed * 2.7 % 83.0], np.float32)
    snapped = Q + (centre - off - Q) * f.get('snap', 0.6)
    fine = noise(snapped, 0.42 / length, 2, 0.5, seed=seed + 2)
    cluster = noise(Q, 0.11 / length, 3, 0.55, seed=seed + 3)
    broad = noise(P, 1.5 / cfg['size'], 2, 0.5, seed=seed + 4)
    z = fine / fine.std() + f.get('cluster', 0.75) * cluster / cluster.std() + f.get('broad', 0.4) * broad / broad.std()
    return np.clip(0.5 + 0.2 * gaussian_rank(z), 0, 1)


def dress(ob, cfg, base, scan):
    """Displaces the dense mesh with micro relief and writes the 'albedo' and 'surf' attributes.
    surf = (roughness, height, crust)"""
    me = ob.data
    P = get_verts(me)
    N = get_vertex_normals(me)
    G = base.gradient_at(P)
    s = scan.lookup(P, G, cfg.get('reach', 0.09 * cfg['size']))
    log('scan lookup')
    size = cfg['size']
    t = cfg['tone']
    c = cfg.get('crust', {})

    # Where the weathering crust survives: mostly on top and by a broad noise field, worn smooth elsewhere.
    f0 = c.get('freq', 1.6 / size)
    n1 = noise(P, f0, detail=4, rough=0.55, seed=cfg['seed'])
    crust = smoothstep(-0.12, 0.28, n1 + c.get('top', 0.25) * (G[:, 2] - 0.2) + c.get('bias', 0.0)) * c.get('amount', 1.0)

    # Micro relief, finest first: scanned grain, then knobbly crust.
    texel = cfg['texel']
    # Cleft walls face away from the projection and would show smeared scan data: they get volumetric grain.
    wall = smoothstep(0.22, 0.62, 1.0 - np.einsum('ij,ij->i', N, G))
    k1 = noise(P, 0.028 / texel, detail=3, rough=0.55, seed=cfg['seed'] + 3)
    k2 = noise(P, 0.012 / texel, detail=2, rough=0.5, seed=cfg['seed'] + 4)
    micro = np.clip(s['height'], -0.02 * size, 0.02 * size) * c.get('scan', 1.0)
    micro = micro * (1 - wall) + wall * 2.2 * texel * k2
    # Coarse crystals standing proud of the matrix: cellular, hence granular instead of waxy.
    cell = voronoi(P + 0.35 * texel * 18 * k2[:, None] * N, 0.075 / texel, 'F1', seed=cfg['seed'] + 5)
    cell2 = voronoi(P, 0.17 / texel, 'F1', seed=cfg['seed'] + 6)
    knob = 0.9 * (0.5 - cell) + 0.45 * (0.5 - cell2) + 0.55 * k1 + 0.35 * k2
    amp = c.get('height', 1.6) * texel
    disp = micro * (0.35 + 0.65 * crust) + knob * amp * (0.12 + 0.88 * crust)
    P = P + N * disp[:, None].astype(np.float32)
    me.vertices.foreach_set('co', P.ravel())
    me.update()

    # Height over the smooth form. Clefts, pits and spall steps are negative.
    H = base.sample(P)
    hs = cfg.get('heightScale', 0.012 * size)
    height = 0.5 + 0.5 * np.tanh(H / hs)

    # Colour. Scan contrast is kept, its hue only partly, then everything lands in one granite family.
    lum = np.maximum(s['colour'] @ LUM, 1e-3)
    low = np.maximum(s['low'] @ LUM, 1e-3)
    ratio = np.clip(np.log(lum / low), -1.6, 1.3)
    broad = np.clip(np.log(low / np.median(low)), -1.0, 1.0)
    ratio = ratio * (1 - wall) + wall * (0.55 * k1 + 0.25 * k2)
    hue = np.clip(s['colour'] / lum[:, None] - (s['low'] / low[:, None]), -0.5, 0.5) * (1 - wall)[:, None]
    hue_low = np.clip(s['low'] / low[:, None] - np.median(s['low'] / low[:, None], axis=0), -0.5, 0.5)
    pal = [srgb(x) for x in t['palette']]
    m1 = smoothstep(-0.35, 0.45, noise(P, 1.3 / size, 4, 0.5, seed=cfg['seed'] + 8) + 0.25 * broad)
    m2 = smoothstep(0.05, 0.55, noise(P, 2.2 / size, 5, 0.6, seed=cfg['seed'] + 9) + 0.2 * hue_low[:, 0] * 2)
    col = pal[0] * (1 - m1)[:, None] + pal[1] * m1[:, None]
    col = col * (1 - m2)[:, None] * 1.0 + pal[2] * m2[:, None]
    col = col * np.exp(t.get('contrast', 0.7) * ratio + t.get('broad', 0.3) * broad)[:, None]
    col = col * (1.0 + t.get('hue', 0.3) * hue + t.get('hueLow', 0.18) * hue_low)

    for vn in t.get('veins', []):
        # Quartz or aplite vein: a warped slab through the body, so it runs on correctly around corners.
        n = normalise(vn['normal'])
        w = noise(P, 0.6 / size * 3, 3, 0.5, seed=vn['seed']) * vn.get('warp', 0.06) * size
        sd = np.abs(P @ n - vn['offset'] * size + w)
        wid = vn['width'] * size * (1 + 0.6 * noise(P, 4 / size, 2, seed=vn['seed'] + 1))
        a = (1 - smoothstep(0.55, 1.0, sd / np.maximum(wid, 1e-4))) * vn.get('strength', 0.8)
        a = a * smoothstep(-0.55, 0.1, noise(P, 14 / size, 4, 0.65, seed=vn['seed'] + 2))
        col = col * (1 - a)[:, None] + srgb(vn['colour']) * np.exp(0.5 * ratio)[:, None] * a[:, None]

    # Weather: dirt collects in hollows, exposed edges are scrubbed pale, streaks run down from the top.
    hollow = smoothstep(0.0, 1.0, np.clip(-H / hs - 0.1, 0, 1))
    deep = smoothstep(0.6, 3.5, -H / hs)
    edge = smoothstep(0.15, 1.0, H / hs)
    dirt = srgb(t.get('dirt', '#4a3d2e'))
    k = np.clip(t.get('dirtAmount', 0.55) * hollow, 0, 0.9)[:, None]
    col = col * (1 - k) + (col * 0.35 + dirt * 0.45) * k
    col = col * (1 - 0.6 * deep)[:, None]
    col = col * (1 + t.get('scrub', 0.18) * edge)[:, None]
    if t.get('streaks'):
        Q = P * np.array([1, 1, 0.12], np.float32)
        st = noise(Q, 7 / size, 5, 0.6, seed=cfg['seed'] + 15)
        side = 1 - np.abs(G[:, 2]) ** 2
        a = smoothstep(0.1, 0.55, st) * side * t['streaks']
        col = col * (1 - a)[:, None]
    col = np.clip(col, 0.012, 0.82)

    rough = np.clip(0.74 + 0.5 * (s['rough'] - np.median(s['rough'])) + 0.10 * (crust - 0.5) + 0.10 * hollow - 0.05 * edge, 0.38, 0.98)
    set_attr(me, 'albedo', np.concatenate([col, np.ones((len(col), 1))], 1), 'FLOAT_COLOR')
    set_attr(me, 'surf', np.stack([rough, height, crust], 1), 'FLOAT_VECTOR')
    set_attr(me, 'fleck', np.repeat(fleck_field(P, cfg)[:, None], 3, 1), 'FLOAT_VECTOR')
    log('dressed')
