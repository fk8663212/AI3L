"use client";

import { CheckCircle2 } from "lucide-react";
import { useState } from "react";
import type { ConceptMap } from "@/lib/ai/schemas";
import { bilingual } from "@/lib/domain/bilingual";
import {
  FEEDBACK_KIND_LABELS,
  type FeedbackDecision,
  type MapFeedback,
} from "@/lib/domain/map-feedback";
import { VERDICTS, type TeacherReview } from "@/lib/domain/teacher-review";
import type { ArtifactView, SessionView } from "@/lib/services/session-service";

type Perform = (body: Record<string, unknown>) => Promise<SessionView | null>;

const REASONS = {
  keep: ["教材或資料有提到", "補足我原本缺少的內容", "和我原本的想法一致"],
  remove: ["和主題無關", "查不到依據", "內容不正確", "不是我想表達的"],
} as const;
export type ReasonSet = keyof typeof REASONS;

/** One tap for the common reasons, or the student's own words. */
export function ReasonSelect({
  kind,
  value,
  about,
  disabled,
  onChange,
}: {
  kind: ReasonSet;
  value: string;
  about: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const options: readonly string[] = REASONS[kind];
  const [custom, setCustom] = useState(value !== "" && !options.includes(value));
  return (
    <div className="review-reason">
      <select
        className="select"
        aria-label={`${about} 的理由`}
        value={custom ? "custom" : options.includes(value) ? value : ""}
        disabled={disabled}
        onChange={(event) => {
          setCustom(event.target.value === "custom");
          onChange(event.target.value === "custom" ? "" : event.target.value);
        }}
      >
        <option value="">選擇理由…</option>
        {options.map((option) => (
          <option key={option} value={option}>{option}</option>
        ))}
        <option value="custom">自己寫理由</option>
      </select>
      {custom ? (
        <input
          className="input"
          aria-label={`${about} 的自訂理由`}
          value={value}
          maxLength={200}
          disabled={disabled}
          placeholder="寫下你的理由"
          onChange={(event) => onChange(event.target.value)}
        />
      ) : null}
    </div>
  );
}

export type FeedbackChoice = Partial<Pick<FeedbackDecision, "status" | "labelEn" | "labelZh">>;

export function feedbackChoiceReady(choice: FeedbackChoice | undefined): boolean {
  return Boolean(choice?.status && (choice.status !== "revised" || choice.labelEn?.trim()));
}

/** What a remark is about, in the student's own words. */
function targetText(map: ConceptMap, targetId: string): string {
  const node = map.nodes.find((item) => item.id === targetId);
  if (node) return bilingual(node.labelEn, node.labelZh);
  const edge = map.edges.find((item) => item.id === targetId);
  const label = (id: string) => map.nodes.find((item) => item.id === id)?.labelEn ?? id;
  return edge ? `${label(edge.from)} — ${edge.relationEn} → ${label(edge.to)}` : targetId;
}

/** Possible errors (red) and points to check (yellow) on the student's map. */
export function FeedbackReview({
  map,
  feedback,
  choices,
  reasons,
  withReasons,
  locked,
  onChoice,
  onReason,
}: {
  map: ConceptMap;
  feedback: MapFeedback[];
  choices: Record<string, FeedbackChoice>;
  reasons: Record<string, string>;
  withReasons: boolean;
  locked: boolean;
  onChoice: (id: string, choice: FeedbackChoice) => void;
  onReason: (id: string, reason: string) => void;
}) {
  return (
    <div className="review-list feedback-review" role="region" aria-label="疑誤與待查證項目">
      {feedback.map((item) => {
        const choice = choices[item.id] ?? {};
        const about = targetText(map, item.targetId);
        const set = (status: FeedbackDecision["status"]) => {
          onChoice(item.id, { ...choice, status });
          onReason(item.id, "");
        };
        return (
          <div className={`review-item feedback-item ${item.kind}`} key={item.id}>
            <div className="review-item-text">
              <span className={`feedback-tag ${item.kind}`}>{FEEDBACK_KIND_LABELS[item.kind]}</span>
              <strong>{about}</strong>
              <div className="review-enrichment-note">
                <span>{item.reasonZh}</span>
                <strong>{item.questionZh}</strong>
                {item.correctionEn ? (
                  <span>AI 建議改成：{item.correctionEn}{item.correctionZh ? ` · ${item.correctionZh}` : ""}</span>
                ) : null}
              </div>
            </div>
            <div className="decision-group" role="group" aria-label={`${about} 的處理方式`}>
              {(item.correctionEn ? (["adopted", "revised", "kept"] as const) : (["revised", "kept"] as const)).map((status) => (
                <button
                  key={status}
                  type="button"
                  className={choice.status === status ? "selected accepted" : ""}
                  aria-pressed={choice.status === status}
                  disabled={locked}
                  onClick={() => set(status)}
                >
                  {status === "adopted" ? "採用建議" : status === "revised" ? "自己修正" : "保留原樣"}
                </button>
              ))}
            </div>
            {choice.status === "revised" ? (
              <div className="review-edit-row">
                <input
                  className="input"
                  aria-label={`${about} 修正後的英文`}
                  placeholder="修正後的英文"
                  maxLength={80}
                  value={choice.labelEn ?? ""}
                  disabled={locked}
                  onChange={(event) => onChoice(item.id, { ...choice, labelEn: event.target.value })}
                />
                <input
                  className="input"
                  aria-label={`${about} 修正後的中文`}
                  placeholder="修正後的中文"
                  maxLength={80}
                  value={choice.labelZh ?? ""}
                  disabled={locked}
                  onChange={(event) => onChoice(item.id, { ...choice, labelZh: event.target.value })}
                />
              </div>
            ) : null}
            {withReasons && choice.status ? (
              <ReasonSelect
                key={choice.status}
                kind={choice.status === "kept" ? "remove" : "keep"}
                about={about}
                value={reasons[item.id] ?? ""}
                disabled={locked}
                onChange={(reason) => onReason(item.id, reason)}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** What the student looked up while extending the map, one item per line. */
export function ResourceLogPanel({
  saved,
  allowNone,
  perform,
}: {
  saved: ArtifactView | undefined;
  allowNone: boolean;
  perform: Perform;
}) {
  const savedEntries = Array.isArray(saved?.data.entries) ? (saved.data.entries as string[]) : [];
  const savedNone = saved?.data.none === true;
  const [text, setText] = useState(savedEntries.join("\n"));
  const [none, setNone] = useState(savedNone);
  const entries = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const changed = !saved || none !== savedNone || entries.join("\n") !== savedEntries.join("\n");
  const invalid = entries.some((entry) => entry.length < 2 || entry.length > 300) || entries.length > 20;
  return (
    <div className="resource-log">
      <div className="field" style={{ margin: 0 }}>
        <label htmlFor="resource-log">每行寫一項，例如課本頁數、書名或網址</label>
        <textarea
          id="resource-log"
          className="textarea"
          value={text}
          disabled={none}
          placeholder={"課本第 3 章 p.42\nhttps://…"}
          onChange={(event) => setText(event.target.value)}
        />
      </div>
      <div className="stage-panel-row">
        {allowNone ? (
          <label className="experiment-check" style={{ flex: 1 }}>
            <input
              type="checkbox"
              checked={none}
              disabled={entries.length > 0}
              onChange={(event) => setNone(event.target.checked)}
            />
            <span>我沒有查閱其他資料</span>
          </label>
        ) : <span style={{ flex: 1 }} />}
        <button
          className={changed ? "button" : "button secondary"}
          type="button"
          disabled={!changed || invalid || (!entries.length && !none)}
          onClick={() => perform({ action: "save_resource_log", entries, none })}
        >
          {changed ? "保存查閱紀錄" : "已保存"}
        </button>
      </div>
      {invalid ? <small className="muted">每項 2 到 300 個字，最多 20 項。</small> : null}
    </div>
  );
}

/** The teacher's check, shown once the whole task is finished. */
export function TeacherReviewCard({ map, review }: { map: ConceptMap; review: TeacherReview }) {
  const open = review.items.filter((item) => item.verdict !== "correct");
  return (
    <section className="artifact-card teacher-review-card" aria-label="老師的知識核驗">
      <div className="artifact-card-header">
        <span>老師的知識核驗</span>
        <small>{review.items.length - open.length} / {review.items.length} 項正確</small>
      </div>
      <div className="artifact-card-body">
        {review.note ? <p>{review.note}</p> : null}
        {open.length ? (
          <ul>
            {open.map((item) => (
              <li key={item.id}>
                <span className={`feedback-tag ${item.verdict === "needs_fix" ? "possible_error" : "needs_clarification"}`}>
                  {VERDICTS[item.verdict]}
                </span>{" "}
                <strong>{targetText(map, item.id)}</strong>
                {item.correctionEn ? <p>改成：{item.correctionEn}{item.correctionZh ? ` · ${item.correctionZh}` : ""}</p> : null}
                {item.note ? <p>{item.note}</p> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p><CheckCircle2 size={16} aria-hidden="true" /> 所有概念與關係都正確。</p>
        )}
      </div>
    </section>
  );
}
