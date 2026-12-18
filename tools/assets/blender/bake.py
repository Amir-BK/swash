"""Low mesh, chart layout and texture bake."""
import math

import bmesh
import bpy
import numpy as np
import pack as chart_pack
from kit import *


def decimated(v, faces, target):
    ob = new_mesh_object('low', v, faces)
    tris = len(faces) * (faces.shape[1] - 2)
    if tris > target:
        md = ob.modifiers.new('d', 'DECIMATE')
        md.decimate_type = 'COLLAPSE'
        md.use_collapse_triangulate = True
        md.ratio = target / tris
    else:
        ob.modifiers.new('t', 'TRIANGULATE')
    apply_modifiers(ob)
    clean(ob)
    return ob


def clean(ob):
    """Collapse can leave slivers and stray non-manifold edges; remove them and close what opened."""
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    size = max(ob.dimensions)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-5 * size)
    bmesh.ops.dissolve_degenerate(bm, edges=bm.edges, dist=1e-5 * size)
    for _ in range(4):
        bad = [e for e in bm.edges if len(e.link_faces) > 2]
        if not bad:
            break
        bmesh.ops.delete(bm, geom=list({f for e in bad for f in e.link_faces}), context='FACES')
        bmesh.ops.delete(bm, geom=[x for x in bm.verts if not x.link_faces], context='VERTS')
    for _ in range(6):
        open_edges = [e for e in bm.edges if len(e.link_faces) == 1]
        if not open_edges:
            break
        r = bmesh.ops.holes_fill(bm, edges=open_edges, sides=0)
        if not r['faces']:
            break
    bmesh.ops.triangulate(bm, faces=bm.faces)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    left = sum(1 for e in bm.edges if len(e.link_faces) != 2)
    bm.to_mesh(ob.data)
    bm.free()
    ob.data.update()
    ob.data.polygons.foreach_set('use_smooth', [True] * len(ob.data.polygons))
    if left:
        log('WARNING', left, 'open or non-manifold edges left')


def charts(ob, normals, count, seed=1, smooth=24, cleft=None, smallest=0.012):
    """Splits the surface into few compact charts and returns a chart id per face.

    Faces cluster by direction on a smooth normal field. `cleft` marks faces inside joints: they form charts of
    their own, so no chart has to unfold a groove and the seams run along the dark lips where nobody sees them."""
    me = ob.data
    nf = len(me.polygons)
    area = np.empty(nf, np.float32)
    me.polygons.foreach_get('area', area)
    # Evenly spread start directions, refined by a few rounds of area weighted k-means.
    i = np.arange(count) + 0.5
    phi = np.arccos(1 - 2 * i / count)
    th = math.pi * (1 + 5 ** 0.5) * i + seed
    C = np.stack([np.cos(th) * np.sin(phi), np.sin(th) * np.sin(phi), np.cos(phi)], 1)
    for _ in range(30):
        lab = np.argmax(normals @ C.T, 1)
        for k in range(count):
            m = lab == k
            if m.any():
                c = (normals[m] * area[m, None]).sum(0)
                C[k] = c / max(np.linalg.norm(c), 1e-9)
    tris = np.empty(nf * 3, np.int32)
    me.polygons.foreach_get('vertices', tris)
    tris = tris.reshape(-1, 3)
    e = np.concatenate([tris[:, [0, 1]], tris[:, [1, 2]], tris[:, [2, 0]]])
    e.sort(axis=1)
    owner = np.tile(np.arange(nf), 3)
    order = np.lexsort((e[:, 1], e[:, 0]))
    e, owner = e[order], owner[order]
    same = (e[1:] == e[:-1]).all(1)
    pairs = np.stack([owner[:-1][same], owner[1:][same]], 1)

    def votes_of(lab, n):
        v = np.zeros(nf * n, np.float32)
        v += np.bincount(pairs[:, 0] * n + lab[pairs[:, 1]], minlength=nf * n)
        v += np.bincount(pairs[:, 1] * n + lab[pairs[:, 0]], minlength=nf * n)
        return v.reshape(nf, n)

    prior = normals @ C.T
    for _ in range(smooth):
        lab = np.argmax(votes_of(lab, count) + prior * 1.2, 1)
    if cleft is not None:
        inside = cleft.astype(np.int64)
        for _ in range(6):
            inside = np.argmax(votes_of(inside, 2) + np.eye(2)[inside] * 0.5, 1)
        lab = lab + count * inside
    # Every connected piece is a chart; crumbs join the neighbour they share most edges with.
    total = area.sum()
    for _ in range(40):
        inner = pairs[lab[pairs[:, 0]] == lab[pairs[:, 1]]]
        comp = components(nf, inner)
        ids, lab = np.unique(comp, return_inverse=True)
        a = np.bincount(lab, area, len(ids)) / total
        k = np.argmin(a)
        if a[k] >= smallest or len(ids) < 3:
            break
        # Merge all crumbs that do not touch each other in one go.
        small = a < smallest
        cross = pairs[lab[pairs[:, 0]] != lab[pairs[:, 1]]]
        la, lb = lab[cross[:, 0]], lab[cross[:, 1]]
        n = len(ids)
        shared = np.bincount(np.concatenate([la * n + lb, lb * n + la]), minlength=n * n).reshape(n, n)
        target = np.arange(n)
        for c in np.argsort(a):
            if small[c] and shared[c].any():
                t = int(np.argmax(shared[c]))
                if target[t] == t:
                    target[c] = t
        lab = target[lab]
    return np.unique(lab, return_inverse=True)[1]


def _corner_uvs(me):
    uv = np.empty(len(me.loops) * 2, np.float32)
    me.uv_layers.active.uv.foreach_get('vector', uv)
    return uv.reshape(-1, 3, 2)


def _stretch(v, tris, uv):
    """Singular values of the map from surface to texture per triangle, signed orientation, both areas."""
    p = v[tris].astype(np.float64)
    e1, e2 = p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]
    a3 = 0.5 * np.linalg.norm(np.cross(e1, e2), axis=1)
    l1 = np.maximum(np.linalg.norm(e1, axis=1), 1e-12)
    x2 = np.einsum('ij,ij->i', e1, e2) / l1
    y2 = np.maximum(2 * a3 / l1, 1e-12)
    d1, d2 = uv[:, 1].astype(np.float64) - uv[:, 0], uv[:, 2].astype(np.float64) - uv[:, 0]
    ju = d1 / l1[:, None]
    jv = (d2 - ju * x2[:, None]) / y2[:, None]
    A, B, D = (ju * ju).sum(1), (ju * jv).sum(1), (jv * jv).sum(1)
    r = np.sqrt(np.maximum((A - D) ** 2 + 4 * B * B, 0))
    big, small = np.sqrt(np.maximum((A + D + r) / 2, 1e-18)), np.sqrt(np.maximum((A + D - r) / 2, 1e-18))
    s = d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0]
    return big, small, s, a3


def _chart_cost(v, tris, uv, lab):
    """Area weighted symmetric Dirichlet energy per chart, 1 is an isometry. Scale is factored out."""
    n = lab.max() + 1
    big, small, s, a3 = _stretch(v, tris, uv)
    w = np.bincount(lab, a3, n)
    scale = np.sqrt(np.maximum(np.bincount(lab, np.abs(s) / 2, n), 1e-18) / w)[lab]
    b, m = big / scale, np.maximum(small / scale, 1e-3)
    e = np.minimum((b * b + m * m + 1 / (b * b) + 1 / (m * m)) / 4, 200)
    flip = np.bincount(lab, (s <= 0) * a3, n) / w
    return np.bincount(lab, e * a3, n) / w + 20 * np.minimum(flip, 1 - flip)


def _mark_seams(me, lab):
    bm = bmesh.new()
    bm.from_mesh(me)
    bm.faces.ensure_lookup_table()
    for e in bm.edges:
        e.seam = bool(len(e.link_faces) != 2 or lab[e.link_faces[0].index] != lab[e.link_faces[1].index])
    bm.to_mesh(me)
    bm.free()


def _halve(lab, bad, ctr, area):
    """Cuts charts in two across their longest axis."""
    lab = lab.copy()
    for k in bad:
        f = np.flatnonzero(lab == k)
        c = ctr[f] - np.average(ctr[f], axis=0, weights=area[f])
        axis = np.linalg.eigh((c * area[f, None]).T @ c)[1][:, -1]
        x = c @ axis
        order = np.argsort(x)
        middle = x[order][np.searchsorted(np.cumsum(area[f][order]), area[f].sum() / 2)]
        lab[f[x > middle]] = lab.max() + 1
    return lab


def unwrap(ob, lab, rotations=20, grid=256):
    """Seams along chart borders. Every chart takes the better of two parametrisations, and charts that still
    fold or stretch (ring shaped pieces of a cleft) are cut in two until they lie flat."""
    me = ob.data
    bpy.ops.object.select_all(action='DESELECT')
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    if not me.uv_layers:
        me.uv_layers.new(name='UVMap')
    v, tris = get_verts(me), get_tris(me)
    ctr = v[tris].mean(1).astype(np.float64)
    area = np.empty(len(tris), np.float32)
    me.polygons.foreach_get('area', area)
    best = np.zeros((len(tris), 3, 2), np.float32)
    todo = np.ones(len(tris), bool)
    cost = np.zeros(lab.max() + 1)
    for attempt in range(6):
        _mark_seams(me, lab)
        n = lab.max() + 1
        cost = np.concatenate([cost, np.zeros(n - len(cost))])
        cost[np.unique(lab[todo])] = np.inf
        for method in ('MINIMUM_STRETCH', 'ANGLE_BASED'):
            me.polygons.foreach_set('select', todo)
            me.vertices.foreach_set('select', np.isin(np.arange(len(v)), tris[todo]))
            me.update()
            bpy.ops.object.mode_set(mode='EDIT')
            bpy.context.tool_settings.mesh_select_mode = (False, False, True)
            if method == 'MINIMUM_STRETCH':
                bpy.ops.uv.unwrap(method=method, fill_holes=True, margin=0.0, no_flip=True, iterations=25)
            else:
                bpy.ops.uv.unwrap(method=method, fill_holes=True, margin=0.0)
            bpy.ops.object.mode_set(mode='OBJECT')
            uv = _corner_uvs(me)
            c = np.where(np.isinf(cost), 0, np.inf)
            c[np.unique(lab[todo])] = _chart_cost(v, tris[todo], uv[todo], np.unique(lab[todo], return_inverse=True)[1])
            take = (c < cost) & np.isin(np.arange(n), lab[todo])
            best = np.where((take[lab] & todo)[:, None, None], uv, best)
            cost = np.where(take, c, cost)
            if cost.max() < 1.15:
                break
        bad = np.flatnonzero(cost > 1.6)
        if not len(bad) or attempt == 5:
            break
        cut = _halve(lab, bad, ctr, area)
        todo = np.isin(lab, bad)
        lab = np.unique(cut, return_inverse=True)[1]
        cost = np.zeros(lab.max() + 1)
        kept = ~todo
        ids = np.unique(lab[kept])
        cost[ids] = _chart_cost(v, tris[kept], best[kept], np.unique(lab[kept], return_inverse=True)[1]) if len(ids) else 0
    n = lab.max() + 1
    _, _, s, a3 = _stretch(v, tris, best)
    scale = np.sqrt(np.bincount(lab, a3, n) / np.maximum(np.bincount(lab, np.abs(s) / 2, n), 1e-18))
    packed, fill = chart_pack.pack(best * scale[lab][:, None, None], lab, rotations=rotations, grid=grid)
    me.uv_layers.active.uv.foreach_set('vector', np.ascontiguousarray(packed, np.float32).ravel())
    me.update()
    log('unwrapped', n, 'charts, fill', round(fill, 3), 'worst stretch energy', round(float(cost.max()), 2))


def uv_report(ob):
    """Texel density relative to the mean at area percentiles 2, 10, 50, 90, 98 and anisotropy at 50, 90, 98."""
    me = ob.data
    big, small, s, a3 = _stretch(get_verts(me), get_tris(me), _corner_uvs(me))
    total = a3.sum()

    def percentiles(x, at):
        order = np.argsort(x)
        cum = np.cumsum(a3[order]) / total
        return [round(float(x[order][min(np.searchsorted(cum, p), len(x) - 1)]), 2) for p in at]

    fill = float(np.abs(s).sum() / 2)
    density = np.sqrt(big * small) / math.sqrt(fill / total)
    return dict(area=float(total), fill=round(fill, 3), density=percentiles(density, (0.02, 0.1, 0.5, 0.9, 0.98)),
                anisotropy=percentiles(big / small, (0.5, 0.9, 0.98)), flipped=int(min((s > 0).sum(), (s < 0).sum())))


# ------------------------------------------------------------------ bake

def _emission_material(name, build):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    out = nt.nodes.new('ShaderNodeOutputMaterial')
    em = nt.nodes.new('ShaderNodeEmission')
    nt.links.new(build(nt), em.inputs['Color'])
    nt.links.new(em.outputs[0], out.inputs['Surface'])
    return m


def attribute_material(name, attr):
    def build(nt):
        a = nt.nodes.new('ShaderNodeAttribute')
        a.attribute_name = attr
        return a.outputs['Color']
    return _emission_material(name, build)


def image_material(name, path, non_color):
    def build(nt):
        n = nt.nodes.new('ShaderNodeTexImage')
        n.image = bpy.data.images.load(path, check_existing=True)
        # Raw values in, raw values out: conversion happens in the exporter.
        n.image.colorspace_settings.name = 'Non-Color'
        return n.outputs['Color']
    return _emission_material(name, build)


def ao_material(name, distance, samples=16):
    def build(nt):
        a = nt.nodes.new('ShaderNodeAmbientOcclusion')
        a.inputs['Distance'].default_value = distance
        a.samples = samples
        # The low mesh overlaps the dense one and must not shade it.
        a.only_local = True
        return a.outputs['Color']
    return _emission_material(name, build)


def normal_material(name, normal_map=None, strength=1.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    if normal_map:
        nt = m.node_tree
        im = nt.nodes.new('ShaderNodeTexImage')
        im.image = bpy.data.images.load(normal_map, check_existing=True)
        im.image.colorspace_settings.name = 'Non-Color'
        nm = nt.nodes.new('ShaderNodeNormalMap')
        nm.inputs['Strength'].default_value = strength
        nt.links.new(im.outputs['Color'], nm.inputs['Color'])
        nt.links.new(nm.outputs['Normal'], nt.nodes['Principled BSDF'].inputs['Normal'])
    return m


def bake(low, high, material, kind, res, cage, samples=1, margin=24):
    """Bakes `high` onto `low`. Returns float32 (res, res, 4), row 0 at v = 0."""
    sc = bpy.context.scene
    sc.cycles.samples = samples
    sc.cycles.use_denoising = False
    sc.cycles.use_adaptive_sampling = False
    img = bpy.data.images.new('bake', res, res, alpha=True, float_buffer=True, is_data=True)
    img.generated_color = (0, 0, 0, 0)
    tgt = bpy.data.materials.new('target')
    tgt.use_nodes = True
    node = tgt.node_tree.nodes.new('ShaderNodeTexImage')
    node.image = img
    tgt.node_tree.nodes.active = node
    low.data.materials.clear()
    low.data.materials.append(tgt)
    high.data.materials.clear()
    high.data.materials.append(material)
    bpy.ops.object.select_all(action='DESELECT')
    high.hide_render = False
    high.select_set(True)
    low.select_set(True)
    bpy.context.view_layer.objects.active = low
    b = sc.render.bake
    b.use_selected_to_active = True
    b.use_cage = False
    b.cage_extrusion = cage
    b.max_ray_distance = cage * 2.5
    b.margin = margin
    b.margin_type = 'ADJACENT_FACES'
    b.use_clear = True
    b.normal_space = 'OBJECT'
    bpy.ops.object.bake(type=kind)
    px = np.empty(res * res * 4, np.float32)
    img.pixels.foreach_get(px)
    bpy.data.images.remove(img)
    bpy.data.materials.remove(tgt)
    return px.reshape(res, res, 4)


def coverage(low, res):
    """Texels covered by charts, as uint8."""
    img = bpy.data.images.new('cov', res, res, alpha=True, float_buffer=True, is_data=True)
    img.generated_color = (0, 0, 0, 0)
    m = _emission_material('one', lambda nt: _rgb(nt, (1, 1, 1, 1)))
    node = m.node_tree.nodes.new('ShaderNodeTexImage')
    node.image = img
    m.node_tree.nodes.active = node
    low.data.materials.clear()
    low.data.materials.append(m)
    bpy.ops.object.select_all(action='DESELECT')
    low.select_set(True)
    bpy.context.view_layer.objects.active = low
    b = bpy.context.scene.render.bake
    b.use_selected_to_active = False
    b.margin = 0
    bpy.context.scene.cycles.samples = 1
    bpy.ops.object.bake(type='EMIT')
    px = np.empty(res * res * 4, np.float32)
    img.pixels.foreach_get(px)
    bpy.data.images.remove(img)
    return (px.reshape(res, res, 4)[:, :, 0] > 0.5).astype(np.uint8)


def _rgb(nt, c):
    n = nt.nodes.new('ShaderNodeRGB')
    n.outputs[0].default_value = c
    return n.outputs[0]
