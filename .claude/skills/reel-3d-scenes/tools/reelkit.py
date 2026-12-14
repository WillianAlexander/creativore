# reelkit — reusable procedural kit for headless Blender films. A film script imports it, registers shots and calls
# main(); the kit owns materials, primitives, living beings, light, camera and the frame loop.
#   blender -b --factory-startup -P film.py -- --timeline <timeline.json> --film <film.json> --out <dir>
#           [--sections a,b] [--step 1] [--scale 100] [--engine eevee|cycles] [--samples 32]
# Every frame is posed directly from Python (no keyframes): existing frames are kept, so a run can stop and resume.
import bpy, sys, os, json, math, random
from mathutils import Vector
from mathutils.bvhtree import BVHTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import reelplan  # noqa: E402

FPS = 24
argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []


def arg(name, default=None):
    return argv[argv.index(name) + 1] if name in argv else default


STEP = int(arg('--step', '1'))
SCALE = int(arg('--scale', '100'))
ENGINE = arg('--engine', 'eevee')
SAMPLES = int(arg('--samples', '32'))
CHECK = '--check' in argv

# ───────────────────────── math ─────────────────────────


def clamp(x, a=0.0, b=1.0):
    return max(a, min(b, x))


def ease(x):
    x = clamp(x)
    return x * x * (3 - 2 * x)


def seg(t, a, b):
    """0 before a, 1 after b, eased in between."""
    return ease((t - a) / (b - a)) if b > a else float(t >= b)


def out_cubic(x):
    x = clamp(x)
    return 1 - (1 - x) ** 3


def lerp(a, b, k):
    return a + (b - a) * k


def vlerp(a, b, k):
    return Vector(a).lerp(Vector(b), k)


# ───────────────────────── materials ─────────────────────────
# name: (base colour, roughness, metallic[, texture kind]). A film may add entries to PALETTE before main().
PALETTE = {
    'marble': ((0.80, 0.74, 0.62), 0.55, 0), 'marble2': ((0.68, 0.61, 0.49), 0.6, 0),
    'rock': ((0.42, 0.35, 0.27), 0.9, 0), 'rockdark': ((0.27, 0.23, 0.19), 0.95, 0),
    'sand': ((0.52, 0.40, 0.24), 0.95, 0), 'road': ((0.62, 0.51, 0.34), 0.95, 0),
    'grass': ((0.20, 0.33, 0.12), 0.95, 0), 'water': ((0.10, 0.27, 0.42), 0.15, 0),
    'wood': ((0.27, 0.15, 0.07), 0.8, 0), 'rope': ((0.55, 0.42, 0.22), 0.9, 0),
    'iron': ((0.05, 0.05, 0.06), 0.45, 0.9), 'lead': ((0.55, 0.58, 0.63), 0.25, 1.0),
    'bronze': ((0.55, 0.33, 0.12), 0.35, 1.0), 'cut': ((0.16, 0.13, 0.10), 0.9, 0),
    'roof': ((0.52, 0.20, 0.10), 0.8, 0), 'brick': ((0.50, 0.24, 0.15), 0.85, 0),
    'tunic': ((0.80, 0.74, 0.62), 0.9, 0), 'tunic2': ((0.55, 0.16, 0.10), 0.9, 0), 'tunic3': ((0.66, 0.47, 0.16), 0.9, 0),
    'skin': ((0.55, 0.33, 0.22), 0.8, 0), 'hair': ((0.07, 0.045, 0.03), 0.85, 0), 'sandal': ((0.20, 0.12, 0.06), 0.85, 0),
    'ox': ((0.62, 0.50, 0.36), 0.85, 0), 'oxdark': ((0.16, 0.12, 0.09), 0.85, 0), 'horn': ((0.78, 0.72, 0.60), 0.5, 0),
    'tree': ((0.06, 0.17, 0.08), 0.9, 0),
}
M = {}


# Procedural surface for a material, by name. All are built from noise in object space plus a per-object random
# offset, so a texture travels with its object and two copies of the same block never show the same pattern.
TEXTURE = {
    'marble': 'marble', 'marble2': 'marble', 'rock': 'stone', 'rockdark': 'stone', 'brick': 'stone',
    'sand': 'ground', 'road': 'ground', 'grass': 'ground', 'wood': 'wood', 'roof': 'tiles', 'ox': 'hide',
}
TEXTURES = '--flat' not in argv         # --flat renders plain colours (faster to judge shapes and motion)


def _sock(node, name, index):
    return node.inputs[name] if name in node.inputs else node.inputs[index]


def _coords(nt):
    tc = nt.nodes.new('ShaderNodeTexCoord')
    oi = nt.nodes.new('ShaderNodeObjectInfo')
    k = nt.nodes.new('ShaderNodeMath')
    k.operation = 'MULTIPLY'
    k.inputs[1].default_value = 173.0
    nt.links.new(oi.outputs['Random'], k.inputs[0])
    xyz = nt.nodes.new('ShaderNodeCombineXYZ')
    for i in range(3):
        nt.links.new(k.outputs[0], xyz.inputs[i])
    add = nt.nodes.new('ShaderNodeVectorMath')
    add.operation = 'ADD'
    nt.links.new(tc.outputs['Object'], add.inputs[0])
    nt.links.new(xyz.outputs[0], add.inputs[1])
    return add.outputs[0]


def _noise(nt, vec, scale, detail=4.0, rough=0.55, distortion=0.0, stretch=None):
    if stretch:
        mp = nt.nodes.new('ShaderNodeMapping')
        mp.inputs['Scale'].default_value = stretch
        nt.links.new(vec, mp.inputs['Vector'])
        vec = mp.outputs[0]
    n = nt.nodes.new('ShaderNodeTexNoise')
    nt.links.new(vec, n.inputs['Vector'])
    _sock(n, 'Scale', 2).default_value = scale
    _sock(n, 'Detail', 3).default_value = detail
    _sock(n, 'Roughness', 4).default_value = rough
    _sock(n, 'Distortion', 6).default_value = distortion
    return n.outputs[0]


def _math(nt, op, a, b=None, clamp_=False):
    m = nt.nodes.new('ShaderNodeMath')
    m.operation = op
    m.use_clamp = clamp_
    for i, v in enumerate((a, b)):
        if v is None:
            continue
        if isinstance(v, (int, float)):
            m.inputs[i].default_value = v
        else:
            nt.links.new(v, m.inputs[i])
    return m.outputs[0]


def _mix(nt, fac, a, b):
    """Colour mix; a and b are colours (tuples) or sockets, fac a number or a socket."""
    m = nt.nodes.new('ShaderNodeMix')
    m.data_type = 'RGBA'
    for sock, v in ((m.inputs[0], fac), (m.inputs[6], a), (m.inputs[7], b)):
        if isinstance(v, (int, float)):
            sock.default_value = v
        elif isinstance(v, tuple):
            sock.default_value = (*v, 1)
        else:
            nt.links.new(v, sock)
    return m.outputs[2]


def _bump(nt, bsdf, height, strength, distance=0.05):
    b = nt.nodes.new('ShaderNodeBump')
    b.inputs['Strength'].default_value = strength
    b.inputs['Distance'].default_value = distance
    nt.links.new(height, b.inputs['Height'])
    nt.links.new(b.outputs[0], bsdf.inputs['Normal'])


def _shade(c, k):
    return tuple(min(1.0, x * k) for x in c)


def texture(m, bsdf, kind, c):
    nt = m.node_tree
    v = _coords(nt)
    if kind == 'marble':                         # soft clouding and thin darker veins, almost no relief
        cloud = _mix(nt, _noise(nt, v, 0.35, 3.0), _shade(c, 0.90), _shade(c, 1.07))
        band = _math(nt, 'ABSOLUTE', _math(nt, 'SUBTRACT', _noise(nt, v, 0.34, 5.0, 0.6, 1.4), 0.5))
        vein = _math(nt, 'SUBTRACT', 1.0, _math(nt, 'DIVIDE', band, 0.022), True)
        col = _mix(nt, _math(nt, 'MULTIPLY', vein, 0.38), cloud, (c[0] * 0.55, c[1] * 0.53, c[2] * 0.52))
        _bump(nt, bsdf, _noise(nt, v, 9.0, 2.0), 0.06)
    elif kind == 'stone':                        # broken rock: strong patches and a rough surface
        col = _mix(nt, _noise(nt, v, 0.55, 6.0, 0.65), _shade(c, 0.66), _shade(c, 1.22))
        col = _mix(nt, _math(nt, 'MULTIPLY', _noise(nt, v, 5.0, 2.0), 0.35), col, _shade(c, 0.8))
        _bump(nt, bsdf, _noise(nt, v, 2.6, 8.0, 0.7), 0.55, 0.12)
    elif kind == 'ground':                       # large patches of lighter and darker earth, fine grain
        col = _mix(nt, _noise(nt, v, 0.07, 5.0, 0.6), _shade(c, 0.78), _shade(c, 1.16))
        col = _mix(nt, _math(nt, 'MULTIPLY', _noise(nt, v, 3.5, 3.0), 0.30), col, _shade(c, 0.82))
        _bump(nt, bsdf, _noise(nt, v, 6.0, 4.0, 0.7), 0.22, 0.04)
    elif kind == 'wood':                         # grain running along the piece
        g = _noise(nt, v, 1.0, 4.0, 0.6, 0.4, stretch=(13.0, 13.0, 0.9))
        col = _mix(nt, g, _shade(c, 0.66), _shade(c, 1.26))
        _bump(nt, bsdf, g, 0.25, 0.02)
    elif kind == 'tiles':                        # rows of roof tiles running down the slope
        w = nt.nodes.new('ShaderNodeTexWave')
        w.wave_type = 'BANDS'
        w.bands_direction = 'X'
        nt.links.new(v, w.inputs['Vector'])
        _sock(w, 'Scale', 1).default_value = 2.6
        _sock(w, 'Distortion', 2).default_value = 0.6
        col = _mix(nt, w.outputs[0], _shade(c, 0.72), _shade(c, 1.12))
        col = _mix(nt, _math(nt, 'MULTIPLY', _noise(nt, v, 1.4, 3.0), 0.35), col, _shade(c, 0.8))
        _bump(nt, bsdf, w.outputs[0], 0.5, 0.06)
    elif kind == 'hide':                         # a living coat is never one flat colour
        col = _mix(nt, _noise(nt, v, 2.2, 3.0), _shade(c, 0.86), _shade(c, 1.08))
    else:
        return
    nt.links.new(col, bsdf.inputs['Base Color'])


def mat(name, color, rough=0.75, metal=0.0, tex=None):
    m = bpy.data.materials.new(name)
    try:
        m.use_nodes = True
    except Exception:
        pass
    nt = m.node_tree
    bsdf = next((n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED'), None)
    if bsdf is None:
        nt.nodes.clear()
        bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')
        o = nt.nodes.new('ShaderNodeOutputMaterial')
        nt.links.new(bsdf.outputs[0], o.inputs[0])
    bsdf.inputs['Base Color'].default_value = (*color, 1)
    bsdf.inputs['Roughness'].default_value = rough
    bsdf.inputs['Metallic'].default_value = metal
    if rough >= 0.8:                            # matte ground, cloth and hide: no sky sheen at grazing angles
        for key in ('Specular IOR Level', 'Specular'):
            if key in bsdf.inputs:
                bsdf.inputs[key].default_value = 0.15
                break
    m.diffuse_color = (*color, 1)
    kind = tex or TEXTURE.get(name)
    if kind and TEXTURES:
        try:
            texture(m, bsdf, kind, color)
        except Exception as ex:                  # a renamed socket in a new Blender must not stop a film
            print(f'REEL_WARN texture {name} ({kind}): {ex}', flush=True)
    M[name] = m
    return m


def materials():
    M.clear()
    for name, spec in PALETTE.items():          # (colour, roughness, metallic[, texture kind])
        mat(name, *spec)


# ───────────────────────── primitives ─────────────────────────
def link(o):
    bpy.context.scene.collection.objects.link(o)
    return o


def active():
    return bpy.context.active_object


def smooth(o, sides_only=True):
    """Smooth shading; with sides_only the flat end caps of a cylinder stay crisp."""
    for p in o.data.polygons:
        p.use_smooth = (len(p.vertices) == 4) if sides_only else True
    return o


def box(name, size, loc, m, bevel=0.03, parent=None):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc)
    o = active()
    o.name = name
    o.scale = size
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    if bevel:
        b = o.modifiers.new('bevel', 'BEVEL')
        b.width = bevel
        b.segments = 2
    o.data.materials.append(M[m])
    if parent:
        o.parent = parent
    return o


def cyl(name, r, h, loc, m, verts=20, r2=None, axis='Z', parent=None):
    """Cylinder or cone frustum (r at the low end of the axis, r2 at the high end)."""
    bpy.ops.mesh.primitive_cone_add(vertices=verts, radius1=r, radius2=r if r2 is None else r2, depth=h, location=loc)
    o = active()
    o.name = name
    if axis == 'X':
        o.rotation_euler = (0, math.radians(90), 0)
    elif axis == 'Y':
        o.rotation_euler = (math.radians(-90), 0, 0)
    if axis != 'Z':
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=False)
    o.data.materials.append(M[m])
    if parent:
        o.parent = parent
    return o


def ball(name, r, loc, m, parent=None, scale=(1, 1, 1)):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=18, ring_count=10, radius=r, location=loc)
    o = active()
    o.name = name
    o.scale = scale
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    o.data.materials.append(M[m])
    if parent:
        o.parent = parent
    return smooth(o, False)


def copy(o, loc, parent=None):
    """Linked duplicate (shares the mesh): cheap way to place many identical pieces."""
    c = o.copy()
    c.location = loc
    link(c)
    if parent:
        c.parent = parent
    return c


def empty(name, loc=(0, 0, 0), parent=None):
    e = bpy.data.objects.new(name, None)
    e.location = loc
    if parent:
        e.parent = parent
    return link(e)


def bar(name, r, m, verts=8, r2=None, parent=None):
    """Unit-length rod along Z, posed with stretch(): ropes, beams, struts."""
    bpy.ops.mesh.primitive_cone_add(vertices=verts, radius1=r, radius2=r if r2 is None else r2, depth=1, location=(0, 0, 0))
    o = active()
    o.name = name
    o.rotation_mode = 'QUATERNION'
    o.data.materials.append(M[m])
    if parent:
        o.parent = parent
    return o


def stretch(o, a, b):
    """Pose a bar() between two points (in its parent's space)."""
    a, b = Vector(a), Vector(b)
    d = b - a
    o.location = (a + b) / 2
    o.rotation_quaternion = d.to_track_quat('Z', 'Y')
    o.scale = (1, 1, max(d.length, 1e-4))


def rod(name, a, b, r, m, r2=None, parent=None, verts=10):
    """A fixed bar between two points, smooth shaded."""
    o = bar(name, r, m, verts, r2, parent)
    stretch(o, a, b)
    return smooth(o)


def mesh(name, verts, faces, loc, mats):
    """Custom mesh from points and faces; mats: material names, faces use index 0 unless reassigned by the caller."""
    me = bpy.data.meshes.new(name)
    me.from_pydata(verts, [], faces)
    me.update()
    o = link(bpy.data.objects.new(name, me))
    o.location = loc
    for m in mats:
        me.materials.append(M[m])
    return o


# ───────────────────────── living beings ─────────────────────────
# Rules these builders follow (see references/beings.md): a jointed hierarchy, a readable silhouette, smooth organic
# surfaces, and motion driven by distance travelled so feet never slide. Every being faces +X at rotation 0.
POSES = {                       # shoulder L/R, elbow L/R (radians about Y; negative swings forward)
    'stand': (0.10, -0.08, -0.25, -0.20),
    'work': (-1.05, -0.95, -0.55, -0.65),
    'point': (0.08, -1.35, -0.2, -0.25),
    'carry': (-0.75, -0.75, -1.2, -1.2),
    'walk': (0.0, 0.0, -0.35, -0.35),
}
HUMAN_STRIDE = 1.55             # units travelled per full walk cycle at scale 1
OX_STRIDE = 1.45


def human(loc, look=None, rot=0.0, tunic='tunic', s=0.62, pose='stand', parent=None):
    """A jointed figure 1.75 units tall: legs with knees, belted tunic, arms with elbows, head with hair.
    Returns its joints: root, hipL/R, kneeL/R, shL/R, elL/R."""
    if look is not None:
        rot = math.atan2(look[1] - loc[1], look[0] - loc[0])
    root = empty('human', loc, parent)
    root.rotation_euler = (0, 0, rot)
    root.scale = (s, s, s)
    j = {'root': root, 's': s}
    for side, sy in (('L', 1), ('R', -1)):
        hip = empty('hip', (0, sy * 0.105, 0.93), root)
        smooth(cyl('thigh', 0.072, 0.46, (0, 0, -0.23), 'skin', 12, 0.094, parent=hip))
        knee = empty('knee', (0, 0, -0.46), hip)
        ball('kneecap', 0.074, (0, 0, 0), 'skin', knee)
        smooth(cyl('shin', 0.052, 0.42, (0, 0, -0.21), 'skin', 12, 0.070, parent=knee))
        box('foot', (0.27, 0.11, 0.07), (0.06, 0, -0.435), 'sandal', 0.02, knee)
        j['hip' + side], j['knee' + side] = hip, knee
        sh = empty('shoulder', (0, sy * 0.265, 1.385), root)
        ball('deltoid', 0.078, (0, 0, 0), tunic, sh)
        smooth(cyl('upper', 0.052, 0.30, (0, 0, -0.15), 'skin', 10, 0.064, parent=sh))
        el = empty('elbow', (0, 0, -0.30), sh)
        smooth(cyl('fore', 0.042, 0.28, (0, 0, -0.14), 'skin', 10, 0.052, parent=el))
        ball('hand', 0.056, (0, 0, -0.31), 'skin', el, (1, 0.75, 1.15))
        j['sh' + side], j['el' + side] = sh, el
    smooth(cyl('skirt', 0.315, 0.50, (0, 0, 0.80), tunic, 18, 0.215, parent=root))
    smooth(cyl('chest', 0.215, 0.36, (0, 0, 1.23), tunic, 18, 0.255, parent=root))
    ball('shoulders', 0.255, (0, 0, 1.40), tunic, root, (0.72, 1.0, 0.36))
    smooth(cyl('belt', 0.228, 0.055, (0, 0, 1.05), 'sandal', 18, parent=root))
    smooth(cyl('neck', 0.058, 0.12, (0, 0, 1.47), 'skin', 10, parent=root))
    ball('head', 0.125, (0.01, 0, 1.615), 'skin', root, (0.95, 0.88, 1.12))
    ball('hair', 0.132, (-0.022, 0, 1.655), 'hair', root, (0.96, 0.92, 0.86))
    box('nose', (0.05, 0.035, 0.06), (0.125, 0, 1.60), 'skin', 0.012, root)
    j['pose'] = POSES[pose]
    human_pose(j)
    return j


def human_pose(j, pose=None):
    a = POSES[pose] if pose else j['pose']
    j['pose'] = a
    j['shL'].rotation_euler = (0.10, a[0], 0)
    j['shR'].rotation_euler = (-0.10, a[1], 0)
    j['elL'].rotation_euler = (0, a[2], 0)
    j['elR'].rotation_euler = (0, a[3], 0)


def human_walk(j, distance, amp=0.42, arms=True):
    """Pose a walk from the distance travelled (world units), so the feet keep pace with the ground."""
    p = math.tau * distance / (HUMAN_STRIDE * j['s'])
    for side, ph in (('L', 0.0), ('R', math.pi)):
        k = math.sin(p + ph)
        j['hip' + side].rotation_euler = (0, -amp * k, 0)
        j['knee' + side].rotation_euler = (0, 0.95 * max(0.0, math.cos(p + ph)) + 0.05, 0)
    if arms:
        k = math.sin(p)
        j['shL'].rotation_euler = (0.10, amp * 0.8 * k, 0)
        j['shR'].rotation_euler = (-0.10, -amp * 0.8 * k, 0)


def human_idle(j, t, seed=0.0):
    """Small breathing movement so a standing figure never looks frozen. Use a different seed per figure."""
    a = j['pose']
    j['shL'].rotation_euler = (0.10, a[0] + 0.05 * math.sin(t * 1.7 + seed), 0)
    j['shR'].rotation_euler = (-0.10, a[1] + 0.05 * math.sin(t * 1.3 + seed + 1.0), 0)
    j['root'].rotation_euler[1] = 0.012 * math.sin(t * 1.1 + seed)


def ox(loc, rot=0.0, s=0.8, parent=None, coat='ox'):
    """A draught ox about 1.45 units at the withers: barrel body, hump, dewlap, neck and head with horns and ears,
    four legs with knees and hooves, a tail. Returns its joints: root, trunk, neck, head, tail, legs[(hip, knee, phase)]."""
    root = empty('ox', loc, parent)
    root.rotation_euler = (0, 0, rot)
    root.scale = (s, s, s)
    trunk = empty('trunk', (0, 0, 1.06), root)
    b = smooth(cyl('barrel', 0.37, 1.45, (0, 0, 0.03), coat, 20, 0.36, axis='X', parent=trunk))
    b.scale = (1, 1, 1.12)
    ball('chest', 0.40, (0.72, 0, 0.0), coat, trunk, (1.0, 0.94, 1.14))
    ball('rump', 0.39, (-0.72, 0, 0.05), coat, trunk, (1.0, 0.96, 1.10))
    ball('withers', 0.24, (0.52, 0, 0.38), coat, trunk, (1.35, 0.80, 0.80))
    ball('dewlap', 0.17, (0.98, 0, -0.30), coat, trunk, (1.25, 0.45, 1.25))
    ball('hipbone', 0.16, (-0.78, 0, 0.36), coat, trunk, (1.1, 1.6, 0.6))
    neck = empty('neck', (0.96, 0, 0.24), trunk)
    neck.rotation_euler = (0, 0.30, 0)
    smooth(cyl('neck', 0.27, 0.58, (0.27, 0, 0), coat, 16, 0.19, axis='X', parent=neck))
    head = empty('head', (0.56, 0, 0.0), neck)
    head.rotation_euler = (0, 0.18, 0)
    ball('skull', 0.20, (0.08, 0, 0.02), coat, head, (1.25, 0.92, 0.98))
    smooth(cyl('muzzle', 0.15, 0.34, (0.36, 0, -0.05), coat, 14, 0.115, axis='X', parent=head))
    ball('nose', 0.108, (0.53, 0, -0.055), 'oxdark', head, (0.8, 1.0, 0.9))
    for sy in (-1, 1):
        ball('ear', 0.09, (-0.02, sy * 0.26, 0.07), coat, head, (0.5, 1.5, 0.6))
        ball('eye', 0.034, (0.20, sy * 0.155, 0.08), 'oxdark', head)
        rod('horn', (0.02, sy * 0.13, 0.17), (0.02, sy * 0.36, 0.27), 0.055, 'horn', 0.042, head)
        rod('horn', (0.02, sy * 0.36, 0.27), (0.12, sy * 0.44, 0.50), 0.042, 'horn', 0.008, head)
    tail = empty('tail', (-1.10, 0, 0.30), trunk)
    rod('tail', (0, 0, 0), (-0.06, 0, -0.78), 0.032, coat, 0.022, tail)
    ball('tuft', 0.075, (-0.065, 0, -0.84), 'oxdark', tail, (0.8, 0.8, 1.5))
    legs = []
    # lateral-sequence walk: left hind, left fore, right hind, right fore, a quarter cycle apart
    for lx, sy, ph in ((-0.62, 1, 0.0), (0.62, 1, 0.25), (-0.62, -1, 0.5), (0.62, -1, 0.75)):
        hip = empty('hip', (lx, sy * 0.22, 1.02), root)
        ball('joint', 0.165 if lx > 0 else 0.185, (0, 0, 0.02), coat, hip, (1.0, 0.8, 1.2))
        smooth(cyl('upper', 0.075, 0.50, (0, 0, -0.25), coat, 12, 0.125, parent=hip))
        knee = empty('knee', (0, 0, -0.50), hip)
        ball('knee', 0.082, (0, 0, 0), coat, knee)
        smooth(cyl('lower', 0.055, 0.42, (0, 0, -0.21), coat, 12, 0.068, parent=knee))
        smooth(cyl('hoof', 0.080, 0.10, (0, 0, -0.47), 'oxdark', 12, 0.062, parent=knee))
        legs.append((hip, knee, ph * math.tau))
    return {'root': root, 's': s, 'trunk': trunk, 'neck': neck, 'head': head, 'tail': tail, 'legs': legs}


def ox_walk(j, distance, t=0.0, amp=0.34):
    """Pose a four-beat walk from the distance travelled; t (seconds) drives the tail and ears independently."""
    p = math.tau * distance / (OX_STRIDE * j['s'])
    for hip, knee, ph in j['legs']:
        hip.rotation_euler = (0, -amp * math.sin(p + ph), 0)
        knee.rotation_euler = (0, 0.75 * max(0.0, math.cos(p + ph)) ** 1.5 + 0.04, 0)   # lift the hoof on the swing
    j['trunk'].location.z = 1.06 + 0.018 * math.sin(2 * p)
    j['trunk'].rotation_euler = (0.02 * math.sin(p), 0, 0)
    j['neck'].rotation_euler = (0, 0.30 + 0.07 * math.sin(2 * p + 0.8), 0)
    j['tail'].rotation_euler = (0.35 * math.sin(t * 2.3), 0.10 + 0.08 * math.sin(t * 3.1), 0)


def ox_idle(j, t, seed=0.0):
    j['neck'].rotation_euler = (0, 0.36 + 0.06 * math.sin(t * 0.9 + seed), 0)
    j['head'].rotation_euler = (0.05 * math.sin(t * 0.7 + seed), 0.18, 0)
    j['tail'].rotation_euler = (0.45 * math.sin(t * 2.1 + seed), 0.10, 0)


# ───────────────────────── scenery ─────────────────────────
def cypress(loc, h=5.0):
    cyl('trunk', 0.14, 1.0, (loc[0], loc[1], loc[2] + 0.5), 'wood', 8)
    cyl('cypress', 0.75, h, (loc[0], loc[1], loc[2] + 1.0 + h / 2), 'tree', 10, 0.02)


def boulder(loc, size, m='rockdark', seed=None):
    r = random.Random(seed) if seed is not None else random
    o = box('boulder', (size, size * r.uniform(0.6, 1.3), size * r.uniform(0.5, 1.0)), loc, m, size * 0.06)
    o.rotation_euler = (r.uniform(-0.3, 0.3), r.uniform(-0.3, 0.3), r.uniform(0, 3))
    return o


def ground(size=600, z=0.0, m='sand'):
    bpy.ops.mesh.primitive_plane_add(size=size, location=(0, 0, z))
    active().data.materials.append(M[m])
    return active()


# ───────────────────────── camera and light ─────────────────────────
CAM = None


def camera(lens=35):
    global CAM
    cd = bpy.data.cameras.new('cam')
    cd.lens = lens
    cd.clip_end = 2000
    CAM = link(bpy.data.objects.new('cam', cd))
    CAM.rotation_mode = 'QUATERNION'
    bpy.context.scene.camera = CAM
    return CAM


def aim(pos, target):
    CAM.location = pos
    CAM.rotation_quaternion = (Vector(target) - Vector(pos)).to_track_quat('-Z', 'Y')


def orbit(center, angle_deg, distance, height, target=None):
    """Place the camera on a circle around `center` and aim it at `target` (default: the centre)."""
    a = math.radians(angle_deg)
    aim((center[0] + math.cos(a) * distance, center[1] + math.sin(a) * distance, height), target or center)


LIGHTS = {                      # presets: sun elevation, azimuth, strength, sun colour, zenith colour, sky strength
    'day': (40, -60, 4.3, (1.0, 0.93, 0.80), (0.20, 0.42, 0.85), 0.9),
    'morning': (26, -40, 4.0, (1.0, 0.88, 0.72), (0.28, 0.46, 0.84), 0.85),
    'sunset': (19, -38, 4.6, (1.0, 0.80, 0.60), (0.72, 0.72, 0.86), 0.8),
    'overcast': (55, -60, 1.6, (0.95, 0.96, 1.0), (0.62, 0.66, 0.72), 1.5),
}


def light(preset='day', elev=None, azim=None, strength=None, color=None, sky=None, sky_strength=None, horizon=(0.80, 0.84, 0.88)):
    """One sun and a gradient sky. Strengths are tuned for AgX: do not raise the sun to brighten a scene,
    the view transform washes colours out. Lighten the materials instead."""
    p = LIGHTS[preset]
    elev, azim = p[0] if elev is None else elev, p[1] if azim is None else azim
    strength, color = p[2] if strength is None else strength, color or p[3]
    sky, sky_strength = sky or p[4], p[5] if sky_strength is None else sky_strength
    sc = bpy.context.scene
    ld = bpy.data.lights.new('sun', 'SUN')
    ld.energy = strength * 0.52
    ld.color = color
    ld.angle = math.radians(2.5)
    sun = link(bpy.data.objects.new('sun', ld))
    e, a = math.radians(elev), math.radians(azim)
    d = Vector((math.cos(e) * math.cos(a), math.cos(e) * math.sin(a), math.sin(e)))  # towards the sun
    sun.rotation_mode = 'QUATERNION'
    sun.rotation_quaternion = (-d).to_track_quat('-Z', 'Y')
    w = bpy.data.worlds.new('world')
    try:
        w.use_nodes = True
    except Exception:
        pass
    nt = w.node_tree
    bg = next((n for n in nt.nodes if n.type == 'BACKGROUND'), None)
    if bg is None:
        nt.nodes.clear()
        bg = nt.nodes.new('ShaderNodeBackground')
        o = nt.nodes.new('ShaderNodeOutputWorld')
        nt.links.new(bg.outputs[0], o.inputs[0])
    bg.inputs[0].default_value = (*sky, 1)
    bg.inputs[1].default_value = sky_strength * 0.75
    try:                                        # horizon-to-zenith gradient ('Incoming' z < 0 is above the horizon)
        geo = nt.nodes.new('ShaderNodeNewGeometry')
        sep = nt.nodes.new('ShaderNodeSeparateXYZ')
        mul = nt.nodes.new('ShaderNodeMath')
        mul.operation = 'MULTIPLY'
        mul.inputs[1].default_value = -2.2
        add = nt.nodes.new('ShaderNodeMath')
        add.operation = 'ADD'
        add.inputs[1].default_value = 0.02
        add.use_clamp = True
        mix = nt.nodes.new('ShaderNodeMix')
        mix.data_type = 'RGBA'
        nt.links.new(geo.outputs['Incoming'], sep.inputs[0])
        nt.links.new(sep.outputs['Z'], mul.inputs[0])
        nt.links.new(mul.outputs[0], add.inputs[0])
        nt.links.new(add.outputs[0], mix.inputs[0])
        mix.inputs[6].default_value = (*horizon, 1)
        mix.inputs[7].default_value = (*sky, 1)
        nt.links.new(mix.outputs[2], bg.inputs[0])
    except Exception as ex:
        print('REEL_WARN sky', ex)
    sc.world = w


# ───────────────────────── rendering ─────────────────────────
def render_setup():
    sc = bpy.context.scene
    r = sc.render
    if ENGINE == 'cycles':
        r.engine = 'CYCLES'
        sc.cycles.samples = SAMPLES
        sc.cycles.use_denoising = True
        try:
            prefs = bpy.context.preferences.addons['cycles'].preferences
            prefs.compute_device_type = 'OPTIX'
            prefs.get_devices()
            for d in prefs.devices:
                d.use = d.type == 'OPTIX'
            sc.cycles.device = 'GPU'
        except Exception as ex:
            print('REEL_WARN cycles gpu', ex)
    else:
        for name in ('BLENDER_EEVEE', 'BLENDER_EEVEE_NEXT'):
            try:
                r.engine = name
                break
            except Exception:
                continue
        for k, v in (('taa_render_samples', SAMPLES), ('use_raytracing', True), ('use_gtao', True), ('use_shadows', True),
                     ('shadow_ray_count', 2), ('shadow_step_count', 8)):
            try:
                setattr(sc.eevee, k, v)
            except Exception:
                pass
    r.resolution_x, r.resolution_y, r.resolution_percentage = 1920, 1080, SCALE
    r.fps = FPS
    r.image_settings.file_format = 'PNG'
    r.image_settings.color_mode = 'RGB'
    r.image_settings.compression = 15
    r.use_file_extension = False
    try:
        sc.view_settings.view_transform = 'AgX'
        sc.view_settings.look = 'AgX - High Contrast'
    except Exception as ex:
        print('REEL_WARN view', ex)


def reset():
    """Empty scene with the palette and render settings: called before every shot is built."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    materials()
    render_setup()


def write_frame(path):
    bpy.context.view_layer.update()
    bpy.context.scene.render.filepath = path + '.partial'
    bpy.ops.render.render(write_still=True)
    os.replace(path + '.partial', path)


# ───────────────────────── clash check ─────────────────────────
# Finds solids that pass through each other during a shot: a moving object against anything that is not part of
# its own assembly. Static scenery is never tested against static scenery (it overlaps by design). Each moving
# solid is shrunk by MARGIN first, so resting contact (feet on the ground, a block on a block) is not a clash.
MARGIN = 0.03
DEBRIS = 0.25                   # chips, pebbles, fingers: too small to read as a clash
TOUCH = set()


def group(name, *objects):
    """Declare that these objects form one assembly (a crane, a cart): they are not tested against each other."""
    for o in objects:
        for x in (o if isinstance(o, (list, tuple)) else [o]):
            (x['root'] if isinstance(x, dict) else x)['reel_group'] = name


def touch(a, b):
    """Declare an intended contact between two assemblies or objects (a mallet striking a block, a clamp set
    into its cutting). Each side is an object, a being, or the name of a group."""
    key = lambda x: x if isinstance(x, str) else (x['root'] if isinstance(x, dict) else x).name
    TOUCH.add(frozenset((key(a), key(b))))


def _root(o):
    while o.parent is not None:
        o = o.parent
    return o


def _assembly(o):
    r = _root(o)
    return o.get('reel_group') or r.get('reel_group') or r.name


def _solid(o, dg, shrink):
    """World-space BVH of an object; with shrink, every vertex is pulled inward along its normal, which is right
    for concave shapes too (scaling about the centre is not)."""
    ev = o.evaluated_get(dg)
    me = ev.to_mesh()
    mw = ev.matrix_world
    nm = mw.to_3x3().inverted_safe().transposed()
    vs = [mw @ v.co for v in me.vertices]
    lo = Vector((min(v.x for v in vs), min(v.y for v in vs), min(v.z for v in vs)))
    hi = Vector((max(v.x for v in vs), max(v.y for v in vs), max(v.z for v in vs)))
    if shrink:
        m = min(MARGIN, 0.3 * min(hi - lo))
        vs = [p - (nm @ v.normal).normalized() * m for p, v in zip(vs, me.vertices)]
    me.calc_loop_triangles()                    # Blender's own tessellation: a fan would spill out of a concave face
    polys = [tuple(t.vertices) for t in me.loop_triangles]
    ev.to_mesh_clear()
    return BVHTree.FromPolygons(vs, polys), lo, hi, max(hi - lo)


def clashes(update, dur, every=4):
    """Sample the shot and return {(assembly/object, assembly/object): [times]} for solids that interpenetrate."""
    frames = list(range(0, max(1, round(dur * FPS)), every))
    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH' and len(o.data.polygons)]
    first, moving = {}, set()
    for f in frames:                                   # pass 1: which objects move at all
        update(f / FPS)
        bpy.context.view_layer.update()
        for o in meshes:
            m = tuple(round(x, 5) for row in o.matrix_world for x in row)
            if first.setdefault(o.name, m) != m:
                moving.add(o.name)
    asm = {o.name: _assembly(o) for o in meshes}
    rootname = {o.name: _root(o).name for o in meshes}
    label = lambda n: n if asm[n] == n else f'{asm[n]}/{n}'
    static, found = {}, {}
    for f in frames:                                   # pass 2: test the moving ones
        update(f / FPS)
        bpy.context.view_layer.update()
        dg = bpy.context.evaluated_depsgraph_get()
        solid = {o.name: _solid(o, dg, True) for o in meshes if o.name in moving}
        for a in meshes:
            if a.name not in moving:
                continue
            ta, alo, ahi, asize = solid[a.name]
            if asize < DEBRIS:
                continue
            for b in meshes:
                if b is a or asm[a.name] == asm[b.name] or (b.name in moving and b.name < a.name):
                    continue
                if {frozenset((a.name, b.name)), frozenset((rootname[a.name], rootname[b.name])), frozenset((asm[a.name], asm[b.name]))} & TOUCH:
                    continue
                if b.name in moving:
                    tb, blo, bhi, bsize = solid[b.name]
                else:
                    if b.name not in static:
                        static[b.name] = _solid(b, dg, False)
                    tb, blo, bhi, bsize = static[b.name]
                if bsize < DEBRIS:
                    continue
                if alo.x > bhi.x or blo.x > ahi.x or alo.y > bhi.y or blo.y > ahi.y or alo.z > bhi.z or blo.z > ahi.z:
                    continue
                if ta.overlap(tb):
                    found.setdefault(tuple(sorted((label(a.name), label(b.name)))), []).append(f / FPS)
    return found


SHOTS = {}


def shot(name):
    """Register a shot builder: fn(dur_seconds, lines) builds the scene and returns update(t_seconds).
    `lines` maps narration line ids to (start, end) seconds relative to the start of the shot."""
    def deco(fn):
        SHOTS[name] = fn
        return fn
    return deco


def main():
    """Render every frame of the film described by --film, timed by --timeline, into --out/<section>/NNNN.png."""
    out = os.path.abspath(arg('--out', '.'))     # Blender resolves a relative path against the drive root
    only = arg('--sections')
    only = only.split(',') if only else None
    tl, film = reelplan.load(arg('--timeline'), arg('--film'))
    sections, lines = reelplan.plan(tl, film, FPS)
    missing = sorted({s['name'] for v in sections.values() for s in v['shots']} - set(SHOTS))
    if missing:
        raise SystemExit(f'film.json names shots that are not registered: {missing}')
    total_clashes = [0]
    for sid, sec in sections.items():
        if only and sid not in only:
            continue
        d = os.path.join(out, sid)
        if not CHECK:
            os.makedirs(d, exist_ok=True)
        for sh in sec['shots']:
            local = {k: (v[0] - sh['t0'], v[1] - sh['t0']) for k, v in lines.items()}
            dur = (sh['f1'] - sh['f0']) / FPS
            if CHECK:
                reset()
                TOUCH.clear()
                found = clashes(SHOTS[sh['name']](dur, local), dur)
                for (a, b), ts in sorted(found.items(), key=lambda kv: kv[1][0]):
                    print(f'REEL_CLASH {sh["name"]}: {a} x {b}  t={ts[0]:.2f}-{ts[-1]:.2f}s ({len(ts)} samples)', flush=True)
                total_clashes[0] += len(found)
                print(f'REEL_CHECKED {sh["name"]} {len(found)}', flush=True)
                continue
            todo = [f for f in range(sh['f0'], sh['f1'], STEP) if not os.path.exists(os.path.join(d, f'{f + 1:04d}.png'))]
            if not todo:
                continue
            reset()
            update = SHOTS[sh['name']](dur, local)
            for f in todo:
                update((f - sh['f0']) / FPS)
                write_frame(os.path.join(d, f'{f + 1:04d}.png'))
                print(f'REEL_FRAME {sid} {f + 1}/{sec["frames"]}', flush=True)
    if CHECK:
        print(f'REEL_CLASHES {total_clashes[0]}', flush=True)
    print('REEL_DONE', flush=True)


def stills(out, views):
    """Render named single frames: views = [(name, build_fn)] where build_fn() builds a scene and aims the camera.
    Used by catalog.py to check the kit's beings once, outside any film."""
    out = os.path.abspath(out)
    os.makedirs(out, exist_ok=True)
    for name, build in views:
        reset()
        build()
        write_frame(os.path.join(out, name + '.png'))
        print(f'REEL_STILL {name}', flush=True)
    print('REEL_DONE', flush=True)
