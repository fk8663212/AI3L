import { POSTTEST_REFERENCE_INSTRUCTION, type StageId } from "@/lib/domain/stages";
import { experimentSchema, learnerLevelSchema, type ExperimentConfig, type LearnerLevel } from "@/lib/domain/experiment";
import type { SpeakingTemplate } from "@/lib/domain/speaking-templates";
import {
  DEFAULT_TASK_PROMPT_CONFIG,
  LEGACY_TYPED_CONCEPT_EXPANSION_PROMPT_TEMPLATE,
  promptConfigForSpeakingTemplate,
  type TaskPromptConfig,
} from "@/lib/ai/prompts";

export type TaskStageConfig = {
  instruction: string;
  minimumRecordingSeconds?: number;
  maximumRecordingSeconds?: number;
};

export type TaskConfig = {
  speakingTemplate?: SpeakingTemplate;
  /** Two-group design; absent = every student takes the original stages. */
  experiment?: ExperimentConfig;
  learnerLevel?: LearnerLevel;
  /** For trying out the flow: recordings are optional. Never for real data. */
  testMode?: boolean;
  locale: "zh-TW";
  targetLanguage: "en";
  consentText: string;
  retentionDays: number;
  stageConfig: Record<StageId, TaskStageConfig>;
  promptConfig: TaskPromptConfig;
};

/** Goes before a task's title wherever only plain text fits. */
export const testLabel = (config: Pick<TaskConfig, "testMode">) => (config.testMode ? "【測試】" : "");

const LEGACY_TYPED_SELF_CONCEPT_INSTRUCTION =
  "先不用 AI，整理至少三個概念，並寫出至少兩個概念之間的英文關係。";

export const DEFAULT_TASK_CONFIG: TaskConfig = {
  locale: "zh-TW",
  targetLanguage: "en",
  consentText:
    "我了解本活動會保存我的文字、圖片與口說錄音，供教師進行學習與研究分析。",
  retentionDays: 180,
  promptConfig: DEFAULT_TASK_PROMPT_CONFIG,
  stageConfig: {
    pretest: {
      instruction:
        "請用英文描述本次任務中你觀察到的場景與經驗。先說你目前想得到的內容，不需要擔心文法。",
      minimumRecordingSeconds: 30,
      maximumRecordingSeconds: 120,
    },
    visualization: {
      instruction:
        "畫出你印象中的場景，包含人物、物件與事件；上傳後系統會先在後台準備更多詞彙，請先獨立標記至少三個你原本就知道的英文詞彙。",
    },
    self_concept_map: {
      instruction:
        "先自行在紙上手繪概念、方向連線與關係詞，完成後拍照上傳；AI 會在後續階段讀取這張圖並整合擴充。",
    },
    image_analysis: {
      instruction:
        "查看 AI 已標記英文詞彙的手繪圖版本，逐項確認辨識內容是否真的出現在圖畫或經驗中；你可以接受、修改或拒絕。",
    },
    ai_concept_map: {
      instruction:
        "比較 AI 整合後的新概念圖，逐項確認新增內容。背景補述是依活動主題聯想到的候選，不代表你真的做過；只保留符合自己經驗或想表達內容的概念與關係。",
    },
    sentence_scaffold: {
      instruction:
        "先嘗試自己造句。需要時再依序開啟關鍵詞、句首和完整示範句，最後完成一段口說練習。",
      minimumRecordingSeconds: 30,
      maximumRecordingSeconds: 120,
    },
    posttest: {
      instruction: POSTTEST_REFERENCE_INSTRUCTION,
      minimumRecordingSeconds: 30,
      maximumRecordingSeconds: 120,
    },
  },
};

export function normalizeTaskConfig(
  config: Partial<TaskConfig> | null | undefined,
): TaskConfig {
  const sourceStages = config?.stageConfig;
  const sourcePrompts = config?.promptConfig;
  const selfConceptInstruction =
    sourceStages?.self_concept_map?.instruction ===
    LEGACY_TYPED_SELF_CONCEPT_INSTRUCTION
      ? DEFAULT_TASK_CONFIG.stageConfig.self_concept_map.instruction
      : sourceStages?.self_concept_map?.instruction;
  const conceptExpansionTemplate =
    sourcePrompts?.conceptExpansionTemplate ===
    LEGACY_TYPED_CONCEPT_EXPANSION_PROMPT_TEMPLATE
      ? DEFAULT_TASK_PROMPT_CONFIG.conceptExpansionTemplate
      : sourcePrompts?.conceptExpansionTemplate;
  const learnerLevel = learnerLevelSchema.safeParse(config?.learnerLevel);
  return {
    // A damaged design must fail loudly, not silently drop the groups.
    ...(config?.experiment ? { experiment: experimentSchema.parse(config.experiment) } : {}),
    ...(learnerLevel.success ? { learnerLevel: learnerLevel.data } : {}),
    ...(config?.testMode === true ? { testMode: true } : {}),
    ...(config?.speakingTemplate ? { speakingTemplate: config.speakingTemplate } : {}),
    locale: config?.locale ?? DEFAULT_TASK_CONFIG.locale,
    targetLanguage:
      config?.targetLanguage ?? DEFAULT_TASK_CONFIG.targetLanguage,
    consentText: config?.consentText ?? DEFAULT_TASK_CONFIG.consentText,
    retentionDays:
      config?.retentionDays ?? DEFAULT_TASK_CONFIG.retentionDays,
    promptConfig: promptConfigForSpeakingTemplate({
      ...DEFAULT_TASK_PROMPT_CONFIG,
      ...(sourcePrompts ?? {}),
      conceptExpansionTemplate:
        conceptExpansionTemplate ??
        DEFAULT_TASK_PROMPT_CONFIG.conceptExpansionTemplate,
    }, config?.speakingTemplate),
    stageConfig: {
      pretest: {
        ...DEFAULT_TASK_CONFIG.stageConfig.pretest,
        ...sourceStages?.pretest,
      },
      visualization: {
        ...DEFAULT_TASK_CONFIG.stageConfig.visualization,
        ...sourceStages?.visualization,
      },
      self_concept_map: {
        ...DEFAULT_TASK_CONFIG.stageConfig.self_concept_map,
        ...sourceStages?.self_concept_map,
        instruction:
          selfConceptInstruction ??
          DEFAULT_TASK_CONFIG.stageConfig.self_concept_map.instruction,
      },
      image_analysis: {
        ...DEFAULT_TASK_CONFIG.stageConfig.image_analysis,
        ...sourceStages?.image_analysis,
      },
      ai_concept_map: {
        ...DEFAULT_TASK_CONFIG.stageConfig.ai_concept_map,
        ...sourceStages?.ai_concept_map,
      },
      sentence_scaffold: {
        ...DEFAULT_TASK_CONFIG.stageConfig.sentence_scaffold,
        ...sourceStages?.sentence_scaffold,
      },
      posttest: {
        ...DEFAULT_TASK_CONFIG.stageConfig.posttest,
        ...sourceStages?.posttest,
      },
    },
  };
}

export const DEFAULT_TASK = {
  slug: "dadaocheng-lunar-new-year",
  title: "大稻埕年貨市場英語敘事",
  description:
    "以手繪、概念圖與 AI 鷹架，將大稻埕年貨市場經驗轉化為可表達的英語敘事。",
  provider: "google" as const,
  modelId: "gemini-3.6-flash",
  config: {
    ...DEFAULT_TASK_CONFIG,
    stageConfig: {
      ...DEFAULT_TASK_CONFIG.stageConfig,
      pretest: {
        ...DEFAULT_TASK_CONFIG.stageConfig.pretest,
        instruction:
          "請用英文描述你在大稻埕年貨市場看到或經歷的事情。先說出目前想得到的內容，不需要擔心文法。",
      },
    },
  } satisfies TaskConfig,
};
