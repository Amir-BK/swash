"""blender -b -P shells.py -- config.json out_dir

Procedural sea shells. Both kinds are built as signed distance fields, which makes them closed solids with
real wall thickness, and then run through the same decimate, unwrap and bake steps as the stones.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
import bake as bk
from export import Writer, bake_maps
from kit import *
from surface import srgb

cfg = json.load(open(args()[0], encoding='utf8'))
size = cfg['size']
h = cfg['voxel']


def grid(lo, hi):
    lo, hi = np.asarray(lo, np.float64), np.asarray(hi, np.float64)
    i0 = np.floor(lo / h).astype(int)
    n = np.ceil(hi / h).astype(int) - i0 + 1
    axes = [((i0[a] + np.arange(n[a])) * h).astype(np.float32) for a in range(3)]
    return (*np.meshgrid(*axes, indexing='ij'), i0 * h)


def mix(a, b, t):
    return a + (b - a) * t[:, None]


# ------------------------------------------------------------------ bivalves

class Bivalve:
    """A valve as a thick height field over the plane of its margin. The umbo sits at the origin, the margin
    opens towards +Y, the outside faces +Z."""

    def __init__(self, c):
        self.c = c
        self.phi = math.radians(c['halfAngle'])
        # Margin: circle of radius a whose centre lies c0 in front of the umbo.
        self.a = size * 0.5
        self.c0 = self.a * c['centre']
        self.H = c['dome'] * size

    def polar(self, x, y):
        phi = np.arctan2(x, np.maximum(y, 1e-6))
        r = np.hypot(x, y)
        s = np.clip(self.c0 * np.sin(phi), -0.999 * self.a, 0.999 * self.a)
        R = self.c0 * np.cos(phi) + np.sqrt(self.a ** 2 - s ** 2)
        return phi, r, r / R

    def ribs(self, phi, v):
        c = self.c
        k = phi / self.phi * c['ribs'] * 0.5
        wave = np.cos(2 * math.pi * k)
        # Rounded ridge, narrower groove.
        return np.tanh(1.3 * (wave + 0.25)) * 0.5 * smoothstep(0.05, 0.75, v)

    def crown(self, x, y):
        """Height of the mid surface."""
        c = self.c
        phi, r, v = self.polar(x, y)
        u = np.clip(np.abs(phi) / self.phi, 0, 1)
        # Soft minimum radius: the beak is blunt, not a singular point.
        w = np.sqrt(np.clip(v, 0.0, 1.15) ** 2 + 0.035 ** 2)
        rise, fall = c['rise'], c['fall']
        peak = (rise / (rise + fall)) ** (rise / fall) * (1 - rise / (rise + fall))
        f = np.maximum(w, 1e-4) ** rise * (1 - w ** fall) / peak
        side = (1 - u ** c['sidePower']) ** 0.85
        z = self.H * f * np.where(f > 0, side, 1.0)
        amp = c['ribHeight'] * size * np.clip(v, 0, 1.1) * (1 - 0.35 * u ** 4)
        z = z + amp * self.ribs(phi, v)
        if c.get('ears'):
            # Nearly flat wings beside the umbo with a few fine ridges.
            ear = 0.016 * size + 0.0016 * size * np.sin(np.abs(phi) * 34)
            t = smoothstep(0.9, 1.02, np.abs(phi) / self.phi)
            z = z * (1 - t) + ear * t
        return z

    def outline(self, x, y):
        """Signed distance to the plan view outline, negative inside."""
        c = self.c
        phi, r, v = self.polar(x, y)
        wavy = 1 + c['ribHeight'] * 0.45 * self.ribs(phi, v)
        d = np.hypot(x, y - self.c0) - self.a * wavy
        side = np.abs(x) * math.cos(self.phi) - y * math.sin(self.phi)
        d = smax(d, side, 0.05 * size)
        if c.get('ears'):
            ex, ey = c['ears']
            top = -0.012 * size
            ear = np.maximum(np.abs(x) - ex * size * (1 - 0.12 * np.sin((y - top) / (ey * size) * 3)), np.maximum(top - y, y - ey * size))
            d = smin(d, ear, 0.012 * size)
        return d

    def field(self):
        pad = 6 * h
        X, Y, Z, origin = grid([-0.56 * size, -0.1 * size, -0.1 * size], [0.56 * size, 1.06 * size, self.H * 1.25 + pad])
        x, y = X[:, :, 0], Y[:, :, 0]
        zc = self.crown(x, y)
        gx, gy = np.gradient(zc, h)
        slope = np.sqrt(1 + gx * gx + gy * gy)
        _, _, v = self.polar(x, y)
        wall = self.c['wall'] * size * (1.25 - 0.45 * np.clip(v, 0, 1))
        d = (np.abs(Z - zc[:, :, None]) / np.minimum(slope, 3.0)[:, :, None]) - 0.5 * wall[:, :, None]
        d = smax(d, np.broadcast_to(self.outline(x, y)[:, :, None], d.shape), 0.5 * self.c['wall'] * size)
        return Field(np.clip(d, -0.2 * size, 0.2 * size).astype(np.float32), origin, h).blur(1.3 * h)

    def dress(self, ob):
        me = ob.data
        P, N = get_verts(me), get_vertex_normals(me)
        phi, r, v = self.polar(P[:, 0], P[:, 1])
        outer = smoothstep(-0.15, 0.25, N[:, 2])
        seed = cfg['seed']
        wob = noise(P, 5 / size, 3, 0.5, seed=seed)
        age = v + 0.012 * wob
        # Growth lines: fine regular threads and a few irregular winter checks.
        lines = np.sin(age * 2 * math.pi * 46) * 0.5 + np.sin(age * 2 * math.pi * 91 + 2 * wob) * 0.3
        checks = noise(np.stack([age, 0 * age, 0 * age], 1), 11, 4, 0.7, seed=seed + 2)
        fine = noise(P, 90 / size, 3, 0.6, seed=seed + 3)
        disp = (0.0011 * lines * smoothstep(0.1, 0.5, v) + 0.0035 * np.clip(checks, -0.8, 0.8) + 0.0008 * fine) * size * outer
        disp += (1 - outer) * 0.0012 * size * noise(P, 22 / size, 2, 0.5, seed=seed + 4)
        me.vertices.foreach_set('co', (P + N * disp[:, None].astype(np.float32)).ravel())
        me.update()

        t = cfg['tone']
        pal = [srgb(x) for x in t['palette']]
        band = noise(np.stack([age, 0 * age, 0 * age], 1), 5.5, 3, 0.55, seed=seed + 5)
        rays = noise(np.stack([phi * 1.0, 0.15 * v, 0 * v], 1), 4.0, 2, 0.5, seed=seed + 6)
        a = smoothstep(-0.35, 0.5, band + 0.35 * rays + 0.15 * wob)
        col = mix(pal[0][None], pal[1][None], a)
        b = smoothstep(0.15, 0.6, noise(np.stack([age * 1.0, phi * 0.1, 0 * v], 1), 9, 3, 0.6, seed=seed + 8) + 0.2 * rays)
        col = mix(col, pal[2][None], b * 0.6)
        groove = np.clip(-self.ribs(phi, v) * 2, 0, 1) * smoothstep(0.1, 0.4, v)
        col = col * (1 - 0.22 * groove * outer)[:, None]
        # The umbo is worn chalky white, salt and sand have bleached everything a little.
        chalk = np.clip(smoothstep(0.35, 0.05, v) * 0.75 + 0.25 * smoothstep(0.1, 0.6, noise(P, 14 / size, 4, 0.6, seed=seed + 9)), 0, 1)
        col = mix(col, srgb('#e2dacb')[None], chalk * t.get('chalk', 1.0))
        inner = srgb(t.get('inner', '#ddd2c4'))[None] * (1 - 0.18 * smoothstep(0.75, 1.0, v) * (0.5 + 0.5 * np.tanh(3 * rays)))[:, None]
        col = mix(inner, col, outer) * (1 + 0.10 * fine + 0.05 * lines * outer)[:, None]
        rough = outer * (0.56 + 0.12 * chalk + 0.08 * fine) + (1 - outer) * 0.3
        finish_attributes(me, col, rough)


# ------------------------------------------------------------------ gastropod

class Snail:
    """Raup's model: a circle that grows while it winds around the axis. Apex up, mouth at the bottom."""

    def __init__(self, c):
        self.c = c
        self.end = 2 * math.pi * c['whorls']
        self.k = math.log(c['growth']) / (2 * math.pi)
        # Solve the tube radius at the mouth for the wanted height.
        self.r1 = size / (c['drop'] + 1.0)

    def tube(self, theta):
        s = np.exp(self.k * (theta - self.end))
        flare = 1 + self.c.get('flare', 0.1) * smoothstep(self.end - 1.1, self.end, theta)
        r = self.r1 * s
        return r * flare, r * self.c['offset'], -r * self.c['drop']

    def locate(self, x, y, z, extra=0.0):
        """Distance to the outer tube and the winding angle of the closest whorl."""
        alpha = np.arctan2(y, x)
        rho = np.hypot(x, y)
        best = np.full(x.shape, 1e3, np.float32)
        th = np.zeros(x.shape, np.float32)
        last = np.full(x.shape, 1e3, np.float32)
        a_end = self.end % (2 * math.pi)
        for k in range(int(self.c['whorls']) + 2):
            t = (alpha % (2 * math.pi)) + 2 * math.pi * k
            ok = (t <= self.end) & (t > 0.2)
            r, off, drop = self.tube(np.minimum(t, self.end))
            dx, dz = rho - off, z - drop
            psi = np.arctan2(dz, dx)
            # Slight shoulder below the suture and a fuller body.
            shape = 1 + self.c.get('shoulder', 0.07) * np.cos(2 * (psi - 0.9)) + 0.03 * np.cos(3 * psi)
            d = np.where(ok, np.hypot(dx, dz * self.c.get('flatten', 0.94)) - r * shape, 1e3).astype(np.float32)
            inner = np.hypot(dx - 0.06 * r, dz * 0.94) - r * shape * 0.86 - extra
            back = smoothstep(self.end - self.c.get('depth', 3.4), self.end - 0.6, t)
            last = np.where(ok & (t > self.end - self.c.get('depth', 3.4)), np.minimum(last, inner + (1 - back) * r * 0.9), last)
            th = np.where(d < best, t, th)
            best = smin(best, d, 0.10 * r + 1e-6) if k else d
        return best, th, last

    def field(self):
        r, off, drop = self.tube(np.array([self.end]))
        w = float(r[0] + off[0]) * 1.25 + 4 * h
        X, Y, Z, origin = grid([-w, -w, float(drop[0] - r[0] * 1.3) - 4 * h], [w, w, 0.06 * size])
        d = np.empty(X.shape, np.float32)
        hollow = np.empty(X.shape, np.float32)
        for i in range(X.shape[0]):
            d[i], _, hollow[i] = self.locate(X[i], Y[i], Z[i])
        d = smax(d, -hollow, 0.02 * size)
        f = Field(np.clip(d, -0.2 * size, 0.2 * size), origin, h)
        # The cut at the mouth is a hard plane; a small blur gives it a worn lip.
        return f.blur(1.1 * h)

    def dress(self, ob):
        me = ob.data
        P, N = get_verts(me), get_vertex_normals(me)
        d, th, hollow = self.locate(P[:, 0], P[:, 1], P[:, 2])
        inside = smoothstep(0.018 * size, 0.0, np.abs(hollow)) * smoothstep(0.004 * size, 0.012 * size, np.abs(d))
        r, off, drop = self.tube(th)
        psi = np.arctan2(P[:, 2] - drop, np.hypot(P[:, 0], P[:, 1]) - off)
        seed = cfg['seed']
        wob = noise(P, 5 / size, 3, 0.5, seed=seed)
        fine = noise(P, 80 / size, 3, 0.6, seed=seed + 1)
        cords = np.cos(psi * self.c.get('cords', 22) + 0.4 * wob)
        growth = np.sin(th * self.c.get('threads', 40) + 1.5 * wob + 0.8 * np.sin(psi))
        out = 1 - inside
        rel = r / self.r1
        disp = (0.0045 * np.clip(cords, -0.4, 1) + 0.0022 * growth) * size * rel * out + 0.0008 * fine * size
        me.vertices.foreach_set('co', (P + N * disp[:, None].astype(np.float32)).ravel())
        me.update()
        t = cfg['tone']
        pal = [srgb(x) for x in t['palette']]
        Q = np.stack([th * 1.6, psi * 0.35, 0 * th], 1)
        flame = smoothstep(0.0, 0.35, noise(Q, 1.5, 3, 0.55, seed=seed + 3) + 0.14 * np.cos(psi * 3))
        col = mix(pal[0][None], pal[1][None], flame * 0.85)
        col = mix(col, pal[2][None], smoothstep(0.25, 0.95, np.cos(psi - 1.5)) * 0.35)
        worn = np.clip(smoothstep(0.45, 0.12, rel) * 0.7 + smoothstep(0.2, 0.7, wob) * 0.35, 0, 1)
        col = mix(col, srgb('#dcd2c2')[None], worn)
        suture = smoothstep(0.55, 1.4, np.abs(psi - 1.35)) * 0 + smoothstep(0.35, 0.0, np.abs(psi - 1.45)) * 0.3
        col = col * (1 - suture * out)[:, None] * (1 + 0.1 * fine + 0.06 * growth * out)[:, None]
        col = mix(col, srgb(t.get('inner', '#d9c7b4'))[None] * np.ones((len(P), 1), np.float32), inside)
        rough = np.clip(0.42 + 0.2 * worn + 0.06 * fine - 0.14 * inside, 0.2, 0.9)
        finish_attributes(me, col, rough)


def finish_attributes(me, col, rough):
    n = len(me.vertices)
    set_attr(me, 'albedo', np.concatenate([np.clip(col, 0.015, 0.85), np.ones((n, 1))], 1), 'FLOAT_COLOR')
    set_attr(me, 'surf', np.stack([np.clip(rough, 0.15, 0.95), np.full(n, 0.5), np.zeros(n)], 1), 'FLOAT_VECTOR')
    set_attr(me, 'fleck', np.full((n, 3), 0.5), 'FLOAT_VECTOR')


reset()
kind = {'bivalve': Bivalve, 'snail': Snail}[cfg['kind']](cfg['shape'])
field = kind.field()
log(cfg['id'], 'field', field.d.shape)
v, q = field.to_mesh()
log('surface', len(v))
high = new_mesh_object('high', v, q)
md = high.modifiers.new('s', 'SUBSURF')
md.levels = md.render_levels = cfg.get('subdiv', 1)
md.use_limit_surface = False
apply_modifiers(high)
log('high', len(high.data.vertices))
kind.dress(high)

low = bk.decimated(v, q, cfg['lod0'])
tris, lv = get_tris(low.data), get_verts(low.data)
smooth_n = field.blur(0.02 * size).gradient_at(lv[tris].mean(1))
lab = bk.charts(low, smooth_n, cfg['charts'], seed=cfg['seed'])
bk.unwrap(low, lab)
rep = bk.uv_report(low)
log('low', len(tris), 'charts', np.bincount(lab).tolist(), rep)
res = cfg['texture']
maps = bake_maps(low, high, res, 2, max(2.5 * h, 0.006 * size), 0.35 * size, ao_samples=24)
w = Writer(args()[1])
w.maps(*maps, bk.coverage(low, res))
w.mesh(low)
w.meta(id=cfg['id'], triangles=len(tris), texture=res, uv=rep)
log('done')
