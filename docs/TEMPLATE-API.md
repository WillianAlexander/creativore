# Template API v1

A template is a folder `templates/<id>/` with a manifest (`template.json`, contract `reel.template/v1`) and an ES module (`entry`, usually `template.js`) that the runtime player loads in the browser. Templates are owned by Reel Engine and never import from Lemo-Opuscar.

## Module shape

```js
/** @param {import('../../src/runtime/core').SceneContext} ctx */
async function create(ctx) {           // may be sync or async (await images here)
  // precompute layout once from ctx.scene.params, ctx.theme, ctx.frame
  return {
    render(g, t) { /* draw the frame at t seconds since the scene start */ },
    events() { return [{ t: 0.1, type: 'whoosh' }]; },          // optional
    texts(t) { return [{ id: 'title', text, x0, y0, x1, y1 }]; }, // optional, recommended
  };
}
export default { api: 1, create };
```

The manifest may declare `"api": 1` (absent means 1). The player refuses a module whose `default.api` is not a version it implements.

## `SceneContext` (received once)

| Field | Meaning |
|---|---|
| `api` | `1` |
| `scene.id`, `scene.duration` | Scene id; length in seconds. `render` gets `0 ≤ t < duration`. |
| `scene.params` | Parameters after resolution: every `{"$bind"}` replaced by its value, every `{"$asset"}` by `{asset, type, path}`. Already validated against the manifest's `params` schema. |
| `scene.cues` | `[{t, action, target?}]`, `t` in seconds since the scene start, sorted. Actions are those the manifest lists in `cues`. |
| `frame.width`, `frame.height` | Output size in pixels. |
| `frame.scale` | `height / 1080`: multiply any hand-written pixel size by it. |
| `theme.palette` | Named colours (`background`, `surface`, `text`, `muted`, `accent`, …). |
| `theme.layout` | `margin` (fraction of width), `gap` and `radius` (pixels, already scaled). |
| `theme.style(name)` / `theme.font(name)` | Typography by key (`display`, `heading`, `body`, `caption`, `label`, …), scaled; `font()` returns a `g.font` string. Unknown keys fall back to `body`. |
| `theme.text(name, s)` | Applies the style's `case` (e.g. upper-case labels). |
| `assets.url(ref)` / `assets.image(ref)` | Stage URL of a resolved asset; image loader (await in `create`). |
| `util.measure(font, s)` / `util.wrap(font, s, maxWidth)` | Text measurement and word wrap, usable outside `render`. |
| `util.seg`, `util.ease`, `util.clamp`, `util.lerp` | Timing helpers: `seg(t, a, b)` is 0→1 between `a` and `b`; eases: `linear`, `smooth`, `in`, `out`, `in-out`. |
| `util.rng(seed)` | Seeded random generator (never use `Math.random`). |
| `util.cue(action, n = 0)` | Local time of the n-th cue with that action, or `undefined`. |

## Rules

1. **Deterministic and stateless.** `render(g, t)` must draw the same pixels for the same `t`, in any order, on any worker. No `Date`, no `Math.random`, no state written during `render`.
2. **Draw in frame pixels.** The player has already applied the camera transform and the transition (alpha, wipe clip) to `g`; multiply into `g.globalAlpha` (`g.globalAlpha *= a`) rather than overwriting it, and wrap local changes in `g.save()/g.restore()`.
3. **Do not paint the background.** The player clears the frame with `palette.background` and draws subtitles on top.
4. **Only shipped fonts.** Use `ctx.theme.font(...)`; families come from the theme, which ships its font files.
5. **Events** use local times inside `[0, duration]` and only types listed in the manifest's `emits`. The scene's `sfx` setting filters them; the player adds a `scene` event at every scene start.
6. **Texts** report every readable string visible at `t`, with its **full** text from its first visible frame and its box in frame pixels (before the camera; the player maps it). Mark strings that are not meant to be read in full with `pass: true` (e.g. a counter while it counts).
7. **Canvas 2D first.** Declare `"kind": "canvas2d"`; `webgl`/`three` are allowed but warned about on CPU-only servers.

## Versioning

Adding optional fields to `SceneContext` keeps `api: 1`. Removing or changing a field, or changing a rule above, creates `api: 2`; the player will then load modules of every supported api version.
