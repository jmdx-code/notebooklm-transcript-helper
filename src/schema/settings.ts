import type { PanelSettings, SheetSettings } from "@/types/messages";
import type { JSONSchemaType } from "@webextkits/storage-local";

export const panelSettingsSchema: JSONSchemaType<PanelSettings> = {
  type: "object",
  properties: {
    aiTranslationEnabled: { type: "boolean", default: false },
    translateProvider: { type: "string", enum: ["google", "notebooklm"], default: "google" },
    targetLang: { type: "string", default: "简体中文" },
    aiTranslationBatchSize: { type: "number", default: 5 },
    autoDeleteImported: { type: "boolean", default: true },
    autoRegisterImported: { type: "boolean", default: false },
    driveBatchSize: { type: "number", default: 10 },
    importMode: { type: "string", enum: ["drive", "facebook"], default: "drive" },
    facebookImportOpen: { type: "boolean", default: false },
    facebookAutoRegister: { type: "boolean", default: false },
    frameExtractEnabled: { type: "boolean", default: false },
    frameMaxCount: { type: "number", default: 12 },
    minimized: { type: "boolean", default: false },
    layout: {
      type: "object",
      default: {},
      required: [],
      additionalProperties: false,
      properties: {
        left: { type: "number", nullable: true, default: 0 },
        top: { type: "number", nullable: true, default: 0 },
        width: { type: "number", nullable: true, default: 0 },
        height: { type: "number", nullable: true, default: 0 }
      }
    }
  },
  required: [
    "aiTranslationEnabled",
    "translateProvider",
    "targetLang",
    "aiTranslationBatchSize",
    "autoDeleteImported",
    "autoRegisterImported",
    "driveBatchSize",
    "importMode",
    "facebookImportOpen",
    "facebookAutoRegister",
    "frameExtractEnabled",
    "frameMaxCount",
    "minimized",
    "layout"
  ],
  default: {}
};

export const sheetSettingsSchema: JSONSchemaType<SheetSettings> = {
  type: "object",
  properties: {
    deploymentUrl: { type: "string", default: "" },
    databaseUrl: { type: "string", default: "" },
    gyazoToken: { type: "string", default: "" }
  },
  required: ["deploymentUrl", "databaseUrl", "gyazoToken"],
  default: {}
};
