# 把 GT-R 模型減面成遊戲用的版本（場上有 4 台車，原始檔約 207 萬個三角形、62 MB 太重）
#
# 用法（專案資料夾 projects/hero-racing 裡執行）：
#   /Applications/Blender.app/Contents/MacOS/Blender -b --python tools/decimate-car.py -- \
#     public/models/gtr-r35.glb public/models/gtr-r35-race.glb 120000 10000
# 參數：輸入、輸出、車身的目標三角形數、每個輪子（輪胎＋輪框）的目標三角形數。
# 拿掉展示用的地板（Plane）；其他節點的名稱不變（遊戲用 Wheel.Ft.L、WheelBrake.Ft.L… 找車輪，
# 用材質名稱 CarpaintMetallicBlack 換車漆）。
import bpy, sys
args = sys.argv[sys.argv.index('--') + 1:]
src, out, body_target, wheel_target = args[0], args[1], int(args[2]), int(args[3])
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)
def tris(o):
    me = o.data
    me.calc_loop_triangles()
    return len(me.loop_triangles)
for o in list(bpy.data.objects):
    if o.name == 'Plane':
        bpy.data.objects.remove(o, do_unlink=True)
total = 0
for o in bpy.data.objects:
    if o.type != 'MESH':
        continue
    n = tris(o)
    target = None
    if o.name == 'Body':
        target = body_target
    elif n > 50000:  # 輪胎＋輪框
        target = wheel_target
    if target and n > target:
        m = o.modifiers.new('dec', 'DECIMATE')
        m.decimate_type = 'COLLAPSE'
        m.ratio = target / n
        m.use_collapse_triangulate = True
        bpy.context.view_layer.objects.active = o
        bpy.ops.object.modifier_apply(modifier='dec')
    after = tris(o)
    total += after
    print(f'{o.name:40s} {n:9d} -> {after:9d}')
print('total', total)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_apply=True, export_yup=True,
                          export_texcoords=True, export_normals=True, export_materials='EXPORT',
                          export_draco_mesh_compression_enable=False)
