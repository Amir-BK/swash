"""Shared helpers for the headless Blender scripts: scan import, noise, dense signed distance fields, meshes.

Everything works on numpy arrays. Blender space is Z up; the exporter converts to Y up.
"""
import math
import os
import sys
import time

import bpy
import numpy as np
import openvdb

_t0 = time.time()


def log(*a):
    print(f'[{time.time() - _t0:6.1f}s]', *a, flush=True)


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


# ------------------------------------------------------------------ meshes

def new_mesh_object(name, verts, faces=None):
    """faces: (N, 3) or (N, 4) int array, or None for a bare point set."""
    me = bpy.data.meshes.new(name)
    verts = np.asarray(verts, np.float32)
    me.vertices.add(len(verts))
    me.vertices.foreach_set('co', verts.ravel())
    if faces is not None and len(faces):
        faces = np.asarray(faces, np.int32)
        n, k = faces.shape
        me.loops.add(n * k)
        me.loops.foreach_set('vertex_index', faces.ravel())
        me.polygons.add(n)
        me.polygons.foreach_set('loop_start', np.arange(0, n * k, k, dtype=np.int32))
        me.polygons.foreach_set('loop_total', np.full(n, k, np.int32))
    me.update(calc_edges=True)
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    return ob


def get_verts(me):
    v = np.empty(len(me.vertices) * 3, np.float32)
    me.vertices.foreach_get('co', v)
    return v.reshape(-1, 3)


def get_vertex_normals(me):
    n = np.empty(len(me.vertices) * 3, np.float32)
    me.vertex_normals.foreach_get('vector', n)
    return n.reshape(-1, 3)


def get_tris(me):
    me.calc_loop_triangles()
    t = np.empty(len(me.loop_triangles) * 3, np.int32)
    me.loop_triangles.foreach_get('vertices', t)
    return t.reshape(-1, 3)


def set_attr(me, name, data, kind='FLOAT', domain='POINT'):
    """kind: FLOAT | FLOAT_VECTOR | FLOAT_COLOR"""
    if name in me.attributes:
        me.attributes.remove(me.attributes[name])
    a = me.attributes.new(name, kind, domain)
    key = {'FLOAT': 'value', 'FLOAT_VECTOR': 'vector', 'FLOAT_COLOR': 'color'}[kind]
    a.data.foreach_set(key, np.ascontiguousarray(data, np.float32).ravel())
    return a


def read_attr(me, name):
    a = me.attributes[name]
    k = {'FLOAT': 1, 'FLOAT_VECTOR': 3, 'FLOAT_COLOR': 4, 'FLOAT2': 2}[a.data_type]
    key = {1: 'value', 2: 'vector', 3: 'vector', 4: 'color'}[k]
    out = np.empty(len(a.data) * k, np.float32)
    a.data.foreach_get(key, out)
    return out.reshape(-1, k) if k > 1 else out


def delete_object(ob):
    data = ob.data
    bpy.data.objects.remove(ob, do_unlink=True)
    if data and data.users == 0:
        bpy.data.meshes.remove(data)


def apply_modifiers(ob):
    """Replace the object's mesh with its evaluated result."""
    dg = bpy.context.evaluated_depsgraph_get()
    me = bpy.data.meshes.new_from_object(ob.evaluated_get(dg), preserve_all_data_layers=True, depsgraph=dg)
    old = ob.data
    ob.modifiers.clear()
    ob.data = me
    bpy.data.meshes.remove(old)
    return me


# ------------------------------------------------------------------ geometry node evaluation

def _eval_points(points, build):
    """Runs a small node tree on a point set. `build(nodes, links, position_socket)` returns the field
    socket and its type; the values come back as numpy."""
    ob = new_mesh_object('eval', points)
    ng = bpy.data.node_groups.new('eval', 'GeometryNodeTree')
    ng.interface.new_socket('Geometry', in_out='INPUT', socket_type='NodeSocketGeometry')
    ng.interface.new_socket('Geometry', in_out='OUTPUT', socket_type='NodeSocketGeometry')
    gi, go = ng.nodes.new('NodeGroupInput'), ng.nodes.new('NodeGroupOutput')
    pos = ng.nodes.new('GeometryNodeInputPosition')
    socket, kind = build(ng.nodes, ng.links, pos.outputs[0])
    st = ng.nodes.new('GeometryNodeStoreNamedAttribute')
    st.data_type = kind
    st.domain = 'POINT'
    st.inputs['Name'].default_value = 'out'
    ng.links.new(gi.outputs[0], st.inputs['Geometry'])
    ng.links.new(socket, st.inputs['Value'])
    ng.links.new(st.outputs[0], go.inputs[0])
    md = ob.modifiers.new('gn', 'NODES')
    md.node_group = ng
    dg = bpy.context.evaluated_depsgraph_get()
    res = read_attr(ob.evaluated_get(dg).data, 'out').copy()
    delete_object(ob)
    bpy.data.node_groups.remove(ng)
    return res


def noise(points, scale, detail=3.0, rough=0.5, lac=2.0, kind='FBM', seed=0.0, distortion=0.0, color=False):
    """Perlin based noise, about -1..1 (FBM). `scale` is in cycles per metre. color=True gives 3 channels."""
    def build(nodes, links, pos):
        off = nodes.new('ShaderNodeVectorMath')
        off.operation = 'ADD'
        s = float(seed)
        off.inputs[1].default_value = (s * 13.17 % 97.0, s * 7.31 % 89.0, s * 29.7 % 83.0)
        n = nodes.new('ShaderNodeTexNoise')
        n.noise_dimensions = '3D'
        n.noise_type = kind
        n.normalize = False
        links.new(pos, off.inputs[0])
        links.new(off.outputs[0], n.inputs['Vector'])
        n.inputs['Scale'].default_value = scale
        n.inputs['Detail'].default_value = detail
        n.inputs['Roughness'].default_value = rough
        n.inputs['Lacunarity'].default_value = lac
        n.inputs['Distortion'].default_value = distortion
        return (n.outputs['Color'], 'FLOAT_VECTOR') if color else (n.outputs[0], 'FLOAT')
    return _eval_points(points, build)


def voronoi(points, scale, feature='F1', rand=1.0, smooth=0.0, seed=0.0, out='Distance'):
    def build(nodes, links, pos):
        off = nodes.new('ShaderNodeVectorMath')
        off.operation = 'ADD'
        s = float(seed)
        off.inputs[1].default_value = (s * 5.17 % 97.0, s * 17.31 % 89.0, s * 2.7 % 83.0)
        v = nodes.new('ShaderNodeTexVoronoi')
        v.voronoi_dimensions = '3D'
        v.feature = feature
        links.new(pos, off.inputs[0])
        links.new(off.outputs[0], v.inputs['Vector'])
        v.inputs['Scale'].default_value = scale
        v.inputs['Randomness'].default_value = rand
        if 'Smoothness' in v.inputs:
            v.inputs['Smoothness'].default_value = smooth
        return v.outputs[out], ('FLOAT_VECTOR' if out in ('Color', 'Position') else 'FLOAT')
    return _eval_points(points, build)


def nearest_on_mesh(points, ob, values):
    """Closest surface point lookup. `values`: {name: (attribute name, kind)}; returns arrays plus 'pos'."""
    src = ob.name
    holder = new_mesh_object('eval', points)
    ng = bpy.data.node_groups.new('near', 'GeometryNodeTree')
    ng.interface.new_socket('Geometry', in_out='INPUT', socket_type='NodeSocketGeometry')
    ng.interface.new_socket('Geometry', in_out='OUTPUT', socket_type='NodeSocketGeometry')
    N, L = ng.nodes, ng.links
    gi, go = N.new('NodeGroupInput'), N.new('NodeGroupOutput')
    info = N.new('GeometryNodeObjectInfo')
    info.inputs['Object'].default_value = bpy.data.objects[src]
    prev = gi.outputs[0]
    for name, (attr, kind) in {**values, 'pos': (None, 'FLOAT_VECTOR')}.items():
        sn = N.new('GeometryNodeSampleNearestSurface')
        sn.data_type = kind
        if attr is None:
            field = N.new('GeometryNodeInputPosition').outputs[0]
        else:
            na = N.new('GeometryNodeInputNamedAttribute')
            na.data_type = kind
            na.inputs['Name'].default_value = attr
            field = na.outputs['Attribute']
        L.new(info.outputs['Geometry'], sn.inputs['Mesh'])
        L.new(field, sn.inputs['Value'])
        st = N.new('GeometryNodeStoreNamedAttribute')
        st.data_type = kind
        st.domain = 'POINT'
        st.inputs['Name'].default_value = 'o_' + name
        L.new(prev, st.inputs['Geometry'])
        L.new(sn.outputs['Value'], st.inputs['Value'])
        prev = st.outputs[0]
    L.new(prev, go.inputs[0])
    md = holder.modifiers.new('gn', 'NODES')
    md.node_group = ng
    dg = bpy.context.evaluated_depsgraph_get()
    me = holder.evaluated_get(dg).data
    res = {name: read_attr(me, 'o_' + name).copy() for name in [*values, 'pos']}
    delete_object(holder)
    bpy.data.node_groups.remove(ng)
    return res


def project_on_mesh(points, directions, reach, ob, values):
    """Casts rays from outside along -direction onto `ob`. Unlike a closest point lookup this keeps the mapping
    continuous where the new surface lies inside the old corners. Misses fall back to the closest point."""
    d = np.asarray(directions, np.float32)
    holder = new_mesh_object('eval', points + d * reach)
    set_attr(holder.data, 'dir', -d, 'FLOAT_VECTOR')
    ng = bpy.data.node_groups.new('ray', 'GeometryNodeTree')
    ng.interface.new_socket('Geometry', in_out='INPUT', socket_type='NodeSocketGeometry')
    ng.interface.new_socket('Geometry', in_out='OUTPUT', socket_type='NodeSocketGeometry')
    N, L = ng.nodes, ng.links
    gi, go = N.new('NodeGroupInput'), N.new('NodeGroupOutput')
    info = N.new('GeometryNodeObjectInfo')
    info.inputs['Object'].default_value = ob
    dirn = N.new('GeometryNodeInputNamedAttribute')
    dirn.data_type = 'FLOAT_VECTOR'
    dirn.inputs['Name'].default_value = 'dir'
    prev = gi.outputs[0]
    first = None
    for name, (attr, kind) in values.items():
        rc = N.new('GeometryNodeRaycast')
        rc.data_type = kind
        rc.inputs['Ray Length'].default_value = reach * 4
        na = N.new('GeometryNodeInputNamedAttribute')
        na.data_type = kind
        na.inputs['Name'].default_value = attr
        L.new(info.outputs['Geometry'], rc.inputs['Target Geometry'])
        L.new(na.outputs['Attribute'], rc.inputs['Attribute'])
        L.new(dirn.outputs['Attribute'], rc.inputs['Ray Direction'])
        first = first or rc
        outs = [('r_' + name, rc.outputs['Attribute'], kind)]
        if rc is first:
            outs += [('r_hit', rc.outputs['Is Hit'], 'FLOAT'), ('r_dist', rc.outputs['Hit Distance'], 'FLOAT')]
        for nm, sock, kd in outs:
            st = N.new('GeometryNodeStoreNamedAttribute')
            st.data_type = kd
            st.domain = 'POINT'
            st.inputs['Name'].default_value = nm
            L.new(prev, st.inputs['Geometry'])
            L.new(sock, st.inputs['Value'])
            prev = st.outputs[0]
    L.new(prev, go.inputs[0])
    md = holder.modifiers.new('gn', 'NODES')
    md.node_group = ng
    dg = bpy.context.evaluated_depsgraph_get()
    me = holder.evaluated_get(dg).data
    res = {name: read_attr(me, 'r_' + name).copy() for name in values}
    hit = read_attr(me, 'r_hit') > 0.5
    res['distance'] = read_attr(me, 'r_dist').copy()
    delete_object(holder)
    bpy.data.node_groups.remove(ng)
    if not hit.all():
        alt = nearest_on_mesh(points[~hit], ob, values)
        for name in values:
            res[name][~hit] = alt[name]
    return res


# ------------------------------------------------------------------ dense signed distance fields

class Field:
    """Dense float32 grid with a uniform transform. Negative inside."""

    def __init__(self, data, origin, h):
        self.d, self.origin, self.h = data, np.asarray(origin, np.float64), float(h)

    @staticmethod
    def from_mesh(verts, tris, h, band):
        """`band` in metres on each side of the surface; values are clamped outside of it."""
        hw = int(math.ceil(band / h))
        grid = openvdb.FloatGrid.createLevelSetFromPolygons(
            np.asarray(verts, np.float64), triangles=np.asarray(tris, np.uint32),
            transform=openvdb.createLinearTransform(voxelSize=h), halfWidth=hw)
        lo = np.floor(verts.min(0) / h).astype(int) - hw - 2
        hi = np.ceil(verts.max(0) / h).astype(int) + hw + 3
        # Even, smooth sizes keep the FFT fast.
        dims = [_fft_size(int(n)) for n in (hi - lo)]
        arr = np.empty(dims, np.float32)
        grid.copyToArray(arr, ijk=tuple(int(v) for v in lo))
        return Field(arr, lo * h, h)

    def like(self, data):
        return Field(data, self.origin, self.h)

    def points(self, mask):
        idx = np.argwhere(mask)
        return (idx * self.h + self.origin).astype(np.float32)

    def blur(self, sigma):
        """Gaussian, sigma in metres. Separable FFT; the padding holds the clamped far value."""
        out = self.d
        s = sigma / self.h
        for ax in range(3):
            n = out.shape[ax]
            f = np.fft.rfftfreq(n)
            g = np.exp(-2.0 * (math.pi * f * s) ** 2).astype(np.float32)
            shape = [1, 1, 1]
            shape[ax] = -1
            out = np.fft.irfft(np.fft.rfft(out, axis=ax) * g.reshape(shape), n=n, axis=ax).astype(np.float32)
        return self.like(out)

    def sample(self, pts):
        """Trilinear lookup at world positions."""
        return sample_grid(self.d, (np.asarray(pts, np.float64) - self.origin) / self.h)

    def gradient_at(self, pts):
        e = self.h
        g = np.empty((len(pts), 3), np.float32)
        for a in range(3):
            o = np.zeros(3)
            o[a] = e
            g[:, a] = self.sample(pts + o) - self.sample(pts - o)
        return g / np.maximum(np.linalg.norm(g, axis=1, keepdims=True), 1e-9)

    def to_mesh(self):
        """Dual contouring style quads at the zero level. Returns verts, quads of the largest component."""
        grid = openvdb.FloatGrid(float(np.max(np.abs(self.d))))
        grid.transform = openvdb.createLinearTransform(voxelSize=self.h)
        lo = np.round(self.origin / self.h).astype(int)
        grid.copyFromArray(self.d, ijk=tuple(int(v) for v in lo))
        grid.gridClass = openvdb.GridClass.LEVEL_SET
        pts, quads = grid.convertToQuads(isovalue=0.0)
        v, q = keep_largest(np.asarray(pts, np.float32), np.asarray(quads, np.int64))
        # openvdb winds its quads the other way round than Blender.
        if signed_volume(v, np.concatenate([q[:, [0, 1, 2]], q[:, [0, 2, 3]]])) < 0:
            q = q[:, ::-1]
        return v, q


def signed_volume(v, t):
    v = v.astype(np.float64)
    return float(np.einsum('ij,ij->i', v[t[:, 0]], np.cross(v[t[:, 1]], v[t[:, 2]])).sum() / 6)


def _fft_size(n):
    while True:
        m = n
        for p in (2, 3, 5):
            while m % p == 0:
                m //= p
        if m == 1 and n % 2 == 0:
            return n
        n += 1


def sample_grid(a, p):
    p = np.clip(p, 0, np.array(a.shape) - 1.001)
    i = p.astype(np.int64)
    f = (p - i).astype(np.float32)
    sx, sy = a.shape[1] * a.shape[2], a.shape[2]
    flat = a.ravel()
    b = i[:, 0] * sx + i[:, 1] * sy + i[:, 2]
    fx, fy, fz = f[:, 0], f[:, 1], f[:, 2]
    c00 = flat[b] * (1 - fz) + flat[b + 1] * fz
    c01 = flat[b + sy] * (1 - fz) + flat[b + sy + 1] * fz
    c10 = flat[b + sx] * (1 - fz) + flat[b + sx + 1] * fz
    c11 = flat[b + sx + sy] * (1 - fz) + flat[b + sx + sy + 1] * fz
    return (c00 * (1 - fy) + c01 * fy) * (1 - fx) + (c10 * (1 - fy) + c11 * fy) * fx


def components(n, faces):
    """Connected components by label propagation; returns a label per vertex."""
    lab = np.arange(n)
    k = faces.shape[1]
    e = np.concatenate([faces[:, [i, (i + 1) % k]] for i in range(k)])
    while True:
        m = np.minimum(lab[e[:, 0]], lab[e[:, 1]])
        new = lab.copy()
        np.minimum.at(new, e[:, 0], m)
        np.minimum.at(new, e[:, 1], m)
        new = new[new]
        while True:
            nn = new[new]
            if np.array_equal(nn, new):
                break
            new = nn
        if np.array_equal(new, lab):
            return lab
        lab = new


def keep_largest(verts, faces):
    lab = components(len(verts), faces)
    ids, counts = np.unique(lab[faces[:, 0]], return_counts=True)
    keep = ids[np.argmax(counts)]
    faces = faces[lab[faces[:, 0]] == keep]
    used = np.unique(faces)
    remap = np.full(len(verts), -1, np.int64)
    remap[used] = np.arange(len(used))
    return verts[used], remap[faces]


def smax(a, b, k):
    """Polynomial smooth maximum with blend radius k."""
    h = np.maximum(k - np.abs(a - b), 0.0) / k
    return np.maximum(a, b) + h * h * k * 0.25


def smin(a, b, k):
    return -smax(-a, -b, k)


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3 - 2 * t)


# ------------------------------------------------------------------ images

def load_image(path, srgb):
    """Returns float32 (H, W, 3) in scene linear, row 0 at v = 0."""
    img = bpy.data.images.load(path, check_existing=False)
    img.colorspace_settings.name = 'Non-Color'
    w, h = img.size
    px = np.empty(w * h * 4, np.float32)
    img.pixels.foreach_get(px)
    bpy.data.images.remove(img)
    px = px.reshape(h, w, 4)[:, :, :3].copy()
    if srgb:
        px = np.where(px <= 0.04045, px / 12.92, ((px + 0.055) / 1.055) ** 2.4).astype(np.float32)
    return px


def sample_image(img, uv):
    """Bilinear, wrapping. uv in Blender convention (v up, row 0 at v = 0)."""
    h, w = img.shape[:2]
    x = uv[:, 0].astype(np.float64) * w - 0.5
    y = uv[:, 1].astype(np.float64) * h - 0.5
    x0, y0 = np.floor(x).astype(np.int64), np.floor(y).astype(np.int64)
    fx, fy = (x - x0).astype(np.float32), (y - y0).astype(np.float32)
    if img.ndim == 3:
        fx, fy = fx[:, None], fy[:, None]
    x1, y1 = (x0 + 1) % w, (y0 + 1) % h
    x0 %= w
    y0 %= h
    return (img[y0, x0] * (1 - fx) + img[y0, x1] * fx) * (1 - fy) + (img[y1, x0] * (1 - fx) + img[y1, x1] * fx) * fy


def height_from_normal_map(nrm, highpass_px):
    """Integrates an OpenGL style tangent space normal map to a height map in texel units (Frankot-Chellappa).
    Only the band below `highpass_px` is kept, which removes chart borders and large scale drift."""
    n = nrm * 2.0 - 1.0
    z = np.maximum(n[:, :, 2], 0.15)
    p = np.clip(-n[:, :, 0] / z, -3, 3).astype(np.float32)
    q = np.clip(-n[:, :, 1] / z, -3, 3).astype(np.float32)
    h, w = p.shape
    fx = np.fft.rfftfreq(w)[None, :].astype(np.float32) * 2 * math.pi
    fy = np.fft.fftfreq(h)[:, None].astype(np.float32) * 2 * math.pi
    r2 = fx * fx + fy * fy
    r2[0, 0] = 1.0
    hp = 1.0 - np.exp(-r2 / (2 * math.pi / highpass_px) ** 2)
    H = (-1j * fx * np.fft.rfft2(p) - 1j * fy * np.fft.rfft2(q)) / r2 * hp
    H[0, 0] = 0
    return np.fft.irfft2(H, s=(h, w)).astype(np.float32)


# ------------------------------------------------------------------ scan import

def import_scan(gltf, object_name=None):
    """Imports one object of a glTF scan. Returns the object (world transform applied, 'uv' stored as a
    corner attribute named 'suv') and its texture paths."""
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=gltf)
    obs = [o for o in bpy.data.objects if o not in before and o.type == 'MESH']
    if object_name:
        ob = next(o for o in obs if o.name == object_name)
    else:
        ob = max(obs, key=lambda o: len(o.data.polygons))
    mat = ob.data.materials[0]
    paths = {}
    for node in mat.node_tree.nodes:
        if node.type == 'TEX_IMAGE' and node.image:
            p = bpy.path.abspath(node.image.filepath)
            key = next((k for k in ('diff', 'nor_gl', 'arm', 'rough', 'metal', 'ao') if f'_{k}' in os.path.basename(p)), None)
            if key:
                paths[key] = p
    v = get_verts(ob.data)
    m = np.array(ob.matrix_world)
    v = v @ m[:3, :3].T + m[:3, 3]
    tris = get_tris(ob.data)
    loops = np.empty(len(ob.data.loop_triangles) * 3, np.int32)
    ob.data.loop_triangles.foreach_get('loops', loops)
    uv = np.empty(len(ob.data.loops) * 2, np.float32)
    ob.data.uv_layers.active.uv.foreach_get('vector', uv)
    uv = uv.reshape(-1, 2)[loops]
    # Weld: glTF splits vertices at UV seams.
    key = np.round(v / 1e-6).astype(np.int64)
    _, first, inv = np.unique(key, axis=0, return_index=True, return_inverse=True)
    v, tris = v[first], inv.ravel()[tris]
    ok = (tris[:, 0] != tris[:, 1]) & (tris[:, 1] != tris[:, 2]) & (tris[:, 2] != tris[:, 0])
    tris, uv = tris[ok], uv.reshape(-1, 3, 2)[ok]
    for o in obs:
        bpy.data.objects.remove(o, do_unlink=True)
    return dict(verts=v.astype(np.float32), tris=tris, uv=uv, images=paths)


def rotation(euler_deg):
    from mathutils import Euler
    return np.array(Euler([math.radians(a) for a in euler_deg], 'XYZ').to_matrix())


def cycles(samples=32, device='OPTIX'):
    sc = bpy.context.scene
    sc.render.engine = 'CYCLES'
    p = bpy.context.preferences.addons['cycles'].preferences
    for t in (device, 'OPTIX', 'CUDA', 'HIP', 'ONEAPI', 'METAL'):
        try:
            p.compute_device_type = t
        except TypeError:
            continue
        p.get_devices()
        gpus = [d for d in p.devices if d.type == t]
        if gpus:
            for d in p.devices:
                d.use = d.type == t
            sc.cycles.device = 'GPU'
            break
    sc.cycles.samples = samples
    return sc


def args():
    return sys.argv[sys.argv.index('--') + 1:]
