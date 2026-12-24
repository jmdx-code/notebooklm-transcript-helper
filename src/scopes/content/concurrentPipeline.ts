import { stripSourceSuffix } from "@/lib/aiTranslation";
import { decodeColabControlValue, type ColabBridgeEvent } from "@/lib/colabProvider";
import { extractDriveFileId } from "@/lib/driveImport";
import { DEFAULT_TARGET_LANG, GOOGLE_TRANSLATE_CHUNK_CHARS, splitTextForGoogleTranslate } from "@/lib/googleTranslate";
import { needsMedia, requirementsFor, rowComplete, taskComplete, type RecordRow } from "@/lib/recordWorkspace";
import { isSocialPlatform, socialMediaLink } from "@/lib/socialMedia";
import type { TranscriptRecord } from "@/types/domain";
import type { ColabApiName, GyazoUploadRequest, GyazoUploadResponse } from "@/types/messages";
import { TranslationPaused } from "./translationService";
import type { WorkspaceClient } from "./workspaceClient";
import type { PipelineOptions } from "./workspacePipeline";

const MAX_COLAB_DOWNLOADS = 4;
const MAX_DRIVE_DOWNLOADS = 3;
const MAX_FRAME_ONLY_WORKERS = 2;
const MAX_UPLOADS = 3;
const MAX_DOWNLOAD_BUFFER = 8;
const MAX_TRANSCRIPT_FETCHES = 4;
const MAX_GOOGLE_TRANSLATE_WORKERS = 2;
const GOOGLE_COALESCE_MS = 350;
const GOOGLE_MAX_CHUNKS_PER_BATCH = 20;
const GOOGLE_MAX_ROWS_PER_BATCH = 10;
const SOURCE_POLL_INTERVAL_MS = 3_000;
const SOURCE_MAX_WAIT_MS = 20 * 60_000;
const MAX_NOTEBOOK_SOURCES = 50;

export type SourceSummaryStatus = {
  ready: boolean;
  failed: boolean;
  sourceName: string;
};

export type ConcurrentPipelineContext = {
  store: WorkspaceClient;
  runId: string;
  options: PipelineOptions;
  ids: string[];
  initialSourceCount: number;
  colabControl: Extract<ColabBridgeEvent, { type: "control" }> | null;
  isPaused: () => boolean;
  requestPause: () => void;
  guard: () => void;
  patch: (id: string, patch: Partial<RecordRow>, automaticId?: string) => Promise<void>;
  extracted: (id: string, record: TranscriptRecord) => Promise<void>;
  api: (action: string, payload?: Record<string, any>, timeout?: number) => Promise<any>;
  downloadDrive: (url: string, onProgress: (bytes: number) => void) => Promise<File>;
  callColab: (apiName: ColabApiName, data: unknown[]) => Promise<any>;
  uploadGyazo?: (request: GyazoUploadRequest) => Promise<GyazoUploadResponse>;
  translateGoogle: (
    rows: RecordRow[],
    lang: string,
    paused: () => boolean,
    checkpoint: (rowId: string, text: string) => Promise<void>,
    hooks?: { stage?: (text: string) => void }
  ) => Promise<Map<string, string>>;
  translateNotebook: (
    rows: RecordRow[],
    paused: () => boolean,
    checkpoint: (rowId: string, text: string) => Promise<void>,
    hooks: {
      stage?: (text: string) => void;
      targetLang?: string;
      binding?: (row: RecordRow) => Promise<void>;
      request?: (ids: string[], request?: any) => Promise<void>;
    }
  ) => Promise<Map<string, string>>;
  registerRows: (ids: string[], url: string, onlyChanged: boolean) => Promise<void>;
  report: (message: string, error?: boolean) => void;
  setTransientStatus: (text: string) => void;
  onRegisterWake?: (wake: () => void) => void;
  timing?: {
    colabPollMs?: number;
    sourcePollMs?: number;
    googleCoalesceMs?: number;
  };
};

type BufferedUploadItem =
  | {
      kind: "colab";
      rowId: string;
      preparedId: string;
      fileName: string;
      mimeType: string;
      size: number;
      cleanup: () => Promise<void>;
    }
  | {
      kind: "drive";
      rowId: string;
      file: File;
      fileName: string;
      cleanup: () => Promise<void>;
    };

type InFlightTranscription = {
  rowId: string;
  sourceId: string;
  sourceName: string;
  startedAt: number;
  seenInNotebook: boolean;
  missingPolls: number;
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runConcurrentPipeline(ctx: ConcurrentPipelineContext): Promise<void> {
  const { store, options, ids } = ctx;

  const colabDownloadQueue: string[] = [];
  const driveDownloadQueue: string[] = [];
  const frameOnlyQueue: string[] = [];
  const uploadBuffer: BufferedUploadItem[] = [];
  const transcribingMap = new Map<string, InFlightTranscription>();
  const googleTranslateQueue: string[] = [];
  const notebookTranslateQueue: string[] = [];
  const postProcessQueue: string[] = [];
  const pendingFrameUploads = new Map<string, Promise<void>>();

  let sourceCount = Math.max(0, ctx.initialSourceCount);
  let activeColabDownloads = 0;
  let activeDriveDownloads = 0;
  let activeFrameOnly = 0;
  let activeUploads = 0;
  let activeTranscriptFetches = 0;
  let activeGoogleTranslates = 0;
  let activeNotebookTranslates = 0;
  let activePostProcess = 0;
  let downloadWorkersDone = false;
  let frameOnlyWorkersDone = false;
  let uploadWorkersDone = false;
  let transcribePollerDone = false;
  let translateWorkersDone = false;
  let fatalError: unknown = null;

  const colabPollMs = ctx.timing?.colabPollMs ?? 500;
  const sourcePollMs = ctx.timing?.sourcePollMs ?? SOURCE_POLL_INTERVAL_MS;
  const googleCoalesceMs = ctx.timing?.googleCoalesceMs ?? GOOGLE_COALESCE_MS;

  const waiters = new Set<() => void>();
  const wakeAll = (): void => {
    const list = [...waiters];
    waiters.clear();
    for (const wake of list) wake();
  };
  ctx.onRegisterWake?.(wakeAll);

  const waitChange = async (timeoutMs = 1_000): Promise<void> => {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      waiters.add(done);
    });
  };

  const emitTelemetry = (): void => {
    if (ctx.isPaused()) return;
    const doneCount = ids.filter((id) => taskComplete(store.row(id))).length;
    const dlCount = activeColabDownloads + activeDriveDownloads;
    const trCount = activeGoogleTranslates + activeNotebookTranslates + googleTranslateQueue.length + notebookTranslateQueue.length;
    const frameCount = activeFrameOnly + pendingFrameUploads.size;
    const parts: string[] = [];
    if (dlCount > 0) parts.push(`下载 ${dlCount}`);
    if (uploadBuffer.length > 0) parts.push(`待传 ${uploadBuffer.length}`);
    if (activeUploads > 0) parts.push(`上传 ${activeUploads}`);
    if (transcribingMap.size + activeTranscriptFetches > 0) parts.push(`转录 ${transcribingMap.size + activeTranscriptFetches}`);
    if (frameCount > 0) parts.push(`抽帧 ${frameCount}`);
    if (trCount > 0) parts.push(`翻译 ${trCount}`);
    parts.push(`已完成 ${doneCount}/${ids.length}`);
    parts.push(`来源 ${sourceCount}/${MAX_NOTEBOOK_SOURCES}`);
    ctx.setTransientStatus(`流水线运行中：${parts.join(" · ")}`);
  };

  const enqueueAfterTranscript = (rowId: string): void => {
    const row = store.row(rowId);
    const req = requirementsFor(row);
    if (req.translate && row.transcript && !row.error && !row.translation) {
      const provider = req.translateProvider ?? options.translateProvider;
      if (provider === "google") {
        googleTranslateQueue.push(rowId);
      } else {
        notebookTranslateQueue.push(rowId);
      }
    } else if (rowComplete(row, req.translate)) {
      postProcessQueue.push(rowId);
    }
    emitTelemetry();
    wakeAll();
  };

  const colabSupportsFrames = Boolean(ctx.colabControl?.capabilities?.includes("extract-frames"));

  const startGyazoUpload = (rowId: string, collageDataUrl: string, fileName: string): void => {
    if (!ctx.uploadGyazo) {
      void ctx.patch(rowId, { framePhase: "failed", frameError: "未配置 Gyazo 上传通道。" }).catch(() => undefined);
      return;
    }
    const task = (async () => {
      try {
        await ctx.patch(rowId, { framePhase: "working", frameError: "" });
        const uploaded = await ctx.uploadGyazo!({ dataUrl: collageDataUrl, filename: fileName });
        await ctx.patch(rowId, { frameUrl: uploaded.url, framePhase: "done", frameError: "" });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.patch(rowId, { framePhase: "failed", frameError: msg }).catch(() => undefined);
      } finally {
        pendingFrameUploads.delete(rowId);
        emitTelemetry();
        wakeAll();
      }
    })();
    pendingFrameUploads.set(rowId, task);
    emitTelemetry();
  };

  const cleanupFailedSource = async (rowId: string, sourceId: string): Promise<boolean> => {
    if (!sourceId) return false;
    const row = store.row(rowId);
    if (!requirementsFor(row).autoDelete || row.sourceDeleted) return false;
    try {
      const delResult = await ctx.api("delete-sources", { sourceIds: [sourceId], deleteAll: false }, 60_000);
      const deletedSet = new Set<string>(delResult?.deleted || []);
      if (deletedSet.has(sourceId)) {
        sourceCount = Math.max(0, sourceCount - 1);
        await ctx.patch(rowId, { sourceDeleted: true, note: "失败来源已自动移除" }).catch(() => undefined);
        emitTelemetry();
        wakeAll();
        return true;
      }
    } catch {
      // Best-effort cleanup: leave row error intact and keep sourceDeleted=false
    }
    return false;
  };

  // Partition rows into their initial pipeline stages
  for (const id of ids) {
    const row = store.row(id);
    const wantFrames = Boolean(requirementsFor(row).extractFrames && !row.frameUrl && row.url);
    if (!needsMedia(row)) {
      if (wantFrames && colabSupportsFrames) {
        frameOnlyQueue.push(id);
      }
      enqueueAfterTranscript(id);
    } else if (row.sourceId && !row.sourceDeleted) {
      if (wantFrames && colabSupportsFrames) {
        frameOnlyQueue.push(id);
      }
      transcribingMap.set(row.sourceId, {
        rowId: id,
        sourceId: row.sourceId,
        sourceName: row.sourceOriginalName || row.sourceName || row.displayId || id,
        startedAt: Date.now(),
        seenInNotebook: false,
        missingPolls: 0
      });
    } else if (row.provider === "existing") {
      throw new Error("选中来源已不存在且没有下载链接，请重新添加链接；已有正文仍保留。");
    } else if (isSocialPlatform(row.provider)) {
      colabDownloadQueue.push(id);
    } else if (wantFrames && colabSupportsFrames && extractDriveFileId(row.url)) {
      // Single-download path for Drive videos when video frame extraction is enabled
      colabDownloadQueue.push(id);
    } else {
      driveDownloadQueue.push(id);
    }
  }

  const fetchQueue: InFlightTranscription[] = [];

  const hasFreeableInFlight = (): boolean => {
    const checkIds = (list: Iterable<string>): boolean => {
      for (const id of list) {
        const r = store.row(id);
        if (requirementsFor(r).autoDelete) return true;
      }
      return false;
    };
    if (activeUploads > 0 || activeTranscriptFetches > 0 || activePostProcess > 0) return true;
    if (checkIds(Array.from(transcribingMap.values(), (v) => v.rowId))) return true;
    if (checkIds(fetchQueue.map((v) => v.rowId))) return true;
    if (checkIds(googleTranslateQueue)) return true;
    if (checkIds(notebookTranslateQueue)) return true;
    if (checkIds(postProcessQueue)) return true;
    if (activeGoogleTranslates > 0 || activeNotebookTranslates > 0) return true;
    return false;
  };

  const cleanupBufferedUploads = async (markFailedMessage?: string): Promise<void> => {
    while (uploadBuffer.length > 0) {
      const item = uploadBuffer.shift()!;
      await item.cleanup().catch(() => undefined);
      const row = store.row(item.rowId);
      if (markFailedMessage) {
        if (!row.transcript) {
          await ctx.patch(item.rowId, { phase: "failed", error: markFailedMessage, note: "" }).catch(() => undefined);
        }
      } else if (!row.sourceId && !row.creationUnconfirmed && !row.transcript) {
        await ctx.patch(item.rowId, { phase: "pending", error: "", note: "已暂停，尚未上传" }).catch(() => undefined);
      }
    }
  };

  const pollColabJob = async (
    jobId: string,
    onProgress?: (prog: { bytes?: number; total?: number; speed?: number }) => void
  ): Promise<Record<string, any>> => {
    const deadline = Date.now() + 25 * 60_000;
    let consecutiveErrors = 0;
    while (Date.now() < deadline) {
      if (ctx.isPaused()) {
        throw new Error("ABORTED_BY_PAUSE");
      }
      await delay(colabPollMs);
      if (ctx.isPaused()) {
        throw new Error("ABORTED_BY_PAUSE");
      }
      let snap: any;
      try {
        snap = decodeColabControlValue(await ctx.callColab("poll_job", [{ jobId }]));
        consecutiveErrors = 0;
      } catch (err) {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) throw err;
        await delay(600 * consecutiveErrors);
        continue;
      }
      if (snap?.progress && onProgress) {
        onProgress(snap.progress);
      }
      if (snap?.status === "done") {
        return (snap.result && typeof snap.result === "object" ? snap.result : {}) as Record<string, any>;
      }
      if (snap?.status === "error") {
        throw new Error(String(snap.error || "Colab 任务执行失败"));
      }
      if (snap?.ok === false && snap?.error) {
        throw new Error(String(snap.error));
      }
    }
    throw new Error("Colab 任务等待超时，请重试。");
  };

  const waitForBufferSpace = async (): Promise<boolean> => {
    while (!ctx.isPaused() && !fatalError) {
      if (uploadBuffer.length < MAX_DOWNLOAD_BUFFER) {
        const atCap = sourceCount + activeUploads >= MAX_NOTEBOOK_SOURCES;
        if (!atCap) return true;
        if (uploadBuffer.length < 2 && hasFreeableInFlight()) return true;
        if (!hasFreeableInFlight() && activeUploads === 0 && uploadBuffer.length === 0) {
          return false;
        }
      }
      await waitChange(500);
    }
    return false;
  };

  // Stage 1A-1: Colab download workers (4 concurrent)
  const runColabDownloadWorker = async (): Promise<void> => {
    while (!ctx.isPaused() && !fatalError) {
      if (colabDownloadQueue.length === 0) break;
      const canProceed = await waitForBufferSpace();
      if (!canProceed || ctx.isPaused() || fatalError) {
        if (!ctx.isPaused() && !fatalError && colabDownloadQueue.length > 0 && sourceCount >= MAX_NOTEBOOK_SOURCES && !hasFreeableInFlight()) {
          const id = colabDownloadQueue.shift();
          if (id) {
            await ctx.patch(id, { phase: "failed", error: "NotebookLM 来源名额已满（50/50），请删除部分来源后继续。", note: "" });
          }
          continue;
        }
        break;
      }
      const id = colabDownloadQueue.shift();
      if (!id) break;
      const row = store.row(id);
      const normalized = socialMediaLink(row.url)?.url || (extractDriveFileId(row.url) ? row.url.trim() : "");
      if (!normalized) {
        await ctx.patch(id, { phase: "failed", error: "不支持的视频链接。", note: "" });
        continue;
      }

      const wantFrames = Boolean(requirementsFor(row).extractFrames && !row.frameUrl && colabSupportsFrames);
      const maxFrames = Math.max(1, Math.min(16, Number(options.frameMaxCount) || 12));

      activeColabDownloads += 1;
      emitTelemetry();
      try {
        await ctx.patch(id, {
          locked: true,
          phase: "working",
          error: "",
          note: wantFrames ? "Colab 下载并抽帧中…" : "Colab 下载中…",
          ...(wantFrames ? { framePhase: "working" as const, frameError: "" } : {})
        });
        const taskId = `${ctx.runId}-${id}`;
        const postId = row.displayId || `video_${id.replace(/-/g, "").slice(0, 12)}`;
        const submit = decodeColabControlValue(
          await ctx.callColab("prepare_download", [
            {
              taskId,
              postId,
              url: normalized,
              autoId: !row.displayId,
              extractFrames: wantFrames,
              maxFrames
            }
          ])
        ) as { ok?: boolean; jobId?: string; error?: string };
        const jobId = String(submit?.jobId || "").trim();
        if (!jobId) {
          throw new Error(submit?.error || "Colab 未返回下载任务编号。");
        }
        const dl = await pollColabJob(jobId, (prog) => {
          if (Number.isFinite(prog.bytes)) {
            emitTelemetry();
          }
        });
        const preparedId = String(dl.preparedId || "").trim();
        const fileName = String(dl.fileName || `${postId}.mp3`);
        const mimeType = String(dl.mimeType || "audio/mpeg");
        const size = Number(dl.size) || 0;
        if (!preparedId || size <= 0) {
          throw new Error("Colab 下载完成但未返回有效文件信息。");
        }
        let cleaned = false;
        const cleanup = async () => {
          if (cleaned) return;
          cleaned = true;
          await ctx.callColab("discard_prepared", [{ preparedId }]).catch(() => undefined);
        };
        if (ctx.isPaused() || fatalError) {
          await cleanup();
          await ctx.patch(id, { phase: "pending", error: "", note: "已暂停，尚未上传" });
          break;
        }
        if (wantFrames && dl.frames && typeof dl.frames === "object") {
          if (typeof dl.frames.collageDataUrl === "string" && dl.frames.collageDataUrl) {
            startGyazoUpload(id, dl.frames.collageDataUrl, `${postId}_frames.jpg`);
          } else if (dl.frames.mediaKind === "non_video") {
            await ctx.patch(id, { framePhase: "done", frameError: "" });
          } else if (dl.frames.error) {
            await ctx.patch(id, { framePhase: "failed", frameError: String(dl.frames.error) });
          } else {
            await ctx.patch(id, { framePhase: "done", frameError: "" });
          }
        }
        await ctx.patch(id, { note: "已下载，等待上传…" });
        uploadBuffer.push({ kind: "colab", rowId: id, preparedId, fileName, mimeType, size, cleanup });
        wakeAll();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "ABORTED_BY_PAUSE" || ctx.isPaused()) {
          const cur = store.row(id);
          if (!cur.sourceId && !cur.creationUnconfirmed) {
            await ctx.patch(id, {
              phase: "pending",
              error: "",
              note: "已暂停，尚未上传",
              ...(wantFrames && !cur.frameUrl ? { framePhase: "pending" as const } : {})
            });
          }
        } else {
          await ctx.patch(id, {
            phase: "failed",
            error: msg,
            note: "",
            ...(wantFrames && !store.row(id).frameUrl ? { framePhase: "failed" as const, frameError: msg } : {})
          });
        }
      } finally {
        activeColabDownloads = Math.max(0, activeColabDownloads - 1);
        emitTelemetry();
        wakeAll();
      }
    }
  };

  // Stage 1A-2: Drive download workers (3 concurrent)
  const runDriveDownloadWorker = async (): Promise<void> => {
    while (!ctx.isPaused() && !fatalError) {
      if (driveDownloadQueue.length === 0) break;
      const canProceed = await waitForBufferSpace();
      if (!canProceed || ctx.isPaused() || fatalError) {
        if (!ctx.isPaused() && !fatalError && driveDownloadQueue.length > 0 && sourceCount >= MAX_NOTEBOOK_SOURCES && !hasFreeableInFlight()) {
          const id = driveDownloadQueue.shift();
          if (id) {
            await ctx.patch(id, { phase: "failed", error: "NotebookLM 来源名额已满（50/50），请删除部分来源后继续。", note: "" });
          }
          continue;
        }
        break;
      }
      const id = driveDownloadQueue.shift();
      if (!id) break;
      const row = store.row(id);

      activeDriveDownloads += 1;
      emitTelemetry();
      try {
        await ctx.patch(id, { locked: true, phase: "working", error: "", note: "Drive 下载中…" });
        const file = await ctx.downloadDrive(row.url, () => emitTelemetry());
        if (ctx.isPaused() || fatalError) {
          await ctx.patch(id, { phase: "pending", error: "", note: "已暂停，尚未上传" });
          break;
        }
        const name = row.displayId
          ? `${row.displayId.replace(/[\\/:*?"<>|]/g, "_")}.${file.name.split(".").pop() || "mp4"}`
          : file.name;
        const renamedFile = new File([file], name, { type: file.type });
        await ctx.patch(id, { sourceName: name, sourceOriginalName: name, note: "已下载，等待上传…" }, stripSourceSuffix(file.name));
        uploadBuffer.push({
          kind: "drive",
          rowId: id,
          file: renamedFile,
          fileName: name,
          cleanup: async () => undefined
        });
        wakeAll();
      } catch (err) {
        const cur = store.row(id);
        if (ctx.isPaused() && !cur.sourceId && !cur.creationUnconfirmed) {
          await ctx.patch(id, { phase: "pending", error: "", note: "已暂停，尚未上传" });
        } else {
          await ctx.patch(id, { phase: "failed", error: err instanceof Error ? err.message : String(err), note: "" });
        }
      } finally {
        activeDriveDownloads = Math.max(0, activeDriveDownloads - 1);
        emitTelemetry();
        wakeAll();
      }
    }
  };

  // Stage 1B: Upload workers (3 concurrent)
  const runUploadWorker = async (): Promise<void> => {
    while (!ctx.isPaused() && !fatalError) {
      if (uploadBuffer.length === 0) {
        if (downloadWorkersDone) break;
        await waitChange(400);
        continue;
      }
      if (sourceCount + activeUploads >= MAX_NOTEBOOK_SOURCES) {
        if (!hasFreeableInFlight()) {
          await cleanupBufferedUploads("NotebookLM 来源名额已满（50/50），请删除部分来源后继续。");
          break;
        }
        await waitChange(600);
        continue;
      }
      const item = uploadBuffer.shift();
      if (!item) continue;

      activeUploads += 1;
      emitTelemetry();
      let slotCommitted = false;
      try {
        ctx.guard();
        if (item.kind === "colab") {
          await ctx.patch(item.rowId, { creationUnconfirmed: true, note: "正在申请上传会话…" });
          const prepared = await ctx.api(
            "prepare-remote-media-source",
            { fileName: item.fileName, type: item.mimeType, size: item.size },
            60_000
          );
          const sourceId = String(prepared?.sourceId || "");
          const uploadUrl = String(prepared?.uploadUrl || "");
          if (!sourceId || !uploadUrl) {
            throw new Error("来源创建结果未确认，请核对后继续。");
          }
          slotCommitted = true;
          sourceCount += 1;
          await ctx.patch(
            item.rowId,
            {
              sourceId,
              creationUnconfirmed: false,
              sourceName: item.fileName,
              sourceOriginalName: item.fileName,
              sourceDeleted: false,
              note: "正在上传至 NotebookLM…"
            },
            stripSourceSuffix(item.fileName)
          );
          const upSubmit = decodeColabControlValue(
            await ctx.callColab("upload_prepared", [{ preparedId: item.preparedId, uploadUrl, sourceId }])
          ) as { ok?: boolean; jobId?: string; error?: string };
          const upJobId = String(upSubmit?.jobId || "").trim();
          if (!upJobId) {
            throw new Error(upSubmit?.error || "Colab 未返回上传任务编号。");
          }
          await pollColabJob(upJobId);
          await ctx.patch(item.rowId, { note: "等待 NotebookLM 转录…" });
          transcribingMap.set(sourceId, {
            rowId: item.rowId,
            sourceId,
            sourceName: item.fileName,
            startedAt: Date.now(),
            seenInNotebook: false,
            missingPolls: 0
          });
          wakeAll();
        } else {
          await ctx.patch(item.rowId, { creationUnconfirmed: true, note: "正在上传至 NotebookLM…" });
          const upload = await ctx.api(
            "upload-media-source",
            { file: item.file, options: { timeoutMs: 300_000 } },
            320_000
          );
          const sourceId = String(upload?.sourceId || "");
          if (!sourceId) {
            throw new Error("上传未返回来源编号，结果待确认。");
          }
          slotCommitted = true;
          sourceCount += 1;
          await ctx.patch(item.rowId, {
            sourceId,
            creationUnconfirmed: false,
            sourceDeleted: false,
            note: "等待 NotebookLM 转录…"
          });
          transcribingMap.set(sourceId, {
            rowId: item.rowId,
            sourceId,
            sourceName: item.fileName,
            startedAt: Date.now(),
            seenInNotebook: false,
            missingPolls: 0
          });
          wakeAll();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (item.kind === "colab") {
          await item.cleanup().catch(() => undefined);
        }
        const cur = store.row(item.rowId);
        if (ctx.isPaused() && !cur.sourceId && !cur.creationUnconfirmed && !slotCommitted) {
          await ctx.patch(item.rowId, { phase: "pending", error: "", note: "已暂停，尚未上传" });
        } else {
          await ctx.patch(item.rowId, { phase: "failed", error: msg, note: "" });
          if (cur.sourceId && !cur.sourceDeleted) {
            await cleanupFailedSource(item.rowId, cur.sourceId);
          }
        }
      } finally {
        activeUploads = Math.max(0, activeUploads - 1);
        emitTelemetry();
        wakeAll();
      }
    }
  };

  // Stage 2: Batch transcription poller (1 unified loop + up to 4 concurrent transcript fetches)
  const runTranscriptFetchWorker = async (): Promise<void> => {
    while (!ctx.isPaused() && !fatalError) {
      const entry = fetchQueue.shift();
      if (!entry) {
        if (transcribePollerDone) break;
        await waitChange(300);
        continue;
      }
      activeTranscriptFetches += 1;
      emitTelemetry();
      try {
        ctx.guard();
        const result = await ctx.api(
          "extract-existing-sources",
          {
            sourceIds: [entry.sourceId],
            sourceNames: { [entry.sourceId]: entry.sourceName },
            waitForReady: false,
            timeoutMs: 60_000,
            overallTimeoutMs: 60_000
          },
          75_000
        );
        const records = (result?.records || []).filter((r: TranscriptRecord) => r.sourceId === entry.sourceId);
        if (records.length !== 1) {
          throw new Error("未返回唯一匹配的来源转录，来源保留。");
        }
        await ctx.extracted(entry.rowId, records[0]);
        const updated = store.row(entry.rowId);
        if (updated.error || updated.phase === "failed") {
          await cleanupFailedSource(entry.rowId, entry.sourceId);
        } else {
          enqueueAfterTranscript(entry.rowId);
        }
      } catch (err) {
        await ctx.patch(entry.rowId, {
          phase: "failed",
          error: err instanceof Error ? err.message : String(err),
          note: ""
        });
        await cleanupFailedSource(entry.rowId, entry.sourceId);
      } finally {
        activeTranscriptFetches = Math.max(0, activeTranscriptFetches - 1);
        emitTelemetry();
        wakeAll();
      }
    }
  };

  const runTranscribePoller = async (): Promise<void> => {
    try {
      while (!ctx.isPaused() && !fatalError) {
        if (transcribingMap.size === 0) {
          if (uploadWorkersDone) break;
          await waitChange(500);
          continue;
        }
        try {
          ctx.guard();
          const summary = await ctx.api("get-source-summary", {}, 60_000);
          if (typeof summary?.totalSources === "number") {
            sourceCount = summary.totalSources;
          }
          const statuses: Record<string, SourceSummaryStatus> | undefined =
            summary?.statuses && typeof summary.statuses === "object" ? summary.statuses : undefined;

          const now = Date.now();
          for (const [sourceId, entry] of [...transcribingMap.entries()]) {
            const st = statuses?.[sourceId];
            if (st) {
              entry.seenInNotebook = true;
              entry.missingPolls = 0;
              if (st.sourceName) entry.sourceName = st.sourceName;
              if (st.failed) {
                transcribingMap.delete(sourceId);
                await ctx.patch(entry.rowId, {
                  phase: "failed",
                  error: `${entry.sourceName}：NotebookLM 返回来源处理失败状态。`,
                  note: ""
                });
                await cleanupFailedSource(entry.rowId, sourceId);
              } else if (st.ready) {
                fetchQueue.push(entry);
                transcribingMap.delete(sourceId);
                await ctx.patch(entry.rowId, { note: "正在提取转录文本…" });
                wakeAll();
              }
            } else if (!statuses) {
              // Fallback if a mocked API doesn't return `statuses`: hand off directly
              fetchQueue.push(entry);
              transcribingMap.delete(sourceId);
              wakeAll();
            } else {
              if (entry.seenInNotebook) {
                entry.missingPolls += 1;
                if (entry.missingPolls >= 3) {
                  transcribingMap.delete(sourceId);
                  sourceCount = Math.max(0, sourceCount - 1);
                  await ctx.patch(entry.rowId, {
                    phase: "failed",
                    sourceDeleted: true,
                    error: "NotebookLM 来源在处理过程中消失，已停止等待。",
                    note: ""
                  });
                }
              } else if (now - entry.startedAt > SOURCE_MAX_WAIT_MS) {
                transcribingMap.delete(sourceId);
                await ctx.patch(entry.rowId, {
                  phase: "failed",
                  error: "NotebookLM 处理来源超时（超过 20 分钟）。",
                  note: ""
                });
                await cleanupFailedSource(entry.rowId, sourceId);
              }
            }
          }
        } catch (err) {
          if (err instanceof Error && err.message.includes("已切换笔记本")) {
            fatalError = err;
            ctx.requestPause();
            break;
          }
          // Transient summary poll failure: retry next tick
        }
        emitTelemetry();
        if (transcribingMap.size > 0 && !ctx.isPaused() && !fatalError) {
          await waitChange(sourcePollMs);
        }
      }
    } finally {
      transcribePollerDone = true;
      wakeAll();
    }
  };

  // Stage 3A: Google Translate workers (up to 2 concurrent, coalescing up to 20 chunks per RPC)
  const pullGoogleBatch = (): { lang: string; batchIds: string[] } | null => {
    if (googleTranslateQueue.length === 0) return null;
    const firstId = googleTranslateQueue[0]!;
    const lang = requirementsFor(store.row(firstId)).targetLang || options.targetLang || DEFAULT_TARGET_LANG;
    const batchIds: string[] = [];
    let chunkBudget = 0;

    for (let i = 0; i < googleTranslateQueue.length && batchIds.length < GOOGLE_MAX_ROWS_PER_BATCH; ) {
      const candidateId = googleTranslateQueue[i]!;
      const candRow = store.row(candidateId);
      const candLang = requirementsFor(candRow).targetLang || options.targetLang || DEFAULT_TARGET_LANG;
      if (candLang !== lang) {
        i += 1;
        continue;
      }
      const chunksNeeded = Math.max(1, splitTextForGoogleTranslate(candRow.transcript || "", GOOGLE_TRANSLATE_CHUNK_CHARS).chunks.length);
      if (batchIds.length > 0 && chunkBudget + chunksNeeded > GOOGLE_MAX_CHUNKS_PER_BATCH) {
        break;
      }
      googleTranslateQueue.splice(i, 1);
      batchIds.push(candidateId);
      chunkBudget += chunksNeeded;
      if (chunkBudget >= GOOGLE_MAX_CHUNKS_PER_BATCH) break;
    }
    return batchIds.length ? { lang, batchIds } : null;
  };

  const runGoogleTranslateWorker = async (): Promise<void> => {
    while (!ctx.isPaused() && !fatalError) {
      if (googleTranslateQueue.length === 0) {
        if (transcribePollerDone && fetchQueue.length === 0 && activeTranscriptFetches === 0) break;
        await waitChange(400);
        continue;
      }
      // Brief coalesce window when upstream is still producing so multiple transcripts pack into 1 RPC
      if (
        googleTranslateQueue.length < 6 &&
        !(transcribePollerDone && fetchQueue.length === 0 && activeTranscriptFetches === 0)
      ) {
        await delay(googleCoalesceMs);
        if (ctx.isPaused() || fatalError) break;
      }
      const pulled = pullGoogleBatch();
      if (!pulled) continue;
      const { lang, batchIds } = pulled;

      activeGoogleTranslates += batchIds.length;
      emitTelemetry();
      try {
        for (const id of batchIds) {
          await ctx.patch(id, { translationPhase: "working", translationError: "" });
        }
        const result = await ctx.translateGoogle(
          batchIds.map((id) => store.row(id)),
          lang,
          () => ctx.isPaused(),
          async (id, translation) => {
            await ctx.patch(id, { translation, translationPhase: "done", translationError: "" });
            postProcessQueue.push(id);
            wakeAll();
          },
          { stage: (text) => ctx.setTransientStatus(text) }
        );
        for (const id of batchIds) {
          if (result.has(id)) {
            if (!store.row(id).translation) {
              await ctx.patch(id, { translation: result.get(id), translationPhase: "done", translationError: "" });
              postProcessQueue.push(id);
            }
          } else if (ctx.isPaused()) {
            await ctx.patch(id, { translationPhase: "pending", translationError: "" });
          } else {
            await ctx.patch(id, { translationPhase: "failed", translationError: "Google 翻译未返回完整译文，请重试选中。" });
          }
        }
      } catch (err) {
        const isPausedErr = err instanceof TranslationPaused;
        const msg = err instanceof Error ? err.message : String(err);
        for (const id of batchIds) {
          if (!store.row(id).translation) {
            await ctx.patch(
              id,
              isPausedErr
                ? { translationPhase: "pending", translationError: "" }
                : { translationPhase: "failed", translationError: msg }
            );
          }
        }
        if (msg.includes("VERIFICATION_REQUIRED") || msg.includes("LOGIN_REQUIRED")) {
          fatalError = err;
          ctx.requestPause();
          break;
        }
      } finally {
        activeGoogleTranslates = Math.max(0, activeGoogleTranslates - batchIds.length);
        emitTelemetry();
        wakeAll();
      }
    }
  };

  // Stage 3B: NotebookLM AI Translate worker (1 serialized chat worker, flushes on batchSize, capacity pressure, or drain)
  const runNotebookTranslateWorker = async (): Promise<void> => {
    while (!ctx.isPaused() && !fatalError) {
      const upstreamDrained = transcribePollerDone && fetchQueue.length === 0 && activeTranscriptFetches === 0;
      if (notebookTranslateQueue.length === 0) {
        if (upstreamDrained) break;
        await waitChange(500);
        continue;
      }
      const shouldFlush =
        notebookTranslateQueue.length >= options.translationBatch ||
        sourceCount >= MAX_NOTEBOOK_SOURCES ||
        upstreamDrained;
      if (!shouldFlush) {
        await waitChange(500);
        continue;
      }
      const batchIds = notebookTranslateQueue.splice(0, Math.max(1, options.translationBatch));
      activeNotebookTranslates += batchIds.length;
      emitTelemetry();
      try {
        for (const id of batchIds) {
          if (store.row(id).sourceDeleted) {
            throw new Error("待翻译来源已被移除，需要重新导入。原文仍保留。");
          }
          await ctx.patch(id, { translationPhase: "working", translationError: "" });
        }
        const batchLang = requirementsFor(store.row(batchIds[0]!)).targetLang || options.targetLang || DEFAULT_TARGET_LANG;
        ctx.report(`正在使用 NotebookLM AI 翻译 ${batchIds.length} 条记录…`);
        const result = await ctx.translateNotebook(
          batchIds.map((id) => store.row(id)),
          () => ctx.isPaused(),
          async (id, translation) => {
            await ctx.patch(id, { translation, translationPhase: "done", translationError: "" });
          },
          {
            stage: (text) => ctx.setTransientStatus(text),
            targetLang: batchLang,
            binding: async (row) => {
              await ctx.patch(row.rowId, { sourceName: row.sourceName, sourceOriginalName: row.sourceOriginalName });
            },
            request: async (reqIds, request) => {
              for (const id of reqIds) await ctx.patch(id, { translationRequest: request });
            }
          }
        );
        for (const id of batchIds) {
          if (result.has(id)) {
            await ctx.patch(id, { translation: result.get(id), translationPhase: "done", translationError: "" });
            postProcessQueue.push(id);
          } else if (ctx.isPaused()) {
            await ctx.patch(id, { translationPhase: "pending", translationError: "" });
          } else {
            await ctx.patch(id, { translationPhase: "failed", translationError: "未返回该来源的完整中文翻译，来源已保留。" });
          }
        }
        if (batchIds.some((id) => !store.row(id).translation)) {
          ctx.requestPause();
        }
      } catch (err) {
        const isPausedErr = err instanceof TranslationPaused;
        const msg = err instanceof Error ? err.message : String(err);
        for (const id of batchIds) {
          if (!store.row(id).translation) {
            await ctx.patch(
              id,
              isPausedErr
                ? { translationPhase: "pending", translationError: "" }
                : { translationPhase: "failed", translationError: msg }
            );
          }
        }
        fatalError = err;
        ctx.requestPause();
        break;
      } finally {
        activeNotebookTranslates = Math.max(0, activeNotebookTranslates - batchIds.length);
        emitTelemetry();
        wakeAll();
      }
    }
  };

  // Stage 1C: Frame-only backfill workers (for rows that already have transcripts or in-flight sources)
  const runFrameOnlyWorker = async (): Promise<void> => {
    while (!ctx.isPaused() && !fatalError) {
      const id = frameOnlyQueue.shift();
      if (!id) break;
      const row = store.row(id);
      const targetUrl = socialMediaLink(row.url)?.url || (extractDriveFileId(row.url) ? row.url.trim() : "");
      if (!targetUrl) {
        await ctx.patch(id, { framePhase: "failed", frameError: "不支持的视频链接，无法抽帧。" });
        continue;
      }
      activeFrameOnly += 1;
      emitTelemetry();
      try {
        await ctx.patch(id, { framePhase: "working", frameError: "" });
        const taskId = `${ctx.runId}-frame-${id}`;
        const postId = row.displayId || `video_${id.replace(/-/g, "").slice(0, 12)}`;
        const maxFrames = Math.max(1, Math.min(16, Number(options.frameMaxCount) || 12));
        const submit = decodeColabControlValue(
          await ctx.callColab("extract_video_frames", [{ taskId, postId, url: targetUrl, maxFrames }])
        ) as { ok?: boolean; jobId?: string; error?: string };
        const jobId = String(submit?.jobId || "").trim();
        if (!jobId) {
          throw new Error(submit?.error || "Colab 未返回抽帧任务编号。");
        }
        const res = await pollColabJob(jobId);
        if (typeof res.collageDataUrl === "string" && res.collageDataUrl) {
          startGyazoUpload(id, res.collageDataUrl, `${postId}_frames.jpg`);
        } else if (res.mediaKind === "non_video") {
          await ctx.patch(id, { framePhase: "done", frameError: "" });
        } else if (res.error) {
          await ctx.patch(id, { framePhase: "failed", frameError: String(res.error) });
        } else {
          await ctx.patch(id, { framePhase: "done", frameError: "" });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "ABORTED_BY_PAUSE" || ctx.isPaused()) {
          await ctx.patch(id, { framePhase: "pending", frameError: "" });
        } else {
          await ctx.patch(id, { framePhase: "failed", frameError: msg });
        }
      } finally {
        activeFrameOnly = Math.max(0, activeFrameOnly - 1);
        emitTelemetry();
        wakeAll();
      }
    }
  };

  // Stage 3C: Post-process worker (batched sheet registration + concurrent batch source deletion)
  const runPostProcessWorker = async (): Promise<void> => {
    while (!ctx.isPaused() && !fatalError) {
      const upstreamDrained = translateWorkersDone && frameOnlyWorkersDone && pendingFrameUploads.size === 0;
      if (postProcessQueue.length === 0) {
        if (upstreamDrained) break;
        await waitChange(400);
        continue;
      }
      const needUrgentRecycle = sourceCount >= MAX_NOTEBOOK_SOURCES - 4;
      if (!upstreamDrained && !needUrgentRecycle && postProcessQueue.length < 4) {
        await waitChange(800);
        if (ctx.isPaused() || fatalError) break;
      }

      const batchIds = Array.from(new Set(postProcessQueue.splice(0, postProcessQueue.length)));
      if (!batchIds.length) continue;

      activePostProcess += batchIds.length;
      emitTelemetry();
      try {
        // Wait for any in-flight Gyazo collage upload for these rows so Sheet registration includes frame_url
        for (const id of batchIds) {
          const uploadPromise = pendingFrameUploads.get(id);
          if (uploadPromise) await uploadPromise;
        }
        if (ctx.isPaused()) break;

        const completed = batchIds.filter((id) => {
          const r = store.row(id);
          return rowComplete(r, requirementsFor(r).translate);
        });
        const targets = new Set(
          completed
            .map((id) => requirementsFor(store.row(id)))
            .filter((r) => r.autoRegister)
            .map((r) => r.databaseUrl)
        );
        for (const target of targets) {
          if (ctx.isPaused()) break;
          const targetIds = completed.filter((id) => {
            const r = requirementsFor(store.row(id));
            return r.autoRegister && r.databaseUrl === target;
          });
          await ctx.registerRows(targetIds, target, true);
        }
        if (ctx.isPaused()) break;

        // Batch concurrent source deletion for all confirmed completed rows
        const deletableRows = completed
          .map((id) => store.row(id))
          .filter((r) => taskComplete(r) && requirementsFor(r).autoDelete && r.sourceId && !r.sourceDeleted);

        if (deletableRows.length > 0 && !ctx.isPaused()) {
          const sourceIds = deletableRows.map((r) => r.sourceId);
          const delResult = await ctx.api("delete-sources", { sourceIds, deleteAll: false }, 90_000);
          const deletedSet = new Set<string>(delResult?.deleted || []);
          for (const r of deletableRows) {
            const deleted = deletedSet.has(r.sourceId);
            await ctx.patch(r.rowId, { sourceDeleted: deleted, note: deleted ? "" : "自动移除失败，来源仍保留" });
            if (deleted) sourceCount = Math.max(0, sourceCount - 1);
          }
          wakeAll();
        }

        for (const id of completed) {
          const row = store.row(id);
          if (taskComplete(row) && (!requirementsFor(row).autoDelete || !row.sourceId || row.sourceDeleted)) {
            await ctx.patch(id, { taskDone: true });
          }
        }
      } catch (err) {
        fatalError = err;
        ctx.requestPause();
        break;
      } finally {
        activePostProcess = Math.max(0, activePostProcess - batchIds.length);
        emitTelemetry();
        wakeAll();
      }
    }
  };

  // Launch all stages concurrently!
  const colabCount = colabDownloadQueue.length > 0 ? Math.min(MAX_COLAB_DOWNLOADS, colabDownloadQueue.length) : 0;
  const driveCount = driveDownloadQueue.length > 0 ? Math.min(MAX_DRIVE_DOWNLOADS, driveDownloadQueue.length) : 0;
  const frameOnlyCount = frameOnlyQueue.length > 0 ? Math.min(MAX_FRAME_ONLY_WORKERS, frameOnlyQueue.length) : 0;
  const hasMediaToUpload = colabCount > 0 || driveCount > 0;
  const uploadCount = hasMediaToUpload ? Math.min(MAX_UPLOADS, colabDownloadQueue.length + driveDownloadQueue.length) : 0;
  const fetchCount = hasMediaToUpload || transcribingMap.size > 0 ? MAX_TRANSCRIPT_FETCHES : 0;

  const downloadsPromise = Promise.all([
    ...Array.from({ length: colabCount }, () => runColabDownloadWorker()),
    ...Array.from({ length: driveCount }, () => runDriveDownloadWorker())
  ]).finally(() => {
    downloadWorkersDone = true;
    wakeAll();
  });

  const frameOnlyPromise = Promise.all(
    Array.from({ length: frameOnlyCount }, () => runFrameOnlyWorker())
  ).finally(() => {
    frameOnlyWorkersDone = true;
    wakeAll();
  });

  const uploadsPromise = Promise.all(
    Array.from({ length: uploadCount }, () => runUploadWorker())
  ).finally(() => {
    uploadWorkersDone = true;
    wakeAll();
  });

  const pollerPromise = runTranscribePoller();
  const fetchesPromise = Promise.all(
    Array.from({ length: fetchCount }, () => runTranscriptFetchWorker())
  );

  const translatesPromise = Promise.all([
    ...Array.from({ length: MAX_GOOGLE_TRANSLATE_WORKERS }, () => runGoogleTranslateWorker()),
    runNotebookTranslateWorker()
  ]).finally(() => {
    translateWorkersDone = true;
    wakeAll();
  });

  const postProcessPromise = runPostProcessWorker();

  await Promise.all([
    downloadsPromise,
    frameOnlyPromise,
    uploadsPromise,
    pollerPromise,
    fetchesPromise,
    translatesPromise,
    postProcessPromise
  ]);

  if (pendingFrameUploads.size > 0) {
    await Promise.allSettled([...pendingFrameUploads.values()]);
  }

  if (uploadBuffer.length > 0) {
    await cleanupBufferedUploads();
  }

  if (fatalError) {
    throw fatalError;
  }
}
