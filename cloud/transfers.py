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


def http_download(url, directory, report, limit=None, parallel=False):
    headers = {"Accept-Encoding": "identity"}
    name = unquote(urlsplit(url).path.rsplit("/", 1)[-1])
    name = re.sub(r"[^\w. -]", "_", name).strip(". ")[:150] or "download"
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
                handle.unset_flags(lt.torrent_flags.upload_mode)
                checked = True
            if checked and status.is_seeding:
                return
            if status.total_done != previous:
                previous = status.total_done
                last_change = time.monotonic()
            if time.monotonic() - last_change > 300:
                raise ValueError("No torrent progress for five minutes.")
            report(done=status.total_done, total=status.total_wanted or None, speed=status.download_rate)
            time.sleep(1)
    finally:
        session.remove_torrent(handle)
