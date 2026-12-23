import { decodeColabControlValue, parseColabControlEvents, type ColabBridgeEvent, type FacebookDownloadTask } from "@/lib/colabProvider";
import { socialMediaLink, supportsSocialTasks } from "@/lib/socialMedia";
import { extensionClient } from "./extensionClient";
import { callNotebookPageApi } from "./notebookClient";

export class ColabNotStartedError extends Error {}
export type MediaImportResult = { taskId: string; sourceId: string; uploaded: boolean; error?: string };
type Hooks = {
  shouldPause: () => boolean;
  onProgress: (text: string) => void;
  onStage: (text: string) => void;
  onBatchAccepted: () => Promise<void>;
  beforeNotebookRequest: () => void;
  onSourceCreating: (taskId: string) => Promise<void>;
  onSourcePrepared: (sourceId: string, taskId: string, name: string) => Promise<void>;
};
type Task = MediaImportResult & { preparing: boolean };

/** Transport only: never extracts, persists transcripts or deletes sources. */
export class FacebookImportCoordinator {
  constructor(private hooks: Hooks, private notebookRequest = callNotebookPageApi) {}
  async start(inputs: FacebookDownloadTask[]): Promise<MediaImportResult[]> {
    if (!inputs.length) return [];
    const tasks = inputs.map((t) => {
      const url = socialMediaLink(t.url)?.url;
      if (!url) throw new Error("不支持的视频链接。");
      return { ...t, url };
    });
    let control: Extract<ColabBridgeEvent, { type: "control" }> | null;
    try {
      control = decodeColabControlValue(await extensionClient.findReusableColabRuntime()) as typeof control;
    } catch (error) {
      throw new ColabNotStartedError(error instanceof Error ? error.message : "Colab 会话检查失败；本批尚未开始。");
    }
    if (!control) throw new ColabNotStartedError("未启动 Colab 临时后端。请启动后端后直接点击开始 / 继续；本批尚未开始。");
    if (!supportsSocialTasks(tasks.map((t) => t.url), control.capabilities)) {
      throw new ColabNotStartedError("Colab 后端版本不支持 Instagram / TikTok，请重新启动后端；本批尚未开始。");
    }
    const call = async (apiName: "start_batch" | "poll_events" | "provide_upload" | "cancel_batch", data: unknown[]) =>
      decodeColabControlValue(await extensionClient.callColab({ baseUrl: control.base_url, token: control.token, apiName, data }));
    const states = new Map(tasks.map((t) => [t.taskId, { taskId: t.taskId, sourceId: "", uploaded: false, preparing: false } as Task]));
    if (this.hooks.shouldPause()) return [...states.values()];
    const accepted = (await call("start_batch", [JSON.stringify(tasks)])) as { ok?: boolean; cursor?: number; error?: string };
    if (!accepted?.ok) throw new Error(`Colab 拒绝任务：${accepted?.error || "未知原因"}`);
    await this.hooks.onBatchAccepted();
    let cursor = Number(accepted.cursor) || 0;
    let pauseSent = false;
    let consecutivePollErrors = 0;
    const deadline = Date.now() + 90 * 60_000;
    // Network retry belongs to transport; business/storage errors must propagate.
    while (Date.now() < deadline) {
      if (this.hooks.shouldPause() && !pauseSent) {
        await call("cancel_batch", []);
        pauseSent = true;
      }
      let rawEvents: unknown;
      try {
        rawEvents = await call("poll_events", [cursor]);
        consecutivePollErrors = 0;
      } catch (pollError) {
        consecutivePollErrors += 1;
        if (consecutivePollErrors >= 3) throw pollError;
        await new Promise((resolve) => window.setTimeout(resolve, 600 * consecutivePollErrors));
        continue;
      }
      const events = parseColabControlEvents(rawEvents);
      for (const event of events) {
        if (event.type === "fatal") throw new Error(event.message);
        if (event.type === "complete") {
          return [...states.values()].map((t) => ({
            ...t,
            error: t.error || (!t.uploaded && !this.hooks.shouldPause() ? "Colab 未确认上传完成，来源保留。" : undefined)
          }));
        }
        if (event.type !== "task") continue;
        const task = states.get(event.task_id);
        if (!task) continue;
        if (event.status === "downloading" && Number.isFinite(event.downloaded_bytes)) {
          this.hooks.onProgress(`下载：${(Number(event.downloaded_bytes) / 1048576).toFixed(1)} MB · ${Math.round(Number(event.speed || 0) / 1024)} KB/s`);
        } else if (event.status === "downloaded" && !task.preparing && !this.hooks.shouldPause()) {
          task.preparing = true;
          this.hooks.beforeNotebookRequest();
          await this.hooks.onSourceCreating(task.taskId);
          this.hooks.onStage("正在申请上传会话…");
          const prepared = await this.notebookRequest(
            "prepare-remote-media-source",
            { fileName: event.file_name, type: event.mime_type, size: event.size },
            () => undefined,
            60_000
          );
          task.sourceId = String(prepared.sourceId || "");
          if (!task.sourceId) throw new Error("来源创建结果未确认，请核对后继续。");
          await this.hooks.onSourcePrepared(task.sourceId, task.taskId, String(event.file_name || ""));
          await call("provide_upload", [JSON.stringify({ taskId: task.taskId, sourceId: task.sourceId, uploadUrl: prepared.uploadUrl })]);
          prepared.uploadUrl = "";
        } else if (event.status === "uploaded") {
          if (!task.sourceId || event.source_id !== task.sourceId) {
            throw new Error("上传返回的来源编号不匹配，已停止并保留来源。");
          }
          task.uploaded = true;
        } else if (event.status === "failed") {
          task.error = event.error || "媒体导入失败";
        }
        cursor = Math.max(cursor, Number((event as { sequence?: number }).sequence) || 0);
      }
      await new Promise((resolve) => window.setTimeout(resolve, 500));
    }
    throw new Error("媒体导入超过最长等待时间，来源保留，请核对后继续。");
  }
}
