import { registerI18n, useT as useShellT } from "@modelsphere/plugin-sdk";
import zh from "@inferences/locales/zh-CN.json";
import en from "@inferences/locales/en-US.json";

registerI18n("inferences", { "zh-CN": zh, "en-US": en });

export const useT = () => useShellT("inferences");
