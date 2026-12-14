# Reference stills of every living being in the kit, in its poses and at several points of its walk cycle.
# Run it after changing a being, look at the stills, and only then use the being in a film.
#   blender -b --factory-startup -P catalog.py -- --out <dir> [--scale 100]
import os, sys, math

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from reelkit import *  # noqa: E402,F401
import reelkit as rk  # noqa: E402


def stage():
    ground()
    box('road', (60, 6, 0.05), (0, 0, 0.025), 'road', 0)
    light('day')


def humans():
    stage()
    poses = list(rk.POSES)
    for i, pose in enumerate(poses):
        human(((i - (len(poses) - 1) / 2) * 1.5, 0, 0), rot=math.radians(-65), tunic=('tunic', 'tunic2', 'tunic3')[i % 3], s=1.0, pose=pose)
    camera(50)
    aim((0.5, -9.5, 1.7), (0, 0, 0.95))


def human_walk_cycle():
    stage()
    for i in range(5):
        h = human(((i - 2) * 1.6, 0, 0), rot=0, tunic=('tunic2', 'tunic', 'tunic3')[i % 3], s=1.0, pose='walk')
        human_walk(h, rk.HUMAN_STRIDE * i / 5)
    camera(50)
    aim((0, -10.5, 1.4), (0, 0, 0.9))


def ox_side():
    stage()
    for i in range(3):
        o = ox(((i - 1) * 3.4, 0, 0), s=1.0)
        ox_walk(o, rk.OX_STRIDE * i / 3, t=i * 0.7)
    camera(50)
    aim((0, -13.5, 1.5), (0, 0, 0.85))


def ox_three_quarter():
    stage()
    o = ox((0, 0, 0), s=1.0)
    ox_walk(o, rk.OX_STRIDE * 0.15, t=0.4)
    human((-2.3, -1.2, 0), rot=0.4, tunic='tunic2', s=1.0, pose='stand')
    camera(50)
    aim((5.2, -5.6, 2.1), (0.3, 0, 0.9))


def swatches():
    """One block and one ball per textured material, plus a pair of identical blocks to show they do not repeat."""
    ground()
    light('day')
    names = ['marble', 'marble2', 'rock', 'rockdark', 'brick', 'wood', 'roof', 'ox', 'road', 'grass']
    for i, n in enumerate(names):
        x, y = (i % 5 - 2) * 2.3, (i // 5) * -3.2
        box(n, (1.6, 1.6, 1.2), (x, y, 0.6), n, 0.04)
        ball(n, 0.55, (x, y, 1.75), n)
    camera(50)
    aim((0.6, -15.5, 7.2), (0, -1.2, 0.8))


rk.stills(arg('--out'), [('materials', swatches), ('humans', humans), ('human-walk', human_walk_cycle), ('ox-side', ox_side), ('ox-three-quarter', ox_three_quarter)])
