"""NetSync worker API. The Mac entry point also serves the dashboard."""
import asyncio
import hmac
import os
import secrets
import signal
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

import requests
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .transfers import disk_budget, drive_path, files, hf_stream, http_download, http_stream, parse_hf_repo, rclone_copy, relative_path, storage_info, torrent

ROOT = Path(__file__).resolve().parents[1]
LOCAL = os.environ.get("NETSYNC_MODE") == "local"
LOOPBACK_WORKER = os.environ.get("NETSYNC_LOOPBACK_WORKER") == "1"
jobs = {}
lock = threading.RLock()
pool = ThreadPoolExecutor(max_workers=1)
last_active = time.monotonic()
stopping = False


async def idle_timer():
    global stopping
    while True:
        await asyncio.sleep(5)
        with lock:
            busy = any(j["state"] in {"Queued", "Downloading", "Uploading"} for j in jobs.values())
            if not busy and time.monotonic() - last_active >= 300:
                stopping = True
                os.kill(os.getpid(), signal.SIGTERM)
                return


@asynccontextmanager
async def lifespan(app):
    timer = asyncio.create_task(idle_timer()) if not LOCAL and os.getenv("NETSYNC_AUTO_SLEEP") == "1" else None
    try:
        yield
    finally:
        if timer:
            timer.cancel()


app = FastAPI(title="NetSync", lifespan=lifespan)
if LOCAL:
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])


class Download(BaseModel):
    source: str
    kind: str = "url"


def authorize(request: Request):
    if LOCAL:
        if request.method == "POST" and request.headers.get("X-NetSync-Request") != "1":
            raise HTTPException(403, "Start requests from the local dashboard.")
    else:
        token = os.environ.get("NETSYNC_API_TOKEN", "")
        supplied = request.headers.get("Authorization", "")
        if not token or not hmac.compare_digest(supplied.encode(), ("Bearer " + token).encode()):
            raise HTTPException(401, "Check NETSYNC_API_TOKEN on the Mac and in the Codespace.")


def update(job_id, **fields):
    global last_active
    with lock:
        jobs[job_id].update(fields)
        last_active = time.monotonic()


def run_job(job_id, item):
    def report(**fields):
        update(job_id, **fields)

    try:
        report(state="Downloading")
        output = Path.home() / "Downloads" / "NetSync" if LOCAL else None
        if output:
            output.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".netsync-", dir=output) as temp:
            work = Path(temp)
            payload = work / "files"
            payload.mkdir()
            if item.kind == "drive":
                rclone_copy("copyto", drive_path(item.source), payload / Path(item.source).name, report)
            elif item.kind == "hf":
                location = hf_stream(item.source, report)
                report(state="Complete", location=location, speed=0)
                return
            elif item.source.startswith("magnet:"):
                torrent(item.source, payload, report, disk_budget(work))
            else:
                if not LOCAL:
                    location = http_stream(item.source, job_id, report)
                    if location is not None:
                        report(state="Complete", location=location, speed=0)
                        return
                path = http_download(item.source, payload, report,
                                     limit=None if LOCAL else disk_budget(work), parallel=LOCAL)
                if not LOCAL and path.suffix.lower() == ".torrent":
                    descriptor = path.rename(work / "source.torrent")
                    torrent(descriptor, payload, report, disk_budget(work))
            if LOCAL:
                # Publish the finished folder together, with a unique name for each job.
                destination = output / job_id
                payload.rename(destination)
                location = str(destination)
            else:
                location = drive_path(job_id)
                report(state="Uploading", done=0, total=None, speed=0)
                rclone_copy("copy", payload, location, report)
        report(state="Complete", location=location, speed=0)
    except FileNotFoundError:
        report(state="Failed", error="A required tool or file is missing. Check the worker setup.", speed=0)
    except (requests.RequestException, subprocess.SubprocessError):
        report(state="Failed", error="The transfer failed. Check the source and connection.", speed=0)
    except ValueError as exc:
        report(state="Failed", error=str(exc), speed=0)
    except Exception:
        report(state="Failed", error="The worker could not finish the transfer. Check dependencies and disk space.", speed=0)


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/api/jobs", dependencies=[Depends(authorize)])
def list_jobs():
    with lock:
        return [j.copy() for j in reversed(list(jobs.values()))]


@app.post("/api/jobs", status_code=202, dependencies=[Depends(authorize)])
def submit(item: Download):
    source = item.source.strip()
    item.source = source
    if item.kind == "drive" and LOCAL:
        if not source or not Path(source).name:
            raise HTTPException(400, "Select a Drive file.")
        try:
            relative_path(source)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
    elif item.kind == "hf" and not LOCAL:
        try:
            repo_id, _ = parse_hf_repo(source)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        item.source = source
    elif item.kind == "url":
        if not LOCAL and ("huggingface.co/" in source or (" " not in source and "://" not in source and not source.startswith("magnet:") and source.count("/") == 1)):
            try:
                repo_id, _ = parse_hf_repo(source)
                item.kind = "hf"
            except ValueError:
                pass
        if item.kind == "url" and not (not LOCAL and source.startswith("magnet:?")):
            try:
                parsed = urlsplit(source)
                valid = parsed.scheme in {"http", "https"} and parsed.hostname and not parsed.username
            except ValueError:
                valid = False
            if not valid:
                raise HTTPException(400, "Enter a direct HTTP(S) file link, Hugging Face repo, or magnet link.")
    else:
        raise HTTPException(400, "Unsupported download type.")
    with lock:
        if stopping:
            raise HTTPException(503, "Worker is shutting down. Wake it again.")
        if sum(j["state"] not in {"Failed", "Complete"} for j in jobs.values()) >= 20:
            raise HTTPException(429, "Download queue is full.")
        for key in list(jobs):
            if len(jobs) < 100:
                break
            if jobs[key]["state"] in {"Failed", "Complete"}:
                del jobs[key]
        job_id = secrets.token_hex(8)
        # Drop query strings, which can contain private download tokens.
        if item.kind == "hf":
            name = f"HF · {parse_hf_repo(source)[0]}"
        else:
            name = Path(urlsplit(source).path).name if item.kind == "url" else Path(source).name
        jobs[job_id] = {"id": job_id, "name": name or "Download", "state": "Queued",
                        "done": 0, "total": None, "speed": 0}
        pool.submit(run_job, job_id, item)
    return {"id": job_id}


@app.get("/api/files", dependencies=[Depends(authorize)])
def browse(path: str = ""):
    try:
        return files(path)
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        raise HTTPException(400, "Could not open this folder. Check rclone and the configured Drive path.") from exc


if LOCAL:
    wake_lock = threading.Lock()
    last_wake = float("-inf")

    @app.get("/api/runtime", dependencies=[Depends(authorize)])
    def runtime():
        return {"local_worker": LOOPBACK_WORKER}

    def cloud_request(method, route, **kwargs):
        domain = os.environ.get("NGROK_DOMAIN", "")
        token = os.environ.get("NETSYNC_API_TOKEN", "")
        if not LOOPBACK_WORKER and (not token or not domain or any(c in domain for c in "/:@?#")):
            raise HTTPException(503, "Configure NGROK_DOMAIN and NETSYNC_API_TOKEN on the Mac.")
        base_url = "http://127.0.0.1:5002" if LOOPBACK_WORKER else f"https://{domain}"
        try:
            response = requests.request(method, f"{base_url}/api/{route}", timeout=(5, 15),
                                        headers={"Authorization": f"Bearer {token}",
                                                 "ngrok-skip-browser-warning": "1"},
                                        allow_redirects=False, **kwargs)
            if response.status_code in {400, 401, 429, 503} and isinstance(response.json().get("detail"), str):
                raise HTTPException(response.status_code, response.json()["detail"])
            response.raise_for_status()
            return response.json()
        except (requests.RequestException, ValueError):
            if LOOPBACK_WORKER:
                raise HTTPException(502, "Local worker is unreachable. Restart the local launcher.")
            raise HTTPException(502, "Cloud worker is unreachable. Wake it and try again.")

    @app.get("/api/cloud/jobs", dependencies=[Depends(authorize)])
    def cloud_jobs():
        return cloud_request("GET", "jobs")

    @app.post("/api/cloud/jobs", status_code=202, dependencies=[Depends(authorize)])
    def cloud_submit(item: Download):
        if LOOPBACK_WORKER:
            return cloud_request("POST", "jobs", json={"source": item.source, "kind": item.kind})
        # Only retry readiness checks. Send the actual job once.
        try:
            cloud_request("GET", "jobs")
        except HTTPException as exc:
            if exc.status_code != 502:
                raise
            wake()
            deadline = time.monotonic() + 600
            while time.monotonic() < deadline:
                time.sleep(5)
                try:
                    cloud_request("GET", "jobs")
                    break
                except HTTPException as probe_error:
                    if probe_error.status_code != 502:
                        raise
            else:
                raise HTTPException(504, "Worker did not come online. Check the GitHub Actions run.")
        return cloud_request("POST", "jobs", json={"source": item.source, "kind": item.kind})

    @app.post("/api/wake", dependencies=[Depends(authorize)])
    def wake():
        global last_wake
        if LOOPBACK_WORKER:
            raise HTTPException(409, "The worker runs on this Mac.")
        with wake_lock:
            if time.monotonic() - last_wake > 300:
                try:
                    subprocess.run(["gh", "workflow", "run", "pipeline.yml"], cwd=ROOT, check=True,
                                   capture_output=True, timeout=30)
                except (OSError, subprocess.SubprocessError):
                    raise HTTPException(503, "Check GitHub CLI sign-in and the repository's Git remote.")
                last_wake = time.monotonic()
        return {"status": "Wake requested"}

    def _netmerge_bin():
        import shutil
        return shutil.which("net-merge") or ("/opt/homebrew/bin/net-merge" if Path("/opt/homebrew/bin/net-merge").exists() else None)

    class NetMergeAction(BaseModel):
        action: str

    @app.get("/api/netmerge", dependencies=[Depends(authorize)])
    def netmerge_status():
        binary = _netmerge_bin()
        if not binary:
            return {"installed": False, "active": False, "status_text": "net-merge is not installed.", "adapters": []}
        try:
            st = subprocess.run([binary, "status"], capture_output=True, text=True, timeout=5)
            status_text = (st.stdout or st.stderr).strip() or "Unknown status."
            ls = subprocess.run([binary, "list"], capture_output=True, text=True, timeout=5)
            adapters = [
                line[3:].strip() for line in (ls.stdout or "").splitlines()
                if line.startswith("USE")
            ]
            lower = status_text.lower()
            active = "is on" in lower or ("active" in lower and "not active" not in lower) or ("merging" in lower and "off" not in lower and "paused" not in lower)
            if "is off" in lower:
                active = False
            return {"installed": True, "active": active, "status_text": status_text, "adapters": adapters}
        except (OSError, subprocess.SubprocessError):
            raise HTTPException(503, "Could not query net-merge.")

    @app.post("/api/netmerge", dependencies=[Depends(authorize)])
    def netmerge_control(body: NetMergeAction):
        binary = _netmerge_bin()
        if not binary:
            raise HTTPException(503, "net-merge is not installed.")
        if body.action not in {"on", "off", "tray"}:
            raise HTTPException(400, "Unsupported net-merge action.")
        try:
            if body.action == "tray":
                subprocess.Popen([binary, "tray"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
                return {"status": "Starting tray"}
            result = subprocess.run([binary, body.action], capture_output=True, text=True, timeout=10)
            if result.returncode != 0:
                msg = (result.stderr or result.stdout).strip() or f"net-merge {body.action} failed."
                raise HTTPException(503, msg)
            return {"status": (result.stdout or f"net-merge {body.action}").strip()}
        except HTTPException:
            raise
        except (OSError, subprocess.SubprocessError):
            raise HTTPException(503, f"Could not run net-merge {body.action}.")

    storage_cache = {"at": 0.0, "data": None}
    storage_lock = threading.Lock()

    @app.get("/api/storage", dependencies=[Depends(authorize)])
    def storage():
        with storage_lock:
            now = time.monotonic()
            if storage_cache["data"] is not None and now - storage_cache["at"] < 20:
                return storage_cache["data"]
        try:
            data = storage_info()
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            raise HTTPException(400, str(exc) or "Could not read storage info.") from exc
        with storage_lock:
            storage_cache["data"] = data
            storage_cache["at"] = time.monotonic()
        return data

    app.mount("/", StaticFiles(directory=ROOT / "frontend", html=True), name="dashboard")
