export type TranslateProvider = "google" | "notebooklm";

export const TARGET_LANGUAGE_OPTIONS = [
  { value: "简体中文", label: "简体中文" },
  { value: "繁体中文", label: "繁體中文" },
  { value: "English", label: "English" },
  { value: "日本語", label: "日本語" },
  { value: "한국어", label: "한국어" }
] as const;

export const DEFAULT_TARGET_LANG = "简体中文";
export const GOOGLE_TRANSLATE_CHUNK_CHARS = 3_800;

export interface ParsedMkEwbcResult {
  readonly detectedLang: string;
  readonly translatedText: string;
}

export interface VerificationGateMatch {
  readonly blocked: boolean;
  readonly matchedRule: string | null;
  readonly message: string | null;
}

const GOOGLE_LANG_ALIAS_MAP: Readonly<Record<string, string>> = {
  简体中文: "zh-CN",
  中文: "zh-CN",
  "中文(简体)": "zh-CN",
  "中文（简体）": "zh-CN",
  zh: "zh-CN",
  "zh-cn": "zh-CN",
  zh_cn: "zh-CN",
  "zh-hans": "zh-CN",
  繁体中文: "zh-TW",
  繁體中文: "zh-TW",
  "中文(繁体)": "zh-TW",
  "中文（繁体）": "zh-TW",
  "zh-tw": "zh-TW",
  zh_tw: "zh-TW",
  "zh-hant": "zh-TW",
  english: "en",
  英文: "en",
  英语: "en",
  en: "en",
  burmese: "my",
  myanmar: "my",
  缅甸语: "my",
  缅文: "my",
  my: "my",
  japanese: "ja",
  日本語: "ja",
  日文: "ja",
  日语: "ja",
  ja: "ja",
  korean: "ko",
  한국어: "ko",
  韩文: "ko",
  韩语: "ko",
  ko: "ko",
  thai: "th",
  泰文: "th",
  泰语: "th",
  th: "th",
  vietnamese: "vi",
  越文: "vi",
  越南语: "vi",
  vi: "vi",
  indonesian: "id",
  印尼语: "id",
  id: "id",
  malay: "ms",
  马来语: "ms",
  ms: "ms"
};

export function mapTargetLangToGoogleCode(targetLang: string): string {
  const trimmed = String(targetLang || "").trim();
  if (!trimmed) return "zh-CN";
  const mapped = GOOGLE_LANG_ALIAS_MAP[trimmed.toLowerCase()];
  if (mapped) return mapped;
  if (/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/i.test(trimmed)) {
    return trimmed;
  }
  return "zh-CN";
}

function splitOversizedSegment(
  segment: string,
  maxChars: number
): Array<{ text: string; joinerAfter: string }> {
  const pieces: Array<{ text: string; joinerAfter: string }> = [];
  let remaining = segment;
  while (remaining.length > maxChars) {
    const slice = remaining.slice(0, maxChars);
    let cutAt = -1;
    for (let i = slice.length - 1; i >= Math.floor(maxChars * 0.5); i -= 1) {
      const ch = slice[i] ?? "";
      if (ch === "。" || ch === "！" || ch === "？" || ch === "." || ch === "!" || ch === "?") {
        cutAt = i + 1;
        break;
      }
    }
    if (cutAt <= 0) {
      const spaceIdx = slice.lastIndexOf(" ");
      if (spaceIdx >= Math.floor(maxChars * 0.5)) {
        cutAt = spaceIdx;
      }
    }
    if (cutAt <= 0) {
      cutAt = maxChars;
    }
    const head = remaining.slice(0, cutAt).trimEnd();
    const tail = remaining.slice(cutAt);
    const hadLeadingSpace = /^\s+/.test(tail);
    const cleanTail = tail.trimStart();
    if (head) {
      pieces.push({
        text: head,
        joinerAfter: hadLeadingSpace ? " " : ""
      });
    }
    remaining = cleanTail;
  }
  if (remaining.length > 0) {
    pieces.push({ text: remaining, joinerAfter: "" });
  }
  return pieces;
}

export function splitTextForGoogleTranslate(
  text: string,
  maxChunkChars = GOOGLE_TRANSLATE_CHUNK_CHARS
): { chunks: string[]; joiners: string[] } {
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  if (!normalized) return { chunks: [], joiners: [] };
  if (normalized.length <= maxChunkChars) {
    return { chunks: [normalized], joiners: [] };
  }

  const tokens: Array<{ text: string; sepAfter: string }> = [];
  const paragraphs = normalized.split(/\n{2,}/);
  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    const para = paragraphs[pIdx] ?? "";
    const paraSep = pIdx < paragraphs.length - 1 ? "\n\n" : "";
    if (para.length <= maxChunkChars) {
      tokens.push({ text: para, sepAfter: paraSep });
      continue;
    }
    const lines = para.split("\n");
    for (let lIdx = 0; lIdx < lines.length; lIdx += 1) {
      const line = lines[lIdx] ?? "";
      const lineSep = lIdx < lines.length - 1 ? "\n" : paraSep;
      if (line.length <= maxChunkChars) {
        tokens.push({ text: line, sepAfter: lineSep });
      } else {
        const subParts = splitOversizedSegment(line, maxChunkChars);
        for (let sIdx = 0; sIdx < subParts.length; sIdx += 1) {
          const part = subParts[sIdx];
          if (!part) continue;
          tokens.push({
            text: part.text,
            sepAfter: sIdx < subParts.length - 1 ? part.joinerAfter : lineSep
          });
        }
      }
    }
  }

  const chunks: string[] = [];
  const joiners: string[] = [];
  let current = "";
  let pendingSep = "";

  for (const tok of tokens) {
    if (!current) {
      current = tok.text;
      pendingSep = tok.sepAfter;
      continue;
    }
    const candidateLen = current.length + pendingSep.length + tok.text.length;
    if (candidateLen <= maxChunkChars) {
      current = `${current}${pendingSep}${tok.text}`;
      pendingSep = tok.sepAfter;
    } else {
      chunks.push(current);
      joiners.push(pendingSep);
      current = tok.text;
      pendingSep = tok.sepAfter;
    }
  }
  if (current) {
    chunks.push(current);
  }
  return { chunks, joiners };
}

export function joinTranslatedChunks(
  translatedChunks: readonly string[],
  joiners: readonly string[]
): string {
  let out = "";
  for (let i = 0; i < translatedChunks.length; i += 1) {
    out += translatedChunks[i] ?? "";
    if (i < translatedChunks.length - 1) {
      out += joiners[i] ?? "\n";
    }
  }
  return out;
}

const VERIFICATION_URL_PATTERNS: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }> = [
  { rule: "/sorry/index", pattern: /\/sorry\/index/i }
];

const VERIFICATION_TEXT_PATTERNS: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }> = [
  { rule: "unusual traffic", pattern: /our systems have detected unusual traffic|unusual\s+traffic\s+from\s+your\s+computer/i },
  { rule: "verify you are human", pattern: /verify\s+(?:that\s+)?you\s+are\s+(?:a\s+)?human/i },
  { rule: "异常流量", pattern: /检测到(?:来自您计算机网络的)?异常流量/ },
  { rule: "人机身份验证", pattern: /人机(?:身份)?验证/ }
];

export function detectGoogleTranslateGate(
  url: string,
  bodyText: string,
  hasCaptchaDom = false
): VerificationGateMatch {
  const safeUrl = String(url || "");
  for (const entry of VERIFICATION_URL_PATTERNS) {
    if (entry.pattern.test(safeUrl)) {
      return {
        blocked: true,
        matchedRule: entry.rule,
        message: `VERIFICATION_REQUIRED: Google 翻译触发人机验证（${entry.rule}），请先在 Google 翻译标签页手动完成验证后重试。`
      };
    }
  }
  if (hasCaptchaDom) {
    return {
      blocked: true,
      matchedRule: "captcha-dom",
      message: "VERIFICATION_REQUIRED: Google 翻译页面出现人机验证组件，请先在 Google 翻译标签页手动完成验证后重试。"
    };
  }
  const safeBody = String(bodyText || "");
  // Avoid false positives on valid JSON batchexecute payloads that simply contain translated words.
  if (/^\s*\)\]\}'/.test(safeBody)) {
    return { blocked: false, matchedRule: null, message: null };
  }
  for (const entry of VERIFICATION_TEXT_PATTERNS) {
    if (entry.pattern.test(safeBody)) {
      return {
        blocked: true,
        matchedRule: entry.rule,
        message: `VERIFICATION_REQUIRED: Google 翻译触发人机验证（${entry.rule}），请先在 Google 翻译标签页手动完成验证后重试。`
      };
    }
  }
  return { blocked: false, matchedRule: null, message: null };
}

function stripBatchexecutePrefix(rawBody: string): string {
  return String(rawBody || "").replace(/^\s*\)\]\}'\s*/, "").trim();
}

interface RpcChunkEntry {
  readonly reqKey: string | null;
  readonly json: string | null;
}

function extractRpcEntries(rawBody: string, rpcId: string): RpcChunkEntry[] {
  const cleaned = stripBatchexecutePrefix(rawBody);
  if (!cleaned) return [];
  const entries: RpcChunkEntry[] = [];

  const collectFromOuter = (parsed: unknown): void => {
    if (!Array.isArray(parsed)) return;
    for (const row of parsed) {
      if (Array.isArray(row) && row[1] === rpcId) {
        const reqKey = typeof row[6] === "string" ? row[6] : null;
        const json = typeof row[2] === "string" ? row[2] : null;
        entries.push({ reqKey, json });
      }
    }
  };

  try {
    collectFromOuter(JSON.parse(cleaned) as unknown);
    if (entries.length > 0) return entries;
  } catch {
    // Chunked batchexecute stream contains length lines + JSON lines
  }

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^\d+$/.test(line)) continue;
    try {
      collectFromOuter(JSON.parse(line) as unknown);
    } catch {
      // Ignore partial or non-JSON framing lines
    }
  }
  return entries;
}

function parseSingleMkEwbcPayload(rawInner: string): ParsedMkEwbcResult | null {
  try {
    const inner = JSON.parse(rawInner) as unknown;
    if (!Array.isArray(inner)) return null;
    const langSection = Array.isArray(inner[0]) ? inner[0] : null;
    const detectedLang =
      langSection && langSection[2] !== null && langSection[2] !== undefined
        ? String(langSection[2])
        : "";

    const outerSection = Array.isArray(inner[1]) ? inner[1] : null;
    const firstBlock = outerSection && Array.isArray(outerSection[0]) ? outerSection[0] : null;
    const firstSub = firstBlock && Array.isArray(firstBlock[0]) ? firstBlock[0] : null;
    const rawSegments = firstSub && Array.isArray(firstSub[5]) ? firstSub[5] : null;
    if (!rawSegments) return null;

    const translatedText = rawSegments
      .map((seg) => {
        if (!Array.isArray(seg)) return "";
        return seg[0] === null || seg[0] === undefined ? "" : String(seg[0]);
      })
      .join("");

    return {
      detectedLang,
      translatedText
    };
  } catch {
    return null;
  }
}

export function parseBatchexecuteMkEwbcsIndexed(
  rawBody: string,
  expectedCount: number
): Array<ParsedMkEwbcResult | null> {
  const slots: Array<ParsedMkEwbcResult | null> = Array.from(
    { length: Math.max(0, expectedCount) },
    () => null
  );
  if (expectedCount <= 0) return slots;

  const entries = extractRpcEntries(rawBody, "MkEWBc");
  const unkeyed: Array<ParsedMkEwbcResult | null> = [];
  for (const entry of entries) {
    const parsed = entry.json !== null ? parseSingleMkEwbcPayload(entry.json) : null;
    const idxNum = entry.reqKey && /^\d+$/.test(entry.reqKey) ? Number(entry.reqKey) : NaN;
    if (Number.isSafeInteger(idxNum) && idxNum >= 1 && idxNum <= expectedCount) {
      slots[idxNum - 1] = parsed;
    } else {
      unkeyed.push(parsed);
    }
  }

  let cursor = 0;
  for (const parsed of unkeyed) {
    while (cursor < slots.length && slots[cursor] !== null) {
      cursor += 1;
    }
    if (cursor < slots.length) {
      slots[cursor] = parsed;
      cursor += 1;
    }
  }
  return slots;
}
