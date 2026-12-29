import { expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const localWorker = "http://127.0.0.1:18791";

export async function signIn(page: Page): Promise<string> {
  await page.goto("/login");
  // 測試帳號僅供本機使用，也檢查轉址後的實際位置。
  expect([localWorker, "http://localhost:4280"]).toContain(
    new URL(page.url()).origin,
  );
  const { speakingCliTestUser: user } = JSON.parse(
    readFileSync(resolve(__dirname, "../.auth/test-accounts.json"), "utf8"),
  );
  await page.getByTestId("login-email").fill(user.email);
  await page.getByTestId("login-password").fill(user.password);
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("home-entry-decks")).toBeVisible();
  return user.userId;
}
