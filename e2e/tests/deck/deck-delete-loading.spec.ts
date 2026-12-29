// spec: e2e/specs/deck.test-plan.md
// seed: e2e/tests/seed.spec.ts

import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { localWorker, signIn } from "../../fixtures/local-sign-in";

const worker = process.env.FLASHMIND_WORKER_URL;
test.skip(!!worker && worker !== localWorker, "刪除操作僅限本機的測試牌組");
if (worker === localWorker)
  test.use({ baseURL: localWorker, channel: "chrome" });

test("刪除牌組期間停用刪除按鈕，成功後回到列表", async ({ page }) => {
  await signIn(page);
  const name = "載入測試 " + randomUUID();
  const created = await page.request.post("/api/decks", { data: { name } });
  expect(created.status()).toBe(201);
  const { data: deck } = await created.json();
  const path = "/api/decks/" + deck.id;
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  try {
    await page.goto("/decks/" + deck.id + "/settings");
    const remove = page.getByTestId("deck-settings-delete");
    await remove.click();
    await expect(
      page.getByText("確定要刪除「" + name + "」", { exact: false }),
    ).toBeVisible();
    await page.route("**" + path, async (route) => {
      if (route.request().method() === "DELETE") await pending;
      await route.continue();
    });
    const deleting = page.waitForRequest(
      (r) => new URL(r.url()).pathname === path && r.method() === "DELETE",
    );
    await page.getByRole("button", { name: "確認刪除", exact: true }).click();
    await deleting;
    // 確認對話框已關閉，實際呈現刪除中狀態的是設定頁按鈕。
    await expect(remove).toBeDisabled();
    await expect(remove).toHaveText("刪除中...");
    const deleted = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === path && r.request().method() === "DELETE",
    );
    resume();
    expect((await deleted).status()).toBe(204);
    await expect(page).toHaveURL("/decks");
    await expect(page.getByTestId("deck-list-header")).toBeVisible();
    await expect(page.getByText(name)).toHaveCount(0);
    expect((await page.request.get(path)).status()).toBe(404);
  } finally {
    resume();
    if ((await page.request.get(path)).ok()) await page.request.delete(path);
  }
});
