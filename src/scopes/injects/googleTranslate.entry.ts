type JsonRecord = Record<string, unknown>;

const HOST_CHANNEL = "nlm-gt-host-bridge";
const TRANSLATE_ORIGIN = "https://translate.google.com";
const DEFAULT_BL = "boq_translate-webserver_20260101.00_p0";
const BATCH_CHUNK_SIZE = 20;

const VERIFICATION_TEXT_PATTERNS: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }> = [
  { rule: "unusual traffic", pattern: /our systems have detected unusual traffic|unusual\s+traffic\s+from\s+your\s+computer/i },
  { rule: "verify you are human", pattern: /verify\s+(?:that\s+)?you\s+are\s+(?:a\s+)?human/i },
  { rule: "异常流量", pattern: /检测到(?:来自您计算机网络的)?异常流量/ },
  { rule: "人机身份验证", pattern: /人机(?:身份)?验证/ }
];

function detectGoogleTranslateGate(url: string, bodyText: string, hasCaptchaDom = false) {
  if (/\/sorry\/index/i.test(String(url || ""))) {
    return {
      blocked: true,
      message: "VERIFICATION_REQUIRED: Google 翻译触发人机验证（/sorry/index），请先在 Google 翻译标签页手动完成验证后重试。"
    };
  }
  if (hasCaptchaDom) {
    return {
      blocked: true,
      message: "VERIFICATION_REQUIRED: Google 翻译页面出现人机验证组件，请先在 Google 翻译标签页手动完成验证后重试。"
    };
  }
  const safeBody = String(bodyText || "");
  if (/^\s*\)\]\}'/.test(safeBody)) {
    return { blocked: false, message: null };
  }
  for (const entry of VERIFICATION_TEXT_PATTERNS) {
    if (entry.pattern.test(safeBody)) {
      return {
        blocked: true,
        message: `VERIFICATION_REQUIRED: Google 翻译触发人机验证（${entry.rule}），请先在 Google 翻译标签页手动完成验证后重试。`
      };
    }
  }
  return { blocked: false, message: null };
}

interface WindowWithTranslate extends Window {
  __nlmGtMainBridgeHooked?: boolean;
  WIZ_global_data?: Record<string, unknown>;
}

class TranslateBridgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TranslateBridgeError";
    this.code = code;
  }
}

let reqCounter = 100000 + Math.floor(Math.random() * 50000);
const nextReqId = (): number => (reqCounter += 1000);

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function strVal(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function readWizContext() {
  const wiz = (window as WindowWithTranslate).WIZ_global_data ?? {};
  const rawSid = wiz["FdrFJe"];
  const rawHl = wiz["QrtxK"];
  return {
    at: typeof wiz["SNlM0e"] === "string" ? wiz["SNlM0e"].trim() : "",
    bl: typeof wiz["cfb2h"] === "string" && wiz["cfb2h"] ? wiz["cfb2h"] : DEFAULT_BL,
    sid: rawSid !== undefined && rawSid !== null ? String(rawSid) : "",
    hl:
      typeof rawHl === "string" && rawHl.trim()
        ? rawHl.trim()
        : document.documentElement?.lang || "zh-CN"
  };
}

function checkGateSnapshot() {
  const href = window.location.href;
  const title = (document.title ?? "").trim();
  const bodyText = (document.body?.innerText ?? "").slice(0, 4000);
  const hasCaptchaDom = Boolean(
    document.querySelector(
      'iframe[src*="recaptcha"], .g-recaptcha, #captcha-form, form[action*="/sorry/"], [data-sitekey]'
    )
  );
  const gate = detectGoogleTranslateGate(href, `${title}\n${bodyText}`, hasCaptchaDom);
  if (gate.blocked) {
    throw new TranslateBridgeError("VERIFICATION_REQUIRED", gate.message || "Google 翻译触发人机验证。");
  }

  if (
    href.includes("accounts.google.com") ||
    /^(?:Sign in|登录)(?:\s*[-–—|]|$)/i.test(title) ||
    (title.includes("Google Accounts") && !href.includes("translate.google.com"))
  ) {
    throw new TranslateBridgeError("LOGIN_REQUIRED", "Google 翻译跳转到登录页，请先完成登录后重试。");
  }

  const wiz = readWizContext();
  return {
    ok: true as const,
    url: href,
    title,
    readyState: document.readyState,
    loggedIn: Boolean(wiz.at)
  };
}

async function postBatchExecute(
  calls: ReadonlyArray<readonly [string, string, null, string]>
): Promise<{ ok: boolean; status: number; rawText: string }> {
  const wiz = readWizContext();
  const qs = new URLSearchParams({
    rpcids: "MkEWBc",
    "source-path": window.location.pathname || "/",
    bl: wiz.bl,
    hl: wiz.hl,
    "soc-app": "1",
    "soc-platform": "1",
    "soc-device": "1",
    _reqid: String(nextReqId()),
    rt: "c"
  });
  if (wiz.sid) {
    qs.set("f.sid", wiz.sid);
  }

  const form = new URLSearchParams();
  form.set("f.req", JSON.stringify([calls]));
  if (wiz.at) {
    form.set("at", wiz.at);
  }

  const resp = await fetch(`/_/TranslateWebserverUi/data/batchexecute?${qs.toString()}`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      "X-Same-Domain": "1"
    },
    body: form.toString()
  });

  if (resp.redirected) {
    const redirectGate = detectGoogleTranslateGate(resp.url, "");
    if (redirectGate.blocked) {
      throw new TranslateBridgeError("VERIFICATION_REQUIRED", redirectGate.message || "Google 翻译触发人机验证。");
    }
    if (resp.url.includes("accounts.google.com")) {
      throw new TranslateBridgeError("LOGIN_REQUIRED", "Google 翻译请求被重定向至登录页，请先登录后重试。");
    }
  }

  const rawText = await resp.text();
  const bodyGate = detectGoogleTranslateGate(resp.url || window.location.href, rawText);
  if (bodyGate.blocked) {
    throw new TranslateBridgeError("VERIFICATION_REQUIRED", bodyGate.message || "Google 翻译触发人机验证。");
  }
  return { ok: resp.ok, status: resp.status, rawText };
}

async function handleTranslateBatch(params: JsonRecord) {
  checkGateSnapshot();
  const rawTexts = params["texts"];
  if (!Array.isArray(rawTexts)) {
    throw new TranslateBridgeError("INVALID_PARAMS", "Google 翻译请求缺少 texts 数组。");
  }
  const texts = rawTexts.map((item) => (typeof item === "string" ? item : String(item ?? "")));
  if (texts.length === 0) {
    return { ok: true, status: 200, rawText: "", rawTexts: [] };
  }

  const sourceLang = strVal(params["sourceLang"], "auto").trim() || "auto";
  const targetLang = strVal(params["targetLang"], "zh-CN").trim() || "zh-CN";

  const rawResponses: string[] = [];
  let allOk = true;
  let lastStatus = 200;
  const totalChunks = Math.ceil(texts.length / BATCH_CHUNK_SIZE);

  for (let start = 0; start < texts.length; start += BATCH_CHUNK_SIZE) {
    const chunk = texts.slice(start, start + BATCH_CHUNK_SIZE);
    const singleGeneric = totalChunks === 1 && chunk.length === 1;
    const calls = chunk.map((text, idx): readonly [string, string, null, string] => [
      "MkEWBc",
      JSON.stringify([[text, sourceLang, targetLang, true], [null]]),
      null,
      singleGeneric ? "generic" : String(idx + 1)
    ]);
    const res = await postBatchExecute(calls);
    rawResponses.push(res.rawText);
    lastStatus = res.status;
    if (!res.ok) {
      allOk = false;
    }
  }

  return {
    ok: allOk,
    status: lastStatus,
    rawText: rawResponses[0] ?? "",
    ...(rawResponses.length > 1 ? { rawTexts: rawResponses } : {})
  };
}

function installMainGoogleTranslateBridge(): void {
  const win = window as WindowWithTranslate;
  if (win.__nlmGtMainBridgeHooked) return;
  win.__nlmGtMainBridgeHooked = true;
  let boundHostToken = "";

  window.addEventListener("message", (evt: MessageEvent<unknown>) => {
    if (evt.source !== window || evt.origin !== TRANSLATE_ORIGIN) return;
    const data = asRecord(evt.data);
    if (strVal(data["channel"]) !== HOST_CHANNEL || strVal(data["direction"]) !== "to-main") return;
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
        TRANSLATE_ORIGIN
      );
    };

    const run = async (): Promise<unknown> => {
      if (action === "ping") {
        return {
          ok: true,
          url: window.location.href,
          title: document.title,
          readyState: document.readyState
        };
      }
      if (action === "checkGate") {
        return checkGateSnapshot();
      }
      if (action === "translateBatch") {
        return handleTranslateBatch(params);
      }
      throw new TranslateBridgeError("UNKNOWN_ACTION", `未知 Google 翻译操作：${action}`);
    };

    run()
      .then((result) => reply(true, result))
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        const code = err instanceof TranslateBridgeError ? err.code : undefined;
        reply(false, undefined, message, code);
      });
  });
}

installMainGoogleTranslateBridge();
export {};
