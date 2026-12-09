# Isolated Blender phase-6 prototype

All files here are experimental and are not imported by the production pipeline. Geometry and materials are created procedurally in `blender/scene.py`; no external assets are used.

## Run

From `reel-engine/` (Node 22+):

```sh
node dist/experiments/phase6-blender/src/cli.js all --config experiments/phase6-blender/configs/reference.json
```

Windows PowerShell uses the same command after `npm run build`; Blender and FFmpeg are resolved from `.tools/win/` or overridden with `REEL_BLENDER`, `REEL_FFMPEG`, and `REEL_FFPROBE`. Linux/WSL uses `.tools/linux/`; when its bundled library directory exists, the runner prepends it to `LD_LIBRARY_PATH`.

Commands: `render`, `validate-frames`, `encode`, and `all`. Rendering supports `--frame N`, `--frames N,N`, `--resume`, `--out DIR`, and `--timeout S`. Output defaults under `build/phase6/blender/<config-name>/`. A resume validates the requested PNGs and rerenders only missing or corrupt frames. Blender stdout progress uses `REEL_READY`, `REEL_FRAME`, and `REEL_DONE` lines. Blender is launched through the existing Process Runner; output frames are atomically renamed from `.partial.png`. FFmpeg output is likewise written as `.partial.mp4`, probed, then renamed.

## Files

- `configs/reference.json`: Cycles CPU, 1280x720, 24fps, 120 frames, 64 samples and denoising.
- `configs/eevee.json`: Eevee Next with the same universal profile.
- `blender/scene.py`: stage cyclorama, torus sculpture, materials, lights, camera orbit and animation.
- `src/`: configuration validation, Blender process wrapper, PNG integrity checks, FFmpeg encoding, errors and CLI.
- `tests/`: Node test-runner checks.

Metrics include render/init/per-frame timing, PNG/video bytes, validation and ffprobe facts. The Process Runner intentionally exposes no child PID, so the prototype samples Blender processes whose command line contains this scene path once per second: Linux reads `/proc/<pid>/status` (`VmHWM`) and `/proc/<pid>/stat` (user+system ticks); Windows polls `Get-CimInstance Win32_Process` for working set and kernel/user time. CPU utilisation is process CPU seconds divided by wall time (one core = 100%). This process-name/command-line association is approximate if the same scene is launched concurrently.
