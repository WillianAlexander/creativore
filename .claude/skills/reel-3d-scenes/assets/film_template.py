# <Title of the film> — shots for a 3D film. Copy to films/<id>/film.py together with film_template.json.
# Only what is specific to this film lives here; people, animals, light, camera and the frame loop come from reelkit.
import bpy, os, sys, math, random
from mathutils import Vector

root = os.path.dirname(os.path.abspath(__file__))
while not os.path.isdir(os.path.join(root, '.claude', 'skills', 'reel-3d-scenes')):
    root = os.path.dirname(root)
sys.path.insert(0, os.path.join(root, '.claude', 'skills', 'reel-3d-scenes', 'tools'))
from reelkit import *  # noqa: E402,F401
import reelkit as rk  # noqa: E402

# rk.PALETTE['mycolour'] = ((0.1, 0.4, 0.3), 0.6, 0)      # film-specific materials go here


@shot('opening')
def opening(dur, lines):
    ground()
    box('plinth', (4, 4, 1), (0, 0, 0.5), 'marble')
    for i in range(6):
        cypress((-12 + i * 5, 9 + (i % 2) * 3, 0), 5 + (i % 3))
    people = [human((3.2, -1.5, 0), look=(0, 0), tunic='tunic2', pose='point'),
              human((-3.0, -2.0, 0), look=(0, 0), tunic='tunic', pose='stand')]
    camera(35)
    light('morning')

    def update(t):
        k = t / dur
        for i, h in enumerate(people):
            human_idle(h, t, i * 2.0)
        orbit((0, 0, 1.2), lerp(-120, -95, ease(k)), lerp(16, 13, k), lerp(3.0, 3.8, k))
    return update


@shot('walk')
def walk(dur, lines):
    ground()
    box('road', (200, 4, 0.05), (0, 0, 0.025), 'road', 0)
    for i in range(20):
        cypress((-50 + i * 5.5, 8 + (i % 3) * 4, 0), 5 + (i % 2))
    walker = human((0, 0, 0), rot=0, tunic='tunic3', pose='walk')
    beast = ox((0, 1.4, 0), s=0.72)
    camera(40)
    light('day')

    def update(t):
        x = -4.0 + 1.1 * t                       # distance drives every moving part
        walker['root'].location = (x, 0, 0)
        human_walk(walker, x)
        beast['root'].location = (x - 3.6, 1.4, 0)
        ox_walk(beast, x, t)
        aim((x + 5.5, -9.0, 2.2), (x + 0.5, 0.5, 1.0))
    return update


rk.main()
