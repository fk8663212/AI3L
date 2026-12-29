import { z } from "zod";
import {
  POSTTEST_REFERENCE_INSTRUCTION,
  STAGES,
  type StageDefinition,
  type StageId,
} from "@/lib/domain/stages";

/**
 * Two-group research design. A task either has no design (every student takes
 * the original seven stages) or two groups, each with its own set of modules.
 * Everything a student may see or call is derived from `studentFlow`, so the
 * server and the student page always agree on the group's condition.
 */

export const LEARNER_LEVELS = {
  junior_high: {
    label: "國中・生活敘事",
    description: "以學生的生活經驗為主，使用國中程度英文。",
  },
  university: {
    label: "大學・專業學科（EMI）",
    description: "以學科概念、原理與關係為主，使用專業學術英文。",
  },
} as const;
export type LearnerLevel = keyof typeof LEARNER_LEVELS;
export const learnerLevelSchema = z.enum(["junior_high", "university"]);

export const MODULE_IDS = [
  "scenarioDrawing",
  "aiExpansion",
  "aiErrorCheck",
  "aiLanguage",
] as const;
export type ModuleId = (typeof MODULE_IDS)[number];
export type GroupModules = Record<ModuleId, boolean>;

export const MODULES: Record<
  ModuleId,
  { label: string; description: string; requires?: ModuleId }
> = {
  scenarioDrawing: {
    label: "自繪情境圖",
    description: "學生除了概念圖，另外畫情境圖。有 AI 知識擴展時，AI 也會讀取這張圖。",
  },
  aiExpansion: {
    label: "AI 知識擴展",
    description: "AI 讀取學生的圖並提出候選概念，由學生決定去留。不勾選時，學生自行查資料後上傳整合圖，AI 只把圖轉成數位版。",
  },
  aiErrorCheck: {
    label: "AI 疑誤標示",
    description: "AI 標出學生圖中疑似錯誤或待查證的地方，由學生決定是否修正。",
    requires: "aiExpansion",
  },
  aiLanguage: {
    label: "AI 英文詞彙與句型",
    description: "提供講述架構與逐句分級提示。不勾選時，學生自行準備句子並練習。",
  },
};

export const SHARED_OPTION_IDS = [
  "pretest",
  "posttestMap",
  "resourceLog",
  "decisionReasons",
  "teacherReview",
] as const;
export type SharedOptionId = (typeof SHARED_OPTION_IDS)[number];

export const SHARED_OPTIONS: Record<
  SharedOptionId,
  { label: string; description: string }
> = {
  pretest: {
    label: "口說前測",
    description: "開始前先錄一段沒有提示的英文口說，可用來比較兩組起點。",
  },
  posttestMap: {
    label: "正式報告時可以看概念圖",
    description: "不勾選時，兩組都只能憑記憶報告。",
  },
  resourceLog: {
    label: "記錄查閱的資料",
    description: "兩組學生整合概念圖時，都要寫下查了哪些教材或網站。有 AI 的組別可以勾選「沒有查閱」。",
  },
  decisionReasons: {
    label: "記錄採納或拒絕 AI 的理由",
    description: "學生保留、移除 AI 建議或處理疑誤標示時，要選擇理由。只影響有 AI 知識擴展的組別。",
  },
  teacherReview: {
    label: "教師知識核驗",
    description: "學生完成後，老師可逐項核對概念圖並寫下修正，學生登入後看得到。",
  },
};

export const GROUP_IDS = ["G1", "G2"] as const;
export type GroupId = (typeof GROUP_IDS)[number];
export const groupIdSchema = z.enum(GROUP_IDS);

const modulesSchema = z.object({
  scenarioDrawing: z.boolean(),
  aiExpansion: z.boolean(),
  aiErrorCheck: z.boolean(),
  aiLanguage: z.boolean(),
});

const groupSchema = z.object({
  label: z.string().trim().min(1).max(40),
  modules: modulesSchema,
});

const instructionSchema = z.string().trim().min(5).max(2_000);

export const experimentSchema = z.object({
  preset: z.enum(["A", "B", "C", "custom"]),
  groups: z.object({ G1: groupSchema, G2: groupSchema }),
  shared: z.object({
    pretest: z.boolean(),
    posttestMap: z.boolean(),
    resourceLog: z.boolean(),
    decisionReasons: z.boolean(),
    teacherReview: z.boolean(),
  }),
  /** Stage instructions for a group working without the matching AI module. */
  selfDirectedInstructions: z.object({
    visualization: instructionSchema,
    self_concept_map: instructionSchema,
    ai_concept_map: instructionSchema,
    sentence_scaffold: instructionSchema,
  }),
});
export type ExperimentConfig = z.infer<typeof experimentSchema>;
export type ExperimentPresetId = "A" | "B" | "C";
export type SelfDirectedStageId = keyof ExperimentConfig["selfDirectedInstructions"];

export const DEFAULT_SELF_DIRECTED_INSTRUCTIONS: ExperimentConfig["selfDirectedInstructions"] = {
  visualization:
    "畫出和主題有關的情境，可以用多個畫面或流程呈現；上傳後，自行標記至少三個你原本就知道的英文詞彙。",
  self_concept_map:
    "先自行在紙上手繪概念、方向連線與關係詞，完成後拍照上傳。這張原始圖會另外保存。",
  ai_concept_map:
    "查閱課程教材、可信文獻或網路資源，自行查證並補充或修正你的概念圖；完成後拍照上傳整合後的版本，並記下查閱的資料。請不要使用生成式 AI 或 AI 搜尋摘要。",
  sentence_scaffold:
    "依整合後的概念圖，自行準備英文詞彙與至少三個句子，再完成一段口說練習。可以查字典，請不要使用生成式 AI。",
};

const modules = (...enabled: ModuleId[]): GroupModules =>
  Object.fromEntries(MODULE_IDS.map((id) => [id, enabled.includes(id)])) as GroupModules;

export const EXPERIMENT_PRESETS: Record<
  ExperimentPresetId,
  { label: string; question: string; groups: ExperimentConfig["groups"] }
> = {
  A: {
    label: "方案 A｜概念圖＋AI 支援",
    question: "AI 輔助的學習成效，是否優於自主查閱資料？",
    groups: {
      G1: { label: "自主資源查閱", modules: modules() },
      G2: { label: "AI 輔助", modules: modules("aiExpansion", "aiErrorCheck", "aiLanguage") },
    },
  },
  B: {
    label: "方案 B｜情境圖＋概念圖＋AI",
    question: "兩組都畫兩種圖時，AI 輔助是否仍優於自主查閱資料？",
    groups: {
      G1: { label: "雙重表徵＋自主資源查閱", modules: modules("scenarioDrawing") },
      G2: { label: "雙重表徵＋AI 輔助", modules: modules(...MODULE_IDS) },
    },
  },
  C: {
    label: "方案 C｜單圖與雙重表徵比較",
    question: "兩組都有相同 AI 支援時，加畫情境圖是否更有幫助？",
    groups: {
      G1: { label: "單一概念圖＋AI", modules: modules("aiExpansion", "aiErrorCheck", "aiLanguage") },
      G2: { label: "雙重表徵＋AI", modules: modules(...MODULE_IDS) },
    },
  },
};

export function experimentFromPreset(preset: ExperimentPresetId): ExperimentConfig {
  return structuredClone({
    preset,
    groups: EXPERIMENT_PRESETS[preset].groups,
    shared: {
      pretest: true,
      posttestMap: true,
      resourceLog: true,
      decisionReasons: true,
      teacherReview: true,
    },
    selfDirectedInstructions: DEFAULT_SELF_DIRECTED_INSTRUCTIONS,
  });
}

/** Turns a module on or off, together with the modules that depend on it. */
export function withModule(
  current: GroupModules,
  id: ModuleId,
  enabled: boolean,
): GroupModules {
  const next = { ...current, [id]: enabled };
  for (const other of MODULE_IDS) {
    const required = MODULES[other].requires;
    if (required && !next[required]) next[other] = false;
  }
  return next;
}

/** The preset whose groups match exactly, or "custom" once a box was changed. */
export function matchingPreset(groups: ExperimentConfig["groups"]): ExperimentConfig["preset"] {
  const same = (preset: ExperimentPresetId) =>
    GROUP_IDS.every((group) =>
      MODULE_IDS.every(
        (id) =>
          EXPERIMENT_PRESETS[preset].groups[group].modules[id] === groups[group].modules[id],
      ),
    );
  return (["A", "B", "C"] as const).find(same) ?? "custom";
}

export function moduleDifferences(groups: ExperimentConfig["groups"]): ModuleId[] {
  return MODULE_IDS.filter((id) => groups.G1.modules[id] !== groups.G2.modules[id]);
}

export function experimentProblem(experiment: ExperimentConfig): string | null {
  for (const group of GROUP_IDS) {
    for (const id of MODULE_IDS) {
      const required = MODULES[id].requires;
      if (required && experiment.groups[group].modules[id] && !experiment.groups[group].modules[required]) {
        return `${group} 的「${MODULES[id].label}」需要同時勾選「${MODULES[required].label}」。`;
      }
    }
  }
  return moduleDifferences(experiment.groups).length
    ? null
    : "G1 和 G2 的模組完全相同，無法比較。請至少讓一個模組不同。";
}

// ---- What one student gets ---------------------------------------------------

export type StudentFlow = {
  modules: GroupModules;
  shared: Record<SharedOptionId, boolean>;
  learnerLevel: LearnerLevel;
  /** Macro/Micro sections may be shown while recording the posttest. */
  posttestSections: boolean;
  /** Part of a two-group design (uses the four-colour source marking). */
  experiment: boolean;
  /** Recordings are optional: the task only tries out the flow. */
  testMode: boolean;
  stageIds: StageId[];
};

type FlowSource = {
  experiment?: ExperimentConfig;
  learnerLevel?: LearnerLevel;
  testMode?: boolean;
};

export function studentFlow(
  config: FlowSource,
  groupId: string | null | undefined,
): StudentFlow {
  const learnerLevel = config.learnerLevel ?? "junior_high";
  const testMode = config.testMode === true;
  if (!config.experiment) {
    return {
      modules: modules("scenarioDrawing", "aiExpansion", "aiLanguage"),
      shared: {
        pretest: true,
        posttestMap: true,
        resourceLog: false,
        decisionReasons: false,
        teacherReview: false,
      },
      learnerLevel,
      posttestSections: true,
      experiment: false,
      testMode,
      stageIds: STAGES.map((stage) => stage.id),
    };
  }
  const parsed = groupIdSchema.safeParse(groupId);
  // Never guess: a wrong default would give a control student the AI support.
  if (!parsed.success) throw new Error("Session has no valid experiment group.");
  const { groups, shared } = config.experiment;
  const own = groups[parsed.data].modules;
  return {
    modules: own,
    shared,
    learnerLevel,
    // The posttest must be the same for both groups, so the AI-built sections
    // appear only when both groups have them.
    posttestSections: GROUP_IDS.every((id) => groups[id].modules.aiLanguage),
    experiment: true,
    testMode,
    stageIds: STAGES.map((stage) => stage.id).filter((id) =>
      id === "pretest"
        ? shared.pretest
        : id === "visualization"
          ? own.scenarioDrawing
          : id === "image_analysis"
            ? own.scenarioDrawing && own.aiExpansion
            : true,
    ),
  };
}

const SELF_DIRECTED_STAGES: Partial<Record<StageId, Partial<StageDefinition>>> = {
  visualization: {
    description: "上傳手繪圖，並自主標記英文詞彙。",
    aiEnabled: false,
  },
  self_concept_map: {
    description: "先自行手繪概念與關係，拍照上傳並保存原始版本。",
  },
  ai_concept_map: {
    shortLabel: "整合",
    title: "查閱資料並整合概念圖",
    description: "自行查閱與查證資料，補充或修正後上傳整合圖。",
    aiEnabled: false,
  },
  sentence_scaffold: {
    shortLabel: "練習",
    title: "英文準備與口說練習",
    description: "自行準備英文詞彙與句子，並練習口說。",
    aiEnabled: false,
  },
};

/** True when the student does this stage without the AI support it could have. */
export function selfDirectedStage(flow: StudentFlow, stage: StageId): boolean {
  if (stage === "visualization") return !flow.stageIds.includes("image_analysis");
  if (stage === "self_concept_map" || stage === "ai_concept_map") return !flow.modules.aiExpansion;
  if (stage === "sentence_scaffold") return !flow.modules.aiLanguage;
  return false;
}

/** Stages where the student works with AI output, not background analysis. */
export function aiHelpStage(flow: StudentFlow, stage: StageId): boolean {
  return ["image_analysis", "ai_concept_map", "sentence_scaffold"].includes(stage) && !selfDirectedStage(flow, stage);
}

/** Whether the student hands in a photo (not a recording) in this stage. */
export function imageUploadStage(flow: StudentFlow, stage: StageId): boolean {
  return stage === "visualization" || stage === "self_concept_map" ||
    (stage === "ai_concept_map" && !flow.modules.aiExpansion);
}

/** The student's own stages, renumbered from 1 and named for their condition. */
export function flowStages(flow: StudentFlow): StageDefinition[] {
  return flow.stageIds.map((id, index) => ({
    ...STAGES.find((stage) => stage.id === id)!,
    ...(selfDirectedStage(flow, id) ? SELF_DIRECTED_STAGES[id] : {}),
    ...(flow.experiment && id === "posttest" && !flow.posttestSections
      ? { description: flow.shared.posttestMap ? "參考最後確認的概念圖，以自己的句子完成口說。" : "不看概念圖，以自己的句子完成口說。" }
      : {}),
    order: index + 1,
  }));
}

export const POSTTEST_SINGLE_MAP_INSTRUCTION =
  "請參考最後確認的概念圖，以自己的句子完成最後一次錄音；這裡不提供句首或示範句。";
export const POSTTEST_NO_MAP_INSTRUCTION =
  "請依這次學到的內容，用自己的句子完成最後一次錄音；這裡不提供概念圖、句首或示範句。";

/** The instruction to show, given what this student's group can actually use. */
export function flowInstruction(
  flow: StudentFlow,
  stage: StageId,
  instruction: string,
  experiment?: ExperimentConfig,
  /** The student's own reference has no sections to switch between. */
  singleMap = false,
): string {
  if (experiment && selfDirectedStage(flow, stage)) {
    return experiment.selfDirectedInstructions[stage as SelfDirectedStageId];
  }
  // Only the built-in text is adapted; a teacher's own wording is kept.
  if (stage === "posttest" && instruction === POSTTEST_REFERENCE_INSTRUCTION) {
    if (!flow.shared.posttestMap) return POSTTEST_NO_MAP_INSTRUCTION;
    if (!flow.posttestSections || singleMap) return POSTTEST_SINGLE_MAP_INSTRUCTION;
  }
  return instruction;
}

/** "G1 自主資源查閱", for teachers only; null when the task has no groups. */
export function groupName(config: FlowSource, groupId: string | null | undefined): string | null {
  const parsed = groupIdSchema.safeParse(groupId);
  return config.experiment && parsed.success
    ? `${parsed.data} ${config.experiment.groups[parsed.data].label}`
    : null;
}

// ---- Group assignment --------------------------------------------------------

/**
 * Random assignment that keeps the groups as even as possible, counting the
 * codes that already exist. `randomInt(n)` returns an integer in [0, n).
 */
export function balancedGroups(
  count: number,
  existing: Record<GroupId, number>,
  randomInt: (max: number) => number,
): GroupId[] {
  const totals = { ...existing };
  const assigned: GroupId[] = [];
  for (let index = 0; index < count; index += 1) {
    const next: GroupId =
      totals.G1 === totals.G2
        ? GROUP_IDS[randomInt(2)]
        : totals.G1 < totals.G2
          ? "G1"
          : "G2";
    totals[next] += 1;
    assigned.push(next);
  }
  // Shuffle so the order of the codes says nothing about the group.
  for (let index = assigned.length - 1; index > 0; index -= 1) {
    const other = randomInt(index + 1);
    [assigned[index], assigned[other]] = [assigned[other], assigned[index]];
  }
  return assigned;
}
