import { ConfigService } from '@nestjs/config/dist/config.service';
import type { Bindings } from './http';

export function config(env: Bindings) {
  return new ConfigService({
    ...env,
    NODE_ENV: 'production',
    COLLECTION_CHAT_DEBUG_LOG_ENABLED: 'false',
  });
}
