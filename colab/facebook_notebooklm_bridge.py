"""Ephemeral social media -> NotebookLM bridge for Google Colab.

Uses Colab's native output callback (`google.colab.output.register_callback` +
`google.colab.kernel.invokeFunction`) instead of public tunnels for instant
startup, browser-internal transport, and high stability.
- Audio-only mode (default): downloads minimal audio and normalizes to clean
  mono MP3 (`audio/mpeg`) to avoid NotebookLM `.m4a` container rejections.
- Single-download frame extraction mode (opt-in): downloads 540p/720p video
  once, extracts representative keyframe collage (JPEG data URL), and strips
  clean mono MP3 audio from the same file without downloading twice.
"""

import base64
import concurrent.futures
import html
import importlib.util
import io
import json
import math
import mimetypes
import os
import queue
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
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
_SAFE_SESSION_DIR = SESSION_ID if re.fullmatch(r"[A-Za-z0-9_-]{1,100}", SESSION_ID) else uuid.uuid4().hex
ROOT = Path("/content/notebooklm_facebook_bridge") / _SAFE_SESSION_DIR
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

CAPABILITIES = [
    "shutdown",
    "download:instagram",
    "download:tiktok",
    "native-callback",
    "streaming-jobs",
    "extract-frames",
]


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


def _escape_ytdlp_tmpl(value):
    return str(value or "").replace("%", "%%")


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


def _extract_drive_file_id(value):
    try:
        url = urlparse(str(value).strip())
        host = (url.hostname or "").lower()
        if url.scheme != "https" or url.username or url.password or url.port not in (None, 443):
            return ""
        if host not in ("drive.google.com", "docs.google.com", "drive.usercontent.google.com"):
            return ""
        for pat in (r"/file/d/([a-zA-Z0-9_-]{10,})", r"[?&]id=([a-zA-Z0-9_-]{10,})"):
            m = re.search(pat, str(value))
            if m:
                return m.group(1)
    except Exception:
        pass
    return ""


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


def _media_url(value):
    social = _social_url(value)
    if social:
        return social
    drive_id = _extract_drive_file_id(value)
    if drive_id:
        return "drive", drive_id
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


def _probe_media_duration(path):
    ffprobe_bin = shutil.which("ffprobe")
    if ffprobe_bin:
        res = subprocess.run(
            [ffprobe_bin, "-v", "error", "-show_entries", "format=duration", "-of", "json", str(path)],
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if res.returncode == 0:
            try:
                dur_raw = (json.loads(res.stdout or "{}").get("format") or {}).get("duration")
                val = float(dur_raw) if dur_raw is not None else 0.0
                if val > 0.0:
                    return val
            except Exception:
                pass
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return 0.0
    try:
        res = subprocess.run(
            [ffmpeg_bin, "-nostdin", "-hide_banner", "-i", str(path)],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
        )
        err_text = (res.stderr or b"").decode("utf-8", errors="replace")
        m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", err_text)
        if m:
            return int(m.group(1)) * 3600.0 + int(m.group(2)) * 60.0 + float(m.group(3))
    except Exception:
        return 0.0
    return 0.0


def _normalize_audio_for_notebooklm(path, bitrate="64k"):
    """Normalize any audio/video to clean mono MP3 (audio/mpeg).

    Avoids NotebookLM rejecting raw DASH or `-c:a copy` `.m4a` containers while
    keeping upload sizes tiny (~480 KB/min at 64k mono).
    """
    if path.suffix.lower() == ".mp3" and not _has_video_stream(path) and path.stat().st_size <= MAX_MEDIA_BYTES:
        return path
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return path
    stem = _safe_name(path.stem, "audio")
    out_mp3 = path.with_name(f"{stem}.mp3")
    if out_mp3.resolve() == path.resolve():
        out_mp3 = path.with_name(f"{stem}_norm.mp3")
    proc_mp3 = subprocess.run(
        [
            ffmpeg_bin, "-nostdin", "-y", "-i", str(path),
            "-vn", "-ac", "1", "-ar", "16000",
            "-c:a", "libmp3lame", "-b:a", bitrate,
            str(out_mp3),
        ],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=180,
    )
    if proc_mp3.returncode == 0 and out_mp3.is_file() and out_mp3.stat().st_size > 0:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
        return out_mp3

    # Fallback: clean re-encoded AAC MP4 with faststart (never raw stream-copy m4a)
    out_mp4 = path.with_name(f"{stem}_audio.mp4")
    proc_aac = subprocess.run(
        [
            ffmpeg_bin, "-nostdin", "-y", "-i", str(path),
            "-vn", "-ac", "1", "-c:a", "aac", "-b:a", bitrate,
            "-movflags", "+faststart",
            str(out_mp4),
        ],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=180,
    )
    if proc_aac.returncode == 0 and out_mp4.is_file() and out_mp4.stat().st_size > 0:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
        return out_mp4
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
    if ext == ".mp3":
        return "audio/mpeg"
    if ext in (".m4a", ".aac"):
        return "audio/mp4"
    mime = mimetypes.guess_type(path.name)[0] or ("video/mp4" if "video" in kinds else "audio/mpeg")
    if not re.match(r"^(audio|video)/", mime, flags=re.I):
        mime = "video/mp4" if "video" in kinds else "audio/mpeg"
    return mime


# ---- Representative video keyframe extraction (ported from Browser_Workbench) ----

def _norm_rgb_hist(img, bins=16):
    raw_hist = img.histogram()
    w, h = img.size
    total_px = float(max(1, w * h))
    step = 256 // bins
    out = []
    for ch in range(3):
        base = ch * 256
        for b in range(bins):
            out.append(sum(raw_hist[base + b * step: base + (b + 1) * step]) / total_px)
    return out


def _compute_sharpness(gray_img):
    from PIL import ImageStat
    try:
        import cv2  # type: ignore
        import numpy as np  # type: ignore
        arr = np.asarray(gray_img, dtype=np.float32)
        return float(cv2.Laplacian(arr, cv2.CV_32F).var())
    except Exception:
        try:
            import numpy as np  # type: ignore
            arr = np.asarray(gray_img, dtype=np.float32)
            lap = (
                arr[:-2, 1:-1] + arr[2:, 1:-1] + arr[1:-1, :-2] + arr[1:-1, 2:]
                - 4.0 * arr[1:-1, 1:-1]
            )
            return float(lap.var())
        except Exception:
            return float(ImageStat.Stat(gray_img).stddev[0] ** 2)


def _compute_frame_metrics(img_path):
    from PIL import Image, ImageFilter, ImageStat
    with Image.open(img_path) as im:
        rgb = im.convert("RGB")
        w, h = rgb.size
        u_top = int(h * 0.08)
        u_bot = max(u_top + 12, int(h * 0.54))
        upper = rgb.crop((0, u_top, w, u_bot))

        f_bot = max(u_bot + 4, int(h * 0.86))
        full = rgb.crop((0, u_top, w, f_bot))

        upper_smooth = upper.filter(ImageFilter.BoxBlur(2))
        upper_rgb_small = upper_smooth.resize((20, 12))
        gray_dhash = upper_smooth.convert("L").resize((9, 8))
        gray_sharp = upper.convert("L").resize((160, 120))

        stat = ImageStat.Stat(rgb)
        lum = sum(stat.mean) / 3.0
        std = sum(stat.stddev) / 3.0

        px = list(gray_dhash.getdata())
        dhash = 0
        for r in range(8):
            row_off = r * 9
            for c in range(8):
                if px[row_off + c] > px[row_off + c + 1]:
                    dhash |= 1 << (r * 8 + c)

        upper_hist = _norm_rgb_hist(upper.resize((48, 36)), bins=16)
        full_hist = _norm_rgb_hist(full.resize((48, 48)), bins=16)

        q_bot = max(u_bot + 2, int(h * 0.60))
        q_crop = rgb.crop((0, u_top, w, q_bot)).resize((48, 36))
        grid_hist = []
        for gy in (0, 18):
            for gx in (0, 24):
                grid_hist.extend(_norm_rgb_hist(q_crop.crop((gx, gy, gx + 24, gy + 18)), bins=8))

        return {
            "lum": lum,
            "std": std,
            "sharpness": _compute_sharpness(gray_sharp),
            "dhash": dhash,
            "upper_hist": upper_hist,
            "full_hist": full_hist,
            "grid_hist": grid_hist,
            "upper_rgb": list(upper_rgb_small.getdata()),
        }


def _dhash_dist(a, b):
    return bin(a ^ b).count("1")


def _rgb_diff(a_rgb, b_rgb):
    n = min(len(a_rgb), len(b_rgb))
    if n == 0:
        return 0.0
    total = 0.0
    for i in range(n):
        pa = a_rgb[i]
        pb = b_rgb[i]
        total += abs(pa[0] - pb[0]) + abs(pa[1] - pb[1]) + abs(pa[2] - pb[2])
    return total / float(n * 3)


def _hist_l1_dist(ha, hb):
    n_ch = max(1, len(ha) // 16)
    return sum(abs(x - y) for x, y in zip(ha, hb)) / float(n_ch)


def _grid_hist_dist(ga, gb):
    return sum(abs(x - y) for x, y in zip(ga, gb)) / 12.0


def _scene_metrics(fa, fb):
    uh = _hist_l1_dist(fa["upper_hist"], fb["upper_hist"])
    fh = _hist_l1_dist(fa["full_hist"], fb["full_hist"])
    gh = _grid_hist_dist(fa["grid_hist"], fb["grid_hist"])
    rd = _rgb_diff(fa["upper_rgb"], fb["upper_rgb"])
    hd = _dhash_dist(fa["dhash"], fb["dhash"])
    return uh, fh, gh, rd, hd


def _scene_score(fa, fb):
    uh, fh, gh, rd, _hd = _scene_metrics(fa, fb)
    return 0.42 * uh + 0.18 * fh + 0.28 * gh + 0.12 * min(1.0, rd / 64.0)


def _frames_similar(fa, fb):
    uh, fh, gh, rd, hd = _scene_metrics(fa, fb)
    score = 0.42 * uh + 0.18 * fh + 0.28 * gh + 0.12 * min(1.0, rd / 64.0)
    if score < 0.34:
        return True
    if uh < 0.28 and gh < 0.36:
        return True
    if hd <= 8 and rd <= 18.0 and uh < 0.40:
        return True
    return False


def _is_scene_cut(fa, fb):
    uh, fh, gh, rd, _hd = _scene_metrics(fa, fb)
    score = 0.42 * uh + 0.18 * fh + 0.28 * gh + 0.12 * min(1.0, rd / 64.0)
    if score >= 0.44:
        return True
    if uh >= 0.50 and gh >= 0.48:
        return True
    if rd >= 34.0 and fh >= 0.34:
        return True
    return False


def _format_ms_short(ms):
    total_sec = max(0, int(round(ms / 1000.0)))
    hours = total_sec // 3600
    mins = (total_sec % 3600) // 60
    secs = total_sec % 60
    if hours > 0:
        return f"{hours}:{mins:02d}:{secs:02d}"
    return f"{mins:02d}:{secs:02d}"


def _format_ms_badge(idx_one_based, ms):
    return f"#{idx_one_based} {_format_ms_short(ms)}"


def _format_dur_compact(ms):
    total_sec = max(1, int(round(ms / 1000.0)))
    if total_sec < 60:
        return f"{total_sec}s"
    mins = total_sec // 60
    secs = total_sec % 60
    if mins < 60:
        return f"{mins}m{secs:02d}s" if secs > 0 else f"{mins}m"
    hours = mins // 60
    rem_m = mins % 60
    return f"{hours}h{rem_m:02d}m"


def _attach_frame_time_stats(chosen, samples, rate, duration_ms):
    if not chosen:
        return chosen
    safe_dur = max(0, int(duration_ms))
    if len(chosen) == 1:
        item = dict(chosen[0])
        item["start_ms"] = 0
        item["end_ms"] = safe_dur
        item["dur_ms"] = safe_dur
        item["share_pct"] = 100
        item["is_intercut"] = False
        return [item]

    k = len(chosen)
    buckets = [[] for _ in range(k)]
    for s in samples:
        s_idx = int(s["idx"])
        best_j = min(
            range(k),
            key=lambda j: (_scene_score(s, chosen[j]), abs(s_idx - int(chosen[j]["idx"]))),
        )
        buckets[best_j].append(s_idx)

    for j in range(k):
        if not buckets[j]:
            buckets[j].append(int(chosen[j]["idx"]))
        buckets[j].sort()

    total_n = max(1, sum(len(b) for b in buckets))
    pcts = [max(1, int(round(len(b) * 100.0 / float(total_n)))) for b in buckets]
    diff = 100 - sum(pcts)
    if diff != 0:
        max_j = max(range(k), key=lambda j: (len(buckets[j]), pcts[j]))
        pcts[max_j] = max(1, pcts[max_j] + diff)

    out = []
    for j, c in enumerate(chosen):
        idxs = buckets[j]
        runs = [[idxs[0]]]
        for idx_val in idxs[1:]:
            if idx_val - runs[-1][-1] <= 2:
                runs[-1].append(idx_val)
            else:
                runs.append([idx_val])
        dominant_run = max(runs, key=len)
        non_trivial_runs = [r for r in runs if len(r) >= 2]
        is_intercut = len(non_trivial_runs) >= 2 and (len(dominant_run) / float(max(1, len(idxs)))) < 0.80
        dur_ms = int(round(safe_dur * len(idxs) / float(total_n))) if safe_dur > 0 else 0
        start_ms = max(0, min(safe_dur, int(round(dominant_run[0] * 1000.0 / max(1e-6, rate)))))
        end_ms = max(start_ms, min(safe_dur, int(round((dominant_run[-1] + 1) * 1000.0 / max(1e-6, rate)))))
        if end_ms == start_ms and safe_dur > 0:
            end_ms = min(safe_dur, start_ms + 1000)
        item = dict(c)
        item["start_ms"] = start_ms
        item["end_ms"] = end_ms
        item["dur_ms"] = dur_ms
        item["share_pct"] = pcts[j]
        item["is_intercut"] = is_intercut
        out.append(item)
    return out


def _load_badge_font(size=16):
    from PIL import ImageFont
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def _build_collage_data_url(chosen, tile_side=384, jpeg_quality=82, duration_ms=0):
    from PIL import Image, ImageDraw, ImageOps

    ar = 1.0
    try:
        with Image.open(chosen[0]["path"]) as probe_im:
            pw, ph = probe_im.size
            if pw > 0 and ph > 0:
                ar = pw / float(ph)
    except Exception:
        ar = 1.0

    # For 10..16 portrait frames (or 13..16 any orientation), 4-column grid stays balanced (4x3 / 4x4)
    max_cols = 4 if ((ar < 0.8 and len(chosen) >= 10) or len(chosen) >= 13) else 3
    cols = min(max_cols, max(1, len(chosen)))
    rows = int(math.ceil(len(chosen) / float(cols)))
    max_bytes = 2_500_000
    base_side = max(200, min(512, int(tile_side)))
    seen_sides = []
    for s in ([s for s in (base_side, 360, 320, 256, 200) if s <= base_side] or [320, 256, 200]):
        if s not in seen_sides:
            seen_sides.append(s)

    seen_qs = []
    for q in (max(50, min(92, int(jpeg_quality))), 74, 62):
        if q not in seen_qs:
            seen_qs.append(q)

    header_h = 26 if duration_ms > 0 else 0
    header_text = (
        f"{len(chosen)} {'frame' if len(chosen) == 1 else 'frames'}  |  Total {_format_ms_short(duration_ms)}"
        if duration_ms > 0
        else ""
    )

    for side in seen_sides:
        if ar < 0.8:
            tw_tile = max(160, int(round(side * 0.625)))
            th_tile = max(240, int(round(side * 1.11)))
        elif ar > 1.25:
            tw_tile = max(240, int(round(side * 1.25)))
            th_tile = max(140, int(round(side * 0.703)))
        else:
            tw_tile = side
            th_tile = side

        multi_tile = len(chosen) > 1
        gap = 6 if multi_tile else 0
        outer_pad = 4 if multi_tile else 0
        tile_bar_h = 20
        cell_h = tile_bar_h + th_tile
        sheet_w = outer_pad * 2 + cols * tw_tile + max(0, cols - 1) * gap
        sheet_h = header_h + outer_pad * 2 + rows * cell_h + max(0, rows - 1) * gap
        sheet = Image.new("RGB", (sheet_w, sheet_h), "#0b0d11" if multi_tile else "#181c22")
        draw = ImageDraw.Draw(sheet)
        bar_font = _load_badge_font(12 if tw_tile >= 190 else 11)
        max_pct = max((int(it.get("share_pct") or 0) for it in chosen), default=0)
        if header_h > 0:
            header_font = _load_badge_font(14)
            draw.rectangle([0, 0, sheet_w, header_h - 1], fill="#111113")
            draw.line([0, header_h - 1, sheet_w, header_h - 1], fill="#2c313a", width=1)
            hb = draw.textbbox((0, 0), header_text, font=header_font)
            ht = max(12, hb[3] - hb[1])
            hy = max(2, (header_h - ht) // 2 - hb[1])
            draw.text((10, hy), header_text, fill="#E4E4E7", font=header_font)
        for i, item in enumerate(chosen):
            x0 = outer_pad + (i % cols) * (tw_tile + gap)
            y_bar = header_h + outer_pad + (i // cols) * (cell_h + gap)
            y_img = y_bar + tile_bar_h
            draw.rectangle([x0, y_bar, x0 + tw_tile - 1, y_img - 1], fill="#111318")
            draw.line([x0, y_img - 1, x0 + tw_tile - 1, y_img - 1], fill="#272b34", width=1)
            with Image.open(item["path"]) as im:
                tile = ImageOps.pad(im.convert("RGB"), (tw_tile, th_tile), color="#181c22")
                sheet.paste(tile, (x0, y_img))
            if multi_tile:
                draw.rectangle(
                    [x0 - 1, y_bar - 1, x0 + tw_tile, y_img + th_tile],
                    outline="#3f4552",
                    width=1,
                )
            pct = int(item.get("share_pct") or 0)
            is_dominant = multi_tile and pct > 0 and (pct >= 50 or (pct == max_pct and pct >= 35))
            is_minor = multi_tile and 0 < pct < 15
            if item.get("is_intercut") and int(item.get("dur_ms") or 0) > 0:
                left_label = f"#{i + 1} ~{_format_dur_compact(int(item['dur_ms']))}"
            elif "start_ms" in item and "end_ms" in item:
                left_label = f"#{i + 1} {_format_ms_short(int(item['start_ms']))}-{_format_ms_short(int(item['end_ms']))}"
            else:
                left_label = _format_ms_badge(i + 1, int(item["ms"]))
            pct_label = f"({pct}%)" if pct > 0 else ""
            left_color = "#F4F4F5" if is_dominant else ("#A1A1AA" if is_minor else "#E4E4E7")
            pct_color = "#FDE047" if is_dominant else ("#94A3B8" if is_minor else "#CBD5E1")
            lb = draw.textbbox((0, 0), left_label, font=bar_font)
            lh = max(10, lb[3] - lb[1])
            ly = y_bar + max(1, (tile_bar_h - 1 - lh) // 2 - lb[1])
            draw.text((x0 + 6, ly), left_label, fill=left_color, font=bar_font)
            if pct_label:
                pb = draw.textbbox((0, 0), pct_label, font=bar_font)
                pw_txt = max(24, pb[2] - pb[0])
                ph_txt = max(10, pb[3] - pb[1])
                py = y_bar + max(1, (tile_bar_h - 1 - ph_txt) // 2 - pb[1])
                draw.text((x0 + tw_tile - 6 - pw_txt, py), pct_label, fill=pct_color, font=bar_font)
        for q in seen_qs:
            buf = io.BytesIO()
            sheet.save(buf, "JPEG", quality=q, optimize=True)
            raw = buf.getvalue()
            if len(raw) <= max_bytes or (side == seen_sides[-1] and q == seen_qs[-1]):
                b64 = base64.b64encode(raw).decode("ascii")
                return f"data:image/jpeg;base64,{b64}", cols, sheet.width, sheet.height
    raise RuntimeError("COLLAGE_ENCODE_FAILED")


def _pick_shot_representative(sh):
    n = len(sh)
    if n >= 5:
        lo = max(1, int(n * 0.15))
        hi = max(lo + 1, min(n - 1, int(math.ceil(n * 0.85))))
        pool = sh[lo:hi]
    elif n >= 3:
        pool = sh[1:-1]
    else:
        pool = sh
    return max(pool, key=lambda x: (x["sharpness"] * (0.85 if x["idx"] == 0 else 1.0), x["std"]))


def _backfill_to_min_frames(selected, pool, floor):
    if len(selected) >= floor:
        return sorted(selected, key=lambda x: x["ms"])
    chosen = list(selected)
    chosen_idxs = {int(c["idx"]) for c in chosen}
    rem = [g for g in pool if int(g["idx"]) not in chosen_idxs]
    while len(chosen) < floor and rem:
        def _fill_key(cand):
            min_gap_ms = min(abs(int(cand["ms"]) - int(s["ms"])) for s in chosen) if chosen else 0
            min_visual = min(_scene_score(cand, s) for s in chosen) if chosen else 1.0
            return (min_gap_ms // 250, round(min_visual, 3), float(cand["sharpness"]))
        best = max(rem, key=_fill_key)
        chosen.append(best)
        rem.remove(best)
    return sorted(chosen, key=lambda x: x["ms"])


def _select_representative_frames(frame_paths, rate, duration_ms, max_frames, min_frames=1):
    samples = []
    for idx, fpath in enumerate(frame_paths):
        ms = min(max(0, round(idx * 1000.0 / rate)), max(0, duration_ms))
        metrics = _compute_frame_metrics(fpath)
        samples.append({"idx": idx, "ms": ms, "path": fpath, **metrics})
    if not samples:
        raise RuntimeError("NO_READABLE_FRAMES: 视频无可读画面")

    non_extreme = [
        s for s in samples
        if not (s["lum"] < 14.0 or (s["lum"] < 22.0 and s["std"] < 10.0))
        and not (s["lum"] > 242.0 or (s["lum"] > 232.0 and s["std"] < 10.0))
    ]
    candidates = non_extreme if non_extreme else samples

    sharp_vals = sorted(s["sharpness"] for s in candidates)
    median_sharp = sharp_vals[len(sharp_vals) // 2]
    sharp_floor = max(15.0, min(60.0, median_sharp * 0.15))
    sharp_ok = [s for s in candidates if s["sharpness"] >= sharp_floor]
    good = sharp_ok if sharp_ok else candidates

    shots = [[good[0]]]
    for s in good[1:]:
        prev = shots[-1][-1]
        if _is_scene_cut(s, prev) and not _frames_similar(s, prev):
            shots.append([s])
        else:
            shots[-1].append(s)

    filtered_shots = []
    has_stable = any(len(sh) >= 2 for sh in shots)
    if has_stable and len(shots) >= 2:
        for i, sh in enumerate(shots):
            if len(sh) >= 2:
                filtered_shots.append(sh)
                continue
            left_stable = next((shots[j] for j in range(i - 1, -1, -1) if len(shots[j]) >= 2), None)
            right_stable = next((shots[j] for j in range(i + 1, len(shots)) if len(shots[j]) >= 2), None)
            if left_stable is not None and right_stable is not None:
                continue
            adj = left_stable if left_stable is not None else right_stable
            if adj is not None and _scene_score(sh[0], _pick_shot_representative(adj)) >= 0.62:
                filtered_shots.append(sh)
    else:
        filtered_shots = shots

    if not filtered_shots:
        filtered_shots = shots

    shot_reps = [_pick_shot_representative(sh) for sh in filtered_shots]

    unique_reps = []
    for rep in shot_reps:
        dup_idx = next((i for i, u in enumerate(unique_reps) if _frames_similar(rep, u)), None)
        if dup_idx is None:
            unique_reps.append(rep)
        elif rep["sharpness"] * (0.85 if rep["idx"] == 0 else 1.0) > unique_reps[dup_idx]["sharpness"] * (0.85 if unique_reps[dup_idx]["idx"] == 0 else 1.0):
            unique_reps[dup_idx] = rep

    limit = max(1, min(16, int(max_frames)))
    floor = max(1, min(limit, int(min_frames)))
    if len(unique_reps) <= 1:
        best_single = _pick_shot_representative(good) if len(good) >= 5 else max(
            good, key=lambda x: (x["sharpness"] * (0.85 if x["idx"] == 0 else 1.0), x["std"])
        )
        return _attach_frame_time_stats(_backfill_to_min_frames([best_single], good, floor), samples, rate, duration_ms)

    if len(unique_reps) <= limit:
        return _attach_frame_time_stats(_backfill_to_min_frames(sorted(unique_reps, key=lambda x: x["ms"]), good, floor), samples, rate, duration_ms)

    first = max(unique_reps, key=lambda x: (x["sharpness"], x["std"]))
    selected = [first]
    pool_rem = [x for x in unique_reps if x is not first]
    while len(selected) < limit and pool_rem:
        best_next = max(pool_rem, key=lambda c: (min(_scene_score(c, g) for g in selected), c["sharpness"]))
        if min(_scene_score(best_next, g) for g in selected) < 0.34 and len(selected) >= floor:
            break
        selected.append(best_next)
        pool_rem.remove(best_next)
    return _attach_frame_time_stats(_backfill_to_min_frames(selected, good, floor), samples, rate, duration_ms)


def extract_video_frames_local(video_path, max_frames=12, max_duration_sec=1800, tile_side=384, jpeg_quality=82, work_dir=None, min_frames=1):
    path_obj = Path(video_path)
    if not _has_video_stream(path_obj):
        return {"ok": True, "mediaKind": "non_video", "reason": "NO_VIDEO_STREAM"}
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        raise RuntimeError("FFMPEG_MISSING: 运行环境缺少 ffmpeg")
    dur = _probe_media_duration(path_obj)
    if dur <= 0.0:
        raise RuntimeError("DURATION_UNKNOWN: 无法读取视频时长")
    if max_duration_sec > 0 and dur > float(max_duration_sec):
        raise RuntimeError(f"VIDEO_TOO_LONG: 视频时长 ({int(dur)}s) 超过上限 ({int(max_duration_sec)}s)")
    duration_ms = max(1, int(round(dur * 1000.0)))
    rate = min(4.0, max(2.0, 6.0 / max(0.3, dur))) if dur < 2.0 else min(2.0, max(0.05, 180.0 / dur))
    base_dir = str(work_dir or path_obj.parent)
    os.makedirs(base_dir, exist_ok=True)
    frames_dir = tempfile.mkdtemp(prefix="vfr_img_", dir=base_dir)
    try:
        out_pattern = os.path.join(frames_dir, "f_%04d.jpg")
        proc = subprocess.run(
            [
                ffmpeg_bin, "-nostdin", "-hide_banner", "-loglevel", "error",
                "-i", str(path_obj), "-an",
                "-vf", f"fps={rate:.6f},scale=640:640:force_original_aspect_ratio=decrease",
                "-frames:v", "240", "-q:v", "3", out_pattern,
            ],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=240,
        )
        if proc.returncode != 0:
            err = (proc.stderr or b"").decode("utf-8", errors="replace")[-300:]
            raise RuntimeError(f"FFMPEG_EXTRACT_FAILED: {err}")
        frame_paths = sorted(
            os.path.join(frames_dir, name)
            for name in os.listdir(frames_dir)
            if name.endswith(".jpg") and os.path.isfile(os.path.join(frames_dir, name))
        )
        chosen = _select_representative_frames(frame_paths, rate, duration_ms, max_frames, min_frames=min_frames)
        data_url, cols, width, height = _build_collage_data_url(
            chosen, tile_side, jpeg_quality, duration_ms=duration_ms
        )
        return {
            "ok": True,
            "mediaKind": "video",
            "cols": cols,
            "ms": [int(c["ms"]) for c in chosen],
            "frameCount": len(chosen),
            "durationMs": duration_ms,
            "width": width,
            "height": height,
            "collageDataUrl": data_url,
        }
    finally:
        shutil.rmtree(frames_dir, ignore_errors=True)


class _GoogleOnlyRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not _is_google_upload_url(newurl):
            raise urllib.error.HTTPError(req.full_url, code, "Redirect to untrusted host blocked", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _download_drive_file(drive_id, task_dir, post_id):
    dl_url = f"https://drive.usercontent.google.com/download?id={drive_id}&export=download&confirm=t"
    req = urllib.request.Request(dl_url, headers={"User-Agent": "Mozilla/5.0"})
    opener = urllib.request.build_opener(_GoogleOnlyRedirectHandler())
    with opener.open(req, timeout=120) as resp:
        ctype = str(resp.headers.get("Content-Type", "")).lower()
        if "text/html" in ctype:
            raise RuntimeError("DRIVE_AUTH_OR_CONFIRM: Google Drive 返回 HTML 页面，文件可能未公开")
        ext = ".mp4"
        if "mpeg" in ctype or "mp3" in ctype:
            ext = ".mp3"
        elif "webm" in ctype:
            ext = ".webm"
        elif "quicktime" in ctype:
            ext = ".mov"
        elif "ogg" in ctype:
            ext = ".ogg"
        elif "audio" in ctype and "mp4" in ctype:
            ext = ".m4a"
        target_path = task_dir / f"{_safe_name(post_id, f'drive_{drive_id}')}{ext}"
        written = 0
        with target_path.open("wb") as fp:
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                written += len(chunk)
                if written > 500 * 1024 * 1024:
                    raise RuntimeError("媒体超过 500 MB 原始上限")
                fp.write(chunk)
    if written <= 0:
        raise RuntimeError("下载的 Drive 文件为空")
    return target_path


def _download(task, task_dir, on_progress=None, extract_frames=False, max_frames=12):
    media = _media_url(task["url"])
    if not media:
        raise RuntimeError("不支持的视频链接")
    platform, target = media
    post_id = _safe_name(task.get("postId"), f"video_{uuid.uuid4().hex[:12]}")
    info = None

    if platform == "drive":
        path = _download_drive_file(target, task_dir, post_id)
    else:
        _start_ytdlp_init_once()
        if not _ytdlp_ready_event.wait(timeout=90):
            raise RuntimeError("yt-dlp 初始化超时，请稍后重试")
        if _ytdlp_error:
            raise RuntimeError(f"yt-dlp 安装失败：{_ytdlp_error}")
        # Portrait-aware compact selector (matches Browser_Workbench) + audio track for single-download transcribe+frames
        fmt = (
            "bv[width<=480][height<=960]+ba/bv[height<=480][width<=960]+ba/"
            "bv[width<=540]+ba/bv[height<=540]+ba/"
            "b[width<=480][height<=960]/b[height<=480][width<=960]/"
            "b[width<=540]/b[height<=540]/"
            "bv[width<=720]+ba/bv[height<=720]+ba/b[width<=720]/b[height<=720]/best"
            if extract_frames
            else "bestaudio/best[height<=480]/best"
        )
        options = {
            "outtmpl": str(task_dir / f"{_escape_ytdlp_tmpl(post_id)}.%(ext)s"),
            "format": fmt,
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
        if extract_frames:
            options["merge_output_format"] = "mp4"
        info = _run_download_worker(task, options, target, on_progress=on_progress)
        path = _find_media_file(task_dir)
        if not path:
            raise RuntimeError("下载完成但没有找到媒体文件")

    frame_info = None
    if extract_frames:
        try:
            frame_info = extract_video_frames_local(path, max_frames=max_frames, work_dir=task_dir)
        except Exception as frame_exc:
            frame_info = {"ok": False, "error": _clean(frame_exc)}

    _probe_media(path)
    path = _normalize_audio_for_notebooklm(path, bitrate="64k")
    if path.stat().st_size > MAX_MEDIA_BYTES:
        path = _normalize_audio_for_notebooklm(path, bitrate="48k")
    if not 0 < path.stat().st_size <= MAX_MEDIA_BYTES:
        raise RuntimeError(f"媒体超过 {MAX_MEDIA_BYTES // (1024 * 1024)} MB 上限")

    discovered_id = _safe_name((info or {}).get("id"), "")
    if task.get("autoId") and discovered_id:
        named_path = path.with_name(discovered_id + path.suffix)
        if named_path != path:
            path.rename(named_path)
            path = named_path
    mime = _probe_media(path)
    return path, mime, frame_info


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
        path, mime_type, _frame_info = _download(task, task_dir)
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
        "capabilities": list(CAPABILITIES),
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


def _run_prepare_download_job(job_id, task, extract_frames=False, max_frames=12):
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

        path, mime_type, frame_info = _download(
            task,
            task_dir,
            on_progress=on_prog,
            extract_frames=extract_frames,
            max_frames=max_frames,
        )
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
        result_obj = {
            "preparedId": prepared_id,
            "fileName": path.name,
            "mimeType": mime_type,
            "size": size,
        }
        if frame_info is not None:
            result_obj["frames"] = frame_info
        with _jobs_lock:
            _jobs[job_id]["status"] = "done"
            _jobs[job_id]["durationMs"] = round((time.monotonic() - t0) * 1000.0, 2)
            _jobs[job_id]["result"] = result_obj
    except Exception as exc:
        with _jobs_lock:
            _jobs[job_id]["status"] = "error"
            _jobs[job_id]["error"] = _clean(exc)
            _jobs[job_id]["durationMs"] = round((time.monotonic() - t0) * 1000.0, 2)
    finally:
        if not keep_dir:
            shutil.rmtree(task_dir, ignore_errors=True)


def _run_extract_frames_only_job(job_id, task, max_frames=12):
    t0 = time.monotonic()
    with _jobs_lock:
        _jobs[job_id]["status"] = "running"
    task_dir = ROOT / f"frames_{_safe_name(task['taskId'], job_id)}_{uuid.uuid4().hex[:8]}"
    task_dir.mkdir(parents=True, exist_ok=False)
    try:
        media = _media_url(task["url"])
        if not media:
            raise RuntimeError("不支持的视频链接")
        platform, target = media
        post_id = _safe_name(task.get("postId"), f"video_{uuid.uuid4().hex[:12]}")
        if platform == "drive":
            path = _download_drive_file(target, task_dir, post_id)
        else:
            _start_ytdlp_init_once()
            if not _ytdlp_ready_event.wait(timeout=90):
                raise RuntimeError("yt-dlp 初始化超时，请稍后重试")
            if _ytdlp_error:
                raise RuntimeError(f"yt-dlp 安装失败：{_ytdlp_error}")
            compact_fmt = (
                "bv[width<=480][height<=960]/bv[height<=480][width<=960]/"
                "bv[width<=540]/bv[height<=540]/"
                "b[width<=480][height<=960]/b[height<=480][width<=960]/"
                "b[width<=540]/b[height<=540]/"
                "bv[width<=720]/bv[height<=720]/b[width<=720]/b[height<=720]/best"
            )
            options = {
                "outtmpl": str(task_dir / f"{_escape_ytdlp_tmpl(post_id)}.%(ext)s"),
                "format": compact_fmt,
                "noplaylist": True,
                "nopart": True,
                "quiet": True,
                "no_warnings": True,
                "retries": 2,
                "fragment_retries": 2,
                "extractor_retries": 2,
                "socket_timeout": 25,
                "concurrent_fragment_downloads": 4,
                "max_filesize": MAX_MEDIA_BYTES,
            }
            _run_download_worker(task, options, target)
            path = _find_media_file(task_dir)
            if not path:
                raise RuntimeError("下载完成但没有找到视频文件")
        frames = extract_video_frames_local(path, max_frames=max_frames, work_dir=task_dir)
        with _jobs_lock:
            _jobs[job_id]["status"] = "done"
            _jobs[job_id]["durationMs"] = round((time.monotonic() - t0) * 1000.0, 2)
            _jobs[job_id]["result"] = frames
    except Exception as exc:
        with _jobs_lock:
            _jobs[job_id]["status"] = "error"
            _jobs[job_id]["error"] = _clean(exc)
            _jobs[job_id]["durationMs"] = round((time.monotonic() - t0) * 1000.0, 2)
    finally:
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
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", task_id) or not _media_url(url):
        raise ValueError("Invalid media task payload")
    clean_task = {
        "taskId": task_id,
        "postId": _safe_name(payload.get("postId"), task_id),
        "url": url,
        "autoId": bool(payload.get("autoId")),
    }
    extract_frames = bool(payload.get("extractFrames"))
    max_frames = max(1, min(16, int(payload.get("maxFrames") or 12)))
    job_id = secrets.token_urlsafe(10)
    with _jobs_lock:
        _jobs[job_id] = {
            "jobId": job_id,
            "action": "prepare_download",
            "status": "pending",
            "created_at": time.time(),
        }
    _download_executor.submit(_run_prepare_download_job, job_id, clean_task, extract_frames, max_frames)
    return {"ok": True, "jobId": job_id, "status": "pending"}


def extract_video_frames(payload, token):
    _authorized(token)
    _prune_streaming_state()
    _cancelled.clear()
    task_id = str(payload.get("taskId") or "").strip()
    url = str(payload.get("url") or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", task_id) or not _media_url(url):
        raise ValueError("Invalid media task payload")
    clean_task = {
        "taskId": task_id,
        "postId": _safe_name(payload.get("postId"), task_id),
        "url": url,
    }
    max_frames = max(1, min(16, int(payload.get("maxFrames") or 12)))
    job_id = secrets.token_urlsafe(10)
    with _jobs_lock:
        _jobs[job_id] = {
            "jobId": job_id,
            "action": "extract_video_frames",
            "status": "pending",
            "created_at": time.time(),
        }
    _download_executor.submit(_run_extract_frames_only_job, job_id, clean_task, max_frames)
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
        _unassign_error = _clean(f"{type(exc).__name__}: {exc}")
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
        if op_name == "extract_video_frames":
            return _json_reply(extract_video_frames(payload, token))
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
        }, ensure_ascii=True, separators=(",", ":")).replace("<", "\\u003c")
        display(Javascript(
            "try{var _t='https://colab.research.google.com';"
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
    control_event = {
        "event_id": uuid.uuid4().hex,
        "type": "control",
        "protocol": PROTOCOL,
        "session_id": SESSION_ID,
        "base_url": base_url,
        "token": TOKEN,
        "capabilities": list(CAPABILITIES),
    }

    safe_session_html = html.escape(SESSION_ID, quote=True)
    session_js = json.dumps(SESSION_ID, ensure_ascii=True).replace("<", "\\u003c")
    token_js = json.dumps(TOKEN, ensure_ascii=True).replace("<", "\\u003c")
    control_event_js = json.dumps(control_event, ensure_ascii=True, separators=(",", ":")).replace("<", "\\u003c")

    bridge_html = f"""
<div id="nlm-colab-rpc-status" style="font:12px monospace;padding:8px 10px;border:1px solid #4338ca;border-radius:6px;background:#eef2ff;color:#1e1b4b;">
  NotebookLM Colab 原生回调通道已就绪 (session={safe_session_html})
</div>
<script>
(() => {{
  const SESSION_ID = {session_js};
  const BRIDGE_TOKEN = {token_js};
  const CHANNEL = "nlm-colab-rpc";
  const COLAB_ORIGIN = "https://colab.research.google.com";
  const CONTROL_EVENT = {control_event_js};

  function postToHost(msg) {{
    try {{
      if (window.parent) window.parent.postMessage(msg, COLAB_ORIGIN);
    }} catch (_) {{}}
    try {{
      if (window.top && window.top !== window.parent) window.top.postMessage(msg, COLAB_ORIGIN);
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
    if (ev.origin !== COLAB_ORIGIN) return;
    const d = ev.data;
    if (!d || d.channel !== CHANNEL || d.type !== "rpc") return;
    if (d.sessionId !== SESSION_ID || d.bridgeToken !== BRIDGE_TOKEN) return;
    if (d.fnName !== "nlm_rpc") return;
    const t0 = performance.now();
    try {{
      const invokeFn = window.google && window.google.colab && window.google.colab.kernel && window.google.colab.kernel.invokeFunction;
      if (typeof invokeFn !== "function") {{
        throw new Error("COLAB_KERNEL_INVOKE_MISSING");
      }}
      const res = await invokeFn("nlm_rpc", Array.isArray(d.args) ? d.args : [], {{}});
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
      }}, COLAB_ORIGIN);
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
      }}, COLAB_ORIGIN);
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
