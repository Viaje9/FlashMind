import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { localWorker, signIn } from "../../fixtures/local-sign-in";

test.skip(process.env.FLASHMIND_WORKER_URL !== localWorker, "限本機 D1");
test.use({ baseURL: localWorker, channel: "chrome" });

function response(page: Page, path: string, method = "POST") {
  return page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api" + path &&
      r.request().method() === method,
    { timeout: 10000 },
  );
}

test("手機版手動製卡、編輯、翻面評分及重新登入前的權限", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await signIn(page);
  await page.getByTestId("home-entry-decks").click();
  await expect(page.getByTestId("deck-list-header")).toBeVisible();
  await page.goto("/decks/new");
  const title = "旅遊練習 " + randomUUID().slice(0, 8);
  await page.getByRole("textbox", { name: "牌組名稱" }).fill(title);
  const created = response(page, "/decks");
  await page.getByRole("button", { name: "建立牌組", exact: true }).click();
  const deck = (await (await created).json()).data;
  const path = "/decks/" + deck.id;
  try {
    await expect(page).toHaveURL(path);
    await page.getByTestId("deck-detail-settings").click();
    const name = page.getByRole("textbox", { name: "牌組名稱" });
    await expect(name).toHaveValue(title);
    await name.fill(title + " A");
    await page.getByTestId("deck-settings-save").click();
    await expect(page).toHaveURL(path);
    await page.getByTestId("deck-detail-add-card").click();
    await page.getByTestId("card-editor-front").fill("airport");
    const ai = response(page, "/ai/generate-card-content");
    await page.getByTestId("card-editor-ai-generate").click();
    const meaning = page.getByTestId("card-editor-meaning-0");
    if (process.env.FLASHMIND_TEST_OPENAI === "true") {
      expect((await ai).status()).toBe(201);
      await expect(meaning.getByPlaceholder("輸入中文解釋...")).toHaveValue(
        /\S/,
      );
      await expect(meaning.getByPlaceholder("輸入英文例句...")).toHaveValue(
        /\S/,
      );
      await expect(meaning.getByPlaceholder("輸入中文翻譯...")).toHaveValue(
        /\S/,
      );
    } else {
      expect((await ai).status()).toBe(503);
      await expect(page.getByText("AI 生成失敗，請稍後再試")).toBeVisible();
    }
    await meaning.getByPlaceholder("輸入中文解釋...").fill("機場");
    await meaning
      .getByPlaceholder("輸入英文例句...")
      .fill("Meet at the airport.");
    await meaning.getByPlaceholder("輸入中文翻譯...").fill("在機場見面。");
    const tts = response(page, "/tts/synthesize");
    await meaning.getByRole("button", { name: "播放語音" }).click();
    const sentence = await tts;
    if (process.env.FLASHMIND_TEST_AZURE_TTS === "true") {
      expect(sentence.status()).toBe(201);
      expect(sentence.headers()["content-type"]).toContain("audio/mpeg");
      const audio = await sentence.body();
      const duration = await page.evaluate(async (base64) => {
        const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
        const ctx = new OfflineAudioContext(1, 1, 16000);
        return (await ctx.decodeAudioData(bytes.buffer)).duration;
      }, audio.toString("base64"));
      expect(duration).toBeGreaterThan(0);
    } else {
      expect(sentence.status()).toBe(503);
    }
    await page.getByTestId("card-editor-note").fill("原始筆記");
    const saved = response(page, path + "/cards");
    await page.getByTestId("card-editor-save").click();
    const card = (await (await saved).json()).data;
    await expect(page).toHaveURL(path);
    await page.goto(path + "/cards/" + card.id + "/edit");
    await expect(page.getByTestId("card-editor-note")).toHaveValue("原始筆記");
    await page.getByTestId("card-editor-note").fill("更新筆記");
    await page.getByTestId("card-editor-save").click();
    await expect(page).toHaveURL(path);
    const word = response(page, "/tts/word");
    await page.goto(path + "/study");
    const front = page.getByTestId("study-card-container");
    await expect(front).toContainText("airport");
    const mp3 = await word;
    expect(mp3.status()).toBe(201);
    expect(mp3.headers()["content-type"]).toContain("audio/mpeg");
    expect((await mp3.body()).byteLength).toBeGreaterThan(100);
    await front.click();
    await expect(
      page.getByRole("article").getByText("機場", { exact: true }),
    ).toBeVisible();
    await page.getByTestId("study-note-toggle").click();
    await expect(page.getByTestId("study-note-input")).toHaveValue("更新筆記");
    await page.getByRole("button", { name: "關閉卡片備註" }).click();
    const handle = page.locator(".drag-handle");
    await expect(handle).toBeVisible();
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2,
      y = box.y + box.height / 2;
    const review = response(page, path + "/study/review");
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 155, y, { steps: 10 });
    await page.mouse.up();
    const result = await review;
    expect(result.status()).toBe(201);
    expect((await result.json()).data.rating).toBe("known");
    await expect(page.getByText("學習完成！")).toBeVisible();
    await page.goto(path);
    await expect(page.getByTestId("deck-detail-stats")).toBeVisible();
    expect(
      (await (await page.request.get("/api" + path + "/study/summary")).json())
        .data.todayStudied,
    ).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await page.request.delete("/api" + path);
  }
  await page.goto("/settings");
  await page.getByRole("button", { name: "登出帳戶" }).click();
  await expect(page).toHaveURL("/welcome");
  await page.goto("/decks");
  await expect(page.getByTestId("login-email")).toBeVisible();
});

test("桌機版匯入與搜尋目標單字、編輯收藏、查閱主題和口說紀錄", async ({
  page,
}) => {
  const expectedUserId = await signIn(page);
  const key = randomUUID().slice(0, 8);
  const term = "arrival-" + key;
  await page.getByTestId("home-entry-target-vocabulary").click();
  await page.getByTestId("target-vocabulary-import-header").click();
  await page
    .getByTestId("target-vocabulary-import-json")
    .fill(JSON.stringify({ words: [{ term, zhMeaning: "抵達" }] }));
  await page.getByTestId("target-vocabulary-import-preview").click();
  await page.getByTestId("target-vocabulary-import-confirm").click();
  await expect(
    page.getByTestId("target-vocabulary-import-result"),
  ).toBeVisible();
  await page.getByTestId("target-vocabulary-import-finish").click();
  await page.getByTestId("target-vocabulary-search").fill(term);
  await expect(page.getByTestId("target-vocabulary-list")).toContainText(term);
  const create = async (path: string, data: unknown) => {
    const result = await page.request.post("/api" + path, { data });
    expect(result.status()).toBe(201);
    return (await result.json()).data;
  };
  const item = await create("/collections", {
    kind: "sentence",
    text: "My flight " + key,
    meaning: "航班",
  });
  const topic = await create("/topic-conversations", {
    title: "Checking in " + key,
    scenario: "Airport",
    openingMessage: "Hello there.",
  });
  const session = await create("/speaking/sessions", {
    expectedUserId,
    clientSessionId: key,
    title: "出國練習 " + key,
    startedAt: new Date().toISOString(),
  });
  try {
    await page.goto("/collections/" + item.id + "/edit");
    await expect(page.getByTestId("collection-edit-text")).toHaveValue(
      item.text,
    );
    await page.getByTestId("collection-edit-meaning").fill("班機已更新");
    await page.getByTestId("collection-edit-save").click();
    await expect(page.getByTestId("collection-edit-save")).toContainText(
      "已儲存",
    );
    await page.getByRole("button", { name: "返回收藏包" }).click();
    await expect(page).toHaveURL("/collections");
    await expect(page.getByText("班機已更新")).toBeVisible();
    await page.goto("/topic-conversations/history");
    await expect(
      page.getByTestId("topic-conversation-history-list"),
    ).toContainText("Checking in " + key);
    await page.goto("/speaking/history");
    await expect(page.getByTestId("speaking-history-list")).toContainText(
      "出國練習 " + key,
    );
    await page
      .getByTestId("speaking-history-item")
      .filter({ hasText: key })
      .click();
    await expect(
      page.getByTestId("speaking-history-detail-source"),
    ).toBeVisible();
    await page.goto("/settings");
    await page.getByTestId("settings-speaking-link").click();
    await expect(page).toHaveURL("/settings/speaking");
    await page.goto("/settings");
    await page.getByTestId("settings-vocab-link").click();
    await expect(page).toHaveURL("/settings/vocab");
  } finally {
    for (const path of [
      "/collections/" + item.id,
      "/topic-conversations/" + topic.id,
      "/speaking/sessions/" + session.id,
    ])
      await page.request.delete("/api" + path);
  }
});
