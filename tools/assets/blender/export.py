"""Last steps shared by all objects: chart layout, bake, raw little endian output for the node side.

Output space is Y up, texture row 0 is v = 0, normals are in object space."""
import json
import os

import bpy
import numpy as np
import bake as bk
from kit import *


def to_y_up(v):
    return np.stack([v[..., 0], v[..., 2], -v[..., 1]], -1).astype(np.float32)


def shrink(a, k):
    if k == 1:
        return a
    h, w = a.shape[0] // k, a.shape[1] // k
    return a.reshape(h, k, w, k, a.shape[2]).mean((1, 3))


def u16(a):
    return (np.clip(a, 0, 1) * 65535 + 0.5).astype(np.uint16)


def encode_normals(n):
    """Blender's 0..1 object space normals, filtered or not, to unit length and Y up."""
    n = n[:, :, :3] * 2 - 1
    n = n / np.maximum(np.linalg.norm(n, axis=2, keepdims=True), 1e-6)
    return to_y_up(n) * 0.5 + 0.5


def bake_maps(low, high, res, ss, cage, ao_distance, ao_samples=12):
    """Attributes 'albedo', 'surf' and 'fleck' of `high` plus normals and occlusion.
    Returns (albedo + fleck, normal, (ao, roughness, height, crust)), all 0..1."""
    cycles(1)
    big = res * ss
    alb = bk.bake(low, high, bk.attribute_material('albedo', 'albedo'), 'EMIT', big, cage)
    flk = bk.bake(low, high, bk.attribute_material('fleck', 'fleck'), 'EMIT', big, cage)
    srf = bk.bake(low, high, bk.attribute_material('surf', 'surf'), 'EMIT', big, cage)
    nrm = bk.bake(low, high, bk.normal_material('n'), 'NORMAL', big, cage)
    ao = bk.bake(low, high, bk.ao_material('ao', ao_distance), 'EMIT', res, cage, samples=ao_samples)
    log('baked')
    return (shrink(np.concatenate([alb[:, :, :3], flk[:, :, :1]], 2), ss), encode_normals(shrink(nrm, ss)),
            np.concatenate([ao[:, :, :1], shrink(srf[:, :, :3], ss)], 2))


def corner_uvs(ob):
    """(triangles, 3, 2) in the order of get_tris."""
    me = ob.data
    uv = np.empty(len(me.loops) * 2, np.float32)
    me.uv_layers.active.uv.foreach_get('vector', uv)
    me.calc_loop_triangles()
    loops = np.empty(len(me.loop_triangles) * 3, np.int32)
    me.loop_triangles.foreach_get('loops', loops)
    return uv.reshape(-1, 2)[loops].reshape(-1, 3, 2)


class Writer:
    def __init__(self, out):
        self.out = out
        os.makedirs(out, exist_ok=True)

    def array(self, name, a):
        np.ascontiguousarray(a).tofile(os.path.join(self.out, name))

    def maps(self, albedo, normal, surface, cov):
        self.array('albedo.u16', u16(albedo))
        self.array('normal.u16', u16(normal))
        self.array('surface.u16', u16(surface))
        self.array('coverage.u8', cov)

    def mesh(self, ob):
        """Welded positions plus per corner UV; the node side splits vertices at seams."""
        self.array('positions.f32', to_y_up(get_verts(ob.data)))
        self.array('indices.u32', get_tris(ob.data).astype(np.uint32))
        self.array('uvs.f32', corner_uvs(ob))

    def meta(self, **values):
        with open(os.path.join(self.out, 'meta.json'), 'w', encoding='utf8') as f:
            json.dump(values, f, indent=1)
