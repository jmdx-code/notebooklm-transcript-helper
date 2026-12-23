import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { applyWorkspaceCommand, emptyWorkspace, newRow, taskComplete, type RecordRow } from "../src/lib/recordWorkspace";
import type { ConcurrentPipelineContext } from "../src/scopes/content/concurrentPipeline";
import type { PipelineOptions } from "../src/scopes/content/workspacePipeline";

registerHooks({
  resolve(specifier, context, next) {
    return next(
      specifier === "@webextkits/storage-local"
        ? new URL("../node_modules/@webextkits/storage-local/dist/index.js", import.meta.url).href
        : specifier,
      context
    );
  }
});

const { runConcurrentPipeline } = await import("../src/scopes/content/concurrentPipeline");

function createTestStore(rows: RecordRow[]) {
  let state = { ...emptyWorkspace("nb-test"), rows };
  return {
    notebookId: "nb-test",
    get state() {
      return state;
    },
    row(id: string) {
      return state.rows.find((r) => r.rowId === id)!;
    },
    async command(command: any) {
      state = applyWorkspaceCommand(state, command, 1);
    }
  };
}

const baseOptions: PipelineOptions = {
  translate: true,
  translateProvider: "google",
  targetLang: "简体中文",
  translationBatch: 5,
  batchSize: 10,
  autoDelete: true,
  autoRegister: false,
  databaseUrl: ""
};

test("3-stage pipeline overlaps downloads, uploads, transcriptions, and Google translations without batch barriers", async () => {
  const rows = [1, 2, 3, 4].map((i) => ({
    ...newRow(`vid_${i}`, `https://www.facebook.com/reel/10000000000000${i}`, `r${i}`),
    requirements: { ...baseOptions }
  }));
  const store = createTestStore(rows);
  let paused = false;

  const events: string[] = [];
  let maxConcurrentDownloads = 0;
  let activeDownloads = 0;
  let sourceSeq = 0;
  const sourceStates = new Map<string, { ready: boolean; failed: boolean; sourceName: string; rowId: string }>();
  const jobs = new Map<string, { status: string; result?: any; error?: string }>();
  let releaseSlowRow2!: () => void;
  const slowRow2Ready = new Promise<void>((resolve) => {
    releaseSlowRow2 = resolve;
  });

  const ctx: ConcurrentPipelineContext = {
    store: store as any,
    runId: "run-1",
    options: baseOptions,
    ids: rows.map((r) => r.rowId),
    initialSourceCount: 0,
    colabControl: {
      event_id: "ctrl-1",
      type: "control",
      protocol: 1,
      session_id: "nlm-123456789012",
      base_url: "native-callback://colab/nlm-123456789012",
      token: "t".repeat(48),
      capabilities: ["shutdown", "native-callback", "streaming-jobs"]
    },
    isPaused: () => paused,
    requestPause: () => {
      paused = true;
    },
    guard: () => undefined,
    patch: async (id, patch, automaticId) => {
      await store.command({ type: "result", rowId: id, patch, automaticId });
    },
    extracted: async (id, record) => {
      await store.command({
        type: "result",
        rowId: id,
        patch: {
          sourceId: record.sourceId,
          sourceName: record.sourceName,
          sourceOriginalName: record.sourceName,
          transcript: record.transcript,
          phase: "done",
          error: "",
          note: ""
        }
      });
    },
    api: async (action, payload = {}) => {
      if (action === "prepare-remote-media-source") {
        const sourceId = `src-${++sourceSeq}`;
        return { sourceId, uploadUrl: `https://notebooklm.google.com/upload/${sourceId}` };
      }
      if (action === "get-source-summary") {
        const statuses: Record<string, { ready: boolean; failed: boolean; sourceName: string }> = {};
        for (const [sid, st] of sourceStates) {
          statuses[sid] = { ready: st.ready, failed: st.failed, sourceName: st.sourceName };
        }
        return { totalSources: sourceStates.size, sourceIds: [...sourceStates.keys()], statuses };
      }
      if (action === "extract-existing-sources") {
        const sid = payload.sourceIds[0];
        const st = sourceStates.get(sid)!;
        events.push(`extracted:${st.rowId}`);
        return { records: [{ sourceId: sid, sourceName: st.sourceName, transcript: `Transcript for ${st.rowId}` }] };
      }
      if (action === "delete-sources") {
        const deleted: string[] = [];
        for (const sid of payload.sourceIds) {
          const st = sourceStates.get(sid);
          if (st) {
            events.push(`deleted:${st.rowId}`);
            sourceStates.delete(sid);
          }
          deleted.push(sid);
        }
        return { deleted, failed: [] };
      }
      throw new Error(`Unexpected API ${action}`);
    },
    downloadDrive: async () => {
      throw new Error("unexpected drive");
    },
    callColab: async (apiName, data) => {
      const arg = (data[0] || {}) as any;
      if (apiName === "prepare_download") {
        const jobId = `dl-${arg.postId}`;
        activeDownloads += 1;
        maxConcurrentDownloads = Math.max(maxConcurrentDownloads, activeDownloads);
        jobs.set(jobId, { status: "running" });
        setTimeout(() => {
          activeDownloads -= 1;
          jobs.set(jobId, {
            status: "done",
            result: { preparedId: `prep-${arg.postId}`, fileName: `${arg.postId}.m4a`, mimeType: "audio/mp4", size: 1024 }
          });
        }, 15);
        return { ok: true, jobId };
      }
      if (apiName === "upload_prepared") {
        const jobId = `up-${arg.sourceId}`;
        const rowId = arg.preparedId.replace("prep-vid_", "r");
        jobs.set(jobId, { status: "done", result: { ok: true, sourceId: arg.sourceId } });
        sourceStates.set(arg.sourceId, {
          ready: rowId !== "r2",
          failed: false,
          sourceName: `${rowId}.m4a`,
          rowId
        });
        if (rowId === "r2") {
          void slowRow2Ready.then(() => {
            const st = sourceStates.get(arg.sourceId);
            if (st) st.ready = true;
          });
        }
        return { ok: true, jobId };
      }
      if (apiName === "poll_job") {
        return { ok: true, ...(jobs.get(arg.jobId) || { status: "error", error: "missing" }) };
      }
      if (apiName === "discard_prepared") {
        return { ok: true, discarded: true };
      }
      throw new Error(`Unexpected Colab ${apiName}`);
    },
    translateGoogle: async (batchRows, _lang, _paused, checkpoint) => {
      const out = new Map<string, string>();
      for (const r of batchRows) {
        events.push(`translated:${r.rowId}`);
        await checkpoint(r.rowId, `译文:${r.rowId}`);
        out.set(r.rowId, `译文:${r.rowId}`);
        // Once r1 is translated while r2 is still slow-transcribing, release r2!
        if (r.rowId === "r1") {
          assert.equal(store.row("r2").transcript, "", "r1 should translate BEFORE slow r2 finishes transcribing");
          releaseSlowRow2();
        }
      }
      return out;
    },
    translateNotebook: async () => new Map(),
    registerRows: async () => undefined,
    report: () => undefined,
    setTransientStatus: () => undefined,
    timing: { colabPollMs: 10, sourcePollMs: 20, googleCoalesceMs: 10 }
  };

  await runConcurrentPipeline(ctx);

  assert.ok(maxConcurrentDownloads >= 2, `Expected concurrent Colab downloads, got ${maxConcurrentDownloads}`);
  for (const r of rows) {
    const live = store.row(r.rowId);
    assert.equal(taskComplete(live), true, `${r.rowId} should be complete`);
    assert.equal(live.translation, `译文:${r.rowId}`);
    assert.equal(live.sourceDeleted, true);
  }
  assert.ok(events.indexOf("translated:r1") < events.indexOf("extracted:r2"), "r1 must finish translation before slow r2 finishes extraction");
});

test("3-stage pipeline enforces 50-source backpressure and recycles slots via auto-delete", async () => {
  const rows = [1, 2, 3].map((i) => ({
    ...newRow(`d_${i}`, `https://drive.google.com/file/d/1234567890abc${i}/view`, `d${i}`),
    requirements: { ...baseOptions }
  }));
  const store = createTestStore(rows);
  let paused = false;
  let activeNotebookSources = 49; // Only 1 free slot initially!
  let peakNotebookSources = 49;
  const sourceStates = new Map<string, { ready: boolean; failed: boolean; sourceName: string }>();
  let seq = 0;

  await runConcurrentPipeline({
    store: store as any,
    runId: "run-bp",
    options: baseOptions,
    ids: rows.map((r) => r.rowId),
    initialSourceCount: activeNotebookSources,
    colabControl: null,
    isPaused: () => paused,
    requestPause: () => {
      paused = true;
    },
    guard: () => undefined,
    patch: async (id, patch, automaticId) => {
      await store.command({ type: "result", rowId: id, patch, automaticId });
    },
    extracted: async (id, record) => {
      await store.command({
        type: "result",
        rowId: id,
        patch: { sourceId: record.sourceId, transcript: record.transcript, phase: "done", error: "", note: "" }
      });
    },
    api: async (action, payload = {}) => {
      if (action === "upload-media-source") {
        activeNotebookSources += 1;
        peakNotebookSources = Math.max(peakNotebookSources, activeNotebookSources);
        const sid = `drv-${++seq}`;
        sourceStates.set(sid, { ready: true, failed: false, sourceName: payload.file.name });
        return { sourceId: sid };
      }
      if (action === "get-source-summary") {
        return { totalSources: activeNotebookSources, sourceIds: [...sourceStates.keys()], statuses: Object.fromEntries(sourceStates) };
      }
      if (action === "extract-existing-sources") {
        const sid = payload.sourceIds[0];
        return { records: [{ sourceId: sid, sourceName: `${sid}.mp4`, transcript: `text-${sid}` }] };
      }
      if (action === "delete-sources") {
        for (const sid of payload.sourceIds) {
          if (sourceStates.delete(sid)) activeNotebookSources -= 1;
        }
        return { deleted: payload.sourceIds, failed: [] };
      }
      throw new Error(`Unexpected ${action}`);
    },
    downloadDrive: async (url) => new File(["audio"], `${url.slice(-10)}.mp4`, { type: "audio/mp4" }),
    callColab: async () => ({}),
    translateGoogle: async (batchRows, _lang, _paused, checkpoint) => {
      const out = new Map<string, string>();
      for (const r of batchRows) {
        await checkpoint(r.rowId, `zh-${r.rowId}`);
        out.set(r.rowId, `zh-${r.rowId}`);
      }
      return out;
    },
    translateNotebook: async () => new Map(),
    registerRows: async () => undefined,
    report: () => undefined,
    setTransientStatus: () => undefined,
    timing: { colabPollMs: 10, sourcePollMs: 15, googleCoalesceMs: 10 }
  });

  assert.ok(peakNotebookSources <= 50, `Never exceed 50 notebook sources, peak was ${peakNotebookSources}`);
  for (const r of rows) {
    assert.equal(taskComplete(store.row(r.rowId)), true);
    assert.equal(store.row(r.rowId).sourceDeleted, true);
  }
});

test("single-row download failure is isolated and does not abort sibling rows", async () => {
  const rows = [1, 2].map((i) => ({
    ...newRow(`vid_${i}`, `https://www.facebook.com/reel/20000000000000${i}`, `r${i}`),
    requirements: { ...baseOptions }
  }));
  const store = createTestStore(rows);
  let paused = false;
  const jobs = new Map<string, any>();
  const sourceStates = new Map<string, { ready: boolean; failed: boolean; sourceName: string }>();

  await runConcurrentPipeline({
    store: store as any,
    runId: "run-iso",
    options: baseOptions,
    ids: rows.map((r) => r.rowId),
    initialSourceCount: 0,
    colabControl: {
      event_id: "ctrl-iso",
      type: "control",
      protocol: 1,
      session_id: "nlm-123456789012",
      base_url: "native-callback://colab/nlm-123456789012",
      token: "t".repeat(48),
      capabilities: ["shutdown", "native-callback", "streaming-jobs"]
    },
    isPaused: () => paused,
    requestPause: () => {
      paused = true;
    },
    guard: () => undefined,
    patch: async (id, patch, automaticId) => {
      await store.command({ type: "result", rowId: id, patch, automaticId });
    },
    extracted: async (id, record) => {
      await store.command({
        type: "result",
        rowId: id,
        patch: { sourceId: record.sourceId, transcript: record.transcript, phase: "done", error: "", note: "" }
      });
    },
    api: async (action, payload = {}) => {
      if (action === "prepare-remote-media-source") return { sourceId: "src-ok", uploadUrl: "https://notebooklm.google.com/upload/ok" };
      if (action === "get-source-summary") return { totalSources: sourceStates.size, sourceIds: [...sourceStates.keys()], statuses: Object.fromEntries(sourceStates) };
      if (action === "extract-existing-sources") return { records: [{ sourceId: "src-ok", sourceName: "vid_2.m4a", transcript: "good transcript" }] };
      if (action === "delete-sources") {
        sourceStates.clear();
        return { deleted: payload.sourceIds, failed: [] };
      }
      throw new Error(`Unexpected ${action}`);
    },
    downloadDrive: async () => {
      throw new Error("unused");
    },
    callColab: async (apiName, data) => {
      const arg = (data[0] || {}) as any;
      if (apiName === "prepare_download") {
        const jobId = `j-${arg.postId}`;
        if (arg.postId === "vid_1") {
          jobs.set(jobId, { status: "error", error: "视频已被删除或私密" });
        } else {
          jobs.set(jobId, { status: "done", result: { preparedId: "p-ok", fileName: "vid_2.m4a", mimeType: "audio/mp4", size: 512 } });
        }
        return { ok: true, jobId };
      }
      if (apiName === "upload_prepared") {
        sourceStates.set("src-ok", { ready: true, failed: false, sourceName: "vid_2.m4a" });
        jobs.set("u-ok", { status: "done", result: { ok: true, sourceId: "src-ok" } });
        return { ok: true, jobId: "u-ok" };
      }
      if (apiName === "poll_job") return { ok: true, ...jobs.get(arg.jobId) };
      return { ok: true };
    },
    translateGoogle: async (batchRows, _lang, _paused, checkpoint) => {
      const out = new Map<string, string>();
      for (const r of batchRows) {
        await checkpoint(r.rowId, "好的译文");
        out.set(r.rowId, "好的译文");
      }
      return out;
    },
    translateNotebook: async () => new Map(),
    registerRows: async () => undefined,
    report: () => undefined,
    setTransientStatus: () => undefined,
    timing: { colabPollMs: 10, sourcePollMs: 15, googleCoalesceMs: 10 }
  });

  assert.equal(store.row("r1").phase, "failed");
  assert.match(store.row("r1").error!, /视频已被删除/);
  assert.equal(taskComplete(store.row("r2")), true);
  assert.equal(store.row("r2").translation, "好的译文");
});
