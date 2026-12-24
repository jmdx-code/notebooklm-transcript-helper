import type { TranslateProvider } from "@/lib/googleTranslate";

export type PanelLayout = {
  left?: number;
  top?: number;
  width?: number;
  height?: number;
};

export type PanelSettings = {
  aiTranslationEnabled: boolean;
  translateProvider: TranslateProvider;
  targetLang: string;
  aiTranslationBatchSize: number;
  frameExtractEnabled: boolean;
  frameMaxCount: number;
  autoDeleteImported: boolean;
  autoRegisterImported: boolean;
  driveBatchSize: number;
  importMode: "drive" | "facebook";
  facebookImportOpen: boolean;
  facebookAutoRegister: boolean;
  minimized: boolean;
  layout: PanelLayout;
};

export type SheetSettings = {
  deploymentUrl: string;
  databaseUrl: string;
  gyazoToken: string;
};

export type InjectSettings = {
  panel: PanelSettings;
  databaseUrl: string;
  deploymentConfigured: boolean;
  deploymentUrl: string;
  gyazoConfigured: boolean;
  gyazoToken: string;
};

export type ExtensionResources = {
  driveLoaderUrl: string;
  iconUrl: string;
  extensionOrigin: string;
};

export type ColabApiName =
  | "health"
  | "start_batch"
  | "provide_upload"
  | "poll_events"
  | "cancel_batch"
  | "shutdown"
  | "prepare_download"
  | "extract_video_frames"
  | "upload_prepared"
  | "poll_job"
  | "discard_prepared";

export type GyazoUploadRequest = {
  dataUrl: string;
  filename?: string;
};

export type GyazoUploadResponse = {
  url: string;
};

export type ColabApiRequest = {
  baseUrl: string;
  token: string;
  apiName: ColabApiName;
  data: unknown[];
};

export type GoogleTranslateRequest = {
  texts: string[];
  sourceLang?: string;
  targetLang: string;
};

export type GoogleTranslateItemResult = {
  status: "OK" | "FAILED" | "VERIFICATION_REQUIRED";
  translatedText: string;
  detectedLang: string;
  error?: string;
};

export type GoogleTranslateResponse = {
  status: "OK" | "PARTIAL" | "FAILED" | "VERIFICATION_REQUIRED";
  results: GoogleTranslateItemResult[];
  error?: string;
};

export type SheetRecord = {
  post_id: string;
  audio_content: string;
  audio_content_zh: string;
  frame_url?: string;
};

export type SheetUpsertRequest = {
  databaseUrl: string;
  records: SheetRecord[];
};
