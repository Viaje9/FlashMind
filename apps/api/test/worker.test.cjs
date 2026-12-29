// 使用專案 D1 migration 與 SQLite 真實限制，測試 Worker 的 HTTP 與資料庫邊界。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const yaml = require('yaml');
const app = require('../src/worker').default;
const origin = 'https://flashmind.example';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON;');
  for (const name of readdirSync('d1/migrations').sort())
    db.exec(readFileSync('d1/migrations/' + name, 'utf8'));
  function prepare(sql, values = []) {
    const stmt = db.prepare(sql);
    function run() {
      const results = stmt.all(...values);
      return {
        results,
        success: true,
        meta: { changes: db.prepare('SELECT changes() n').get().n },
      };
    }
    return {
      bind: (...args) => prepare(sql, args),
      first: async (column) => {
        const row = stmt.get(...values);
        return column ? (row?.[column] ?? null) : (row ?? null);
      },
      run: async () => run(),
      all: async () => run(),
      execute: run,
    };
  }
  const DB = {
    prepare,
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map((s) => s.execute());
        db.exec('COMMIT');
        return results;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
  for (const id of ['user-1', 'user-2']) {
    db.prepare('INSERT INTO User(id,email,updatedAt) VALUES (?,?,?)').run(
      id,
      id + '@example.com',
      new Date().toISOString(),
    );
    db.prepare(
      'INSERT INTO Session(id,token,userId,expiresAt) VALUES (?,?,?,?)',
    ).run(id, id, id, '2099-01-01T00:00:00.000Z');
  }
  const env = {
    DB,
    FRONTEND_URL: origin,
    WHITELIST_ENABLED: 'true',
    WHITELIST_USER_IDS: 'user-1,user-2',
    OPENAI_ENABLED: 'true',
    AZURE_SPEECH_ENABLED: 'true',
    GOOGLE_CLIENT_ID: 'test',
    GOOGLE_CLIENT_SECRET: 'test',
    OPENAI_API_KEY: 'test',
    AZURE_SPEECH_KEY: 'test',
  };
  const request = (method, path, body, user = 'user-1', headers = {}) =>
    app.request(
      origin + '/api' + path,
      {
        method,
        headers: {
          cookie: 'session=' + user,
          origin,
          'Content-Type': 'application/json',
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    );
  async function api(method, path, body, status = 200, user) {
    const res = await request(method, path, body, user);
    const result = res.status === 204 ? null : await res.json();
    assert.equal(
      res.status,
      status,
      method + ' ' + path + ' ' + JSON.stringify(result?.error),
    );
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return result;
  }
  return { db, api, request, env };
}

test('OpenAPI 所有路徑、收藏串流及口說 WebSocket 都有同方法的 handler', () => {
  const routes = app.routes.map(
    (r) => r.method + ' ' + r.path.replace(/:\w+/g, ':id'),
  );
  const expected = [
    'POST /api/collections/chat-sessions/:id/messages/stream',
    'GET /api/speaking/realtime',
  ];
  for (const path of ['api', 'speaking-history']) {
    const spec = yaml.parse(
      readFileSync('../../openapi/' + path + '.yaml', 'utf8'),
    );
    for (const [url, ops] of Object.entries(spec.paths))
      for (const [method, op] of Object.entries(ops))
        if (op.operationId)
          expected.push(
            method.toUpperCase() + ' /api' + url.replace(/\{\w+\}/g, ':id'),
          );
  }
  assert.deepEqual(
    expected.filter((route) => !routes.includes(route)),
    [],
  );
});

test('更新牌組、每日上限、批量匯入匯出、正反向排程、刪除及權限', async (t) => {
  const { api, db } = fixture(t);
  const { data: deck } = await api('POST', '/decks', { name: '旅遊' }, 201);
  const path = '/decks/' + deck.id;
  await api('PATCH', path, { name: 'test' }, 403, 'user-2');
  await api('PUT', path + '/daily-override', { newCards: 1 }, 422);
  assert.equal(
    (await api('PATCH', path, { enableReverse: true })).data.name,
    '旅遊',
  );
  assert.equal(
    (await api('PUT', path + '/daily-override', { newCards: 24 })).data
      .effectiveNewCards,
    24,
  );
  const cards = Array.from({ length: 140 }, (_, i) => ({
    front: 'word' + i,
    note: 'x'.repeat(150),
    meanings: [{ zhMeaning: '單字' + i, enExample: null }],
  }));
  assert.equal(
    (await api('POST', path + '/cards/import', { cards }, 201)).data.success,
    140,
  );
  const exported = (await api('GET', path + '/export')).data;
  assert.equal(exported.cards.length, 140);
  assert.equal(exported.cards[1].meanings[0].sortOrder, 0);
  const copy = (await api('POST', '/decks/import', exported, 201)).data;
  assert.equal(copy.name, '旅遊（匯入）');
  assert.equal(
    (await api('GET', '/decks/' + copy.id + '/cards')).data.length,
    280,
  );
  const study = path + '/study';
  const queue = (await api('GET', study + '/cards')).data;
  assert.equal(queue.length, 24);
  assert.equal(queue.filter((c) => c.direction === 'REVERSE').length, 12);
  const cardId = queue[0].id;
  await api(
    'POST',
    study + '/review',
    { cardId, rating: 'known' },
    403,
    'user-2',
  );
  await api('POST', study + '/review', { cardId, rating: 'x' }, 400);
  for (const direction of ['FORWARD', 'REVERSE']) {
    const review = (
      await api(
        'POST',
        study + '/review',
        {
          cardId,
          rating: 'known',
          direction,
        },
        201,
      )
    ).data;
    assert.notEqual(review.newState, 'NEW');
    assert.ok(Date.parse(review.nextDue));
  }
  const summary = (await api('GET', study + '/summary')).data;
  assert.equal(summary.todayStudied, 2);
  assert.equal(summary.newCount, 278);
  assert.equal(summary.dailyNewCards, 24);
  assert.equal(db.prepare('SELECT count(*) n FROM ReviewLog').get().n, 2);
  await api('DELETE', path, undefined, 403, 'user-2');
  await api('DELETE', path, undefined, 204);
  assert.equal(db.prepare('SELECT count(*) n FROM ReviewLog').get().n, 0);
});

test('目標單字、口說 Review 防重、加入牌組、刪除後禁止復原', async (t) => {
  const { api, db } = fixture(t);
  const word = { term: 'walk', zhMeaning: '散步' };
  const result = await api(
    'POST',
    '/target-vocabulary/import',
    { words: [word, { ...word, term: ' Walk ' }] },
    201,
  );
  assert.deepEqual(result.data, {
    total: 2,
    added: 1,
    alreadyInTargets: 1,
    alreadyInCards: 0,
  });
  const [target] = (await api('GET', '/target-vocabulary?status=UNSEEN&q=WaLk'))
    .data;
  const path = '/target-vocabulary/' + target.id;
  await api('POST', path + '/reject-use', {}, 422);
  const draft = JSON.parse(
    readFileSync(
      '../../docs/cli/examples/review.valid.json',
      'utf8',
    ).replaceAll('word-walk', target.id),
  );
  const reviews = '/speaking/reviews';
  assert.ok((await api('POST', reviews + '/validate', draft)).data.valid);
  await api('POST', reviews, draft, 422, 'user-2');
  const saved = (await api('POST', reviews, draft, 201)).data;
  assert.equal((await api('POST', reviews, draft)).data.status, 'alreadySaved');
  assert.equal(
    (await api('GET', '/speaking/practice-context')).data.targetVocabulary[0]
      .useCount,
    1,
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM SpeakingReviewEvent').get().n,
    1,
  );
  const { data: deck } = await api('POST', '/decks', { name: '旅遊' }, 201);
  const add = { ...word, deckId: deck.id };
  await api('POST', path + '/add-to-deck', add, 404, 'user-2');
  const added = (await api('POST', path + '/add-to-deck', add, 201)).data;
  assert.equal(added.status, 'ADDED');
  assert.equal(
    (await api('POST', path + '/add-to-deck', add, 201)).data.addedCardId,
    added.addedCardId,
  );
  assert.equal(
    (await api('GET', '/decks/' + deck.id + '/cards')).data.length,
    1,
  );
  const session = '/speaking/sessions/' + saved.sessionId;
  await api('GET', session, undefined, 404, 'user-2');
  assert.equal(
    (await api('GET', session)).data.review.summary,
    draft.result.summary,
  );
  await api('DELETE', session, undefined, 204);
  await api('POST', reviews, draft, 409);
});

test('App 口說同步、重試、分頁、版本衝突、舊紀錄搬移', async (t) => {
  const { api } = fixture(t);
  const path = '/speaking/sessions',
    expectedUserId = 'user-1';
  const draft =
    require('../../../docs/cli/examples/review.valid.json').practice;
  const create = {
    clientSessionId: 'practice-1',
    title: draft.title,
    startedAt: draft.startedAt,
    expectedUserId,
  };
  await api('POST', path, create, 403, 'user-2');
  const session = (await api('POST', path, create, 201)).data;
  assert.equal((await api('POST', path, create, 201)).data.id, session.id);
  const p = path + '/' + session.id + '/messages';
  const append = {
    expectedUserId,
    revision: 0,
    messages: draft.messages,
    endedAt: draft.endedAt,
  };
  for (let i = 0; i < 2; i++)
    assert.equal((await api('POST', p, append)).data.revision, 1);
  await api(
    'POST',
    p,
    { ...append, messages: [{ ...draft.messages[1], id: 'm3' }] },
    409,
  );
  const page = await api('GET', p + '?limit=1');
  assert.equal(page.data.length, 1);
  assert.ok(page.meta.hasMore);
  assert.equal(
    (await api('GET', p + '?cursor=' + page.meta.nextCursor)).data[0].id,
    'a1',
  );
  await api('GET', path + '?cursor=' + page.meta.nextCursor, undefined, 400);
  const legacy = {
    clientSessionId: 'old-1',
    title: draft.title,
    startedAt: draft.startedAt,
    endedAt: draft.endedAt,
    messages: draft.messages,
    summaries: [],
  };
  for (const status of ['imported', 'alreadyImported'])
    assert.equal(
      (
        await api('POST', '/speaking/history-migrations', {
          expectedUserId,
          sessions: [legacy],
        })
      ).data[0].status,
      status,
    );
  assert.equal((await api('GET', path)).data.length, 2);
});

test('收藏、關聯、聊天、主題建立和重播均隔離帳號', async (t) => {
  const { api } = fixture(t);
  const deck = (await api('POST', '/decks', { name: '旅遊' }, 201)).data;
  const card = (
    await api(
      'POST',
      '/decks/' + deck.id + '/cards',
      { front: 'go', meanings: [{ zhMeaning: '去' }] },
      201,
    )
  ).data;
  const entry = {
    kind: 'sentence',
    text: 'I go home.',
    sourceCardIds: [card.id],
    relatedCandidates: [
      { kind: 'phrase', text: 'go home', type: 'sentence_has_phrase' },
    ],
  };
  await api('POST', '/collections', entry, 403, 'user-2');
  const saved = (await api('POST', '/collections', entry, 201)).data;
  assert.equal(saved.sourceCards[0].meaning, '去');
  assert.equal(
    (await api('POST', '/collections', entry, 201)).data.id,
    saved.id,
  );
  const child = (await api('GET', '/collections/' + saved.breakdownItems[0].id))
    .data;
  assert.equal(child.relatedSentences[0].id, saved.id);
  assert.equal(
    (await api('GET', '/collections?kind=sentence&q=HOME')).data.length,
    1,
  );
  const list = await api('GET', '/collections?limit=1');
  assert.ok(list.meta.nextCursor);
  assert.equal(
    (
      await api(
        'GET',
        '/collections?cursor=' + encodeURIComponent(list.meta.nextCursor),
      )
    ).data.length,
    1,
  );
  await api(
    'PATCH',
    '/collections/' + saved.id,
    { text: 'Changed' },
    404,
    'user-2',
  );
  await api('DELETE', '/collections/' + saved.id, undefined, 204);
  const session = (await api('POST', '/collections/chat-sessions', {}, 201))
    .data;
  assert.deepEqual(
    (await api('GET', '/collections/chat-sessions/' + session.id + '/messages'))
      .data,
    [],
  );
  const p = '/topic-conversations';
  const topic = {
    title: 'Airport',
    scenario: 'Checking in',
    openingMessage: 'Hello!',
  };
  const conversation = (await api('POST', p, topic, 201)).data;
  await api('POST', p, topic, 409);
  assert.equal(conversation.messages[0].role, 'assistant');
  await api('GET', p + '/' + conversation.id, undefined, 404, 'user-2');
  const replay = (
    await api('POST', p + '/' + conversation.id + '/replay', {}, 201)
  ).data;
  assert.notEqual(replay.id, conversation.id);
  assert.equal((await api('GET', p)).data.length, 2);
  await api('DELETE', p + '/' + conversation.id, undefined, 204);
});

test('CLI 單次授權、來源、兌換、登入 Cookie', async (t) => {
  const { api, request } = fixture(t);
  const verifier = 'a'.repeat(64);
  const p = '/auth/cli/authorizations';
  const auth = (
    await api(
      'POST',
      p,
      { verifierHash: createHash('sha256').update(verifier).digest('hex') },
      201,
    )
  ).data;
  const path = p + '/' + auth.authorizationId;
  assert.equal(
    (await api('POST', path + '/exchange', { verifier })).data.status,
    'pending',
  );
  const approve = {
    pairingCode: auth.pairingCode,
    decision: 'approve',
    expectedUserId: 'user-1',
  };
  assert.equal(
    (
      await request('POST', path + '/approve', approve, 'user-1', {
        origin: 'https://other.example',
      })
    ).status,
    403,
  );
  await api('POST', path + '/approve', approve);
  const response = await request('POST', path + '/exchange', { verifier });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /HttpOnly/);
  await api('POST', path + '/exchange', { verifier }, 409);
});

test('封閉站台禁止註冊、既存非白名單 Cookie、Google 偽造 state 及陌生身分', async (t) => {
  const { db, api, request, env } = fixture(t);
  env.WHITELIST_ENABLED = 'true';
  env.WHITELIST_USER_IDS = 'user-1';
  await api('POST', '/auth/register', {}, 403);
  for (const path of [
    '/auth/me',
    '/decks',
    '/speaking/realtime',
    '/speaking/practice-context',
  ])
    await api('GET', path, undefined, 403, 'user-2');
  const start = await request('GET', '/auth/google?rememberMe=true');
  assert.equal(start.status, 302);
  const state = new URL(start.headers.get('location')).searchParams.get(
    'state',
  );
  const cookie = start.headers.get('set-cookie').split(';')[0];
  assert.match(start.headers.get('set-cookie'), /SameSite=Lax/i);
  const callback = async (value) =>
    request(
      'GET',
      '/auth/google/callback?code=fake&state=' + value,
      undefined,
      '',
      { cookie },
    );
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('不應發出請求');
  });
  assert.match((await callback('invalid')).headers.get('location'), /error=/);
  let sub = 'other';
  globalThis.fetch.mock.mockImplementation(async (url) =>
    Response.json(
      String(url).includes('userinfo')
        ? { sub, email: 'user-1@example.com', email_verified: true }
        : { access_token: 'fake' },
    ),
  );
  assert.match((await callback(state)).headers.get('location'), /error=/);
  assert.equal(db.prepare('SELECT count(*) n FROM User').get().n, 2);
  db.prepare(
    "INSERT INTO OAuthAccount(id,userId,provider,providerId,updatedAt) VALUES ('oauth','user-1','GOOGLE','original',?)",
  ).run(new Date().toISOString());
  sub = 'original';
  const ok = await callback(state);
  assert.equal(ok.status, 302);
  assert.equal(new URL(ok.headers.get('location'), origin).pathname, '/');
  assert.ok(
    ok.headers
      .getSetCookie()
      .some((c) => c.startsWith('session=') && /Max-Age=2592000/.test(c)),
  );
  assert.equal(db.prepare('SELECT count(*) n FROM Session').get().n, 3);
});

test('語音、翻譯、音訊與 AI 卡片使用原本回應格式，串流可逐段讀取', async (t) => {
  const { api, request, env } = fixture(t);
  let answer = '你好';
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (
      String(url).includes('translate_tts') ||
      String(url).includes('microsoft.com') ||
      String(url).includes('/audio/speech')
    )
      return new Response(new Uint8Array([1, 2, 3]));
    const data = JSON.parse(init.body);
    if (data.stream) {
      const events = [
        { type: 'response.output_text.delta', delta: 'Hi' },
        { type: 'response.completed', response: { output_text: 'Hi' } },
      ];
      return new Response(
        events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
      );
    }
    if (data.modalities)
      return Response.json({
        choices: [
          { message: { audio: { transcript: 'hello', data: 'AQID' } } },
        ],
      });
    return Response.json({ choices: [{ message: { content: answer } }] });
  });
  const tts = await request('POST', '/tts/word', { text: 'English' });
  assert.equal(tts.status, 201);
  assert.equal(tts.headers.get('content-type'), 'audio/mpeg');
  assert.equal((await tts.arrayBuffer()).byteLength, 3);
  assert.equal(
    (await request('POST', '/tts/synthesize', { text: 'test' })).status,
    201,
  );
  await api('POST', '/speaking/translate', { text: '' }, 400);
  assert.equal(
    (await api('POST', '/speaking/translate', { text: 'hello' }, 201)).data
      .translatedText,
    answer,
  );
  assert.equal(
    (await api('POST', '/speaking/chat', { message: 'hello' }, 201)).data.reply,
    answer,
  );
  assert.equal(
    (await api('POST', '/speaking/voice-preview', { voice: 'marin' }, 201)).data
      .audioBase64,
    'AQID',
  );
  const form = new FormData();
  form.set(
    'audioFile',
    new File(['sample'], 'sample.wav', { type: 'audio/wav' }),
  );
  form.set('history', '[]');
  const audio = await app.request(
    origin + '/api/speaking/chat/audio',
    { method: 'POST', headers: { cookie: 'session=user-1' }, body: form },
    env,
  );
  assert.equal(audio.status, 201);
  assert.equal((await audio.json()).data.transcript, 'hello');
  const response = await request('POST', '/speaking/assistant/chat/stream', {
    message: 'Hi',
  });
  assert.match(response.headers.get('content-type'), /event-stream/);
  assert.match(
    await response.text(),
    /event: assistant_delta[\s\S]*event: result[\s\S]*event: done/,
  );
  answer = JSON.stringify({
    meanings: [{ zhMeaning: '你好', enExample: 'Hello', zhExample: '你好' }],
  });
  assert.equal(
    (await api('POST', '/ai/generate-card-content', { text: 'hello' }, 201))
      .data.meanings[0].zhMeaning,
    '你好',
  );
  await api('GET', '/speaking/realtime', undefined, 400);
  assert.equal(
    (
      await request('GET', '/speaking/realtime', undefined, 'user-1', {
        origin: 'https://untrusted.example',
        upgrade: 'websocket',
      })
    ).status,
    403,
  );
});

test('付費憑證停用時，匿名使用者先驗證，已登入者收到 503 且不外送資料', async (t) => {
  const { api, env, request } = fixture(t);
  env.OPENAI_ENABLED = 'false';
  env.AZURE_SPEECH_ENABLED = 'false';
  const upstream = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('不可外送');
  });
  for (const path of [
    '/tts/synthesize',
    '/ai/generate-card-content',
    '/speaking/chat',
    '/speaking/voice-preview',
    '/speaking/summarize',
    '/speaking/assistant/chat/stream',
    '/topic-conversations/draft',
    '/topic-conversations/key/messages',
    '/collections/chat-sessions/id/messages/stream',
    '/decks/id/study/cards/id/related-example',
  ]) {
    await api('POST', path, {}, 401, '');
    await api('POST', path, {}, 503);
  }
  assert.equal(
    (
      await request('GET', '/speaking/realtime', undefined, 'user-1', {
        upgrade: 'websocket',
      })
    ).status,
    503,
  );
  await api('GET', '/speaking/sessions');
  await api('GET', '/target-vocabulary');
  assert.equal(upstream.mock.callCount(), 0);
});

test('口說助理以登入者的卡片、正反向進度及目標字為準', async (t) => {
  const { api, env } = fixture(t);
  const { D1SpeakingLookup } = require('../src/worker/media');
  const lookup = new D1SpeakingLookup(env.DB);
  const { data: deck } = await api('POST', '/decks', { name: '筆記' }, 201);
  await api(
    'POST',
    '/decks/' + deck.id + '/cards',
    {
      front: 'Hello',
      meanings: [{ zhMeaning: '你好', enExample: 'Hello there.' }],
    },
    201,
  );
  const cards = await lookup.cards('user-1', '你好', 5);
  assert.equal(cards[0].deck.name, '筆記');
  assert.equal(cards[0].meanings[0].enExample, 'Hello there.');
  assert.equal((await lookup.cards('user-1', 'hello'))[0].reverseState, 'NEW');
  assert.equal((await lookup.cards('user-1', 'hell')).length, 0);
  assert.equal((await lookup.cards('user-2', 'hello', 3)).length, 0);
  assert.equal((await lookup.listReviewCandidates('user-2')).length, 0);
});

test('Realtime 與 Live 只允許既有音訊操作，回填歷史並支援記憶事件', async (t) => {
  const { attachRealtime } = require('../src/worker/realtime');
  const { env } = fixture(t);
  class Socket extends EventTarget {
    readyState = 1;
    sent = [];
    accept() {}
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    receive(event) {
      this.dispatchEvent(
        new MessageEvent('message', { data: JSON.stringify(event) }),
      );
    }
    close() {
      this.readyState = 3;
    }
  }
  for (const live of [false, true]) {
    const client = new Socket(),
      server = new Socket();
    const connect = async (url) => {
      assert.equal(url.includes('/live/sessions'), live);
      return { webSocket: server };
    };
    attachRealtime(client, env, connect);
    client.receive({
      type: 'session.configure',
      voice: 'marin',
      interactionMode: live ? 'GPT_LIVE' : 'FULL_DUPLEX',
      autoMemoryEnabled: true,
      history: [{ role: 'user', text: 'hey' }],
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      server.sent[0].type,
      live ? 'session.start' : 'session.update',
    );
    server.receive({ type: live ? 'session.started' : 'session.updated' });
    assert.equal(client.sent[0].type, 'flashmind.session.ready');
    if (!live) assert.equal(server.sent.at(-1).item.content[0].text, 'hey');
    client.receive({ type: 'input_audio_buffer.append', audio: 'AQID' });
    assert.equal(
      server.sent.at(-1).type,
      live ? 'session.input_audio.append' : 'input_audio_buffer.append',
    );
    client.receive({ type: 'session.update', session: { model: 'custom' } });
    assert.ok(!server.sent.some((e) => e.session?.model === 'custom'));
    if (!live) {
      client.receive({ type: 'input_audio_buffer.commit' });
      assert.equal(server.sent.at(-1).type, 'response.create');
      server.receive({
        type: 'response.done',
        response: {
          output: [
            {
              type: 'function_call',
              name: 'update_memory',
              call_id: 'id',
              arguments: '{"memory":"test"}',
            },
          ],
        },
      });
      assert.equal(client.sent.at(-1).type, 'flashmind.memory.updated');
    }
    client.dispatchEvent(new Event('close'));
    assert.equal(server.readyState, 3);
  }
});

test('設定缺漏不得開放註冊、繞過白名單或自動啟用付費 API', async (t) => {
  const { env, api } = fixture(t);
  delete env.WHITELIST_ENABLED;
  delete env.WHITELIST_USER_IDS;
  await api('POST', '/auth/register', {}, 403);
  await api('GET', '/auth/me', undefined, 403);
  env.WHITELIST_USER_IDS = 'user-1';
  await api('GET', '/decks', undefined, 403, 'user-2');
  delete env.OPENAI_ENABLED;
  delete env.AZURE_SPEECH_ENABLED;
  await api('POST', '/ai/generate-card-content', {}, 503);
  await api('POST', '/tts/synthesize', {}, 503);
});

test('沿用舊版卡片 DTO，長筆記可新增及編輯，保留換行和空白', async (t) => {
  const { api } = fixture(t);
  const deck = (await api('POST', '/decks', { name: '長筆記' }, 201)).data;
  const path = '/decks/' + deck.id + '/cards';
  const note = ' 段落\n'.repeat(2500);
  const { data: card } = await api(
    'POST',
    path,
    {
      front: 'long',
      meanings: [{ zhMeaning: '長' }],
      note,
    },
    201,
  );
  assert.equal(card.note, note);
  const updated = await api('PATCH', path + '/' + card.id, {
    note: note + '末段',
  });
  assert.equal(updated.data.note, note + '末段');
  assert.equal(
    (await api('GET', path + '/' + card.id)).data.note,
    note + '末段',
  );
});

test('保留舊版每日上限、牌組權限、目標單字與收藏錯誤提示', async (t) => {
  const { api } = fixture(t);
  const deck = (
    await api(
      'POST',
      '/decks',
      { name: '上限', dailyNewCards: 15, dailyReviewCards: 40 },
      201,
    )
  ).data;
  const path = '/decks/' + deck.id;
  const message = async (...args) => (await api(...args)).error.message;
  assert.equal(
    await message('PATCH', path, {}, 403, 'user-2'),
    '無權限修改此牌組',
  );
  assert.equal(
    await message('DELETE', path, undefined, 403, 'user-2'),
    '無權限刪除此牌組',
  );
  assert.equal(
    await message('PUT', path + '/daily-override', { newCards: 5 }, 422),
    '覆寫值必須大於或等於預設值（每日新卡上限：15）',
  );
  assert.equal(
    await message('PUT', path + '/daily-override', { reviewCards: 20 }, 422),
    '覆寫值必須大於或等於預設值（每日複習上限：40）',
  );
  const word = { term: 'walk', zhMeaning: '散步' };
  await api('POST', '/target-vocabulary/import', { words: [word] }, 201);
  const v =
    '/target-vocabulary/' + (await api('GET', '/target-vocabulary')).data[0].id;
  assert.equal(
    await message('POST', v + '/reject-use', {}, 422),
    '只能撤銷尚未加入牌組的已使用單字',
  );
  assert.equal(
    await message(
      'POST',
      v + '/add-to-deck',
      { ...word, deckId: deck.id },
      422,
    ),
    '目標單字需先在 Speaking 實際使用後才能加入牌組',
  );
  assert.equal(
    await message(
      'GET',
      '/collections/chat-sessions/missing/messages',
      undefined,
      404,
    ),
    '找不到聊天 session',
  );
});

test('保留製卡和口說模型，gpt-5.5 使用服務端預設溫度', async (t) => {
  const { env, request } = fixture(t);
  const { config } = require('../src/worker/config');
  env.OPENAI_SPEAKING_AUDIO_MODEL = 'configured-audio';
  assert.equal(
    config(env).get('OPENAI_SPEAKING_AUDIO_MODEL'),
    'configured-audio',
  );
  let params;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    params = JSON.parse(init.body);
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              meanings: [
                { zhMeaning: '你好', enExample: 'Hello', zhExample: '你好' },
              ],
            }),
          },
        },
      ],
    });
  });
  assert.equal(
    (await request('POST', '/ai/generate-card-content', { text: 'Hello' }))
      .status,
    201,
  );
  assert.equal(params.model, 'gpt-5.5');
  assert.equal(params.temperature, undefined);
  assert.equal(params.reasoning_effort, 'low');
  env.COLLECTION_CODEX_MODEL = 'configured-text';
  await request('POST', '/ai/generate-card-content', { text: 'Hello' });
  assert.equal(params.model, 'configured-text');
  assert.equal(params.temperature, 0.7);
});
test('主題與收藏串流可解析包含巢狀快取統計的完成事件', () => {
  const { protocol } = require('@openai/agents');
  const usage = {
    inputTokens: 10,
    outputTokens: 2,
    totalTokens: 12,
    inputTokensDetails: {
      cached_tokens: 0,
      cache_write_tokens_details: { ephemeral_5m_input_tokens: 0 },
    },
  };
  const result = protocol.StreamEventResponseCompleted.safeParse({
    type: 'response_done',
    response: {
      id: 'resp_test',
      output: [],
      usage: { ...usage, requestUsageEntries: [usage] },
    },
  });
  assert.equal(result.success, true);
});
test('原站口說錄音保留提示、清理歷史文字，格式錯誤時回傳原本原因', async (t) => {
  const { env } = fixture(t);
  const {
    SpeakingService,
  } = require('../src/modules/speaking/speaking.service');
  const send = async (history) => {
    const form = new FormData();
    form.set(
      'audioFile',
      new File(['test'], 'test.wav', { type: 'audio/wav' }),
    );
    form.set('history', history);
    form.set('memory', '  at home  ');
    form.set('voice', 'marin');
    return app.request(
      origin + '/api/speaking/chat/audio',
      { method: 'POST', headers: { cookie: 'session=user-1' }, body: form },
      env,
    );
  };
  let received;
  t.mock.method(
    SpeakingService.prototype,
    'createAudioReply',
    async (input) => {
      received = input;
      return { transcript: 'test' };
    },
  );
  assert.equal(
    (await send('[{"role":"user","id":"omit","text":"  hello "}]')).status,
    201,
  );
  assert.deepEqual(received.history, [
    { role: 'user', text: 'hello', audioBase64: undefined },
  ]);
  assert.equal(received.memory, '  at home  ');
  for (const [invalid, reason] of [
    ['{', 'history 格式錯誤，需為 JSON 字串'],
    ['{}', 'history 必須為陣列'],
    ['[{"role":"system"}]', 'history.role 必須為 user 或 assistant'],
    ['[{"role":"user"}]', 'history 項目至少要有 text 或 audioBase64'],
  ]) {
    const res = await send(invalid);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.message, reason);
  }
});

test('主題與收藏串流依原流程保留送出的訊息，失敗不寫入助理回覆', async (t) => {
  const { api, request } = fixture(t);
  const { BadRequestException } = require('@nestjs/common');
  const {
    OpenAiTopicConversationAiProvider: Topics,
  } = require('../src/modules/topic-conversation/openai-topic-conversation-ai.provider');
  const {
    AgentsCollectionAiProvider: Collections,
  } = require('../src/modules/collection/agents-collection-ai.provider');
  const draft = {
    title: '  Test  ',
    scenario: '  Station  ',
    openingMessage: '  Welcome! ',
  };
  let hint;
  t.mock.method(Topics.prototype, 'generateHint', async (input) => {
    hint = input;
    return { suggestions: [' OK ', 'OK', 'Good'] };
  });
  const suggestions = await api(
    'POST',
    '/topic-conversations/draft/hint',
    draft,
    201,
  );
  assert.deepEqual(suggestions.data.suggestions, ['OK', 'Good']);
  assert.deepEqual(hint, {
    topic: { title: 'Test', scenario: 'Station' },
    history: [{ role: 'assistant', content: 'Welcome!' }],
  });
  const topic =
    '/topic-conversations/' +
    (await api('POST', '/topic-conversations', draft, 201)).data.id;
  const chat =
    '/collections/chat-sessions/' +
    (await api('POST', '/collections/chat-sessions', {}, 201)).data.id;
  const fail = async () => {
    throw new BadRequestException('回覆失敗');
  };
  t.mock.method(Topics.prototype, 'continueConversation', fail);
  t.mock.method(Collections.prototype, 'runChat', fail);
  for (const path of [topic, chat]) {
    const res = await request('POST', path + '/messages/stream', {
      message: 'Hello!',
    });
    assert.equal(res.status, 201);
    const text = await res.text();
    assert.match(text, /event: error[\s\S]*回覆失敗/);
    assert.doesNotMatch(text, /event: result/);
    const messages =
      path === topic
        ? (await api('GET', topic)).data.messages
        : (await api('GET', chat + '/messages')).data;
    assert.equal(messages.at(-1).content, 'Hello!');
    assert.equal(messages.at(-1).role, 'user');
  }
});
