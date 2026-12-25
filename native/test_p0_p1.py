"""P0/P1 优化专项回归：安全护栏、回收站映射落库与偏好持久化、数据库自动备份、孤儿数据清理。

前置：绘匣已在运行（读取 app.log 最后一个有效端口）。测试自造图片并在 finally 中合法清理。
"""
from __future__ import annotations

import glob
import json
import os
import re
import sqlite3
import time
import urllib.error
import urllib.parse
import urllib.request

from PIL import Image

from test_common import APP_LOG, BACKUP_DIR, DB_PATH, RECYCLE_DIR, ROOT, THUMBS_DIR

BASE = None


def req(path: str, method: str = "GET", body: dict | None = None, params: dict | None = None):
    url = BASE + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    r = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(r, timeout=60) as resp:
        raw = resp.read()
        ct = resp.headers.get("Content-Type", "")
        return resp.status, (json.loads(raw.decode("utf-8")) if "application/json" in ct else raw.decode("utf-8"))


def expect_http_error(fn, expected_code=400):
    try:
        fn()
    except urllib.error.HTTPError as e:
        assert e.code == expected_code, f"期望 HTTP {expected_code}，实际 {e.code}: {e.read().decode()}"
        return e.read().decode("utf-8", "replace")
    raise AssertionError(f"应返回 HTTP {expected_code}，但请求成功了")


def find_base() -> str:
    log = open(APP_LOG, encoding="utf-8", errors="replace").read()
    for port in reversed(re.findall(r"listening on (\d+)", log)):
        b = f"http://127.0.0.1:{port}/infinite_image_browsing"
        try:
            with urllib.request.urlopen(b + "/global_setting", timeout=2):
                return b
        except OSError:
            pass
    raise RuntimeError("未找到运行中的绘匣服务")


def db_query(sql: str):
    con = sqlite3.connect("file:" + DB_PATH.replace("\\", "/") + "?mode=ro", uri=True)
    try:
        return con.execute(sql).fetchone()[0]
    finally:
        con.close()


def main():
    global BASE
    BASE = find_base()
    dirs = [x["path"] for x in req("/global_setting")[1]["extra_paths"]]
    tdir = dirs[-1]
    ts = int(time.time())
    path = os.path.join(tdir, f"zz_p0_test_{ts}.png")
    recycled = os.path.join(RECYCLE_DIR, os.path.basename(path))
    old_prefs = req("/api/prefs")[1]

    # 0. 版本号：/api/version 必须与项目根 VERSION 文件一致
    expected_ver = open(os.path.join(ROOT, "VERSION"), encoding="utf-8").read().strip()
    ver = req("/api/version")[1]
    assert ver.get("version") == expected_ver and ver.get("name") == "绘匣", f"版本不一致: {ver} vs {expected_ver}"
    print(f"[OK] 版本接口与 VERSION 文件一致: 绘匣 v{expected_ver}")

    # 0.5 本地 API 防跨站：恶意 Origin 必须 403，text/plain 简单请求必须 415（均不产生副作用）
    evil_req = urllib.request.Request(
        BASE + "/api/prefs", data=b'{"theme":"dark"}', method="POST",
        headers={"Content-Type": "application/json", "Origin": "http://evil.example"})
    expect_http_error(lambda: urllib.request.urlopen(evil_req, timeout=10), 403)
    plain_req = urllib.request.Request(
        BASE + "/api/prefs", data=b'{"theme":"dark"}', method="POST",
        headers={"Content-Type": "text/plain"})
    expect_http_error(lambda: urllib.request.urlopen(plain_req, timeout=10), 415)
    assert req("/api/prefs")[1].get("theme") == old_prefs.get("theme", "light"), "跨站/非 JSON 请求竟然改动了偏好"
    print("[OK] 本地 API 跨站 Origin 403、text/plain 简单请求 415")

    try:
        Image.new("RGB", (320, 240), (77, 88, 99)).save(path)
        req("/db/update_image_data", "POST", {})

        # 1. 安全护栏：绑定目录内文件禁止直接永久删除；越界源/目标禁止移动；/files 不允许枚举任意目录
        msg = expect_http_error(lambda: req("/delete_files", "POST", {"file_paths": [path]}))
        assert "回收站" in msg and os.path.exists(path), msg
        expect_http_error(lambda: req("/move_files", "POST", {"file_paths": [r"C:\Windows\win.ini"], "dest": RECYCLE_DIR}))
        expect_http_error(lambda: req("/move_files", "POST", {"file_paths": [path], "dest": r"C:\Windows\Temp"}))
        assert os.path.exists(path), "越界移动被拒后文件不应被挪动"
        st, listing = req("/files", params={"folder_path": r"C:\Windows"})
        assert st == 200 and not listing.get("files"), "越界目录枚举未被拦截"
        expect_http_error(lambda: req("/image_geninfo", params={"path": r"C:\Windows\win.ini"}), 404)
        print("[OK] 删除/移动/目录枚举/读取越界护栏全部生效")

        # 2. 回收站原路径映射落库：移入记录 -> 恢复后自动删除
        req("/move_files", "POST", {"file_paths": [path], "dest": RECYCLE_DIR, "create_dest_folder": True, "continue_on_error": False})
        assert os.path.exists(recycled) and not os.path.exists(path)
        origins = req("/api/recycle/origins")[1]["origins"]
        hit = [o for o in origins if os.path.normcase(o["recycle_path"]) == os.path.normcase(recycled)]
        assert hit and os.path.normcase(hit[0]["origin_path"]) == os.path.normcase(path), f"映射未落库: path={path!r}, recycled={recycled!r}, origins={origins!r}"
        req("/move_files", "POST", {"file_paths": [recycled], "dest": tdir, "create_dest_folder": True, "continue_on_error": False})
        assert os.path.exists(path)
        origins2 = req("/api/recycle/origins")[1]["origins"]
        assert not any(os.path.normcase(o["recycle_path"]) == os.path.normcase(recycled) for o in origins2), "恢复后映射未清理"
        print("[OK] 回收站原路径映射写入数据库并在恢复后自动清理")

        # 3. 外观偏好持久化（服务端 app_settings）
        r = req("/api/prefs", "POST", {"theme": "dark", "thumb_size": 260})[1]
        assert r["theme"] == "dark" and r["thumb_size"] == 260, r
        r2 = req("/api/prefs")[1]
        assert r2["theme"] == "dark" and r2["thumb_size"] == 260, r2
        expect_http_error(lambda: req("/api/prefs", "POST", {"theme": "blue"}))
        req("/api/prefs", "POST", {"theme": old_prefs.get("theme", "light"), "thumb_size": old_prefs.get("thumb_size", 210)})
        print("[OK] 主题/缩略图尺寸通过 /api/prefs 落库并可回读")

        # 4. 数据库自动备份存在且可读
        files = sorted(glob.glob(os.path.join(BACKUP_DIR, "gallery-*.db")))
        assert files, f"未生成数据库备份: {BACKUP_DIR}"
        latest = files[-1]
        assert os.path.getsize(latest) > 10000
        con = sqlite3.connect("file:" + latest.replace("\\", "/") + "?mode=ro", uri=True)
        try:
            assert con.execute("PRAGMA quick_check").fetchone()[0] == "ok"
            cnt = con.execute("SELECT COUNT(*) FROM images").fetchone()[0]
        finally:
            con.close()
        assert cnt > 0
        print(f"[OK] 数据库自动备份存在且完整: {os.path.basename(latest)} ({os.path.getsize(latest)} bytes, images={cnt})")

        # 5. 孤儿数据清理：同步后不应再存在孤儿指纹与失效缩略图
        req("/db/update_image_data", "POST", {})
        orphan_fp = db_query("SELECT COUNT(*) FROM file_fingerprints f WHERE NOT EXISTS (SELECT 1 FROM images i WHERE i.path=f.image_path)")
        assert orphan_fp == 0, f"仍有孤儿指纹 {orphan_fp} 条"
        assert len(glob.glob(os.path.join(THUMBS_DIR, "*.jpg"))) <= db_query("SELECT COUNT(*) FROM images") * 8
        print("[OK] 孤儿指纹已清零，缩略图缓存受控")

        print("ALL P0/P1 TESTS PASSED")
    finally:
        if os.path.exists(path):
            try:
                req("/move_files", "POST", {"file_paths": [path], "dest": RECYCLE_DIR, "create_dest_folder": True, "continue_on_error": False})
            except Exception:
                pass
        for p in (recycled, path):
            try:
                if os.path.exists(p) and os.path.normcase(p).startswith(os.path.normcase(RECYCLE_DIR)):
                    req("/delete_files", "POST", {"file_paths": [p]})
            except Exception:
                pass
        req("/db/update_image_data", "POST", {})


if __name__ == "__main__":
    main()