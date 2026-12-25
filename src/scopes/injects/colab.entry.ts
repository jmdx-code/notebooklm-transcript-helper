type JsonRecord = Record<string, unknown>;

const HOST_CHANNEL = "nlm-colab-host-bridge";
const RPC_CHANNEL = "nlm-colab-rpc";
const KERNEL_CALLBACK_FN = "nlm_rpc";
const COLAB_ORIGIN = "https://colab.research.google.com";

const COLAB_DIALOG_SEL = "mwc-dialog, md-dialog, colab-dialog, paper-dialog, [role='dialog'], dialog";
const COLAB_LOGIN_DIALOG_RE = /sign\s*in|you must be signed in|请登录|需要登录|登录即可运行|登录以继续/i;
const COLAB_CAPTCHA_DIALOG_RE = /recaptcha|captcha|verify you are human|人机|验证码/i;
const COLAB_QUOTA_DIALOG_RE = /too many sessions|manage sessions|会话过多|活跃会话|terminate other sessions/i;
const COLAB_RUNNING_BTN_RE = /interrupt|stop|停止|中断|executing|running/i;

interface MonacoModelLike {
  getLanguageId?: () => string;
  setValue?: (value: string) => void;
  getValue?: () => string;
}

interface MonacoEditorLike {
  hasTextFocus?: () => boolean;
  focus?: () => void;
  getDomNode?: () => HTMLElement | null;
  getModel?: () => MonacoModelLike | null;
}

interface MonacoApiLike {
  editor?: {
    getEditors?: () => MonacoEditorLike[];
    getModels?: () => MonacoModelLike[];
  };
}

interface ColabKernelLike {
  unassignCurrentVm?: () => unknown;
  disconnect?: () => unknown;
}

interface PendingRpcEntry {
  resolve: (value: JsonRecord) => void;
  reject: (err: Error) => void;
  timer: number;
  t0: number;
}

interface ColabBridgeState {
  sessionId: string;
  bridgeToken: string;
  readyInfo: JsonRecord | null;
  readySource: MessageEventSource | null;
  readyOrigin: string;
  fatalError: string;
  pending: Map<string, PendingRpcEntry>;
  beforeUnloadDisabled: boolean;
}

interface WindowWithColab extends Window {
  __nlmColabMainBridgeHooked?: boolean;
  __nlmColabState?: ColabBridgeState;
  __nlmOrigPreventDefault?: typeof Event.prototype.preventDefault;
  monaco?: MonacoApiLike;
  colab?: {
    global?: {
      notebook?: {
        kernel?: ColabKernelLike;
      };
    };
  };
}

class ColabBridgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ColabBridgeError";
    this.code = code;
  }
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function strVal(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function numVal(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function isElementVisible(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function walkShadowRoots(root: ParentNode | Element, visit: (scope: ParentNode) => boolean | void): boolean {
  const queue: ParentNode[] = [root];
  const seen = new Set<ParentNode>();
  let visited = 0;
  while (queue.length > 0 && visited < 4000) {
    const scope = queue.shift()!;
    if (seen.has(scope)) continue;
    seen.add(scope);
    visited += 1;
    if (visit(scope) === true) return true;
    const elements = scope.querySelectorAll ? Array.from(scope.querySelectorAll("*")) : [];
    for (const el of elements) {
      if (el.shadowRoot && !seen.has(el.shadowRoot)) {
        queue.push(el.shadowRoot);
      }
    }
  }
  return false;
}

function isDialogOpenOrVisible(dlg: Element): boolean {
  if (!isElementVisible(dlg)) return false;
  if (dlg.matches("mwc-dialog, md-dialog, paper-dialog, dialog")) {
    if (dlg.hasAttribute("open") || dlg.hasAttribute("opened")) return true;
    const innerMdc = dlg.shadowRoot?.querySelector(".mdc-dialog, dialog");
    if (innerMdc) {
      return innerMdc.classList.contains("mdc-dialog--open") || innerMdc.hasAttribute("open");
    }
  }
  return true;
}

function readDeepDialogText(dlg: Element): string {
  const chunks: string[] = [];
  walkShadowRoots(dlg, (scope) => {
    const txt = (scope as { textContent?: string | null }).textContent ?? "";
    if (txt) chunks.push(txt);
  });
  return chunks.join(" ").replace(/\s+/g, " ").trim();
}

function hasSignedInGoogleAccount(): boolean {
  const sel = 'a[aria-label*="Google Account"], a[aria-label*="Google 账号"], a[aria-label*="Google 帳戶"], img[src*="googleusercontent.com/a/"]';
  return walkShadowRoots(document, (scope) => {
    for (const el of Array.from(scope.querySelectorAll(sel))) {
      if (isElementVisible(el)) return true;
    }
    return false;
  });
}

function hasVisibleGoogleLoginControl(): boolean {
  const sel = 'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/signin"], button, [role="button"]';
  return walkShadowRoots(document, (scope) => {
    for (const el of Array.from(scope.querySelectorAll(sel))) {
      if (!isElementVisible(el)) continue;
      if (el.matches('a[href*="accounts.google.com"]')) return true;
      const text = (el.textContent ?? "").trim();
      if (/^(sign\s*in|登录|登入)$/i.test(text)) return true;
    }
    return false;
  });
}

function detectColabLoginRequired(): void {
  if (window.location.href.toLowerCase().includes("accounts.google.com")) {
    throw new ColabBridgeError("LOGIN_REQUIRED", "当前浏览器尚未登录 Google / Colab 账号，请先登录后重试。");
  }
  if (!hasSignedInGoogleAccount() && hasVisibleGoogleLoginControl()) {
    throw new ColabBridgeError("LOGIN_REQUIRED", "当前浏览器尚未登录 Google / Colab 账号，请先登录后重试。");
  }
  const hasLoginDialog = walkShadowRoots(document, (scope) => {
    for (const dlg of Array.from(scope.querySelectorAll(COLAB_DIALOG_SEL))) {
      if (!isDialogOpenOrVisible(dlg)) continue;
      if (COLAB_LOGIN_DIALOG_RE.test(readDeepDialogText(dlg))) return true;
    }
    return false;
  });
  if (hasLoginDialog) {
    throw new ColabBridgeError("LOGIN_REQUIRED", "Colab 要求登录 Google 账号后才能运行，请先登录后重试。");
  }
}

function detectColabBlockingDialog(): { code: string; message: string } | null {
  let hit: { code: string; message: string } | null = null;
  walkShadowRoots(document, (scope) => {
    for (const dlg of Array.from(scope.querySelectorAll(COLAB_DIALOG_SEL))) {
      if (!isDialogOpenOrVisible(dlg)) continue;
      const txt = readDeepDialogText(dlg);
      if (!txt) continue;
      if (COLAB_CAPTCHA_DIALOG_RE.test(txt)) {
        hit = {
          code: "VERIFICATION_REQUIRED",
          message: "Colab 触发人机校验，请在 Colab 页面手动完成后重试。"
        };
        return true;
      }
      if (COLAB_QUOTA_DIALOG_RE.test(txt)) {
        hit = {
          code: "QUOTA_FULL",
          message: "Colab 并发会话数已达上限，请先释放其他 Colab 会话后重试。"
        };
        return true;
      }
    }
    return false;
  });
  return hit;
}

function dismissRunAnywayDialogs(): void {
  const btnSel = 'button, mwc-button, md-text-button, md-filled-button, paper-button, [role="button"]';
  walkShadowRoots(document, (scope) => {
    for (const dlg of Array.from(scope.querySelectorAll(COLAB_DIALOG_SEL))) {
      if (!isDialogOpenOrVisible(dlg)) continue;
      walkShadowRoots(dlg, (inner) => {
        for (const btn of Array.from(inner.querySelectorAll<HTMLElement>(btnSel))) {
          if (/^(run anyway|仍然运行|仍要运行)$/i.test((btn.textContent ?? "").trim())) {
            btn.click();
          }
        }
      });
    }
  });
}

function getMonacoModelCount(): number {
  return (window as WindowWithColab).monaco?.editor?.getModels?.()?.length ?? -1;
}

function findTargetCodeCell(): HTMLElement | null {
  for (const cell of Array.from(document.querySelectorAll<HTMLElement>(".cell.code"))) {
    if (cell.querySelector("colab-run-button")) return cell;
  }
  for (const cell of Array.from(document.querySelectorAll<HTMLElement>(".cell"))) {
    if (cell.querySelector("colab-run-button")) return cell;
  }
  return (
    document.querySelector<HTMLElement>("colab-run-button")?.closest<HTMLElement>(".cell.code, .cell") ??
    document.querySelector<HTMLElement>(".cell.code")
  );
}

function findRunButton(cell?: Element | null): HTMLElement | null {
  const scope: ParentNode = cell ?? findTargetCodeCell() ?? document;
  const host = scope.querySelector<HTMLElement>("colab-run-button") ?? document.querySelector<HTMLElement>("colab-run-button");
  return host ? (host.shadowRoot?.querySelector<HTMLElement>("button") ?? host) : null;
}

function isRunButtonRunning(btn: HTMLElement): boolean {
  const host = btn.closest<HTMLElement>("colab-run-button");
  const targets = host && host !== btn ? [btn, host] : [btn];
  for (const el of targets) {
    const parts = [
      el.getAttribute("aria-label") ?? "",
      el.getAttribute("title") ?? "",
      typeof el.className === "string" ? el.className : "",
      el.getAttribute("status") ?? "",
      el.getAttribute("execution-state") ?? "",
      el.hasAttribute("running") ? "running" : "",
      el.hasAttribute("executing") ? "executing" : ""
    ];
    if (COLAB_RUNNING_BTN_RE.test(parts.join(" "))) return true;
  }
  return false;
}

function readColabDiagnosticsSummary(): string {
  const iframeCount = document.querySelectorAll("iframe").length;
  const dialogs: string[] = [];
  walkShadowRoots(document, (scope) => {
    for (const dlg of Array.from(scope.querySelectorAll(COLAB_DIALOG_SEL))) {
      if (!isDialogOpenOrVisible(dlg)) continue;
      const txt = readDeepDialogText(dlg).slice(0, 80);
      if (txt) dialogs.push(txt);
    }
  });
  const runBtn = findRunButton();
  const runBtnSummary = runBtn
    ? `${runBtn.getAttribute("aria-label") || runBtn.textContent?.trim() || "present"}${isRunButtonRunning(runBtn) ? "[running]" : "[idle]"}`
    : "missing";
  return `iframes=${iframeCount}, dialogs=[${dialogs.join("; ")}], runBtn=${runBtnSummary}`;
}

async function waitForColabEditor(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    detectColabLoginRequired();
    const blocking = detectColabBlockingDialog();
    if (blocking) throw new ColabBridgeError(blocking.code, blocking.message);
    const cell = findTargetCodeCell();
    const scope: ParentNode = cell ?? document;
    const monacoReady = getMonacoModelCount() > 0 && Boolean(scope.querySelector(".monaco-editor"));
    const domEditor = scope.querySelector(
      '.monaco-editor textarea.inputarea, .monaco-editor textarea, .monaco-editor .inputarea, .monaco-editor [contenteditable="true"]'
    );
    if (findRunButton(cell) && (monacoReady || domEditor)) return;
    await sleep(250);
  }
  throw new ColabBridgeError("COLAB_EDITOR_NOT_FOUND", "未在 Colab 页面检测到代码编辑器或运行按钮。");
}

function focusCellMonacoEditor(cell: HTMLElement | null): { monacoRoot: HTMLElement | null; inputEl: HTMLElement | null } {
  const scope: ParentNode = cell ?? document;
  const monacoRoot = scope.querySelector<HTMLElement>(".monaco-editor");
  if (monacoRoot) {
    monacoRoot.scrollIntoView?.({ block: "nearest" });
    const viewLines = monacoRoot.querySelector<HTMLElement>(".view-lines") ?? monacoRoot;
    viewLines.click();
  }
  const inputEl =
    (monacoRoot ?? scope).querySelector<HTMLElement>(
      'textarea.inputarea, textarea, .inputarea, [contenteditable="true"]'
    ) ?? null;
  inputEl?.focus();
  return { monacoRoot, inputEl };
}

function injectColabCode(code: string, marker: string): { method: string; len: number; injectMs: number } {
  const t0 = performance.now();
  const verifyText = marker || code.slice(0, 64);
  const cell = findTargetCodeCell();
  const { monacoRoot, inputEl } = focusCellMonacoEditor(cell);

  try {
    const api = (window as WindowWithColab).monaco?.editor;
    const editors = api?.getEditors?.() ?? [];
    const cellEditor =
      (cell
        ? editors.find((ed) => {
            const dom = ed.getDomNode?.();
            return Boolean(dom && cell.contains(dom));
          })
        : undefined) ??
      (monacoRoot
        ? editors.find((ed) => {
            const dom = ed.getDomNode?.();
            return Boolean(dom && (dom === monacoRoot || monacoRoot.contains(dom)));
          })
        : undefined) ??
      editors.find((ed) => ed.hasTextFocus?.());
    cellEditor?.focus?.();
    const models = api?.getModels?.() ?? [];
    const model =
      cellEditor?.getModel?.() ??
      models.find((m) => m.getLanguageId?.() === "python") ??
      models[0] ??
      null;
    if (model?.setValue) {
      model.setValue(code);
      const val = model.getValue?.() ?? code;
      if (!verifyText || val.includes(verifyText)) {
        return {
          method: "monaco_model_setValue",
          len: val.length,
          injectMs: Math.round((performance.now() - t0) * 100) / 100
        };
      }
    }
  } catch {
    // Fall through to DOM fallback
  }

  const scope: ParentNode = monacoRoot ?? cell ?? document;
  const editor =
    inputEl ??
    scope.querySelector<HTMLElement>(
      '.monaco-editor textarea.inputarea, .monaco-editor textarea, .monaco-editor .inputarea, .monaco-editor [contenteditable="true"]'
    );
  if (!editor) {
    throw new ColabBridgeError("COLAB_SCRIPT_WRITE_FAILED", "未找到 Colab 代码编辑器节点。");
  }
  const editorWrap = editor.closest<HTMLElement>(".monaco-editor");
  (editorWrap?.querySelector<HTMLElement>(".view-lines") ?? editorWrap)?.click();
  editor.focus();
  if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) editor.select();
  else document.execCommand("selectAll", false);
  let inserted = document.execCommand("insertText", false, code);
  if (!inserted) {
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", code);
      inserted = editor.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })
      );
    } catch {
      inserted = false;
    }
  }
  if (!inserted) {
    throw new ColabBridgeError("COLAB_SCRIPT_WRITE_FAILED", "写入 Colab 启动脚本失败。");
  }
  return {
    method: "dom_insert_or_paste",
    len: code.length,
    injectMs: Math.round((performance.now() - t0) * 100) / 100
  };
}

function clearInlineBeforeUnload(): void {
  try {
    window.onbeforeunload = null;
  } catch {
    // Ignore
  }
  try {
    if (document.body instanceof HTMLBodyElement) document.body.onbeforeunload = null;
  } catch {
    // Ignore
  }
}

function disableBeforeUnload(state: ColabBridgeState): void {
  clearInlineBeforeUnload();
  if (state.beforeUnloadDisabled) return;
  state.beforeUnloadDisabled = true;
  try {
    const win = window as WindowWithColab;
    if (!win.__nlmOrigPreventDefault) {
      const origPreventDefault = Event.prototype.preventDefault;
      win.__nlmOrigPreventDefault = origPreventDefault;
      Object.defineProperty(Event.prototype, "preventDefault", {
        configurable: true,
        writable: true,
        value(this: Event) {
          if (this && this.type === "beforeunload") return;
          return origPreventDefault.call(this);
        }
      });
    }
  } catch {
    // Ignore
  }
  try {
    if (typeof BeforeUnloadEvent !== "undefined") {
      Object.defineProperty(BeforeUnloadEvent.prototype, "preventDefault", {
        configurable: true,
        writable: true,
        value: () => {}
      });
      Object.defineProperty(BeforeUnloadEvent.prototype, "returnValue", {
        configurable: true,
        get: () => "",
        set: () => {}
      });
    }
  } catch {
    // Ignore
  }
  try {
    Object.defineProperty(window, "onbeforeunload", {
      configurable: true,
      get: () => null,
      set: () => {}
    });
  } catch {
    // Ignore
  }
  try {
    const suppress = (e: Event): void => {
      e.stopImmediatePropagation();
    };
    window.addEventListener("beforeunload", suppress, true);
    document.addEventListener("beforeunload", suppress, true);
  } catch {
    // Ignore
  }
}

function getState(): ColabBridgeState {
  const win = window as WindowWithColab;
  if (!win.__nlmColabState) {
    win.__nlmColabState = {
      sessionId: "",
      bridgeToken: "",
      readyInfo: null,
      readySource: null,
      readyOrigin: "",
      fatalError: "",
      pending: new Map(),
      beforeUnloadDisabled: false
    };
  }
  return win.__nlmColabState;
}

function isValidOutputOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return u.protocol === "https:" && !u.port && u.hostname.endsWith(".googleusercontent.com");
  } catch {
    return false;
  }
}

function isTrustedOutputOrigin(origin: string, data: JsonRecord, state: ColabBridgeState): boolean {
  const tokenMatch =
    Boolean(state.sessionId) &&
    Boolean(state.bridgeToken) &&
    strVal(data["sessionId"]) === state.sessionId &&
    strVal(data["bridgeToken"]) === state.bridgeToken;
  if (!tokenMatch) return false;
  return isValidOutputOrigin(origin);
}

function postToOutputFrame(state: ColabBridgeState, payload: JsonRecord): boolean {
  if (state.readySource && "postMessage" in state.readySource && isValidOutputOrigin(state.readyOrigin)) {
    try {
      (state.readySource as Window).postMessage(payload, state.readyOrigin);
      return true;
    } catch {
      // Fallback to iframe scan
    }
  }
  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    try {
      if (!frame.contentWindow || !frame.src) continue;
      const frameUrl = new URL(frame.src);
      if (frameUrl.protocol === "https:" && !frameUrl.port && frameUrl.hostname.endsWith(".googleusercontent.com")) {
        frame.contentWindow.postMessage(payload, frameUrl.origin);
        return true;
      }
    } catch {
      // Ignore
    }
  }
  return false;
}

async function callKernelRpcOnce(
  state: ColabBridgeState,
  op: string,
  payload: JsonRecord,
  timeoutMs: number
): Promise<JsonRecord> {
  if (!state.sessionId || !state.bridgeToken) {
    throw new ColabBridgeError("COLAB_NOT_READY", "Colab 原生回调通道尚未初始化。");
  }
  const requestId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? `rpc_${crypto.randomUUID()}`
      : `rpc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const rawReply = await new Promise<JsonRecord>((resolve, reject) => {
    const t0 = performance.now();
    const timer = window.setTimeout(() => {
      state.pending.delete(requestId);
      reject(new ColabBridgeError("COLAB_RPC_TIMEOUT", `Colab 原生回调超时（${op}，${timeoutMs}ms）`));
    }, timeoutMs);
    state.pending.set(requestId, { resolve, reject, timer, t0 });
    const msg: JsonRecord = {
      channel: RPC_CHANNEL,
      type: "rpc",
      requestId,
      sessionId: state.sessionId,
      bridgeToken: state.bridgeToken,
      fnName: KERNEL_CALLBACK_FN,
      args: [state.bridgeToken, op, JSON.stringify(payload)]
    };
    if (!postToOutputFrame(state, msg)) {
      window.clearTimeout(timer);
      state.pending.delete(requestId);
      reject(new ColabBridgeError("COLAB_NO_OUTPUT_FRAME", "未找到 Colab 输出通道，请重新启动 Colab 后端。"));
    }
  });
  if (rawReply["ok"] === false) {
    throw new ColabBridgeError(
      "COLAB_KERNEL_ERROR",
      strVal(rawReply["error"]) || `Colab invokeFunction(${op}) 失败`
    );
  }
  const result = asRecord(rawReply["result"]);
  if (result["ok"] === false && strVal(result["error"])) {
    throw new ColabBridgeError("COLAB_ACTION_ERROR", strVal(result["error"]));
  }
  return result;
}

async function callKernelRpc(
  state: ColabBridgeState,
  op: string,
  payload: JsonRecord,
  timeoutMs: number
): Promise<JsonRecord> {
  const backoff = [400, 1000] as const;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await callKernelRpcOnce(state, op, payload, timeoutMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt < 2 && msg.includes("EMPTY_INVOKE_RESULT")) {
        await sleep(backoff[attempt] ?? 1000);
        continue;
      }
      throw err;
    }
  }
  throw new ColabBridgeError("EMPTY_INVOKE_RESULT", "Colab 内核未返回结果");
}

async function waitForReady(state: ColabBridgeState, timeoutMs: number): Promise<{ waitMs: number; readyInfo: JsonRecord }> {
  const t0 = performance.now();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    detectColabLoginRequired();
    const blocking = detectColabBlockingDialog();
    if (blocking) throw new ColabBridgeError(blocking.code, blocking.message);
    dismissRunAnywayDialogs();
    if (state.fatalError) throw new ColabBridgeError("COLAB_REMOTE_ERROR", state.fatalError);
    if (state.readyInfo && strVal(state.readyInfo["sessionId"]) === state.sessionId) {
      return {
        waitMs: Math.round((performance.now() - t0) * 100) / 100,
        readyInfo: state.readyInfo
      };
    }
    await sleep(200);
  }
  throw new ColabBridgeError(
    "COLAB_BRIDGE_TIMEOUT",
    `Colab 原生回调通道在 ${Math.round(timeoutMs / 1000)} 秒内未就绪（${readColabDiagnosticsSummary()}）`
  );
}

async function handleBootstrap(state: ColabBridgeState, params: JsonRecord): Promise<JsonRecord> {
  const bootT0 = performance.now();
  const sessionId = strVal(params["sessionId"]).trim();
  const bridgeToken = strVal(params["bridgeToken"]).trim();
  const code = strVal(params["code"]);
  const marker = strVal(params["marker"]);
  if (!sessionId || !bridgeToken || !code.trim()) {
    throw new ColabBridgeError("INVALID_PARAMS", "bootstrap 缺少 sessionId、bridgeToken 或启动脚本");
  }
  disableBeforeUnload(state);
  Object.assign(state, {
    sessionId,
    bridgeToken,
    readyInfo: null,
    readySource: null,
    readyOrigin: "",
    fatalError: ""
  });

  const editorTimeoutMs = Math.max(5_000, Math.min(120_000, numVal(params["editorTimeoutMs"], 40_000)));
  const readyTimeoutMs = Math.max(10_000, Math.min(180_000, numVal(params["readyTimeoutMs"], 90_000)));

  await waitForColabEditor(editorTimeoutMs);
  const inject = injectColabCode(code, marker);
  await sleep(150);

  const runBtn = findRunButton();
  if (!runBtn) throw new ColabBridgeError("COLAB_RUN_BUTTON_MISSING", "未找到 Colab 运行按钮。");
  if (isRunButtonRunning(runBtn)) {
    const idleDeadline = Date.now() + 2500;
    while (Date.now() < idleDeadline) {
      detectColabLoginRequired();
      const blocking = detectColabBlockingDialog();
      if (blocking) throw new ColabBridgeError(blocking.code, blocking.message);
      const liveBtn = findRunButton();
      if (!liveBtn || !isRunButtonRunning(liveBtn)) break;
      await sleep(200);
    }
  }
  const activeBtn = findRunButton();
  if (!activeBtn) throw new ColabBridgeError("COLAB_RUN_BUTTON_MISSING", "未找到 Colab 运行按钮。");
  if (isRunButtonRunning(activeBtn)) {
    activeBtn.click();
    await sleep(600);
  }
  const clickBtn = findRunButton();
  if (!clickBtn) throw new ColabBridgeError("COLAB_RUN_BUTTON_MISSING", "未找到 Colab 运行按钮。");
  if (!isRunButtonRunning(clickBtn)) {
    clickBtn.click();
  }
  await sleep(250);
  dismissRunAnywayDialogs();

  const ready = await waitForReady(state, readyTimeoutMs);
  const health = await callKernelRpc(state, "health", {}, 15_000);
  return {
    ok: true,
    sessionId,
    inject,
    readyWaitMs: ready.waitMs,
    totalColdStartMs: Math.round((performance.now() - bootT0) * 100) / 100,
    controlEvent: ready.readyInfo["controlEvent"] ?? null,
    health
  };
}

async function handleShutdown(state: ColabBridgeState, params: JsonRecord): Promise<JsonRecord> {
  const sid = strVal(params["sessionId"]).trim();
  const tok = strVal(params["bridgeToken"]).trim();
  if (sid) state.sessionId = sid;
  if (tok) state.bridgeToken = tok;
  disableBeforeUnload(state);
  const res = await callKernelRpc(state, "shutdown", {}, numVal(params["timeoutMs"], 10_000));
  let frontendUnassigned = false;
  try {
    const kernel = (window as WindowWithColab).colab?.global?.notebook?.kernel;
    if (typeof kernel?.unassignCurrentVm === "function") {
      frontendUnassigned = true;
      await Promise.race([Promise.resolve(kernel.unassignCurrentVm()).catch(() => {}), sleep(1_500)]);
    } else if (typeof kernel?.disconnect === "function") {
      await Promise.race([Promise.resolve(kernel.disconnect()).catch(() => {}), sleep(1_000)]);
    }
  } catch {
    // Ignore frontend unassign errors
  }
  clearInlineBeforeUnload();
  return { ok: true, accepted: Boolean(res["accepted"] ?? true), frontendUnassigned };
}

function installMainColabBridge(): void {
  const win = window as WindowWithColab;
  if (win.__nlmColabMainBridgeHooked) return;
  win.__nlmColabMainBridgeHooked = true;
  const state = getState();
  let boundHostToken = "";

  window.addEventListener("message", (evt: MessageEvent<unknown>) => {
    const data = asRecord(evt.data);
    const channel = strVal(data["channel"]);

    // 1. Outputframe -> Colab host messages
    if (channel === RPC_CHANNEL) {
      if (!isTrustedOutputOrigin(evt.origin, data, state)) return;
      const msgType = strVal(data["type"]);
      if (msgType === "ready" && strVal(data["sessionId"]) === state.sessionId) {
        state.readyInfo = data;
        state.readySource = evt.source;
        state.readyOrigin = evt.origin;
      } else if (msgType === "fatal" && strVal(data["sessionId"]) === state.sessionId) {
        const errText = strVal(data["error"]).trim();
        if (errText) state.fatalError = errText;
      } else if (msgType === "rpc_result") {
        const requestId = strVal(data["requestId"]);
        const entry = requestId ? state.pending.get(requestId) : undefined;
        if (!entry) return;
        window.clearTimeout(entry.timer);
        state.pending.delete(requestId);
        entry.resolve({
          ...data,
          parentRoundTripMs: Math.round((performance.now() - entry.t0) * 100) / 100
        });
      }
      return;
    }

    // 2. Isolated content script -> MAIN world commands
    if (channel === HOST_CHANNEL && evt.source === window && evt.origin === COLAB_ORIGIN && data["direction"] === "to-main") {
      const hostToken = strVal(data["hostToken"]);
      if (hostToken.length < 16) return;
      if (!boundHostToken) {
        boundHostToken = hostToken;
      } else if (hostToken !== boundHostToken) {
        return;
      }
      const requestId = strVal(data["requestId"]);
      const action = strVal(data["action"]);
      const params = asRecord(data["params"]);
      if (!requestId || !action) return;

      const reply = (ok: boolean, result?: unknown, error?: string, code?: string): void => {
        window.postMessage(
          {
            channel: HOST_CHANNEL,
            direction: "to-isolated",
            hostToken: boundHostToken,
            requestId,
            ok,
            result,
            error,
            code
          },
          COLAB_ORIGIN
        );
      };

      const run = async (): Promise<unknown> => {
        if (action === "ping") {
          return { ok: true, ready: Boolean(state.readyInfo), sessionId: state.sessionId };
        }
        if (action === "bootstrap") {
          return handleBootstrap(state, params);
        }
        if (action === "rpc") {
          const sid = strVal(params["sessionId"]).trim();
          const tok = strVal(params["bridgeToken"]).trim();
          if (sid) state.sessionId = sid;
          if (tok) state.bridgeToken = tok;
          const op = strVal(params["op"]).trim();
          const payload = asRecord(params["payload"]);
          const timeoutMs = numVal(params["timeoutMs"], 25_000);
          return callKernelRpc(state, op, payload, timeoutMs);
        }
        if (action === "shutdown") {
          return handleShutdown(state, params);
        }
        throw new ColabBridgeError("UNKNOWN_ACTION", `未知 Colab 操作：${action}`);
      };

      run()
        .then((result) => reply(true, result))
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          const code = err instanceof ColabBridgeError ? err.code : undefined;
          reply(false, undefined, message, code);
        });
    }
  });
}

installMainColabBridge();
export {};
