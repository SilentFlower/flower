"""在内网通过当前项目的通用包仓库交接大文件。构建机使用当次 CI_JOB_TOKEN。"""
import hashlib
import os
from pathlib import Path
import re
import ssl
import urllib.request


def digest(path):
    """按块校验文件 path，返回 SHA-256。"""
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()


def upload(path, file):
    """把本次作业的 file 上传至内网项目 path，禁止向系统代理或重定向目标发送作业令牌。"""
    env = os.environ
    root = env["CI_API_V4_URL"] + "/projects/" + env["CI_PROJECT_ID"]
    if not re.fullmatch(r"https://[a-zA-Z0-9.:-]+/api/v4/projects/[0-9]+", root):
        raise ValueError("GitLab 地址必须指定 HTTPS API 和项目编号")
    client = urllib.request.OpenerDirector()
    for handler in [urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=ssl.create_default_context()),
                    urllib.request.HTTPDefaultErrorHandler(), urllib.request.HTTPErrorProcessor()]:
        client.add_handler(handler)
    headers = {"JOB-TOKEN": env["CI_JOB_TOKEN"], "Content-Type": "application/octet-stream",
               "Content-Length": str(file.stat().st_size)}
    with file.open("rb") as stream:
        req = urllib.request.Request(root + path, stream, headers, method="PUT")
        with client.open(req, timeout=300) as response:
            if response.status != 201:
                raise ValueError("通用包上传失败")


def package(key, filename):
    """把每次任务的唯一 key 和单一文件名 filename 转为包路径。"""
    if not re.fullmatch(r"[0-9]+", key) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]+", filename):
        raise ValueError("无效的交接文件")
    return f"/packages/generic/flower-desktop-ci/{key}/{filename}"
