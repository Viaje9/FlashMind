import { test, expect } from "@playwright/test";

const worker = process.env.FLASHMIND_WORKER_URL;
test.skip(!worker, "僅供啟用白名單的 Cloudflare 站台驗收");
test.use({ baseURL: worker, channel: "chrome" });

for (const width of [390, 1366]) {
  test(`白名單網站在寬度 ${width} 僅提供登入`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/welcome");
    await expect(page.getByText("目前僅開放受邀帳號登入")).toBeVisible();
    await expect(page.locator('[routerlink="/register"]')).toHaveCount(0);
    await page.getByTestId("welcome-login").click();
    await expect(page.getByTestId("login-email")).toBeVisible();
    await expect(page.getByText("註冊新帳號")).toHaveCount(0);
    await page.goto("/register");
    await expect(page).toHaveURL(/\/login$/);
    await page.goto("/speaking/history");
    await expect(page.getByTestId("login-email")).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBeTruthy();
  });
}

test("本機 D1 以測試帳號驗收登入、FSRS、目標單字、口說紀錄、CLI 與帳號隔離", async ({
  page,
  request,
}) => {
  test.skip(
    worker !== "http://127.0.0.1:18791",
    "測試帳號只允許送往隔離的本機 Worker",
  );
  const { readFileSync } = await import("node:fs");
  const { randomUUID, createHash } = await import("node:crypto");
  const { resolve } = await import("node:path");
  const { speakingCliTestUser: user, speakingCliDeniedUser: denied } =
    JSON.parse(
      readFileSync(
        resolve(__dirname, "../../.auth/test-accounts.json"),
        "utf8",
      ),
    );
  await page.goto("/login");
  await page.getByTestId("login-email").fill(denied.email);
  await page.getByTestId("login-password").fill(denied.password);
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("login-error")).toContainText(
    "目前僅開放受邀使用者使用",
  );
  await page.getByTestId("login-email").fill(user.email);
  await page.getByTestId("login-password").fill(user.password);
  await page.getByTestId("login-submit").click();
  await expect(page).toHaveURL(/\/(home|decks|speaking)/, { timeout: 10000 });
  const res = await request.post("/api/auth/login", {
    data: { email: denied.email, password: denied.password },
  });
  expect(res.status()).toBe(403);
  const api = async (
    path: string,
    data?: unknown,
    status = 200,
    method = data ? "POST" : "GET",
  ) => {
    const result = await page.request.fetch("/api" + path, {
      method,
      data,
      headers: { origin: worker! },
    });
    expect(
      result.status(),
      path +
        " " +
        (result.status() === status ? "" : (await result.text()).slice(0, 180)),
    ).toBe(status);
    return status === 204 ? null : (await result.json()).data;
  };
  // 啟用時用缺少必要欄位的請求驗證 400，避免在權限測試中產生付費內容。
  const aiEnabled = process.env.FLASHMIND_TEST_OPENAI === "true";
  const azureEnabled = process.env.FLASHMIND_TEST_AZURE_TTS === "true";
  await api("/tts/synthesize", {}, azureEnabled ? 400 : 503);
  for (const path of [
    "/ai/generate-card-content",
    "/speaking/chat",
    "/topic-conversations/draft/hint",
    "/speaking/assistant/chat/stream",
  ]) {
    await api(path, {}, aiEnabled ? 400 : 503);
  }
  const key = randomUUID(),
    term = "walk-" + key.slice(0, 6);
  const deck = await api(
    "/decks",
    { name: "驗收-" + key, enableReverse: true },
    201,
  );
  const d = "/decks/" + deck.id;
  const cards = Array.from({ length: 150 }, (_, i) => ({
    front: "card-" + i,
    meanings: [{ zhMeaning: "字義".repeat(48) }],
  }));
  expect((await api(d + "/cards/import", { cards }, 201)).success).toBe(150);
  const queue = await api(d + "/study/cards");
  expect(queue.length).toBe(20);
  const cardId = queue[0].id;
  for (const direction of ["FORWARD", "REVERSE"])
    await api(d + "/study/review", { cardId, rating: "known", direction }, 201);
  expect((await api(d + "/study/summary")).todayStudied).toBe(2);
  expect((await api(d + "/export")).cards.length).toBe(150);
  await api(
    "/target-vocabulary/import",
    { words: [{ term, zhMeaning: "散步" }] },
    201,
  );
  const [word] = await api("/target-vocabulary?q=" + term);
  const draft = JSON.parse(
    readFileSync(
      resolve(__dirname, "../../../docs/cli/examples/review.valid.json"),
      "utf8",
    )
      .replaceAll("word-walk", word.id)
      .replaceAll("walk", term),
  );
  draft.practice.sourceRef.conversationId = key;
  // 每次以新的場次時間驗證最近一次練習，避免失敗重跑時和舊範例同一個時間。
  const endedAt = Date.now();
  draft.practice.startedAt = new Date(endedAt - 60000).toISOString();
  draft.practice.messages[0].createdAt = draft.practice.startedAt;
  draft.practice.messages[1].createdAt = new Date(endedAt - 1000).toISOString();
  draft.practice.endedAt = new Date(endedAt).toISOString();
  draft.target = { userId: user.userId, apiOrigin: worker };
  const review = await api("/speaking/reviews", draft, 201);
  expect((await api("/speaking/reviews", draft)).status).toBe("alreadySaved");
  const context = await api("/speaking/practice-context");
  expect(context.lastPractice.sessionId).toBe(review.sessionId);
  expect((await api("/target-vocabulary?q=" + term))[0].useCount).toBe(1);
  const auth = "/auth/cli/authorizations",
    verifier = key + key;
  const pair = await api(
    auth,
    { verifierHash: createHash("sha256").update(verifier).digest("hex") },
    201,
  );
  await api(auth + "/" + pair.authorizationId + "/approve", {
    pairingCode: pair.pairingCode,
    decision: "approve",
    expectedUserId: user.userId,
  });
  const exchange = await request.post(
    "/api" + auth + "/" + pair.authorizationId + "/exchange",
    { data: { verifier } },
  );
  expect(exchange.status()).toBe(200);
  expect((await request.get("/api/auth/me")).status()).toBe(200);
  const item = await api(
    "/collections",
    { kind: "sentence", text: "Sentence " + key, sourceCardIds: [cardId] },
    201,
  );
  expect(item.sourceCards[0].id).toBe(cardId);
  await api("/collections/" + item.id, undefined, 204, "DELETE");
  const topic = await api(
    "/topic-conversations",
    {
      title: "Conversation " + key,
      scenario: "Airport",
      openingMessage: "Hello",
    },
    201,
  );
  expect(topic.messages[0].content).toBe("Hello");
  await api("/topic-conversations/" + topic.id, undefined, 204, "DELETE");
  await api("/speaking/sessions/" + review.sessionId, undefined, 204, "DELETE");
  await api(d, undefined, 204, "DELETE");
});

test("已部署的 Google 登入按鈕使用本站回呼，且取消授權後不會登入", async ({
  page,
}) => {
  test.skip(
    !worker?.startsWith("https://"),
    "僅在已設定 Google OAuth 的遠端站台驗收",
  );
  await page.goto("/welcome");
  const [start] = await Promise.all([
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/auth/google" && r.status() === 302,
    ),
    page.getByRole("button", { name: "使用 Google 登入" }).click(),
  ]);
  const target = new URL(start.headers()["location"]);
  expect(target.hostname).toBe("accounts.google.com");
  const callback = target.searchParams.get("redirect_uri");
  expect(callback).toBe(worker + "/api/auth/google/callback");
  await page.waitForURL((url) => url.hostname === "accounts.google.com", {
    waitUntil: "domcontentloaded",
  });
  await expect(
    page.getByRole("textbox", {
      name: /Email or phone|電子郵件地址或電話號碼|電子郵件或電話/i,
    }),
  ).toBeVisible({
    timeout: 12000,
  });
  // 保留實際 Google 登入轉址，不輸入帳號。以站台發出的 state 模擬使用者取消。
  const state = target.searchParams.get("state");
  expect(!!state).toBe(true);
  await page.goto(
    callback + "?error=access_denied&state=" + encodeURIComponent(state!),
  );
  await expect(page.getByTestId("welcome-error")).toContainText(
    "已取消 Google 登入授權",
  );
  expect(
    (await page.context().cookies()).filter((cookie) =>
      ["session", "oauth_state"].includes(cookie.name),
    ),
  ).toHaveLength(0);
});

test("D1 就緒、拒絕註冊，未登入不可讀取私人資料或呼叫付費服務", async ({
  request,
}) => {
  const health = await request.get("/api/health");
  expect(health.status()).toBe(200);
  expect(await health.json()).toMatchObject({ data: { status: "ok" } });
  const register = await request.post("/api/auth/register", { data: {} });
  expect(register.status()).toBe(403);
  expect(await register.json()).toMatchObject({
    error: { code: "WHITELIST_DENIED" },
  });
  for (const path of [
    "/auth/me",
    "/decks",
    "/collections",
    "/speaking/sessions",
    "/speaking/practice-context",
    "/speaking/realtime",
    "/target-vocabulary",
    "/topic-conversations",
  ]) {
    const res = await request.get("/api" + path);
    expect(res.status(), path).toBe(401);
    expect(res.headers()["cache-control"]).toContain("no-store");
  }
  for (const path of [
    "/ai/generate-card-content",
    "/tts/word",
    "/tts/synthesize",
    "/speaking/chat/audio",
    "/collections/chat-sessions/test/messages/stream",
  ]) {
    const res = await request.post("/api" + path, { data: {} });
    expect(res.status(), path).toBe(401);
    expect(res.headers()["cache-control"]).toContain("no-store");
  }
});
