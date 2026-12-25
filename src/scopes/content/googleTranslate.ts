const hostChannel = "nlm-gt-host-bridge";
const translateOrigin = "https://translate.google.com";
const hostBridgeToken = crypto.randomUUID();

const pendingMainRequests = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: number }
>();

window.addEventListener("message", (evt: MessageEvent<unknown>) => {
  if (evt.source !== window || evt.origin !== translateOrigin) return;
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
    const err = new Error(String(data.error || "Google 翻译页面调用失败。"));
    if (typeof data.code === "string") err.code = data.code;
    entry.reject(err);
  }
});

function callMainTranslate(action: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  const requestId = `gt_${crypto.randomUUID()}`;
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pendingMainRequests.delete(requestId);
      reject(new Error(`Google 翻译页面调用超时（${action}）`));
    }, timeoutMs);
    pendingMainRequests.set(requestId, { resolve, reject, timer });
    window.postMessage(
      {
        channel: hostChannel,
        direction: "to-main",
        hostToken: hostBridgeToken,
        requestId,
        action,
        params
      },
      translateOrigin
    );
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.channel !== "nlm-gt-rpc-tab") return;
  const action = String(message.action || "");
  const params = (message.params && typeof message.params === "object" ? message.params : {}) as Record<string, unknown>;
  const timeoutMs = Number(message.timeoutMs) || 30_000;

  callMainTranslate(action, params, timeoutMs)
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) =>
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof Error ? error.code : undefined
      })
    );
  return true;
});
