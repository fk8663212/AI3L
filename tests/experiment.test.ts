import { describe, expect, it } from "vitest";
import { conceptExpansionPrompt, DEFAULT_TASK_PROMPT_CONFIG } from "@/lib/ai/prompts";
import { promptConfigForLearner } from "@/lib/ai/experiment-prompts";
import { promptAuditCatalog } from "@/lib/ai/prompt-audit";
import type { ConceptMap } from "@/lib/ai/schemas";
import { DEFAULT_TASK_CONFIG, normalizeTaskConfig } from "@/lib/domain/default-task";
import {
  balancedGroups,
  experimentFromPreset,
  experimentProblem,
  flowInstruction,
  flowStages,
  matchingPreset,
  moduleDifferences,
  studentFlow,
  withModule,
} from "@/lib/domain/experiment";
import { applyFeedbackDecisions, usableFeedback, type MapFeedback } from "@/lib/domain/map-feedback";
import { prePostCsv, summarizeByGroup } from "@/lib/domain/pre-post-report";
import { stageChecklist } from "@/lib/domain/stage-checklist";
import { evaluateStageGate, POSTTEST_REFERENCE_INSTRUCTION, STAGE_IDS } from "@/lib/domain/stages";
import { teacherReviewProblem } from "@/lib/domain/teacher-review";

const flowOf = (preset: "A" | "B" | "C", group: "G1" | "G2") =>
  studentFlow({ experiment: experimentFromPreset(preset) }, group);

describe("experiment presets", () => {
  it("keeps a task without groups on the original seven stages", () => {
    const flow = studentFlow({}, null);
    expect(flow.stageIds).toEqual([...STAGE_IDS]);
    expect(flow.experiment).toBe(false);
    expect(flowStages(flow).map((stage) => stage.title)).not.toContain("查閱資料並整合概念圖");
  });

  it("gives each group the stages of its plan", () => {
    const single = ["pretest", "self_concept_map", "ai_concept_map", "sentence_scaffold", "posttest"];
    expect(flowOf("A", "G1").stageIds).toEqual(single);
    expect(flowOf("A", "G2").stageIds).toEqual(single);
    // Both groups draw a scenario; only the AI group gets it analysed.
    expect(flowOf("B", "G1").stageIds).toEqual(["pretest", "visualization", ...single.slice(1)]);
    expect(flowOf("B", "G2").stageIds).toEqual([...STAGE_IDS]);
    expect(flowOf("C", "G1").stageIds).toEqual(single);
    expect(flowOf("C", "G2").stageIds).toEqual([...STAGE_IDS]);
  });

  it("compares exactly what each plan says it compares", () => {
    const ai = ["aiExpansion", "aiErrorCheck", "aiLanguage"];
    expect(moduleDifferences(experimentFromPreset("A").groups)).toEqual(ai);
    expect(moduleDifferences(experimentFromPreset("B").groups)).toEqual(ai);
    expect(moduleDifferences(experimentFromPreset("C").groups)).toEqual(["scenarioDrawing"]);
  });

  it("numbers stages from 1 and drops the pretest when it is off", () => {
    const experiment = experimentFromPreset("A");
    experiment.shared.pretest = false;
    const stages = flowStages(studentFlow({ experiment }, "G1"));
    expect(stages.map((stage) => stage.order)).toEqual([1, 2, 3, 4]);
    expect(stages[0].id).toBe("self_concept_map");
  });

  it("refuses to guess a missing group", () => {
    expect(() => studentFlow({ experiment: experimentFromPreset("A") }, null)).toThrow();
  });

  it("detects custom combinations, equal groups and missing requirements", () => {
    const { groups } = experimentFromPreset("A");
    groups.G2.modules = withModule(groups.G2.modules, "aiLanguage", false);
    expect(matchingPreset(groups)).toBe("custom");
    // Error marks need the expansion, so they go together.
    groups.G2.modules = withModule(groups.G2.modules, "aiExpansion", false);
    expect(groups.G2.modules.aiErrorCheck).toBe(false);
    expect(experimentProblem({ ...experimentFromPreset("A"), groups })).toContain("完全相同");
    groups.G2.modules.aiErrorCheck = true;
    expect(experimentProblem({ ...experimentFromPreset("A"), groups })).toContain("AI 知識擴展");
  });

  it("survives saving and rejects a damaged design", () => {
    const experiment = experimentFromPreset("B");
    const config = normalizeTaskConfig({ ...DEFAULT_TASK_CONFIG, experiment, learnerLevel: "university" });
    expect(config.experiment).toEqual(experiment);
    expect(config.learnerLevel).toBe("university");
    expect(normalizeTaskConfig(DEFAULT_TASK_CONFIG).experiment).toBeUndefined();
    expect(() => normalizeTaskConfig({ ...DEFAULT_TASK_CONFIG, experiment: { preset: "A" } as never })).toThrow();
  });
});

describe("equal posttest conditions", () => {
  it("offers sections only when both groups have them", () => {
    expect(flowOf("A", "G2").posttestSections).toBe(false);
    expect(flowOf("C", "G1").posttestSections).toBe(true);
  });

  it("gives both groups the same built-in posttest instruction", () => {
    const experiment = experimentFromPreset("A");
    const text = (group: "G1" | "G2") =>
      flowInstruction(studentFlow({ experiment }, group), "posttest", POSTTEST_REFERENCE_INSTRUCTION, experiment);
    expect(text("G1")).toBe(text("G2"));
    experiment.shared.posttestMap = false;
    expect(text("G1")).toBe(text("G2"));
    expect(text("G1")).toContain("不提供概念圖");
    expect(flowInstruction(studentFlow({ experiment }, "G1"), "posttest", "老師自訂的說明", experiment)).toBe("老師自訂的說明");
  });
});

describe("test mode", () => {
  const nothing = {
    audioCount: 0, imageCount: 0, selfLabelCount: 0, pendingVocabularyDecisions: 0, pendingConceptDecisions: 0,
    sentenceCount: 0, aiOutputReady: false, annotatedImageReady: false,
  };

  it("is off unless the teacher turned it on", () => {
    expect(studentFlow({}, null).testMode).toBe(false);
    expect(normalizeTaskConfig(DEFAULT_TASK_CONFIG).testMode).toBeUndefined();
    expect(normalizeTaskConfig({ ...DEFAULT_TASK_CONFIG, testMode: "yes" as never }).testMode).toBeUndefined();
    expect(normalizeTaskConfig({ ...DEFAULT_TASK_CONFIG, testMode: true }).testMode).toBe(true);
    expect(evaluateStageGate("posttest", nothing).code).toBe("AUDIO_REQUIRED");
  });

  it("waives the recording and nothing else", () => {
    const evidence = { ...nothing, recordingOptional: true };
    expect(evaluateStageGate("pretest", evidence).ok).toBe(true);
    expect(evaluateStageGate("posttest", evidence).ok).toBe(true);
    expect(evaluateStageGate("visualization", evidence).code).toBe("IMAGE_REQUIRED");
    expect(evaluateStageGate("self_concept_map", evidence).code).toBe("CONCEPT_MAP_REQUIRED");
    expect(evaluateStageGate("sentence_scaffold", { ...evidence, aiOutputReady: true }).code).toBe("SENTENCES_REQUIRED");
    expect(evaluateStageGate("sentence_scaffold", { ...evidence, aiOutputReady: true, sentenceCount: 3 }).ok).toBe(true);
  });

  it("marks the recording as optional on the student's list", () => {
    const steps = (testMode: boolean) => stageChecklist("pretest", [], { flow: studentFlow({ testMode }, null) });
    expect(steps(true)[0]).toMatchObject({ done: false, optional: true });
    expect(steps(true)[0].label).toContain("測試模式可跳過");
    expect(steps(false)[0].optional).toBeUndefined();
  });

  it("marks test rows in the report file", () => {
    const none = { durationSeconds: null, wordCount: null, wordsPerMinute: null, contentUnits: null, pauseCount: null };
    const row = { sessionId: "s", studentLabel: null, completed: true, currentStage: "posttest", pre: none, post: none };
    const lines = prePostCsv([{ ...row, testMode: true }, row]).split("\r\n");
    expect(lines[0].endsWith("group,test_mode")).toBe(true);
    expect(lines[1].endsWith(",true")).toBe(true);
    expect(lines[2].endsWith(",false")).toBe(true);
  });
});

describe("balanced assignment", () => {
  const seeded = (seed: number) => (max: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % max;
  };
  it("splits evenly and evens out earlier codes", () => {
    for (let seed = 1; seed < 30; seed += 1) {
      const groups = balancedGroups(21, { G1: 0, G2: 0 }, seeded(seed));
      const g1 = groups.filter((id) => id === "G1").length;
      expect(Math.abs(g1 - (21 - g1))).toBe(1);
    }
    expect(balancedGroups(4, { G1: 5, G2: 1 }, seeded(3))).toEqual(["G2", "G2", "G2", "G2"]);
  });
});

describe("AI prompts", () => {
  const input = { taskTitle: "國中生的一天", studentMap: {}, acceptedVocabulary: [] };

  it("leaves junior-high tasks unchanged", () => {
    expect(promptConfigForLearner(DEFAULT_TASK_PROMPT_CONFIG)).toBe(DEFAULT_TASK_PROMPT_CONFIG);
    expect(conceptExpansionPrompt(input)).not.toContain("【疑誤標示】");
  });

  it("raises the level without touching the task title", () => {
    const config = promptConfigForLearner(DEFAULT_TASK_PROMPT_CONFIG, "university");
    expect(Object.values(config).join("\n")).not.toContain("國中");
    expect(config.baseSystemPrompt).toContain("EMI");
    const prompt = conceptExpansionPrompt({ ...input, learnerLevel: "university", errorCheck: true }, config.conceptExpansionTemplate);
    expect(prompt).toContain("國中生的一天");
    expect(prompt.replaceAll("國中生的一天", "")).not.toContain("國中");
    expect(prompt).toContain("【疑誤標示】");
  });

  it("shows the extra calls in the audit view", () => {
    const ids = (design: Parameters<typeof promptAuditCatalog>[2]) =>
      promptAuditCatalog(undefined, undefined, design).stages.flatMap((stage) => stage.calls.map((call) => call.id));
    expect(ids({ experiment: experimentFromPreset("A") })).toContain("map_transcription");
    expect(ids({ experiment: experimentFromPreset("C") })).not.toContain("map_transcription");
    expect(ids({})).not.toContain("map_transcription");
  });
});

const map: ConceptMap = {
  nodes: [
    { id: "a", labelEn: "plant", labelZh: "植物", category: "concept", source: "student" },
    { id: "b", labelEn: "light", labelZh: "光", category: "concept", source: "ai" },
  ],
  edges: [{ id: "e", from: "a", to: "b", relationEn: "makes", relationZh: "製造", source: "student" }],
};
const remark = (id: string, targetId: string, correctionEn: string | null = null): MapFeedback => ({
  id, targetId, kind: "possible_error", reasonZh: "理由", questionZh: "問題？", correctionEn, correctionZh: null,
});

describe("error marks", () => {
  it("keeps remarks about the student's own items only, one per item", () => {
    expect(usableFeedback(map, [remark("1", "a"), remark("2", "a"), remark("3", "b"), remark("4", "gone"), remark("5", "e")]).map((item) => item.id))
      .toEqual(["1", "5"]);
  });

  it("changes the map only as the student decided", () => {
    const feedback = [remark("1", "a"), remark("5", "e", "needs")];
    const kept = applyFeedbackDecisions(map, feedback, [{ id: "1", status: "kept" }, { id: "5", status: "kept" }]);
    expect(kept.map).toEqual(map);
    const changed = applyFeedbackDecisions(map, feedback, [
      { id: "1", status: "revised", labelEn: "green plant" },
      { id: "5", status: "adopted" },
    ]).map;
    expect(changed.nodes[0]).toMatchObject({ labelEn: "green plant", labelZh: "植物", source: "student", edited: true });
    expect(changed.edges[0]).toMatchObject({ relationEn: "needs", source: "student" });
  });

  it("needs a decision for every remark", () => {
    expect(() => applyFeedbackDecisions(map, [remark("1", "a")], [])).toThrow();
    expect(() => applyFeedbackDecisions(map, [], [{ id: "x", status: "kept" }])).toThrow();
    // Nothing to adopt when the AI gave no replacement text.
    expect(() => applyFeedbackDecisions(map, [remark("1", "a")], [{ id: "1", status: "adopted" }])).toThrow();
  });
});

describe("teacher review and group report", () => {
  it("must cover the whole map and explain each fix", () => {
    const all = ["a", "b", "e"].map((id) => ({ id, verdict: "correct" as const }));
    expect(teacherReviewProblem(map, all)).toBeNull();
    expect(teacherReviewProblem(map, all.slice(1))).not.toBeNull();
    expect(teacherReviewProblem(map, [...all.slice(1), { id: "a", verdict: "needs_fix" }])).toContain("需修正");
    expect(teacherReviewProblem(map, [...all, { id: "zzz", verdict: "correct" }])).not.toBeNull();
  });

  it("summarises each group on its own", () => {
    const none = { durationSeconds: null, wordCount: null, wordsPerMinute: null, contentUnits: null, pauseCount: null };
    const row = (group: string, pre: number, post: number) => ({
      sessionId: `${group}${pre}`, studentLabel: null, group, completed: true, currentStage: "posttest",
      pre: { ...none, wordCount: pre }, post: { ...none, wordCount: post },
    });
    const groups = summarizeByGroup([row("G2 AI", 10, 30), row("G1 self", 10, 12), row("G1 self", 20, 24)]);
    expect(groups.map((item) => [item.group, item.students, item.summary.wordCount.meanChange]))
      .toEqual([["G1 self", 2, 3], ["G2 AI", 1, 20]]);
  });
});
