"""原生管理系统新增接口回归测试：高级检索、分页、评分/状态/备注、批量标签、虚拟相册、外部改名重连、安全边界。

前置：原生应用已在运行（通过快捷方式启动，读取 app.log 最后一个有效端口）。
自造测试文件并在 finally 中彻底清理（含用户数据清理），绝不动用户已有图片状态。
"""
from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from PIL import Image

from test_common import APP_LOG, RECYCLE_DIR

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


def find_base() -> str:
    log = open(APP_LOG, encoding="utf-8", errors="replace").read()
    for port in reversed(re.findall(r"listening on (\d+)", log)):
        b = f"http://127.0.0.1:{port}/infinite_image_browsing"
        try:
            with urllib.request.urlopen(b + "/global_setting", timeout=2):
                return b
        except OSError:
            pass
    raise RuntimeError("未找到运行中的原生服务")


def search(**kw):
    body = {
        "keyword": "", "folder_paths": [], "and_tags": [], "not_tags": [], "statuses": [], "ratings": [],
        "offset": 0, "limit": 200, "sort": "newest",
    }
    body.update(kw)
    return req("/api/search", "POST", body)[1]


def expect_http_error(fn, expected_code=400):
    try:
        fn()
    except urllib.error.HTTPError as e:
        assert e.code == expected_code, f"期望 HTTP {expected_code}，实际 {e.code}: {e.read().decode()}"
        return True
    raise AssertionError(f"应返回 HTTP {expected_code}，但请求成功了")


def purge(path: str) -> None:
    """合法清理：先移入回收站，再在回收站内永久删除。"""
    if not os.path.exists(path):
        return
    rp = path
    if not os.path.normcase(path).startswith(os.path.normcase(RECYCLE_DIR)):
        try:
            req("/move_files", "POST", {"file_paths": [path], "dest": RECYCLE_DIR, "create_dest_folder": True, "continue_on_error": False})
        except Exception:
            return
        rp = os.path.join(RECYCLE_DIR, os.path.basename(path))
    if os.path.exists(rp) and os.path.normcase(rp).startswith(os.path.normcase(RECYCLE_DIR)):
        try:
            req("/delete_files", "POST", {"file_paths": [rp]})
        except Exception:
            pass


def main():
    global BASE
    BASE = find_base()

    # 1. 分页与总量
    p1 = search(limit=200, offset=0)
    p2 = search(limit=200, offset=len(p1["files"]))
    assert p1["total"] >= len(p1["files"]) and len(p1["files"]) > 0, p1["total"]
    assert all(f["width"] > 0 and f["height"] > 0 for f in p1["files"]), "宽高未回填"
    if p1["total"] > 200:
        assert p2["total"] == p1["total"] and p2["offset"] == 200 and len(p2["files"]) == p1["total"] - 200
        overlap = {f["fullpath"] for f in p1["files"]} & {f["fullpath"] for f in p2["files"]}
        assert not overlap, "分页出现重复项"
    print(f"[OK] 分页与宽高回填: total={p1['total']}, page1={len(p1['files'])}, page2={len(p2['files'])}")

    # 2. 高级搜索语法（,且 ;或 !排除）与子目录过滤、安全越界拦截
    loras = [t for t in req("/db/basic_info")[1]["tags"] if t["type"] == "lora"]
    assert len(loras) >= 2, "LoRA 标签不足"
    la, lb = loras[0], loras[1]
    only_a = search(and_tags=[la["id"]])["total"]
    only_b = search(and_tags=[lb["id"]])["total"]
    both = search(and_tags=[la["id"], lb["id"]])["total"]
    excl = search(and_tags=[la["id"]], not_tags=[lb["id"]])["total"]
    assert both <= min(only_a, only_b) and excl <= only_a and both + excl <= only_a
    print(f"[OK] 包含/排除标签: A={only_a}, B={only_b}, A&B={both}, A&!B={excl}")

    a_cnt = search(keyword="夜景")["total"]
    or_cnt = search(keyword="夜景;竹林")["total"]
    not_cnt = search(keyword=f"夜景,!{'完全不存在的词zz'}")["total"]
    assert or_cnt >= a_cnt and not_cnt == a_cnt
    print(f"[OK] 关键词 , ; ! 语法: 夜景={a_cnt}, 夜景;竹林={or_cnt}, 夜景排除不存在词={not_cnt}")

    # 越界目录拦截（任意磁盘目录不得通过 folder 参数读入）
    esc = search(folder=r"C:\Windows\System32")
    assert esc["total"] == 0, f"越界目录未拦截: {esc['total']}"
    print("[OK] 越界目录拦截返回 0")

    # 3. 自造测试图片全流程（评分/状态/备注/标签/虚拟相册/外部改名重连）
    dirs = [x["path"] for x in req("/global_setting")[1]["extra_paths"]]
    tdir = dirs[-1]
    tag_name = "回归测试标签"
    col_name = "回归测试相册"
    path1 = os.path.join(tdir, "zz_lib_test_a.png")
    path2 = os.path.join(tdir, "zz_lib_test_b.png")
    renamed = os.path.join(tdir, "zz_lib_test_renamed.png")
    col_id = None

    try:
        Image.new("RGB", (500, 400), (20, 30, 40)).save(path1)
        Image.new("RGB", (800, 600), (40, 50, 60)).save(path2)
        req("/db/update_image_data", "POST", {})

        expect_http_error(lambda: req("/api/asset_meta", "POST", {"paths": [path1], "rating": 9}))
        # 工作流状态精简为 3 档：旧值 4 / 5 一律拒绝
        expect_http_error(lambda: req("/api/asset_meta", "POST", {"paths": [path1], "status": 4}))
        expect_http_error(lambda: req("/api/asset_meta", "POST", {"paths": [path1], "status": 5}))
        expect_http_error(lambda: req("/api/collections/create", "POST", {"name": "   "}))
        print("[OK] 非法参数（评分 9、状态 4/5、空白相册名）均返回 400")

        req("/api/asset_meta", "POST", {"paths": [path1, path2], "rating": 5, "status": 3, "comment": "自造测试备注词"})
        assert len(search(ratings=[5], folder=tdir)["files"]) >= 2
        assert len(search(statuses=[3], folder=tdir)["files"]) >= 2, "状态 3（待精修）筛选失效"
        assert search(keyword="自造测试备注词")["total"] == 2
        print("[OK] 评分/状态/备注写入与筛选（含备注关键词搜索）通过")

        req("/api/user_tags/batch", "POST", {"paths": [path1, path2], "tag": tag_name, "op": "add"})
        u_tag = next(t for t in req("/db/basic_info")[1]["tags"] if t["name"] == tag_name and t["type"] == "user_tag")
        assert len(search(and_tags=[u_tag["id"]])["files"]) == 2
        req("/api/user_tags/batch", "POST", {"paths": [path2], "tag": tag_name, "op": "remove"})
        assert len(search(and_tags=[u_tag["id"]])["files"]) == 1
        print("[OK] 批量加/减自定义标签通过")

        col_id = req("/api/collections/create", "POST", {"name": col_name, "note": "测试说明"})[1]["id"]
        expect_http_error(lambda: req("/api/collections/create", "POST", {"name": col_name}))
        req("/api/collections/items", "POST", {"collection_id": col_id, "paths": [path1, path2], "op": "add"})
        in_col = search(collection_id=col_id)["files"]
        assert {f["fullpath"] for f in in_col} == {path1, path2}
        print("[OK] 虚拟相册创建、重名拒绝、加入与按相册检索通过")

        # 外部改名/移动模拟：直接在磁盘重命名 path1 -> renamed（不通过软件 move_files 接口），触发指纹重连
        os.rename(path1, renamed)
        req("/db/update_image_data", "POST", {})
        found_new = [f for f in search(folder=tdir, keyword="zz_lib_test_renamed")["files"] if f["fullpath"] == renamed]
        assert len(found_new) == 1, "改名后新路径未索引"
        row = found_new[0]
        assert row["rating"] == 5 and row["status"] == 3 and row["comment"] == "自造测试备注词", f"重连后元数据丢失: {row}"
        assert tag_name in row["user_tags"], "重连后自定义标签丢失"
        cols_of_renamed = search(collection_id=col_id)["files"]
        assert {f["fullpath"] for f in cols_of_renamed} == {renamed, path2}, "重连后虚拟相册归属丢失"
        print("[OK] 外部磁盘改名自动重连（评分/状态/备注/自定义标签/虚拟相册全保留）通过")

        # 永久删除清理用户元数据（必须先移入回收站，再在回收站内永久删除）
        req("/move_files", "POST", {"file_paths": [renamed], "dest": RECYCLE_DIR, "create_dest_folder": True, "continue_on_error": False})
        recycled = os.path.join(RECYCLE_DIR, os.path.basename(renamed))
        req("/delete_files", "POST", {"file_paths": [recycled]})
        assert not os.path.exists(renamed) and not os.path.exists(recycled) and search(keyword="zz_lib_test_renamed")["total"] == 0
        assert search(collection_id=col_id)["total"] == 1, "永久删除后相册计数未更新"
        print("[OK] 永久删除同步清理虚拟相册与索引通过")

        print("ALL LIBRARY API TESTS PASSED")
    finally:
        for p in (path1, path2, renamed):
            try: purge(p)
            except Exception: pass
        if col_id is not None:
            try: req("/api/collections/delete", "POST", {"id": col_id})
            except Exception: pass
        # 清理可能残留的测试标签
        try:
            req("/api/user_tags/batch", "POST", {"paths": [path1, path2, renamed], "tag": tag_name, "op": "remove"})
        except Exception:
            pass
        req("/db/update_image_data", "POST", {})


if __name__ == "__main__":
    main()
