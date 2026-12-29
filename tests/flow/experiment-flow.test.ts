import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Same doubles as stage-flow.test.ts: real routes, services and SQL; fake AI
// provider, blob storage and sign-in.
vi.mock("@/lib/db/client", async () => {
  const { createTestDb } = await import("./test-db");
  const db = await createTestDb();
  return { getDb: () => db };
});
const claims = vi.hoisted(() => ({ current: null as null | { sessionId: string } }));
vi.mock("@/lib/security/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/session")>()),
  getStudentClaims: async () => (claims.current ? { role: "student", ...claims.current } : null),
  getAdminClaims: async () => ({ role: "admin" }),
}));
const background = vi.hoisted(() => ({ pending: [] as Promise<unknown>[] }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    background.pending.push(Promise.resolve().then(task));
  },
}));
const ai = vi.hoisted(() => ({ generateStructured: vi.fn() }));
vi.mock("@/lib/ai/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/provider")>()),
  generateStructured: ai.generateStructured,
}));
vi.mock("@vercel/blob", async () => {
  const { tinyPng } = await import("./fixtures");
  return {
    put: vi.fn(async (pathname: string) => ({ url: `https://blob.test/${pathname}?v=${Math.random()}`, pathname })),
    del: vi.fn(async () => undefined),
    head: vi.fn(),
    get: vi.fn(async () => ({
      statusCode: 200,
      stream: new Blob([new Uint8Array(await tinyPng())]).stream(),
      blob: { contentType: "image/png", etag: "test" },
    })),
  };
});

import { POST as adminAction } from "@/app/api/admin/actions/route";
import { POST } from "@/app/api/student/actions/route";
import { DELETE as deleteImage, POST as uploadImage } from "@/app/api/student/uploads/image/route";
import { getDb } from "@/lib/db/client";
import { accessCodes, artifacts, providerCredentials, studentSessions, tasks } from "@/lib/db/schema";
import { DEFAULT_TASK_CONFIG } from "@/lib/domain/default-task";
import { experimentFromPreset, type ExperimentConfig, type GroupId } from "@/lib/domain/experiment";
import { speakingTemplateSelection } from "@/lib/domain/speaking-templates";
import type { StageId } from "@/lib/domain/stages";
import { encryptSecret, hashAccessCode } from "@/lib/security/crypto";
import { createTaskRevision, exportResearchData, overrideSessionStage, saveTaskDraft } from "@/lib/services/admin-service";
import { generateAccessCodes, listAccessCodes } from "@/lib/services/access-code-service";
import { getAdminSessionLearningRecord, listAdminSessions } from "@/lib/services/admin-session-service";
import { prePostReport } from "@/lib/services/report-service";
import { getSessionView, saveRecordingAudio, startStudentSession } from "@/lib/services/session-service";
import { conceptMapOutput, imageAnalysisOutput, sentenceScaffoldOutput, tinyPng } from "./fixtures";

const transcription = () => ({
  nodes: [
    { id: "t1", labelEn: "photosynthesis", labelZh: "光合作用" },
    { id: "t2", labelEn: "lihgt", labelZh: "光" },
  ],
  edges: [
    { id: "r1", from: "t1", to: "t2", relationEn: "needs", relationZh: "需要" },
    { id: "r2", from: "t1", to: "missing", relationEn: "x", relationZh: "x" },
  ],
});

const schemaNames = () => ai.generateStructured.mock.calls.map(([call]) => call.schemaName as string);
const id = () => claims.current!.sessionId;
const view = () => getSessionView(id());

async function request(handler: (request: Request) => Promise<Response>, init: RequestInit) {
  const response = await handler(new Request("http://localhost/api/test", init));
  const json = await response.json();
  while (background.pending.length) await Promise.all(background.pending.splice(0));
  return { status: response.status, code: json.error?.code as string | undefined, data: json.data };
}
const json = (method: string, body: unknown): RequestInit => ({
  method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const act = (body: Record<string, unknown>) => request(POST, json("POST", body));

async function upload(stage: StageId) {
  const form = new FormData();
  form.set("stage", stage);
  form.set("file", new File([new Uint8Array(await tinyPng())], "map.png", { type: "image/png" }));
  return request(uploadImage, { method: "POST", body: form });
}

const record = (stage: StageId) =>
  saveRecordingAudio({
    sessionId: id(),
    stageId: stage,
    audio: { storageLocator: `drive-${randomUUID()}`, mimeType: "audio/webm", sizeBytes: 100, data: { durationSeconds: 40 } },
  });

async function complete() {
  const { session } = await view();
  return act({ action: "complete_stage", stage: session.currentStage, stateVersion: session.stateVersion });
}

async function newTask(experiment: ExperimentConfig, config: Partial<typeof DEFAULT_TASK_CONFIG> = {}) {
  const [task] = await getDb().insert(tasks).values({
    slug: `exp-${randomUUID()}`,
    title: "Experiment task",
    description: "A two-group task used by the tests.",
    status: "published",
    provider: "google",
    modelId: "gemini-test",
    config: { ...DEFAULT_TASK_CONFIG, ...config, experiment },
    publishedAt: new Date(),
  }).returning();
  return task;
}

async function signIn(taskId: string, group: GroupId) {
  const [{ code }] = await generateAccessCodes(taskId, 1, null, group);
  const session = await startStudentSession(hashAccessCode(code));
  claims.current = { sessionId: session.id };
  await act({ action: "consent", accepted: true });
  return session;
}

/** A plan A control student, up to the stage where they extend their map. */
async function controlAtIntegration(experiment = experimentFromPreset("A"), config = {}) {
  const task = await newTask(experiment, config);
  await signIn(task.id, "G1");
  await record("pretest");
  await complete();
  await upload("self_concept_map");
  await complete();
  expect((await view()).session.currentStage).toBe("ai_concept_map");
  return task;
}

async function confirmTranscription() {
  await act({ action: "run_ai", stage: "ai_concept_map" });
  const generated = (await view()).artifacts.find((item) => item.type === "generated_concept_map")!;
  return act({ action: "review_concepts", rejectedIds: [], sourceArtifactId: generated.id });
}

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = "test-encryption-key-for-experiment-tests";
  process.env.ACCESS_CODE_PEPPER ??= "test-pepper-for-experiment-tests";
  const encrypted = encryptSecret("test-provider-key");
  await getDb().insert(providerCredentials).values({
    provider: "google", displayName: "Google", encryptedKey: encrypted.encryptedValue,
    encryptionIv: encrypted.encryptionIv, encryptionTag: encrypted.encryptionTag,
    keyLastFour: "-key", enabled: true, verifiedAt: new Date(),
  });
});

beforeEach(() => {
  ai.generateStructured.mockReset();
  ai.generateStructured.mockImplementation(async ({ schemaName }: { schemaName: string }) => {
    if (schemaName === "concept_map") {
      const map = conceptMapOutput();
      return { value: {
        ...map,
        feedback: [
          { id: "f1", targetId: map.nodes[0].id, kind: "possible_error", reasonZh: "理由", questionZh: "問題？", correctionEn: "paper kite", correctionZh: "紙風箏" },
          { id: "f2", targetId: map.nodes[1].id, kind: "needs_clarification", reasonZh: "理由", questionZh: "問題？", correctionEn: null, correctionZh: null },
        ],
      } };
    }
    return { value: schemaName === "concept_map_transcription" ? transcription()
      : schemaName === "image_analysis" ? imageAnalysisOutput() : sentenceScaffoldOutput() };
  });
});

describe("control group without AI (plan A, G1)", () => {
  it("finishes the task with transcription as its only AI step", async () => {
    // The template's AI outline must not be demanded from this group.
    await controlAtIntegration(undefined, { speakingTemplate: speakingTemplateSelection("spatial") });
    expect(schemaNames()).toEqual([]);

    expect((await upload("ai_concept_map")).status).toBe(200);
    expect((await confirmTranscription()).status).toBe(200);
    expect((await complete()).code).toBe("GATE_NOT_MET");
    expect((await act({ action: "save_resource_log", entries: [], none: true })).code).toBe("RESOURCES_REQUIRED");
    expect((await act({ action: "save_resource_log", entries: ["課本 p.42"] })).status).toBe(200);

    const map = (await view()).artifacts.find((item) => item.type === "concept_decisions")!.data.accepted as ReturnType<typeof conceptMapOutput>;
    // Copied as drawn, spelling mistake included, and all the student's own.
    expect(map.nodes.map((node) => [node.labelEn, node.source])).toEqual([["photosynthesis", "student"], ["lihgt", "student"]]);
    expect(map.edges).toHaveLength(1);
    const call = ai.generateStructured.mock.calls[0][0];
    expect(call.system).toContain("not a tutor");
    expect(call.prompt).not.toContain("背景補述");

    expect((await complete()).status).toBe(200);
    await act({ action: "save_sentences", sentences: ["One one.", "Two two.", "Three three."], hintLevel: 0, idempotencyKey: randomUUID() });
    await record("sentence_scaffold");
    expect((await complete()).status).toBe(200);
    await record("posttest");
    expect((await complete()).status).toBe(200);
    expect((await view()).session.completed).toBe(true);
    expect(schemaNames()).toEqual(["concept_map_transcription"]);
  });

  it("refuses every other AI request, whatever the page sends", async () => {
    await controlAtIntegration();
    await upload("ai_concept_map");
    await confirmTranscription();
    ai.generateStructured.mockClear();
    expect((await act({ action: "run_ai", stage: "image_analysis" })).code).toBe("AI_NOT_IN_CONDITION");
    expect((await act({ action: "run_ai", stage: "sentence_scaffold" })).code).toBe("AI_NOT_IN_CONDITION");
    expect((await act({ action: "build_speaking_outline" })).code).toBe("AI_NOT_IN_CONDITION");
    expect(ai.generateStructured).not.toHaveBeenCalled();
  });

  it("drops the digital copy when the integrated photo is deleted, keeping the original map", async () => {
    await controlAtIntegration();
    await upload("ai_concept_map");
    await confirmTranscription();
    const image = (await view()).artifacts.find((item) => item.stageId === "ai_concept_map" && item.type === "image")!;
    expect((await request(deleteImage, json("DELETE", { artifactId: image.id }))).status).toBe(200);
    const types = (await view()).artifacts.map((item) => `${item.stageId}:${item.type}`);
    expect(types).not.toContain("ai_concept_map:concept_decisions");
    expect(types).toContain("self_concept_map:image");
  });
});

describe("AI group (plans A and C)", () => {
  async function aiAtReview() {
    const task = await newTask(experimentFromPreset("A"));
    await signIn(task.id, "G2");
    await record("pretest");
    await complete();
    await upload("self_concept_map");
    await complete();
    const generated = (await view()).artifacts.find((item) => item.type === "generated_concept_map")!;
    const map = generated.data as unknown as ReturnType<typeof conceptMapOutput>;
    return { task, generated, map };
  }

  it("prepares the map right after the drawing and cannot upload a second one", async () => {
    const { generated } = await aiAtReview();
    expect(schemaNames()).toEqual(["concept_map"]);
    // The remark about an AI item is not the student's error, so it is gone.
    expect((generated.data.feedback as unknown[]).length).toBe(1);
    expect((await upload("ai_concept_map")).code).toBe("STAGE_LOCKED");
  });

  it("needs a decision and a reason for each suggestion, and records them", async () => {
    const { generated, map } = await aiAtReview();
    const base = { action: "review_concepts", rejectedIds: [map.nodes[2].id], sourceArtifactId: generated.id };
    const reasons = { [map.nodes[1].id]: "教材有提到", [map.nodes[2].id]: "查不到依據", f1: "查過課本", junk: "x" };
    expect((await act({ ...base, feedbackDecisions: [{ id: "f1", status: "adopted" }] })).code).toBe("REASON_REQUIRED");
    expect((await act({ ...base, reasons })).code).toBe("UNKNOWN_REVIEW_ITEM");
    expect((await act({ ...base, reasons, feedbackDecisions: [{ id: "f1", status: "adopted" }] })).status).toBe(200);
    const saved = (await view()).artifacts.find((item) => item.type === "concept_decisions")!.data;
    expect((saved.accepted as typeof map).nodes.map((node) => node.labelEn)).toEqual(["paper kite", "wind"]);
    expect(Object.keys(saved.reasons as object)).not.toContain("junk");
    expect(saved.feedbackDecisions).toMatchObject([{ id: "f1", status: "adopted" }]);
    // The AI group may say it looked nothing up.
    expect((await act({ action: "save_resource_log", entries: [], none: true })).status).toBe(200);
    expect((await complete()).status).toBe(200);
  });

  it("analyses the scenario only for the group that drew one (plan C)", async () => {
    const task = await newTask(experimentFromPreset("C"));
    await signIn(task.id, "G2");
    await record("pretest");
    await complete();
    expect((await view()).session.currentStage).toBe("visualization");
    await upload("visualization");
    await act({ action: "save_labels", labels: ["a", "b", "c"], idempotencyKey: randomUUID() });
    await complete();
    expect(schemaNames()).toEqual(["image_analysis"]);
  });

  it("does not analyse the control group's scenario (plan B)", async () => {
    const task = await newTask(experimentFromPreset("B"));
    await signIn(task.id, "G1");
    await record("pretest");
    await complete();
    await upload("visualization");
    await act({ action: "save_labels", labels: ["a", "b", "c"], idempotencyKey: randomUUID() });
    await complete();
    await upload("self_concept_map");
    await complete();
    expect((await view()).session.currentStage).toBe("ai_concept_map");
    expect(schemaNames()).toEqual([]);
  });
});

describe("shared settings", () => {
  async function toPosttest(experiment: ExperimentConfig) {
    await controlAtIntegration(experiment);
    await upload("ai_concept_map");
    await confirmTranscription();
    await act({ action: "save_resource_log", entries: ["課本"] });
    await complete();
    await act({ action: "save_sentences", sentences: ["One one.", "Two two.", "Three three."], hintLevel: 0, idempotencyKey: randomUUID() });
    await record("sentence_scaffold");
    await complete();
    return view();
  }

  it("shows or hides the map during the posttest", async () => {
    const shown = await toPosttest(experimentFromPreset("A"));
    expect(shown.posttestReference?.map.nodes).toHaveLength(2);
    expect(shown.posttestReference?.outline).toBeNull();
    const experiment = experimentFromPreset("A");
    experiment.shared.posttestMap = false;
    const hidden = await toPosttest(experiment);
    expect(hidden.posttestReference).toBeNull();
    expect(hidden.artifacts.some((item) => item.type === "concept_decisions")).toBe(false);
  });

  it("starts at the drawing when the pretest is off", async () => {
    const experiment = experimentFromPreset("A");
    experiment.shared.pretest = false;
    const task = await newTask(experiment);
    const session = await signIn(task.id, "G1");
    expect(session.currentStage).toBe("self_concept_map");
    expect((await view()).stages[0]).toMatchObject({ id: "self_concept_map", order: 1, status: "active" });
  });

  it("words the built-in instructions for the learner level, leaving the published task as it was", async () => {
    const instruction = async (config: Partial<typeof DEFAULT_TASK_CONFIG>) => {
      const task = await newTask(experimentFromPreset("A"), config);
      await signIn(task.id, "G2");
      expect(task.config.stageConfig).toEqual(DEFAULT_TASK_CONFIG.stageConfig);
      return (await view()).task.config.stageConfig.ai_concept_map.instruction;
    };
    expect(await instruction({ learnerLevel: "university" })).not.toContain("做過");
    expect(await instruction({ learnerLevel: "junior_high" })).toBe(DEFAULT_TASK_CONFIG.stageConfig.ai_concept_map.instruction);
  });

  it("never tells the student which group they are in", async () => {
    const experiment = experimentFromPreset("A");
    const task = await newTask(experiment);
    await signIn(task.id, "G1");
    const sent = JSON.stringify(await view());
    expect(sent).not.toContain(experiment.groups.G1.label);
    expect(sent).not.toMatch(/"G[12]"|groupId/u);
  });

  it("accepts a teacher review only after the posttest, and keeps versions", async () => {
    await toPosttest(experimentFromPreset("A"));
    const decisions = (await getDb().query.artifacts.findFirst({
      where: and(eq(artifacts.sessionId, id()), eq(artifacts.type, "concept_decisions"), isNull(artifacts.supersededAt)),
    }))!;
    const review = {
      action: "save_teacher_review", sessionId: id(), sourceArtifactId: decisions.id, note: "很好",
      items: [
        { id: "t1", verdict: "correct" },
        { id: "t2", verdict: "needs_fix", correctionEn: "light" },
        { id: "r1", verdict: "correct" },
      ],
    };
    const save = (body: unknown) => request(adminAction, json("POST", body));
    expect((await save(review)).code).toBe("SESSION_NOT_COMPLETED");
    await record("posttest");
    await complete();
    expect((await save({ ...review, items: review.items.slice(1) })).code).toBe("INVALID_TEACHER_REVIEW");
    expect((await save(review)).status).toBe(200);
    expect((await save({ ...review, note: "第二版" })).status).toBe(200);
    const versions = await getDb().query.artifacts.findMany({
      where: and(eq(artifacts.sessionId, id()), eq(artifacts.type, "teacher_review")),
    });
    expect(versions).toHaveLength(2);
    const seen = (await view()).artifacts.filter((item) => item.type === "teacher_review");
    expect(seen.map((item) => item.data.note)).toEqual(["第二版"]);
  });
});

describe("test mode", () => {
  const sentences = { action: "save_sentences", sentences: ["One one.", "Two two.", "Three three."], hintLevel: 0 };

  it("lets the control group finish without a single recording", async () => {
    const task = await newTask(experimentFromPreset("A"), { testMode: true });
    await signIn(task.id, "G1");
    expect((await complete()).status).toBe(200);
    // Everything but the recording is still required.
    expect((await complete()).code).toBe("GATE_NOT_MET");
    await upload("self_concept_map");
    await complete();
    await upload("ai_concept_map");
    await confirmTranscription();
    await act({ action: "save_resource_log", entries: ["課本"] });
    await complete();
    expect((await complete()).code).toBe("GATE_NOT_MET");
    await act({ ...sentences, idempotencyKey: randomUUID() });
    expect((await complete()).status).toBe(200);
    expect((await complete()).status).toBe(200);
    const done = await view();
    expect(done.session.completed).toBe(true);
    expect(done.artifacts.some((item) => item.type === "audio")).toBe(false);
    expect((await listAdminSessions({ taskId: task.id })).items[0].testMode).toBe(true);
    expect((await getAdminSessionLearningRecord(done.session.id)).session.testMode).toBe(true);
    expect((await prePostReport(task.id)).rows[0]).toMatchObject({ testMode: true, completed: true });
  });

  it("still accepts a recording", async () => {
    const task = await newTask(experimentFromPreset("A"), { testMode: true });
    await signIn(task.id, "G2");
    await record("pretest");
    expect((await complete()).status).toBe(200);
  });

  it("keeps the recording required in every other task", async () => {
    const task = await newTask(experimentFromPreset("A"));
    await signIn(task.id, "G1");
    expect((await complete()).code).toBe("GATE_NOT_MET");
    expect((await listAdminSessions({ taskId: task.id })).items[0].testMode).toBe(false);
  });

  it("is saved with the draft and off again in the next version", async () => {
    const draft = {
      title: "Trial", description: "A trial run used by the tests.", provider: "google" as const, modelId: "gemini-test",
      promptVersion: "1.0.0", retentionDays: 180, stageConfig: DEFAULT_TASK_CONFIG.stageConfig, promptConfig: DEFAULT_TASK_CONFIG.promptConfig,
    };
    const saved = async (taskId: string) => (await getDb().query.tasks.findFirst({ where: eq(tasks.id, taskId) }))!.config;
    const id = await saveTaskDraft({ ...draft, testMode: true });
    expect((await saved(id)).testMode).toBe(true);
    await saveTaskDraft({ ...draft, id });
    expect((await saved(id)).testMode).toBe(true);
    await saveTaskDraft({ ...draft, id, testMode: false });
    expect((await saved(id)).testMode).toBeUndefined();

    const task = await newTask(experimentFromPreset("A"), { testMode: true });
    const revision = await createTaskRevision({ taskId: task.id, promptVersion: "1.0.1" });
    expect((await saved(revision.id)).testMode).toBeUndefined();
    expect((await saved(revision.id)).experiment).toEqual(experimentFromPreset("A"));
  });
});

describe("teacher tools", () => {
  it("splits codes evenly at random and shows the group to the teacher", async () => {
    const task = await newTask(experimentFromPreset("A"));
    const codes = await generateAccessCodes(task.id, 11);
    const more = await generateAccessCodes(task.id, 9);
    const all = [...codes, ...more].map((item) => item.group);
    expect(all.filter((group) => group?.startsWith("G1"))).toHaveLength(10);
    expect((await listAccessCodes(task.id)).every((item) => item.group)).toBe(true);
    const session = await startStudentSession(hashAccessCode(codes[0].code));
    expect(codes[0].group).toContain(session.groupId!);
    const listed = (await listAdminSessions({ taskId: task.id })).items[0];
    expect(listed.group).toBe(codes[0].group);
    expect(listed.stages).toHaveLength(5);
    expect((await getAdminSessionLearningRecord(session.id)).stages).toHaveLength(5);
    expect((await prePostReport(task.id)).rows[0].group).toBe(codes[0].group);
    const exported = await exportResearchData(task.id);
    expect(exported.accessCodes.every((row) => row.groupId)).toBe(true);
    expect(exported.sessions[0].groupId).toBe(session.groupId);
  });

  it("gives no group to codes of a task without a design", async () => {
    const task = await newTask(undefined as never);
    expect((await generateAccessCodes(task.id, 2)).map((item) => item.group)).toEqual([null, null]);
    const [row] = await getDb().select().from(accessCodes).where(eq(accessCodes.taskId, task.id)).limit(1);
    expect(row.groupId).toBeNull();
  });

  it("cannot move a student to a stage their group does not have", async () => {
    const task = await newTask(experimentFromPreset("A"));
    const session = await signIn(task.id, "G1");
    await expect(overrideSessionStage({ sessionId: session.id, stageId: "image_analysis", reason: "測試覆寫" }))
      .rejects.toMatchObject({ code: "STAGE_NOT_IN_CONDITION" });
    await overrideSessionStage({ sessionId: session.id, stageId: "ai_concept_map", reason: "測試覆寫" });
    const [row] = await getDb().select().from(studentSessions).where(eq(studentSessions.id, session.id));
    expect(row.currentStage).toBe("ai_concept_map");
  });

  it("saves, keeps and removes the design of a draft", async () => {
    const draft = {
      title: "Draft", description: "A draft used by the tests.", provider: "google" as const, modelId: "gemini-test",
      promptVersion: "1.0.0", retentionDays: 180, stageConfig: DEFAULT_TASK_CONFIG.stageConfig, promptConfig: DEFAULT_TASK_CONFIG.promptConfig,
    };
    const experiment = experimentFromPreset("B");
    const taskId = await saveTaskDraft({ ...draft, experiment, learnerLevel: "university" });
    const saved = async () => (await getDb().query.tasks.findFirst({ where: eq(tasks.id, taskId) }))!.config;
    expect(await saved()).toMatchObject({ experiment, learnerLevel: "university" });
    await saveTaskDraft({ ...draft, id: taskId });
    expect(await saved()).toMatchObject({ experiment, learnerLevel: "university" });
    await saveTaskDraft({ ...draft, id: taskId, experiment: null, learnerLevel: "junior_high" });
    expect((await saved()).experiment).toBeUndefined();
    experiment.groups.G1.modules = { ...experiment.groups.G2.modules };
    await expect(saveTaskDraft({ ...draft, experiment })).rejects.toMatchObject({ code: "INVALID_EXPERIMENT" });
  });
});
