#!/usr/bin/env python3
"""VR ブラウザのサーバー

- ヘッドレス Chromium を 1 つ起動し、その 1 タブの画面を CDP の Page.startScreencast で JPEG として受け取る
- 受け取った画面を WebSocket でブラウザ側(www/)へ送り、ブラウザ側からのマウス・キー操作を CDP で Chromium に渡す
- Chromium はサーバーが動いている間ずっと動き続けるので、表示側のページを読み込み直してもタブの状態は残る
- 同じポートで www/ の静的ファイルも配信する

使い方: python3 server.py [--port 8090] [--host 127.0.0.1] [--cdp-port 9223] [--scale 2]
"""
import argparse
import asyncio
import base64
import json
import mimetypes
import os
import re
import shutil
import signal
import struct
import sys
import urllib.request
from pathlib import Path

from websockets.asyncio.client import connect as ws_connect
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed
from websockets.datastructures import Headers
from websockets.http11 import Response

BASE = Path(__file__).resolve().parent
WWW = BASE / "www"
# Chromium のプロファイル（ログイン状態など）と最後に開いていた URL。
# Android の共有ストレージ(/mnt/shared など)ではプロファイルのロック(シンボリックリンク)が作れないので、ホーム側に置く
DATA = Path(os.environ.get("VR_BROWSER_DATA") or Path.home() / ".local/share/vr-browser")
STATE = DATA / "state.json"
HOME_URL = "https://www.google.com/"


def log(*a):
    print(*a, file=sys.stderr, flush=True)


class CDP:
    """ブラウザ全体への CDP 接続（flatten モードで sessionId ごとにタブを扱う）"""

    def __init__(self, ws):
        self.ws = ws
        self.next_id = 0
        self.pending = {}
        self.handlers = []

    async def call(self, method, params=None, session=None):
        self.next_id += 1
        i = self.next_id
        msg = {"id": i, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        fut = asyncio.get_running_loop().create_future()
        self.pending[i] = fut
        await self.ws.send(json.dumps(msg))
        return await fut

    def send(self, method, params=None, session=None):
        """結果を待たずに送る（入力イベントなど）"""
        t = asyncio.ensure_future(self.call(method, params, session))
        t.add_done_callback(lambda f: f.exception())  # 例外は捨てる（ログ不要）

    async def run(self):
        try:
            async for raw in self.ws:
                self.dispatch(json.loads(raw))
        except ConnectionClosed:
            pass
        for fut in self.pending.values():
            if not fut.done():
                fut.set_exception(RuntimeError("Chromium との接続が切れました"))

    def dispatch(self, m):
        if "id" in m:
            fut = self.pending.pop(m["id"], None)
            if fut and not fut.done():
                if "error" in m:
                    fut.set_exception(RuntimeError(f"{m['error'].get('message')}"))
                else:
                    fut.set_result(m.get("result", {}))
        else:
            for h in self.handlers:
                h(m.get("method"), m.get("params", {}), m.get("sessionId"))


class Browser:
    def __init__(self, cdp_port, scale):
        self.cdp_port = cdp_port
        # 描画の解像度（CSS 1px を何ピクセルで描くか）。ヘッドレスの画面配信は起動時の
        # --force-device-scale-factor の倍率でしか描かれないので、起動後には変えられない
        self.scale = scale
        self.proc = None
        self.cdp = None
        self.target = None      # 表示中のタブの targetId
        self.session = None     # そのタブの sessionId
        self.clients = set()
        self.last_frame = None  # 新しく接続した表示側にすぐ送る最後の画面
        self.info = {"t": "info", "url": "", "title": "", "loading": False, "back": False, "fwd": False}
        # 表示側から受け取る大きさと設定（CSS px）。最後に送ってきた表示側に合わせる
        self.view = {"w": 480, "h": 400, "dpr": 2.0}
        self.cfg = {"zoom": 1.0, "mobile": True, "jpeg": 70}
        self.casting = False
        self.ua = None

    # ---------- Chromium の起動と接続 ----------
    async def start(self):
        exe = next((shutil.which(n) for n in ("chromium", "chromium-browser", "google-chrome") if shutil.which(n)), None)
        if not exe:
            raise SystemExit("chromium が見つかりません。install.sh を実行してください")
        DATA.mkdir(parents=True, exist_ok=True)
        args = [
            exe, "--headless", f"--remote-debugging-port={self.cdp_port}", "--remote-debugging-address=127.0.0.1",
            f"--user-data-dir={DATA / 'profile'}", "--no-first-run", "--no-default-browser-check",
            f"--force-device-scale-factor={self.scale}", "--hide-scrollbars", "--mute-audio", "--lang=ja", "--disable-features=Translate",
            "about:blank",
        ]
        self.proc = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        url = None
        for _ in range(100):
            if self.proc.returncode is not None:
                raise SystemExit(f"Chromium が終了しました（終了コード {self.proc.returncode}）")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{self.cdp_port}/json/version", timeout=1) as r:
                    v = json.load(r)
                    url = v["webSocketDebuggerUrl"]
                    self.ua = v["User-Agent"]
                    break
            except OSError:
                await asyncio.sleep(0.2)
        if not url:
            raise SystemExit("Chromium に接続できませんでした")
        ws = await ws_connect(url, max_size=None, ping_interval=None)
        self.cdp = CDP(ws)
        self.cdp.handlers.append(self.on_event)
        self.cdp_task = asyncio.ensure_future(self.cdp.run())
        await self.cdp.call("Target.setDiscoverTargets", {"discover": True})
        pages = [t for t in (await self.cdp.call("Target.getTargets"))["targetInfos"] if t["type"] == "page"]
        tid = pages[0]["targetId"] if pages else (await self.cdp.call("Target.createTarget", {"url": "about:blank"}))["targetId"]
        await self.attach(tid)
        start_url = HOME_URL
        try:
            start_url = json.loads(STATE.read_text()).get("url") or HOME_URL
        except (OSError, ValueError):
            pass
        await self.navigate(start_url)

    async def attach(self, tid):
        self.target = tid
        self.session = (await self.cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}))["sessionId"]
        s = self.session
        for m in ("Page.enable", "Runtime.enable"):
            await self.cdp.call(m, session=s)
        await self.cdp.call("Page.setLifecycleEventsEnabled", {"enabled": True}, s)
        await self.apply_metrics()

    def user_agent(self):
        ver = re.search(r"Chrome/([\d.]+)", self.ua or "")
        ver = ver.group(1).split(".")[0] + ".0.0.0" if ver else "156.0.0.0"
        if self.cfg["mobile"]:
            return f"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{ver} Mobile Safari/537.36"
        return f"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{ver} Safari/537.36"

    # 表示側の大きさと拡大率から、ページの大きさ(CSS px)を決める。拡大率 2 ならページを半分の幅で作って 2 倍に引き伸ばす
    def metrics(self):
        z = max(0.25, min(4.0, float(self.cfg["zoom"])))
        w = max(100, round(self.view["w"] / z))
        h = max(100, round(self.view["h"] / z))
        return w, h, self.scale

    async def apply_metrics(self):
        if not self.session:
            return
        w, h, dsf = self.metrics()
        s = self.session
        await self.cdp.call("Emulation.setDeviceMetricsOverride",
                            {"width": w, "height": h, "deviceScaleFactor": dsf, "mobile": bool(self.cfg["mobile"])}, s)
        await self.cdp.call("Emulation.setUserAgentOverride", {"userAgent": self.user_agent(), "acceptLanguage": "ja,en-US;q=0.8"}, s)
        if self.casting:
            await self.restart_cast()

    async def start_cast(self):
        if not self.session:
            return
        w, h, dsf = self.metrics()
        self.casting = True
        await self.cdp.call("Page.startScreencast", {
            "format": "jpeg", "quality": int(self.cfg["jpeg"]),
            "maxWidth": round(w * dsf), "maxHeight": round(h * dsf), "everyNthFrame": 1}, self.session)

    async def stop_cast(self):
        self.casting = False
        if self.session:
            try:
                await self.cdp.call("Page.stopScreencast", session=self.session)
            except RuntimeError:
                pass

    async def restart_cast(self):
        try:
            await self.cdp.call("Page.stopScreencast", session=self.session)
        except RuntimeError:
            pass
        await self.start_cast()

    # ---------- CDP からのイベント ----------
    def on_event(self, method, p, session):
        if method == "Page.screencastFrame" and session == self.session:
            self.cdp.send("Page.screencastFrameAck", {"sessionId": p["sessionId"]}, session)
            md = p["metadata"]
            head = json.dumps({"w": md.get("deviceWidth"), "h": md.get("deviceHeight"),
                               "sx": md.get("scrollOffsetX", 0), "sy": md.get("scrollOffsetY", 0)}).encode()
            self.last_frame = struct.pack(">I", len(head)) + head + base64.b64decode(p["data"])
            for c in list(self.clients):
                c.push_frame(self.last_frame)
        elif method == "Target.targetInfoChanged":
            ti = p["targetInfo"]
            if ti["targetId"] == self.target:
                self.info.update(url=ti["url"], title=ti["title"])
                asyncio.ensure_future(self.update_history())
            elif ti["type"] == "page" and ti.get("openerId") == self.target and ti["url"] not in ("", "about:blank"):
                # 新しいタブで開こうとしたページは、今のタブで開き直す（タブは 1 つだけ）
                asyncio.ensure_future(self.adopt_popup(ti))
        elif method == "Target.targetCreated":
            ti = p["targetInfo"]
            if ti["type"] == "page" and ti.get("openerId") == self.target and ti["url"] not in ("", "about:blank"):
                asyncio.ensure_future(self.adopt_popup(ti))
        elif method == "Target.targetDestroyed" and p.get("targetId") == self.target:
            asyncio.ensure_future(self.recover())
        elif method == "Page.lifecycleEvent" and session == self.session:
            n = p.get("name")
            if n in ("init", "load"):
                self.info["loading"] = n == "init"
                self.broadcast_info()
        elif method == "Page.javascriptDialogOpening" and session == self.session:
            # alert などで止まらないように、ダイアログは自動で閉じる（confirm は OK）
            self.cdp.send("Page.handleJavaScriptDialog", {"accept": True}, session)

    async def adopt_popup(self, ti):
        try:
            await self.cdp.call("Target.closeTarget", {"targetId": ti["targetId"]})
        except RuntimeError:
            return  # すでに閉じた
        await self.navigate(ti["url"])

    async def recover(self):
        # 表示中のタブが閉じられた（window.close など）ときは新しく作る
        self.session = None
        tid = (await self.cdp.call("Target.createTarget", {"url": "about:blank"}))["targetId"]
        await self.attach(tid)
        if self.clients:
            await self.start_cast()
        await self.navigate(self.info.get("url") or HOME_URL)

    async def update_history(self):
        try:
            h = await self.cdp.call("Page.getNavigationHistory", session=self.session)
        except RuntimeError:
            return
        i, n = h["currentIndex"], len(h["entries"])
        self.info.update(back=i > 0, fwd=i < n - 1)
        self.broadcast_info()
        url = self.info["url"]
        if url.startswith(("http://", "https://")):
            try:
                STATE.write_text(json.dumps({"url": url}))
            except OSError:
                pass

    def broadcast_info(self):
        msg = json.dumps(self.info)
        for c in list(self.clients):
            c.push_text(msg)

    async def navigate(self, url):
        await self.cdp.call("Page.navigate", {"url": url}, self.session)

    async def editing(self):
        """ページ内の文字を入力できる場所にカーソルがあるか（同じオリジンの iframe の中までたどる）"""
        js = """(()=>{let e=document.activeElement;
          while(e&&e.tagName==='IFRAME'){try{e=e.contentDocument.activeElement;}catch(_){return false;}}
          if(!e)return false;
          if(e.isContentEditable||e.tagName==='TEXTAREA'||e.tagName==='SELECT')return true;
          return e.tagName==='INPUT'&&!/^(button|submit|reset|checkbox|radio|range|color|file|image|hidden)$/i.test(e.type);})()"""
        try:
            r = await self.cdp.call("Runtime.evaluate", {"expression": js, "returnByValue": True}, self.session)
            return bool(r.get("result", {}).get("value"))
        except RuntimeError:
            return False

    async def go_history(self, d):
        h = await self.cdp.call("Page.getNavigationHistory", session=self.session)
        j = h["currentIndex"] + d
        if 0 <= j < len(h["entries"]):
            await self.cdp.call("Page.navigateToHistoryEntry", {"entryId": h["entries"][j]["id"]}, self.session)

    # ---------- 表示側からの操作 ----------
    async def handle(self, m):
        t = m.get("t")
        s = self.session
        if not s:
            return
        if t == "mouse":
            p = {k: m[k] for k in ("type", "x", "y", "button", "buttons", "clickCount", "modifiers") if k in m}
            self.cdp.send("Input.dispatchMouseEvent", p, s)
        elif t == "wheel":
            self.cdp.send("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": m["x"], "y": m["y"],
                                                      "deltaX": m.get("dx", 0), "deltaY": m.get("dy", 0),
                                                      "modifiers": m.get("modifiers", 0)}, s)
        elif t == "scroll":
            # 入力欄にカーソルがあるときはキーとして送り、それ以外はホイールでスクロールする
            if await self.editing() and m.get("key"):
                k = {kk: m["key"][kk] for kk in ("key", "code", "windowsVirtualKeyCode", "nativeVirtualKeyCode", "modifiers", "autoRepeat") if kk in m["key"]}
                self.cdp.send("Input.dispatchKeyEvent", {**k, "type": "rawKeyDown"}, s)
                self.cdp.send("Input.dispatchKeyEvent", {**k, "type": "keyUp"}, s)
            else:
                self.cdp.send("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": m["x"], "y": m["y"],
                                                          "deltaX": 0, "deltaY": m.get("dy", 0)}, s)
        elif t == "key":
            p = {k: m[k] for k in ("type", "key", "code", "text", "unmodifiedText", "windowsVirtualKeyCode",
                                   "nativeVirtualKeyCode", "modifiers", "commands", "autoRepeat") if k in m}
            self.cdp.send("Input.dispatchKeyEvent", p, s)
        elif t == "text":
            self.cdp.send("Input.insertText", {"text": m["text"]}, s)
        elif t == "nav":
            await self.navigate(m["url"])
        elif t == "back":
            await self.go_history(-1)
        elif t == "fwd":
            await self.go_history(1)
        elif t == "reload":
            await self.cdp.call("Page.reload", {}, s)
        elif t == "stop":
            await self.cdp.call("Page.stopLoading", session=s)
        elif t == "view":
            self.view.update(w=float(m["w"]), h=float(m["h"]), dpr=float(m.get("dpr", 2)))
            for k in ("zoom", "mobile", "jpeg"):
                if k in m:
                    self.cfg[k] = m[k]
            await self.apply_metrics()


class Client:
    """表示側 1 つ分。画面は最新の 1 枚だけを送る（遅い表示側で古い画面が溜まらないように）"""

    def __init__(self, ws):
        self.ws = ws
        self.frame = None
        self.texts = []
        self.ev = asyncio.Event()

    def push_frame(self, f):
        self.frame = f
        self.ev.set()

    def push_text(self, t):
        self.texts.append(t)
        self.ev.set()

    async def sender(self):
        while True:
            await self.ev.wait()
            self.ev.clear()
            while self.texts:
                await self.ws.send(self.texts.pop(0))
            if self.frame is not None:
                f, self.frame = self.frame, None
                await self.ws.send(f)


browser: Browser


async def ws_handler(ws):
    c = Client(ws)
    browser.clients.add(c)
    log("表示側が接続", ws.remote_address)
    task = asyncio.ensure_future(c.sender())
    try:
        c.push_text(json.dumps(browser.info))
        if browser.last_frame:
            c.push_frame(browser.last_frame)
        if not browser.casting:
            await browser.start_cast()
        async for raw in ws:
            if isinstance(raw, str):
                try:
                    await browser.handle(json.loads(raw))
                except (RuntimeError, KeyError, ValueError, TypeError) as e:
                    log("操作エラー:", e)
    finally:
        task.cancel()
        browser.clients.discard(c)
        log("表示側が切断")
        if not browser.clients:
            await browser.stop_cast()  # 見ている人がいなければ画面の送出を止めて負荷を下げる


def static(connection, request):
    path = request.path.split("?", 1)[0]
    if path == "/ws":
        return None  # WebSocket として続ける
    rel = "index.html" if path in ("", "/") else path.lstrip("/")
    f = (WWW / rel).resolve()
    if WWW not in f.parents or not f.is_file():
        return connection.respond(404, "Not Found\n")
    ctype = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
    if f.suffix == ".webmanifest":
        ctype = "application/manifest+json"
    body = f.read_bytes()
    h = Headers([("Content-Type", ctype), ("Content-Length", str(len(body))), ("Cache-Control", "no-cache")])
    return Response(200, "OK", h, body)


async def main():
    global browser
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8090)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--cdp-port", type=int, default=9223)
    ap.add_argument("--scale", type=float, default=2.0, help="描画の解像度（CSS 1px あたりのピクセル数。大きいほど細かいが重い）")
    a = ap.parse_args()
    browser = Browser(a.cdp_port, a.scale)
    await browser.start()
    stop = asyncio.get_running_loop().create_future()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, lambda: stop.done() or stop.set_result(None))
    async with serve(ws_handler, a.host, a.port, process_request=static, max_size=2**20, compression=None):
        log(f"VR ブラウザ: http://{a.host}:{a.port}/")
        # 停止の合図か、Chromium が落ちて接続が切れるまで動く
        await asyncio.wait([stop, browser.cdp_task], return_when=asyncio.FIRST_COMPLETED)
        if not stop.done():
            log("Chromium との接続が切れたので終了します")
    if browser.proc and browser.proc.returncode is None:
        browser.proc.terminate()
        try:
            await asyncio.wait_for(browser.proc.wait(), 5)
        except asyncio.TimeoutError:
            browser.proc.kill()


if __name__ == "__main__":
    asyncio.run(main())
