import { and, eq, isNull } from "drizzle-orm";
import { conceptMapSchema } from "@/lib/ai/schemas";
import { getDb } from "@/lib/db/client";
import { artifacts, auditLogs, studentSessions, tasks } from "@/lib/db/schema";
import { studentFlow } from "@/lib/domain/experiment";
import { teacherReviewProblem, type TeacherReviewItem } from "@/lib/domain/teacher-review";
import { ApiError } from "@/lib/security/request";
import { replaceArtifactsAtomically } from "@/lib/services/session-service";

export async function saveTeacherReview(input: {
  sessionId: string;
  sourceArtifactId: string;
  items: TeacherReviewItem[];
  note: string;
}) {
  const db = getDb();
  const [found] = await db
    .select({ session: studentSessions, config: tasks.config })
    .from(studentSessions)
    .innerJoin(tasks, eq(studentSessions.taskId, tasks.id))
    .where(eq(studentSessions.id, input.sessionId))
    .limit(1);
  if (!found) throw new ApiError(404, "SESSION_NOT_FOUND", "找不到工作階段。");
  if (!studentFlow(found.config, found.session.groupId).shared.teacherReview) {
    throw new ApiError(409, "TEACHER_REVIEW_OFF", "這個任務沒有開啟教師知識核驗。");
  }

  // Older versions are superseded, not overwritten, so every round is kept.
  const [saved] = await replaceArtifactsAtomically(
    [{
      sessionId: input.sessionId,
      stageId: "posttest",
      type: "teacher_review",
      data: {
        sourceArtifactId: input.sourceArtifactId,
        items: input.items,
        note: input.note,
        reviewedAt: new Date().toISOString(),
      },
    }],
    {
      assertCurrent: async (tx) => {
        const session = await tx.query.studentSessions.findFirst({ where: eq(studentSessions.id, input.sessionId) });
        // Feedback before the posttest is finished would affect its result.
        if (!session?.completedAt) {
          throw new ApiError(409, "SESSION_NOT_COMPLETED", "學生完成正式報告後才能核驗。");
        }
        const source = await tx.query.artifacts.findFirst({
          where: and(
            eq(artifacts.id, input.sourceArtifactId),
            eq(artifacts.sessionId, input.sessionId),
            eq(artifacts.type, "concept_decisions"),
            isNull(artifacts.supersededAt),
          ),
        });
        const map = conceptMapSchema.safeParse(source?.data.accepted);
        if (!map.success) throw new ApiError(409, "CONCEPT_MAP_CHANGED", "概念圖已更新，請重新整理後再核驗。");
        const problem = teacherReviewProblem(map.data, input.items);
        if (problem) throw new ApiError(400, "INVALID_TEACHER_REVIEW", problem);
      },
    },
  );
  await db.insert(auditLogs).values({
    actor: "admin",
    action: "session.teacher_reviewed",
    targetType: "session",
    targetId: input.sessionId,
    detail: {
      artifactId: saved.id,
      needsFix: input.items.filter((item) => item.verdict === "needs_fix").length,
      unsure: input.items.filter((item) => item.verdict === "unsure").length,
    },
  });
  return { id: saved.id };
}
