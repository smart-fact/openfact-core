from pathlib import Path
import trimesh
for path in Path('.').glob('*.stl'):
    part = trimesh.load_mesh(path)
    assert part.is_volume, path
    print(path, 'closed solid', part.extents)
