"""Step 6 接口回归：工作流详情/导出 .json、无损去元数据干净导出。原图绝不改动，测试产物自清理。"""
import json
import os
import re
import shutil
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from test_common import APP_LOG


def find_base():
    with open(APP_LOG, encoding="utf-8", errors="ignore") as f:
        ports = re.findall(r"listening on (\d+)", f.read())
    if not ports:
        raise RuntimeError("未找到运行中的绘匣服务日志：" + APP_LOG)
    return f"http://127.0.0.1:{ports[-1]}/infinite_image_browsing"


BASE = find_base()


def req(method, path, body=None, query=None):
    url = BASE + path
    if query:
        url += "?" + urllib.parse.urlencode(query)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    r = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"} if data else {})
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            raw = resp.read()
            ctype = resp.headers.get("Content-Type", "")
            return resp.status, json.loads(raw) if "json" in ctype else raw.decode("utf-8", "ignore")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "ignore")


def sha_of_idat(path):
    with open(path, "rb") as f:
        buf = f.read()
    import hashlib
    pos = 8
    h = hashlib.sha256()
    types = []
    while pos + 12 <= len(buf):
        (ln,) = struct.unpack(">I", buf[pos:pos + 4])
        ctype = buf[pos + 4:pos + 8].decode("latin1")
        types.append(ctype)
        if ctype == "IDAT":
            h.update(buf[pos:pos + 12 + ln])
        pos += 12 + ln
    return h.hexdigest(), types, os.path.getsize(path)


def main():
    _, s = req("POST", "/api/search", {"limit": 4, "offset": 0})
    files = s["files"]
    assert len(files) >= 2, "图库样本不足 2 张"
    p1 = files[0]["fullpath"]
    p2 = files[1]["fullpath"]
    defaults = req("GET", "/api/export/defaults")[1]
    tmp_root = os.path.join(os.path.dirname(defaults["clean_dir"]), "_test_step6_" + str(int(time.time())))
    os.makedirs(tmp_root, exist_ok=True)
    failures = []
    try:
        # 1. 工作流详情
        st, wf = req("GET", "/api/workflow", query={"path": p1})
        assert st == 200 and "nodes" in wf and "prompt_json" in wf, f"workflow 详情失败 {st}"
        print(f"[PASS] /api/workflow: has_prompt={wf['has_prompt']}, nodes={len(wf['nodes'])}, graph_params_keys={len(wf['graph_params'])}")

        st, nf = req("GET", "/api/workflow", query={"path": p1 + "_not_exists.png"})
        assert st == 400, f"不存在文件应 400，实际 {st}"

        # 2. 导出工作流 JSON（含重名防覆盖 + 非法 JSON 拦截）
        st, ex = req("POST", "/api/workflow/export", {"path": p1, "dir": tmp_root, "filename": "wf_test"})
        assert st == 200 and os.path.isfile(ex["file_path"]), f"导出工作流失败 {ex}"
        st, ex2 = req("POST", "/api/workflow/export", {"path": p1, "dir": tmp_root, "filename": "wf_test"})
        assert st == 200 and ex2["file_path"] != ex["file_path"] and os.path.isfile(ex2["file_path"]), "重名未自动编号"
        st, bad = req("POST", "/api/workflow/export", {"json": "{not valid json", "dir": tmp_root})
        assert st == 400, f"非法 JSON 应 400，实际 {st} {bad}"
        st, bad2 = req("POST", "/api/workflow/export", {"json": ex_prompt_json(), "dir": "relative_dir"})
        assert st == 400, f"相对目录应 400，实际 {st}"
        with open(ex["file_path"], encoding="utf-8") as f:
            parsed = json.load(f)
        assert isinstance(parsed, dict) and len(parsed) > 0
        print("[PASS] /api/workflow/export: 导出合法、重名自动加序号、非法 JSON 与相对路径拦截 400")

        # 3. 干净导出（校验原图未动、副本像素块一致且元数据块清零）
        hash_before, types_before, size_before = sha_of_idat(p1)
        mtime_before = os.path.getmtime(p1)
        st, cl = req("POST", "/api/export/clean", {"paths": [p1, p2, p1 + ".missing"], "dir": os.path.join(tmp_root, "clean_out")})
        assert st == 200 and cl["exported"] == 2 and len(cl["failed"]) == 1, f"干净导出结果异常 {cl}"
        for item in cl["files"]:
            src = item["source"]
            dst = item["output"]
            h_src, t_src, sz_src = sha_of_idat(src)
            h_dst, t_dst, sz_dst = sha_of_idat(dst)
            assert h_src == h_dst, f"像素 IDAT 数据不一致: {src}"
            for meta_t in ("tEXt", "iTXt", "zTXt", "eXIf"):
                assert meta_t not in t_dst, f"净化副本仍含 {meta_t}: {dst}"
            assert os.path.getsize(dst) < sz_src, f"净化副本未变小: {sz_dst} vs {sz_src}"
        hash_after, _, _ = sha_of_idat(p1)
        assert hash_after == hash_before and os.path.getmtime(p1) == mtime_before, "原图被修改！"
        st, over = req("POST", "/api/export/clean", {"paths": [p1] * 1001, "dir": tmp_root})
        assert st == 400, f"超过 1000 张应 400，实际 {st}"
        print(f"[PASS] /api/export/clean: 原图 hash/mtime 未变，副本 IDAT 100% 一致且 tEXt 剥离，超限 1001 张拦截 400")
    except Exception as e:
        failures.append(str(e))
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)
        print("测试导出目录已清理:", not os.path.exists(tmp_root))
    if failures:
        print("FAIL:", failures)
        sys.exit(1)
    print("ALL STEP 6 API TESTS PASS")


def ex_prompt_json():
    return '{"1":{"class_type":"KSampler","inputs":{}}}'


if __name__ == "__main__":
    main()
