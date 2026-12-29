import { conceptMapSchema } from "@/lib/ai/schemas";
import { validSpeakingOutline } from "@/lib/domain/speaking-outline";
import type { SpeakingTemplate } from "@/lib/domain/speaking-templates";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import {
  accessCodes,
  aiRuns,
  artifacts,
  messages,
  stageAttempts,
  studentSessions,
  tasks,
  type ArtifactRow,
} from "@/lib/db/schema";
import {
  evaluateStageGate,
  nextStage,
  type GateEvidence,
  type StageId,
} from "@/lib/domain/stages";
import {
  flowInstruction,
  flowStages,
  imageUploadStage,
  studentFlow,
  type StudentFlow,
} from "@/lib/domain/experiment";
import {
  normalizeTaskConfig,
  type TaskConfig,
} from "@/lib/domain/default-task";
import { withRecordingAnalysisStatus } from "@/lib/domain/recordings";
import { POSTTEST_REFERENCE_POLICY, posttestInstructionForReference, posttestReferenceFromArtifacts, type PosttestReference } from "@/lib/domain/posttest-reference";
import { instructionsForLevel } from "@/lib/domain/learner-instructions";
import { ApiError } from "@/lib/security/request";

export type ArtifactView = {
  id: string;
  stageId: StageId;
  type: string;
  status: string;
  data: Record<string, unknown>;
  mimeType: string | null;
  sizeBytes: number | null;
  downloadUrl: string | null;
  createdAt: string;
};

export type SessionView = {
  session: {
    id: string;
    /** Shown to the student so a shared device makes clear whose work this is. */
    studentLabel: string | null;
    currentStage: StageId;
    stageStatus: string;
    stateVersion: number;
    consented: boolean;
    completed: boolean;
  };
  task: {
    id: string;
    title: string;
    description: string;
    provider: string;
    modelId: string;
    config: Omit<TaskConfig, "promptConfig">;
  };
  stages: Array<{
    id: StageId;
    order: number;
    shortLabel: string;
    title: string;
    description: string;
    aiEnabled: boolean;
    status: "locked" | "active" | "completed";
  }>;
  /** What this student's condition includes. Never names the group. */
  flow: StudentFlow;
  messages: Array<{
    id: string;
    stageId: StageId;
    role: string;
    kind: string;
    content: Record<string, unknown>;
    createdAt: string;
  }>;
  artifacts: ArtifactView[];
  gate: ReturnType<typeof evaluateStageGate>;
  concealPriorStages: boolean;
  /** Only the final confirmed map/sections, with no prior language scaffolds. */
  posttestReference?: PosttestReference | null;
  /** Latest AI run per background stage, so stages 4 and 5 can wait for it. */
  aiStatus: Record<BackgroundAIStage, AIRunStatus>;
};

export type BackgroundAIStage = "image_analysis" | "ai_concept_map";
export type AIRunStatus = "idle" | "running" | "failed" | "ready";

/** The artifact each background stage produces. */
const BACKGROUND_AI_OUTPUT: Record<BackgroundAIStage, string> = {
  image_analysis: "image_analysis",
  ai_concept_map: "generated_concept_map",
};

/** A "running" row older than this was cut off by the function time limit. */
const STALLED_AI_RUN_MS = 4 * 60 * 1000;

export function aiRunStatusOf(
  latestRun: { status: string; createdAt: Date } | undefined,
  hasOutput: boolean,
  now: number = Date.now(),
): AIRunStatus {
  if (hasOutput) return "ready";
  if (!latestRun) return "idle";
  if (latestRun.status === "running") {
    return now - latestRun.createdAt.getTime() < STALLED_AI_RUN_MS
      ? "running"
      : "failed";
  }
  return latestRun.status === "failed" ? "failed" : "idle";
}

function arrayLength(data: Record<string, unknown>, key: string): number {
  const value = data[key];
  return Array.isArray(value) ? value.length : 0;
}

function latestArtifact(
  rows: ArtifactRow[],
  stage: StageId,
  type: string,
): ArtifactRow | undefined {
  return rows.find(
    (row) =>
      row.stageId === stage && row.type === type && row.supersededAt === null,
  );
}

export function evidenceForStage(
  rows: ArtifactRow[],
  stage: StageId,
  taskTemplate?: SpeakingTemplate,
  flow?: StudentFlow,
): GateEvidence {
  // The outline is AI language support, so a group without it needs none.
  const speakingTemplate = flow && !flow.modules.aiLanguage ? undefined : taskTemplate;
  const stageRows = rows.filter(
    (row) => row.stageId === stage && row.supersededAt === null,
  );
  const labels = latestArtifact(rows, "visualization", "self_labels");
  const vocabularyDecisions = latestArtifact(
    rows,
    "image_analysis",
    "vocabulary_decisions",
  );
  const conceptDecisions = latestArtifact(
    rows,
    "ai_concept_map",
    "concept_decisions",
  );
  const sentences = latestArtifact(
    rows,
    "sentence_scaffold",
    "sentences",
  );

  const map = conceptMapSchema.safeParse(conceptDecisions?.data.accepted);
  const outline = latestArtifact(rows, "ai_concept_map", "speaking_outline");
  const scaffold = latestArtifact(rows, "sentence_scaffold", "sentence_scaffold");
  const outlineReady = map.success && Boolean(validSpeakingOutline(outline?.data, map.data, speakingTemplate ?? null));
  const staleOutlineHints = stage === "sentence_scaffold" && outlineReady && scaffold?.data.speakingOutlineId !== outline?.id;

  const resources = latestArtifact(rows, "ai_concept_map", "resource_log");
  return {
    ...(flow ? {
      selfIntegration: !flow.modules.aiExpansion,
      resourceLogRequired: flow.shared.resourceLog,
      resourceLogReady: Boolean(resources),
      languageSupport: flow.modules.aiLanguage,
      recordingOptional: flow.testMode,
    } : {}),
    speakingOutlineRequired: Boolean(speakingTemplate),
    speakingOutlineReady: Boolean(outlineReady),
    audioCount: stageRows.filter(
      (row) => row.type === "audio" && row.status === "ready",
    ).length,
    imageCount: stageRows.filter(
      (row) => row.type === "image" && row.status === "ready",
    ).length,
    selfLabelCount: labels ? arrayLength(labels.data, "labels") : 0,
    pendingVocabularyDecisions: vocabularyDecisions
      ? arrayLength(vocabularyDecisions.data, "pending")
      : Number.MAX_SAFE_INTEGER,
    pendingConceptDecisions: conceptDecisions
      ? arrayLength(conceptDecisions.data, "pending")
      : Number.MAX_SAFE_INTEGER,
    sentenceCount: sentences ? arrayLength(sentences.data, "sentences") : 0,
    aiOutputReady: !staleOutlineHints && stageRows.some(
      (row) =>
        [
          "image_analysis",
          "generated_concept_map",
          "ai_concept_map",
          "sentence_scaffold",
        ].includes(row.type) && row.status === "ready",
    ),
    annotatedImageReady: stageRows.some(
      (row) => row.type === "annotated_image" && row.status === "ready",
    ),
  };
}

export async function startStudentSession(codeHash: string) {
  const db = getDb();
  const record = await db
    .select({ code: accessCodes, task: tasks })
    .from(accessCodes)
    .innerJoin(tasks, eq(accessCodes.taskId, tasks.id))
    .where(
      and(
        eq(accessCodes.codeHash, codeHash),
        isNull(accessCodes.disabledAt),
        eq(tasks.status, "published"),
      ),
    )
    .limit(1);

  const found = record[0];
  if (
    !found ||
    (found.code.expiresAt && found.code.expiresAt.getTime() < Date.now())
  ) {
    throw new ApiError(401, "INVALID_CODE", "代碼不存在、已停用或已過期。");
  }

  const existing = await db.query.studentSessions.findFirst({
    where: eq(studentSessions.accessCodeId, found.code.id),
  });
  if (existing) return existing;

  const firstStage = studentFlow(found.task.config, found.code.groupId).stageIds[0];
  const insertedRows = await db
    .insert(studentSessions)
    .values({
      taskId: found.task.id,
      accessCodeId: found.code.id,
      groupId: found.code.groupId,
      currentStage: firstStage,
      stageStatus: "active",
    })
    .onConflictDoNothing({ target: studentSessions.accessCodeId })
    .returning();
  const session =
    insertedRows[0] ??
    (await db.query.studentSessions.findFirst({
      where: eq(studentSessions.accessCodeId, found.code.id),
    }));
  if (!session) {
    throw new ApiError(409, "SESSION_START_CONFLICT", "工作階段建立衝突，請重試。");
  }

  if (insertedRows[0]) {
    await db.insert(stageAttempts).values({
      sessionId: session.id,
      stageId: firstStage,
      attempt: 1,
      status: "active",
    });
  }

  return session;
}

export async function recordConsent(sessionId: string): Promise<void> {
  const db = getDb();
  const now = new Date();
  // Keep the first consent timestamp; a repeated consent only touches lastSeenAt.
  const updated = await db
    .update(studentSessions)
    .set({
      consentedAt: sql`coalesce(${studentSessions.consentedAt}, ${now.toISOString()}::timestamptz)`,
      consentVersion: sql`coalesce(${studentSessions.consentVersion}, '1.0')`,
      lastSeenAt: now,
    })
    .where(eq(studentSessions.id, sessionId))
    .returning({ id: studentSessions.id });
  if (!updated[0]) {
    throw new ApiError(404, "SESSION_NOT_FOUND", "找不到工作階段。");
  }
}

export async function getSessionUploadAuthorization(sessionId: string) {
  const db = getDb();
  const rows = await db
    .select({
      currentStage: studentSessions.currentStage,
      consentedAt: studentSessions.consentedAt,
      groupId: studentSessions.groupId,
      config: tasks.config,
    })
    .from(studentSessions)
    .innerJoin(tasks, eq(studentSessions.taskId, tasks.id))
    .where(eq(studentSessions.id, sessionId))
    .limit(1);
  const session = rows[0];
  if (!session) {
    throw new ApiError(404, "SESSION_NOT_FOUND", "找不到學生工作階段。");
  }
  return {
    currentStage: session.currentStage,
    consented: Boolean(session.consentedAt),
    /** The current stage takes a photo (not a recording) in this condition. */
    imageStage: imageUploadStage(studentFlow(session.config, session.groupId), session.currentStage),
  };
}

/** The map a student may see during the posttest, the same for both groups. */
function posttestReferenceFor(rows: ArtifactRow[], template: SpeakingTemplate | undefined, flow: StudentFlow) {
  return flow.shared.posttestMap
    ? posttestReferenceFromArtifacts(rows, template, { sections: flow.posttestSections })
    : null;
}

export async function getSessionView(
  sessionId: string,
  options?: {
    artifactUrl?: (artifactId: string) => string;
  },
): Promise<SessionView> {
  const db = getDb();
  const joined = await db
    .select({
      session: studentSessions,
      task: tasks,
      studentLabel: accessCodes.label,
    })
    .from(studentSessions)
    .innerJoin(tasks, eq(studentSessions.taskId, tasks.id))
    .innerJoin(accessCodes, eq(studentSessions.accessCodeId, accessCodes.id))
    .where(eq(studentSessions.id, sessionId))
    .limit(1);
  const found = joined[0];
  if (!found) throw new ApiError(404, "SESSION_NOT_FOUND", "找不到工作階段。");

  const [messageRows, artifactRows, runRows] = await Promise.all([
    db.query.messages.findMany({
      where: eq(messages.sessionId, sessionId),
      orderBy: [asc(messages.createdAt)],
    }),
    db.query.artifacts.findMany({
      where: eq(artifacts.sessionId, sessionId),
      orderBy: [desc(artifacts.createdAt)],
    }),
    db.query.aiRuns.findMany({
      columns: { stageId: true, status: true, createdAt: true },
      where: and(
        eq(aiRuns.sessionId, sessionId),
        inArray(aiRuns.stageId, ["image_analysis", "ai_concept_map"]),
      ),
      orderBy: [desc(aiRuns.createdAt)],
    }),
  ]);

  const normalizedConfig = normalizeTaskConfig(found.task.config);
  const flow = studentFlow(normalizedConfig, found.session.groupId);
  const stages = flowStages(flow);
  const currentIndex = stages.findIndex(
    (stage) => stage.id === found.session.currentStage,
  );
  const concealPriorStages =
    found.session.currentStage === "posttest" && !found.session.completedAt;
  // Earlier stages stay concealed. Only a validated map/section projection is
  // returned separately; earlier sentences and AI hints never enter it.
  const visibleStageIds = new Set<StageId>(
    concealPriorStages
      ? [found.session.currentStage]
      : stages.slice(0, currentIndex + 1).map((stage) => stage.id),
  );
  const evidence = evidenceForStage(
    artifactRows,
    found.session.currentStage,
    found.task.config.speakingTemplate,
    flow,
  );
  const posttestReference = concealPriorStages && found.session.consentedAt
    ? posttestReferenceFor(artifactRows, normalizedConfig.speakingTemplate, flow)
    : null;
  const backgroundStatus = (stage: BackgroundAIStage) =>
    aiRunStatusOf(
      runRows.find((run) => run.stageId === stage),
      artifactRows.some(
        (row) =>
          row.stageId === stage &&
          row.type === BACKGROUND_AI_OUTPUT[stage] &&
          row.supersededAt === null,
      ),
    );
  const levelStageConfig = flow.learnerLevel === "university"
    ? instructionsForLevel(normalizedConfig.stageConfig, "university")
    : normalizedConfig.stageConfig;
  const singleMap = Boolean(posttestReference && !posttestReference.outline);
  const stageConfig = Object.fromEntries(
    Object.entries(levelStageConfig).map(([id, config]) => {
      const instruction = id === "posttest" && posttestReference
        ? posttestInstructionForReference(config.instruction)
        : config.instruction;
      return [id, {
        ...config,
        instruction: flowInstruction(flow, id as StageId, instruction, normalizedConfig.experiment, singleMap),
      }];
    }),
  ) as TaskConfig["stageConfig"];

  return {
    flow,
    session: {
      id: found.session.id,
      studentLabel: found.studentLabel,
      currentStage: found.session.currentStage,
      stageStatus: found.session.stageStatus,
      stateVersion: found.session.stateVersion,
      consented: Boolean(found.session.consentedAt),
      completed: Boolean(found.session.completedAt),
    },
    task: {
      id: found.task.id,
      title: found.task.title,
      description: found.task.description,
      provider: found.task.provider,
      modelId: found.task.modelId,
      config: {
        ...(normalizedConfig.speakingTemplate ? { speakingTemplate: normalizedConfig.speakingTemplate } : {}),
        locale: normalizedConfig.locale,
        targetLanguage: normalizedConfig.targetLanguage,
        consentText: normalizedConfig.consentText,
        retentionDays: normalizedConfig.retentionDays,
        stageConfig,
      },
    },
    stages: stages.map((stage, index) => ({
      ...stage,
      status:
        index < currentIndex || found.session.completedAt
          ? ("completed" as const)
          : index === currentIndex
            ? ("active" as const)
            : ("locked" as const),
    })),
    messages: messageRows
      .filter(
        (message) =>
          visibleStageIds.has(message.stageId) &&
          (!message.hiddenUntilComplete || Boolean(found.session.completedAt)),
      )
      .map((message) => ({
        id: message.id,
        stageId: message.stageId,
        role: message.role,
        kind: message.kind,
        content: message.content,
        createdAt: message.createdAt.toISOString(),
      })),
    artifacts: artifactRows
      .filter(
        (artifact) =>
          visibleStageIds.has(artifact.stageId) &&
          artifact.supersededAt === null &&
          (!["transcript", "speech_evaluation"].includes(artifact.type) ||
            Boolean(found.session.completedAt)),
      )
      .map((artifact) => ({
        id: artifact.id,
        stageId: artifact.stageId,
        type: artifact.type,
        status: artifact.status,
        data: artifact.data,
        mimeType: artifact.mimeType,
        sizeBytes: artifact.sizeBytes,
        downloadUrl: artifact.storageLocator
          ? (options?.artifactUrl?.(artifact.id) ??
            `/api/student/artifacts/${artifact.id}`)
          : null,
        createdAt: artifact.createdAt.toISOString(),
      })),
    gate: evaluateStageGate(found.session.currentStage, evidence),
    concealPriorStages,
    posttestReference,
    aiStatus: {
      image_analysis: backgroundStatus("image_analysis"),
      ai_concept_map: backgroundStatus("ai_concept_map"),
    },
  };
}

type ArtifactWriteInput = {
  sessionId: string;
  stageId: StageId;
  type: string;
  status?: string;
  data?: Record<string, unknown>;
  storageProvider?: string;
  storageLocator?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
};

type ArtifactWriteOptions = {
  /** Also accept the write while the student is in one of these stages. */
  allowWhenCurrentStages?: StageId[];
};

type DbTransaction = Parameters<
  Parameters<ReturnType<typeof getDb>["transaction"]>[0]
>[0];

async function assertArtifactWritable(
  tx: DbTransaction,
  input: ArtifactWriteInput,
  options?: ArtifactWriteOptions,
) {
  // Row lock: concurrent writers for one session serialize here, so a stage
  // change cannot slip between the check and the write.
  const rows = await tx
    .select({ currentStage: studentSessions.currentStage })
    .from(studentSessions)
    .where(eq(studentSessions.id, input.sessionId))
    .limit(1)
    .for("update");
  const session = rows[0];
  if (!session) throw new ApiError(404, "SESSION_NOT_FOUND", "找不到工作階段。");
  if (
    session.currentStage !== input.stageId &&
    !options?.allowWhenCurrentStages?.includes(session.currentStage)
  ) {
    throw new ApiError(409, "STAGE_LOCKED", "此階段目前不可操作。");
  }
}

const SINGLE_UPLOAD_ERRORS = {
  audio: {
    code: "RECORDING_EXISTS",
    message: "此階段已有錄音；每個階段只保存一段錄音。",
  },
  image: {
    code: "IMAGE_EXISTS",
    message: "此階段已有上傳圖片；請先刪除原圖片再重新上傳。",
  },
} as const;

/**
 * Each stage keeps exactly one student recording or drawing. Runs after
 * assertArtifactWritable, whose session-row lock makes the check race-free.
 */
async function assertNoActiveArtifact(
  tx: DbTransaction,
  sessionId: string,
  stageId: StageId,
  type: keyof typeof SINGLE_UPLOAD_ERRORS,
) {
  const existing = await tx
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.sessionId, sessionId),
        eq(artifacts.stageId, stageId),
        eq(artifacts.type, type),
        isNull(artifacts.supersededAt),
      ),
    )
    .limit(1);
  if (existing[0]) {
    const error = SINGLE_UPLOAD_ERRORS[type];
    throw new ApiError(409, error.code, error.message);
  }
}

async function insertArtifact(tx: DbTransaction, input: ArtifactWriteInput) {
  return (
    await tx
      .insert(artifacts)
      .values({
        sessionId: input.sessionId,
        stageId: input.stageId,
        type: input.type,
        status: input.status ?? "ready",
        data: input.data ?? {},
        storageProvider: input.storageProvider,
        storageLocator: input.storageLocator,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
      })
      .returning()
  )[0];
}

export async function saveArtifact(
  input: ArtifactWriteInput,
  options?: ArtifactWriteOptions,
) {
  return getDb().transaction(async (tx) => {
    await assertArtifactWritable(tx, input, options);
    return insertArtifact(tx, input);
  });
}

export async function saveRecordingAudio(input: {
  sessionId: string;
  stageId: StageId;
  audio: {
    storageProvider?: "local" | "google-drive";
    storageLocator: string;
    mimeType: string;
    sizeBytes: number;
    data: Record<string, unknown>;
  };
}) {
  const db = getDb();
  return db.transaction(async (tx) => {
    await assertArtifactWritable(tx, {
      sessionId: input.sessionId,
      stageId: input.stageId,
      type: "audio",
    });
    await assertNoActiveArtifact(tx, input.sessionId, input.stageId, "audio");

    let data = input.audio.data;
    if (input.stageId === "posttest") {
      const rows = await tx.query.artifacts.findMany({
        where: eq(artifacts.sessionId, input.sessionId),
        orderBy: [desc(artifacts.createdAt)],
      });
      const session = await tx.query.studentSessions.findFirst({ where: eq(studentSessions.id, input.sessionId) });
      const task = await tx.query.tasks.findFirst({ where: eq(tasks.id, session!.taskId) });
      data = {
        ...data,
        posttestSupport: {
          policyVersion: POSTTEST_REFERENCE_POLICY,
          reference: posttestReferenceFor(rows, task!.config.speakingTemplate, studentFlow(task!.config, session!.groupId)),
        },
      };
    }

    const inserted = await tx
      .insert(artifacts)
      .values({
        sessionId: input.sessionId,
        stageId: input.stageId,
        type: "audio",
        status: "ready",
        data: withRecordingAnalysisStatus(data, "pending", new Date()),
        storageProvider: input.audio.storageProvider ?? "google-drive",
        storageLocator: input.audio.storageLocator,
        mimeType: input.audio.mimeType,
        sizeBytes: input.audio.sizeBytes,
      })
      .returning();
    return inserted[0];
  });
}

/** Posttest browsing is allowed; rebuilding or editing the earlier plan is not. */
export async function recordPosttestReferenceNavigation(
  sessionId: string,
  mode: "single" | "macro_micro",
  sectionId: string | undefined,
  idempotencyKey: string,
) {
  return getDb().transaction(async tx => {
    await assertArtifactWritable(tx, { sessionId, stageId: "posttest", type: "posttest_reference_progress" });
    const session = await tx.query.studentSessions.findFirst({ where: eq(studentSessions.id, sessionId) });
    if (!session?.consentedAt) throw new ApiError(409, "CONSENT_REQUIRED", "請先完成研究同意程序。");
    if (session.completedAt) throw new ApiError(409, "SESSION_COMPLETED", "錄音已提交，無法再更新瀏覽紀錄。");
    const duplicate = await tx.query.messages.findFirst({
      columns: { id: true },
      where: and(eq(messages.sessionId, sessionId), eq(messages.idempotencyKey, idempotencyKey)),
    });
    if (duplicate) return;

    const task = await tx.query.tasks.findFirst({ where: eq(tasks.id, session.taskId) });
    const rows = await tx.query.artifacts.findMany({
      where: eq(artifacts.sessionId, sessionId),
      orderBy: [desc(artifacts.createdAt)],
    });
    const reference = posttestReferenceFor(rows, task!.config.speakingTemplate, studentFlow(task!.config, session.groupId));
    if (!reference) throw new ApiError(409, "REFERENCE_UNAVAILABLE", "目前沒有可參考的已確認概念圖。");
    const section = reference.outline?.sections.find(item => item.id === sectionId);
    if ((sectionId && !section) || (mode === "macro_micro" && !section)) {
      throw new ApiError(400, "INVALID_SECTION", "找不到這個講述段落。");
    }
    const data = {
      policyVersion: POSTTEST_REFERENCE_POLICY,
      mapArtifactId: reference.mapArtifactId,
      outlineArtifactId: reference.outlineArtifactId,
      mode,
      sectionId: section?.id ?? null,
      sectionTitle: section?.titleZh ?? null,
      mapReferenceVisible: true,
      hintsVisible: false,
    };
    const now = new Date();
    await tx.update(artifacts).set({ supersededAt: now, updatedAt: now }).where(and(
      eq(artifacts.sessionId, sessionId), eq(artifacts.stageId, "posttest"),
      eq(artifacts.type, "posttest_reference_progress"), isNull(artifacts.supersededAt),
    ));
    await insertArtifact(tx, { sessionId, stageId: "posttest", type: "posttest_reference_progress", data });
    await tx.insert(messages).values({
      sessionId, stageId: "posttest", role: "student", kind: "posttest_reference_navigation", content: data, idempotencyKey,
    });
  });
}

export async function saveRecordingAnalysis(input: {
  sessionId: string;
  stageId: StageId;
  audioArtifactId: string;
  transcript: Record<string, unknown>;
  evaluation: Record<string, unknown>;
}) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const audioRows = await tx
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.id, input.audioArtifactId),
          eq(artifacts.sessionId, input.sessionId),
          eq(artifacts.stageId, input.stageId),
          eq(artifacts.type, "audio"),
          isNull(artifacts.supersededAt),
        ),
      )
      .limit(1);
    const audio = audioRows[0];
    if (!audio) {
      throw new ApiError(404, "AUDIO_ARTIFACT_NOT_FOUND", "找不到已保存的錄音。");
    }
    if (audio.data.analysisStatus === "ready") return;

    const completedAt = new Date();
    await tx
      .update(artifacts)
      .set({ supersededAt: completedAt, updatedAt: completedAt })
      .where(
        and(
          eq(artifacts.sessionId, input.sessionId),
          eq(artifacts.stageId, input.stageId),
          inArray(artifacts.type, ["transcript", "speech_evaluation"]),
          isNull(artifacts.supersededAt),
        ),
      );
    await tx.insert(artifacts).values([
      {
        sessionId: input.sessionId,
        stageId: input.stageId,
        type: "transcript",
        status: "ready",
        data: input.transcript,
      },
      {
        sessionId: input.sessionId,
        stageId: input.stageId,
        type: "speech_evaluation",
        status: "ready",
        data: input.evaluation,
      },
    ]);
    await tx
      .update(artifacts)
      .set({
        data: withRecordingAnalysisStatus(audio.data, "ready", completedAt),
        updatedAt: completedAt,
      })
      .where(eq(artifacts.id, audio.id));
  });
}

export async function markRecordingAnalysisFailed(input: {
  sessionId: string;
  stageId: StageId;
  audioArtifactId: string;
}) {
  const db = getDb();
  const audio = await db.query.artifacts.findFirst({
    where: and(
      eq(artifacts.id, input.audioArtifactId),
      eq(artifacts.sessionId, input.sessionId),
      eq(artifacts.stageId, input.stageId),
      eq(artifacts.type, "audio"),
      isNull(artifacts.supersededAt),
    ),
  });
  if (!audio || audio.data.analysisStatus === "ready") return;

  const failedAt = new Date();
  await db
    .update(artifacts)
    .set({
      data: withRecordingAnalysisStatus(audio.data, "failed", failedAt),
      updatedAt: failedAt,
    })
    .where(eq(artifacts.id, audio.id));
}

export async function replaceArtifactData(
  input: ArtifactWriteInput & { data: Record<string, unknown> },
  options?: ArtifactWriteOptions,
) {
  // Check the stage before superseding, and do both in one transaction, so a
  // rejected write never leaves the previous artifact superseded with no
  // replacement.
  return getDb().transaction(async (tx) => {
    await assertArtifactWritable(tx, input, options);
    const now = new Date();
    await tx
      .update(artifacts)
      .set({ supersededAt: now, updatedAt: now })
      .where(
        and(
          eq(artifacts.sessionId, input.sessionId),
          eq(artifacts.stageId, input.stageId),
          eq(artifacts.type, input.type),
          isNull(artifacts.supersededAt),
        ),
      );
    return insertArtifact(tx, input);
  });
}

/**
 * Replaces several artifacts in one transaction, so readers never see a mix
 * of outputs from different runs. `assertCurrent` runs inside the
 * transaction and can veto the write (e.g. the source image was replaced).
 */
export async function replaceArtifactsAtomically(
  writes: Array<ArtifactWriteInput & { data: Record<string, unknown> }>,
  options?: ArtifactWriteOptions & {
    assertCurrent?: (tx: DbTransaction) => Promise<void>;
  },
) {
  return getDb().transaction(async (tx) => {
    for (const write of writes) {
      await assertArtifactWritable(tx, write, options);
    }
    await options?.assertCurrent?.(tx);
    const now = new Date();
    const inserted = [];
    for (const write of writes) {
      await tx
        .update(artifacts)
        .set({ supersededAt: now, updatedAt: now })
        .where(
          and(
            eq(artifacts.sessionId, write.sessionId),
            eq(artifacts.stageId, write.stageId),
            eq(artifacts.type, write.type),
            isNull(artifacts.supersededAt),
          ),
        );
      inserted.push(await insertArtifact(tx, write));
    }
    return inserted;
  });
}

export type { DbTransaction };

export async function saveMessage(input: {
  sessionId: string;
  stageId: StageId;
  role: "student" | "assistant" | "system";
  kind?: string;
  content: Record<string, unknown>;
  idempotencyKey?: string;
  hiddenUntilComplete?: boolean;
}) {
  const db = getDb();
  const inserted = await db
    .insert(messages)
    .values({
      sessionId: input.sessionId,
      stageId: input.stageId,
      role: input.role,
      kind: input.kind ?? "text",
      content: input.content,
      idempotencyKey: input.idempotencyKey,
      hiddenUntilComplete: input.hiddenUntilComplete ?? false,
    })
    .onConflictDoNothing()
    .returning();
  return inserted[0] ?? null;
}

export async function completeCurrentStage(
  sessionId: string,
  stateVersion: number,
) {
  const db = getDb();
  await db.transaction(async (tx) => {
    const sessionRows = await tx
      .select()
      .from(studentSessions)
      .where(eq(studentSessions.id, sessionId))
      .limit(1);
    const session = sessionRows[0];
    if (!session) {
      throw new ApiError(404, "SESSION_NOT_FOUND", "找不到工作階段。");
    }
    if (session.stateVersion !== stateVersion) {
      throw new ApiError(
        409,
        "STALE_SESSION",
        "工作階段已更新，請重新整理後再試。",
      );
    }

    const rows = await tx
      .select()
      .from(artifacts)
      .where(eq(artifacts.sessionId, sessionId))
      .orderBy(desc(artifacts.createdAt));
    const task = await tx.query.tasks.findFirst({ where: eq(tasks.id, session.taskId) });
    const flow = studentFlow(task!.config, session.groupId);
    const gate = evaluateStageGate(
      session.currentStage,
      evidenceForStage(rows, session.currentStage, task!.config.speakingTemplate, flow),
    );
    if (!gate.ok) throw new ApiError(409, "GATE_NOT_MET", gate.message);

    const next = nextStage(session.currentStage, flow.stageIds);
    const now = new Date();
    const updated = await tx
      .update(studentSessions)
      .set(
        next
          ? {
              currentStage: next,
              stageStatus: "active",
              stateVersion: stateVersion + 1,
              lastSeenAt: now,
            }
          : {
              stageStatus: "completed",
              completedAt: now,
              stateVersion: stateVersion + 1,
              lastSeenAt: now,
            },
      )
      .where(
        and(
          eq(studentSessions.id, sessionId),
          eq(studentSessions.stateVersion, stateVersion),
        ),
      )
      .returning({ id: studentSessions.id });
    if (!updated[0]) {
      throw new ApiError(
        409,
        "STALE_SESSION",
        "工作階段已更新，請重新整理後再試。",
      );
    }

    await tx
      .update(stageAttempts)
      .set({ status: "completed", completedAt: now })
      .where(
        and(
          eq(stageAttempts.sessionId, sessionId),
          eq(stageAttempts.stageId, session.currentStage),
          eq(stageAttempts.status, "active"),
        ),
      );

    if (next) {
      const attemptRows = await tx
        .select({
          value: sql<number>`coalesce(max(${stageAttempts.attempt}), 0)`,
        })
        .from(stageAttempts)
        .where(
          and(
            eq(stageAttempts.sessionId, sessionId),
            eq(stageAttempts.stageId, next),
          ),
        );
      await tx.insert(stageAttempts).values({
        sessionId,
        stageId: next,
        attempt: Number(attemptRows[0]?.value ?? 0) + 1,
        status: "active",
      });
    }
  });
}

export async function saveUploadedImage(
  input: Omit<ArtifactWriteInput, "type">,
) {
  const write = { ...input, type: "image" };
  return getDb().transaction(async (tx) => {
    await assertArtifactWritable(tx, write);
    await assertNoActiveArtifact(tx, input.sessionId, input.stageId, "image");
    return insertArtifact(tx, write);
  });
}
