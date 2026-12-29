import { validSpeakingOutline } from "@/lib/domain/speaking-outline";
import { sameSpeakingTemplate } from "@/lib/domain/speaking-templates";
import { del, get } from "@/lib/storage/blob-store";
import { and, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import {
  aiRuns,
  artifacts,
  providerCredentials,
  studentSessions,
  tasks,
} from "@/lib/db/schema";
import {
  conceptMapSchema,
  generatedConceptMapSchema,
  enrichedConceptMapGenerationSchema,
  enrichedMapGenerationSchema,
  imageAnalysisGenerationSchema,
  mapTranscriptionSchema,
  NODE_CATEGORIES,
  sentenceScaffoldSchema,
} from "@/lib/ai/schemas";
import { z, type ZodType } from "zod";
import {
  MAP_TRANSCRIPTION_PROMPT,
  MAP_TRANSCRIPTION_SYSTEM_PROMPT,
  promptConfigForLearner,
} from "@/lib/ai/experiment-prompts";
import { studentFlow, type LearnerLevel } from "@/lib/domain/experiment";
import { mapFeedbackSchema, parseMapFeedback, usableFeedback } from "@/lib/domain/map-feedback";
import {
  generateStructured,
  type AIProviderName,
  type BinaryInput,
} from "@/lib/ai/provider";
import {
  conceptExpansionPrompt,
  imageAnalysisPrompt,
  sentenceScaffoldPrompt,
} from "@/lib/ai/prompts";
import {
  normalizeImageAnalysisOutput,
  normalizeSentenceScaffoldOutput,
} from "@/lib/ai/normalize";
import { normalizeTaskConfig } from "@/lib/domain/default-task";
import { CONCEPT_ENRICHMENT_POLICY, unconfirmedEnrichmentMap } from "@/lib/domain/concept-enrichment";
import type { StageId } from "@/lib/domain/stages";
import { decryptSecret, hashForLog } from "@/lib/security/crypto";
import { ApiError } from "@/lib/security/request";
import {
  replaceArtifactsAtomically,
  saveMessage,
  type DbTransaction,
} from "@/lib/services/session-service";

/** Refuses AI support that the student's group is not supposed to get. */
export function assertAIAllowed(allowed: boolean) {
  if (!allowed) {
    throw new ApiError(403, "AI_NOT_IN_CONDITION", "這個任務的此階段由你自己完成，不提供 AI 協助。");
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** The concept map without the student's drag positions, for prompts. */
function withoutLayout(map: unknown): unknown {
  if (!map || typeof map !== "object") return {};
  const source = map as { nodes?: unknown; edges?: unknown };
  return {
    nodes: Array.isArray(source.nodes)
      ? source.nodes.map((node) => {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          const { x, y, edited, ...rest } = node as Record<string, unknown>;
          return rest;
        })
      : [],
    edges: Array.isArray(source.edges)
      ? source.edges.map((edge) => {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          const { edited, ...rest } = edge as Record<string, unknown>;
          return rest;
        })
      : [],
  };
}

/** The student's own map as data: everything on it is the student's. */
function transcribedConceptMap(
  raw: z.infer<typeof mapTranscriptionSchema>,
  learnerLevel: LearnerLevel,
) {
  const ids = new Set(raw.nodes.map((node) => node.id));
  const edgeIds = new Set<string>();
  const category = learnerLevel === "university" ? ("concept" as const) : ("object" as const);
  if (ids.size !== raw.nodes.length) throw new Error("Transcription returned duplicate node ids.");
  return {
    nodes: raw.nodes.map((node) => ({ ...node, category, source: "student" as const })),
    edges: raw.edges
      .filter((edge) => {
        if (!ids.has(edge.from) || !ids.has(edge.to) || edgeIds.has(edge.id)) return false;
        edgeIds.add(edge.id);
        return true;
      })
      .map((edge) => ({ ...edge, source: "student" as const })),
    origin: "student_integration",
  };
}

export async function taskAIContext(sessionId: string) {
  const db = getDb();
  const joined = await db
    .select({ session: studentSessions, task: tasks })
    .from(studentSessions)
    .innerJoin(tasks, eq(studentSessions.taskId, tasks.id))
    .where(eq(studentSessions.id, sessionId))
    .limit(1);
  const found = joined[0];
  if (!found) throw new ApiError(404, "SESSION_NOT_FOUND", "找不到工作階段。");

  const credential = await db.query.providerCredentials.findFirst({
    where: and(
      eq(providerCredentials.provider, found.task.provider),
      eq(providerCredentials.enabled, true),
      isNotNull(providerCredentials.verifiedAt),
    ),
  });
  if (!credential) {
    throw new ApiError(
      503,
      "AI_NOT_CONFIGURED",
      "此任務的 AI 供應商尚未完成 API Key 設定。",
    );
  }

  return {
    ...found,
    provider: found.task.provider as AIProviderName,
    apiKey: decryptSecret({
      encryptedValue: credential.encryptedKey,
      encryptionIv: credential.encryptionIv,
      encryptionTag: credential.encryptionTag,
    }),
  };
}

/**
 * Locks the drawing an analysis was built from and refuses the write if the
 * student has deleted or replaced it while the AI was running.
 */
async function assertSourceImageCurrent(
  tx: DbTransaction,
  sessionId: string,
  sourceImageArtifactId: string,
) {
  const rows = await tx
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.id, sourceImageArtifactId),
        eq(artifacts.sessionId, sessionId),
        isNull(artifacts.supersededAt),
      ),
    )
    .limit(1)
    .for("update");
  if (!rows[0]) {
    throw new ApiError(
      409,
      "SOURCE_REPLACED",
      "手繪圖已更換，舊的分析結果已捨棄。",
    );
  }
}

async function privateBlobBytes(locator: string): Promise<BinaryInput> {
  const blob = await get(locator, { access: "private" });
  if (!blob || blob.statusCode === 304 || !blob.stream) {
    throw new ApiError(404, "IMAGE_NOT_FOUND", "找不到可分析的圖片。");
  }
  const bytes = new Uint8Array(
    await new Response(blob.stream).arrayBuffer(),
  );
  return {
    bytes,
    mimeType: blob.blob.contentType || "image/jpeg",
  };
}

/**
 * Stages in which a background image analysis may run and be saved: from the
 * moment the drawing stage is submitted until the student reviews the result.
 */
const BACKGROUND_ANALYSIS_STAGES: StageId[] = [
  "visualization",
  "self_concept_map",
  "image_analysis",
];

/** Refuses a background result once the student already has one. */
async function assertNoCurrentOutput(
  tx: DbTransaction,
  sessionId: string,
  stage: "image_analysis" | "ai_concept_map",
) {
  const rows = await tx
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.sessionId, sessionId),
        eq(artifacts.stageId, stage),
        eq(
          artifacts.type,
          stage === "image_analysis" ? "image_analysis" : "generated_concept_map",
        ),
        isNull(artifacts.supersededAt),
      ),
    )
    .limit(1);
  if (rows[0]) {
    throw new ApiError(409, "ANALYSIS_EXISTS", "已有 AI 分析結果。");
  }
}

export async function runStageAI(
  sessionId: string,
  stage: "image_analysis" | "ai_concept_map" | "sentence_scaffold",
  options?: {
    trigger?: "student_action" | "background";
    sourceImageArtifactId?: string;
  },
) {
  const db = getDb();
  const context = await taskAIContext(sessionId);
  const flow = studentFlow(context.task.config, context.session.groupId);
  const learnerLevel = flow.learnerLevel;
  const promptConfig = promptConfigForLearner(
    normalizeTaskConfig(context.task.config).promptConfig,
    learnerLevel,
  );
  const speakingTemplate = context.task.config.speakingTemplate;
  // Without AI expansion, stage 5 only digitises the student's own new map.
  const transcribing = stage === "ai_concept_map" && !flow.modules.aiExpansion;
  assertAIAllowed(
    stage === "image_analysis"
      ? flow.stageIds.includes("image_analysis")
      : stage === "sentence_scaffold"
        ? flow.modules.aiLanguage
        : true,
  );
  const isBackground =
    stage !== "sentence_scaffold" && options?.trigger === "background";
  const allowedCurrentStages: StageId[] =
    isBackground && stage === "image_analysis"
      ? BACKGROUND_ANALYSIS_STAGES
      : [stage];
  if (!allowedCurrentStages.includes(context.session.currentStage)) {
    throw new ApiError(409, "STAGE_LOCKED", "此 AI 階段目前不可操作。");
  }

  const artifactRows = await db.query.artifacts.findMany({
    where: and(
      eq(artifacts.sessionId, sessionId),
      isNull(artifacts.supersededAt),
    ),
    orderBy: [desc(artifacts.createdAt)],
  });
  const now = Date.now();
  let schemaName: string;
  let prompt: string;
  let schema: ZodType<unknown>;
  let binary: BinaryInput | undefined;
  let sourceImageArtifactId: string | undefined;
  let scaffoldSentences: string[] = [];
  let speakingOutlineId: string | undefined;

  if (stage === "image_analysis") {
    const image = artifactRows.find(
      (row) =>
        row.stageId === "visualization" &&
        row.type === "image" &&
        (!options?.sourceImageArtifactId ||
          row.id === options.sourceImageArtifactId),
    );
    const labels = artifactRows.find(
      (row) => row.stageId === "visualization" && row.type === "self_labels",
    );
    if (!image?.storageLocator) {
      throw new ApiError(409, "IMAGE_REQUIRED", "找不到先前上傳的手繪圖。");
    }
    schemaName = "image_analysis";
    schema = imageAnalysisGenerationSchema;
    prompt = imageAnalysisPrompt(
      {
        taskTitle: context.task.title,
        studentLabels: Array.isArray(labels?.data.labels)
          ? (labels.data.labels as string[])
          : [],
        speakingTemplate,
        learnerLevel,
      },
      promptConfig.imageAnalysisTemplate,
    );
    binary = await privateBlobBytes(image.storageLocator);
    sourceImageArtifactId = image.id;
  } else if (transcribing) {
    const integrated = artifactRows.find(
      (row) => row.stageId === "ai_concept_map" && row.type === "image",
    );
    if (!integrated?.storageLocator) {
      throw new ApiError(409, "CONCEPT_MAP_IMAGE_REQUIRED", "請先上傳查閱資料後整合的概念圖。");
    }
    schemaName = "concept_map_transcription";
    schema = mapTranscriptionSchema;
    prompt = MAP_TRANSCRIPTION_PROMPT;
    binary = await privateBlobBytes(integrated.storageLocator);
    sourceImageArtifactId = integrated.id;
  } else if (stage === "ai_concept_map") {
    const selfMapImage = artifactRows.find(
      (row) => row.stageId === "self_concept_map" && row.type === "image",
    );
    const vocabulary = artifactRows.find(
      (row) =>
        row.stageId === "image_analysis" &&
        row.type === "vocabulary_decisions",
    );
    if (!selfMapImage?.storageLocator) {
      throw new ApiError(
        409,
        "CONCEPT_MAP_IMAGE_REQUIRED",
        "找不到學生上傳的手繪概念圖。",
      );
    }
    schemaName = "concept_map";
    const mapSchema = learnerLevel === "university"
      ? enrichedMapGenerationSchema(NODE_CATEGORIES)
      : enrichedConceptMapGenerationSchema;
    schema = flow.modules.aiErrorCheck
      ? mapSchema.safeExtend({ feedback: z.array(mapFeedbackSchema) })
      : mapSchema;
    prompt = conceptExpansionPrompt(
      {
        taskTitle: context.task.title,
        taskDescription: context.task.description,
        studentMap: {
          format: "hand-drawn-image",
          attached: true,
          artifactId: selfMapImage.id,
        },
        acceptedVocabulary: vocabulary?.data.accepted ?? [],
        speakingTemplate,
        learnerLevel,
        errorCheck: flow.modules.aiErrorCheck,
      },
      promptConfig.conceptExpansionTemplate,
    );
    binary = await privateBlobBytes(selfMapImage.storageLocator);
  } else {
    const conceptDecisions = artifactRows.find(
      (row) =>
        row.stageId === "ai_concept_map" && row.type === "concept_decisions",
    );
    const sentences = artifactRows.find(
      (row) => row.stageId === "sentence_scaffold" && row.type === "sentences",
    );
    // Hints are built for the sentences the student first wrote, not for
    // revisions made while reading earlier hints.
    const studentSentences = stringList(
      sentences?.data.originals ?? sentences?.data.sentences,
    );
    scaffoldSentences = studentSentences;
    // The protocol is "write your own sentences first, then get hints".
    if (studentSentences.length < 3) {
      throw new ApiError(
        409,
        "SENTENCES_REQUIRED",
        "請先保存至少三個自己的英文句子，再取得語言鷹架。",
      );
    }
    schemaName = "sentence_scaffold";
    const finalMap = conceptMapSchema.safeParse(conceptDecisions?.data.accepted);
    const outlineArtifact = artifactRows.find((row) => row.type === "speaking_outline");
    const outline = finalMap.success ? validSpeakingOutline(outlineArtifact?.data, finalMap.data, speakingTemplate ?? null) : null;
    if (speakingTemplate && !outline) throw new ApiError(409, "OUTLINE_REQUIRED", "請先依任務模板建立講述架構，再取得提示。");
    speakingOutlineId = outline ? outlineArtifact!.id : undefined;
    const sectionIds = outline?.sections.map((section) => section.id) ?? [];
    const paragraphHints = sentenceScaffoldSchema.shape.paragraphHints.unwrap();
    const perSentenceSchema = sentenceScaffoldSchema.omit({ paragraphHints: true }).extend({
      sentences: sentenceScaffoldSchema.shape.sentences.length(studentSentences.length),
    });
    schema = outline ? perSentenceSchema.extend({ paragraphHints: paragraphHints.length(sectionIds.length) }).superRefine((value, ctx) => {
      if (new Set(value.paragraphHints.map((hint) => hint.sectionId)).size !== sectionIds.length || sectionIds.some((id) => !value.paragraphHints.some((hint) => hint.sectionId === id))) {
        ctx.addIssue({ code: "custom", path: ["paragraphHints"], message: "每個 Macro 段落都必須有對應的關鍵詞與句首。" });
      }
    }) : perSentenceSchema;
    prompt = sentenceScaffoldPrompt(
      {
        taskTitle: context.task.title,
        finalConceptMap: withoutLayout(conceptDecisions?.data.accepted),
        studentSentences,
        speakingOutline: outline ? {
          sections: outline.sections,
          ...(typeof outlineArtifact?.data.organization === "string" ? { organization: outlineArtifact.data.organization } : {}),
          ...(Array.isArray(outlineArtifact?.data.informationGaps) ? { informationGaps: outlineArtifact.data.informationGaps } : {}),
        } : undefined,
        speakingTemplate,
        learnerLevel,
      },
      promptConfig.sentenceScaffoldTemplate,
    );
  }

  const run = (
    await db
      .insert(aiRuns)
      .values({
        sessionId,
        stageId: stage,
        provider: context.provider,
        modelId: context.task.modelId,
        promptVersion: context.task.promptVersion,
        promptHash: hashForLog(prompt),
        status: "running",
      })
      .returning()
  )[0];

  try {
    const result = await generateStructured({
      provider: context.provider,
      apiKey: context.apiKey,
      modelId: context.task.modelId,
      schemaName,
      schema,
      system: transcribing ? MAP_TRANSCRIPTION_SYSTEM_PROMPT : promptConfig.baseSystemPrompt,
      prompt,
      binary,
      normalize:
        stage === "image_analysis"
          ? normalizeImageAnalysisOutput
          : stage === "sentence_scaffold"
            ? normalizeSentenceScaffoldOutput(scaffoldSentences)
            : undefined,
    });

    if (stage === "sentence_scaffold") {
      // Whatever the provider: each ladder belongs to the student's real
      // sentence, never to text the model wrote into "original".
      result.value = schema.parse(
        normalizeSentenceScaffoldOutput(scaffoldSentences)(result.value),
      );
    }
    if (stage === "sentence_scaffold" && speakingOutlineId) {
      result.value = { ...(result.value as Record<string, unknown>), speakingOutlineId, ...(speakingTemplate ? { speakingTemplate } : {}) };
    }
    if (transcribing) {
      result.value = transcribedConceptMap(mapTranscriptionSchema.parse(result.value), learnerLevel);
    } else if (stage === "ai_concept_map") {
      const map = unconfirmedEnrichmentMap(generatedConceptMapSchema.parse(result.value));
      const feedback = flow.modules.aiErrorCheck
        ? usableFeedback(map, parseMapFeedback((result.value as { feedback?: unknown }).feedback))
        : null;
      result.value = {
        ...map,
        ...(feedback ? { feedback } : {}),
        enrichmentPolicy: CONCEPT_ENRICHMENT_POLICY,
        enrichmentContext: { taskTitle: context.task.title, activityDescription: context.task.description },
      };
    }
    const outputType =
      stage === "ai_concept_map" ? "generated_concept_map" : stage;
    const writes: Parameters<typeof replaceArtifactsAtomically>[0] = [
      {
        sessionId,
        stageId: stage,
        type: outputType,
        data: result.value as Record<string, unknown>,
      },
    ];
    if (stage === "image_analysis" && sourceImageArtifactId) {
      const annotated = imageAnalysisGenerationSchema.parse(result.value);
      // The labels are drawn over the original drawing in the browser, so the
      // annotated version is data only: no server-side image rendering.
      writes.push(
        {
          sessionId,
          stageId: stage,
          type: "annotated_image",
          data: {
            sourceImageArtifactId,
            annotations: annotated.suggestions,
          },
        },
        {
          sessionId,
          stageId: "image_analysis",
          type: "vocabulary_decisions",
          data: {
            pending: annotated.suggestions.map((item) => item.id),
            accepted: [],
            rejected: [],
          },
        },
      );
    } else if (stage === "ai_concept_map") {
      // A regenerated map invalidates any review of the previous one.
      const generated = conceptMapSchema.parse(result.value);
      const feedback = parseMapFeedback((result.value as { feedback?: unknown }).feedback);
      writes.push({
        sessionId,
        stageId: stage,
        type: "concept_decisions",
        data: {
          // A transcription is one item to check; AI suggestions are one each.
          pending: transcribing
            ? ["transcription"]
            : [
                ...[...generated.nodes, ...generated.edges].filter((item) => item.source === "ai"),
                ...feedback,
              ].map((item) => item.id),
          accepted: { nodes: [], edges: [] },
          rejectedIds: [],
        },
      });
    }

    await replaceArtifactsAtomically(writes, {
      allowWhenCurrentStages: allowedCurrentStages,
      assertCurrent: async (tx) => {
        if (stage === "sentence_scaffold") {
          const currentTask = await tx.query.tasks.findFirst({ where: eq(tasks.id, context.task.id) });
          if (!sameSpeakingTemplate(currentTask?.config.speakingTemplate, speakingTemplate)) throw new ApiError(409, "OUTLINE_CHANGED", "講述模板已變更，請重新建立架構與提示。");
          const current = await tx.query.artifacts.findMany({ where: and(eq(artifacts.sessionId, sessionId), isNull(artifacts.supersededAt)) });
          const currentMap = conceptMapSchema.safeParse(current.find((row) => row.type === "concept_decisions")?.data.accepted);
          const currentOutline = current.find((row) => row.type === "speaking_outline");
          const currentId = currentMap.success && validSpeakingOutline(currentOutline?.data, currentMap.data, speakingTemplate ?? null) ? currentOutline?.id : undefined;
          if (currentId !== speakingOutlineId) throw new ApiError(409, "OUTLINE_CHANGED", "講述段落已變更，請重新取得提示。");
        }
        if (sourceImageArtifactId) {
          await assertSourceImageCurrent(tx, sessionId, sourceImageArtifactId);
        }
        if (isBackground) {
          await assertNoCurrentOutput(tx, sessionId, stage);
        }
      },
    });
    // A background result is saved under its own stage, so the student only
    // sees the message once they reach that stage.
    await saveMessage({
      sessionId,
      stageId: stage,
      role: "assistant",
      kind: stage,
      content: result.value as Record<string, unknown>,
    });
    await db
      .update(aiRuns)
      .set({
        status: "completed",
        providerResponseId: result.providerResponseId,
        latencyMs: Date.now() - now,
        inputTokens: result.usage?.inputTokens,
        outputTokens: result.usage?.outputTokens,
        completedAt: new Date(),
      })
      .where(eq(aiRuns.id, run.id));
    return result.value;
  } catch (error) {
    if (error instanceof ApiError) {
      // Not a provider failure: the result was valid but no longer applies
      // (source drawing replaced, or the student left the stage).
      await db
        .update(aiRuns)
        .set({
          status: "discarded",
          latencyMs: Date.now() - now,
          errorCode: error.code,
          errorMessage: error.message,
          completedAt: new Date(),
        })
        .where(eq(aiRuns.id, run.id));
      throw error;
    }
    const rawErrorMessage =
      error instanceof Error ? error.message : "Unknown provider error";
    const safeErrorMessage = rawErrorMessage
      .replaceAll(context.apiKey, "[redacted]")
      .replace(/([?&](?:key|api_key)=)[^&\s]+/giu, "$1[redacted]")
      .slice(0, 500);
    const providerStatus =
      typeof error === "object" &&
      error &&
      "status" in error &&
      typeof error.status === "number"
        ? error.status
        : undefined;
    console.error("AI stage generation failed", {
      stage,
      provider: context.provider,
      modelId: context.task.modelId,
      status: providerStatus,
      error: safeErrorMessage,
    });
    await db
      .update(aiRuns)
      .set({
        status: "failed",
        latencyMs: Date.now() - now,
        errorCode: "PROVIDER_ERROR",
        errorMessage: safeErrorMessage,
        completedAt: new Date(),
      })
      .where(eq(aiRuns.id, run.id));

    const normalizedError = safeErrorMessage.toLowerCase();
    const publicMessage =
      providerStatus === 429 ||
      normalizedError.includes("quota") ||
      normalizedError.includes("rate limit")
        ? "AI 使用額度不足或目前請求過多，請稍後再試。"
        : providerStatus === 401 ||
            providerStatus === 403 ||
            normalizedError.includes("api key")
          ? "AI API Key 驗證失敗，請通知管理員檢查供應商設定。"
          : normalizedError.includes("model") &&
              (providerStatus === 404 ||
                normalizedError.includes("not found"))
            ? "目前設定的 AI 模型無法使用，請通知管理員檢查模型設定。"
            : stage === "sentence_scaffold" && normalizedError.includes("unusable")
              ? "AI 這次未能產生完整提示。你的句子已保存，可以再試一次。"
              : "AI 分析暫時失敗，請稍後重試。";
    throw new ApiError(
      502,
      "AI_PROVIDER_FAILED",
      publicMessage,
    );
  }
}

const IMAGE_ANALYSIS_ARTIFACT_TYPES = [
  "image_analysis",
  "annotated_image",
  "vocabulary_decisions",
] as const;

async function invalidateImageAnalysisArtifacts(sessionId: string) {
  const db = getDb();
  const activeRows = await db.query.artifacts.findMany({
    where: and(
      eq(artifacts.sessionId, sessionId),
      eq(artifacts.stageId, "image_analysis"),
      inArray(artifacts.type, IMAGE_ANALYSIS_ARTIFACT_TYPES),
      isNull(artifacts.supersededAt),
    ),
  });
  if (!activeRows.length) return;

  const invalidatedAt = new Date();
  await db
    .update(artifacts)
    .set({ supersededAt: invalidatedAt, updatedAt: invalidatedAt })
    .where(
      and(
        eq(artifacts.sessionId, sessionId),
        eq(artifacts.stageId, "image_analysis"),
        inArray(artifacts.type, IMAGE_ANALYSIS_ARTIFACT_TYPES),
        isNull(artifacts.supersededAt),
      ),
    );

  const storedUrls = activeRows.flatMap((row) =>
    (row.storageProvider === "vercel-blob" || row.storageProvider === "local") && row.storageLocator
      ? [row.storageLocator]
      : [],
  );
  if (storedUrls.length) {
    try {
      await del(storedUrls);
    } catch {
      // Superseded analysis remains hidden even if Blob cleanup must be retried.
    }
  }
}

/** A deleted integrated map takes its digital copy and review with it. */
export async function invalidateIntegratedMap(sessionId: string) {
  const now = new Date();
  await getDb()
    .update(artifacts)
    .set({ supersededAt: now, updatedAt: now })
    .where(
      and(
        eq(artifacts.sessionId, sessionId),
        eq(artifacts.stageId, "ai_concept_map"),
        inArray(artifacts.type, ["generated_concept_map", "concept_decisions", "speaking_outline"]),
        isNull(artifacts.supersededAt),
      ),
    );
}

/**
 * Analyses the drawing in the background once the drawing stage is submitted,
 * so stage 4 only has to show the result. Never throws: on failure stage 4
 * offers a retry.
 */
export async function precomputeImageAnalysis(input: {
  sessionId: string;
  sourceImageArtifactId?: string;
}) {
  try {
    await invalidateImageAnalysisArtifacts(input.sessionId);
    await runStageAI(input.sessionId, "image_analysis", {
      trigger: "background",
      sourceImageArtifactId: input.sourceImageArtifactId,
    });
    return true;
  } catch (error) {
    console.error("Background image analysis failed", {
      sessionId: input.sessionId,
      sourceImageArtifactId: input.sourceImageArtifactId,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    return false;
  }
}

/**
 * Builds the AI concept map in the background once the vocabulary review
 * (stage 4) is submitted: its inputs, the stage 3 drawing and the accepted
 * words, are final then. Never throws: on failure stage 5 offers a retry.
 */
export async function precomputeConceptMap(input: { sessionId: string }) {
  try {
    await runStageAI(input.sessionId, "ai_concept_map", {
      trigger: "background",
    });
    return true;
  } catch (error) {
    console.error("Background concept map failed", {
      sessionId: input.sessionId,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    return false;
  }
}

export async function invalidateImageAnalysisAfterSourceDeletion(
  sessionId: string,
) {
  await invalidateImageAnalysisArtifacts(sessionId);
}
