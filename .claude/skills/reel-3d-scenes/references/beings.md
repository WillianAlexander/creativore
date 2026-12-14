# Living beings: the rules a kit builder must meet

A being that fails one of these reads as a prop. They were learnt on this project: the first people were a cone with
a sphere on top and the first oxen were stacked boxes, and both were rejected.

## The five rules

| Rule | Why | How it is checked |
| --- | --- | --- |
| **Jointed hierarchy** | A single rigid piece cannot be posed or animated | The builder returns its joints: empties at hips, knees, shoulders, elbows, neck, tail. Limbs hang from them. |
| **Readable silhouette** | At camera distance only the outline is seen | Separate legs with light between them, limbs clear of the trunk, a head with a front (nose, muzzle, ears, horns). |
| **Organic surfaces** | Facets read as carved objects | `smooth()` on every limb and body part, `ball()` at joints so bends do not open a gap. |
| **Motion from distance** | Feet that slide break the illusion at once | The walk takes distance travelled and a stride constant (`HUMAN_STRIDE`, `OX_STRIDE`). |
| **Never frozen** | A motionless figure is furniture | An idle function with a per-figure seed; secondary motion (tail, head, arms) on its own clock. |

## Conventions

- A being faces **+X** at rotation 0, stands on **z = 0**, is modelled in real proportions at scale 1 and placed
  with `s`. Pass `look=(x, y)` to face a point.
- Builder signature: `being(loc, rot=0.0, s=…, parent=None, …)` → dict of joints including `root` and `s`.
- Joint rotations are about **Y**; a negative angle swings a hanging limb forward.
- Colours come from `PALETTE`; add entries there, never inline.
- Phase offsets give each gait its character: a person alternates left and right (0, ½); an ox walks in four beats
  (left hind 0, left fore ¼, right hind ½, right fore ¾). Knees bend only on the swing (`max(0, cos(phase))`).
- Two animals side by side are never in step: offset the distance of one by a fraction of a stride.

## Scale table (film units)

| Being or object | Real size | Scale `s` | Size in a film |
| --- | --- | --- | --- |
| Person | 1.75 tall | 0.62 | 1.08 |
| Draught ox | 1.45 at the withers | 0.72 | 1.04 |
| Cart wheel | — | — | radius 0.60 |
| Ashlar block | — | — | 2.4 × 1.2 × 1.2 |

Buildings in the worked example are at about 0.6 of real size, which is why people are 0.62.

## Adding a being

1. Write `name(loc, rot, s, parent)` in `reelkit.py` next to `ox`, with `name_walk` (or the gait it has) and
   `name_idle`. Reuse `ball`, `cyl`, `rod`, `smooth`, `empty`.
2. Add stills to `catalog.py`: a side view at three points of the cycle and a three-quarter view next to a person.
3. Render the catalog and look at the stills: proportions, joints closed at full bend, feet on the ground, scale
   against the person.
4. Add its row to the scale table above.

## Known limits

- People have no fingers, faces or cloth simulation; the tunic is rigid.
- The ox has one coat colour per call and no ear or mouth animation.
- There is no crowd helper: each figure is about twenty objects, so keep a shot under a few dozen figures.
