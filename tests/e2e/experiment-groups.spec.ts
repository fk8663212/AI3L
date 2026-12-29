import { randomUUID } from "node:crypto";
import { loadEnvConfig } from "@next/env";
import { Pool } from "pg";
import { SignJWT } from "jose";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { DEFAULT_TASK_CONFIG } from "@/lib/domain/default-task";
import { experimentFromPreset, type GroupId } from "@/lib/domain/experiment";
import type { StageId } from "@/lib/domain/stages";

loadEnvConfig(process.cwd(), true);

const map = {
  nodes: [
    { id: "a", labelEn: "plants", labelZh: "植物", category: "concept", source: "student" },
    { id: "b", labelEn: "light", labelZh: "光", category: "concept", source: "student" },
    { id: "c", labelEn: "chlorophyll", labelZh: "葉綠素", category: "concept", source: "ai" },
  ],
  edges: [
    { id: "r1", from: "a", to: "b", relationEn: "make", relationZh: "製造", source: "student" },
    { id: "r2", from: "a", to: "c", relationEn: "contain", relationZh: "含有", source: "ai" },
  ],
};
const transcribed = {
  nodes: map.nodes.slice(0, 2),
  edges: map.edges.slice(0, 1),
  origin: "student_integration",
};

test.describe("two-group experiments", () => {
  let db: Pool;
  let title: string;
  test.beforeEach(async () => {
    test.skip(!process.env.DATABASE_URL || !process.env.AUTH_SECRET, "Local database and auth are required.");
    db = new Pool({ connectionString: process.env.DATABASE_URL });
    title = `分組實驗測試 ${randomUUID()}`;
  });
  test.afterEach(async () => {
    if (!db) return;
    try {
      await db.query("delete from student_sessions where task_id in (select id from tasks where title=$1)", [title]);
      await db.query("delete from tasks where title=$1", [title]);
    } finally {
      await db.end();
    }
  });

  async function signIn(context: BrowserContext, baseURL: string, name: string, claims: Record<string, string>) {
    const value = await new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("10m")
      .sign(new TextEncoder().encode(process.env.AUTH_SECRET!));
    await context.addCookies([{ name, value, url: baseURL, httpOnly: true, sameSite: "Lax" }]);
  }

  async function student(group: GroupId, stage: StageId, completed = false, testMode = false) {
    const config = { ...DEFAULT_TASK_CONFIG, ...(testMode ? { testMode } : {}), learnerLevel: "university", experiment: experimentFromPreset("A") };
    const task = (await db.query("insert into tasks(slug,title,description,status,provider,model_id,config,published_at) values($1,$2,'Synthetic experiment only','published','google','synthetic-test',$3,now()) returning id", [`exp-${randomUUID()}`, title, config])).rows[0].id;
    const code = (await db.query("insert into access_codes(task_id,code_hash,group_id) values($1,$2,$3) returning id", [task, randomUUID(), group])).rows[0].id;
    const session = (await db.query("insert into student_sessions(task_id,access_code_id,group_id,current_stage,consented_at,consent_version,completed_at) values($1,$2,$3,$4,now(),'test',$5) returning id", [task, code, group, stage, completed ? new Date() : null])).rows[0].id as string;
    await db.query("insert into stage_attempts(session_id,stage_id) values($1,$2)", [session, stage]);
    return session;
  }
  const artifact = (session: string, stage: StageId, type: string, data: unknown) =>
    db.query("insert into artifacts(session_id,stage_id,type,data) values($1,$2,$3,$4)", [session, stage, type, data]);

  /** Text typed before React takes over the page is not seen by it: try again. */
  async function fillWhenReady(page: Page, label: string, text: string, button: string) {
    await expect(async () => {
      await page.getByLabel(label).fill("");
      await page.getByLabel(label).fill(text);
      await expect(page.getByRole("button", { name: button, exact: true })).toBeEnabled({ timeout: 500 });
    }).toPass();
  }

  async function noSidewaysScroll(page: Page) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
  }

  test("the teacher picks a plan, then ticks modules per group", async ({ page, context, baseURL }, info) => {
    await signIn(context, baseURL!, "ai3l_admin", { role: "admin" });
    await page.goto("/admin");
    await page.getByRole("button", { name: "研究任務", exact: true }).click();
    await page.getByLabel("任務名稱", { exact: true }).fill(title);
    await page.getByLabel("研究任務摘要").fill("比較自主查閱與 AI 輔助的概念圖學習。");
    await page.getByLabel("學生程度與內容").selectOption("university");
    const plan = page.getByLabel("對照方案");
    await plan.selectOption("C");
    await expect(page.getByLabel("G1：AI 知識擴展")).toBeChecked();
    await plan.selectOption("A");
    await expect(page.getByLabel("G1：AI 知識擴展")).not.toBeChecked();
    await expect(page.getByLabel("G1：AI 疑誤標示")).toBeDisabled();
    await expect(page.getByRole("list", { name: "G1 的階段" }).getByRole("listitem")).toHaveCount(5);
    await page.getByLabel("G2：AI 英文詞彙與句型").uncheck();
    const testMode = page.getByRole("checkbox", { name: /^測試模式：不需錄音/ });
    await expect(testMode).not.toBeChecked();
    await testMode.check();
    await page.locator(".test-mode-option").screenshot({ path: info.outputPath("test-mode-option.png") });
    await expect(plan).toHaveValue("custom");
    // Built-in instructions follow the learner level, also after a template change.
    await page.getByLabel("講述架構模板").selectOption("chronological");
    await noSidewaysScroll(page);
    // Nothing may stick out of the card; only the module table scrolls inside.
    expect(await page.locator(".experiment-settings").evaluate((card) =>
      [...card.querySelectorAll("*")]
        .filter((element) => !element.closest(".table-wrap table") && !element.closest(".visually-hidden"))
        .filter((element) => element.getBoundingClientRect().right > card.getBoundingClientRect().right + 1)
        .map((element) => `${element.tagName}.${element.className} ${Math.round(element.getBoundingClientRect().right)}`),
    )).toEqual([]);
    await page.locator(".experiment-settings").screenshot({ path: info.outputPath("teacher-form.png") });

    await page.getByRole("button", { name: "建立可編輯草稿", exact: true }).click();
    const saved = async () => (await db.query("select config from tasks where title=$1", [title])).rows[0]?.config;
    await expect.poll(saved).toMatchObject({
      learnerLevel: "university",
      testMode: true,
      speakingTemplate: { id: "chronological" },
      stageConfig: { pretest: { instruction: expect.stringContaining("你目前所知道的過程或發展") }, ai_concept_map: { instruction: expect.not.stringContaining("做過") } },
      experiment: { preset: "custom", groups: { G2: { modules: { aiExpansion: true, aiLanguage: false } } } },
    });
    await expect(page.getByRole("row").filter({ hasText: title }).getByText("測試", { exact: true })).toBeVisible();
  });

  test("test mode finishes the last stage without a recording", async ({ page, context, baseURL }, info) => {
    const session = await student("G1", "posttest", false, true);
    await signIn(context, baseURL!, "ai3l_student", { role: "student", sessionId: session });
    await page.goto("/learn");
    await expect(page.getByText("測試模式", { exact: true })).toBeVisible();
    await expect(page.getByText("測試模式：不錄音也可以繼續。")).toBeVisible();
    await noSidewaysScroll(page);
    await page.screenshot({ path: info.outputPath("test-mode.png") });
    await expect(async () => {
      await page.getByRole("button", { name: "提交並完成", exact: true }).click({ timeout: 1000 });
      await expect(page.getByRole("heading", { name: "五個階段全部完成！" })).toBeVisible({ timeout: 5000 });
    }).toPass();
    await expect(page.getByText("這是測試，流程已走完。")).toBeVisible();
  });

  test("the control group extends its map without any AI suggestion", async ({ page, context, baseURL }, info) => {
    const session = await student("G1", "ai_concept_map");
    await signIn(context, baseURL!, "ai3l_student", { role: "student", sessionId: session });
    await page.goto("/learn");
    await expect(page.getByText("點此拍攝或選擇整合後的概念圖")).toBeVisible();
    await expect(page.getByText("AI 新增")).toHaveCount(0);
    await expect(page.getByText("我沒有查閱其他資料")).toHaveCount(0);
    await fillWhenReady(page, "每行寫一項，例如課本頁數、書名或網址", "課本第 3 章 p.42", "保存查閱紀錄");
    await page.getByRole("button", { name: "保存查閱紀錄", exact: true }).click();
    await expect(page.getByRole("button", { name: "已保存", exact: true })).toBeVisible();
    await noSidewaysScroll(page);
    await page.screenshot({ path: info.outputPath("g1-integration.png"), fullPage: true });
  });

  test("the AI group decides on red marks and AI additions, with reasons", async ({ page, context, baseURL }, info) => {
    const session = await student("G2", "ai_concept_map");
    await artifact(session, "ai_concept_map", "generated_concept_map", {
      ...map,
      enrichmentPolicy: "topic-knowledge-v1",
      feedback: [{ id: "f1", targetId: "r1", kind: "possible_error", reasonZh: "植物不會製造光。", questionZh: "植物和光的關係是什麼？", correctionEn: "absorb", correctionZh: "吸收" }],
    });
    await artifact(session, "ai_concept_map", "concept_decisions", { accepted: { nodes: [], edges: [] }, pending: ["c", "r2", "f1"], rejectedIds: [] });
    await signIn(context, baseURL!, "ai3l_student", { role: "student", sessionId: session });
    await page.goto("/learn");
    const remarks = page.getByRole("region", { name: "疑誤與待查證項目" });
    await expect(remarks).toContainText("疑似錯誤");
    await remarks.getByRole("button", { name: "採用建議", exact: true }).click();
    await remarks.getByLabel(/的理由$/).selectOption("教材或資料有提到");
    const additions = page.locator(".review-item:not(.feedback-item)");
    for (const item of await additions.all()) await item.getByRole("button", { name: "保留", exact: true }).click();
    await expect(page.getByRole("button", { name: "還有 1 項沒有理由", exact: true })).toBeDisabled();
    await page.getByLabel("chlorophyll 的理由").selectOption("custom");
    await page.getByLabel("chlorophyll 的自訂理由").fill("課本 p.42 有寫");
    await noSidewaysScroll(page);
    await page.screenshot({ path: info.outputPath("g2-review.png"), fullPage: true });
    await page.getByRole("button", { name: "確認概念圖", exact: true }).click();
    await expect(page.getByText("概念圖已確認。", { exact: true })).toBeVisible();
    const data = (await db.query("select data from artifacts where session_id=$1 and type='concept_decisions' and superseded_at is null", [session])).rows[0].data;
    expect(data.accepted.edges.find((edge: { id: string }) => edge.id === "r1")).toMatchObject({ relationEn: "absorb", source: "student" });
    expect(data.reasons).toMatchObject({ c: "課本 p.42 有寫", f1: "教材或資料有提到" });
  });

  test("the control group writes its own sentences without hints", async ({ page, context, baseURL }) => {
    const session = await student("G1", "sentence_scaffold");
    await artifact(session, "ai_concept_map", "concept_decisions", { accepted: transcribed, pending: [], rejectedIds: [] });
    await signIn(context, baseURL!, "ai3l_student", { role: "student", sessionId: session });
    await page.goto("/learn");
    await fillWhenReady(page, "每行一句，可以查字典或教材", "Plants need light.\nPlants absorb light.\nLight is energy.", "保存句子");
    await page.getByRole("button", { name: "保存句子", exact: true }).click();
    await expect(page.getByRole("button", { name: "已保存", exact: true })).toBeVisible();
    await expect(page.getByText(/提示/)).toHaveCount(0);
    await noSidewaysScroll(page);
  });

  test("the posttest shows one map, with English-only concepts written once", async ({ page, context, baseURL }, info) => {
    const session = await student("G1", "posttest");
    const nodes = transcribed.nodes.map((node) => ({ ...node, labelZh: node.labelEn }));
    await artifact(session, "ai_concept_map", "concept_decisions", { accepted: { ...transcribed, nodes }, pending: [], rejectedIds: [] });
    await signIn(context, baseURL!, "ai3l_student", { role: "student", sessionId: session });
    await page.goto("/learn");
    await expect(page.getByRole("img", { name: "我確認後的完整概念圖" }).getByText("plants", { exact: true })).toHaveCount(1);
    await expect(page.getByText(/切換|段落/)).toHaveCount(0);
    await noSidewaysScroll(page);
    await page.screenshot({ path: info.outputPath("posttest-map.png") });
  });

  test("the teacher checks the finished map and the student sees the result", async ({ page, context, baseURL }, info) => {
    const session = await student("G1", "posttest", true);
    await artifact(session, "ai_concept_map", "concept_decisions", { accepted: transcribed, pending: [], rejectedIds: [] });
    await signIn(context, baseURL!, "ai3l_admin", { role: "admin" });
    await signIn(context, baseURL!, "ai3l_student", { role: "student", sessionId: session });
    await page.goto(`/admin/sessions/${session}?mode=full`);
    await expect(page.locator(".session-preview-content")).toContainText("G1");
    const form = page.getByRole("region", { name: "教師知識核驗" });
    await form.getByRole("button", { name: "還沒核對的都標為正確" }).click();
    await form.getByLabel(/plants — make → light 的判斷/).selectOption("needs_fix");
    await expect(form.getByRole("button", { name: "保存核驗", exact: true })).toBeDisabled();
    await form.getByLabel(/plants — make → light 修正後的英文/).fill("absorb");
    await form.getByRole("button", { name: "保存核驗", exact: true }).click();
    await expect(form.getByRole("status")).toContainText("核驗已保存");
    await page.screenshot({ path: info.outputPath("teacher-review.png"), fullPage: true });
    await page.goto("/learn");
    await expect(page.getByRole("heading", { name: "五個階段全部完成！" })).toBeVisible();
    await expect(page.getByRole("region", { name: "老師的知識核驗" })).toContainText("改成：absorb");
    await noSidewaysScroll(page);
    await page.screenshot({ path: info.outputPath("student-result.png"), fullPage: true });
  });
});
