"""Videogen — dibujo de escenas 3D (stage3d) en una GPU de Modal.

Recibe el HTML ya armado de una escena (buildStage3dTemplate: window.__anim.seek(t) determinista),
captura cada fotograma en Chrome con WebGL por GPU y devuelve el clip MP4 (sin audio ni subtítulos:
eso lo pone el renderer del servidor).

Puntos de entrada:
  - render_scene(html, duration, fps, workers)  → dict con el MP4 y métricas (función GPU).
  - submit (POST, JSON {html, duration, fps?})   → {"call_id"}            (web, con proxy auth)
  - result (GET ?call_id=…)                       → 202 pendiente | MP4    (web, con proxy auth)
  - modal run stage3d_render.py --scenes-dir DIR  → banco de pruebas con las escenas exportadas por
    tools/stage3d/export-html.ts (escribe los MP4 y métricas en DIR/out).

Detalles medidos en la fase 0/2 (docs/video3d/FASE2.md):
  - ANGLE sobre EGL usa la NVIDIA T4; Vulkan se colgaba. El driver lo monta Modal; la imagen solo
    necesita libegl1/libgles2 y el archivo de proveedor EGL de NVIDIA.
  - El seek es determinista: los fotogramas se reparten en tramos que se dibujan en varias pestañas a
    la vez, cada tramo va a su propio ffmpeg y al final se unen sin recodificar.
"""

import asyncio
import base64
import json
import os
import shutil
import subprocess
import tempfile
import time

import modal

APP_NAME = "videogen-stage3d"
MAX_HTML_BYTES = 8 * 1024 * 1024
MAX_DURATION = 180.0

gpu_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install(
        "wget", "gnupg", "ca-certificates", "libegl1", "libgl1", "libgles2", "ffmpeg",
        "fonts-dejavu-core", "fonts-liberation",
    )
    .run_commands(
        "wget -q -O /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb",
        "apt-get update && apt-get install -y /tmp/chrome.deb && rm /tmp/chrome.deb",
        "mkdir -p /usr/share/glvnd/egl_vendor.d",
        """echo '{"file_format_version":"1.0.0","ICD":{"library_path":"libEGL_nvidia.so.0"}}' > /usr/share/glvnd/egl_vendor.d/10_nvidia.json""",
    )
    .pip_install("playwright==1.48.0")
)

web_image = modal.Image.debian_slim(python_version="3.11").pip_install("fastapi[standard]==0.115.6")

app = modal.App(APP_NAME)

CHROME_ARGS = [
    "--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars", "--headless=new", "--window-size=1920,1080",
    "--use-gl=angle", "--use-angle=gl-egl", "--ignore-gpu-blocklist", "--enable-gpu",
    # Pestañas en segundo plano: que no se frenen (todas dibujan a la vez)
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
]
READY_JS = ("window.__anim ? Promise.resolve(window.__anim.ready).then(() => document.fonts.ready)"
            ".then(() => true) : false")
RENDERER_JS = """() => { const r = window.__anim.ctx.renderer.getContext();
  const e = r.getExtension('WEBGL_debug_renderer_info');
  return e ? r.getParameter(e.UNMASKED_RENDERER_WEBGL) : r.getParameter(r.RENDERER); }"""
SEEK_JS = """(t) => { window.__anim.seek(t); window.__anim.ctx.renderer.getContext().finish();
  return new Promise((r) => requestAnimationFrame(() => r())); }"""
# Recorte exacto: sin él, CDP captura la ventana (1920×993 en Chrome sin pantalla)
CLIP = {"x": 0, "y": 0, "width": 1920, "height": 1080, "scale": 1}
X264 = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-profile:v", "high", "-level", "4.1", "-g", "60"]


async def _render_chunk(browser, html, fps, first, last, out_path, quality):
    """Dibuja los fotogramas [first, last) en una pestaña propia y los codifica en out_path."""
    page = await browser.new_page(viewport={"width": 1920, "height": 1080}, device_scale_factor=1)
    await page.set_content(html, wait_until="load", timeout=60000)
    if not await page.evaluate(READY_JS):
        raise RuntimeError("la escena 3D no arrancó (window.__anim no existe)")
    cdp = await page.context.new_cdp_session(page)
    ff = await asyncio.create_subprocess_exec(
        "ffmpeg", "-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", str(fps), "-i", "-",
        *X264, "-r", str(fps), out_path,
        stdin=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    broken = None
    try:
        for i in range(first, last):
            # seek dibuja; finish() espera a que la GPU termine y el rAF a que el compositor tenga ese
            # cuadro. Sin esto, algunas capturas salían a medio dibujar (destellos de un cuadro: solo
            # el cielo, sin terreno)
            await page.evaluate(SEEK_JS, i / fps)
            shot = await cdp.send("Page.captureScreenshot",
                                  {"format": "jpeg", "quality": quality, "optimizeForSpeed": True, "clip": CLIP})
            ff.stdin.write(base64.b64decode(shot["data"]))
            await ff.stdin.drain()
    except (BrokenPipeError, ConnectionResetError) as e:
        broken = e  # ffmpeg se cerró: su mensaje dice por qué
    finally:
        try:
            ff.stdin.close()
        except Exception:  # noqa: BLE001
            pass
        _, err = await ff.communicate()
        await page.close()
    if ff.returncode != 0 or broken:
        raise RuntimeError(f"ffmpeg falló (código {ff.returncode}): {err.decode(errors='replace')[:1500]}")


async def _render(html, duration, fps, workers, quality):
    from playwright.async_api import async_playwright

    frames = max(1, round(duration * fps))
    workers = max(1, min(workers, frames // fps or 1))
    tmp = tempfile.mkdtemp(prefix="s3d-")
    t0 = time.time()
    try:
        async with async_playwright() as p:
            browser = await p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True,
                                              args=CHROME_ARGS)
            probe = await browser.new_page()
            await probe.set_content(html, wait_until="load", timeout=60000)
            await probe.evaluate(READY_JS)
            renderer = await probe.evaluate(RENDERER_JS)
            await probe.close()
            if "swiftshader" in renderer.lower() or "llvmpipe" in renderer.lower():
                raise RuntimeError(f"sin GPU: el navegador usa {renderer}")
            t_launch = time.time() - t0
            bounds = [round(k * frames / workers) for k in range(workers + 1)]
            parts = [os.path.join(tmp, f"part{k}.mp4") for k in range(workers)]
            await browser.close()
            # Un navegador por tramo: las pestañas de un mismo navegador comparten el proceso de GPU y,
            # en paralelo, algunas capturas salían a medio dibujar (destellos de un cuadro). Medido en
            # una escena de mundo: 16 destellos con 4 pestañas, 0 con 4 navegadores.
            t1 = time.time()
            browsers = await asyncio.gather(*[
                p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True, args=CHROME_ARGS)
                for _ in range(workers)
            ])
            try:
                await asyncio.gather(*[
                    _render_chunk(browsers[k], html, fps, bounds[k], bounds[k + 1], parts[k], quality)
                    for k in range(workers)
                ])
            finally:
                await asyncio.gather(*[b.close() for b in browsers], return_exceptions=True)
            t_frames = time.time() - t1
        out = os.path.join(tmp, "scene.mp4")
        if workers == 1:
            shutil.move(parts[0], out)
        else:
            lst = os.path.join(tmp, "list.txt")
            with open(lst, "w") as f:
                f.write("".join(f"file '{p}'\n" for p in parts))
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", lst,
                            "-c", "copy", "-movflags", "+faststart", out], check=True)
        with open(out, "rb") as f:
            mp4 = f.read()
        return {
            "mp4": mp4,
            "metrics": {
                "frames": frames, "fps": fps, "workers": workers, "renderer": renderer,
                "launch_seconds": round(t_launch, 2), "frames_seconds": round(t_frames, 2),
                "total_seconds": round(time.time() - t0, 2),
                "seconds_per_frame": round(t_frames / frames, 4), "bytes": len(mp4),
            },
        }
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _validate(html, duration, fps):
    if not isinstance(html, str) or "__anim" not in html:
        raise ValueError("html inválido: no es una escena stage3d")
    if len(html.encode()) > MAX_HTML_BYTES:
        raise ValueError("html demasiado grande")
    if not (0 < float(duration) <= MAX_DURATION):
        raise ValueError(f"duración fuera de rango (0–{MAX_DURATION} s)")
    if int(fps) not in (24, 25, 30):
        raise ValueError("fps debe ser 24, 25 o 30")


@app.function(image=gpu_image, gpu="T4", cpu=4.0, memory=8192, timeout=900, max_containers=10,
              scaledown_window=5)
def render_scene(html: str, duration: float, fps: int = 30, workers: int = 4, quality: int = 90) -> dict:
    _validate(html, duration, fps)
    return asyncio.run(_render(html, float(duration), int(fps), int(workers), int(quality)))


@app.function(image=web_image, timeout=60)
@modal.fastapi_endpoint(method="POST", requires_proxy_auth=True)
def submit(body: dict):
    from fastapi.responses import JSONResponse
    try:
        _validate(body.get("html"), body.get("duration", 0), body.get("fps", 30))
    except (ValueError, TypeError) as e:
        return JSONResponse({"error": str(e)}, status_code=400)
    call = render_scene.spawn(body["html"], float(body["duration"]), int(body.get("fps", 30)),
                              int(body.get("workers", 4)))
    return {"call_id": call.object_id}


@app.function(image=web_image, timeout=60)
@modal.fastapi_endpoint(method="GET", requires_proxy_auth=True)
def result(call_id: str):
    from fastapi.responses import JSONResponse, Response
    try:
        fc = modal.FunctionCall.from_id(call_id)
        r = fc.get(timeout=0)
    except TimeoutError:
        return JSONResponse({"status": "pending"}, status_code=202)
    except Exception as e:  # noqa: BLE001 — cualquier fallo del render se informa al cliente
        return JSONResponse({"status": "error", "error": str(e)[:500]}, status_code=500)
    return Response(content=r["mp4"], media_type="video/mp4",
                    headers={"X-Stage3d-Metrics": json.dumps(r["metrics"])})


@app.local_entrypoint()
def main(scenes_dir: str, workers: int = 4, only: str = ""):
    index = json.load(open(os.path.join(scenes_dir, "scenes.json")))
    if only:
        index = [s for s in index if s["id"] in only.split(",")]
    out_dir = os.path.join(scenes_dir, "out")
    os.makedirs(out_dir, exist_ok=True)
    args = [(open(os.path.join(scenes_dir, s["file"])).read(), s["duration"]) for s in index]
    t0 = time.time()
    # starmap: las escenas en paralelo, como lo hará el servidor con un video
    results = list(render_scene.starmap([(h, d, 30, workers) for h, d in args], return_exceptions=True))
    report = []
    for s, r in zip(index, results):
        if isinstance(r, Exception):
            report.append({"id": s["id"], "error": str(r)[:300]})
            continue
        open(os.path.join(out_dir, f"{s['id']}.mp4"), "wb").write(r["mp4"])
        report.append({"id": s["id"], "duration": s["duration"], **r["metrics"]})
    summary = {"wall_seconds": round(time.time() - t0, 1), "workers": workers, "scenes": report}
    json.dump(summary, open(os.path.join(out_dir, f"metrics-w{workers}.json"), "w"), indent=2)
    print(json.dumps(summary, indent=2))


@app.local_entrypoint()
def spawn_check(scenes_dir: str, scene: str = "excel-suma"):
    """Prueba el camino que usan submit/result: spawn + FunctionCall.from_id + get(timeout=0)."""
    s = next(x for x in json.load(open(os.path.join(scenes_dir, "scenes.json"))) if x["id"] == scene)
    call = render_scene.spawn(open(os.path.join(scenes_dir, s["file"])).read(), s["duration"])
    pending, t0 = 0, time.time()
    while True:
        try:
            r = modal.FunctionCall.from_id(call.object_id).get(timeout=0)
            break
        except TimeoutError:
            pending += 1
            time.sleep(3)
    print(json.dumps({"call_id": call.object_id, "pending_polls": pending, "wall": round(time.time() - t0, 1),
                      "mp4_ftyp": r["mp4"][4:8].decode("latin1"), **r["metrics"]}, indent=2))
