import bpy
import gpu
import json
import os
import sys
import time


def emit(value):
    print('REEL_PROBE ' + json.dumps(value, separators=(',', ':')), flush=True)


def args():
    if '--' not in sys.argv:
        return []
    return sys.argv[sys.argv.index('--') + 1:]


def render(output, engine, backend=None):
    scene = bpy.context.scene
    scene.render.engine = engine

    if backend:
        preferences = bpy.context.preferences.addons['cycles'].preferences
        if backend != 'CPU':
            preferences.compute_device_type = backend
        preferences.get_devices()
        devices = list(preferences.devices)
        selected = [device for device in devices if device.type == backend]
        if backend != 'CPU' and not selected:
            raise RuntimeError('no enabled Cycles device for ' + backend)
        for device in devices:
            device.use = device in selected
        scene.cycles.device = 'CPU' if backend == 'CPU' else 'GPU'
        scene.cycles.samples = 1
        scene.cycles.use_denoising = False

    scene.render.resolution_x = 32
    scene.render.resolution_y = 18
    scene.render.resolution_percentage = 100
    scene.render.filepath = output
    started = time.time()
    bpy.ops.render.render(write_still=True)
    if not os.path.isfile(output):
        raise RuntimeError('render output missing')
    return round((time.time() - started) * 1000)


def list_devices():
    preferences = bpy.context.preferences.addons['cycles'].preferences
    cycles = {}
    for backend in ['CPU', 'CUDA', 'OPTIX', 'HIP', 'ONEAPI', 'METAL']:
        try:
            if backend != 'CPU':
                preferences.compute_device_type = backend
            try:
                preferences.refresh_devices()
            except AttributeError:
                pass
            preferences.get_devices()
            cycles[backend] = [device.name for device in preferences.devices if device.type == backend]
        except Exception:
            cycles[backend] = []
    build_hash = bpy.app.build_hash
    if isinstance(build_hash, bytes):
        build_hash = build_hash.decode(errors='replace')
    emit({
        'blender': bpy.app.version_string.split()[0],
        'hash': str(build_hash),
        'python': sys.version.split()[0],
        'cycles': cycles,
    })


def main():
    arguments = args()
    if not arguments:
        raise RuntimeError('missing probe mode')

    if arguments[0] == '--list':
        list_devices()
        return

    if arguments[0] not in ('--verify-cycles', '--verify-eevee'):
        raise RuntimeError('unknown probe mode')

    output_dir = arguments[arguments.index('--out') + 1]
    os.makedirs(output_dir, exist_ok=True)
    if arguments[0] == '--verify-cycles':
        backend = arguments[1]
        output = os.path.join(output_dir, 'probe_' + backend + '.png')
        elapsed = render(output, 'CYCLES', backend)
        emit({'backend': backend, 'ok': True, 'ms': elapsed})
        return

    output = os.path.join(output_dir, 'probe_eevee.png')
    elapsed = render(output, 'BLENDER_EEVEE_NEXT')
    emit({
        'eevee': True,
        'ok': True,
        'ms': elapsed,
        'glRenderer': gpu.platform.renderer_get(),
        'glVendor': gpu.platform.vendor_get(),
        'glBackend': gpu.platform.backend_type_get(),
    })


try:
    main()
except Exception as error:
    emit({'ok': False, 'error': str(error)})
    sys.exit(3)
