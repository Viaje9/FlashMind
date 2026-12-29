import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type {
  CliAuthorizationApprove,
  CliAuthorizationCreate,
  CliAuthorizationExchange,
} from '@flashmind/shared';
import { ApiError } from './errors';
import { contract, expectedAccount } from './contract';
import {
  cookieOptions,
  origin,
  type App,
  type Bindings,
  type Ctx,
} from './http';
import { Sql, id, now } from './sql';
import { AuthService } from './auth.service';
import { D1AuthStore } from './auth.store';

export function allow(env: Bindings, userId: string) {
  if (
    env.WHITELIST_ENABLED !== 'false' &&
    !env.WHITELIST_USER_IDS?.split(',').some((v) => v.trim() === userId)
  ) {
    throw new ApiError('WHITELIST_DENIED', '目前僅開放受邀使用者使用', 403);
  }
}
function same(left: string, right: string) {
  const a = Buffer.from(left),
    b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
const unavailable = () =>
  new ApiError('CONFIG_ERROR', 'Google 登入尚未設定', 503);
const day = 86400;
function redirectUri(c: Ctx) {
  return origin(c) + '/api/auth/google/callback';
}
export function publicIdentity(app: App) {
  app.get('/api/auth/google', (c) => {
    if (!c.env.GOOGLE_CLIENT_ID || !c.env.GOOGLE_CLIENT_SECRET)
      throw unavailable();
    const state = Buffer.from(randomBytes(32)).toString('hex');
    // 回呼來自 Google，僅此短效 Cookie 使用 Lax。登入 Cookie 維持 Strict。
    setCookie(
      c,
      'oauth_state',
      state + (c.req.query('rememberMe') === 'true' ? '.1' : '.0'),
      {
        ...cookieOptions(c.req.url, 600),
        path: '/api/auth/google/callback',
        sameSite: 'Lax',
      },
    );
    const params = new URLSearchParams({
      client_id: c.env.GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri(c),
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
    });
    return c.redirect(
      'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString(),
    );
  });
  app.get('/api/auth/google/callback', async (c) => {
    const { GOOGLE_CLIENT_ID: client_id, GOOGLE_CLIENT_SECRET: client_secret } =
      c.env;
    if (!client_id || !client_secret) throw unavailable();
    const [nonce, remember] = getCookie(c, 'oauth_state')?.split('.') ?? [];
    deleteCookie(c, 'oauth_state', { path: '/api/auth/google/callback' });
    const { state, code, error } = c.req.query();
    const fail = (reason = 'google_failed') =>
      c.redirect('/welcome?error=' + reason);
    if (!nonce || !state || !same(state, nonce)) return fail();
    if (error || !code) return fail('access_denied');
    const exchange = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id,
        client_secret,
        code,
        redirect_uri: redirectUri(c),
        grant_type: 'authorization_code',
      }),
    });
    if (!exchange.ok) return fail();
    const { access_token } = (await exchange.json()) as {
      access_token?: string;
    };
    if (!access_token) return fail();
    const info = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: 'Bearer ' + access_token },
    });
    if (!info.ok) return fail();
    const user = (await info.json()) as {
      sub?: string;
      email_verified?: boolean;
    };
    if (!user.sub || user.email_verified !== true) return fail();
    // 僅採用既有 Google 主體綁定，不以 email 自動連結、建立新帳號或儲存 Google 權杖。
    const match = await new Sql(c.env.DB).first<{ userId: string }>(
      "SELECT userId FROM OAuthAccount WHERE provider='GOOGLE' AND providerId=?",
      user.sub,
    );
    if (!match) return fail('whitelist_denied');
    try {
      allow(c.env, match.userId);
    } catch {
      return fail('whitelist_denied');
    }
    const store = new D1AuthStore(c.env.DB);
    const session = await new AuthService(store).issueSession(
      match.userId,
      remember === '1',
    );
    await store.updateLastLogin(match.userId, now());
    setCookie(
      c,
      'session',
      session.token,
      cookieOptions(c.req.url, remember === '1' ? 30 * day : day),
    );
    return c.redirect('/');
  });

  app.post('/api/auth/cli/authorizations', async (c) => {
    const { verifierHash } = await contract<CliAuthorizationCreate>(
      c,
      'CliAuthorizationCreate',
    );
    const authorizationId = id(),
      pairingCode = Buffer.from(randomBytes(5)).toString('hex').toUpperCase();
    const expiresAt = new Date(Date.now() + 300000).toISOString();
    const sql = new Sql(c.env.DB);
    await sql.db.batch([
      sql.query('DELETE FROM CliLoginAuthorization WHERE expiresAt<=?', now()),
      sql.insert('CliLoginAuthorization', {
        id: authorizationId,
        verifierHash,
        pairingCode,
        expiresAt,
        createdAt: now(),
      }),
    ]);
    return c.json(
      {
        data: {
          authorizationId,
          pairingCode,
          verificationUrl:
            origin(c) + '/cli-login?authorization=' + authorizationId,
          expiresAt,
          pollIntervalMs: 1500,
        },
      },
      201,
    );
  });
  app.post('/api/auth/cli/authorizations/:id/exchange', async (c) => {
    const { verifier } = await contract<CliAuthorizationExchange>(
      c,
      'CliAuthorizationExchange',
    );
    const sql = new Sql(c.env.DB),
      key = c.req.param('id');
    const row = await sql.first<Authorization & { email: string | null }>(
      `SELECT a.*,u.email FROM CliLoginAuthorization a LEFT JOIN User u ON u.id=a.userId WHERE a.id=?`,
      key,
    );
    if (
      !row ||
      !same(
        createHash('sha256').update(verifier).digest('hex'),
        row.verifierHash,
      )
    )
      throw missing();
    checkExpiry(row);
    if (row.consumedAt) throw consumed('授權已兌換，請重新登入');
    const { status, expiresAt, userId, email } = row;
    if (userId) allow(c.env, userId);
    if (status !== 'approved' || !userId)
      return c.json({ data: { status, expiresAt, userId, email } });
    const token = Buffer.from(randomBytes(32)).toString('hex'),
      expires = new Date(Date.now() + 30 * day * 1000).toISOString(),
      at = now();
    const [changed, created] = await sql.db.batch([
      sql.query(
        "UPDATE CliLoginAuthorization SET consumedAt=? WHERE id=? AND status='approved' AND consumedAt IS NULL AND expiresAt>?",
        at,
        key,
        at,
      ),
      sql.query(
        "INSERT INTO Session(id,userId,token,expiresAt,userAgent,createdAt) SELECT ?,?,?,?,'FlashMind CLI',? WHERE changes()=1",
        id(),
        userId,
        token,
        expires,
        at,
      ),
    ]);
    if (!changed.meta.changes || !created.meta.changes)
      throw consumed('授權已兌換或過期，請重新登入');
    setCookie(c, 'session', token, cookieOptions(c.req.url, 30 * day));
    return c.json({ data: { status, expiresAt: expires, userId, email } });
  });
}

type Authorization = {
  status: string;
  userId: string | null;
  expiresAt: string;
  consumedAt: string | null;
  pairingCode: string;
  verifierHash: string;
};
const consumed = (message = '此授權已被處理') =>
  new ApiError('CLI_AUTH_CONSUMED', message, 409);
const missing = () =>
  new ApiError('CLI_AUTH_NOT_FOUND', '找不到有效的登入授權', 404);
function checkExpiry(row: Authorization) {
  if (row.expiresAt <= now())
    throw new ApiError('CLI_AUTH_EXPIRED', '登入授權已過期', 410);
}
export function cliApproval(app: App) {
  app.post('/api/auth/cli/authorizations/:id/approve', async (c) => {
    const userId = c.get('user').id;
    const dto = await contract<CliAuthorizationApprove>(
      c,
      'CliAuthorizationApprove',
    );
    expectedAccount(dto.expectedUserId, userId);
    if (c.req.header('origin') !== origin(c))
      throw new ApiError(
        'CLI_ORIGIN_DENIED',
        '授權必須由可信任的 App 頁面確認',
        403,
      );
    const sql = new Sql(c.env.DB),
      key = c.req.param('id');
    const row = await sql.first<Authorization>(
      'SELECT * FROM CliLoginAuthorization WHERE id=?',
      key,
    );
    if (!row) throw new ApiError('CLI_AUTH_NOT_FOUND', '找不到登入授權', 404);
    checkExpiry(row);
    if (!same(row.pairingCode, dto.pairingCode.toUpperCase()))
      throw new ApiError(
        'CLI_PAIRING_MISMATCH',
        '配對碼不符，請核對終端機顯示的代碼',
        403,
      );
    const status = dto.decision === 'approve' ? 'approved' : 'denied';
    const change = await sql
      .query(
        "UPDATE CliLoginAuthorization SET userId=?,status=? WHERE id=? AND status='pending' AND consumedAt IS NULL AND expiresAt>?",
        userId,
        status,
        key,
        now(),
      )
      .run();
    if (!change.meta.changes) throw consumed();
    return c.json({
      data: { status, userId, email: null, expiresAt: row.expiresAt },
    });
  });
}
