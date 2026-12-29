// 僅在乾淨的 checkout 產生正式站設定。Cloudflare API token 只供部署步驟使用。
import { readFileSync, writeFileSync } from 'node:fs';

function setting(key, pattern) {
  const value = process.env[key];
  if (!value || !pattern.test(value)) {
    throw new Error(`缺少或無效的部署設定 ${key}`);
  }
  return value;
}

const account = setting('CLOUDFLARE_ACCOUNT_ID', /^[a-f0-9]{32}$/);
const db = setting(
  'CLOUDFLARE_D1_ID',
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/,
);
const subdomain = setting(
  'CLOUDFLARE_SUBDOMAIN',
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
);
const template = new URL('../wrangler.example.jsonc', import.meta.url);
const config = readFileSync(template, 'utf8')
  .replace('YOUR_CLOUDFLARE_ACCOUNT_ID', account)
  .replace('YOUR_PRODUCTION_D1_ID', db)
  .replace('YOUR-SUBDOMAIN', subdomain);

if (
  /YOUR[_-]/.test(config) ||
  !config.includes(`https://flashmind.${subdomain}.workers.dev`)
) {
  throw new Error('請先核對正式站設定範本');
}
writeFileSync(new URL('../wrangler.jsonc', import.meta.url), config, {
  flag: 'wx',
  mode: 0o600,
});
