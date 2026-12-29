// 僅產生給 wrangler dev --local 使用的測試資料與白名單，禁止匯入遠端。
const { readFileSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');
const bcrypt = require('bcryptjs');
const { speakingCliTestUser, speakingCliOtherUser, speakingCliDeniedUser } =
  JSON.parse(
    readFileSync(
      resolve(__dirname, '../../../e2e/.auth/test-accounts.json'),
      'utf8',
    ),
  );
const dir = process.argv[2];
if (!dir) throw new Error('請提供獨立的本機暫存目錄');
const value = (v) => "'" + v.replaceAll("'", "''") + "'";
const sql = [
  speakingCliTestUser,
  speakingCliOtherUser,
  speakingCliDeniedUser,
].map((u) => {
  const values = [
    u.userId,
    u.email.toLowerCase(),
    bcrypt.hashSync(u.password, 10),
    new Date().toISOString(),
  ]
    .map(value)
    .join(',');
  return `INSERT INTO User(id,email,passwordHash,updatedAt) VALUES(${values}) ON CONFLICT(id) DO UPDATE SET passwordHash=excluded.passwordHash;`;
});
writeFileSync(resolve(dir, 'seed.sql'), sql.join('\n'), { mode: 0o600 });
writeFileSync(
  resolve(dir, '.dev.vars'),
  `WHITELIST_USER_IDS="${speakingCliTestUser.userId},${speakingCliOtherUser.userId}"\n`,
  { mode: 0o600 },
);
