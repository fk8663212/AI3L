"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { ConceptMap } from "@/lib/ai/schemas";
import { bilingual } from "@/lib/domain/bilingual";
import {
  VERDICTS,
  teacherReviewProblem,
  type TeacherReview,
  type TeacherReviewItem,
  type Verdict,
} from "@/lib/domain/teacher-review";

/** Checks every concept and relation of the student's final map. */
export function TeacherReviewForm({
  sessionId,
  sourceArtifactId,
  map,
  saved,
}: {
  sessionId: string;
  sourceArtifactId: string;
  map: ConceptMap;
  saved: TeacherReview | null;
}) {
  const router = useRouter();
  // A review of an older map does not apply to the current one.
  const previous = saved?.sourceArtifactId === sourceArtifactId ? saved : null;
  const [items, setItems] = useState<Record<string, TeacherReviewItem>>(() =>
    Object.fromEntries((previous?.items ?? []).map((item) => [item.id, item])),
  );
  const [note, setNote] = useState(previous?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const label = (id: string) => map.nodes.find((node) => node.id === id)?.labelEn ?? id;
  const rows = [
    ...map.nodes.map((node) => ({ id: node.id, source: node.source, text: bilingual(node.labelEn, node.labelZh) })),
    ...map.edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      text: `${label(edge.from)} — ${edge.relationEn} → ${label(edge.to)}`,
    })),
  ];
  const list = rows.flatMap((row): TeacherReviewItem[] => {
    const item = items[row.id];
    // A correction typed before switching back to "correct" does not count.
    return !item ? [] : item.verdict === "correct" ? [{ id: item.id, verdict: item.verdict }] : [item];
  });
  const problem = teacherReviewProblem(map, list);

  function update(id: string, change: Partial<TeacherReviewItem>) {
    setItems((current) => ({ ...current, [id]: { ...(current[id] ?? { id, verdict: "correct" }), ...change } }));
    setMessage("");
  }

  async function save() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/admin/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "save_teacher_review", sessionId, sourceArtifactId, items: list, note }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message ?? "核驗保存失敗。");
      setMessage("核驗已保存，學生用原代碼登入後就能看到。");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "核驗保存失敗。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="admin-card section-stack teacher-review-form" data-print-hidden aria-label="教師知識核驗">
      <div>
        <h2>教師知識核驗</h2>
        <p>核對學生最後確認的概念圖。每次保存都會留下新版本，舊版本仍在匯出資料中。</p>
      </div>
      <button
        className="button secondary"
        type="button"
        disabled={rows.every((row) => items[row.id])}
        onClick={() =>
          setItems((current) =>
            Object.fromEntries(rows.map((row) => [row.id, current[row.id] ?? { id: row.id, verdict: "correct" }])),
          )
        }
      >
        還沒核對的都標為正確
      </button>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr><th>概念或關係</th><th>來源</th><th>判斷</th><th>修正與說明</th></tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const item = items[row.id];
              return (
                <tr key={row.id}>
                  <td>{row.text}</td>
                  <td>{row.source === "ai" ? "AI 新增" : "學生"}</td>
                  <td>
                    <select
                      className="select"
                      aria-label={`${row.text} 的判斷`}
                      value={item?.verdict ?? ""}
                      onChange={(event) => update(row.id, { verdict: event.target.value as Verdict })}
                    >
                      <option value="" disabled>未核對</option>
                      {Object.entries(VERDICTS).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
                    </select>
                  </td>
                  <td>
                    {item && item.verdict !== "correct" ? (
                      <div className="teacher-review-fix">
                        <input className="input" aria-label={`${row.text} 修正後的英文`} placeholder="修正後的英文" maxLength={80}
                          value={item.correctionEn ?? ""} onChange={(event) => update(row.id, { correctionEn: event.target.value })} />
                        <input className="input" aria-label={`${row.text} 修正後的中文`} placeholder="修正後的中文" maxLength={80}
                          value={item.correctionZh ?? ""} onChange={(event) => update(row.id, { correctionZh: event.target.value })} />
                        <input className="input" aria-label={`${row.text} 的說明`} placeholder="說明" maxLength={500}
                          value={item.note ?? ""} onChange={(event) => update(row.id, { note: event.target.value })} />
                      </div>
                    ) : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="field">
        <label htmlFor="teacher-review-note">給學生的整體說明（選填）</label>
        <textarea id="teacher-review-note" className="textarea" maxLength={2000} value={note}
          onChange={(event) => { setNote(event.target.value); setMessage(""); }} />
      </div>
      {error ? <div className="error-banner" role="alert">{error}</div> : null}
      {message ? <div className="success-banner" role="status">{message}</div> : null}
      <div className="stage-panel-row">
        <small style={{ flex: 1 }}>{problem ?? "已核對全部項目。"}</small>
        <button className="button" type="button" disabled={busy || Boolean(problem)} onClick={() => void save()}>
          {busy ? "正在保存…" : previous ? "保存新的核驗版本" : "保存核驗"}
        </button>
      </div>
    </section>
  );
}
