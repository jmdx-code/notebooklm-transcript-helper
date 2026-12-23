"""Isolated media download process. Input/output are small JSON control records."""
import json
import shutil
import sys
import time


def run(payload, downloader_type):
    last = 0

    def progress(p):
        nonlocal last
        downloaded = int(p.get("downloaded_bytes") or 0)
        total = int(p.get("total_bytes") or p.get("total_bytes_estimate") or 0)
        if max(downloaded, total) > payload["limit"]:
            raise RuntimeError("媒体超过大小上限")
        now = time.monotonic()
        if now - last >= 1.5 or p.get("status") == "finished":
            last = now
            print(
                "NLM_PROGRESS:"
                + json.dumps(
                    {
                        "bytes": downloaded,
                        "total": total,
                        "speed": p.get("speed") or 0,
                        "file": p.get("filename"),
                        "finished": p.get("status") == "finished",
                    }
                ),
                flush=True,
            )

    options = dict(payload["options"], progress_hooks=[progress])
    if "js_runtimes" not in options:
        deno_bin = shutil.which("deno")
        node_bin = shutil.which("node")
        if deno_bin:
            options["js_runtimes"] = {"deno": {"path": deno_bin}}
        elif node_bin:
            options["js_runtimes"] = {"node": {"path": node_bin}}

    with downloader_type(options) as downloader:
        info = downloader.extract_info(payload["url"], download=False)
        if not info or info.get("_type") in ("playlist", "multi_video") or "entries" in info:
            raise RuntimeError("暂不支持多视频合集或图片帖，请提供单视频链接")
        if info.get("is_live"):
            raise RuntimeError("暂不支持正在进行的直播流")
        print('NLM_PHASE:"downloading"', flush=True)
        info = downloader.process_ie_result(info, download=True)
    return {"id": (info or {}).get("id")}


if __name__ == "__main__":
    from yt_dlp import YoutubeDL
    try:
        print("NLM_RESULT:" + json.dumps(run(json.loads(sys.stdin.readline()), YoutubeDL)), flush=True)
    except Exception as error:
        print("NLM_ERROR:" + json.dumps(str(error)), flush=True)
        sys.exit(1)
