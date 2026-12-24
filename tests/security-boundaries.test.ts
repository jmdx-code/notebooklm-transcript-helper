import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { callColabControl } from "../src/scopes/background/colabService";
import { uploadImageToGyazo } from "../src/scopes/background/gyazoService";

const notebookId = "06e086f5-8249-4ec2-945c-b710620cdbc8";
const notebookUrl = `https://notebooklm.google.com/notebook/${notebookId}`;
let listener: any;
let fetchCalls = 0;
let storageReads = 0;
const previousChrome = globalThis.chrome;
const runtimeStorage: Record<string, any> = {};
let helperTabs: any[] = [];
let colabTabResponse: (() => Promise<any>) = async () => null;
const previousLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
Object.defineProperty(navigator, "locks", { configurable: true, value: {
  async request(_name: string, _options: unknown, work: () => Promise<void>) { await work(); }
} });
globalThis.chrome = {
  runtime: { id: "test-extension", getURL(path: string) { return `chrome-extension://test-extension${path}`; },
    onMessage: { addListener(fn: any) { listener = fn; } } },
  tabs: { onRemoved: { addListener() {} }, async get() { return { url: notebookUrl }; },
    async query() { return helperTabs; },
    async sendMessage(_tabId: number, _message: unknown, options: any) {
      assert.equal(options.frameId, 0);
      return colabTabResponse();
    } },
  storage: { session: {
    async get(key: string) { return { [key]: runtimeStorage[key] }; },
    async set(values: Record<string, any>) { Object.assign(runtimeStorage, values); },
    async remove(key: string) { delete runtimeStorage[key]; }
  }, local: { get(_keys: unknown, callback: (value: any) => void) { storageReads++; callback({ nlmSheetApiSettings: {
    deploymentUrl: "https://script.google.com/macros/s/test/exec", databaseUrl: "", gyazoToken: "secret-gyazo-token-123456"
  } }); } } }
} as any;
// The package only publishes a bundler `module` entry. Resolve that same entry
// for Node without changing the installed dependency or production imports.
const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "@webextkits/storage-local") return {
    url: new URL("../node_modules/@webextkits/storage-local/dist/index.js", import.meta.url).href,
    shortCircuit: true
  };
  return nextResolve(specifier, context);
} });
const { registerMessages } = await import("../src/scopes/background/messages");
hooks.deregister();
registerMessages();
test.after(() => {
  globalThis.chrome = previousChrome;
  if (previousLocks) Object.defineProperty(navigator, "locks", previousLocks);
  else delete (navigator as any).locks;
});

function send(action: string, payload: unknown, sender: any): Promise<any> {
  return new Promise(resolve => listener({ channel: "nlm-transcript-background", action, payload }, sender, resolve));
}
const notebookSender = { id: "test-extension", url: notebookUrl, frameId: 0, tab: { id: 7 } };

test("sheet writes reject Colab, output frames, missing identity and foreign extensions before reading settings or sending data", { timeout: 5000 }, async () => {
  const originalFetch = globalThis.fetch;
  fetchCalls = storageReads = 0;
  globalThis.fetch = (async () => { fetchCalls++; return Response.json({ ok: true }); }) as any;
  try {
    for (const sender of [
      { ...notebookSender, url: "https://colab.research.google.com/" },
      { ...notebookSender, url: "https://frame.googleusercontent.com/outputframe.html" },
      { ...notebookSender, frameId: 1 },
      { ...notebookSender, id: undefined },
      { ...notebookSender, id: "foreign-extension" }
    ]) assert.equal((await send("upsertSheet", {}, sender)).ok, false);
    assert.equal(storageReads, 0);
    assert.equal(fetchCalls, 0);
    const response = await send("upsertSheet", {
      databaseUrl: "https://docs.google.com/spreadsheets/d/test/edit#gid=0",
      records: [{ post_id: "test", audio_content: "text", audio_content_zh: "" }]
    }, notebookSender);
    assert.equal(response.ok, true);
    assert.equal(fetchCalls, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("all legacy job operations reject access to a different notebook before opening IndexedDB", async () => {
  const otherId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  for (const action of ["loadFacebookJob", "saveFacebookJob", "updateFacebookJobActiveSources", "updateFacebookJobProgress", "clearFacebookJob"]) {
    const response = await send(action, { notebookId: otherId, job: { notebookId: otherId }, progress: { notebookId: otherId } }, notebookSender);
    assert.equal(response.ok, false);
    assert.match(response.error, /不匹配/);
  }
});

test("Colab control POST and result GET prohibit redirects and omit browser credentials", async () => {
  const originalFetch = globalThis.fetch;
  const calls: RequestInit[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    calls.push(init);
    return init.method === "POST" ? Response.json({ event_id: "test-event-id" })
      : new Response('event: complete\ndata: [{"ok":true}]\n\n');
  }) as any;
  try {
    assert.deepEqual(await callColabControl({ baseUrl: "https://test.trycloudflare.com", token: "x".repeat(48), apiName: "health", data: [] }), { ok: true });
    assert.equal(calls.length, 2);
    for (const init of calls) {
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "omit");
    }
  } finally { globalThis.fetch = originalFetch; }
});

const sessionId = "nlm-123456789012";
const controlEvent = { event_id: "control-event-123", type: "control", protocol: 1,
  session_id: sessionId, base_url: "https://test.trycloudflare.com", token: "x".repeat(48), capabilities: ["shutdown"] };
function seedRuntime(url = `https://colab.research.google.com/notebooks/empty.ipynb?nlm_session=${sessionId}`) {
  runtimeStorage.nlmColabRuntime = { tabId: 42, sessionId, state: "ready",
    startedAt: Date.now() - 600_000, lastSeenAt: Date.now() - 600_000, controlEvent };
  helperTabs = [{ id: 42, url }];
}
function healthyFetch(_url: any, init: RequestInit) {
  return Promise.resolve(init.method === "POST" ? Response.json({ event_id: "health-event-123" })
    : new Response(`event: complete\ndata: [${JSON.stringify({ok: true, protocol: 1, sessionId, capabilities: ["shutdown"]})}]\n\n`));
}
test("a frozen background Colab tab reuses session storage and verifies the Python backend", { timeout: 5000 }, async () => {
  const originalFetch = globalThis.fetch;
  seedRuntime();
  colabTabResponse = () => new Promise(() => {});
  globalThis.fetch = healthyFetch as any;
  try {
    const response = await send("findReusableColabRuntime", {}, notebookSender);
    assert.equal(response.ok, true);
    assert.deepEqual(response.result, controlEvent);
    assert.equal(runtimeStorage.nlmColabRuntime.state, "ready");
  } finally { globalThis.fetch = originalFetch; colabTabResponse = async () => null; }
});
test("temporary tunnel failure retains the saved control event for a subsequent retry", async () => {
  const originalFetch = globalThis.fetch;
  seedRuntime();
  globalThis.fetch = (async () => new Response("unauthorized", {status: 401})) as any;
  try {
    const failed = await send("findReusableColabRuntime", {}, notebookSender);
    assert.equal(failed.ok, false);
    assert.match(failed.error, /已启动.*暂时无法连接/);
    assert.equal(runtimeStorage.nlmColabRuntime.state, "stale");
    assert.deepEqual(runtimeStorage.nlmColabRuntime.controlEvent, controlEvent);
    globalThis.fetch = healthyFetch as any;
    assert.equal((await send("findReusableColabRuntime", {}, notebookSender)).ok, true);
  } finally { globalThis.fetch = originalFetch; }
});
test("saved Colab tab survives URL rewriting but never reuses credentials for a different session", async () => {
  const originalFetch = globalThis.fetch;
  seedRuntime("https://colab.research.google.com/notebooks/empty.ipynb");
  globalThis.fetch = healthyFetch as any;
  try {
    assert.equal((await send("findReusableColabRuntime", {}, notebookSender)).ok, true);
    colabTabResponse = async () => ({sessionId: "nlm-other123456789", event: null});
    let fetched = false;
    globalThis.fetch = (async () => { fetched = true; throw new Error("unexpected fetch"); }) as any;
    assert.equal((await send("findReusableColabRuntime", {}, notebookSender)).ok, false);
    assert.equal(fetched, false);
    helperTabs = [];
    assert.equal((await send("findReusableColabRuntime", {}, notebookSender)).ok, false);
  } finally { globalThis.fetch = originalFetch; colabTabResponse = async () => null; }
});
test("control events from a validated Colab relay persist in browser session storage", async () => {
  seedRuntime();
  delete runtimeStorage.nlmColabRuntime.controlEvent;
  helperTabs = [];
  const response = await send("relayColabEvent", { sessionId, targetTabId: null, event: controlEvent },
    { id: "test-extension", url: "https://colab.research.google.com/notebooks/empty.ipynb", frameId: 0, tab: {id: 42} });
  assert.equal(response.ok, true);
  assert.deepEqual(runtimeStorage.nlmColabRuntime.controlEvent, controlEvent);
});
test("popup status verifies the saved endpoint even when the Colab page has no response", async () => {
  const originalFetch = globalThis.fetch;
  seedRuntime();
  globalThis.fetch = healthyFetch as any;
  try {
    const result = await send("getColabRuntimeStatus", {},
      {id: "test-extension", url: "chrome-extension://test-extension/src/scopes/popup/index.html"});
    assert.equal(result.ok, true);
    assert.equal(result.result.state, "ready");
    assert.equal(result.result.canStop, true);
  } finally { globalThis.fetch = originalFetch; }
});
test("starting an existing backend does not navigate or restart it on a temporary health failure", async () => {
  const originalFetch = globalThis.fetch;
  seedRuntime();
  globalThis.fetch = (async () => new Response("unauthorized", {status: 401})) as any;
  try {
    const result = await send("startColabRuntime", {},
      {id: "test-extension", url: "chrome-extension://test-extension/src/scopes/popup/index.html"});
    assert.equal(result.ok, false);
    assert.match(result.error, /未重新启动运行时/);
    assert.deepEqual(runtimeStorage.nlmColabRuntime.controlEvent, controlEvent);
  } finally { globalThis.fetch = originalFetch; }
});

test("an open helper tab without a control event reports pending or failed, never not-started", async () => {
  seedRuntime();
  delete runtimeStorage.nlmColabRuntime;
  try {
    colabTabResponse = async () => ({sessionId, state: "starting"});
    const pending = await send("findReusableColabRuntime", {}, notebookSender);
    assert.equal(pending.ok, false);
    assert.match(pending.error, /页面已打开.*尚未确认就绪/);
    colabTabResponse = async () => ({sessionId, state: "failed"});
    const failed = await send("findReusableColabRuntime", {}, notebookSender);
    assert.match(failed.error, /页面已打开.*启动失败/);
    helperTabs = [];
    assert.equal((await send("findReusableColabRuntime", {}, notebookSender)).result, null);
  } finally { colabTabResponse = async () => null; }
});

test("translateGoogle rejects non-NotebookLM senders before opening translate tab", async () => {
  for (const sender of [
    { ...notebookSender, url: "https://colab.research.google.com/" },
    { ...notebookSender, url: "https://translate.google.com/" },
    { ...notebookSender, frameId: 1 },
    { ...notebookSender, id: "foreign-extension" }
  ]) {
    const res = await send("translateGoogle", { texts: ["hello"], targetLang: "简体中文" }, sender);
    assert.equal(res.ok, false);
  }
});

test("native-callback Colab control routes RPCs directly to the Colab tab with frameId 0", async () => {
  const nativeControl = {
    event_id: "native-ctrl-1",
    type: "control",
    protocol: 1,
    session_id: sessionId,
    base_url: `native-callback://colab/${sessionId}`,
    token: "n".repeat(48),
    capabilities: ["shutdown", "download:instagram", "download:tiktok", "native-callback"]
  };
  runtimeStorage.nlmColabRuntime = {
    tabId: 42,
    sessionId,
    state: "ready",
    startedAt: Date.now() - 1000,
    lastSeenAt: Date.now(),
    controlEvent: nativeControl
  };
  helperTabs = [{ id: 42, url: `https://colab.research.google.com/notebooks/empty.ipynb?nlm_session=${sessionId}` }];
  const originalSendMessage = chrome.tabs.sendMessage;
  const tabMessages: any[] = [];
  chrome.tabs.sendMessage = (async (_tabId: number, message: any, opts: any) => {
    assert.equal(opts.frameId, 0);
    tabMessages.push(message);
    if (message.channel === "nlm-colab-runtime-query") {
      return { sessionId, event: nativeControl, state: "ready", startedAt: Date.now() - 1000 };
    }
    if (message.channel === "nlm-colab-rpc-tab" && message.apiName === "health") {
      return { ok: true, result: { ok: true, protocol: 1, sessionId, capabilities: ["shutdown", "native-callback"] } };
    }
    return { ok: true, result: { ok: true } };
  }) as any;
  try {
    const found = await send("findReusableColabRuntime", {}, notebookSender);
    assert.equal(found.ok, true);
    assert.equal(found.result.base_url, `native-callback://colab/${sessionId}`);
    const rpc = await send("callColab", {
      baseUrl: nativeControl.base_url,
      token: nativeControl.token,
      apiName: "health",
      data: []
    }, notebookSender);
    assert.equal(rpc.ok, true);
    assert.equal(rpc.result.ok, true);
    assert.ok(tabMessages.some((m) => m.channel === "nlm-colab-rpc-tab" && m.apiName === "health"));
  } finally {
    chrome.tabs.sendMessage = originalSendMessage;
  }
});

test("a temporary 502 during health checking recovers automatically before accepting work", async () => {
  const originalFetch = globalThis.fetch;
  seedRuntime();
  let posts = 0;
  globalThis.fetch = ((url: any, init: RequestInit) => {
    if (init.method === "POST" && ++posts <= 2) return Promise.resolve(new Response("bad gateway", {status: 502}));
    return healthyFetch(url, init);
  }) as any;
  try {
    assert.equal((await send("findReusableColabRuntime", {}, notebookSender)).ok, true);
    assert.equal(posts, 3);
    assert.equal(runtimeStorage.nlmColabRuntime.state, "ready");
  } finally { globalThis.fetch = originalFetch; }
});

test("uploadGyazo rejects non-NotebookLM senders and never exposes tokens in error messages", async () => {
  const originalFetch = globalThis.fetch;
  fetchCalls = storageReads = 0;
  let capturedInit: RequestInit | undefined;
  globalThis.fetch = (async (_url: any, init: RequestInit) => {
    fetchCalls++;
    capturedInit = init;
    return Response.json({ url: "https://i.gyazo.com/0123456789abcdef0123456789abcdef.jpg" });
  }) as any;
  const sampleDataUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";
  try {
    for (const sender of [
      { ...notebookSender, url: "https://colab.research.google.com/" },
      { ...notebookSender, url: "https://frame.googleusercontent.com/outputframe.html" },
      { ...notebookSender, frameId: 1 },
      { ...notebookSender, id: "foreign-extension" }
    ]) {
      assert.equal((await send("uploadGyazo", { dataUrl: sampleDataUrl, filename: "test.jpg" }, sender)).ok, false);
    }
    assert.equal(storageReads, 0);
    assert.equal(fetchCalls, 0);

    const okRes = await send("uploadGyazo", { dataUrl: sampleDataUrl, filename: "clip.jpg" }, notebookSender);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.result.url, "https://i.gyazo.com/0123456789abcdef0123456789abcdef.jpg");
    assert.equal(capturedInit?.credentials, "omit");
    assert.equal(capturedInit?.redirect, "error");

    // Multi-token failover & token masking
    let attempt = 0;
    const failoverRes = await uploadImageToGyazo(
      { dataUrl: sampleDataUrl, filename: "clip.jpg" },
      "bad-token-aaaaaa, good-token-bbbbbb",
      (async () => {
        attempt += 1;
        if (attempt === 1) return new Response("denied bad-token-aaaaaa", { status: 401 });
        return Response.json({ url: "https://i.gyazo.com/fedcba9876543210fedcba9876543210.jpg" });
      }) as any
    );
    assert.equal(attempt, 2);
    assert.equal(failoverRes.url, "https://i.gyazo.com/fedcba9876543210fedcba9876543210.jpg");

    await assert.rejects(
      () =>
        uploadImageToGyazo(
          { dataUrl: sampleDataUrl },
          "super-secret-token-xyz",
          (async () => new Response("rejected super-secret-token-xyz", { status: 500 })) as any
        ),
      (err: any) => !String(err?.message || "").includes("super-secret-token-xyz")
    );

    await assert.rejects(
      () =>
        uploadImageToGyazo(
          { dataUrl: sampleDataUrl },
          "valid-token-123456",
          (async () => Response.json({ url: "https://evil.example.com/fake.jpg" })) as any
        ),
      /非官方域名/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
