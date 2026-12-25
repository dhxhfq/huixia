"""Step 7 接口测试：ComfyUI 状态、参数构建预检、非法值预检拦截、拒绝提交兜底。
红线：绝不发送预检通过的 graph 到 /api/comfy/queue，绝不触发真实 GPU 出图。
测试前后对比 ComfyUI /history 与 /queue 数量，证明 0 个任务被提交。"""
import json
import re
import sys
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
COMFY = "http://127.0.0.1:8188"


def comfy_get(path):
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return json.loads(op.open(COMFY + path, timeout=5).read())


def req(method, path, body=None, query=None):
    url = BASE + path
    if query:
        url += "?" + urllib.parse.urlencode(query)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    r = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"} if data else {})
    try:
        with urllib.request.urlopen(r, timeout=40) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "ignore")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw


def history_count():
    try:
        return len(comfy_get("/history?max_items=50"))
    except Exception:
        return -1


def main():
    try:
        st0 = comfy_get("/system_stats")
    except Exception as ex:
        print(f"[SKIP] ComfyUI 未在线（{COMFY}）：{ex}")
        return
    q0 = comfy_get("/queue")
    h0 = history_count()
    print(f"ComfyUI 在线版本 {st0['system']['comfyui_version']}，初始队列 running={len(q0['queue_running'])} pending={len(q0['queue_pending'])} history={h0}")

    st, status = req("GET", "/api/comfy/status")
    assert st == 200 and status["online"] is True, f"状态接口异常 {st} {status}"
    print("[PASS] GET /api/comfy/status 在线")

    # 找一个含 prompt 工作流的图片
    _, sr = req("POST", "/api/search", {"limit": 60, "offset": 0})
    target = None
    for f in sr["files"]:
        wf = req("GET", "/api/workflow", query={"path": f["fullpath"]})[1]
        if wf.get("has_prompt"):
            target = (f, wf)
            break
    assert target, "未找到含 prompt 的图片样本"
    f, wf = target
    print("测试样本:", f["name"], "模型:", wf["graph_params"].get("model"))

    # 1. 默认预检（不改参数）应通过
    st, prep = req("POST", "/api/comfy/prepare", {"path": f["fullpath"]})
    assert st == 200, f"prepare 失败 {st} {prep}"
    print("原始工作流预检 ok =", prep["preflight"]["ok"], "issues =", prep["preflight"]["issues"])
    assert prep["preflight"]["ok"] is True, f"预期原工作流预检通过，实际失败：{prep['preflight']['issues']}"
    init = prep["initial"]
    assert init["positive"], "初始正向提示词为空"

    # 2. 改提示词、步数、随机种子构建：确认 graph_json 节点被正确修改
    custom_pos = "preflight_unit_test_prompt_12345, masterpiece"
    st, prep2 = req("POST", "/api/comfy/prepare", {
        "path": f["fullpath"],
        "overrides": {"positive": custom_pos, "steps": 17, "random_seed": True, "cfg": 2.5},
    })
    assert st == 200, f"带 overrides prepare 失败 {prep2}"
    g = json.loads(prep2["graph_json"])
    found_pos = any(n.get("inputs", {}).get("text") == custom_pos for n in g.values() if isinstance(n, dict))
    ks = next(n for n in g.values() if n.get("class_type") == "KSampler")["inputs"]
    assert found_pos, "正向提示词未写入 CLIPTextEncode"
    assert ks["steps"] == 17 and float(ks["cfg"]) == 2.5, f"KSampler 参数未生效: steps={ks['steps']} cfg={ks['cfg']}"
    print(f"[PASS] graph 构建：提示词已写入，steps=17 cfg=2.5 seed={ks.get('seed')}，预检 ok={prep2['preflight']['ok']}")

    # 3. 非法模型名预检必须拦截 + queue 提交拒绝（不会触碰 /prompt）
    bad_model = "__nonexistent_model_999999__.gguf"
    st, badPrep = req("POST", "/api/comfy/prepare", {
        "path": f["fullpath"], "overrides": {"model_name": bad_model},
    })
    assert st == 200 and badPrep["preflight"]["ok"] is False, f"不存在模型竟然预检通过: {badPrep}"
    issues = badPrep["preflight"]["issues"]
    print("负例预检 issues[0]:", issues[0] if issues else "(empty)")

    st, rej = req("POST", "/api/comfy/queue", {"graph_json": badPrep["graph_json"], "title": "should_never_submit"})
    assert st == 400, f"预检未通过提交应返回 400，实际 {st} {rej}"
    msg = rej.get("error", "") if isinstance(rej, dict) else str(rej)
    assert "预检未通过" in msg, f"拒绝原因不符合预期: {rej}"
    print("[PASS] 预检未通过提交被 400 拒绝（服务端二次预检生效）")

    # 4. 手工伪造绕过前端：直接传非法 JSON 给 queue 也应 400
    st, rej2 = req("POST", "/api/comfy/queue", {"graph_json": "{broken"})
    assert st == 400, f"坏 JSON 应 400，实际 {st}"

    # 5. 设置接口校验与保存
    st, _ = req("POST", "/api/comfy/settings", {"origin": "not_a_valid_url"})
    assert st == 400, f"非法地址应 400，实际 {st}"
    st, stSave = req("POST", "/api/comfy/settings", {"origin": COMFY})
    assert st == 200 and stSave["online"] is True, f"设置有效地址失败 {stSave}"

    st, jobs = req("GET", "/api/comfy/jobs")
    assert st == 200 and isinstance(jobs.get("jobs"), list)

    # 最终核对 ComfyUI 侧零任务新增
    q1 = comfy_get("/queue")
    h1 = history_count()
    assert len(q1["queue_running"]) == len(q0["queue_running"]) and len(q1["queue_pending"]) == len(q0["queue_pending"]), "队列发生变化！测试触发了真实任务？"
    assert h1 == h0, f"ComfyUI history 数量变化 {h0} -> {h1}，有任务被执行！"
    print(f"[PASS] 零 GPU 任务红线核验：队列与 history 完全未变（history={h1}）")
    print("ALL STEP 7 API TESTS PASS")


if __name__ == "__main__":
    main()
