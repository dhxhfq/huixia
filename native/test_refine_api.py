"""细化闭环接口测试（v1.3.0）：自带 Mock ComfyUI（回环地址随机端口），不触碰真实 GPU / 真实 ComfyUI。

覆盖：
1. options：从源图元数据带出 checkpoint / LoRA / 提示词 / 采样参数，探测模型放大能力，路径白名单
2. prepare：img2img / upscale 模板构图 + 上传去重文件名 + 服务端预检；非法参数 / 不存在模型拦截
3. queue：服务端重建 + 二次预检拒绝（不调 /prompt）；提交后 tracked：queued → running → success
4. 结果回收：/view 下载到 <数据目录>/refined 并入库 + 血缘；已绑定目录同名输出「认领」；链式迭代血缘
5. 失败 / 取消排队 / 取消运行中（interrupt）/ 原参数重试（同 seed）/ 消失任务标记 interrupted / ComfyUI 离线保持状态
6. refined 目录受保护（不可绑定）、参与检索与缩略图/文件白名单
"""
import io
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from test_common import APP_LOG

DATA_DIR = os.environ.get("HUIXIA_DATA_DIR", "")
REFINED_DIR = os.path.join(DATA_DIR, "refined") if DATA_DIR else ""
DEFAULT_ORIGIN = "http://127.0.0.1:8188"


def find_base():
    with open(APP_LOG, encoding="utf-8", errors="ignore") as f:
        ports = re.findall(r"listening on (\d+)", f.read())
    if not ports:
        raise RuntimeError("未找到运行中的绘匣服务日志：" + APP_LOG)
    return f"http://127.0.0.1:{ports[-1]}/infinite_image_browsing"


BASE = find_base()
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def req(method, path, body=None, query=None, timeout=60):
    url = BASE + path
    if query:
        url += "?" + urllib.parse.urlencode(query)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    r = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"} if data is not None else {})
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            raw = resp.read()
            ctype = resp.headers.get("Content-Type", "")
            return resp.status, (json.loads(raw.decode("utf-8")) if "json" in ctype else raw.decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "ignore")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw


# ---------------------------------------------------------------------------
# Mock ComfyUI
# ---------------------------------------------------------------------------
OBJECT_INFO = {
    "CheckpointLoaderSimple": {"input": {"required": {"ckpt_name": [["fixture_base.safetensors", "other_model.safetensors"]]}}, "output": ["MODEL", "CLIP", "VAE"]},
    "LoraLoader": {"input": {"required": {
        "model": ["MODEL"], "clip": ["CLIP"],
        "lora_name": [["fixture_lora_a.safetensors", "fixture_lora_b.safetensors"]],
        "strength_model": ["FLOAT", {"default": 1.0, "min": -100.0, "max": 100.0}],
        "strength_clip": ["FLOAT", {"default": 1.0, "min": -100.0, "max": 100.0}]}}, "output": ["MODEL", "CLIP"]},
    "CLIPTextEncode": {"input": {"required": {"text": ["STRING", {"multiline": True}], "clip": ["CLIP"]}}, "output": ["CONDITIONING"]},
    "VAEEncode": {"input": {"required": {"pixels": ["IMAGE"], "vae": ["VAE"]}}, "output": ["LATENT"]},
    "KSampler": {"input": {"required": {
        "model": ["MODEL"], "seed": ["INT", {"default": 0, "min": 0, "max": 9007199254740991}],
        "steps": ["INT", {"default": 20, "min": 1, "max": 10000}],
        "cfg": ["FLOAT", {"default": 8.0, "min": 0.0, "max": 100.0}],
        "sampler_name": [["euler", "euler_ancestral", "dpmpp_2m", "ddim"]],
        "scheduler": [["normal", "karras", "exponential"]],
        "positive": ["CONDITIONING"], "negative": ["CONDITIONING"], "latent_image": ["LATENT"],
        "denoise": ["FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0}]}}, "output": ["LATENT"]},
    "VAEDecode": {"input": {"required": {"samples": ["LATENT"], "vae": ["VAE"]}}, "output": ["IMAGE"]},
    "SaveImage": {"input": {"required": {"images": ["IMAGE"], "filename_prefix": ["STRING", {"default": "ComfyUI"}]}}, "output": []},
    "UpscaleModelLoader": {"input": {"required": {"model_name": [["4x-UltraSharp.pth", "RealESRGAN_x4plus.pth"]]}}, "output": ["UPSCALE_MODEL"]},
    "ImageUpscaleWithModel": {"input": {"required": {"upscale_model": ["UPSCALE_MODEL"], "image": ["IMAGE"]}}, "output": ["IMAGE"]},
    "ImageScale": {"input": {"required": {
        "image": ["IMAGE"], "upscale_method": [["nearest-exact", "bilinear", "area", "bicubic", "lanczos"]],
        "width": ["INT", {"default": 512, "min": 0, "max": 8192}],
        "height": ["INT", {"default": 512, "min": 0, "max": 8192}],
        "crop": [["disabled", "center"]]}}, "output": ["IMAGE"]},
}


class MockState:
    def __init__(self):
        self.lock = threading.RLock()
        self.input_files = set()
        self.uploads = []
        self.prompts = []
        self.pending = []
        self.running = []
        self.history = {}
        self.outputs = {}
        self.deleted = []
        self.interrupts = 0
        self.seq = 0


def make_png_bytes(size=(128, 128), color=(210, 120, 40), text=None):
    from PIL import Image, PngImagePlugin
    img = Image.new("RGB", size, color)
    meta = PngImagePlugin.PngInfo()
    if text:
        meta.add_text("parameters", text)
    buf = io.BytesIO()
    img.save(buf, format="PNG", pnginfo=meta)
    return buf.getvalue()


def parse_multipart_image(body: bytes, content_type: str):
    m = re.search(r"boundary=([^;]+)", content_type or "")
    if not m:
        return None, b""
    boundary = m.group(1).strip().strip('"').encode()
    for part in body.split(b"--" + boundary):
        # .NET 的 MultipartFormDataContent 对 name/filename 不一定加引号（Core 3.0+ 去掉了引号），两种写法都兼容
        if not re.search(rb'name="?image"?\s*[;\r\n]', part[:800]):
            continue
        head, sep, data = part.partition(b"\r\n\r\n")
        if not sep:
            continue
        fn = re.search(rb'filename="?([^";\r\n]*)"?', head)
        if data.endswith(b"\r\n"):
            data = data[:-2]
        return (fn.group(1).decode("utf-8", "replace") if fn else None), data
    return None, b""


def make_handler(state: MockState):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def _send(self, code, obj=None, raw=None, ctype="application/json"):
            if raw is None:
                raw = json.dumps(obj if obj is not None else {}).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _body(self):
            n = int(self.headers.get("Content-Length") or 0)
            return self.rfile.read(n) if n > 0 else b""

        def _obj_info(self, cls):
            if cls == "LoadImage":
                with state.lock:
                    return {"input": {"required": {"image": [sorted(state.input_files)]}}, "output": ["IMAGE", "MASK"]}
            return OBJECT_INFO.get(cls)

        @staticmethod
        def _qitem(pid):
            return [0, pid, {}, {"client_id": "mock"}, []]

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)
            if path == "/system_stats":
                return self._send(200, {"system": {"comfyui_version": "0.3.99-mock", "ram_free": 4000000000}})
            if path == "/queue":
                with state.lock:
                    return self._send(200, {"queue_running": [self._qitem(p) for p in state.running], "queue_pending": [self._qitem(p) for p in state.pending]})
            if path.startswith("/object_info/"):
                cls = urllib.parse.unquote(path[len("/object_info/"):])
                info = self._obj_info(cls)
                return self._send(200, {cls: info} if info is not None else {})
            if path.startswith("/history/"):
                pid = urllib.parse.unquote(path[len("/history/"):])
                with state.lock:
                    entry = state.history.get(pid)
                return self._send(200, {pid: entry} if entry is not None else {})
            if path == "/view":
                fn = (qs.get("filename") or [""])[0]
                with state.lock:
                    data = state.outputs.get(fn)
                if data is None:
                    return self._send(404, {"error": "not found"})
                return self._send(200, raw=data, ctype="image/png")
            if path == "/mock/state":
                with state.lock:
                    return self._send(200, {
                        "uploads": list(state.uploads),
                        "prompts": [{"prompt_id": p["prompt_id"], "graph": p["graph"]} for p in state.prompts],
                        "pending": list(state.pending), "running": list(state.running),
                        "deleted": list(state.deleted), "interrupts": state.interrupts,
                    })
            return self._send(404, {"error": "mock no route " + path})

        def do_POST(self):
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            body = self._body()
            if path == "/upload/image":
                fn, data = parse_multipart_image(body, self.headers.get("Content-Type", ""))
                with state.lock:
                    state.uploads.append({"filename": fn, "size": len(data)})
                    if fn:
                        state.input_files.add(fn)
                return self._send(200, {"name": fn or "", "subfolder": "", "type": "input"})
            try:
                payload = json.loads(body.decode("utf-8")) if body else {}
            except Exception:
                payload = {}
            if path == "/prompt":
                graph = payload.get("prompt") or {}
                for node in graph.values():
                    if isinstance(node, dict) and node.get("class_type") == "LoadImage":
                        img = node.get("inputs", {}).get("image")
                        with state.lock:
                            if img not in state.input_files:
                                return self._send(400, {"error": {"type": "prompt_outputs_failed_validation", "message": f"Invalid image file: {img}"}, "node_errors": {}})
                with state.lock:
                    state.seq += 1
                    pid = f"mock-{state.seq}-{os.urandom(3).hex()}"
                    state.prompts.append({"prompt_id": pid, "graph": graph})
                    state.pending.append(pid)
                    number = state.seq
                return self._send(200, {"prompt_id": pid, "number": number, "node_errors": {}})
            if path == "/queue":
                with state.lock:
                    for pid in (payload.get("delete") or []):
                        state.deleted.append(pid)
                        if pid in state.pending:
                            state.pending.remove(pid)
                return self._send(200, {})
            if path == "/interrupt":
                with state.lock:
                    state.interrupts += 1
                    if state.running:
                        pid = state.running.pop(0)
                        state.history[pid] = {"status": {"status_str": "error", "completed": False, "messages": [["execution_interrupted", {}]]}, "outputs": {}}
                return self._send(200, {})
            if path == "/mock/run":
                pid = payload.get("prompt_id")
                with state.lock:
                    if pid in state.pending:
                        state.pending.remove(pid)
                    if pid not in state.running:
                        state.running.append(pid)
                return self._send(200, {"ok": True})
            if path == "/mock/finish":
                pid = payload.get("prompt_id")
                fn = payload.get("filename") or "refine_mock_out.png"
                target = payload.get("local_target")
                data = make_png_bytes((128, 128), (210, 120, 40))
                with state.lock:
                    for lst in (state.running, state.pending):
                        if pid in lst:
                            lst.remove(pid)
                    if target:
                        with open(target, "wb") as f:
                            f.write(data)
                    else:
                        state.outputs[fn] = data
                    state.history[pid] = {"status": {"status_str": "success", "completed": True, "messages": []},
                                          "outputs": {"9": {"images": [{"filename": fn, "subfolder": "", "type": "output"}]}}}
                return self._send(200, {"ok": True})
            if path == "/mock/fail":
                pid = payload.get("prompt_id")
                with state.lock:
                    if pid in state.running:
                        state.running.remove(pid)
                    state.history[pid] = {"status": {"status_str": "error", "completed": False, "messages": [
                        ["execution_error", {"node_id": "8", "node_type": "KSampler", "exception_type": "RuntimeError", "exception_message": "mock boom"}]]},
                        "outputs": {}}
                return self._send(200, {"ok": True})
            if path == "/mock/vanish":
                pid = payload.get("prompt_id")
                with state.lock:
                    for lst in (state.running, state.pending):
                        if pid in lst:
                            lst.remove(pid)
                return self._send(200, {"ok": True})
            return self._send(404, {"error": "mock no route " + path})

    return Handler


MOCK_ORIGIN = ""


def mock_post(path, body=None):
    data = json.dumps(body or {}).encode("utf-8")
    r = urllib.request.Request(MOCK_ORIGIN + path, data=data, method="POST", headers={"Content-Type": "application/json"})
    with OPENER.open(r, timeout=5) as resp:
        return json.loads(resp.read())


def mock_state():
    with OPENER.open(MOCK_ORIGIN + "/mock/state", timeout=5) as resp:
        return json.loads(resp.read())


# ---------------------------------------------------------------------------
# 业务辅助
# ---------------------------------------------------------------------------
def wait_job(job_id, pred, timeout=25.0, desc="状态"):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        st, data = req("GET", "/api/refine/jobs", query={"limit": 60})
        assert st == 200, f"jobs 接口失败 {st} {data}"
        job = next((j for j in data["jobs"] if j["id"] == job_id), None)
        last = job
        if job and pred(job):
            return job
        time.sleep(0.4)
    raise AssertionError(f"等待任务 #{job_id} {desc} 超时，最后状态：{last}")


def set_origin(origin):
    st, r = req("POST", "/api/comfy/settings", {"origin": origin})
    assert st == 200, f"设置 ComfyUI 地址失败 {st} {r}"
    return r


def ksampler_of(graph):
    return next(n for n in graph.values() if n.get("class_type") == "KSampler")["inputs"]


def main():
    global MOCK_ORIGIN
    state = MockState()
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state))
    MOCK_ORIGIN = f"http://127.0.0.1:{server.server_address[1]}"
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print("Mock ComfyUI:", MOCK_ORIGIN)

    created_files = []
    created_job_ids = []
    claimed_target = ""
    try:
        assert os.path.isdir(REFINED_DIR), f"细化结果目录未创建：{REFINED_DIR}"

        # 定位测试素材与目录
        st, search = req("POST", "/api/search", {"limit": 5, "offset": 0, "sort": "newest"})
        assert st == 200 and search["files"], f"检索失败 {st}"
        src = search["files"][0]
        assert src["name"] == "huixia_fixture_219.png", f"预期最新夹具为 219，实际 {src['name']}"
        st, gs = req("GET", "/global_setting")
        roots = [p["path"] for p in gs["extra_paths"]]
        refined_norm = os.path.normcase(REFINED_DIR.rstrip("\\/"))
        assert any(os.path.normcase(r.rstrip("\\/")) == refined_norm for r in roots), f"/global_setting 未包含细化结果目录：{roots}"
        images_dir = next(r for r in roots if os.path.normcase(r.rstrip("\\/")) != refined_norm and "images" in os.path.basename(r).lower())
        print("源图:", src["fullpath"], "绑定目录:", images_dir)

        # 切换到 Mock ComfyUI
        info = set_origin(MOCK_ORIGIN)
        assert info["online"] is True and info["version"] == "0.3.99-mock", f"Mock 连接失败：{info}"

        # ---------------- 1. options ----------------
        st, opts = req("GET", "/api/refine/options", query={"path": src["fullpath"]})
        assert st == 200, f"options 失败 {st} {opts}"
        assert opts["width"] == 96 and opts["height"] == 96 and len(opts["sha16"]) == 16, opts
        assert opts["comfy"]["online"] is True and opts["comfy"]["remote"] is False and opts["comfy"]["version"] == "0.3.99-mock"
        m2i = opts["modes"]["img2img"]
        assert m2i["available"] is True, m2i
        d = m2i["defaults"]
        assert d["checkpoint"] == "fixture_base.safetensors", d
        assert d["positive"] == "huixia fixture prompt 219, bamboo", d["positive"]
        assert d["negative"] == "low quality, blurry", d["negative"]
        assert d["steps"] == 28 and abs(d["cfg"] - 7.0) < 1e-6 and d["sampler_name"] == "euler" and d["scheduler"] == "normal", d
        assert abs(d["denoise"] - 0.35) < 1e-6 and d["random_seed"] is True and d["use_loras"] is True, d
        assert len(d["loras"]) == 1 and d["loras"][0]["name"] == "fixture_lora_b.safetensors" and abs(d["loras"][0]["weight"] - 0.6) < 1e-6 and d["loras"][0]["available"] is True, d["loras"]
        assert "fixture_base.safetensors" in m2i["checkpoints"] and "euler" in m2i["samplers"] and "normal" in m2i["schedulers"]
        ups = opts["modes"]["upscale"]
        assert ups["available"] is True and ups["defaults"]["upscale_model"] == "4x-UltraSharp.pth", ups
        assert ups["defaults"]["upscale_method"] == "lanczos" and "RealESRGAN_x4plus.pth" in ups["models"]
        print("[PASS] options：元数据带出 checkpoint / LoRA / 提示词 / 采样参数，放大模型默认首选 4x-UltraSharp")

        # 路径白名单与参数校验
        st, _ = req("GET", "/api/refine/options", query={"path": ""})
        assert st == 400, f"空路径应 400，实际 {st}"
        st, _ = req("GET", "/api/refine/options", query={"path": os.path.join(DATA_DIR, "not_allowed.png")})
        assert st == 403, f"越界路径应 403，实际 {st}"
        st, _ = req("GET", "/api/refine/options", query={"path": os.path.join(images_dir, "missing_xxx.png")})
        assert st == 403 or st == 400, f"不存在源图应被拒绝，实际 {st}"
        st, _ = req("POST", "/api/settings/bound_dirs", {"path": REFINED_DIR, "op": "add"})
        assert st == 400 and "细化结果目录" in str(_), f"细化结果目录不应允许手动绑定：{st} {_}"
        print("[PASS] 路径白名单：越界 403，细化结果目录禁止手动绑定")

        # ---------------- 2. prepare img2img（显式参数） ----------------
        custom_pos = "mock refine prompt, bamboo, soft light"
        params_img2img = {
            "mode": "img2img", "checkpoint": "fixture_base.safetensors", "positive": custom_pos, "negative": "bad anatomy",
            "steps": 12, "cfg": 6.5, "denoise": 0.3, "sampler_name": "euler_ancestral", "scheduler": "karras",
            "random_seed": True, "use_loras": True, "loras": [{"name": "fixture_lora_b.safetensors", "weight": 0.55}],
        }
        up0 = len(mock_state()["uploads"])
        st, prep = req("POST", "/api/refine/prepare", {"path": src["fullpath"], "mode": "img2img", "params": params_img2img})
        assert st == 200, f"prepare 失败 {st} {prep}"
        assert prep["ok"] is True and prep["preflight"]["ok"] is True, prep
        assert prep["remote"] is False and prep["mode"] == "img2img" and prep["target_width"] == 96 and prep["target_height"] == 96
        upload_name = prep["upload_name"]
        assert re.fullmatch(r"huixia_[0-9a-f]{16}\.png", upload_name), upload_name
        g = json.loads(prep["graph_json"])
        classes = [n["class_type"] for n in g.values()]
        for need in ("CheckpointLoaderSimple", "LoraLoader", "CLIPTextEncode", "LoadImage", "VAEEncode", "KSampler", "VAEDecode", "SaveImage"):
            assert need in classes, f"模板缺少节点 {need}: {classes}"
        lora = next(n for n in g.values() if n["class_type"] == "LoraLoader")["inputs"]
        assert lora["lora_name"] == "fixture_lora_b.safetensors" and abs(lora["strength_model"] - 0.55) < 1e-6 and abs(lora["strength_clip"] - 0.55) < 1e-6, lora
        texts = [n["inputs"]["text"] for n in g.values() if n["class_type"] == "CLIPTextEncode"]
        assert custom_pos in texts and "bad anatomy" in texts, texts
        assert next(n for n in g.values() if n["class_type"] == "LoadImage")["inputs"]["image"] == upload_name
        ks = ksampler_of(g)
        assert ks["steps"] == 12 and abs(ks["cfg"] - 6.5) < 1e-6 and abs(ks["denoise"] - 0.3) < 1e-6, ks
        assert ks["sampler_name"] == "euler_ancestral" and ks["scheduler"] == "karras" and ks["seed"] > 0, ks
        save = next(n for n in g.values() if n["class_type"] == "SaveImage")["inputs"]
        assert re.fullmatch(r"huixia/refine/\d{8}_[0-9a-f]{6}", save["filename_prefix"]), save["filename_prefix"]
        assert prep["params"]["random_seed"] is False and prep["params"]["seed"] == ks["seed"], prep["params"]
        assert "seed" in prep["params_summary"] and "重绘强度 0.3" in prep["params_summary"], prep["params_summary"]
        ms = mock_state()
        assert len(ms["uploads"]) == up0 + 1 and ms["uploads"][-1]["filename"] == upload_name, ms["uploads"]
        assert len(ms["prompts"]) == 0, "prepare 阶段不应调用 /prompt"
        print(f"[PASS] prepare img2img：模板构图完整、源图上传（{upload_name}）、预检通过、未调用 /prompt")

        # 默认参数（不传 params，全用源图元数据）
        st, prep_def = req("POST", "/api/refine/prepare", {"path": src["fullpath"], "mode": "img2img"})
        assert st == 200 and prep_def["ok"] is True, prep_def
        ksd = ksampler_of(json.loads(prep_def["graph_json"]))
        assert ksd["steps"] == 28 and abs(ksd["denoise"] - 0.35) < 1e-6 and ksd["sampler_name"] == "euler" and ksd["scheduler"] == "normal", ksd
        assert prep_def["params"]["checkpoint"] == "fixture_base.safetensors" and len(prep_def["params"]["loras"]) == 1, prep_def["params"]
        print("[PASS] prepare img2img 默认值：沿用源图 steps=28 / euler / normal / LoRA 组合 / denoise=0.35")

        # 参数非法 / 不存在模型
        st, err = req("POST", "/api/refine/prepare", {"path": src["fullpath"], "mode": "img2img", "params": {**params_img2img, "denoise": 2.0}})
        assert st == 400 and "denoise" in str(err), f"denoise 越界应 400：{st} {err}"
        st, err = req("POST", "/api/refine/prepare", {"path": src["fullpath"], "mode": "img2img", "params": {**params_img2img, "checkpoint": ""}})
        assert st == 400, f"空 checkpoint 应 400：{st} {err}"
        st, bad = req("POST", "/api/refine/prepare", {"path": src["fullpath"], "mode": "img2img", "params": {**params_img2img, "checkpoint": "__bad_model__.safetensors"}})
        assert st == 200 and bad["ok"] is False and bad["preflight"]["issues"], f"不存在模型应预检不通过：{st} {bad}"
        assert any("ckpt_name" in s for s in bad["preflight"]["issues"]), bad["preflight"]["issues"]
        st, bad_ups = req("POST", "/api/refine/prepare", {"path": src["fullpath"], "mode": "upscale", "params": {"upscale_model": "__bad_upscaler__.pth"}})
        assert st == 200 and bad_ups["ok"] is False and any("model_name" in s for s in bad_ups["preflight"]["issues"]), bad_ups
        print("[PASS] prepare 负例：denoise 越界 / 空模型 400；不存在 checkpoint / 放大模型 预检拦截")

        # ---------------- 3. prepare upscale ----------------
        st, prep_up = req("POST", "/api/refine/prepare", {"path": src["fullpath"], "mode": "upscale"})
        assert st == 200 and prep_up["ok"] is True, prep_up
        gu = json.loads(prep_up["graph_json"])
        cu = [n["class_type"] for n in gu.values()]
        for need in ("LoadImage", "UpscaleModelLoader", "ImageUpscaleWithModel", "ImageScale", "SaveImage"):
            assert need in cu, f"放大模板缺少节点 {need}: {cu}"
        assert next(n for n in gu.values() if n["class_type"] == "UpscaleModelLoader")["inputs"]["model_name"] == "4x-UltraSharp.pth"
        scale_in = next(n for n in gu.values() if n["class_type"] == "ImageScale")["inputs"]
        assert scale_in["width"] == 192 and scale_in["height"] == 192 and scale_in["crop"] == "disabled" and scale_in["upscale_method"] == "lanczos", scale_in
        assert prep_up["target_width"] == 192 and prep_up["target_height"] == 192 and prep_up["mode"] == "upscale"
        st, prep_up2 = req("POST", "/api/refine/prepare", {"path": src["fullpath"], "mode": "upscale", "params": {"scale": 4, "max_side": 256}})
        assert st == 200 and prep_up2["ok"] is True and prep_up2["target_width"] == 256 and prep_up2["target_height"] == 256, prep_up2
        st, err = req("POST", "/api/refine/prepare", {"path": src["fullpath"], "mode": "upscale", "params": {"scale": 9}})
        assert st == 400, f"scale 越界应 400：{st} {err}"
        print("[PASS] prepare upscale：96×96 ×2 → 192×192；max_side=256 限制生效 → 256×256；scale 越界 400")

        # ---------------- 4. queue 拒绝非法参数（服务端二次预检） ----------------
        prompts_before = len(mock_state()["prompts"])
        st, rej = req("POST", "/api/refine/queue", {"path": src["fullpath"], "mode": "img2img", "params": {**params_img2img, "checkpoint": "__bad_model__.safetensors"}})
        assert st == 400, f"预检未通过 queue 应 400：{st} {rej}"
        assert isinstance(rej, dict) and "预检未通过" in rej.get("error", "") and rej.get("issues"), rej
        assert len(mock_state()["prompts"]) == prompts_before, "预检未通过却调用了 /prompt！"
        st, err = req("POST", "/api/refine/queue", {"path": src["fullpath"], "mode": "no_such_mode"})
        assert st == 400, f"非法模式应 400：{st} {err}"
        print("[PASS] queue 负例：服务端二次预检未通过 → 400 且未调用 /prompt；非法模式 400")

        # ---------------- 5. queue img2img → 跟踪 → /view 下载回收 ----------------
        st, q1 = req("POST", "/api/refine/queue", {"path": src["fullpath"], "mode": "img2img", "params": params_img2img})
        assert st == 200 and q1.get("ok") is True, f"queue 失败 {st} {q1}"
        job1, pid1 = q1["job_id"], q1["prompt_id"]
        created_job_ids.append(job1)
        assert q1["status"] == "queued" and q1["target_width"] == 96 and q1["params"]["seed"] == q1["params"]["seed"]
        ms = mock_state()
        assert ms["pending"] == [pid1], ms["pending"]
        msgs = next(p for p in ms["prompts"] if p["prompt_id"] == pid1)
        seed1 = ksampler_of(msgs["graph"])["seed"]
        assert seed1 == q1["params"]["seed"] > 0, (seed1, q1["params"]["seed"])
        job = wait_job(job1, lambda j: j["status"] == "queued", 5, "queued")
        assert job["source_name"] == "huixia_fixture_219.png" and job["mode_label"] == "轻量重绘" and job["source_exists"] is True

        mock_post("/mock/run", {"prompt_id": pid1})
        wait_job(job1, lambda j: j["status"] == "running", 10, "running")
        print("[PASS] queue → 后台跟踪 queued → running")

        out_name = "refine_mock_download_1.png"
        mock_post("/mock/finish", {"prompt_id": pid1, "filename": out_name})
        job = wait_job(job1, lambda j: j["status"] == "success", 15, "success")
        assert job["error"] == "", job["error"]
        assert len(job["outputs"]) == 1, job["outputs"]
        out = job["outputs"][0]
        expect_path = os.path.join(REFINED_DIR, time.strftime("%Y%m%d"), out_name)
        assert os.path.normcase(out["local_path"]) == os.path.normcase(expect_path), (out["local_path"], expect_path)
        assert out["source"] == "downloaded" and out["exists"] is True and os.path.isfile(out["local_path"])
        created_files.append(out["local_path"])
        print(f"[PASS] 结果回收：/view 下载到 {out['local_path']} 并入库")

        # 结果图可检索 / 可读缩略图与文件 / 可再细化
        st, found = req("POST", "/api/search", {"limit": 20, "offset": 0, "sort": "newest", "folder_paths": [REFINED_DIR]})
        assert st == 200 and any(os.path.normcase(f["fullpath"]) == os.path.normcase(out["local_path"]) for f in found["files"]), f"细化结果未参与检索：{found.get('total')}"
        st, _ = req("GET", "/image-thumbnail", query={"path": out["local_path"], "size": "96x96"})
        assert st == 200, f"细化结果缩略图不可读：{st}"
        st, _ = req("GET", "/file", query={"path": out["local_path"]})
        assert st == 200
        st, opt_res = req("GET", "/api/refine/options", query={"path": out["local_path"]})
        assert st == 200, f"细化结果应可作为再次细化的源图：{st} {opt_res}"
        print("[PASS] refined 目录参与检索，缩略图 / 原文件白名单放行，结果图可再次细化")

        # 血缘（下载回收）
        st, lin = req("GET", "/api/refine/lineage", query={"path": out["local_path"]})
        assert st == 200 and lin["parent"] and os.path.normcase(lin["parent"]["path"]) == os.path.normcase(src["fullpath"]), lin
        assert lin["parent"]["mode"] == "img2img" and lin["parent"]["job_id"] == job1 and "重绘强度 0.3" in lin["parent"]["params_summary"], lin["parent"]
        assert len(lin["chain"]) == 2
        st, lin_src = req("GET", "/api/refine/lineage", query={"path": src["fullpath"]})
        assert st == 200 and lin_src["parent"] is None and any(os.path.normcase(c["path"]) == os.path.normcase(out["local_path"]) for c in lin_src["children"]), lin_src
        print("[PASS] 血缘：结果图 parent 指向源图，源图 children 列出结果图")

        # ack 已读
        st, acked = req("POST", "/api/refine/jobs/ack", {"ids": [job1]})
        assert st == 200 and acked.get("ok") is True
        st, jobs_all = req("GET", "/api/refine/jobs", query={"limit": 60})
        j1 = next(j for j in jobs_all["jobs"] if j["id"] == job1)
        assert j1["notified"] is True and j1["finished_at"] > 0
        print("[PASS] ack：已读标记生效")

        # ---------------- 6. queue upscale 细化「结果图」→ 认领已绑定目录中的本地输出 → 三连环血缘 ----------------
        st, q2 = req("POST", "/api/refine/queue", {"path": out["local_path"], "mode": "upscale", "params": {"upscale_model": "4x-UltraSharp.pth", "scale": 2, "max_side": 1536, "upscale_method": "lanczos"}})
        assert st == 200 and q2.get("ok") is True, f"queue upscale 失败 {st} {q2}"
        job2, pid2 = q2["job_id"], q2["prompt_id"]
        created_job_ids.append(job2)
        assert q2["target_width"] == 256 and q2["target_height"] == 256, q2
        mock_post("/mock/run", {"prompt_id": pid2})
        wait_job(job2, lambda j: j["status"] == "running", 10, "running")
        claimed_name = "refine_claimed_local.png"
        claimed_target = os.path.join(images_dir, claimed_name)
        mock_post("/mock/finish", {"prompt_id": pid2, "filename": claimed_name, "local_target": claimed_target})
        wait_job(job2, lambda j: j["status"] == "success", 15, "success")
        job2_row = wait_job(job2, lambda j: j["status"] == "success", 5, "success")
        out2 = job2_row["outputs"][0]
        assert out2["source"] == "claimed" and os.path.normcase(out2["local_path"]) == os.path.normcase(claimed_target), out2
        assert "放大 ×2" in job2_row["params_summary"] and "4x-UltraSharp.pth" in job2_row["params_summary"], job2_row["params_summary"]

        st, lin2 = req("GET", "/api/refine/lineage", query={"path": claimed_target})
        assert st == 200 and lin2["parent"] and os.path.normcase(lin2["parent"]["path"]) == os.path.normcase(out["local_path"]), lin2
        assert lin2["parent"]["mode"] == "upscale" and "模型放大" == lin2["parent"]["mode_label"], lin2["parent"]
        chain_paths = [os.path.normcase(c["path"]) for c in lin2["chain"]]
        assert chain_paths == [os.path.normcase(src["fullpath"]), os.path.normcase(out["local_path"]), os.path.normcase(claimed_target)], lin2["chain"]
        print("[PASS] 放大 + 认领：绑定目录中的输出被认领（不重复下载），血缘链 3 层完整")

        # ---------------- 7. 失败路径（execution_error 摘要） ----------------
        st, q3 = req("POST", "/api/refine/queue", {"path": src["fullpath"], "mode": "img2img", "params": params_img2img})
        assert st == 200, q3
        job3, pid3 = q3["job_id"], q3["prompt_id"]
        created_job_ids.append(job3)
        mock_post("/mock/run", {"prompt_id": pid3})
        wait_job(job3, lambda j: j["status"] == "running", 10, "running")
        mock_post("/mock/fail", {"prompt_id": pid3})
        jf = wait_job(job3, lambda j: j["status"] == "failed", 15, "failed")
        assert "mock boom" in jf["error"] and "KSampler" in jf["error"], jf["error"]
        assert jf["outputs"] == []
        print(f"[PASS] 失败路径：错误摘要 = {jf['error']}")

        # ---------------- 8. 重试（原参数、同 seed 复现） ----------------
        st, rt = req("POST", "/api/refine/jobs/retry", {"id": job3})
        assert st == 200 and rt.get("ok") is True, f"retry 失败 {st} {rt}"
        job3b, pid3b = rt["job_id"], rt["prompt_id"]
        created_job_ids.append(job3b)
        assert job3b != job3 and rt["status"] == "queued"
        ms = mock_state()
        graph_rt = next(p for p in ms["prompts"] if p["prompt_id"] == pid3b)["graph"]
        seed_orig = ksampler_of(next(p for p in ms["prompts"] if p["prompt_id"] == pid3)["graph"])["seed"]
        assert ksampler_of(graph_rt)["seed"] == seed_orig, "重试未复用原参数/原 seed"
        assert ksampler_of(graph_rt)["steps"] == 12 and abs(ksampler_of(graph_rt)["denoise"] - 0.3) < 1e-6
        # 重试的新任务取消（排队中 → /queue delete）
        st, cancel_r = req("POST", "/api/refine/jobs/cancel", {"id": job3b})
        assert st == 200 and cancel_r.get("status") == "cancelled", cancel_r
        ms = mock_state()
        assert pid3b in ms["deleted"] and pid3b not in ms["pending"], ms
        jc = wait_job(job3b, lambda j: j["status"] == "cancelled", 5, "cancelled")
        assert jc["error"] == "已在提交前取消"
        print("[PASS] 重试：沿用原参数与原 seed；排队中取消 → /queue delete 生效并标记 cancelled")

        # ---------------- 9. 取消运行中（仅当运行中的是自己时才 /interrupt） ----------------
        st, q4 = req("POST", "/api/refine/queue", {"path": src["fullpath"], "mode": "img2img", "params": params_img2img})
        assert st == 200, q4
        job4, pid4 = q4["job_id"], q4["prompt_id"]
        created_job_ids.append(job4)
        mock_post("/mock/run", {"prompt_id": pid4})
        wait_job(job4, lambda j: j["status"] == "running", 10, "running")
        int_before = mock_state()["interrupts"]
        st, cancel_r = req("POST", "/api/refine/jobs/cancel", {"id": job4})
        assert st == 200 and cancel_r.get("status") == "cancelled", cancel_r
        ms = mock_state()
        assert ms["interrupts"] == int_before + 1 and pid4 not in ms["running"], ms
        wait_job(job4, lambda j: j["status"] == "cancelled", 5, "cancelled")
        print("[PASS] 运行中取消：确认运行中的正是本任务后调用 /interrupt")

        # ---------------- 10. 任务从 ComfyUI 消失 → interrupted ----------------
        st, q5 = req("POST", "/api/refine/queue", {"path": src["fullpath"], "mode": "img2img", "params": params_img2img})
        assert st == 200, q5
        job5, pid5 = q5["job_id"], q5["prompt_id"]
        created_job_ids.append(job5)
        mock_post("/mock/vanish", {"prompt_id": pid5})
        j5 = wait_job(job5, lambda j: j["status"] == "interrupted", 25, "interrupted")
        assert "找不到" in j5["error"], j5["error"]
        print("[PASS] 消失任务：连续 3 次查无此任务 → interrupted")

        # ---------------- 11. ComfyUI 离线时任务状态保持不变 ----------------
        st, q6 = req("POST", "/api/refine/queue", {"path": src["fullpath"], "mode": "img2img", "params": params_img2img})
        assert st == 200, q6
        job6, pid6 = q6["job_id"], q6["prompt_id"]
        created_job_ids.append(job6)
        set_origin("http://127.0.0.1:9")
        time.sleep(4.5)
        st, data = req("GET", "/api/refine/jobs", query={"limit": 20})
        j6 = next(j for j in data["jobs"] if j["id"] == job6)
        assert j6["status"] == "queued", f"ComfyUI 离线时任务状态不应变化：{j6['status']}"
        assert data["active_count"] >= 1
        set_origin(MOCK_ORIGIN)
        st, cancel_r = req("POST", "/api/refine/jobs/cancel", {"id": job6})
        assert st == 200 and cancel_r.get("status") == "cancelled", cancel_r
        wait_job(job6, lambda j: j["status"] == "cancelled", 5, "cancelled")
        print("[PASS] ComfyUI 离线期间任务保持原状态，恢复后可正常取消")

        # ---------------- 12. 任务列表结构 ----------------
        st, data = req("GET", "/api/refine/jobs", query={"limit": 60})
        assert st == 200 and isinstance(data["jobs"], list) and "comfy" in data and "unnotified_count" in data
        assert data["comfy"]["origin"] == MOCK_ORIGIN and data["comfy"]["remote"] is False
        got = {j["id"]: j["status"] for j in data["jobs"]}
        assert got[job1] == "success" and got[job2] == "success" and got[job3] == "failed" and got[job3b] == "cancelled" and got[job4] == "cancelled" and got[job5] == "interrupted", got
        print("[PASS] GET /api/refine/jobs：任务列表状态齐全（success / failed / cancelled / interrupted）")
        print("ALL REFINE API TESTS PASS")
    finally:
        # 清理：恢复默认 ComfyUI 地址、删除测试产生的图片并同步回 220 张
        try:
            set_origin(DEFAULT_ORIGIN)
        except Exception as ex:
            print("恢复默认 ComfyUI 地址失败:", ex)
        try:
            if claimed_target and os.path.isfile(claimed_target):
                os.remove(claimed_target)
        except Exception as ex:
            print("清理认领输出失败:", ex)
        try:
            for root, dirs, files in os.walk(REFINED_DIR, topdown=False):
                for fn in files:
                    try:
                        os.remove(os.path.join(root, fn))
                    except Exception:
                        pass
                for dn in dirs:
                    try:
                        os.rmdir(os.path.join(root, dn))
                    except Exception:
                        pass
        except Exception as ex:
            print("清理细化结果目录失败:", ex)
        try:
            req("POST", "/db/rebuild_index", {})
            st, sr = req("POST", "/api/search", {"limit": 1, "offset": 0})
            print(f"清理后图库总数: {sr.get('total') if isinstance(sr, dict) else sr}")
        except Exception as ex:
            print("清理后同步失败:", ex)
        try:
            server.shutdown()
            server.server_close()
        except Exception:
            pass


if __name__ == "__main__":
    main()