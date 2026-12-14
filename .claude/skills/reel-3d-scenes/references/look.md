# Look, shots and labels

## The shot contract

```python
@shot('name')
def name(dur, lines):      # build the whole scene here
    ...
    def update(t):         # pose one instant, 0 <= t < dur, from scratch
        ...
    return update
```

- `update(t)` must be a pure function of `t`: frames are rendered out of order, skipped in previews and resumed
  after a stop. Never accumulate state between calls.
- The scene is emptied before every shot (`reset()`): materials, light and camera must be created inside the shot.
- `lines[id]` gives `(start, end)` of a narration line relative to the shot, to time an action on a word.
- Use `seg(k, a, b)` for a move between two fractions of the shot, `out_cubic` for things that land, `ease` for
  cameras.

## Contact: solids never pass through each other

The clash check (`--check`, run by `make-film.mjs`) samples each shot and reports every pair of solids that
interpenetrate while at least one of them moves: `REEL_CLASH shot: a x b  t=…`. It ignores static scenery against
static scenery, parts of the same assembly, and anything smaller than 0.25. Each moving solid is shrunk 3 cm first, so
resting contact passes.

| Situation | What to do |
| --- | --- |
| Parts of one machine reported against each other (legs, braces, ropes of a crane) | `group('crane', legs, braces, rope, …)` |
| A contact that is meant: hand on a handle, rope tied to tongs, clamp in its cutting | `touch(a, b)` between exactly those two, never a whole group when one part will do |
| Anything else | The motion is wrong. Fix it. |

How the motion goes wrong, from the first film:

- **A load swung through its own crane.** A two-legged crane leans to one side only; the load hangs on that side of
  the frame for the whole move. Never tilt a frame through the vertical with a load on it.
- **A block sunk into a ramp.** Drive the pose from the contact: slide flat, then rotate about the edge it tips
  over, then slide along the incline. Compute the centre from the point under it plus the rotated half-height.
- **Offcuts rotated about the wrong point.** Centre a custom mesh on its own centroid before turning it, and bring
  it to rest upright on the ground rather than tumbling it into the ground.
- **Tongs on the sides of a block that must close against its neighbour.** Lift it by a lewis in the top face.
- **Wheels and feet in the road.** Whatever stands on a raised surface is placed at that surface's height.
- **A moving piece created on top of a static copy of itself.** Skip that cell when laying out the static ones.
- **Custom meshes with clockwise faces.** Normals point inward, shading is wrong and the check misfires: wind the
  profile counter-clockwise.

A clean check proves there are no interpenetrations at the sampled instants (every 4th frame). It does not prove the
motion looks natural.

## Composition

- **Keep the top-left clear**: the label sits at x 84–700, y 72–220 (larger for `title` and `stat`).
- **Keep the bottom centre clear**: subtitles occupy the lowest 14 % of the frame.
- Always move the camera a little (a slow orbit or push); a locked-off frame looks like a slide.
- Put the action between the camera and a background with depth (trees, hills, a colonnade), not against empty
  ground.
- Do not stand a figure between the camera and the thing being shown.
- People are small in wide shots at true scale. Use a closer shot when the action is something a person does.

## Light

| Preset | Use |
| --- | --- |
| `day` | default working light |
| `morning` | lower, warmer sun; openings |
| `sunset` | warm, long shadows; closings |
| `overcast` | soft, flat; interiors or sombre moments |

Override single values with keywords (`light('day', elev=36, azim=-115)`). Aim the sun so shadows fall toward the
camera side of the subject: it gives the forms their relief.

## Materials

Colours live in `reelkit.PALETTE` as `(base colour, roughness, metallic[, texture kind])`. A film adds its own
before `rk.main()`: `rk.PALETTE['jade'] = ((0.1, 0.4, 0.3), 0.4, 0, 'marble')`. Materials with roughness >= 0.8 get
low specular so ground and cloth do not pick up sky sheen at grazing angles.

Surfaces are procedural (no image files, so no licences): `reelkit.TEXTURE` maps a material name to a kind.

| Kind | Looks like | Used by |
| --- | --- | --- |
| `marble` | soft clouding, thin darker veins, almost no relief | `marble`, `marble2` |
| `stone` | strong patches, rough relief | `rock`, `rockdark`, `brick` |
| `ground` | large lighter and darker patches, fine grain | `sand`, `road`, `grass` |
| `wood` | grain along the piece | `wood` |
| `tiles` | rows running down a roof slope | `roof` |
| `hide` | gentle mottling | `ox` |

- A texture is computed in the object's own space plus a random offset per object: it travels with the object and
  two copies of one block never match. Do not switch it to world space, or moving pieces slide through their veins.
- Tune a texture against a wide shot as well as a close one: veins that look right on one block turn a whole temple
  into wallpaper.
- `catalog.py` renders a swatch of every textured material (`materials.png`): look at it after changing a kind.
- `--flat` after `--` renders plain colours, to judge shapes and motion without the surface detail.
- If a Blender release renames a node socket, the kit prints `REEL_WARN texture …` and falls back to the plain
  colour for that material instead of stopping the film. Search the render logs for it.

## Labels (`film.json`)

One optional `label` per shot, drawn as a frosted-glass panel that fades in and out with the shot.

| Field | Meaning |
| --- | --- |
| `style` | `step` (default: kicker, title, sub), `title` (kicker, big title lines), `stat` (huge title, then kicker and sub) |
| `title` | a string or a list of lines |
| `kicker`, `sub` | optional small lines |
| `appear` | seconds after the shot starts (default 0.2) |
| `appearAt` | `{ "line": id, "offset": s }` to appear on a word instead |
| `hold` | `true` to stay until the end of the film instead of fading with the shot |

Fonts come from `film.json` → `labels` (`display`, `text`), paths relative to the repository root. The glass is tuned
in `overlay.py`: `TINT_K` (darkness, 0.30) and `BLUR` (frost, 16).

## Engine facts that cost time once

- `media.sequence` loads every frame into the browser: keep `render.workers` at 2 in `engine.local.json`.
- Blender resolves a relative output path against the drive root; the kit makes it absolute.
- Blender 5 renamed the Eevee engine id and deprecated `use_nodes`; the kit handles both.
- The engine's voice stage is reused when only pictures change, so a re-render costs no speech synthesis.
- The engine's `stage` cache keys on asset paths, not on their bytes. New frames at the same paths are reported
  "up to date" and the old video is kept. `make-film.mjs` runs `reel produce <id> --force stage` for that reason;
  do the same when producing by hand, and compare the MP4 hash before and after.
