import type { LearnerLevel } from "@/lib/domain/experiment";
import type { TaskPromptConfig } from "@/lib/ai/prompts";
import { MAX_MAP_FEEDBACK } from "@/lib/domain/map-feedback";

/** Added to the system prompt of subject-knowledge (EMI) tasks. */
export const UNIVERSITY_LEARNER_CONTRACT = `
【學習者與內容設定：大學專業學科（EMI）】
本次任務的內容是學科概念、原理、過程與它們的關係，不是個人生活經驗；其他段落提到「經驗」時，請理解為學生想說明的學科內容。
英文使用大學專業課程的學術詞彙與句型，清楚精確，避免過度簡化；繁體中文採台灣學術慣用譯名。
概念可使用 concept（概念）、process（過程）、principle（原理）等分類。
知識補述以該學科普遍接受的概念、原理、適用條件或應用為主，不捏造研究、數據或文獻；確認問題請引導學生查證教材或可信資料，而不是詢問是否親身經歷。
`.trim();

/** Rewrites the level wording in our own prompt text, never student content. */
export function adaptToLearner(text: string, level: LearnerLevel = "junior_high"): string {
  if (level !== "university") return text;
  return text
    .replaceAll("國中程度", "大學專業學科程度")
    .replaceAll("國中生", "大學生")
    .replaceAll("Taiwanese secondary-school English learner", "Taiwanese university student in an English-medium course");
}

export function promptConfigForLearner(
  config: TaskPromptConfig,
  level: LearnerLevel = "junior_high",
): TaskPromptConfig {
  if (level !== "university") return config;
  const adapted = Object.fromEntries(
    Object.entries(config).map(([key, text]) => [key, adaptToLearner(text, level)]),
  ) as TaskPromptConfig;
  return { ...adapted, baseSystemPrompt: `${adapted.baseSystemPrompt.trim()}\n\n${UNIVERSITY_LEARNER_CONTRACT}` };
}

/** Appended to the concept expansion prompt for groups with error checking. */
export const MAP_FEEDBACK_CONTRACT = `
【疑誤標示】
另外檢查學生原始概念與關係（source 為 student 的 nodes 與 edges），在 feedback 陣列列出最多 ${MAX_MAP_FEEDBACK} 項需要學生查證的地方；沒有就回傳空陣列，不為湊數新增。
- 學生原有的 node／edge 必須逐字保留在圖中，不可直接改寫或刪除，拼字或文法錯誤也一樣；問題只寫在 feedback。
- targetId：該學生 node 或 edge 的 id。每個項目最多一則。
- kind：有學科依據認為不正確、過度概括或方向錯誤時用 possible_error；資訊不足、需補充條件或情境才能判斷時用 needs_clarification。不能因為學生沒寫出某項知識就判定為錯誤。
- reasonZh：說明理由與可以查核的方向；questionZh：請學生查證或補充的問題。
- correctionEn／correctionZh：修正後可直接取代該概念名稱或關係詞的簡短文字；沒有合適的替代文字時兩者都用 null。
這些是待查證的提醒，不是正確性認證，語氣要保守。
`.trim();

export const MAP_TRANSCRIPTION_SYSTEM_PROMPT = `
You transcribe a student's hand-drawn concept map into data, faithfully. You are not a tutor.
Never add, remove, merge, correct, translate, or improve any concept or relation.
`.trim();

export const MAP_TRANSCRIPTION_PROMPT = `
附件是學生自行查閱資料後整合的手繪概念圖。請只做忠實轉錄：
- 圖上每個概念轉成一個 node，每條連線轉成一條 edge；from／to 依箭頭方向，沒有箭頭時依閱讀順序。
- labelEn、relationEn 照抄圖上的英文，保留原本的拼字與文法錯誤。
- labelZh、relationZh 照抄圖上的中文；圖上沒有中文時，直接重複同一段英文。圖上只有中文時，英文欄位也填同一段中文。不要自行翻譯。
- 連線上沒有關係詞時，relationEn 與 relationZh 都填「—」。
- 看不清楚的字填「[unclear]」，不要猜測。
- 不新增、不刪除、不糾正、不補充，也不提供任何建議。
每個 id 必須唯一，edge 的 from／to 必須對應輸出的 node id。
`.trim();
