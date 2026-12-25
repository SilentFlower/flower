"""把 Mac 应用打成 zip：顶层是应用目录，保留符号链接（框架的 Versions/Current 等）与可执行权限，文件名用 UTF-8。"""
import os
import stat
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

app, target = map(Path, sys.argv[1:])


def entry(name, mode):
    """目录与符号链接的条目：标成 Unix 创建，权限位放在外部属性的高 16 位（解压工具按它还原类型与权限）。"""
    info = ZipInfo(name, (1980, 1, 1, 0, 0, 0))
    info.create_system = 3
    info.external_attr = mode << 16
    return info


with ZipFile(target, "x", compression=ZIP_DEFLATED, compresslevel=3) as archive:
    def add(path):
        name = path.relative_to(app.parent).as_posix()
        mode = os.lstat(path).st_mode
        if stat.S_ISLNK(mode):
            archive.writestr(entry(name, stat.S_IFLNK | 0o755), os.readlink(path))
        elif stat.S_ISDIR(mode):
            archive.writestr(entry(name + "/", stat.S_IFDIR | 0o755), b"")
            for child in sorted(path.iterdir()):
                add(child)
        elif stat.S_ISREG(mode):
            archive.write(path, name)
        else:
            raise SystemExit(f"不支持的文件类型：{path}")

    add(app)
