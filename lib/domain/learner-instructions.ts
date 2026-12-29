import { DEFAULT_TASK_CONFIG, type TaskConfig } from "@/lib/domain/default-task";
import type { LearnerLevel } from "@/lib/domain/experiment";
import {
  SPEAKING_TEMPLATES,
  speakingTemplateInstructions,
  type SpeakingTemplateId,
} from "@/lib/domain/speaking-templates";

/** Life-experience wording in our built-in text, and its subject-content version. */
const UNIVERSITY_WORDING: ReadonlyArray<readonly [string, string]> = [
  ["請用英文描述本次任務中你觀察到的場景與經驗", "請用英文說明你目前對本次主題的理解"],
  ["請用英文說明本次任務中的活動、製作經驗或事件", "請用英文說明你目前所知道的過程或發展"],
  ["畫出你印象中的場景，包含人物、物件與事件", "畫出和主題有關的情境或過程，包含重要的物件與現象"],
  ["依自己的記憶畫下活動或事件", "依自己目前的理解畫下過程或事件"],
  ["或自己的處理經驗", "或可能的處理方式"],
  ["是否符合圖畫或實際經驗", "是否符合你的圖"],
  ["是否符合原圖或實際經驗", "是否符合原圖"],
  ["是否真的出現在圖畫或經驗中", "是否真的出現在圖畫中"],
  ["提出的特色或體驗", "提出的概念與細節"],
  ["補述不代表你真的去過或做過", "補述是待查證的建議，不一定正確"],
  ["補述不代表你真的做過", "補述是待查證的建議，不一定正確"],
  [
    "不代表你真的做過；只保留符合自己經驗或想表達內容的概念與關係",
    "不一定正確；請查證後，只保留你確認過也想表達的概念與關係",
  ],
];

const forUniversity = (text: string) =>
  UNIVERSITY_WORDING.reduce((result, [from, to]) => result.replace(from, to), text);

const BUILT_IN = [
  ...new Set([
    ...Object.values(DEFAULT_TASK_CONFIG.stageConfig).map((stage) => stage.instruction),
    ...(Object.keys(SPEAKING_TEMPLATES) as SpeakingTemplateId[]).flatMap((id) =>
      Object.values(speakingTemplateInstructions(id)),
    ),
  ]),
];

/** Words the built-in instructions for the learner level; a teacher's own text is kept. */
export function instructionsForLevel(
  stageConfig: TaskConfig["stageConfig"],
  level: LearnerLevel,
): TaskConfig["stageConfig"] {
  return Object.fromEntries(
    Object.entries(stageConfig).map(([id, stage]) => {
      const original = BUILT_IN.find(
        (text) => text === stage.instruction || forUniversity(text) === stage.instruction,
      );
      if (!original) return [id, stage];
      return [id, { ...stage, instruction: level === "university" ? forUniversity(original) : original }];
    }),
  ) as TaskConfig["stageConfig"];
}
