import { describe, expect, it } from "vitest";
import { conceptExpansionPrompt } from "@/lib/ai/prompts";
import { bilingual } from "@/lib/domain/bilingual";
import { DEFAULT_TASK, DEFAULT_TASK_CONFIG } from "@/lib/domain/default-task";
import { flowInstruction, studentFlow } from "@/lib/domain/experiment";
import { instructionsForLevel } from "@/lib/domain/learner-instructions";
import { applySpeakingTemplateInstructions, SPEAKING_TEMPLATES, type SpeakingTemplateId } from "@/lib/domain/speaking-templates";
import { POSTTEST_REFERENCE_INSTRUCTION } from "@/lib/domain/stages";

const BUILT_IN_CONFIGS = {
  legacy: DEFAULT_TASK_CONFIG.stageConfig,
  ...Object.fromEntries((Object.keys(SPEAKING_TEMPLATES) as SpeakingTemplateId[]).map((id) =>
    [id, applySpeakingTemplateInstructions(DEFAULT_TASK_CONFIG.stageConfig, id)])),
};

describe("built-in instructions per learner level", () => {
  it.each(Object.entries(BUILT_IN_CONFIGS))("drops life-experience wording for university tasks, and restores it (%s)", (_, config) => {
    const university = instructionsForLevel(config, "university");
    for (const stage of Object.values(university)) expect(stage.instruction).not.toMatch(/經驗|做過|去過|印象中|記憶|體驗/);
    expect(university).not.toEqual(config);
    expect(university.pretest.minimumRecordingSeconds).toBe(30);
    expect(instructionsForLevel(university, "university")).toEqual(university);
    expect(instructionsForLevel(university, "junior_high")).toEqual(config);
    expect(instructionsForLevel(config, "junior_high")).toEqual(config);
  });

  it("never changes a teacher's own text", () => {
    const custom = structuredClone(DEFAULT_TASK_CONFIG.stageConfig);
    custom.ai_concept_map.instruction = "補述不代表你真的做過。請和同學討論。";
    expect(instructionsForLevel(custom, "university").ai_concept_map).toEqual(custom.ai_concept_map);
  });

  it("keeps the sample topic in the sample task only", () => {
    expect(JSON.stringify(DEFAULT_TASK_CONFIG.stageConfig)).not.toContain("大稻埕");
    expect(DEFAULT_TASK.config.stageConfig.pretest.instruction).toContain("大稻埕");
  });
});

describe("a map without sections or Chinese", () => {
  it("does not mention sections when the student's reference has none", () => {
    const flow = studentFlow(DEFAULT_TASK_CONFIG, null);
    expect(flowInstruction(flow, "posttest", POSTTEST_REFERENCE_INSTRUCTION)).toContain("切換");
    expect(flowInstruction(flow, "posttest", POSTTEST_REFERENCE_INSTRUCTION, undefined, true)).not.toContain("切換");
    expect(flowInstruction(flow, "posttest", "老師自訂的說明", undefined, true)).toBe("老師自訂的說明");
  });

  it("shows a label once when there is no separate Chinese", () => {
    expect(bilingual("Water", "水")).toBe("Water · 水");
    expect(bilingual("Water", "Water ")).toBe("Water");
  });
});

describe("the student's own words in the AI map", () => {
  it.each([false, true])("must be copied word for word, whatever template the teacher wrote (error check %s)", (errorCheck) => {
    const prompt = conceptExpansionPrompt({ taskTitle: "T", studentMap: {}, acceptedVocabulary: [], errorCheck }, "老師自訂的提示");
    expect(prompt).toContain("【學生原文逐字保留】");
    expect(prompt).not.toContain("照原意");
  });
});
