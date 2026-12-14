---
name: reel-3d-scenes
description: >
  Builds 3D films for Reel Engine from a topic: procedural Blender scenes rendered headless, with jointed people and
  animals from a reusable kit, glass labels and the engine's voice, subtitles and QC.
  Trigger: When asked to make a video, film, reel or 3D scene about a topic in this repository, to add or improve a
  character, animal or prop for those films, or to change their look (labels, fonts, light).
license: Apache-2.0
metadata:
  author: gentleman-programming
  version: "1.0"
---

## When to Use

- A video about any topic is requested here. 3D is the default; the text-only `explainer.*` templates are not.
- A being or prop looks wrong, or a film needs one the kit does not have.
- Labels, fonts, light or camera of a 3D film need to change.

## Critical Patterns

1. **Never model a being inside a film.** People and animals come from `tools/reelkit.py` (`human`, `ox`). If a
   film needs one that is missing, add it to the kit by the rules in [references/beings.md](references/beings.md),
   add it to `tools/catalog.py`, render the catalog and look at it. Only then use it. A film script holds only what is
   specific to that film (its buildings, machines, props, cameras).
2. **Preview before the full render.** `make-film.mjs --preview 24` renders one frame in 24, labels it and writes
   one contact sheet per section. Read every sheet (they are images) and fix what is wrong before the full run.
3. **One schedule, two readers.** `film.json` declares the shots and cuts per section; Blender and the labeller both
   read it through `tools/reelplan.py`. Cuts are anchored to narration lines, never to hard-coded seconds.
4. **Motion comes from distance, not time.** `human_walk(j, distance)` and `ox_walk(j, distance)` take the units
   travelled, so feet keep pace with the ground. Anything that rolls turns by `distance / radius`.
5. **Nothing alive is ever frozen.** Every figure in frame gets `human_idle` / `ox_idle` or an action each frame,
   with a different seed per figure.
6. **Solids touch, they never pass through each other.** `make-film.mjs` runs a clash check on every shot before
   rendering and stops if any moving solid interpenetrates another. Fix the motion, not the report: see
   [references/look.md](references/look.md), "Contact". Use `group()` for the parts of one machine and `touch()`
   only for a contact that is meant (a hand on a handle, a clamp in its cutting), as narrowly as possible.
7. **One scale per film.** People are `s=0.62`; size animals, carts and tools against them
   ([references/beings.md](references/beings.md) has the table). Check it in the preview, next to a person.
8. **Do not brighten with the sun.** Light presets are tuned for the AgX view transform; a stronger sun washes every
   colour to white. Lighten or saturate the material in `PALETTE` instead.
9. **Voice and type are settled:** Edge TTS `es-ES-AlvaroNeural` (never Kokoro for Spanish), theme `classical`
   (Cinzel for labels, Alegreya Sans for subtitles), frosted-glass label top left. Change them only on request.
10. **Report what was actually checked.** Stills prove layout and poses, not motion or sound: say so.

## Workflow

| Step | What | Where |
| --- | --- | --- |
| 1 | Write the narration (about 13 short lines per minute with Álvaro) and split it into sections | `films/<id>/film.json` → `project` |
| 2 | Plan one or more shots per section; each shot after the first gets a `cut` on a narration line | `film.json` → `sections` |
| 3 | Write the shots with the kit | `films/<id>/film.py` (start from [assets/film_template.py](assets/film_template.py)) |
| 4 | Preview: clash check, then contact sheets. Fix every clash, read every sheet, repeat | `make-film.mjs <dir> --preview 24` |
| 5 | Full run: voice → clash check → frames → labels → project → `reel produce` | `make-film.mjs <dir>` |
| 6 | Extract a few frames from the MP4 and look at them; report the QC line and what was not checked | `out/<id>/<id>.mp4` |

Details of the look, the shot contract and the label styles: [references/look.md](references/look.md).

## Code Examples

A shot builds its scene once and returns a function that poses one instant:

```python
@shot('road')
def road(dur, lines):                      # lines: {line id: (start, end)} in seconds from the start of the shot
    ground(); light('day'); camera(40)
    rig = empty('rig')
    oxen = [ox((4.6, sy * 0.52, 0), s=0.72, parent=rig) for sy in (-1, 1)]
    drover = human((6.5, -1.9, 0), tunic='tunic2', pose='walk', parent=rig)

    def update(t):
        x = -6.0 + 0.85 * t                 # the one number that drives everything below
        rig.location = (x, 0, 0)
        for i, o in enumerate(oxen):
            ox_walk(o, x + i * 0.35, t + i * 0.9)
        human_walk(drover, x)
        aim((x + 7.4, -11.5, 2.7), (x + 2.7, 0, 1.25))
    return update
```

```json
{ "shot": "road", "cut": { "line": "p2", "offset": -0.25 },
  "label": { "kicker": "ETAPA 2 DE 5", "title": "Transporte", "sub": "Carretas tiradas por bueyes" } }
```

## Commands

```bash
node .claude/skills/reel-3d-scenes/tools/make-film.mjs films/<id> --preview 24   # contact sheets in build/films/<id>/
node .claude/skills/reel-3d-scenes/tools/make-film.mjs films/<id>                # full film → out/<id>/<id>.mp4
blender -b --factory-startup -P .claude/skills/reel-3d-scenes/tools/catalog.py -- --out build/kit-catalog   # beings reference stills
blender -b --factory-startup -P films/<id>/film.py -- --timeline build/<id>/voice/timeline.json --film films/<id>/film.json --check   # clash check alone
node node_modules/typescript/bin/tsc -p tsconfig.json                            # build the engine (npm run build fails on this Windows machine)
```

`make-film.mjs` finds Blender and Python by itself (`REEL_BLENDER`, `REEL_LEMO_PYTHON` override). It wipes stale
frames when the script, the kit, `film.json` or the voice timeline change. Frames under `projects/<id>/assets/` are
generated: never commit them.

## Resources

- **Kit**: [tools/reelkit.py](tools/reelkit.py) (materials, primitives, beings, light, camera, frame loop), [tools/reelplan.py](tools/reelplan.py), [tools/overlay.py](tools/overlay.py), [tools/catalog.py](tools/catalog.py), [tools/sheet.py](tools/sheet.py), [tools/make-film.mjs](tools/make-film.mjs)
- **Template**: [assets/film_template.py](assets/film_template.py) and [assets/film_template.json](assets/film_template.json)
- **Rules**: [references/beings.md](references/beings.md), [references/look.md](references/look.md)
- **Worked example**: `films/grecia-templos-3d/`
