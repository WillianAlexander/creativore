# Cómo levantaban los grandes edificios en la antigua Grecia — shots for the 3D film.
# Built on the reel-3d-scenes kit: this file only describes what is specific to this film (the temple, the
# quarry, the crane, the joints). People, oxen, light, camera and the frame loop come from reelkit.
import bpy, os, sys, math, random
from mathutils import Vector

root = os.path.dirname(os.path.abspath(__file__))
while not os.path.isdir(os.path.join(root, '.claude', 'skills', 'reel-3d-scenes')):
    root = os.path.dirname(root)
sys.path.insert(0, os.path.join(root, '.claude', 'skills', 'reel-3d-scenes', 'tools'))
from reelkit import *  # noqa: E402,F401
import reelkit as rk  # noqa: E402


def prism(name, length, half, height, loc, m_side, m_end):
    """Gable roof along X: triangle in YZ."""
    x = length / 2
    v = [(-x, -half, 0), (-x, half, 0), (-x, 0, height), (x, -half, 0), (x, half, 0), (x, 0, height)]
    f = [(0, 2, 1), (3, 4, 5), (0, 1, 4, 3), (0, 3, 5, 2), (1, 2, 5, 4)]
    o = mesh(name, v, f, loc, (m_side, m_end))
    for i, p in enumerate(o.data.polygons):
        p.material_index = 1 if i < 2 else 0
    return o



# ───────────────────────── temple ─────────────────────────
S = 2.2            # column spacing
NX, NY = 17, 8     # columns on the long side, on the front
TL, TW = (NX - 1) * S, (NY - 1) * S
STEP_H = 0.4
BASE_Z = 3 * STEP_H
SHAFT_H, R0, R1 = 5.6, 0.62, 0.50
DRUMS = 4
DRUM_H = SHAFT_H / DRUMS


def drum_r(level):
    """Bottom and top radius of drum `level` (0 = lowest)."""
    k0, k1 = level / DRUMS, (level + 1) / DRUMS
    return lerp(R0, R1, k0), lerp(R0, R1, k1)


def perimeter():
    pts = []
    for i in range(NX):
        for j in range(NY):
            if i in (0, NX - 1) or j in (0, NY - 1):
                pts.append((i, j, -TL / 2 + i * S, -TW / 2 + j * S))
    return pts


def steps():
    for k, margin in enumerate((2.3, 1.8, 1.3)):
        box('step', (TL + 2 * margin, TW + 2 * margin, STEP_H), (0, 0, STEP_H * (k + 0.5)), 'marble2', 0.02)


def drum_meshes():
    return [cyl(f'drum{l}', drum_r(l)[0], DRUM_H, (0, 0, -50), 'marble', 20, drum_r(l)[1]) for l in range(DRUMS)]


def capital_meshes():
    e = cyl('echinus', R1, 0.26, (0, 0, -50), 'marble', 20, 0.78)
    a = box('abacus', (1.6, 1.6, 0.22), (0, 0, -50), 'marble', 0.015)
    return e, a


def column(x, y, drums, cap, proto):
    dm, (ech, aba) = proto
    for l in range(drums):
        copy(dm[l], (x, y, BASE_Z + DRUM_H * (l + 0.5)))
    if cap:
        copy(ech, (x, y, BASE_Z + SHAFT_H + 0.13))
        copy(aba, (x, y, BASE_Z + SHAFT_H + 0.26 + 0.11))


COL_TOP = BASE_Z + SHAFT_H + 0.48


def temple_full():
    steps()
    proto = (drum_meshes(), capital_meshes())
    for _, _, x, y in perimeter():
        column(x, y, DRUMS, True, proto)
    box('cella', (TL - 7.6, TW - 6.4, SHAFT_H + 0.4), (0, 0, BASE_Z + (SHAFT_H + 0.4) / 2), 'marble2', 0.03)
    z = COL_TOP
    box('architrave', (TL + 1.7, TW + 1.7, 0.75), (0, 0, z + 0.375), 'marble', 0.02)
    box('frieze', (TL + 1.6, TW + 1.6, 0.70), (0, 0, z + 0.75 + 0.35), 'marble2', 0.02)
    for i in range(int((TL + 1.6) / 1.1) + 1):          # triglyph rhythm on the long sides
        x = -(TL + 1.6) / 2 + 0.3 + i * 1.1
        for sy in (-1, 1):
            box('trig', (0.42, 0.06, 0.62), (x, sy * (TW + 1.6) / 2, z + 1.10), 'marble', 0)
    for j in range(int((TW + 1.6) / 1.1) + 1):
        y = -(TW + 1.6) / 2 + 0.3 + j * 1.1
        for sx in (-1, 1):
            box('trig', (0.06, 0.42, 0.62), (sx * (TL + 1.6) / 2, y, z + 1.10), 'marble', 0)
    box('cornice', (TL + 2.5, TW + 2.5, 0.25), (0, 0, z + 1.45 + 0.125), 'marble', 0.02)
    prism('roof', TL + 2.5, (TW + 2.5) / 2, 2.1, (0, 0, z + 1.70), 'roof', 'marble')


def acropolis():
    """The temple stands on a rock plateau above a plain."""
    cyl('plateau', 60, 9, (0, 0, -4.5), 'sand', 14, 50)
    ground(1600, -9.0)
    random.seed(7)
    for _ in range(26):
        a = random.uniform(0, math.tau)
        d = random.uniform(50, 58)
        s = random.uniform(2, 6)
        boulder((math.cos(a) * d, math.sin(a) * d, -random.uniform(2, 8)), s)
    for _ in range(40):
        a = random.uniform(0, math.tau)
        d = random.uniform(75, 160)
        cypress((math.cos(a) * d, math.sin(a) * d, -9.0), random.uniform(4, 7))


@shot('temple_intro')
def shot_intro(dur, lines):
    acropolis()
    temple_full()
    camera(32)
    light(elev=34, azim=-60)

    def update(t):
        k = t / dur
        a = math.radians(lerp(232, 250, ease(k) * 0.6 + k * 0.4))
        d = lerp(50, 38, ease(k))
        aim((math.cos(a) * d, math.sin(a) * d, lerp(3.2, 6.5, k)), (0, 0, lerp(6.6, 5.6, k)))
    return update


@shot('temple_final')
def shot_final(dur, lines):
    acropolis()
    temple_full()
    people = [human((p[0], p[1], 0), look=(p[2], 0), tunic=tn, pose=ps) for p, tn, ps in (
        ((-17, -15.5, -6), 'tunic', 'point'), ((-18.3, -14.6, -6), 'tunic2', 'stand'), ((15, -16.5, 6), 'tunic3', 'stand'))]
    camera(30)
    light(elev=19, azim=-38, strength=4.6, color=(1.0, 0.80, 0.60), sky=(0.72, 0.72, 0.86), sky_strength=0.8)

    def update(t):
        k = t / dur
        a = math.radians(lerp(300, 278, k))
        d = lerp(42, 50, ease(k))
        aim((math.cos(a) * d, math.sin(a) * d, lerp(3.0, 6.0, k)), (2, 0, 6.0))
        for i, h in enumerate(people):
            human_idle(h, t, i * 2.0)
    return update


# ───────────────────────── quarry, transport, carving ─────────────────────────
BX, BY, BZ = 2.4, 1.2, 1.2     # ashlar block


@shot('quarry')
def shot_quarry(dur, lines):
    ground()
    proto = box('qb', (BX - 0.02, BY - 0.02, BZ - 0.02), (0, 0, -50), 'marble', 0.035)
    cols, rows = 11, 6
    x0 = -cols * BX / 2 + BX / 2
    HX, HY, HZ = 5, 1, 1                          # the block being taken: front of the second step
    for iz in range(rows):                       # a staircase of blocks still in the hillside
        for iy in range(iz, rows + 2):
            for ix in range(cols):
                if (ix, iy, iz) != (HX, HY, HZ):
                    copy(proto, (x0 + ix * BX, iy * BY, BZ * (iz + 0.5)))
    box('hillL', (16, 22, 12), (x0 - 9.4, 8.5, 5.2), 'rock', 0.6)
    box('hillR', (16, 22, 13), (-x0 + 9.4, 8.5, 5.6), 'rock', 0.6)
    box('hillB', (60, 14, 15), (0, 17.5, 6.5), 'rock', 0.6)
    box('hillT', (22, 8, 3), (-6, 14, 12.5), 'rockdark', 0.5).rotation_euler = (0.05, 0.1, 0.2)
    home = Vector((x0 + HX * BX, HY * BY, BZ * (HZ + 0.5)))
    blk = box('moving', (BX - 0.02, BY - 0.02, BZ - 0.02), home, 'marble', 0.035)
    # A timber ramp from the lip of the first step (E) down to the ground. The block slides out over the step,
    # tips about E until its underside lies on the ramp, then slides down it: contact only, never through.
    E = Vector((home.x, -BY / 2, BZ))
    run = 6.6
    alpha = math.atan2(BZ, run)
    length = math.hypot(BZ, run)
    rot = lambda a, y, z: Vector((0, y * math.cos(a) - z * math.sin(a), y * math.sin(a) + z * math.cos(a)))
    ramp = box('ramp', (BX + 0.6, length, 0.18), E + rot(alpha, -length / 2, -0.09), 'wood', 0.02)
    ramp.rotation_euler = (alpha, 0, 0)
    people = [human((p[0], p[1], 0), look=(home.x, p[2]), tunic=tn, pose=ps) for p, tn, ps in (
        ((home.x - 2.5, -1.6, -1.6), 'tunic', 'work'), ((home.x + 2.6, -2.8, -2.8), 'tunic2', 'work'),
        ((home.x - 3.4, -7.9, -5.0), 'tunic3', 'point'))]
    for p in ((-15, -9), (17, -12), (-19, -3)):
        cypress((p[0], p[1], 0), 5.5)
    camera(34)
    light(elev=44, azim=-70, strength=4.4)
    d1, gap = 0.18, 0.012                        # how far past the lip the centre goes before tipping; clearance

    def update(t):
        k = t / dur
        out = seg(k, 0.10, 0.36)                 # along the step top
        tip = seg(k, 0.36, 0.46)                 # about the lip
        down = seg(k, 0.46, 0.92)                # down the ramp
        a = alpha * tip
        if tip <= 0:
            under = Vector((home.x, lerp(home.y, E.y - d1, out), BZ))
        else:
            under = E + rot(a, -(d1 + 4.9 * down), 0)
        blk.location = under + rot(a, 0, BZ / 2 + gap)
        blk.rotation_euler = (a, 0, 0)
        for i, h in enumerate(people):
            human_idle(h, t, i * 2.0)
        ang = math.radians(lerp(-118, -104, k))
        d = lerp(27, 21.5, ease(k))
        aim((home.x + math.cos(ang) * d, math.sin(ang) * d, lerp(8.5, 6.8, k)), (home.x, 1.0, 2.6))
    return update


OXS = 0.72                      # a little larger than the people (0.62), as draught oxen are


@shot('transport')
def shot_transport(dur, lines):
    ground()
    ROAD = 0.06                                 # the cart, oxen and drover stand on the road surface
    box('roadbed', (400, 5.2, ROAD), (0, 0, ROAD / 2), 'road', 0)
    random.seed(3)
    for i in range(34):
        cypress((-70 + i * 6.3 + random.uniform(-1.5, 1.5), random.uniform(9, 26), 0), random.uniform(4.5, 7.5))
    for i in range(9):
        s = random.uniform(8, 20)
        box('hill', (s * 2.4, s, s * 0.55), (-110 + i * 30 + random.uniform(-6, 6), random.uniform(60, 95), s * 0.12), 'rock', 1.2)
    for i in range(16):
        s = random.uniform(0.3, 0.9)
        boulder((random.uniform(-40, 40), random.choice((-1, 1)) * random.uniform(3.4, 7), s * 0.2), s)
    rig = empty('rig')
    WR = 0.60
    box('bed', (3.6, 1.7, 0.20), (0, 0, WR + 0.24), 'wood', 0.03, rig)
    for sx in (-1.15, 1.15):
        box('axle', (0.14, 2.1, 0.14), (sx, 0, WR), 'wood', 0.02, rig)
    wheels = []
    for sx in (-1.15, 1.15):
        for sy in (-1.02, 1.02):
            w = cyl('wheel', WR, 0.16, (sx, sy, WR), 'wood', 28, axis='Y', parent=rig)
            box('spoke', (WR * 1.7, 0.20, 0.08), (0, 0, 0), 'rope', 0.01, w)
            box('spoke', (0.08, 0.20, WR * 1.7), (0, 0, 0), 'rope', 0.01, w)
            wheels.append(w)
    top = WR + 0.34
    box('load', (BX, BY, BZ * 0.9), (0, 0, top + BZ * 0.45), 'marble', 0.04, rig)
    for sx in (-0.8, 0.8):
        box('strap', (0.08, BY + 0.05, BZ * 0.9 + 0.04), (sx, 0, top + BZ * 0.45), 'rope', 0.01, rig)
    yoke = (5.42, 0, 1.17)                          # rests on the necks, just ahead of the withers
    rod('pole', (1.7, 0, WR + 0.24), yoke, 0.07, 'wood', parent=rig)
    box('yoke', (0.14, 1.75, 0.14), yoke, 'wood', 0.03, rig)
    oxen = [ox((4.6, sy * 0.52, 0), s=OXS, parent=rig) for sy in (-1, 1)]
    drover = human((6.5, -1.9, 0), rot=0, tunic='tunic2', pose='walk', parent=rig)
    box('goad', (0.04, 0.04, 1.5), (0, 0, -0.55), 'wood', 0, drover['elR'])
    camera(40)
    light(elev=36, azim=-115, strength=4.3)

    def update(t):
        k = t / dur
        x = -6.0 + 0.85 * t                          # a loaded ox cart is slow: under one unit per second
        rig.location = (x, 0, ROAD)
        for w in wheels:
            w.rotation_euler = (0, x / WR, 0)
        for i, o in enumerate(oxen):
            ox_walk(o, x + i * 0.35, t + i * 0.9)     # the pair is slightly out of step
        human_walk(drover, x)
        drover['shR'].rotation_euler = (-0.10, -0.9 + 0.08 * math.sin(t * 2.0), 0)
        cx = x + lerp(1.2, 0.4, k)                   # the camera travels with the cart and drifts back along it
        aim((cx + 6.2, -11.5, 2.7), (cx + 2.3, 0, 1.25))
    return update


def corner_piece(name, r, half, h, m):
    """A square corner of half-side `half` minus the quarter circle of radius r: the waste cut off a drum.
    Returns (mesh, centroid): the mesh is centred on its own centroid so it can turn without swinging."""
    n = 10
    prof = [(r * math.cos(a), r * math.sin(a)) for a in [math.pi / 2 * i / n for i in range(n + 1)]] + [(0.0, half), (half, half), (half, 0.0)]
    prof.reverse()                               # counter-clockwise, so the face normals point outward
    cx, cy = sum(p[0] for p in prof) / len(prof), sum(p[1] for p in prof) / len(prof)
    v = [(x - cx, y - cy, -h / 2) for x, y in prof] + [(x - cx, y - cy, h / 2) for x, y in prof]
    k = len(prof)
    f = [tuple(range(k - 1, -1, -1)), tuple(range(k, 2 * k))] + [(i, (i + 1) % k, k + (i + 1) % k, k + i) for i in range(k)]
    me = bpy.data.meshes.new(name)
    me.from_pydata(v, [], f)
    me.update()
    me.materials.append(M[m])
    return me, Vector((cx, cy, 0))


@shot('carve')
def shot_carve(dur, lines):
    ground()
    R, H = 1.05, 1.25
    SL = 0.30                                    # sleeper height
    z = SL + H / 2
    for sy in (-0.6, 0.6):
        box('sleeper', (2.0, 0.3, SL), (0, sy, SL / 2), 'wood', 0.03)
    drum = cyl('drum', R, H, (0, 0, z + 0.004), 'marble', 20)
    me, cen = corner_piece('waste', R + 0.02, R + 0.03, H, 'marble2')
    waste = []
    for q in range(4):
        o = link(bpy.data.objects.new('waste', me))
        ang = math.pi / 2 * q
        o.rotation_euler = (0, 0, ang)
        base = Vector((cen.x * math.cos(ang) - cen.y * math.sin(ang), cen.x * math.sin(ang) + cen.y * math.cos(ang), 0))
        waste.append((o, base, base.normalized(), ang))
    for p in ((-5.5, 3.5), (-7.9, 3.2), (-6.6, 5.6)):   # finished and waiting pieces around the yard
        cyl('done', R * 0.95, H, (p[0], p[1], H / 2), 'marble', 20)
    for i in range(3):
        box('raw', (BX, BY * 1.6, BZ * 1.6), (5.6 + (i % 2) * 2.7, 3.4 + (i // 2) * 2.4, BZ * 0.8), 'marble2', 0.05)
    random.seed(11)
    for _ in range(28):
        sz = random.uniform(0.08, 0.2)
        a = random.uniform(0, math.tau)
        d = random.uniform(3.2, 4.6)
        box('chip', (sz, sz * 0.7, sz * 0.4), (math.cos(a) * d, math.sin(a) * d, sz * 0.2), 'marble2', 0).rotation_euler = (0, 0, a)
    mason = human((2.05, 0.0, 0), look=(0, 0), tunic='tunic2', pose='work')
    helper = human((-3.1, 0.2, 0), look=(0, 0), tunic='tunic', pose='stand')
    box('handle', (0.46, 0.05, 0.05), (0.16, 0, -0.31), 'wood', 0, mason['elR'])
    box('head', (0.17, 0.17, 0.28), (0.40, 0, -0.31), 'wood', 0.02, mason['elR'])
    box('chisel', (0.30, 0.035, 0.035), (0.13, 0, -0.31), 'iron', 0, mason['elL'])
    touch(mason, drum)                           # the mallet and chisel are meant to reach the stone
    for p in ((-12, 9), (11, 11), (15, 6)):
        cypress((p[0], p[1], 0), 5.5)
    camera(42)
    light(elev=40, azim=-125, strength=4.3)

    def update(t):
        k = t / dur
        for i, (o, base, d, ang) in enumerate(waste):
            a = 0.10 + i * 0.17
            slide = out_cubic((k - a) / 0.24)    # split off sideways, clear of the sleepers…
            drop = ease((k - a - 0.17) / 0.12)   # …then settle on the ground, upright
            o.location = base + d * (0.03 + 1.35 * slide) + Vector((0, 0, z + 0.004 - SL * drop))
            lean = 0.10 * math.sin(math.pi * drop)
            o.rotation_euler = (d.y * -lean, d.x * lean, ang)
        hit = abs(math.sin(t * 6.5))
        mason['shR'].rotation_euler = (-0.10, -1.55 + 0.75 * hit, 0)
        mason['elR'].rotation_euler = (0, -0.9 + 0.5 * hit, 0)
        human_idle(helper, t, 1.0)
        ang = math.radians(lerp(-112, -72, k))
        aim((math.cos(ang) * 8.6, math.sin(ang) * 8.6, lerp(4.4, 3.7, k)), (0, 0, 0.95))
    return update


# ───────────────────────── crane ─────────────────────────
@shot('crane')
def shot_crane(dur, lines):
    ground()
    steps()
    proto = (drum_meshes(), capital_meshes())
    front = -TW / 2
    TI = 8                                       # the column being built, on the front row
    for i, j, x, y in perimeter():
        if j == 0:
            if i < TI:
                column(x, y, DRUMS, True, proto)
            elif i == TI:
                column(x, y, 2, False, proto)
            elif i <= TI + 3:
                column(x, y, max(0, 2 - (i - TI - 1)), False, proto)
        elif i == 0:
            column(x, y, DRUMS, True, proto)
        elif j == NY - 1 and i < 12:
            column(x, y, DRUMS if i < 7 else 2, i < 7, proto)
    box('architrave', (TI * S - S + 1.6, 1.5, 0.75), (-TL / 2 + (TI - 1) * S / 2, front, COL_TOP + 0.375), 'marble', 0.02)
    box('architrave', (1.5, TW + 1.6, 0.75), (-TL / 2, 0, COL_TOP + 0.375), 'marble', 0.02)
    box('cella', (TL - 7.6, TW - 6.4, 2.6), (0, 0, BASE_Z + 1.3), 'marble2', 0.03)
    # Shear legs: two beams joined at the top, hinged at their feet. They always lean towards the building, more
    # to reach in, less to pick up, so the load hangs on the building side of the frame and never crosses it.
    xc = -TL / 2 + TI * S
    REACH, PICK, L = 7.0, 2.7, 13.0
    yb = front - REACH
    th0, th1 = math.asin(PICK / L), math.asin(REACH / L)
    FOOT = 0.30
    feet = [Vector((xc - 2.6, yb, FOOT)), Vector((xc + 2.6, yb, FOOT))]
    legs = [bar('leg', 0.17, 'wood'), bar('leg', 0.17, 'wood')]
    brace = [bar('brace', 0.11, 'wood'), bar('brace', 0.11, 'wood')]
    pads = [box('foot', (0.9, 0.9, FOOT), (f.x, f.y, FOOT / 2), 'wood', 0.03) for f in feet]
    pulley = cyl('pulley', 0.36, 0.20, (0, 0, 0), 'wood', 20, axis='X')
    rope = bar('rope', 0.045, 'rope')
    haul = bar('haul', 0.04, 'rope')
    stays = [bar('stay', 0.035, 'rope'), bar('stay', 0.035, 'rope')]
    anchors = [Vector((xc - 11, yb + 1.0, 0.5)), Vector((xc + 11, yb + 1.0, 0.5))]
    stakes = []
    for a in anchors:
        st = cyl('stake', 0.10, 0.9, (a.x, a.y, 0.30), 'wood', 8)
        st.rotation_euler = (0, 0.4 * (1 if a.x > xc else -1), 0)
        stakes.append(st)
    # the winch stands behind the crane, so the hauling rope leaves the top on the side away from the load
    wy = yb - 5.6
    posts = [box('post', (0.18, 0.9, 1.2), (xc + sx, wy, 0.6), 'wood', 0.02) for sx in (-0.8, 0.8)]
    winch = cyl('winch', 0.30, 1.4, (xc, wy, 0.95), 'wood', 14, axis='X')
    for sx in (-1.02, 1.02):
        for a in range(2):
            h = box('handle', (0.07, 0.07, 1.4), (sx, 0, 0), 'wood', 0.01, winch)
            h.rotation_euler = (math.pi / 2 * a, 0, 0)
    group('crane', legs, brace, pads, pulley, rope, haul, stays, stakes, posts, winch)
    crank = [human((xc - 1.72, wy, 0), look=(xc, wy), tunic='tunic2', pose='work'),
             human((xc + 1.72, wy, 0), look=(xc, wy), tunic='tunic3', pose='work')]
    for h in crank:
        touch(h, winch)                          # hands on the handles
    watchers = [human((xc - 3.4, yb + 1.6, 0), look=(xc, yb + PICK), tunic='tunic', pose='point'),
                human((xc + 1.7, front + 1.5, BASE_Z), look=(xc, front), tunic='tunic2', pose='work')]
    # the load: third drum of column TI, hung from lifting tongs
    lv = 2
    load = empty('load')
    cyl('drum', drum_r(lv)[0], DRUM_H, (0, 0, 0), 'marble', 20, drum_r(lv)[1], parent=load)
    hook = DRUM_H / 2 + 0.85
    for sy in (-1, 1):
        t_ = bar('tong', 0.035, 'iron', parent=load)
        stretch(t_, (0, sy * 0.60, DRUM_H / 2 - 0.20), (0, 0, hook))
        box('grip', (0.10, 0.05, 0.30), (0, sy * 0.625, DRUM_H / 2 - 0.26), 'iron', 0, load)
    touch(load, rope)                            # the rope is tied to the tongs; the frame stays checked
    SK = 0.25
    box('skid', (1.6, 1.6, SK), (xc, yb + PICK, SK / 2), 'wood', 0.02)
    for p in ((xc - 6.4, yb - 1.0), (xc - 8.4, yb + 0.6), (xc - 8.6, yb - 2.0)):   # drums waiting their turn
        cyl('wait', R0, DRUM_H, (p[0], p[1], DRUM_H / 2), 'marble', 20, R1 + 0.05)
    for i in range(4):
        box('blk', (BX, BY, BZ), (xc + 7.5 + (i % 2) * 2.6, yb - 3.5 - (i // 2) * 1.5, BZ / 2), 'marble2', 0.04)
    for p in ((-34, -30), (30, -34), (40, -18), (-40, -14)):
        cypress((p[0], p[1], 0), 6.0)
    z_ground = SK + DRUM_H / 2 + 0.01
    z_set = BASE_Z + DRUM_H * 2 + DRUM_H / 2 + 0.004
    z_high = z_set + 1.5
    camera(30)
    light(elev=42, azim=-128, strength=4.3)
    # lift during z2 ("grúas con poleas y tornos"), set down by the end of z3
    a0 = max(0.06, lines['z1'][1] / dur - 0.06) if 'z1' in lines else 0.15
    a1 = a0 + 0.30
    b1 = a1 + 0.22
    c1 = min(0.95, b1 + 0.17)

    def update(t):
        k = t / dur
        up = seg(k, a0, a1)
        sw = seg(k, a1, b1)
        dn = seg(k, b1, c1)
        th = lerp(th0, th1, sw)
        apex = Vector((xc, yb + L * math.sin(th), FOOT + L * math.cos(th)))
        for leg, f in zip(legs, feet):
            stretch(leg, f, apex + (apex - f).normalized() * 0.5)
        stretch(brace[0], feet[0].lerp(apex, 0.45), feet[1].lerp(apex, 0.45))
        stretch(brace[1], feet[0].lerp(apex, 0.75), feet[1].lerp(apex, 0.75))
        pulley.location = apex
        zl = lerp(lerp(z_ground, z_high, up), z_set, dn)
        load.location = (apex.x, apex.y, zl)
        load.rotation_euler = (0, 0, 0.35 * math.sin(math.pi * up) * (1 - dn) * math.sin(t * 0.9))
        stretch(rope, (apex.x, apex.y, zl + hook), apex)
        stretch(haul, apex, (xc, wy, 1.22))
        for s_, a in zip(stays, anchors):
            stretch(s_, apex, a)
        turn = (up - dn * 0.25) * 14.0
        winch.rotation_euler = (turn, 0, 0)
        pulley.rotation_euler = (turn * 0.8, 0, 0)
        for i, h in enumerate(crank):
            c = math.sin(turn * 2.0 + i * math.pi)
            for side in ('L', 'R'):
                h['sh' + side].rotation_euler = (0, -1.0 + 0.32 * c, 0)
                h['el' + side].rotation_euler = (0, -0.6 - 0.25 * c, 0)
            h['root'].rotation_euler[1] = 0.10 * c
        for i, h in enumerate(watchers):
            human_idle(h, t, i * 2.0)
        ang = math.radians(lerp(-134, -120, k))
        d = lerp(30, 26, ease(k))
        aim((xc + math.cos(ang) * d, yb + 2.5 + math.sin(ang) * d, lerp(3.4, 5.2, k)), (xc - 2.4, yb + 3.5, lerp(5.4, 6.0, k)))
    return update


# ───────────────────────── joints and clamps, stacking drums ─────────────────────────
def half_t(name, sign, m, z, grow=1.0, parent=None, thick=0.02):
    """Half of a double-T shape lying on a block top, on the side `sign` of the joint (x = 0 in joint space)."""
    L_, W_, C_ = 0.46 * grow, 0.09 * grow, 0.30 * grow
    a = box(name, (L_, W_, thick), (sign * L_ / 2, 0, z), m, 0, parent)
    b = box(name, (W_, C_, thick), (sign * (L_ - W_ / 2), 0, z), m, 0, parent)
    return a, b


@shot('joint')
def shot_joint(dur, lines):
    ground()
    box('found', (22, 3.0, 0.5), (0, 0, 0.25), 'marble2', 0.03)
    z1 = 0.5 + BZ / 2
    z2 = z1 + BZ
    for i in range(-4, 5):
        box('b1', (BX - 0.012, BY, BZ - 0.012), (i * BX, 0, z1), 'marble', 0.02)
    for i in range(-4, 0):
        box('b2', (BX - 0.012, BY, BZ - 0.012), (i * BX + BX / 2, 0, z2), 'marble', 0.02)
    top = z2 + BZ / 2
    xj = 0.0                                     # the joint that closes
    left = empty('left', (xj, 0, 0))             # carries the left half of the cutting
    half_t('cutL', -1, 'cut', top + 0.004, 1.25, left)
    blk = empty('blk')
    box('b2m', (BX - 0.012, BY, BZ - 0.012), (BX / 2, 0, 0), 'marble', 0.02, blk)
    half_t('cutR', 1, 'cut', BZ / 2 + 0.004, 1.25, blk)
    box('lewis', (0.34, 0.09, 0.10), (BX / 2, 0, BZ / 2 + 0.05), 'iron', 0.01, blk)   # iron set in the top of the block
    clamp_e = empty('clamp')
    for sgn in (-1, 1):
        half_t('clamp', sgn, 'iron', 0, 1.0, clamp_e, 0.06)
    lead_e = empty('lead', (xj, 0, top + 0.012))
    for sgn in (-1, 1):
        half_t('lead', sgn, 'lead', 0, 1.22, lead_e, 0.012)
    # The block hangs by a lewis in its top face, not by tongs on its sides: the sides must be free to meet.
    rope = bar('rope', 0.04, 'rope')
    chains = [bar('chain', 0.025, 'iron'), bar('chain', 0.025, 'iron')]
    group('hoist', rope, chains)
    touch('hoist', blk)
    for a in ('clamp', 'lead'):                  # the clamp sits in its cutting and the lead fills it
        touch(a, 'left')
        touch(a, 'blk')
    touch('clamp', 'lead')
    people = [human((1.9, -2.4, 0), look=(0.5, 0), tunic='tunic2', pose='point'), human((-3.4, -2.3, 0), look=(-1, 0), tunic='tunic', pose='stand')]
    for p in ((-16, 12), (-6, 15), (9, 13), (19, 10)):
        cypress((p[0], p[1], 0), 6.0)
    for i in range(3):
        box('spare', (BX, BY, BZ), (5.5 + i * 0.3, 4.2 + i * 1.6, BZ / 2), 'marble2', 0.03)
    camera(50)
    light(elev=47, azim=-120, strength=4.4)
    e2 = lines['e2'][0] / dur if 'e2' in lines else 0.5

    def update(t):
        k = t / dur
        down = seg(k, 0.06, 0.26)
        slide = seg(k, 0.27, 0.27 + 0.14)
        gap = 0.85 * (1 - slide)
        bz = z2 + 2.3 * (1 - down)
        blk.location = (xj + gap, 0, bz)
        rel = seg(k, 0.43, 0.50)                  # the hoist lets go and leaves
        cx = xj + gap + BX / 2
        ring = Vector((cx, 0, bz + BZ / 2 + 0.75 + rel * 7))
        stretch(rope, ring, ring + Vector((0, 0, 9)))
        for ch, sx in zip(chains, (-1, 1)):
            stretch(ch, ring, Vector((cx + sx * 0.14, 0, bz + BZ / 2 + 0.11 + rel * 7)))
        cd = seg(k, e2 - 0.02, e2 + 0.12)
        clamp_e.location = (xj, 0, top + 0.035 + 1.6 * (1 - cd)) if cd > 0 else (xj, 0, -20)
        clamp_e.rotation_euler = (0, 0, 0.5 * (1 - cd))
        ld = seg(k, e2 + 0.17, e2 + 0.36)
        sc = max(ld, 0.001)
        lead_e.scale = (sc, sc, 1)
        lead_e.location = (xj, 0, top + 0.012 if ld > 0 else -5)
        push = ease(k)
        for i, h in enumerate(people):
            human_idle(h, t, i * 2.0)
        aim(vlerp((xj + 7.0, -8.6, top + 4.4), (xj + 2.6, -3.8, top + 2.5), push), vlerp((xj, 0, top - 0.35), (xj, 0, top), push))
    return update


@shot('stack')
def shot_stack(dur, lines):
    ground()
    steps()
    proto = (drum_meshes(), capital_meshes())
    front = -TW / 2
    TI = 6
    for i, j, x, y in perimeter():
        if j == 0 and i < TI:
            column(x, y, DRUMS, True, proto)
        elif i == 0:
            column(x, y, DRUMS, True, proto)
    box('architrave', (TI * S - S + 1.6, 1.5, 0.75), (-TL / 2 + (TI - 1) * S / 2, front, COL_TOP + 0.375), 'marble', 0.02)
    box('cella', (TL - 7.6, TW - 6.4, 1.6), (0, 0, BASE_Z + 0.8), 'marble2', 0.03)
    xc = -TL / 2 + TI * S
    dm, (ech, aba) = proto
    pieces = []
    for l in range(DRUMS):
        pieces.append((copy(dm[l], (xc, front, 0)), BASE_Z + DRUM_H * (l + 0.5)))
    pieces.append((copy(ech, (xc, front, 0)), BASE_Z + SHAFT_H + 0.13))
    pieces.append((copy(aba, (xc, front, 0)), BASE_Z + SHAFT_H + 0.37))
    people = [human((xc + 2.6, front - 3.6, 0), look=(xc, front), tunic='tunic2', pose='point'), human((xc - 1.5, front - 4.2, 0), look=(xc, front), tunic='tunic3', pose='stand')]
    for p in ((-30, -28), (26, -30), (38, -16)):
        cypress((p[0], p[1], 0), 6.0)
    camera(30)
    light(elev=40, azim=-130, strength=4.3)

    def update(t):
        k = t / dur
        n = len(pieces)
        for i, (o, zf) in enumerate(pieces):
            a = 0.04 + i * (0.80 / n)
            f = out_cubic((k - a) / (0.86 / n))
            o.location = (xc, front, zf + (1 - f) * 7.0 if k >= a else zf + 60)
        aim(vlerp((xc + 7.5, front - 13.5, 2.0), (xc + 9.0, front - 14.5, 3.4), k), (xc - 0.6, front, lerp(3.4, 5.2, ease(k))))
        for i, h in enumerate(people):
            human_idle(h, t, i * 2.0)
    return update


rk.main()
