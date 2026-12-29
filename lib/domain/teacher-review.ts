import { z } from "zod";
import type { ConceptMap } from "@/lib/ai/schemas";

/** The teacher's check of the student's final map, made after the posttest. */
export const VERDICTS = {
  correct: "正確",
  needs_fix: "需修正",
  unsure: "再查證",
} as const;
export type Verdict = keyof typeof VERDICTS;

export const teacherReviewItemSchema = z.object({
  id: z.string().min(1).max(64),
  verdict: z.enum(["correct", "needs_fix", "unsure"]),
  correctionEn: z.string().trim().max(80).optional(),
  correctionZh: z.string().trim().max(80).optional(),
  note: z.string().trim().max(500).optional(),
});
export type TeacherReviewItem = z.infer<typeof teacherReviewItemSchema>;

export const teacherReviewSchema = z.object({
  sourceArtifactId: z.string(),
  items: z.array(teacherReviewItemSchema),
  note: z.string(),
  reviewedAt: z.string(),
});
export type TeacherReview = z.infer<typeof teacherReviewSchema>;

/** Null when the review covers the whole map and every fix says what to fix. */
export function teacherReviewProblem(map: ConceptMap, items: readonly TeacherReviewItem[]): string | null {
  const ids = new Set([...map.nodes, ...map.edges].map((item) => item.id));
  const seen = new Set(items.map((item) => item.id));
  if (seen.size !== items.length || items.some((item) => !ids.has(item.id))) {
    return "核驗內容和目前的概念圖不一致，請重新整理後再試。";
  }
  if (seen.size !== ids.size) return "請先核對每個概念與關係。";
  return items.some((item) => item.verdict === "needs_fix" && !item.correctionEn && !item.note)
    ? "標為「需修正」的項目要寫下修正文字或說明。"
    : null;
}
