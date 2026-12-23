import {
  detectGoogleTranslateGate,
  mapTargetLangToGoogleCode,
  parseBatchexecuteMkEwbcsIndexed
} from "@/lib/googleTranslate";
import type {
  GoogleTranslateItemResult,
  GoogleTranslateRequest,
  GoogleTranslateResponse
} from "@/types/messages";

const TRANSLATE_URL = "https://translate.google.com/?sl=auto&tl=zh-CN&op=translate";
const TRANSLATE_QUERY_URL = "https://translate.google.com/*";
const SERVER_BATCH_CHUNK_SIZE = 20;
const TAB_READY_TIMEOUT_MS = 25_000;

let managedTabId: number | null = null;
let ensureTabLock: Promise<number> | null = null;

export function forgetGoogleTranslateTab(tabId: number): void {
  if (managedTabId === tabId) {
    managedTabId = null;
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendTabTranslateRpc(
  tabId: number,
  action: "ping" | "checkGate" | "translateBatch",
  params: Record<string, unknown>,
  timeoutMs: number
): Promise<any> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response: any = await Promise.race([
      chrome.tabs.sendMessage(
        tabId,
        { channel: "nlm-gt-rpc-tab", action, params, timeoutMs },
        { frameId: 0 }
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Google 翻译请求超时（${action}）`)), timeoutMs + 3_000);
      })
    ]);
    if (!response || typeof response !== "object") {
      throw new Error("Google 翻译标签页未返回有效响应。");
    }
    if (!response.ok) {
      const err = new Error(String(response.error || "Google 翻译调用失败。"));
      if (typeof response.code === "string") err.code = response.code;
      throw err;
    }
    return response.result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitForTabReady(tabId: number, timeoutMs = TAB_READY_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      const url = String(tab.url || "");
      const urlGate = detectGoogleTranslateGate(url, "");
      if (urlGate.blocked) {
        const err = new Error(urlGate.message || "Google 翻译触发人机验证。");
        err.code = "VERIFICATION_REQUIRED";
        throw err;
      }
      if (url.includes("accounts.google.com")) {
        const err = new Error("Google 翻译跳转到登录页，请先完成登录后重试。");
        err.code = "LOGIN_REQUIRED";
        throw err;
      }
      const ping = await sendTabTranslateRpc(tabId, "ping", {}, 2_500);
      if (ping?.ok && ping.readyState !== "loading") {
        return;
      }
    } catch (error) {
      const code = error instanceof Error ? error.code : undefined;
      if (code === "VERIFICATION_REQUIRED" || code === "LOGIN_REQUIRED") {
        throw error;
      }
      // Tab may still be loading or injecting content scripts
    }
    await wait(300);
  }
  throw new Error("Google 翻译页面加载超时，请确认浏览器可以访问 translate.google.com 后重试。");
}

async function preventTabDiscard(tabId: number): Promise<void> {
  if (typeof chrome.tabs.update === "function") {
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => undefined);
  }
}

async function ensureGoogleTranslateTabUnlocked(): Promise<number> {
  if (managedTabId !== null) {
    try {
      const existing = await chrome.tabs.get(managedTabId);
      if (existing.id !== undefined && String(existing.url || "").startsWith("https://translate.google.com/")) {
        await preventTabDiscard(existing.id);
        await waitForTabReady(existing.id, 10_000);
        return existing.id;
      }
    } catch (error) {
      const code = error instanceof Error ? error.code : undefined;
      if (code === "VERIFICATION_REQUIRED" || code === "LOGIN_REQUIRED") throw error;
      managedTabId = null;
    }
  }

  const openTabs = await chrome.tabs.query({ url: TRANSLATE_QUERY_URL }).catch(() => []);
  const reusable = openTabs.find((tab) => tab.id !== undefined);
  if (reusable?.id !== undefined) {
    managedTabId = reusable.id;
    await preventTabDiscard(reusable.id);
    try {
      await waitForTabReady(reusable.id, 12_000);
      return reusable.id;
    } catch (error) {
      const code = error instanceof Error ? error.code : undefined;
      if (code === "VERIFICATION_REQUIRED" || code === "LOGIN_REQUIRED") throw error;
      managedTabId = null;
    }
  }

  const created = await chrome.tabs.create({ url: TRANSLATE_URL, active: false });
  if (!created || created.id === undefined) {
    throw new Error("无法在后台打开 Google 翻译标签页。");
  }
  managedTabId = created.id;
  await preventTabDiscard(created.id);
  await waitForTabReady(created.id, TAB_READY_TIMEOUT_MS);
  return created.id;
}

async function ensureGoogleTranslateTab(): Promise<number> {
  if (ensureTabLock) return ensureTabLock;
  const pending = ensureGoogleTranslateTabUnlocked().finally(() => {
    if (ensureTabLock === pending) ensureTabLock = null;
  });
  ensureTabLock = pending;
  return pending;
}

function isGateError(error: unknown): boolean {
  const code = error instanceof Error ? error.code : undefined;
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return code === "VERIFICATION_REQUIRED" || code === "LOGIN_REQUIRED" || msg.includes("VERIFICATION_REQUIRED") || msg.includes("LOGIN_REQUIRED");
}

function isTabDeadError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  return (
    msg.includes("no tab with id") ||
    msg.includes("receiving end does not exist") ||
    msg.includes("message port closed") ||
    msg.includes("tab was closed")
  );
}

export async function translateTextsViaGoogle(request: GoogleTranslateRequest): Promise<GoogleTranslateResponse> {
  const texts = Array.isArray(request?.texts) ? request.texts.map((t) => String(t ?? "")) : [];
  if (!texts.length) {
    return { status: "OK", results: [] };
  }
  const sourceLang = String(request.sourceLang || "auto").trim() || "auto";
  const targetLang = mapTargetLangToGoogleCode(request.targetLang || "简体中文");

  const results: GoogleTranslateItemResult[] = [];
  for (let start = 0; start < texts.length; start += SERVER_BATCH_CHUNK_SIZE) {
    const chunk = texts.slice(start, start + SERVER_BATCH_CHUNK_SIZE);
    const timeoutMs = Math.min(120_000, Math.max(25_000, chunk.length * 3_500));

    let rawResult: { ok?: boolean; status?: number; rawText?: string; rawTexts?: string[] } | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const tabId = await ensureGoogleTranslateTab();
      try {
        rawResult = await sendTabTranslateRpc(
          tabId,
          "translateBatch",
          { texts: chunk, sourceLang, targetLang },
          timeoutMs
        );
        break;
      } catch (error) {
        if (isGateError(error)) {
          const msg = error instanceof Error ? error.message : String(error);
          if (typeof chrome.tabs.update === "function" && managedTabId !== null) {
            await chrome.tabs.update(managedTabId, { active: true }).catch(() => undefined);
          }
          for (let j = start; j < texts.length; j += 1) {
            results.push({
              status: "VERIFICATION_REQUIRED",
              translatedText: "",
              detectedLang: "",
              error: msg
            });
          }
          return { status: "VERIFICATION_REQUIRED", results, error: msg };
        }
        if (attempt === 0 && isTabDeadError(error)) {
          managedTabId = null;
          continue;
        }
        throw error;
      }
    }

    const combinedRaw = [rawResult?.rawText || "", ...(rawResult?.rawTexts || [])].filter(Boolean).join("\n");
    const gate = detectGoogleTranslateGate("https://translate.google.com/", combinedRaw);
    if (gate.blocked) {
      const msg = gate.message || "VERIFICATION_REQUIRED: Google 翻译触发人机验证。";
      for (let j = start; j < texts.length; j += 1) {
        results.push({
          status: "VERIFICATION_REQUIRED",
          translatedText: "",
          detectedLang: "",
          error: msg
        });
      }
      return { status: "VERIFICATION_REQUIRED", results, error: msg };
    }

    const parsedList =
      Array.isArray(rawResult?.rawTexts) && rawResult.rawTexts.length > 1
        ? rawResult.rawTexts.flatMap((part) => parseBatchexecuteMkEwbcsIndexed(part, chunk.length))
        : parseBatchexecuteMkEwbcsIndexed(rawResult?.rawText || "", chunk.length);

    for (let idx = 0; idx < chunk.length; idx += 1) {
      const sourceText = chunk[idx] ?? "";
      const parsed = parsedList[idx] ?? null;
      if (parsed && (parsed.translatedText.length > 0 || !sourceText.trim())) {
        results.push({
          status: "OK",
          translatedText: parsed.translatedText,
          detectedLang: parsed.detectedLang
        });
      } else {
        results.push({
          status: "FAILED",
          translatedText: "",
          detectedLang: "",
          error: rawResult?.ok
            ? "Google 翻译未返回有效译文。"
            : `Google 翻译请求失败（HTTP ${rawResult?.status ?? "unknown"}）。`
        });
      }
    }
  }

  const failedCount = results.filter((r) => r.status !== "OK").length;
  return {
    status: failedCount === 0 ? "OK" : failedCount === results.length ? "FAILED" : "PARTIAL",
    results,
    ...(failedCount > 0 ? { error: results.find((r) => r.error)?.error } : {})
  };
}
