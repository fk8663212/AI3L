"use client";

import { AlertTriangle, Bot, User } from "lucide-react";
import {
  EXPERIMENT_PRESETS,
  GROUP_IDS,
  LEARNER_LEVELS,
  MODULE_IDS,
  MODULES,
  SHARED_OPTION_IDS,
  SHARED_OPTIONS,
  aiHelpStage,
  experimentFromPreset,
  experimentProblem,
  flowStages,
  matchingPreset,
  moduleDifferences,
  selfDirectedStage,
  studentFlow,
  withModule,
  type ExperimentConfig,
  type ExperimentPresetId,
  type GroupId,
  type LearnerLevel,
  type SelfDirectedStageId,
} from "@/lib/domain/experiment";

const PRESET_IDS = Object.keys(EXPERIMENT_PRESETS) as ExperimentPresetId[];

const SELF_DIRECTED_FIELDS: Record<SelfDirectedStageId, string> = {
  visualization: "手繪情境圖（沒有 AI 辨識時）",
  self_concept_map: "手繪概念圖（沒有 AI 擴展時）",
  ai_concept_map: "查閱資料並整合概念圖",
  sentence_scaffold: "英文準備與口說練習（沒有 AI 句型時）",
};

/** Learner level, group design and the modules each group gets. */
export function ExperimentSettings({
  experiment,
  learnerLevel,
  onChange,
  onLevelChange,
}: {
  experiment: ExperimentConfig | null;
  learnerLevel: LearnerLevel;
  onChange: (value: ExperimentConfig | null) => void;
  onLevelChange: (value: LearnerLevel) => void;
}) {
  function setGroups(groups: ExperimentConfig["groups"]) {
    if (experiment) onChange({ ...experiment, groups, preset: matchingPreset(groups) });
  }

  function selectDesign(value: string) {
    if (value === "none") return onChange(null);
    const preset = PRESET_IDS.find((id) => id === value);
    if (!preset) return;
    const next = experimentFromPreset(preset);
    // Switching plans changes the groups only, not the teacher's other choices.
    onChange(experiment ? { ...experiment, preset, groups: next.groups } : next);
  }

  const problem = experiment ? experimentProblem(experiment) : null;
  const flows = experiment
    ? GROUP_IDS.map((id) => ({ id, flow: studentFlow({ experiment, learnerLevel }, id) }))
    : [];
  const selfDirectedFields = (Object.keys(SELF_DIRECTED_FIELDS) as SelfDirectedStageId[]).filter((stage) =>
    flows.some(({ flow }) => flow.stageIds.includes(stage) && selfDirectedStage(flow, stage)),
  );

  return (
    <fieldset className="experiment-settings">
      <legend>實驗設計</legend>
      <div className="split-grid">
        <div className="field">
          <label htmlFor="task-learner-level">學生程度與內容</label>
          <select
            id="task-learner-level"
            className="select"
            value={learnerLevel}
            onChange={(event) => onLevelChange(event.target.value as LearnerLevel)}
          >
            {Object.entries(LEARNER_LEVELS).map(([id, level]) => (
              <option key={id} value={id}>{level.label}</option>
            ))}
          </select>
          <small>{LEARNER_LEVELS[learnerLevel].description}</small>
        </div>
        <div className="field">
          <label htmlFor="task-experiment">對照方案</label>
          <select
            id="task-experiment"
            className="select"
            value={experiment?.preset ?? "none"}
            onChange={(event) => selectDesign(event.target.value)}
          >
            <option value="none">不分組（所有學生走原本的七階段）</option>
            {PRESET_IDS.map((id) => (
              <option key={id} value={id}>{EXPERIMENT_PRESETS[id].label}</option>
            ))}
            {experiment?.preset === "custom" ? <option value="custom">自訂組合</option> : null}
          </select>
          <small>
            {!experiment
              ? "選擇方案後，可以再逐項勾選兩組的模組。"
              : experiment.preset === "custom"
                ? "你調整過模組，和 A、B、C 都不同。"
                : EXPERIMENT_PRESETS[experiment.preset].question}
          </small>
        </div>
      </div>

      {experiment ? (
        <>
          <div className="table-wrap">
            <table className="table experiment-modules">
              <caption>各組可以使用的模組</caption>
              <thead>
                <tr>
                  <th scope="col">模組</th>
                  {GROUP_IDS.map((group) => (
                    <th scope="col" key={group}>
                      <label htmlFor={`experiment-label-${group}`}>{group} 組別名稱</label>
                      <input
                        id={`experiment-label-${group}`}
                        className="input"
                        value={experiment.groups[group].label}
                        maxLength={40}
                        required
                        onChange={(event) =>
                          onChange({
                            ...experiment,
                            groups: {
                              ...experiment.groups,
                              [group]: { ...experiment.groups[group], label: event.target.value },
                            },
                          })
                        }
                      />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {MODULE_IDS.map((id) => {
                  const differs = moduleDifferences(experiment.groups).includes(id);
                  return (
                    <tr key={id}>
                      <th scope="row">
                        <strong>{MODULES[id].label}</strong>
                        {differs ? <span className="tag warning">兩組不同</span> : null}
                        <small>{MODULES[id].description}</small>
                      </th>
                      {GROUP_IDS.map((group: GroupId) => {
                        const own = experiment.groups[group].modules;
                        const required = MODULES[id].requires;
                        const blocked = Boolean(required && !own[required]);
                        return (
                          <td key={group}>
                            <label className="experiment-check">
                              <input
                                type="checkbox"
                                aria-label={`${group}：${MODULES[id].label}`}
                                checked={own[id]}
                                disabled={blocked}
                                onChange={(event) =>
                                  setGroups({
                                    ...experiment.groups,
                                    [group]: {
                                      ...experiment.groups[group],
                                      modules: withModule(own, id, event.target.checked),
                                    },
                                  })
                                }
                              />
                              <span>{own[id] ? "有" : blocked ? `需先勾選${MODULES[required!].label}` : "無"}</span>
                            </label>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {problem ? (
            <div className="error-banner" role="alert">
              <AlertTriangle size={16} aria-hidden="true" /> {problem}
            </div>
          ) : null}

          <div className="experiment-shared">
            <strong>兩組一致的設定</strong>
            <div className="experiment-shared-list">
              {SHARED_OPTION_IDS.map((id) => (
                <label className="experiment-check" key={id}>
                  <input
                    type="checkbox"
                    checked={experiment.shared[id]}
                    onChange={(event) =>
                      onChange({ ...experiment, shared: { ...experiment.shared, [id]: event.target.checked } })
                    }
                  />
                  <span>
                    {SHARED_OPTIONS[id].label}
                    <small>{SHARED_OPTIONS[id].description}</small>
                  </span>
                </label>
              ))}
            </div>
          </div>

          <div className="experiment-flows">
            <strong>學生會走的階段</strong>
            {flows.map(({ id, flow }) => (
              <div key={id}>
                <span>{id}</span>
                <ol aria-label={`${id} 的階段`}>
                  {flowStages(flow).map((stage) => (
                    <li className={aiHelpStage(flow, stage.id) ? "ai" : ""} key={stage.id}>
                      {aiHelpStage(flow, stage.id) ? <Bot size={14} aria-hidden="true" /> : <User size={14} aria-hidden="true" />}
                      {stage.title}
                      {aiHelpStage(flow, stage.id) ? <span className="visually-hidden">（有 AI）</span> : null}
                    </li>
                  ))}
                </ol>
              </div>
            ))}
          </div>

          {selfDirectedFields.length ? (
            <details>
              <summary>自主階段的學生指示</summary>
              <p>沒有對應 AI 模組的組別會看到這裡的文字，不會看到下方的一般階段指示。</p>
              <div className="split-grid">
                {selfDirectedFields.map((stage) => (
                  <div className="field" key={stage}>
                    <label htmlFor={`self-directed-${stage}`}>{SELF_DIRECTED_FIELDS[stage]}</label>
                    <textarea
                      id={`self-directed-${stage}`}
                      className="textarea"
                      value={experiment.selfDirectedInstructions[stage]}
                      minLength={5}
                      maxLength={2000}
                      required
                      onChange={(event) =>
                        onChange({
                          ...experiment,
                          selfDirectedInstructions: {
                            ...experiment.selfDirectedInstructions,
                            [stage]: event.target.value,
                          },
                        })
                      }
                    />
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </>
      ) : null}
    </fieldset>
  );
}
