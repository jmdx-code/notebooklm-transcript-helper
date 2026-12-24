import type { GyazoUploadRequest, GyazoUploadResponse } from "@/types/messages";

const GYAZO_UPLOAD_ENDPOINT = "https://upload.gyazo.com/api/upload";
const GYAZO_TIMEOUT_MS = 45_000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB safety limit

let tokenCursor = 0;

export function parseGyazoTokens(raw: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of String(raw || "").split(/[\r\n,;]+/u)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    tokens.push(trimmed);
  }
  return tokens;
}

export function maskGyazoSecrets(text: string, tokens: string[]): string {
  let out = String(text || "");
  for (const token of tokens) {
    if (token.length >= 6) {
      out = out.split(token).join("***");
    }
  }
  return out;
}

export function parseImageDataUrl(dataUrl: string): { mimeType: string; ext: string; bytes: Uint8Array } {
  const raw = String(dataUrl || "").trim();
  const match = raw.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/u);
  if (!match) {
    throw new Error("拼图数据格式无效，仅支持 JPEG/PNG/WebP Base64 图片。");
  }
  const mimeType = match[1] === "image/jpg" ? "image/jpeg" : match[1];
  const ext = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
  const b64 = match[2].replace(/\s+/gu, "");
  const binary = atob(b64);
  if (!binary.length) {
    throw new Error("拼图数据为空，无法上传至 Gyazo。");
  }
  if (binary.length > MAX_IMAGE_BYTES) {
    throw new Error("拼图体积超过 10MB 上限，已拒绝上传。");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { mimeType, ext, bytes };
}

export function validateGyazoImageUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(value || "").trim());
  } catch {
    throw new Error("Gyazo 返回的图片链接格式无效。");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) {
    throw new Error("Gyazo 返回了非预期的图片链接协议或端口。");
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "i.gyazo.com" && host !== "gyazo.com" && !host.endsWith(".gyazo.com")) {
    throw new Error(`Gyazo 返回了非官方域名：${host}`);
  }
  return parsed.href;
}

function sanitizeFileStem(name: string | undefined): string {
  const stem = String(name || "frames")
    .replace(/\.[^.]+$/u, "")
    .replace(/[^A-Za-z0-9_-]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 64);
  return stem || "frames";
}

export async function uploadImageToGyazo(
  request: GyazoUploadRequest,
  rawTokenConfig: string,
  fetchImpl: typeof fetch = fetch
): Promise<GyazoUploadResponse> {
  const tokens = parseGyazoTokens(rawTokenConfig);
  if (tokens.length === 0) {
    throw new Error("未配置 Gyazo Access Token，请点击右上角齿轮图标填入后再试。");
  }

  const { mimeType, ext, bytes } = parseImageDataUrl(request?.dataUrl || "");
  const fileName = `${sanitizeFileStem(request?.filename)}.${ext}`;
  const startIdx = tokenCursor % tokens.length;
  tokenCursor = (startIdx + 1) % tokens.length;

  const errors: string[] = [];

  for (let offset = 0; offset < tokens.length; offset++) {
    const token = tokens[(startIdx + offset) % tokens.length]!;
    const form = new FormData();
    form.append("access_token", token);
    form.append("imagedata", new Blob([bytes.buffer as ArrayBuffer], { type: mimeType }), fileName);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GYAZO_TIMEOUT_MS);
    try {
      const response = await fetchImpl(GYAZO_UPLOAD_ENDPOINT, {
        method: "POST",
        body: form,
        credentials: "omit",
        redirect: "error",
        signal: controller.signal
      });
      const text = await response.text().catch(() => "");
      if (!response.ok) {
        const reason = response.status === 401 || response.status === 403
          ? `HTTP ${response.status}（Gyazo Token 无效或已失效）`
          : response.status === 429
            ? "HTTP 429（Gyazo 请求过于频繁）"
            : `HTTP ${response.status}${text ? `: ${text.slice(0, 120)}` : ""}`;
        errors.push(maskGyazoSecrets(reason, tokens));
        continue;
      }
      let payload: any;
      try {
        payload = JSON.parse(text);
      } catch {
        errors.push("Gyazo 返回了非 JSON 响应。");
        continue;
      }
      const url = validateGyazoImageUrl(String(payload?.url || ""));
      return { url };
    } catch (error) {
      const msg = error instanceof Error && error.name === "AbortError"
        ? "上传超时（超过 45 秒）"
        : error instanceof Error
          ? error.message
          : String(error);
      errors.push(maskGyazoSecrets(msg, tokens));
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(`Gyazo 拼图上传失败：${errors.join("；") || "未知错误"}`);
}
