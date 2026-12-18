"""Chart packer working on bitmaps. Places charts largest first at the spot and rotation with the most contact to
what is already there, and searches the largest scale at which everything fits into the unit square."""
import math

import numpy as np

def _dilate(m, n=1):
    for _ in range(n):
        p = np.pad(m, 1)
        m = p[1:-1, 1:-1] | p[:-2, 1:-1] | p[2:, 1:-1] | p[1:-1, :-2] | p[1:-1, 2:] | p[:-2, :-2] | p[2:, 2:] | p[:-2, 2:] | p[2:, :-2]
    return m


def _samples(tri, step):
    """Points covering the triangles at least every `step` units."""
    edge = np.linalg.norm(tri - np.roll(tri, 1, 1), axis=2).max(1)
    out = []
    n = np.clip(np.ceil(edge / step).astype(int), 1, 64)
    for k in np.unique(n):
        t = tri[n == k]
        i, j = np.meshgrid(np.arange(k + 1), np.arange(k + 1), indexing='ij')
        ok = i + j <= k
        a, b = i[ok] / k, j[ok] / k
        out.append((t[:, None, 0] * (1 - a - b)[None, :, None] + t[:, None, 1] * a[None, :, None] + t[:, None, 2] * b[None, :, None]).reshape(-1, 2))
    return np.concatenate(out)


class _Chart:
    def __init__(self, tri, angles, grid):
        self.grid = grid
        self.centre = (tri.reshape(-1, 2).min(0) + tri.reshape(-1, 2).max(0)) / 2
        e1, e2 = tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]
        self.area = float(0.5 * np.abs(e1[:, 0] * e2[:, 1] - e1[:, 1] * e2[:, 0]).sum())
        self.tri = tri - self.centre
        self.angles = angles

    def masks(self, scale):
        """One (angle, mask, offset) per rotation; the offset maps chart space to the mask's first cell."""
        pts = _samples(self.tri, 0.7 / (scale * self.grid)) * scale * self.grid
        for a in self.angles:
            c, s = math.cos(a), math.sin(a)
            p = np.stack([pts[:, 0] * c - pts[:, 1] * s, pts[:, 0] * s + pts[:, 1] * c], 1)
            lo = np.floor(p.min(0)) - 1
            q = (p - lo).astype(int)
            size = q.max(0) + 2
            if size.max() > self.grid:
                continue
            m = np.zeros((size[1], size[0]), bool)
            m[q[:, 1], q[:, 0]] = True
            yield a, _dilate(m), lo


def _place(charts, scale, grid):
    n = 2 * grid
    occ = np.zeros((grid, grid), bool)
    result = {}
    ramp = np.add.outer(np.arange(grid), np.arange(grid)) / (2 * grid)
    for k, ch in charts:
        # Cells outside of the square count as occupied, so that charts snuggle into the border.
        wall = np.ones((grid + 2, grid + 2), bool)
        wall[1:-1, 1:-1] = occ
        ring = (_dilate(wall) & ~wall).astype(np.float32)[1:-1, 1:-1]
        f_occ = np.fft.rfft2(occ.astype(np.float32), (n, n))
        f_ring = np.fft.rfft2(ring, (n, n))
        best = None
        for a, m, lo in ch.masks(scale):
            h, w = m.shape
            f_m = np.conj(np.fft.rfft2(m.astype(np.float32), (n, n)))
            hits = np.fft.irfft2(f_occ * f_m, (n, n))[:grid - h + 1, :grid - w + 1]
            free = hits < 0.5
            if not free.any():
                continue
            rim = m & ~(np.pad(m, 1)[2:, 1:-1] & np.pad(m, 1)[:-2, 1:-1] & np.pad(m, 1)[1:-1, 2:] & np.pad(m, 1)[1:-1, :-2])
            touch = np.fft.irfft2(f_ring * np.conj(np.fft.rfft2(rim.astype(np.float32), (n, n))), (n, n))[:grid - h + 1, :grid - w + 1]
            score = np.where(free, touch / rim.sum() - 0.25 * ramp[h // 2:h // 2 + free.shape[0], w // 2:w // 2 + free.shape[1]], -1e9)
            i = int(np.argmax(score))
            if best is None or score.flat[i] > best[0]:
                y, x = np.unravel_index(i, score.shape)
                best = (score.flat[i], a, m, lo, y, x)
        if best is None:
            return None
        _, a, m, lo, y, x = best
        occ[y:y + m.shape[0], x:x + m.shape[1]] |= m
        result[k] = (a, np.array([x, y]) - lo)
    return result


def pack(tri_uv, lab, rotations=20, rounds=7, grid=256):
    """tri_uv: (triangles, 3, 2) in one common scale, lab: chart per triangle. Charts keep at least one cell of
    the search grid between them. Returns the packed coordinates and the covered share of the square."""
    ids = np.unique(lab)
    charts = []
    for k in ids:
        t = tri_uv[lab == k].astype(np.float64)
        # Start from the axis of the smallest bounding box.
        p = t.reshape(-1, 2)
        p = p[:: max(1, len(p) // 4000)]
        base = min(np.linspace(0, math.pi / 2, 46)[:-1], key=lambda a: np.ptp(p @ [math.cos(a), math.sin(a)]) * np.ptp(p @ [-math.sin(a), math.cos(a)]))
        charts.append((k, _Chart(t, [-base + 2 * math.pi * i / rotations for i in range(rotations)], grid)))
    charts.sort(key=lambda c: -c[1].area)
    total = sum(c.area for _, c in charts)
    lo, hi = math.sqrt(0.42 / total), math.sqrt(0.86 / total)
    best = None
    while best is None:
        r = _place(charts, lo, grid)
        if r:
            best = (lo, r)
        else:
            lo *= 0.93
    for _ in range(rounds):
        mid = (lo + hi) / 2
        r = _place(charts, mid, grid)
        if r:
            best, lo = (mid, r), mid
        else:
            hi = mid
    scale, placed = best
    out = np.empty_like(tri_uv, dtype=np.float64)
    for k, ch in charts:
        a, off = placed[k]
        c, s = math.cos(a), math.sin(a)
        p = ch.tri * scale * grid
        out[lab == k] = (np.stack([p[..., 0] * c - p[..., 1] * s, p[..., 0] * s + p[..., 1] * c], -1) + off) / grid
    return out.astype(np.float32), scale * scale * total
