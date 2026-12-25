import { sheetSettingsStorageKey } from "@/const";
import {
  isColabStartupExpired,
  isColabRuntimeStale,
  isValidColabSessionId,
  runtimeStateLabel,
  type ColabRuntimeSnapshot
} from "@/lib/colabRuntime";
import {
  decodeColabControlValue,
  extractNativeCallbackSessionId,
  isNativeCallbackControlUrl,
  parseBridgeEvent,
  supportsColabShutdown
} from "@/lib/colabProvider";
import { schema, type SchemaType } from "@/schema";
import type { ColabApiRequest, GoogleTranslateRequest, GyazoUploadRequest, SheetUpsertRequest } from "@/types/messages";
import { useStorageLocal } from "@webextkits/storage-local";
import { callColabControl } from "./colabService";
import {
  clearColabRuntimeForTab,
  readColabRuntime,
  updateColabRuntime,
  withColabStartLock,
  writeColabRuntime
} from "./colabRuntimeManager";
import { forgetGoogleTranslateTab, translateTextsViaGoogle } from "./googleTranslateService";
import { uploadImageToGyazo } from "./gyazoService";
import { upsertSheetRecords } from "./sheetService";
import { loadWorkspace, changeWorkspace } from "./recordWorkspaceStore";
import { validateWorkspaceAccess } from "@/lib/workspaceAccess";
import {
  clearFacebookJob,
  loadFacebookJob,
  saveFacebookJob,
  updateFacebookJobProgress,
  updateFacebookJobActiveSources
} from "./facebookJobStore";

const runtimeChannel = "nlm-transcript-background";
const storage = useStorageLocal<SchemaType>(schema);
const colabSessionEvents = new Map<string, { event: unknown; receivedAt: number }>();
const COLAB_SESSION_EVENT_TTL_MS = 5 * 60 * 1000;
const COLAB_SHUTDOWN_GRACE_MS = 1_800;

type RuntimeRequest = {
  channel?: string;
  action?: string;
  payload?: any;
};

export function registerMessages(): void {
  chrome.runtime.onMessage.addListener((request: RuntimeRequest, sender, sendResponse) => {
    if (request?.channel !== runtimeChannel) return;
    handleRuntimeRequest(request.action, request.payload, sender)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }));
    return true;
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    void clearColabRuntimeForTab(tabId);
    forgetGoogleTranslateTab(tabId);
  });
}

async function handleRuntimeRequest(action: string | undefined, payload: any, sender: chrome.runtime.MessageSender): Promise<unknown> {
  if (sender.id !== chrome.runtime.id) throw new Error("扩展消息来源无效。");
  if (["loadFacebookJob", "saveFacebookJob", "updateFacebookJobActiveSources", "updateFacebookJobProgress", "clearFacebookJob"].includes(action || "")) {
    if (!isNotebookSender(sender) || sender.tab?.id === undefined) throw new Error("任务请求来源无效。");
    const notebookId = String((action === "saveFacebookJob" ? payload?.job?.notebookId
      : action === "updateFacebookJobProgress" ? payload?.progress?.notebookId : payload?.notebookId) || "");
    const liveTab = await chrome.tabs.get(sender.tab.id);
    validateWorkspaceAccess(sender, liveTab.url, notebookId);
  }
  if (action === "loadWorkspace" || action === "changeWorkspace") {
    if (!isNotebookSender(sender) || sender.tab?.id === undefined) throw new Error("记录请求来源无效。");
    const notebookId = String(payload?.notebookId || "");
    const liveTab = await chrome.tabs.get(sender.tab.id);
    validateWorkspaceAccess(sender, liveTab.url, notebookId);
    return action === "loadWorkspace" ? loadWorkspace(notebookId)
      : changeWorkspace(notebookId, payload.revision, payload.command, sender.tab.id);
  }
  if (action === "upsertSheet") {
    if (!isNotebookSender(sender)) throw new Error("表格写入请求来源无效。");
    return handleSheetUpsert(payload as SheetUpsertRequest);
  }
  if (action === "translateGoogle") {
    if (!isNotebookSender(sender)) throw new Error("Google 翻译请求来源无效。");
    return translateTextsViaGoogle(payload as GoogleTranslateRequest);
  }
  if (action === "uploadGyazo") {
    if (!isNotebookSender(sender)) throw new Error("Gyazo 图片上传请求来源无效。");
    return handleGyazoUpload(payload as GyazoUploadRequest);
  }
  if (action === "loadFacebookJob") {
    if (!isNotebookSender(sender)) throw new Error("Facebook 任务查询来源无效。");
    return loadFacebookJob(String(payload?.notebookId || ""));
  }
  if (action === "saveFacebookJob") {
    if (!isNotebookSender(sender)) throw new Error("Facebook 任务保存来源无效。");
    await saveFacebookJob(payload?.job);
    return { saved: true };
  }
  if (action === "updateFacebookJobActiveSources") {
    if (!isNotebookSender(sender)) throw new Error("Facebook 活动批次保存来源无效。");
    await updateFacebookJobActiveSources(
      String(payload?.notebookId || ""),
      Number(payload?.activeBatchStart),
      Array.isArray(payload?.activeSourceIds) ? payload.activeSourceIds.map(String) : []
    );
    return { saved: true };
  }
  if (action === "updateFacebookJobProgress") {
    if (!isNotebookSender(sender)) throw new Error("Facebook 任务进度保存来源无效。");
    await updateFacebookJobProgress(payload?.progress);
    return { saved: true };
  }
  if (action === "clearFacebookJob") {
    if (!isNotebookSender(sender)) throw new Error("Facebook 任务清除来源无效。");
    await clearFacebookJob(String(payload?.notebookId || ""));
    return { cleared: true };
  }
  if (action === "callColab") {
    if (!isNotebookSender(sender)) throw new Error("Colab 控制请求来源无效。");
    return dispatchColabCall(payload as ColabApiRequest);
  }
  if (action === "getColabSessionEvent") {
    if (!isNotebookSender(sender)) throw new Error("Colab 会话查询来源无效。");
    return getColabSessionEvent(payload);
  }
  if (action === "findReusableColabRuntime") {
    if (!isNotebookSender(sender)) throw new Error("Colab 运行时查询来源无效。");
    return findReusableColabRuntime();
  }
  if (action === "startColabRuntime") {
    if (!isExtensionPageSender(sender)) throw new Error("Colab 启动请求来源无效。");
    return startSingletonColabRuntime();
  }
  if (action === "stopColabRuntime") {
    if (!isExtensionPageSender(sender)) throw new Error("Colab 结束请求来源无效。");
    return stopSingletonColabRuntime();
  }
  if (action === "getColabRuntimeStatus") {
    if (!isExtensionPageSender(sender)) throw new Error("Colab 状态查询来源无效。");
    return getColabRuntimeStatus();
  }
  if (action === "relayColabEvent") return relayColabEvent(payload, sender);
  if (action === "relayColabFrameEvent") return relayColabFrameEvent(payload, sender);
  throw new Error("不支持的扩展后台请求。");
}

async function preventColabTabDiscard(tabId: number): Promise<void> {
  if (typeof chrome.tabs.update === "function") {
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => undefined);
  }
}

async function resolveColabTabIdForSession(sessionId: string): Promise<number> {
  const [stored, tabs] = await Promise.all([readColabRuntime(), findColabHelperTabs()]);
  if (stored && stored.sessionId === sessionId) {
    const matched = tabs.find((tab) => tab.id === stored.tabId);
    if (matched?.id !== undefined) return matched.id;
    try {
      const live = await chrome.tabs.get(stored.tabId);
      if (live.id !== undefined && String(live.url || "").startsWith("https://colab.research.google.com/")) {
        return live.id;
      }
    } catch {
      // Tab no longer exists
    }
  }
  for (const tab of tabs) {
    if (tab.id !== undefined && getColabSessionId(tab.url) === sessionId) {
      return tab.id;
    }
  }
  throw new Error("未找到运行中的 Colab 标签页，请重新启动 Colab 后端。");
}

async function callColabViaTab(
  tabId: number,
  sessionId: string,
  token: string,
  apiName: ColabApiRequest["apiName"],
  data: unknown[],
  timeoutMs = 35_000
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response: any = await Promise.race([
      chrome.tabs.sendMessage(
        tabId,
        {
          channel: "nlm-colab-rpc-tab",
          sessionId,
          token,
          apiName,
          data,
          timeoutMs
        },
        { frameId: 0 }
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Colab 原生回调通道超时（${apiName}）`)), timeoutMs + 4_000);
      })
    ]);
    if (!response || typeof response !== "object") {
      throw new Error("Colab 标签页未返回结果，可能正在休眠或已刷新。");
    }
    if (!response.ok) {
      throw new Error(String(response.error || `Colab 控制调用失败（${apiName}）`));
    }
    return response.result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function dispatchColabCall(
  request: ColabApiRequest,
  options?: { tabId?: number; timeoutMs?: number }
): Promise<unknown> {
  if (isNativeCallbackControlUrl(request.baseUrl)) {
    const sessionId = extractNativeCallbackSessionId(request.baseUrl);
    if (!isValidColabSessionId(sessionId)) throw new Error("Colab 原生回调会话编号无效。");
    if (typeof request.token !== "string" || request.token.length < 32) throw new Error("Colab 会话令牌无效。");
    const tabId = options?.tabId ?? (await resolveColabTabIdForSession(sessionId));
    return callColabViaTab(tabId, sessionId, request.token, request.apiName, request.data, options?.timeoutMs ?? 35_000);
  }
  return callColabControl(request);
}

async function startSingletonColabRuntime(): Promise<{ tabId: number; ready: boolean; restarted: boolean; state: string; canStop?: boolean }> {
  return withColabStartLock(startSingletonColabRuntimeUnlocked);
}

async function startSingletonColabRuntimeUnlocked(): Promise<{ tabId: number; ready: boolean; restarted: boolean; state: string; canStop?: boolean }> {
  const [stored, helperTabs] = await Promise.all([readColabRuntime(), findColabHelperTabs()]);
  const target = findPreferredHelperTab(helperTabs, stored);
  const now = Date.now();

  if (target?.id !== undefined) {
    const runtime = await queryColabTab(target.id);
    const sessionId = String(runtime?.sessionId || getColabSessionId(target.url) || (stored?.tabId === target.id ? stored.sessionId : ""));
    const event = parseBridgeEvent(runtime?.event ?? (stored?.tabId === target.id ? stored.controlEvent : null));
    const startedAt = Number(runtime?.startedAt) || stored?.startedAt || now;
    if (isValidColabSessionId(sessionId)) {
      if (event?.type === "control" && event.session_id === sessionId) {
        if (!await isHealthyControlEvent(event, sessionId, target.id)) {
          throw new Error("Colab 已启动，但控制通道暂时无法连接。请先检查原 Colab 标签，稍后重试；未重新启动运行时。");
        }
        await preventColabTabDiscard(target.id);
        await writeColabRuntime({ tabId: target.id, sessionId, state: "ready", startedAt, lastSeenAt: now, controlEvent: event });
        await focusTab(target.id, target.windowId);
        await closeDuplicateColabTabs(helperTabs, target.id);
        return { tabId: target.id, ready: true, restarted: false, state: "ready", canStop: true };
      }
      const snapshot: ColabRuntimeSnapshot = {
        tabId: target.id,
        sessionId,
        state: runtime?.state === "failed" ? "failed" : "starting",
        startedAt,
        lastSeenAt: now
      };
      const contentIsStarting = runtime?.state === "starting" || target.status === "loading";
      if (!isColabStartupExpired(snapshot) && snapshot.state === "starting" && contentIsStarting) {
        await preventColabTabDiscard(target.id);
        await writeColabRuntime(snapshot);
        await focusTab(target.id, target.windowId);
        await closeDuplicateColabTabs(helperTabs, target.id);
        return { tabId: target.id, ready: false, restarted: false, state: "starting" };
      }
    }
  }

  const sessionId = `nlm-${crypto.randomUUID().replace(/-/gu, "")}`;
  const url = new URL("https://colab.research.google.com/notebooks/empty.ipynb");
  url.searchParams.set("nlm_session", sessionId);
  url.searchParams.set("hl", "zh-CN");
  const opened = target?.id !== undefined
    ? await chrome.tabs.update(target.id, { url: url.toString(), active: true })
    : await chrome.tabs.create({ url: url.toString(), active: true });
  if (!opened || opened.id === undefined) throw new Error("无法创建 Colab 临时后端标签页。");
  await preventColabTabDiscard(opened.id);
  if (opened.windowId !== undefined) await chrome.windows.update(opened.windowId, { focused: true }).catch(() => undefined);
  await writeColabRuntime({
    tabId: opened.id,
    sessionId,
    state: "starting",
    startedAt: now,
    lastSeenAt: now
  });
  await closeDuplicateColabTabs(helperTabs, opened.id);
  return { tabId: opened.id, ready: false, restarted: Boolean(target), state: "starting" };
}

async function stopSingletonColabRuntime(): Promise<{ stopped: true; alreadyStopped?: boolean }> {
  const [stored, helperTabs] = await Promise.all([readColabRuntime(), findColabHelperTabs()]);
  if (!stored && !helperTabs.length) return { stopped: true, alreadyStopped: true };

  const ordered = orderHelperTabs(helperTabs, stored);
  let lastError: unknown = null;
  for (const tab of ordered) {
    if (tab.id === undefined) continue;
    const response = await queryColabTab(tab.id);
    const sessionId = String(response?.sessionId || (stored?.tabId === tab.id ? stored.sessionId : ""));
    const event = parseBridgeEvent(response?.event ?? (stored?.tabId === tab.id ? stored.controlEvent : null));
    if (event?.type !== "control" || event.session_id !== sessionId || !isValidColabSessionId(sessionId)) continue;
    try {
      const result = decodeColabControlValue(
        isNativeCallbackControlUrl(event.base_url)
          ? await callColabViaTab(tab.id, sessionId, event.token, "shutdown", [], 12_000)
          : await callColabControl({
              baseUrl: event.base_url,
              token: event.token,
              apiName: "shutdown",
              data: []
            }, {
              connectAttempts: 2,
              connectTimeoutMs: 5_000,
              resultAttempts: 2,
              resultTimeoutMs: 8_000
            })
      ) as any;
      if (result?.ok !== true || result?.accepted !== true) throw new Error("Colab 未确认结束请求。");
      await wait(COLAB_SHUTDOWN_GRACE_MS);
      const tabIds = helperTabs.flatMap((item) => item.id === undefined ? [] : [item.id]);
      if (tabIds.length) await chrome.tabs.remove(tabIds).catch(() => undefined);
      await updateColabRuntime(() => null);
      colabSessionEvents.delete(sessionId);
      return { stopped: true };
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(`无法安全结束 Colab：${lastError instanceof Error ? lastError.message : "控制通道尚未就绪"}`);
}

async function queryColabTab(tabId: number): Promise<any | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A background Colab renderer may be frozen. Do not wait long before
    // checking with the saved control event.
    const response: any = await Promise.race([
      chrome.tabs.sendMessage(tabId, { channel: "nlm-colab-runtime-query" }, { frameId: 0 }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 1_500); })
    ]);
    const sessionId = String(response?.sessionId || "");
    if (!isValidColabSessionId(sessionId)) return null;
    return response;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function focusTab(tabId: number, windowId?: number): Promise<void> {
  await chrome.tabs.update(tabId, { active: true });
  if (windowId !== undefined) await chrome.windows.update(windowId, { focused: true }).catch(() => undefined);
}

async function closeDuplicateColabTabs(tabs: chrome.tabs.Tab[], keepTabId: number): Promise<void> {
  const duplicateIds = tabs.filter((tab) => tab.id !== undefined && tab.id !== keepTabId).map((tab) => tab.id!);
  if (duplicateIds.length) await chrome.tabs.remove(duplicateIds).catch(() => undefined);
}

function getColabSessionId(value: string | undefined): string {
  try {
    const url = new URL(String(value || ""));
    const sessionId = url.searchParams.get("nlm_session") || "";
    return isValidColabSessionId(sessionId) ? sessionId : "";
  } catch {
    return "";
  }
}

async function findReusableColabRuntime(): Promise<unknown> {
  const [stored, tabs] = await Promise.all([readColabRuntime(), findColabHelperTabs()]);
  const ordered = orderHelperTabs(tabs, stored);
  let connectionFailed = false;
  let pendingState: string | undefined;
  for (const tab of ordered) {
    if (tab.id === undefined) continue;
    const response = await queryColabTab(tab.id);
    const sessionId = String(response?.sessionId || (stored?.tabId === tab.id ? stored.sessionId : ""));
    const event = parseBridgeEvent(response?.event ?? (stored?.tabId === tab.id ? stored.controlEvent : null));
    if (event?.type !== "control" || event.session_id !== sessionId) {
      pendingState = response?.state || pendingState;
      continue;
    }
    if (typeof event.base_url !== "string" || typeof event.token !== "string") continue;
    if (!await isHealthyControlEvent(event, sessionId, tab.id)) {
      await writeColabRuntime({
        tabId: tab.id,
        sessionId,
        state: "stale",
        startedAt: Number(response?.startedAt) || stored?.startedAt || Date.now(),
        lastSeenAt: stored?.tabId === tab.id ? stored.lastSeenAt : 0,
        controlEvent: event,
        error: "Colab 控制通道健康检查失败。"
      });
      connectionFailed = true;
      continue;
    }
    await preventColabTabDiscard(tab.id);
    await writeColabRuntime({
      tabId: tab.id,
      sessionId,
      state: "ready",
      startedAt: Number(response?.startedAt) || stored?.startedAt || Date.now(),
      lastSeenAt: Date.now(),
      controlEvent: event
    });
    return event;
  }
  if (connectionFailed) throw new Error("Colab 已启动，但控制通道暂时无法连接。请确认 Colab 仍在运行，稍后点击开始 / 继续；本批尚未开始。");
  if (ordered.length) {
    if (pendingState === "failed") throw new Error("Colab 页面已打开，但后端启动失败。请查看 Colab 单元格错误后重新启动；本批尚未开始。");
    throw new Error("Colab 页面已打开，后端尚未确认就绪。请等待页面显示控制通道已就绪后点击开始 / 继续；本批尚未开始。");
  }
  if (stored) {
    await updateColabRuntime((current) => current ? { ...current, state: "stale", error: "Colab 标签或控制通道不可用。" } : null);
  }
  if (stored) throw new Error("已登记的 Colab 会话暂时无法恢复。请切换到 Colab 标签确认运行状态，再点击开始 / 继续；本批尚未开始。");
  return null;
}

async function getColabRuntimeStatus(): Promise<{ state: string; label: string; tabId?: number; error?: string; canStop?: boolean }> {
  const stored = await readColabRuntime();
  if (!stored) return { state: "stopped", label: runtimeStateLabel("stopped") };
  try {
    await chrome.tabs.get(stored.tabId);
    const response = await queryColabTab(stored.tabId);
    const event = parseBridgeEvent(response?.event ?? stored.controlEvent);
    if (event?.type === "control" && event.session_id === stored.sessionId && (!response?.sessionId || response.sessionId === stored.sessionId)) {
      const healthy = await isHealthyControlEvent(event, stored.sessionId, stored.tabId);
      const ready = {
        ...stored,
        state: healthy ? "ready" as const : "stale" as const,
        lastSeenAt: healthy ? Date.now() : stored.lastSeenAt,
        controlEvent: event,
        error: healthy ? undefined : "Colab 已启动，但控制通道暂时无法连接。"
      };
      await writeColabRuntime(ready);
      return { state: ready.state, label: runtimeStateLabel(ready.state), tabId: ready.tabId, error: ready.error, canStop: supportsColabShutdown(event) };
    }
    const starting = { ...stored, state: "starting" as const, lastSeenAt: Date.now() };
    if (stored.state === "starting" && response?.state !== "failed" && !isColabStartupExpired(starting)) {
      await writeColabRuntime(starting);
      return { state: starting.state, label: runtimeStateLabel(starting.state), tabId: starting.tabId };
    }
    if (stored.state === "ready" && !isColabRuntimeStale(stored)) {
      return { state: stored.state, label: runtimeStateLabel(stored.state), tabId: stored.tabId };
    }
  } catch {
    await clearColabRuntimeForTab(stored.tabId);
    return { state: "stopped", label: runtimeStateLabel("stopped") };
  }
  const stale = { ...stored, state: "stale" as const, error: stored.error || "Colab 后端未在规定时间内就绪。" };
  await writeColabRuntime(stale);
  return { state: stale.state, label: runtimeStateLabel(stale.state), tabId: stale.tabId, error: stale.error };
}

async function isHealthyControlEvent(event: any, sessionId: string, tabId?: number): Promise<boolean> {
  if (event?.type !== "control" || event.session_id !== sessionId) return false;
  try {
    const health = decodeColabControlValue(
      isNativeCallbackControlUrl(event.base_url)
        ? await dispatchColabCall(
            { baseUrl: event.base_url, token: event.token, apiName: "health", data: [] },
            { tabId, timeoutMs: 15_000 }
          )
        : await callColabControl({
            baseUrl: event.base_url,
            token: event.token,
            apiName: "health",
            data: []
          }, {
            connectAttempts: 2,
            connectTimeoutMs: 5_000,
            resultAttempts: 2,
            resultTimeoutMs: 15_000
          })
    ) as any;
    return health?.ok === true
      && health?.protocol === 1
      && health?.sessionId === sessionId
      && supportsColabShutdown(health);
  } catch {
    return false;
  }
}

async function findColabHelperTabs(): Promise<chrome.tabs.Tab[]> {
  const [tabs, stored] = await Promise.all([
    chrome.tabs.query({ url: "https://colab.research.google.com/*" }), readColabRuntime()
  ]);
  return tabs.filter((tab) => Boolean(getColabSessionId(tab.url)) || tab.id === stored?.tabId);
}

function findPreferredHelperTab(tabs: chrome.tabs.Tab[], stored: ColabRuntimeSnapshot | null): chrome.tabs.Tab | undefined {
  return tabs.find((tab) => tab.id === stored?.tabId) || tabs[0];
}

function orderHelperTabs(tabs: chrome.tabs.Tab[], stored: ColabRuntimeSnapshot | null): chrome.tabs.Tab[] {
  const preferred = findPreferredHelperTab(tabs, stored);
  return preferred ? [preferred, ...tabs.filter((tab) => tab.id !== preferred.id)] : tabs;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function relayColabEvent(payload: any, sender: chrome.runtime.MessageSender): Promise<{ relayed: true }> {
  let senderOrigin = "";
  try {
    senderOrigin = new URL(String(sender.url || "")).origin;
  } catch {
    senderOrigin = "";
  }
  if (sender.frameId !== 0 || senderOrigin !== "https://colab.research.google.com") throw new Error("Colab 事件来源无效。");
  const targetTabId = Number(payload?.targetTabId);
  const sessionId = String(payload?.sessionId || "");
  if (!/^[A-Za-z0-9_-]{12,100}$/u.test(sessionId)) {
    throw new Error("Colab 事件目标无效。");
  }
  const message = {
    channel: "nlm-colab-events",
    sessionId,
    event: payload?.event
  };
  rememberColabSessionEvent(sessionId, payload?.event);
  await syncRuntimeFromEvent(sessionId, payload?.event, sender.tab?.id);
  if (sender.tab?.id !== undefined) {
    await preventColabTabDiscard(sender.tab.id);
  }
  if (payload?.targetTabId !== null && Number.isSafeInteger(targetTabId) && targetTabId >= 0) {
    const targetTab = await chrome.tabs.get(targetTabId).catch(() => null);
    let targetOrigin = "";
    try {
      targetOrigin = new URL(String(targetTab?.url || "")).origin;
    } catch {
      targetOrigin = "";
    }
    if (!["https://notebook.google.com", "https://notebooklm.google.com"].includes(targetOrigin)) {
      throw new Error("Colab 事件目标标签页无效。");
    }
    await chrome.tabs.sendMessage(targetTabId, message, { frameId: 0 });
  } else {
    const tabs = await chrome.tabs.query({ url: ["https://notebook.google.com/*", "https://notebooklm.google.com/*"] });
    await Promise.allSettled(tabs.filter((tab) => tab.id !== undefined).map((tab) => chrome.tabs.sendMessage(tab.id!, message, { frameId: 0 })));
  }
  return { relayed: true };
}

async function relayColabFrameEvent(payload: any, sender: chrome.runtime.MessageSender): Promise<{ relayed: true }> {
  let frameUrl: URL;
  let topUrl: URL;
  try {
    frameUrl = new URL(String(sender.url || ""));
    topUrl = new URL(String(sender.tab?.url || ""));
  } catch {
    throw new Error("Colab 输出事件来源无效。");
  }
  if (frameUrl.protocol !== "https:" || frameUrl.port || !frameUrl.hostname.endsWith(".googleusercontent.com") || frameUrl.pathname !== "/outputframe.html") {
    throw new Error("Colab 输出事件来源无效。");
  }
  if (topUrl.origin !== "https://colab.research.google.com") throw new Error("Colab 顶层页面来源无效。");
  const event = payload?.event;
  const urlSessionId = topUrl.searchParams.get("nlm_session") || "";
  const eventSessionId = event?.type === "control" ? String(event.session_id || "") : "";
  const sessionId = eventSessionId || urlSessionId;
  if (!/^[A-Za-z0-9_-]{12,100}$/u.test(sessionId) || (eventSessionId && urlSessionId && eventSessionId !== urlSessionId)) {
    throw new Error("Colab 输出会话无效。");
  }
  rememberColabSessionEvent(sessionId, event);
  await syncRuntimeFromEvent(sessionId, event, sender.tab?.id);
  await broadcastNotebookEvent(sessionId, event);
  if (sender.tab?.id) {
    await chrome.tabs.sendMessage(sender.tab.id, { channel: "nlm-colab-frame-status", event }, { frameId: 0 }).catch(() => undefined);
  }
  return { relayed: true };
}

function rememberColabSessionEvent(sessionId: string, event: unknown): void {
  if (!event || typeof event !== "object" || !["control", "fatal"].includes(String((event as any).type || ""))) return;
  const now = Date.now();
  colabSessionEvents.set(sessionId, { event, receivedAt: now });
  for (const [key, value] of colabSessionEvents) {
    if (now - value.receivedAt > COLAB_SESSION_EVENT_TTL_MS) colabSessionEvents.delete(key);
  }
}

async function syncRuntimeFromEvent(sessionId: string, event: any, senderTabId?: number): Promise<void> {
  if (!isValidColabSessionId(sessionId) || !event || typeof event !== "object") return;
  await updateColabRuntime((current) => {
    if (current && current.sessionId !== sessionId) return current;
    const tabId = senderTabId ?? current?.tabId;
    if (!Number.isSafeInteger(tabId)) return current;
    const now = Date.now();
    if (event.type === "control") {
      const controlEvent = parseBridgeEvent(event);
      if (controlEvent?.type !== "control" || controlEvent.session_id !== sessionId) return current;
      return {
        tabId: tabId!,
        sessionId,
        state: "ready",
        startedAt: current?.startedAt || now,
        lastSeenAt: now,
        controlEvent
      };
    }
    if (event.type === "fatal") {
      return {
        tabId: tabId!,
        sessionId,
        state: "failed",
        startedAt: current?.startedAt || now,
        lastSeenAt: now,
        error: String(event.message || "Colab 启动失败。")
      };
    }
    return current;
  });
}

function getColabSessionEvent(payload: any): unknown {
  const sessionId = String(payload?.sessionId || "");
  if (!/^[A-Za-z0-9_-]{12,100}$/u.test(sessionId)) throw new Error("Colab 会话编号无效。");
  const cached = colabSessionEvents.get(sessionId);
  if (!cached) return null;
  if (Date.now() - cached.receivedAt > COLAB_SESSION_EVENT_TTL_MS) {
    colabSessionEvents.delete(sessionId);
    return null;
  }
  return cached.event;
}

async function broadcastNotebookEvent(sessionId: string, event: unknown): Promise<void> {
  const tabs = await chrome.tabs.query({ url: ["https://notebook.google.com/*", "https://notebooklm.google.com/*"] });
  const message = { channel: "nlm-colab-events", sessionId, event };
  await Promise.allSettled(tabs.filter((tab) => tab.id !== undefined).map((tab) => chrome.tabs.sendMessage(tab.id!, message, { frameId: 0 })));
}

function isNotebookSender(sender: chrome.runtime.MessageSender): boolean {
  try {
    const url = new URL(String(sender.url || sender.tab?.url || ""));
    return sender.frameId === 0 && url.protocol === "https:" && !url.port && ["notebook.google.com", "notebooklm.google.com"].includes(url.hostname);
  } catch {
    return false;
  }
}

function isExtensionPageSender(sender: chrome.runtime.MessageSender): boolean {
  try {
    return new URL(String(sender.url || "")).origin === new URL(chrome.runtime.getURL("/")).origin;
  } catch {
    return false;
  }
}

async function handleSheetUpsert(request: SheetUpsertRequest): Promise<unknown> {
  const settings = await storage.getBucket(sheetSettingsStorageKey, { autoFillDefault: true });
  if (!settings.deploymentUrl) {
    throw new Error("请先在插件图标中保存 Apps Script 部署链接。");
  }
  return upsertSheetRecords({
    ...request,
    deploymentUrl: settings.deploymentUrl
  });
}

async function handleGyazoUpload(request: GyazoUploadRequest): Promise<unknown> {
  const settings = await storage.getBucket(sheetSettingsStorageKey, { autoFillDefault: true });
  return uploadImageToGyazo(request, settings.gyazoToken);
}
