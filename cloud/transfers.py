"""Transfer helpers shared by the worker and Mac dashboard."""
import json
import os
import re
import shutil
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath
from threading import Lock
from urllib.parse import unquote, urlsplit

import requests


def relative_path(value):
    if value.startswith("/") or "\\" in value or any(
        part in {".", ".."} for part in value.split("/")
    ) or any(ord(c) < 32 for c in value):
        raise ValueError("Choose a path inside the Drive folder.")
    return str(PurePosixPath(value)) if value else ""


def drive_path(path=""):
    remote = os.environ.get("RCLONE_REMOTE", "")
    if not re.fullmatch(r"[\w][\w .-]*", remote):
        raise ValueError("Set RCLONE_REMOTE to your configured Drive remote name.")
    folder = relative_path(os.environ.get("RCLONE_DEST_FOLDER", ""))
    return remote + ":" + "/".join(filter(None, [folder, relative_path(path)]))


def files(path):
    result = subprocess.run(["rclone", "lsjson", "--", drive_path(path)],
                            capture_output=True, timeout=60)
    if result.returncode:
        raise ValueError("Could not list the Drive folder. Check the rclone connection and folder name.")
    return [{"name": f["Name"], "folder": f["IsDir"], "size": f["Size"]}
            for f in json.loads(result.stdout)]


def storage_info():
    remote = os.environ.get("RCLONE_REMOTE", "")
    if not re.fullmatch(r"[\w][\w .-]*", remote):
        raise ValueError("Set RCLONE_REMOTE to your configured Drive remote name.")
    about_res = subprocess.run(["rclone", "about", "--json", "--", f"{remote}:"],
                               capture_output=True, text=True, timeout=30)
    if about_res.returncode:
        raise ValueError("Could not read storage quota. Check rclone access.")
    about = json.loads(about_res.stdout or "{}")
    total = int(about.get("total") or 0)
    free = int(about.get("free") or 0)
    used = max(0, total - free) if total else int(about.get("used") or 0)

    size_res = subprocess.run(["rclone", "size", "--json", "--", drive_path("")],
                              capture_output=True, text=True, timeout=30)
    extracted_bytes = 0
    extracted_count = 0
    if size_res.returncode == 0:
        sz = json.loads(size_res.stdout or "{}")
        extracted_bytes = int(sz.get("bytes") or 0)
        extracted_count = int(sz.get("count") or 0)
    return {
        "total": total,
        "used": used,
        "free": free,
        "extracted_bytes": extracted_bytes,
        "extracted_count": extracted_count,
    }


def rclone_copy(command, source, dest, report):
    args = ["rclone", command, "--use-json-log", "--stats", "1s", "--stats-log-level",
            "NOTICE", "--multi-thread-streams", "8", "--multi-thread-cutoff", "8M",
            "--", str(source), str(dest)]
    with subprocess.Popen(args, stderr=subprocess.PIPE, text=True) as process:
        for line in process.stderr:
            try:
                stats = json.loads(line).get("stats")
            except ValueError:
                continue
            if stats:
                report(done=stats["bytes"], total=stats["totalBytes"], speed=stats["speed"])
        if process.wait():
            raise ValueError("Drive transfer failed. Check rclone access and available space.")


def _safe_filename(url, content_disposition=""):
    name = ""
    if content_disposition:
        match = re.search(r'filename="?([^";]+)"?', content_disposition, re.IGNORECASE)
        if match:
            name = Path(match.group(1).strip()).name
    if not name:
        name = unquote(urlsplit(url).path.rsplit("/", 1)[-1])
    return re.sub(r"[^\w. -]", "_", name).strip(". ")[:150] or "download"


def http_download(url, directory, report, limit=None, parallel=False):
    headers = {"Accept-Encoding": "identity"}
    name = _safe_filename(url)
    dest = directory / name
    timeout = (10, 40)
    total = None
    done = 0
    lock = Lock()
    started = time.monotonic()

    def save(response, out, expected=None):
        nonlocal done
        count = 0
        for chunk in response.iter_content(256 * 1024):
            count += len(chunk)
            if expected is not None and count > expected:
                raise ValueError("The source returned an unexpected amount of data.")
            with lock:
                if limit is not None and done + len(chunk) > limit:
                    raise ValueError("Download exceeds the worker disk limit.")
                out.write(chunk)
                done += len(chunk)
                report(done=done, total=total, speed=done / max(.01, time.monotonic() - started))
        if expected is not None and count != expected:
            raise ValueError("The source closed the connection early.")

    if parallel:
        with requests.get(url, headers={**headers, "Range": "bytes=0-0"},
                          stream=True, timeout=timeout) as probe:
            match = re.fullmatch(r"bytes 0-0/(\d+)", probe.headers.get("Content-Range", ""))
            etag = probe.headers.get("ETag", "")
            if (probe.status_code == 206 and match and etag.startswith('"')
                    and probe.headers.get("Content-Encoding", "identity") == "identity"):
                total = int(match[1])
        if total and total >= 1024 * 1024:
            def part(index):
                start = total * index // 8
                end = total * (index + 1) // 8 - 1
                params = {**headers, "Range": f"bytes={start}-{end}", "If-Match": etag}
                with requests.get(url, headers=params, stream=True, timeout=timeout) as response:
                    if (response.status_code != 206
                            or response.headers.get("Content-Range") != f"bytes {start}-{end}/{total}"
                            or response.headers.get("Content-Encoding", "identity") != "identity"):
                        raise ValueError("The source changed or stopped accepting parallel downloads.")
                    with dest.open("r+b") as out:
                        out.seek(start)
                        save(response, out, end - start + 1)
            dest.touch()
            with ThreadPoolExecutor(max_workers=8) as pool:
                list(pool.map(part, range(8)))
            return dest

    with requests.get(url, headers=headers, stream=True, timeout=timeout) as response:
        response.raise_for_status()
        length = response.headers.get("Content-Length", "")
        total = int(length) if length.isdigit() and response.headers.get("Content-Encoding", "identity") == "identity" else None
        if limit is not None and total is not None and total > limit:
            raise ValueError("Download exceeds the worker disk limit.")
        with dest.open("wb") as out:
            save(response, out, total)
    return dest


def disk_budget(directory):
    cap = int(os.environ.get("MAX_CONCURRENT_TORRENT_BYTES") or 5_000_000_000)
    available = shutil.disk_usage(directory).free - 512 * 1024 * 1024
    if min(cap, available) <= 0:
        raise ValueError("Insufficient worker disk space or invalid byte limit.")
    return min(cap, available)


def torrent(source, directory, report, limit):
    import libtorrent as lt

    session = lt.session()
    session.apply_settings({
        "enable_dht": True,
        "enable_lsd": True,
        "enable_upnp": True,
        "enable_natpmp": True,
        "dht_bootstrap_nodes": (
            "dht.libtorrent.org:25401,"
            "router.bittorrent.com:6881,"
            "dht.transmissionbt.com:6881,"
            "router.utorrent.com:6881"
        ),
    })
    if isinstance(source, Path):
        params = lt.add_torrent_params()
        params.ti = lt.torrent_info(str(source))
    else:
        params = lt.parse_magnet_uri(source)
    params.save_path = str(directory)
    params.flags |= lt.torrent_flags.upload_mode
    params.flags &= ~lt.torrent_flags.auto_managed
    params.flags &= ~lt.torrent_flags.paused
    handle = session.add_torrent(params)
    handle.force_dht_announce()
    handle.force_reannounce()
    try:
        last_change = time.monotonic()
        previous = -1
        checked = False
        while True:
            status = handle.status()
            if status.errc.value():
                raise ValueError("The torrent worker reported a storage or transfer error.")
            if status.has_metadata and not checked:
                info = handle.torrent_file()
                if info.total_size() > limit:
                    raise ValueError("Torrent exceeds the worker disk limit.")
                entries = info.files()
                for i in range(entries.num_files()):
                    relative_path(entries.file_path(i))
                    if entries.file_flags(i) & lt.file_storage.flag_symlink:
                        raise ValueError("Torrents containing symbolic links are unsupported.")
                report(name=info.name())
                handle.unset_flags(lt.torrent_flags.upload_mode)
                checked = True
            if checked and status.is_seeding:
                return
            if status.total_done != previous:
                previous = status.total_done
                last_change = time.monotonic()
            if time.monotonic() - last_change > 300:
                raise ValueError("No torrent progress for five minutes.")
            report(done=status.total_done, total=status.total_wanted or None,
                   speed=status.download_rate, peers=status.num_peers)
            time.sleep(1)
    finally:
        session.remove_torrent(handle)


def parse_hf_repo(source):
    raw = source.strip()
    repo_type = "model"
    if "huggingface.co/datasets/" in raw:
        repo_type = "dataset"
        raw = raw.split("huggingface.co/datasets/", 1)[1]
    elif "huggingface.co/" in raw:
        raw = raw.split("huggingface.co/", 1)[1]
    raw = raw.split("?", 1)[0].split("#", 1)[0]
    raw = raw.split("/tree/", 1)[0].split("/blob/", 1)[0].split("/resolve/", 1)[0].strip("/")
    parts = raw.split("/")
    if len(parts) != 2 or not all(re.fullmatch(r"[\w.-]+", p) and p not in {".", ".."} for p in parts):
        raise ValueError("Enter a Hugging Face repo like org/model or a huggingface.co link.")
    return "/".join(parts), repo_type


def _pipe_url_to_rclone(url, target, headers, on_chunk, attempts=3, on_open=None):
    for attempt in range(attempts):
        proc = subprocess.Popen(
            ["rclone", "rcat", "--", target],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        try:
            with requests.get(url, headers=headers, stream=True, timeout=(10, 40)) as resp:
                resp.raise_for_status()
                if on_open:
                    on_open(resp)
                for chunk in resp.iter_content(4 * 1024 * 1024):
                    if chunk:
                        proc.stdin.write(chunk)
                        on_chunk(len(chunk))
            proc.stdin.close()
            if proc.wait(timeout=300) == 0:
                return True
        except Exception:
            try:
                proc.kill()
                proc.wait()
            except Exception:
                pass
        if attempt < attempts - 1:
            time.sleep(2)
    return False


def http_stream(url, job_id, report):
    if urlsplit(url).path.lower().endswith(".torrent"):
        return None
    headers = {"Accept-Encoding": "identity", "User-Agent": "NetSync-2.0"}
    with requests.get(url, headers=headers, stream=True, timeout=(10, 40)) as probe:
        probe.raise_for_status()
        ctype = probe.headers.get("Content-Type", "").lower()
        name = _safe_filename(probe.url or url, probe.headers.get("Content-Disposition", ""))
        if "bittorrent" in ctype or name.lower().endswith(".torrent"):
            return None
        length = probe.headers.get("Content-Length", "")
        total = int(length) if length.isdigit() and probe.headers.get("Content-Encoding", "identity") == "identity" else None

    dest_dir = drive_path(job_id)
    subprocess.run(["rclone", "mkdir", "--", dest_dir], capture_output=True, timeout=30)
    target = f"{dest_dir}/{name}"
    report(name=name, done=0, total=total, speed=0)

    transferred = 0
    started = time.monotonic()

    def on_chunk(size):
        nonlocal transferred
        transferred += size
        report(done=transferred, total=total, speed=transferred / max(0.01, time.monotonic() - started))

    if not _pipe_url_to_rclone(url, target, headers, on_chunk):
        raise ValueError(f"Failed to stream {name} directly to Storage.")
    return dest_dir


def hf_stream(source, report):
    repo_id, repo_type = parse_hf_repo(source)
    folder_name = repo_id.replace("/", "--")
    dest_dir = drive_path(folder_name)
    headers = {"User-Agent": "NetSync-2.0"}
    hf_token = os.environ.get("HF_TOKEN", "").strip()
    if hf_token:
        headers["Authorization"] = f"Bearer {hf_token}"

    route = "datasets" if repo_type == "dataset" else "models"
    api_url = f"https://huggingface.co/api/{route}/{repo_id}/tree/main"
    params = {"recursive": "true"}
    files_meta = []

    while True:
        res = requests.get(api_url, headers=headers, params=params, timeout=25)
        if res.status_code == 404 and route == "models":
            route = "datasets"
            repo_type = "dataset"
            api_url = f"https://huggingface.co/api/datasets/{repo_id}/tree/main"
            res = requests.get(api_url, headers=headers, params=params, timeout=25)
        if res.status_code in {401, 403}:
            raise ValueError("Hugging Face access denied. Set HF_TOKEN in .env for gated repos.")
        res.raise_for_status()
        items = res.json()
        if not isinstance(items, list) or not items:
            break
        files_meta.extend(
            item for item in items
            if item.get("type") == "file" and not Path(item.get("path", "")).name.startswith(".")
        )
        next_match = re.search(r'<(https://[^>]+)>;\s*rel="next"', res.headers.get("Link", ""))
        if next_match:
            api_url = next_match.group(1)
            params = {}
        else:
            break

    if not files_meta:
        raise ValueError(f"No files found in Hugging Face repo {repo_id}.")

    def item_size(entry):
        lfs = entry.get("lfs")
        if isinstance(lfs, dict) and lfs.get("size"):
            return int(lfs["size"])
        return int(entry.get("size") or 0)

    total_bytes = sum(item_size(item) for item in files_meta) or None
    report(name=f"HF · {repo_id}", done=0, total=total_bytes, speed=0)
    subprocess.run(["rclone", "mkdir", "--", dest_dir], capture_output=True, timeout=30)

    dl_prefix = "datasets/" if repo_type == "dataset" else ""
    bytes_lock = Lock()
    transferred = 0
    started = time.monotonic()

    def on_chunk(size):
        nonlocal transferred
        with bytes_lock:
            transferred += size
            elapsed = max(0.01, time.monotonic() - started)
            report(done=transferred, total=total_bytes, speed=transferred / elapsed)

    def stream_one(entry):
        file_path = relative_path(entry["path"])
        dl_url = f"https://huggingface.co/{dl_prefix}{repo_id}/resolve/main/{file_path}"
        return _pipe_url_to_rclone(dl_url, f"{dest_dir}/{file_path}", headers, on_chunk)

    with ThreadPoolExecutor(max_workers=min(4, len(files_meta))) as executor:
        results = list(executor.map(stream_one, files_meta))
    failed = results.count(False)
    if failed:
        raise ValueError(f"{failed} of {len(files_meta)} Hugging Face files failed to upload.")
    return dest_dir
