"""Ephemeral social media -> NotebookLM bridge for Google Colab.

Uses Colab's native output callback (`google.colab.output.register_callback` +
`google.colab.kernel.invokeFunction`) instead of public tunnels (Gradio /
LocalTunnel / Cloudflared) for instant startup, browser-internal transport,
and high stability. Media bytes move directly from Colab to the one-time
Google upload URL supplied by the extension.
"""

import concurrent.futures
import importlib.util
import json
import mimetypes
import os
import queue
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from urllib.parse import urlparse

PROTOCOL = 1
TRANSPORT = "native-callback"
SESSION_ID = str(globals().get("NLM_SESSION_ID") or os.environ.get("NLM_SESSION_ID") or "").strip()
TOKEN = str(globals().get("NLM_BRIDGE_TOKEN") or os.environ.get("NLM_BRIDGE_TOKEN") or "").strip() or secrets.token_urlsafe(48)
ROOT = Path("/content/notebooklm_facebook_bridge") / (SESSION_ID or uuid.uuid4().hex)
ROOT.mkdir(parents=True, exist_ok=True)
MAX_TASKS = 30
MAX_WORKERS = 4
MAX_MEDIA_BYTES = 200 * 1024 * 1024
UPLOAD_SESSION_TIMEOUT = 15 * 60
DOWNLOAD_TIMEOUT = 20 * 60
DOWNLOAD_IDLE_TIMEOUT = 90

# A fresh interpreter isolates blocking network reads and ffmpeg from the RPC loop.
# Only small, rate-limited progress messages cross the pipe; media stays on disk.
DOWNLOAD_WORKER = globals().get("NLM_DOWNLOAD_WORKER")
if not DOWNLOAD_WORKER:
    DOWNLOAD_WORKER = Path(__file__).with_name("media_download_worker.py").read_text(encoding="utf-8")

_boot_started_monotonic = time.monotonic()
_ytdlp_ready_event = threading.Event()
_ytdlp_error = ""
_ytdlp_init_started = False
_ytdlp_init_lock = threading.Lock()

_lock = threading.RLock()
_events = []
_sequence = 0
_batch_running = False
_started_task_ids = ()
_batch_start_cursor = 0
_cancelled = threading.Event()
_upload_sessions = {}
_shutdown_requested = False
_unassign_error = ""

_download_executor = concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix="nlm_dl")
_upload_executor = concurrent.futures.ThreadPoolExecutor(max_workers=6, thread_name_prefix="nlm_up")
_jobs_lock = threading.RLock()
_jobs = {}
_prepared_lock = threading.RLock()
_prepared_tasks = {}


def _ensure_ytdlp_bg():
    global _ytdlp_error
    try:
        if importlib.util.find_spec("yt_dlp") is None and shutil.which("yt-dlp") is None:
            subprocess.check_call(
                [sys.executable, "-m", "pip", "install", "-q", "yt-dlp"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.STDOUT,
            )
    except Exception as exc:
        _ytdlp_error = _clean(exc)
    finally:
        _ytdlp_ready_event.set()


def _start_ytdlp_init_once():
    global _ytdlp_init_started
    with _ytdlp_init_lock:
        if _ytdlp_init_started:
            return
        _ytdlp_init_started = True
        threading.Thread(target=_ensure_ytdlp_bg, daemon=True, name="nlm_ytdlp_init").start()


def _clean(value, limit=500):
    text = re.sub(r"https?://\S+", "[url omitted]", str(value or ""))
    text = re.sub(r"\s+", " ", text).strip()
    return text[:limit]


def _safe_name(value, fallback):
    name = re.sub(r"[\x00-\x1f\x7f\\/:*?\"<>|]+", "_", str(value or "")).strip(" ._")
    return (name[:120].rstrip(" ._") or fallback)


def _authorized(token):
    if not secrets.compare_digest(str(token or "").strip(), TOKEN):
        raise PermissionError("UNAUTHORIZED_BRIDGE_TOKEN")


def _emit(event_type, **payload):
    global _sequence
    with _lock:
        _sequence += 1
        event = {
            "event_id": uuid.uuid4().hex,
            "sequence": _sequence,
            "type": event_type,
            **payload,
        }
        _events.append(event)
        if len(_events) > 1000:
            del _events[:-800]
        return event


def _is_facebook_url(value):
    try:
        url = urlparse(str(value))
        host = (url.hostname or "").lower()
        return url.scheme == "https" and not url.username and not url.password and url.port in (None, 443) and host in (
            "facebook.com", "www.facebook.com", "m.facebook.com", "web.facebook.com", "fb.watch", "fb.com", "www.fb.com"
        )
    except Exception:
        return False


def _is_google_upload_url(value):
    try:
        url = urlparse(str(value))
        host = (url.hostname or "").lower()
        return url.scheme == "https" and not url.username and not url.password and url.port in (None, 443) and (
            host == "google.com"
            or host.endswith(".google.com")
            or host == "googleusercontent.com"
            or host.endswith(".googleusercontent.com")
        )
    except Exception:
        return False


def _social_url(value):
    """Same public-link allowlist as the extension; no arbitrary URL downloads."""
    if _is_facebook_url(value):
        url = urlparse(str(value))
        if url.hostname in ("fb.com", "www.fb.com"):
            url = url._replace(netloc="www.facebook.com")
        return "facebook", url._replace(fragment="").geturl()
    try:
        url = urlparse(str(value).strip())
        host = (url.hostname or "").lower()
        if url.scheme != "https" or url.username or url.password or url.port not in (None, 443):
            return None
        if host in ("instagram.com", "www.instagram.com", "m.instagram.com"):
            if re.fullmatch(r"/(?:[A-Za-z0-9_.]+/)?(?:p|reels?|tv)/[A-Za-z0-9_-]+/?", url.path):
                return "instagram", url._replace(netloc="www.instagram.com", query="", fragment="").geturl()
        if host in ("tiktok.com", "www.tiktok.com", "m.tiktok.com", "vm.tiktok.com", "vt.tiktok.com", "www.tiktokv.com"):
            pattern = r"/[A-Za-z0-9_-]+/?" if host in ("vm.tiktok.com", "vt.tiktok.com") else r"/(?:@[^/]+/video/\d+|share/video/\d+|t/[A-Za-z0-9_-]+)/?"
            if re.fullmatch(pattern, url.path):
                return "tiktok", url._replace(fragment="").geturl()
    except ValueError:
        pass
    return None


def _find_media_file(task_dir):
    files = [item for item in task_dir.iterdir() if item.is_file()
             and item.suffix.lower() in {".mp4", ".mkv", ".webm", ".mov", ".mp3", ".m4a", ".ogg", ".wav", ".aac", ".opus"}
             and not re.search(r"\.f[^.]+\.[^.]+$", item.name)]
    if len(files) > 1:
        raise RuntimeError("一条记录获得多个媒体文件，无法唯一对应；请使用单视频链接")
    return files[0] if files else None


def _has_video_stream(path):
    ffprobe_bin = shutil.which("ffprobe")
    if ffprobe_bin:
        result = subprocess.run(
            [ffprobe_bin, "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", str(path)],
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if result.returncode == 0:
            streams = json.loads(result.stdout or "{}").get("streams") or []
            if streams:
                return any(item.get("codec_type") == "video" for item in streams)
    return path.suffix.lower() not in {".m4a", ".aac", ".mp3", ".wav", ".ogg", ".opus", ".flac"}


def _strip_video_stream(path):
    """Strip video stream to compact audio-only m4a for much faster NotebookLM upload."""
    if not _has_video_stream(path):
        return path
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return path
    stem = _safe_name(path.stem, "audio")
    out_copy = path.with_name(f"{stem}.m4a")
    if out_copy.resolve() == path.resolve():
        out_copy = path.with_name(f"{stem}_audio.m4a")
    proc_copy = subprocess.run(
        [ffmpeg_bin, "-y", "-i", str(path), "-vn", "-c:a", "copy", str(out_copy)],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=120,
    )
    if proc_copy.returncode == 0 and out_copy.is_file() and out_copy.stat().st_size > 0:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
        return out_copy
    out_aac = path.with_name(f"{stem}_aac.m4a")
    proc_aac = subprocess.run(
        [ffmpeg_bin, "-y", "-i", str(path), "-vn", "-ac", "1", "-c:a", "aac", "-b:a", "64k", str(out_aac)],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=180,
    )
    if proc_aac.returncode == 0 and out_aac.is_file() and out_aac.stat().st_size > 0:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
        return out_aac
    return path


def _compact_oversized_audio(path):
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return path
    compact = path.with_name(f"{_safe_name(path.stem, 'audio')}_48k.m4a")
    proc = subprocess.run(
        [ffmpeg_bin, "-y", "-i", str(path), "-vn", "-ac", "1", "-c:a", "aac", "-b:a", "48k", str(compact)],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=180,
    )
    if proc.returncode == 0 and compact.is_file() and compact.stat().st_size > 0:
        try:
            if compact.resolve() != path.resolve():
                path.unlink(missing_ok=True)
        except OSError:
            pass
        return compact
    return path


def _probe_media(path):
    result = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", str(path)],
        check=False,
        capture_output=True,
        text=True,
        timeout=30,
    )
    if result.returncode != 0:
        raise RuntimeError("ffprobe 无法识别下载文件")
    streams = json.loads(result.stdout or "{}").get("streams") or []
    kinds = {item.get("codec_type") for item in streams}
    if "audio" not in kinds:
        raise RuntimeError("下载结果没有音轨，无法进行语音转录")
    ext = path.suffix.lower()
    if ext in (".m4a", ".aac"):
        return "audio/mp4"
    mime = mimetypes.guess_type(path.name)[0] or ("video/mp4" if "video" in kinds else "audio/mpeg")
    if not re.match(r"^(audio|video)/", mime, flags=re.I):
        mime = "video/mp4" if "video" in kinds else "audio/mpeg"
    return mime


def _download(task, task_dir, on_progress=None):
    _start_ytdlp_init_once()
    if not _ytdlp_ready_event.wait(timeout=90):
        raise RuntimeError("yt-dlp 初始化超时，请稍后重试")
    if _ytdlp_error:
        raise RuntimeError(f"yt-dlp 安装失败：{_ytdlp_error}")

    post_id = _safe_name(task.get("postId"), f"video_{uuid.uuid4().hex[:12]}")
    options = {
        "outtmpl": str(task_dir / f"{post_id}.%(ext)s"),
        "format": "bestaudio/best[height<=480]/best",
        "noplaylist": True,
        "nopart": True,
        "quiet": True,
        "no_warnings": True,
        "retries": 2,
        "fragment_retries": 2,
        "extractor_retries": 2,
        "socket_timeout": 25,
        "skip_unavailable_fragments": False,
        "concurrent_fragment_downloads": 4,
        "max_filesize": MAX_MEDIA_BYTES,
    }
    link = _social_url(task["url"])
    if not link:
        raise RuntimeError("不支持的视频链接")
    info = _run_download_worker(task, options, link[1], on_progress=on_progress)
    path = _find_media_file(task_dir)
    if not path:
        raise RuntimeError("下载完成但没有找到媒体文件")
    mime = _probe_media(path)
    path = _strip_video_stream(path)
    if path.stat().st_size > MAX_MEDIA_BYTES:
        path = _compact_oversized_audio(path)
    if not 0 < path.stat().st_size <= MAX_MEDIA_BYTES:
        raise RuntimeError(f"媒体超过 {MAX_MEDIA_BYTES // (1024 * 1024)} MB 上限")
    discovered_id = _safe_name((info or {}).get("id"), "")
    if task.get("autoId") and discovered_id:
        named_path = path.with_name(discovered_id + path.suffix)
        if named_path != path:
            path.rename(named_path)
            path = named_path
    mime = _probe_media(path)
    return path, mime


def _run_download_worker(task, options, url, on_progress=None):
    import signal
    process = subprocess.Popen(
        [sys.executable, "-u", "-c", DOWNLOAD_WORKER],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        start_new_session=True,
    )
    output = queue.Queue(maxsize=64)

    def read_output():
        for line in process.stdout:
            if line.startswith(("NLM_PROGRESS:", "NLM_RESULT:", "NLM_ERROR:", "NLM_PHASE:")):
                output.put(line)
        output.put(None)

    threading.Thread(target=read_output, daemon=True).start()
    started = last_activity = time.monotonic()
    last_progress = None
    downloading = False
    phase = "解析地址"
    phase_started = started
    result = None
    try:
        process.stdin.write(json.dumps({"options": options, "url": url, "limit": MAX_MEDIA_BYTES}) + "\n")
        process.stdin.close()
        while True:
            now = time.monotonic()
            if _cancelled.is_set():
                raise RuntimeError("下载已暂停，尚未创建 NotebookLM 来源")
            if now - started >= DOWNLOAD_TIMEOUT:
                raise RuntimeError("下载超过 20 分钟，已停止；请稍后重试")
            if downloading and now - last_activity >= DOWNLOAD_IDLE_TIMEOUT:
                raise RuntimeError("下载连续 90 秒没有进度，已停止；请稍后重试")
            if phase != "下载" and now - phase_started >= 180:
                raise RuntimeError(f"{phase}超过 3 分钟，已停止；请稍后重试")
            try:
                line = output.get(timeout=0.5)
            except queue.Empty:
                continue
            if line is None:
                if process.wait(timeout=5) != 0 or result is None:
                    raise RuntimeError("下载进程异常退出")
                return result
            prefix, raw = line.split(":", 1)
            data = json.loads(raw)
            if prefix == "NLM_ERROR":
                raise RuntimeError(data)
            if prefix == "NLM_RESULT":
                result = data
            if prefix == "NLM_PHASE":
                phase = "下载"
            if prefix == "NLM_PROGRESS":
                downloading = not data.get("finished", False)
                phase = "下载" if downloading else "合并处理"
                phase_started = now
                progress = (data.get("file"), data["bytes"])
                if progress != last_progress:
                    last_activity = now
                    last_progress = progress
                if on_progress is not None:
                    on_progress(data)
                else:
                    _emit(
                        "task",
                        task_id=task["taskId"],
                        status="downloading",
                        downloaded_bytes=data["bytes"],
                        total_bytes=data["total"],
                        speed=data["speed"],
                    )
    finally:
        # Kill the process group, including a possible ffmpeg child, before cleanup.
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"Redirect blocked ({code})", headers, fp)


def _upload_file_no_redirect(path, mime_type, upload_url):
    size = path.stat().st_size
    data = path.read_bytes()
    req = urllib.request.Request(
        upload_url,
        data=data,
        method="POST",
        headers={
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Content-Type": mime_type,
            "X-Goog-Upload-Command": "upload, finalize",
            "X-Goog-Upload-Offset": "0",
            "Content-Length": str(len(data)),
        },
    )
    opener = urllib.request.build_opener(_NoRedirectHandler())
    try:
        with opener.open(req, timeout=180) as resp:
            status_code = getattr(resp, "status", 200)
            if not 200 <= status_code < 300:
                raise RuntimeError(f"Google 上传失败（HTTP {status_code}）")
            return status_code, size
    except urllib.error.HTTPError as http_err:
        raise RuntimeError(f"Google 上传失败（HTTP {http_err.code}）")


def _process_task(task):
    task_id = task["taskId"]
    task_dir = ROOT / _safe_name(task_id, uuid.uuid4().hex)
    task_dir.mkdir(parents=True, exist_ok=False)
    try:
        if _cancelled.is_set():
            raise RuntimeError("任务已取消")
        _emit("task", task_id=task_id, status="downloading")
        path, mime_type = _download(task, task_dir)
        size = path.stat().st_size
        _emit("task", task_id=task_id, status="downloaded", file_name=path.name, mime_type=mime_type, size=size)

        session_queue = _upload_sessions.setdefault(task_id, queue.Queue(maxsize=1))
        try:
            deadline = time.monotonic() + UPLOAD_SESSION_TIMEOUT
            while True:
                if _cancelled.is_set():
                    raise RuntimeError("任务已暂停")
                try:
                    upload = session_queue.get(timeout=0.5)
                    break
                except queue.Empty:
                    if time.monotonic() >= deadline:
                        raise
        except queue.Empty:
            raise RuntimeError("等待 NotebookLM 上传会话超时")
        if upload.get("error"):
            raise RuntimeError(_clean(upload.get("error")))
        if _cancelled.is_set():
            raise RuntimeError("任务已取消")
        if not _is_google_upload_url(upload.get("uploadUrl")):
            raise RuntimeError("NotebookLM 上传地址无效")

        source_id = str(upload.get("sourceId") or "")
        _emit("task", task_id=task_id, status="uploading", source_id=source_id)
        _upload_file_no_redirect(path, mime_type, upload["uploadUrl"])
        _emit("task", task_id=task_id, status="uploaded", source_id=source_id, file_name=path.name, mime_type=mime_type, size=size)
        return True
    except Exception as error:
        _emit("task", task_id=task_id, status="failed", error=_clean(error))
        return False
    finally:
        with _lock:
            _upload_sessions.pop(task_id, None)
        shutil.rmtree(task_dir, ignore_errors=True)


def _run_batch(tasks):
    global _batch_running
    succeeded = 0
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(MAX_WORKERS, len(tasks))) as executor:
            futures = [executor.submit(_process_task, task) for task in tasks]
            for future in concurrent.futures.as_completed(futures):
                succeeded += 1 if future.result() else 0
        _emit("complete", total=len(tasks), succeeded=succeeded, failed=len(tasks) - succeeded)
    except Exception as error:
        _emit("fatal", code="BATCH_CRASH", message=_clean(error))
    finally:
        with _lock:
            _batch_running = False


def start_batch(tasks_json, token):
    global _batch_running, _started_task_ids, _batch_start_cursor
    _authorized(token)
    with _lock:
        tasks = tasks_json if isinstance(tasks_json, list) else json.loads(str(tasks_json or "[]"))
        if not isinstance(tasks, list) or not 1 <= len(tasks) <= MAX_TASKS:
            raise ValueError(f"Task count must be between 1 and {MAX_TASKS}")
        clean_tasks = []
        seen = set()
        for item in tasks:
            task_id = str(item.get("taskId") or "")
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", task_id) or task_id in seen or not _social_url(item.get("url")):
                raise ValueError("Invalid social media task payload")
            seen.add(task_id)
            clean_tasks.append({
                "taskId": task_id,
                "postId": _safe_name(item.get("postId"), task_id),
                "url": item["url"],
                "autoId": bool(item.get("autoId")),
            })
        task_ids = tuple(item["taskId"] for item in clean_tasks)
        if _batch_running:
            if task_ids == _started_task_ids:
                return {"ok": True, "accepted": len(task_ids), "duplicate": True, "cursor": _batch_start_cursor}
            return {"ok": False, "error": "batch_in_progress"}
        _cancelled.clear()
        _batch_start_cursor = _sequence
        for item in clean_tasks:
            task_id = item["taskId"]
            _upload_sessions[task_id] = queue.Queue(maxsize=1)
            _emit("task", task_id=task_id, status="queued")
        _batch_running = True
        _started_task_ids = task_ids
    threading.Thread(target=_run_batch, args=(clean_tasks,), daemon=True).start()
    return {"ok": True, "accepted": len(clean_tasks), "cursor": _batch_start_cursor}


def health(token):
    _authorized(token)
    with _jobs_lock:
        active_jobs = sum(1 for item in _jobs.values() if item.get("status") in ("pending", "running"))
    return {
        "ok": True,
        "protocol": PROTOCOL,
        "transport": TRANSPORT,
        "sessionId": SESSION_ID,
        "busy": _batch_running or active_jobs > 0,
        "activeJobs": active_jobs,
        "ytdlpReady": bool(_ytdlp_ready_event.is_set() and not _ytdlp_error),
        "ytdlpError": _ytdlp_error,
        "ffmpeg": bool(shutil.which("ffmpeg")),
        "uptimeS": round(time.monotonic() - _boot_started_monotonic, 3),
        "capabilities": ["shutdown", "download:instagram", "download:tiktok", "native-callback", "streaming-jobs"],
    }


def _prune_streaming_state():
    now = time.time()
    stale_prepared = []
    with _prepared_lock:
        for pid, entry in list(_prepared_tasks.items()):
            if now - float(entry.get("created_at") or 0.0) > 900.0:
                stale_prepared.append(_prepared_tasks.pop(pid))
    for entry in stale_prepared:
        task_dir = entry.get("task_dir")
        if task_dir:
            shutil.rmtree(task_dir, ignore_errors=True)
    with _jobs_lock:
        for jid, item in list(_jobs.items()):
            if item.get("status") in ("done", "error") and now - float(item.get("created_at") or 0.0) > 1800.0:
                _jobs.pop(jid, None)


def _run_prepare_download_job(job_id, task):
    t0 = time.monotonic()
    with _jobs_lock:
        _jobs[job_id]["status"] = "running"
    task_dir = ROOT / f"stream_{_safe_name(task['taskId'], job_id)}_{uuid.uuid4().hex[:8]}"
    task_dir.mkdir(parents=True, exist_ok=False)
    keep_dir = False
    try:
        def on_prog(data):
            with _jobs_lock:
                job = _jobs.get(job_id)
                if job:
                    job["progress"] = {
                        "bytes": int(data.get("bytes") or 0),
                        "total": int(data.get("total") or 0),
                        "speed": float(data.get("speed") or 0),
                    }

        path, mime_type = _download(task, task_dir, on_progress=on_prog)
        size = path.stat().st_size
        prepared_id = secrets.token_urlsafe(12)
        with _prepared_lock:
            _prepared_tasks[prepared_id] = {
                "path": path,
                "task_dir": task_dir,
                "mime_type": mime_type,
                "size": size,
                "file_name": path.name,
                "created_at": time.time(),
            }
        keep_dir = True
        with _jobs_lock:
            _jobs[job_id]["status"] = "done"
            _jobs[job_id]["durationMs"] = round((time.monotonic() - t0) * 1000.0, 2)
            _jobs[job_id]["result"] = {
                "preparedId": prepared_id,
                "fileName": path.name,
                "mimeType": mime_type,
                "size": size,
            }
    except Exception as exc:
        with _jobs_lock:
            _jobs[job_id]["status"] = "error"
            _jobs[job_id]["error"] = _clean(exc)
            _jobs[job_id]["durationMs"] = round((time.monotonic() - t0) * 1000.0, 2)
    finally:
        if not keep_dir:
            shutil.rmtree(task_dir, ignore_errors=True)


def _run_upload_prepared_job(job_id, prepared_id, upload_url, source_id):
    t0 = time.monotonic()
    with _jobs_lock:
        _jobs[job_id]["status"] = "running"
    entry = None
    try:
        if not _is_google_upload_url(upload_url):
            raise RuntimeError("NotebookLM 上传地址无效")
        with _prepared_lock:
            entry = _prepared_tasks.pop(prepared_id, None)
        if not entry:
            raise RuntimeError("PREPARED_TASK_NOT_FOUND: 临时媒体文件已过期或已清理")
        status_code, size = _upload_file_no_redirect(entry["path"], entry["mime_type"], upload_url)
        with _jobs_lock:
            _jobs[job_id]["status"] = "done"
            _jobs[job_id]["durationMs"] = round((time.monotonic() - t0) * 1000.0, 2)
            _jobs[job_id]["result"] = {
                "ok": True,
                "sourceId": source_id,
                "httpStatus": status_code,
                "bytes": size,
                "mimeType": entry["mime_type"],
            }
    except Exception as exc:
        with _jobs_lock:
            _jobs[job_id]["status"] = "error"
            _jobs[job_id]["error"] = _clean(exc)
            _jobs[job_id]["durationMs"] = round((time.monotonic() - t0) * 1000.0, 2)
    finally:
        if entry and entry.get("task_dir"):
            shutil.rmtree(entry["task_dir"], ignore_errors=True)


def prepare_download(payload, token):
    _authorized(token)
    _prune_streaming_state()
    _cancelled.clear()
    task_id = str(payload.get("taskId") or "").strip()
    url = str(payload.get("url") or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", task_id) or not _social_url(url):
        raise ValueError("Invalid social media task payload")
    clean_task = {
        "taskId": task_id,
        "postId": _safe_name(payload.get("postId"), task_id),
        "url": url,
        "autoId": bool(payload.get("autoId")),
    }
    job_id = secrets.token_urlsafe(10)
    with _jobs_lock:
        _jobs[job_id] = {
            "jobId": job_id,
            "action": "prepare_download",
            "status": "pending",
            "created_at": time.time(),
        }
    _download_executor.submit(_run_prepare_download_job, job_id, clean_task)
    return {"ok": True, "jobId": job_id, "status": "pending"}


def upload_prepared(payload, token):
    _authorized(token)
    prepared_id = str(payload.get("preparedId") or "").strip()
    upload_url = str(payload.get("uploadUrl") or "").strip()
    source_id = str(payload.get("sourceId") or "").strip()
    if not prepared_id or not upload_url:
        raise ValueError("Missing preparedId or uploadUrl")
    job_id = secrets.token_urlsafe(10)
    with _jobs_lock:
        _jobs[job_id] = {
            "jobId": job_id,
            "action": "upload_prepared",
            "status": "pending",
            "created_at": time.time(),
        }
    _upload_executor.submit(_run_upload_prepared_job, job_id, prepared_id, upload_url, source_id)
    return {"ok": True, "jobId": job_id, "status": "pending"}


def poll_job(job_id, token):
    _authorized(token)
    clean_id = str(job_id or "").strip()
    with _jobs_lock:
        job = _jobs.get(clean_id)
        if not job:
            return {"ok": False, "error": "JOB_NOT_FOUND"}
        snap = dict(job)
    return {"ok": True, **snap}


def discard_prepared(prepared_id, token):
    _authorized(token)
    clean_id = str(prepared_id or "").strip()
    with _prepared_lock:
        entry = _prepared_tasks.pop(clean_id, None)
    if entry and entry.get("task_dir"):
        shutil.rmtree(entry["task_dir"], ignore_errors=True)
    return {"ok": True, "discarded": bool(entry)}


def provide_upload(payload_json, token):
    _authorized(token)
    payload = payload_json if isinstance(payload_json, dict) else json.loads(str(payload_json or "{}"))
    task_id = str(payload.get("taskId") or "")
    target = _upload_sessions.get(task_id)
    if target is None:
        raise ValueError("Unknown task")
    if target.full():
        return {"ok": True, "duplicate": True}
    target.put_nowait({
        "sourceId": str(payload.get("sourceId") or ""),
        "uploadUrl": str(payload.get("uploadUrl") or ""),
        "error": _clean(payload.get("error")),
    })
    return {"ok": True}


def poll_events(after_sequence, token):
    _authorized(token)
    try:
        cursor = max(0, int(after_sequence or 0))
    except Exception:
        cursor = 0
    with _lock:
        values = [event for event in _events if int(event.get("sequence") or 0) > cursor]
    return values


def cancel_batch(token):
    _authorized(token)
    _cancelled.set()
    return {"ok": True}


def _unassign_runtime():
    global _unassign_error
    try:
        addr = os.environ.get("TBE_RUNTIME_ADDR")
        if addr:
            req = urllib.request.Request(f"http://{addr}/unassign", data=b"", method="POST")
            with urllib.request.urlopen(req, timeout=5):
                pass
    except Exception as exc:
        _unassign_error = f"{type(exc).__name__}: {exc}"
    try:
        from google.colab import runtime
        runtime.unassign()
    except Exception as error:
        if not _unassign_error:
            _unassign_error = _clean(error)
        print(f"NLM shutdown failed: {_clean(error)}", flush=True)


def shutdown(token):
    global _shutdown_requested
    _authorized(token)
    with _lock:
        if _shutdown_requested:
            return {"ok": True, "accepted": True, "duplicate": True}
        _shutdown_requested = True
        _cancelled.set()
    timer = threading.Timer(0.25, _unassign_runtime)
    timer.daemon = True
    timer.start()
    return {"ok": True, "accepted": True}


def _json_reply(obj):
    try:
        from IPython.display import JSON
        return JSON(obj)
    except Exception:
        return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def nlm_rpc(token="", op="", payload_json="{}"):
    try:
        _authorized(token)
        raw_payload = json.loads(payload_json or "{}")
        payload = raw_payload if isinstance(raw_payload, dict) else {}
        op_name = str(op or "").strip()

        if op_name == "health":
            return _json_reply(health(token))
        if op_name == "prepare_download":
            return _json_reply(prepare_download(payload, token))
        if op_name == "upload_prepared":
            return _json_reply(upload_prepared(payload, token))
        if op_name == "poll_job":
            return _json_reply(poll_job(payload.get("jobId", ""), token))
        if op_name == "discard_prepared":
            return _json_reply(discard_prepared(payload.get("preparedId", ""), token))
        if op_name == "start_batch":
            tasks_arg = payload.get("tasks") if "tasks" in payload else payload.get("tasksJson", "[]")
            return _json_reply(start_batch(tasks_arg, token))
        if op_name == "provide_upload":
            upload_arg = payload.get("upload") if "upload" in payload else payload
            return _json_reply(provide_upload(upload_arg, token))
        if op_name == "poll_events":
            cursor = payload.get("cursor", 0)
            return _json_reply({"ok": True, "events": poll_events(cursor, token)})
        if op_name == "cancel_batch":
            return _json_reply(cancel_batch(token))
        if op_name == "shutdown":
            return _json_reply(shutdown(token))
        raise ValueError(f"UNKNOWN_OP: {op_name}")
    except Exception as exc:
        return _json_reply({"ok": False, "error": _clean(exc)})


def _emit_fatal(error_text):
    err_str = _clean(error_text or "COLAB_UNKNOWN_ERROR")
    fatal_event = {
        "event_id": uuid.uuid4().hex,
        "type": "fatal",
        "code": "BRIDGE_BOOT_ERROR",
        "message": err_str,
    }
    print("NLM_BRIDGE:" + json.dumps(fatal_event, ensure_ascii=False, separators=(",", ":")), flush=True)
    try:
        from IPython.display import Javascript, display
        msg = json.dumps({
            "channel": "nlm-colab-rpc",
            "type": "fatal",
            "sessionId": SESSION_ID,
            "bridgeToken": TOKEN,
            "error": err_str,
        }, ensure_ascii=True, separators=(",", ":"))
        display(Javascript(
            "try{var _t=(window.location.ancestorOrigins&&window.location.ancestorOrigins[0])||'https://colab.research.google.com';"
            f"window.parent&&window.parent.postMessage({msg},_t);"
            f"if(window.top&&window.top!==window.parent)window.top.postMessage({msg},_t);}}catch(e){{}}"
        ))
    except Exception:
        pass


def main():
    from google.colab import output
    from IPython.display import HTML, display

    _start_ytdlp_init_once()
    output.register_callback("nlm_rpc", nlm_rpc)

    base_url = f"native-callback://colab/{SESSION_ID}"
    capabilities = ["shutdown", "download:instagram", "download:tiktok", "native-callback", "streaming-jobs"]
    control_event = {
        "event_id": uuid.uuid4().hex,
        "type": "control",
        "protocol": PROTOCOL,
        "session_id": SESSION_ID,
        "base_url": base_url,
        "token": TOKEN,
        "capabilities": capabilities,
    }

    bridge_html = f"""
<div id="nlm-colab-rpc-status" style="font:12px monospace;padding:8px 10px;border:1px solid #4338ca;border-radius:6px;background:#eef2ff;color:#1e1b4b;">
  NotebookLM Colab 原生回调通道已就绪 (session={SESSION_ID})
</div>
<script>
(() => {{
  const SESSION_ID = {json.dumps(SESSION_ID)};
  const BRIDGE_TOKEN = {json.dumps(TOKEN)};
  const CHANNEL = "nlm-colab-rpc";
  const CONTROL_EVENT = {json.dumps(control_event, ensure_ascii=True, separators=(",", ":"))};

  function postToHost(msg) {{
    const targetOrigin = (window.location.ancestorOrigins && window.location.ancestorOrigins[0]) || "https://colab.research.google.com";
    try {{
      if (window.parent) window.parent.postMessage(msg, targetOrigin);
    }} catch (e) {{
      try {{ if (window.parent) window.parent.postMessage(msg, "*"); }} catch (_) {{}}
    }}
    try {{
      if (window.top && window.top !== window.parent) window.top.postMessage(msg, targetOrigin);
    }} catch (_) {{}}
  }}

  function parseInvokeResponse(res) {{
    if (!res || !res.data) return {{ ok: false, error: "EMPTY_INVOKE_RESULT" }};
    if (res.data["application/json"] !== undefined) {{
      return res.data["application/json"];
    }}
    const txt = res.data["text/plain"];
    if (typeof txt === "string") {{
      const trimmed = txt.trim().replace(/^'+|'+$/g, "");
      try {{ return JSON.parse(trimmed); }} catch (_) {{ return {{ ok: true, raw: txt }}; }}
    }}
    return {{ ok: true, data: res.data }};
  }}

  window.addEventListener("message", async (ev) => {{
    const d = ev.data;
    if (!d || d.channel !== CHANNEL || d.type !== "rpc") return;
    if (d.sessionId !== SESSION_ID || d.bridgeToken !== BRIDGE_TOKEN) return;
    const replyTarget = (ev.origin && ev.origin !== "null") ? ev.origin : "*";
    const t0 = performance.now();
    try {{
      const invokeFn = window.google && window.google.colab && window.google.colab.kernel && window.google.colab.kernel.invokeFunction;
      if (typeof invokeFn !== "function") {{
        throw new Error("COLAB_KERNEL_INVOKE_MISSING");
      }}
      const res = await invokeFn(d.fnName, Array.isArray(d.args) ? d.args : [], {{}});
      const parsed = parseInvokeResponse(res);
      ev.source && ev.source.postMessage({{
        channel: CHANNEL,
        type: "rpc_result",
        requestId: d.requestId,
        sessionId: SESSION_ID,
        bridgeToken: BRIDGE_TOKEN,
        ok: true,
        result: parsed,
        iframeElapsedMs: Math.round((performance.now() - t0) * 100) / 100
      }}, replyTarget);
    }} catch (err) {{
      ev.source && ev.source.postMessage({{
        channel: CHANNEL,
        type: "rpc_result",
        requestId: d.requestId,
        sessionId: SESSION_ID,
        bridgeToken: BRIDGE_TOKEN,
        ok: false,
        error: err && err.message ? err.message : String(err),
        iframeElapsedMs: Math.round((performance.now() - t0) * 100) / 100
      }}, replyTarget);
    }}
  }});

  const hasInvoke = !!(window.google && window.google.colab && window.google.colab.kernel && window.google.colab.kernel.invokeFunction);
  postToHost({{
    channel: CHANNEL,
    type: "ready",
    sessionId: SESSION_ID,
    bridgeToken: BRIDGE_TOKEN,
    frameOrigin: window.location.origin,
    hasKernelInvoke: hasInvoke,
    controlEvent: CONTROL_EVENT,
    readyAtMs: Date.now()
  }});
}})();
</script>
"""
    display(HTML(bridge_html))
    print("NLM_BRIDGE:" + json.dumps(control_event, ensure_ascii=False, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        _emit_fatal(str(exc))
        raise
