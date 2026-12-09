import bpy, json, os, sys, time, math
from mathutils import Vector


def emit(text):
    print(text, flush=True)

def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    config_file = argv[argv.index('--config') + 1]
    with open(config_file, encoding='utf-8') as f: cfg = json.load(f)
    p, ext = cfg['profile'], cfg['ext']['blender']
    if ext.get('testFailure'): raise RuntimeError('test-only scene failure')
    frames = cfg.get('frames') or list(range(p['frames']['start'], p['frames']['end'] + 1))
    started = time.perf_counter()
    bpy.ops.object.select_all(action='SELECT'); bpy.ops.object.delete(use_global=False)
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES' if ext['engine'] == 'cycles' else 'BLENDER_EEVEE_NEXT'
    scene.render.resolution_x, scene.render.resolution_y = p['width'], p['height']
    scene.render.resolution_percentage = 100
    scene.render.fps = p['fps']; scene.frame_start, scene.frame_end = p['frames']['start'], p['frames']['end']
    scene.render.image_settings.file_format = 'PNG'; scene.render.image_settings.color_mode = 'RGB'; scene.render.image_settings.color_depth = '8'; scene.render.image_settings.compression = 15
    scene.render.film_transparent = False
    scene.view_settings.view_transform = 'Standard'; scene.view_settings.look = 'None'; scene.display_settings.display_device = 'sRGB'
    scene.render.image_settings.color_mode = 'RGB'
    if scene.render.engine == 'CYCLES':
        scene.cycles.device = 'CPU'; scene.cycles.samples = ext['samples']; scene.cycles.seed = ext['seed']; scene.cycles.use_denoising = ext['denoise']
        if ext['denoise']:
            scene.cycles.denoiser = 'OPENIMAGEDENOISE'
    else: scene.eevee.taa_render_samples = ext['samples']
    scene.render.threads_mode = 'FIXED' if ext['threads'] else 'AUTO'
    if ext['threads']: scene.render.threads = ext['threads']
    scene.world.color = (0.12, 0.12, 0.12)

    def mat(name, color, metallic=0.0, rough=0.4, emission=None):
        m = bpy.data.materials.new(name); m.diffuse_color = (*color, 1); m.use_nodes = True
        bs = m.node_tree.nodes.get('Principled BSDF'); bs.inputs['Base Color'].default_value = (*color, 1); bs.inputs['Metallic'].default_value = metallic; bs.inputs['Roughness'].default_value = rough
        if emission:
            bs.inputs['Emission Color'].default_value = (*emission, 1); bs.inputs['Emission Strength'].default_value = 2.0
        return m
    metal = mat('Brushed champagne alloy', (0.42,0.28,0.12), .82, .24)
    blue = mat('Glossy cobalt enamel', (.018,.12,.65), .28, .17)
    accent = mat('Luminous cyan accent', (.01,.5,.65), 0, .25, (.02,.8,1))
    floor_mat = mat('Matte graphite cyclorama', (.035,.045,.06), 0, .8)
    # Seamless floor-to-wall cyclorama, swept across the stage width.
    profile = [(-8,0),(2.8,0)]
    for i in range(1,17):
        a = (math.pi/2)*i/16
        profile.append((2.8 + 2.4*math.sin(a), 2.4 - 2.4*math.cos(a)))
    profile.append((5.2,8))
    verts=[]
    for y,z in profile: verts.extend([(-9,y,z-.02),(9,y,z-.02)])
    faces=[(i*2,i*2+1,(i+1)*2+1,(i+1)*2) for i in range(len(profile)-1)]
    mesh=bpy.data.meshes.new('Cyclorama sweep'); mesh.from_pydata(verts,[],faces); mesh.materials.append(floor_mat)
    wall=bpy.data.objects.new('Stage floor and curved backdrop',mesh); scene.collection.objects.link(wall)
    bpy.ops.mesh.primitive_torus_add(major_radius=1.0,minor_radius=.27,major_segments=96,minor_segments=24,location=(0,0,1.25),rotation=(math.radians(24),0,0))
    sculpture=bpy.context.object; sculpture.name='Procedural torus sculpture'; sculpture.data.materials.append(metal)
    for poly in sculpture.data.polygons: poly.use_smooth=True
    sub=sculpture.modifiers.new('Polished subdivision','SUBSURF'); sub.levels=1
    bpy.ops.mesh.primitive_torus_add(major_radius=1.03,minor_radius=.045,major_segments=96,minor_segments=16,location=(0,0,1.25),rotation=(math.radians(24),0,0))
    strip=bpy.context.object; strip.name='Emissive accent orbit'; strip.data.materials.append(accent)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24, radius=.58, location=(0,0,1.25))
    orb=bpy.context.object; orb.name='Cobalt glass core'; orb.data.materials.append(blue)
    bevel=orb.modifiers.new('Soft machined edges','BEVEL'); bevel.width=.06; bevel.segments=3
    for poly in orb.data.polygons: poly.use_smooth=True
    sculpture.rotation_euler[2]=0; sculpture.keyframe_insert(data_path='rotation_euler',frame=p['frames']['start'])
    sculpture.rotation_euler[2]=math.tau; sculpture.keyframe_insert(data_path='rotation_euler',frame=p['frames']['end'])
    sculpture.location.z=1.2; sculpture.keyframe_insert(data_path='location',frame=p['frames']['start'])
    sculpture.location.z=1.38; sculpture.keyframe_insert(data_path='location',frame=(p['frames']['start']+p['frames']['end'])//2)
    sculpture.location.z=1.2; sculpture.keyframe_insert(data_path='location',frame=p['frames']['end'])
    for fc in sculpture.animation_data.action.fcurves:
        for kp in fc.keyframe_points: kp.interpolation='BEZIER'

    def aim(obj, point): obj.rotation_euler=(Vector(point)-obj.location).to_track_quat('-Z','Y').to_euler()
    def area(name, loc, power, color, size):
        bpy.ops.object.light_add(type='AREA', location=loc); o=bpy.context.object; o.name=name; o.data.energy=power; o.data.color=color; o.data.shape='DISK'; o.data.size=size; aim(o,(0,0,1)); return o
    area('Large softbox key',(1,-4,5),900,(1,.78,.58),5)
    area('Cool rim light',(-3,2,3.8),1100,(.28,.58,1),3)
    area('Front fill',(4,-1,2.7),450,(.65,.82,1),3)
    bpy.ops.object.empty_add(type='PLAIN_AXES', location=(0,0,1.2)); pivot=bpy.context.object; pivot.name='Orbital camera pivot'
    bpy.ops.object.camera_add(location=(0,-8,3.1)); cam=bpy.context.object; cam.name='Orbit camera'; cam.data.lens=42; aim(cam,(0,0,1.2)); cam.parent=pivot; cam.matrix_parent_inverse=pivot.matrix_world.inverted(); scene.camera=cam
    pivot.rotation_euler[2]=math.radians(-60); pivot.keyframe_insert(data_path='rotation_euler',frame=p['frames']['start'])
    pivot.rotation_euler[2]=math.radians(60); pivot.keyframe_insert(data_path='rotation_euler',frame=p['frames']['end'])
    for fc in pivot.animation_data.action.fcurves:
        for kp in fc.keyframe_points: kp.interpolation='LINEAR'
    scene.render.image_settings.color_mode='RGB'; scene.render.resolution_percentage=100
    out_dir=os.path.abspath(cfg['outDir']); os.makedirs(out_dir,exist_ok=True)
    emit('REEL_READY '+json.dumps({'initMs':round((time.perf_counter()-started)*1000),'blender':bpy.app.version_string,'engine':ext['engine']}))
    for n in frames:
        scene.frame_set(int(n)); tmp=os.path.join(out_dir,'frame_%04d.partial.png'%n); final=os.path.join(out_dir,'frame_%04d.png'%n)
        scene.render.filepath=tmp; t=time.perf_counter(); bpy.ops.render.render(write_still=True); os.replace(tmp,final)
        emit('REEL_FRAME %d %d'%(n,round((time.perf_counter()-t)*1000)))
    emit('REEL_DONE '+json.dumps({'frames':len(frames)}))

try: main()
except Exception as e:
    import traceback; traceback.print_exc(); raise
