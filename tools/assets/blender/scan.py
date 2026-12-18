"""blender -b -P scan.py -- config.json out_dir

A scan that is used as it is (shell, driftwood): keeps mesh and UV layout, converts the tangent space
normal map to object space and adds occlusion, so that it goes through the same runtime path as the stones.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy
import numpy as np
import bake as bk
from export import Writer, encode_normals
from kit import *

cfg = json.load(open(args()[0], encoding='utf8'))
res = cfg['texture']
reset()
bpy.ops.import_scene.gltf(filepath=cfg['gltf'])
obs = [o for o in bpy.data.objects if o.type == 'MESH']
name = cfg['source'].get('object')
ob = next(o for o in obs if o.name == name) if name else max(obs, key=lambda o: len(o.data.polygons))
paths = {}
for node in ob.data.materials[0].node_tree.nodes:
    if node.type == 'TEX_IMAGE' and node.image:
        p = bpy.path.abspath(node.image.filepath)
        for key in ('diff', 'nor_gl', 'arm'):
            if f'_{key}' in os.path.basename(p):
                paths[key] = p

# World transform, rotation and target size go into the vertices.
v = get_verts(ob.data)
m = np.array(ob.matrix_world)
v = (v @ m[:3, :3].T + m[:3, 3]) @ rotation(cfg['source'].get('rotate', [0, 0, 0])).T
v = v * np.array(cfg['source'].get('stretch', [1, 1, 1]))
v -= (v.min(0) + v.max(0)) / 2
v *= cfg['size'] / np.max(v.max(0) - v.min(0))
ob.parent = None
ob.matrix_world.identity()
ob.data.vertices.foreach_set('co', v.astype(np.float32).ravel())
if ob.data.has_custom_normals:
    with bpy.context.temp_override(object=ob, active_object=ob, selected_editable_objects=[ob]):
        bpy.ops.mesh.customdata_custom_splitnormals_clear()
for o in obs:
    if o is not ob:
        bpy.data.objects.remove(o, do_unlink=True)
# Weld the seam duplicates so that the smooth normals are continuous, UVs live on the corners.
import bmesh
bm = bmesh.new()
bm.from_mesh(ob.data)
bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-6)
bm.to_mesh(ob.data)
bm.free()
ob.data.polygons.foreach_set('use_smooth', [True] * len(ob.data.polygons))
for a in [a for a in ob.data.attributes if a.name == 'sharp_edge']:
    ob.data.attributes.remove(a)
ob.data.update()
if cfg.get('lod0') and len(ob.data.polygons) > cfg['lod0']:
    md = ob.modifiers.new('d', 'DECIMATE')
    md.ratio = cfg['lod0'] / len(ob.data.polygons)
    apply_modifiers(ob)

uv = np.empty(len(ob.data.loops) * 2, np.float32)
ob.data.uv_layers.active.uv.foreach_get('vector', uv)
uv = uv.reshape(-1, 2)
log(cfg['id'], len(ob.data.polygons), 'faces, uv range', uv.min(0), uv.max(0), bk.uv_report(ob))


def self_bake(material, kind, samples):
    """Bakes the object onto itself with its own UV map."""
    img = bpy.data.images.new('bake', res * 2, res * 2, alpha=True, float_buffer=True, is_data=True)
    node = material.node_tree.nodes.new('ShaderNodeTexImage')
    node.image = img
    material.node_tree.nodes.active = node
    ob.data.materials.clear()
    ob.data.materials.append(material)
    bpy.ops.object.select_all(action='DESELECT')
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    sc = cycles(samples)
    sc.cycles.use_denoising = False
    b = sc.render.bake
    b.use_selected_to_active = False
    b.margin = 24
    b.normal_space = 'OBJECT'
    bpy.ops.object.bake(type=kind)
    px = np.empty(res * res * 16, np.float32)
    img.pixels.foreach_get(px)
    px = px.reshape(res * 2, res * 2, 4)
    return px.reshape(res, 2, res, 2, 4).mean((1, 3))


def resized(img):
    k = img.shape[0] // res
    assert k >= 1 and img.shape[0] == res * k, 'source texture smaller than the target'
    return img.reshape(res, k, res, k, 3).mean((1, 3))


nrm = self_bake(bk.normal_material('n', paths['nor_gl'], cfg.get('normalStrength', 1.0)), 'NORMAL', 1)
ao = self_bake(bk.ao_material('ao', 0.3 * cfg['size']), 'EMIT', 24)
albedo = resized(load_image(paths['diff'], True))
lum = albedo @ np.array([0.2126, 0.7152, 0.0722], np.float32)
t = cfg.get('tone', {})
albedo = (lum[:, :, None] + (albedo - lum[:, :, None]) * t.get('saturation', 1.0)) * t.get('gain', 1.0)
albedo = albedo * np.array(t.get('tint', [1, 1, 1]), np.float32)
arm = resized(load_image(paths['arm'], False))
half = np.full((res, res, 1), 0.5, np.float32)
w = Writer(args()[1])
w.maps(np.concatenate([np.clip(albedo, 0.01, 0.85), half], 2), encode_normals(nrm),
       np.concatenate([np.minimum(ao[:, :, :1], arm[:, :, :1]), np.clip(arm[:, :, 1:2] + t.get('roughness', 0.0), 0.15, 0.98), half, half * 0], 2),
       bk.coverage(ob, res))
w.mesh(ob)
w.meta(id=cfg['id'], triangles=len(get_tris(ob.data)), texture=res)
log('done')
