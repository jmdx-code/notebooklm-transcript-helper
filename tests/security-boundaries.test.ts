import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { callColabControl } from "../src/scopes/background/colabService";

const notebookId = "06e086f5-8249-4ec2-945c-b710620cdbc8";
const notebookUrl = `https://notebooklm.google.com/notebook/${notebookId}`;
let listener: any;
let fetchCalls = 0;
let storageReads = 0;
const previousChrome = globalThis.chrome;
const previousLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
Object.defineProperty(navigator, "locks", { configurable: true, value: {
  async request(_name: string, _options: unknown, work: () => Promise<void>) { await work(); }
} });
globalThis.chrome = {
  runtime: { id: "test-extension", onMessage: { addListener(fn: any) { listener = fn; } } },
  tabs: { onRemoved: { addListener() {} }, async get() { return { url: notebookUrl }; } },
  storage: { local: { get(_keys: unknown, callback: (value: any) => void) { storageReads++; callback({ nlmSheetApiSettings: {
    deploymentUrl: "https://script.google.com/macros/s/test/exec", databaseUrl: ""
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
