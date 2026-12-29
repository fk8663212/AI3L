import { z } from "zod";
import type { ConceptMap } from "@/lib/ai/schemas";
import { ReviewDecisionError } from "@/lib/domain/review-decisions";

/**
 * AI remarks on the student's own concepts and relations: possible errors
 * (red) and points to clarify (yellow). They never change the map by
 * themselves; the student decides on every one.
 */
export const mapFeedbackSchema = z.object({
  id: z.string().min(1).max(64),
  /** Id of the student's node or edge the remark is about. */
  targetId: z.string().min(1),
  kind: z.enum(["possible_error", "needs_clarification"]),
  reasonZh: z.string().trim().min(1).max(300),
  questionZh: z.string().trim().min(1).max(200),
  /** Suggested wording for the node label or the relation, when there is one. */
  correctionEn: z.string().trim().min(1).max(80).nullable(),
  correctionZh: z.string().trim().min(1).max(80).nullable(),
});
export type MapFeedback = z.infer<typeof mapFeedbackSchema>;

export const FEEDBACK_KIND_LABELS: Record<MapFeedback["kind"], string> = {
  possible_error: "疑似錯誤",
  needs_clarification: "待查證",
};

export const MAX_MAP_FEEDBACK = 6;

export const feedbackDecisionSchema = z.object({
  id: z.string().min(1).max(64),
  status: z.enum(["adopted", "revised", "kept"]),
  labelEn: z.string().max(80).optional(),
  labelZh: z.string().max(80).optional(),
});
export type FeedbackDecision = z.infer<typeof feedbackDecisionSchema>;

/** Keeps remarks that point at a real student item; one remark per item. */
export function usableFeedback(map: ConceptMap, feedback: readonly MapFeedback[]): MapFeedback[] {
  const studentIds = new Set(
    [...map.nodes, ...map.edges].filter((item) => item.source === "student").map((item) => item.id),
  );
  const targets = new Set<string>();
  const ids = new Set<string>();
  return feedback
    .filter((item) => {
      if (!studentIds.has(item.targetId) || targets.has(item.targetId) || ids.has(item.id)) return false;
      targets.add(item.targetId);
      ids.add(item.id);
      return true;
    })
    .slice(0, MAX_MAP_FEEDBACK);
}

export function parseMapFeedback(value: unknown): MapFeedback[] {
  const parsed = z.array(mapFeedbackSchema).safeParse(value);
  return parsed.success ? parsed.data : [];
}

/** Checks that every remark was decided, then applies the student's changes. */
export function applyFeedbackDecisions(
  map: ConceptMap,
  feedback: readonly MapFeedback[],
  decisions: readonly FeedbackDecision[],
): { map: ConceptMap; decisions: Array<FeedbackDecision & { targetId: string }> } {
  const byId = new Map(decisions.map((item) => [item.id, item]));
  if (byId.size !== decisions.length || decisions.some((item) => !feedback.some((entry) => entry.id === item.id))) {
    throw new ReviewDecisionError("UNKNOWN_REVIEW_ITEM", "疑誤標示已更新，請重新整理後再試。");
  }
  const changes = new Map<string, { en: string; zh?: string }>();
  const resolved = feedback.map((item) => {
    const decision = byId.get(item.id);
    if (!decision) {
      throw new ReviewDecisionError("UNKNOWN_REVIEW_ITEM", "請先決定每一項疑誤標示要如何處理。");
    }
    if (decision.status === "kept") return { id: item.id, targetId: item.targetId, status: decision.status };
    const labelEn = (decision.status === "adopted" ? item.correctionEn : decision.labelEn)?.trim();
    const labelZh = (decision.status === "adopted" ? item.correctionZh : decision.labelZh)?.trim();
    if (!labelEn) {
      throw new ReviewDecisionError("EDIT_LABEL_REQUIRED", "修正後的英文不可為空白。");
    }
    changes.set(item.targetId, { en: labelEn, zh: labelZh || undefined });
    return { id: item.id, targetId: item.targetId, status: decision.status, labelEn, ...(labelZh ? { labelZh } : {}) };
  });
  return {
    map: {
      nodes: map.nodes.map((node) => {
        const change = changes.get(node.id);
        return change ? { ...node, labelEn: change.en, labelZh: change.zh ?? node.labelZh, edited: true } : node;
      }),
      edges: map.edges.map((edge) => {
        const change = changes.get(edge.id);
        return change ? { ...edge, relationEn: change.en, relationZh: change.zh ?? edge.relationZh, edited: true } : edge;
      }),
    },
    decisions: resolved,
  };
}
