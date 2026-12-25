import bridgePython from "../../../colab/facebook_notebooklm_bridge.py?raw";
import downloadWorkerPython from "../../../colab/media_download_worker.py?raw";
import { buildColabBootstrapSource } from "@/lib/colabBootstrap";

const runtimeChannel = "nlm-transcript-background";
const hostChannel = "nlm-colab-host-bridge";
const colabOrigin = "https://colab.research.google.com";
const hostBridgeToken = crypto.randomUUID();

const params = new URLSearchParams(window.location.search);
const sessionId = params.get("nlm_session") || "";
const active = /^[A-Za-z0-9_-]{12,100}$/u.test(sessionId);
const contentStartedAt = Date.now();

let runtimeState: "starting" | "ready" | "failed" = "starting";
let lastControlEvent: Record<string, unknown> | null = null;
let bridgeToken = "";
let syntheticFailureSent = false;

const pendingMainRequests = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: number }
>();

window.addEventListener("message", (evt: MessageEvent<unknown>) => {
  if (evt.source !== window || evt.origin !== colabOrigin) return;
  const data = evt.data as Record<string, unknown> | null;
  if (!data || data.channel !== hostChannel || data.direction !== "to-isolated" || data.hostToken !== hostBridgeToken) return;
  const requestId = String(data.requestId || "");
  const entry = pendingMainRequests.get(requestId);
  if (!entry) return;
  window.clearTimeout(entry.timer);
  pendingMainRequests.delete(requestId);
  if (data.ok) {
    entry.resolve(data.result);
  } else {
    const err = new Error(String(data.error || "Colab 主世界调用失败。"));
    if (typeof data.code === "string") err.code = data.code;
    entry.reject(err);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.channel === "nlm-colab-runtime-query") {
    sendResponse({
      sessionId,
      event: lastControlEvent,
      state: runtimeState,
      startedAt: contentStartedAt
    });
    return;
  }

  if (message?.channel === "nlm-colab-rpc-tab") {
    handleTabRpcMessage(message)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) =>
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        })
      );
    return true;
  }

  if (message?.channel === "nlm-colab-frame-status") {
    const event = message.event;
    if (event?.type === "control" && event.session_id === sessionId) {
      lastControlEvent = event;
      runtimeState = "ready";
      updateBadge("原生回调通道已就绪，可返回 NotebookLM", "ready");
    }
    if (event?.type === "fatal") {
      runtimeState = "failed";
      updateBadge(`启动失败：${String(event.message || "未知错误")}`, "error");
    }
  }
});

if (active) {
  bridgeToken = `${crypto.randomUUID().replace(/-/gu, "")}${crypto.randomUUID().replace(/-/gu, "")}`;
  installStatusBadge();
  void startNativeBootstrap();
}

function callMainBridge(action: string, bridgeParams: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  const requestId = `host_${crypto.randomUUID()}`;
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pendingMainRequests.delete(requestId);
      reject(new Error(`Colab 页面桥超时（${action}）`));
    }, timeoutMs);
    pendingMainRequests.set(requestId, { resolve, reject, timer });
    window.postMessage(
      {
        channel: hostChannel,
        direction: "to-main",
        hostToken: hostBridgeToken,
        requestId,
        action,
        params: bridgeParams
      },
      colabOrigin
    );
  });
}

async function waitForMainBridge(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await callMainBridge("ping", {}, 1_500);
      return;
    } catch {
      await delay(200);
    }
  }
  throw new Error("Colab 页面桥未加载，请刷新 Colab 标签页后重试。");
}

async function startNativeBootstrap(): Promise<void> {
  try {
    updateBadge("正在准备快速启动脚本…");
    const bootstrap = await buildBootstrapCode(bridgeToken);
    await waitForMainBridge(15_000);
    updateBadge("正在注入并启动 Colab 运行时…");

    const bootResult = (await callMainBridge(
      "bootstrap",
      {
        sessionId,
        bridgeToken,
        code: bootstrap.code,
        marker: bootstrap.marker,
        editorTimeoutMs: 40_000,
        readyTimeoutMs: 90_000
      },
      145_000
    )) as {
      ok?: boolean;
      totalColdStartMs?: number;
      controlEvent?: Record<string, unknown> | null;
      health?: Record<string, unknown>;
    };

    const controlEvent: Record<string, unknown> =
      bootResult?.controlEvent && typeof bootResult.controlEvent === "object"
        ? bootResult.controlEvent
        : {
            event_id: `ctrl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            type: "control",
            protocol: 1,
            session_id: sessionId,
            base_url: `native-callback://colab/${sessionId}`,
            token: bridgeToken,
            capabilities: ["shutdown", "download:instagram", "download:tiktok", "native-callback", "streaming-jobs", "extract-frames"]
          };

    lastControlEvent = controlEvent;
    runtimeState = "ready";
    const coldSec = bootResult?.totalColdStartMs ? `（${(bootResult.totalColdStartMs / 1000).toFixed(1)}s）` : "";
    updateBadge(`原生回调通道已就绪${coldSec}，可返回 NotebookLM`, "ready");
    await sendBackground("relayColabEvent", { targetTabId: null, sessionId, event: controlEvent });
  } catch (error) {
    const code = error instanceof Error && error.code ? error.code : "COLAB_START_FAILED";
    const message = error instanceof Error ? error.message : String(error);
    relaySyntheticFailure(code, message);
  }
}

async function handleTabRpcMessage(message: {
  sessionId?: string;
  token?: string;
  apiName?: string;
  data?: unknown[];
  timeoutMs?: number;
}): Promise<unknown> {
  const reqSessionId = String(message.sessionId || "").trim();
  const reqToken = String(message.token || "").trim();
  const apiName = String(message.apiName || "").trim();
  const data = Array.isArray(message.data) ? message.data : [];
  const timeoutMs = Number(message.timeoutMs) || 35_000;

  if (sessionId && reqSessionId && reqSessionId !== sessionId) {
    throw new Error("Colab 会话编号不匹配。");
  }
  const effectiveSession = reqSessionId || sessionId;
  const effectiveToken = reqToken || bridgeToken;
  if (!effectiveSession || !effectiveToken) {
    throw new Error("Colab 原生回调会话尚未初始化。");
  }

  if (apiName === "shutdown") {
    updateBadge("正在释放 Colab 运行时…");
    return callMainBridge(
      "shutdown",
      { sessionId: effectiveSession, bridgeToken: effectiveToken, timeoutMs: Math.min(timeoutMs, 15_000) },
      Math.min(timeoutMs + 3_000, 18_000)
    );
  }

  const rpcPayload = buildRpcPayload(apiName, data);
  const raw = (await callMainBridge(
    "rpc",
    {
      sessionId: effectiveSession,
      bridgeToken: effectiveToken,
      op: apiName,
      payload: rpcPayload,
      timeoutMs
    },
    timeoutMs + 3_000
  )) as Record<string, unknown>;

  if (apiName === "poll_events" && Array.isArray(raw?.events)) {
    return raw.events;
  }
  return raw;
}

function buildRpcPayload(apiName: string, data: unknown[]): Record<string, unknown> {
  if (apiName === "start_batch") {
    return { tasksJson: typeof data[0] === "string" ? data[0] : JSON.stringify(data[0] ?? []) };
  }
  if (apiName === "provide_upload") {
    const raw = data[0];
    if (typeof raw === "string") {
      try {
        return { upload: JSON.parse(raw) };
      } catch {
        return { upload: raw };
      }
    }
    return { upload: raw ?? {} };
  }
  if (apiName === "poll_events") {
    return { cursor: Number(data[0]) || 0 };
  }
  if (
    apiName === "prepare_download" ||
    apiName === "extract_video_frames" ||
    apiName === "upload_prepared" ||
    apiName === "poll_job" ||
    apiName === "discard_prepared"
  ) {
    const raw = data[0];
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return {};
      }
    }
    return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  }
  return {};
}

async function buildBootstrapCode(token: string): Promise<{ code: string; marker: string }> {
  const bundled = `NLM_DOWNLOAD_WORKER = ${JSON.stringify(downloadWorkerPython)}\n${bridgePython}`;
  const bytes = new TextEncoder().encode(bundled);
  let payloadBytes = bytes;
  let compressed = false;
  if (typeof CompressionStream === "function") {
    const compressedBuffer = await new Response(
      new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))
    ).arrayBuffer();
    payloadBytes = new Uint8Array(compressedBuffer);
    compressed = true;
  }
  const encoded = encodeBase64Bytes(payloadBytes);
  const checksum = await sha256Hex(payloadBytes);
  return buildColabBootstrapSource({
    sessionId,
    bridgeToken: token,
    encodedPayload: encoded,
    payloadSha256: checksum,
    compressed
  });
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function relaySyntheticFailure(code: string, message: string): void {
  if (syntheticFailureSent) return;
  syntheticFailureSent = true;
  runtimeState = "failed";
  const event = {
    event_id: `browser-${Date.now()}`,
    type: "fatal",
    code,
    message
  };
  updateBadge(message, "error");
  void sendBackground("relayColabEvent", { targetTabId: null, sessionId, event }).catch(() => undefined);
}

function sendBackground(action: string, payload: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ channel: runtimeChannel, action, payload }, (response) => {
      const error = chrome.runtime.lastError;
      if (error) return reject(new Error(error.message));
      if (!response?.ok) return reject(new Error(response?.error || "扩展后台未返回结果。"));
      resolve(response.result);
    });
  });
}

function installStatusBadge(): void {
  if (document.getElementById("nlm-colab-status")) return;
  const badge = document.createElement("aside");
  badge.id = "nlm-colab-status";
  Object.assign(badge.style, {
    position: "fixed",
    right: "18px",
    top: "18px",
    zIndex: "2147483647",
    padding: "10px 14px",
    borderRadius: "999px",
    color: "#fff",
    background: "#4338ca",
    boxShadow: "0 8px 28px rgba(15,23,42,.2)",
    font: "600 13px/1.3 system-ui, sans-serif",
    maxWidth: "440px"
  });
  badge.textContent = "NotebookLM：准备启动 Colab 原生通道…";
  document.documentElement.appendChild(badge);
}

function updateBadge(message: string, tone: "info" | "ready" | "error" = "info"): void {
  const badge = document.getElementById("nlm-colab-status");
  if (!badge) return;
  badge.textContent = `NotebookLM：${message}`;
  badge.style.background = tone === "ready" ? "#0f766e" : tone === "error" ? "#b91c1c" : "#4338ca";
}
