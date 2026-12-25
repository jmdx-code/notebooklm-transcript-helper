"""Offline tests: load pure bridge functions without starting Colab or installing packages."""
import ast
import json
import mimetypes
from pathlib import Path
import re
import tempfile
import types
import unittest
import io
import queue
import threading
from unittest.mock import Mock, patch
import urllib.error
import urllib.request
from urllib.parse import urlparse

source = Path(__file__).resolve().parents[1] / "colab/facebook_notebooklm_bridge.py"
tree = ast.parse(source.read_text(encoding="utf-8"))
names = {"_safe_name", "_escape_ytdlp_tmpl", "_is_facebook_url", "_is_google_upload_url", "_social_url", "_extract_drive_file_id", "_media_url", "_find_media_file", "_probe_media", "_normalize_audio_for_notebooklm", "_run_download_worker", "_GoogleOnlyRedirectHandler"}
scope = dict(urlparse=urlparse, re=re, json=json, mimetypes=mimetypes, Path=Path, urllib=types.SimpleNamespace(request=urllib.request, error=urllib.error))
exec(compile(ast.Module(body=[n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.ClassDef)) and n.name in names], type_ignores=[]), str(source), "exec"), scope)

class BridgeTests(unittest.TestCase):
    def test_google_upload_urls(self):
        for value in ["https://notebooklm.google.com/upload/_/?upload_id=test", "https://upload.googleusercontent.com/path"]:
            self.assertTrue(scope['_is_google_upload_url'](value))
        for value in ["http://notebooklm.google.com/upload", "https://user:pass@google.com/upload", "https://google.com:8080/upload", "https://google.com.evil.test/upload", "https://127.0.0.1/upload"]:
            self.assertFalse(scope['_is_google_upload_url'](value))
    def setUp(self):
        self.signal_patch = patch('signal.SIGKILL', 9, create=True)
        self.signal_patch.start()
        self.addCleanup(self.signal_patch.stop)
    def worker_scope(self, output, cancelled=False, clock=None):
        process = Mock(pid=12345, stdin=Mock(), stdout=io.StringIO(output))
        process.wait.return_value = 0
        events = []
        scope.update(subprocess=types.SimpleNamespace(Popen=Mock(return_value=process), PIPE=-1, DEVNULL=-3),
            sys=types.SimpleNamespace(executable="python"), DOWNLOAD_WORKER="worker", queue=queue,
            threading=threading, time=types.SimpleNamespace(monotonic=clock or (lambda: 0)),
            MAX_MEDIA_BYTES=200*1024*1024, DOWNLOAD_TIMEOUT=1200, DOWNLOAD_IDLE_TIMEOUT=90,
            _cancelled=types.SimpleNamespace(is_set=lambda:cancelled),
            _emit=lambda *a, **kw:events.append(kw), os=types.SimpleNamespace(killpg=Mock()))
        return process, events
    def test_worker_progress_and_result(self):
        process, events = self.worker_scope('NLM_PROGRESS:{"bytes":1024,"total":2048,"speed":512,"file":"a"}\nNLM_RESULT:{"id":"123"}\n')
        self.assertEqual(scope['_run_download_worker']({'taskId':'task'}, {}, 'url'), {'id':'123'})
        self.assertEqual(events[0]['downloaded_bytes'], 1024)
        scope['os'].killpg.assert_called_once()
    def test_worker_cancel_kills_process(self):
        self.worker_scope('', cancelled=True)
        with self.assertRaisesRegex(RuntimeError, '下载已暂停'):
            scope['_run_download_worker']({'taskId':'task'}, {}, 'url')
        scope['os'].killpg.assert_called_once()
    def test_worker_idle_timeout(self):
        clock=iter([0, 1, 92])
        self.worker_scope('NLM_PROGRESS:{"bytes":1,"total":2,"speed":1,"file":"a"}\n', clock=lambda:next(clock))
        with self.assertRaisesRegex(RuntimeError, '90 秒'):
            scope['_run_download_worker']({'taskId':'task'}, {}, 'url')
        scope['os'].killpg.assert_called_once()
    def test_worker_total_timeout(self):
        clock=iter([0, 1201])
        self.worker_scope('', clock=lambda:next(clock))
        with self.assertRaisesRegex(RuntimeError, '20 分钟'):
            scope['_run_download_worker']({'taskId':'task'}, {}, 'url')
    def test_worker_script_compiles(self):
        worker = source.with_name('media_download_worker.py').read_text(encoding='utf-8')
        compile(worker, 'download-worker', 'exec')
    def test_parsing_does_not_trigger_download_idle_timeout(self):
        clock=iter([0, 91, 92])
        self.worker_scope('NLM_RESULT:{"id":"test"}\n', clock=lambda:next(clock))
        self.assertEqual(scope['_run_download_worker']({'taskId':'task'}, {}, 'url'), {'id':'test'})
    def test_urls(self):
        for url, platform in [("https://instagram.com/reel/abc/?igsh=x", "instagram"), ("https://vt.tiktok.com/abc/", "tiktok"), ("https://www.tiktok.com/@user/video/123", "tiktok"), ("https://fb.com/reel/123", "facebook")]:
            self.assertEqual(scope["_social_url"](url)[0], platform)
        for url in ["https://instagram.com.evil.test/p/a", "http://instagram.com/p/a", "https://user@instagram.com/p/a", "https://vt.tiktok.com/a/b", "https://tiktok.com/@user", "https://instagram.com:8080/p/a"]:
            self.assertIsNone(scope["_social_url"](url))
    def test_unique_final_file(self):
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root)
            for name in ["clip.f123.mp4", "clip.mp4.part", "meta.json"]: (folder/name).touch()
            self.assertIsNone(scope["_find_media_file"](folder))
            (folder/"clip.mp4").touch()
            self.assertEqual(scope["_find_media_file"](folder).name, "clip.mp4")
            (folder/"other.mp4").touch()
            with self.assertRaises(RuntimeError): scope["_find_media_file"](folder)
    def test_audio_required(self):
        scope["subprocess"] = types.SimpleNamespace(run=lambda *a, **kw: types.SimpleNamespace(returncode=0, stdout=json.dumps({"streams":[{"codec_type":"video"}]})))
        with self.assertRaisesRegex(RuntimeError, "没有音轨"): scope["_probe_media"](Path("clip.mp4"))
        scope["subprocess"] = types.SimpleNamespace(run=lambda *a, **kw: types.SimpleNamespace(returncode=0, stdout=json.dumps({"streams":[{"codec_type":"audio"},{"codec_type":"video"}]})))
        self.assertEqual(scope["_probe_media"](Path("clip.mp4")), "video/mp4")
        self.assertEqual(scope["_probe_media"](Path("clip.m4a")), "audio/mp4")

    def test_drive_and_media_urls(self):
        self.assertEqual(scope["_extract_drive_file_id"]("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view"), "1AbCdEfGhIjKlMnOpQr")
        self.assertEqual(scope["_media_url"]("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view"), ("drive", "1AbCdEfGhIjKlMnOpQr"))
        self.assertEqual(scope["_media_url"]("https://fb.com/reel/123")[0], "facebook")
        self.assertIsNone(scope["_media_url"]("https://evil.example.com/file/d/1234567890"))

    def test_normalize_audio_converts_m4a_to_clean_mp3(self):
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root)
            src = folder / "clip.m4a"
            src.write_bytes(b"fake-m4a-data")
            def fake_run(cmd, **kw):
                out_path = Path(cmd[-1])
                out_path.write_bytes(b"ID3-fake-mp3-audio-bytes")
                return types.SimpleNamespace(returncode=0, stdout="", stderr="")
            scope["subprocess"] = types.SimpleNamespace(run=fake_run, DEVNULL=-3, PIPE=-1)
            scope["shutil"] = types.SimpleNamespace(which=lambda name: "/usr/bin/ffmpeg")
            normalized = scope["_normalize_audio_for_notebooklm"](src)
            self.assertEqual(normalized.suffix, ".mp3")
            self.assertFalse(src.exists(), "original m4a should be unlinked after mp3 normalization")

    def test_bridge_script_compiles_without_gradio(self):
        text = source.read_text(encoding="utf-8")
        compile(text, "facebook_notebooklm_bridge.py", "exec")
        self.assertNotIn("import gradio", text)
        self.assertNotIn("localtunnel", text)
        self.assertIn("register_callback(\"nlm_rpc\"", text)
        self.assertIn("native-callback://colab/", text)
        self.assertIn("streaming-jobs", text)
        self.assertIn("extract-frames", text)
        self.assertIn("def prepare_download(", text)
        self.assertIn("def upload_prepared(", text)
        self.assertIn("def extract_video_frames(", text)
        self.assertIn("def _attach_frame_time_stats(", text)
        self.assertIn("tile_bar_h = 20", text)
        self.assertIn("max_bytes = 2_500_000", text)
        self.assertIn("scale=640:640:force_original_aspect_ratio=decrease", text)
        self.assertIn("bv[width<=480][height<=960]+ba", text)
        self.assertIn("def poll_job(", text)
        self.assertIn("def discard_prepared(", text)

    def test_escape_ytdlp_tmpl_prevents_percent_expansion(self):
        self.assertEqual(scope["_escape_ytdlp_tmpl"]("clip_100%_%(title)s"), "clip_100%%_%%(title)s")
        self.assertEqual(scope["_escape_ytdlp_tmpl"]("normal_id"), "normal_id")

    def test_google_only_redirect_handler_blocks_untrusted_hosts(self):
        handler = scope["_GoogleOnlyRedirectHandler"]()
        req = urllib.request.Request("https://drive.usercontent.google.com/download?id=1234567890")
        with self.assertRaises(urllib.error.HTTPError):
            handler.redirect_request(req, None, 302, "Found", {}, "https://evil.example.com/steal")
        with self.assertRaises(urllib.error.HTTPError):
            handler.redirect_request(req, None, 302, "Found", {}, "http://drive.usercontent.google.com/downgrade")
        redirected = handler.redirect_request(req, None, 302, "Found", {}, "https://doc-00-aa-docs.googleusercontent.com/docs/securesc/abc")
        self.assertIsNotNone(redirected)

if __name__ == "__main__": unittest.main()
