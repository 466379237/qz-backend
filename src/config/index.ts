import 'dotenv/config';

/**
 * 环境变量配置加载
 * 所有配置项统一从这里导出
 */

// 不安全的 JWT 占位符黑名单：包含代码默认值以及曾在 .env / .env.production 中
// 出现过的明文占位符，用于启动时 fail-fast 拦截，防止误用弱密钥上线。
const INSECURE_JWT_PLACEHOLDERS: readonly string[] = [
  'default-jwt-secret-change-in-production',
  'your-jwt-secret-key-change-in-production',
  'change-to-random-64-char-string',
];

// 数据库默认占位符（本地开发默认库，禁止用于生产启动）
const DEFAULT_DATABASE_URL = 'mysql://root:password@localhost:3306/stock_sms';

const jwtSecret = process.env.JWT_SECRET;
if (
  !jwtSecret ||
  jwtSecret.trim().length < 32 ||
  INSECURE_JWT_PLACEHOLDERS.includes(jwtSecret.trim())
) {
  throw new Error(
    '[FATAL] JWT_SECRET missing or insecure placeholder, refusing to start. Set a >=32-char random secret via environment.',
  );
}

const databaseUrl = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;
if (process.env.NODE_ENV !== 'development' && databaseUrl === DEFAULT_DATABASE_URL) {
  throw new Error(
    '[FATAL] DATABASE_URL still using default placeholder in non-development environment, refusing to start.',
  );
}

export const CONFIG = {
  // 服务配置
  port: parseInt(process.env.PORT || '6080', 10),
  nodeEnv: process.env.NODE_ENV || 'development',

  // 数据库配置
  databaseUrl,

  // Redis配置
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379/0',

  // JWT配置
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',

  // LLM API配置
  llmApiUrl: process.env.LLM_API_URL || 'https://api.deepseek.com/v1/chat/completions',
  llmApiKey: process.env.LLM_API_KEY || '',
  llmModel: process.env.LLM_MODEL || 'deepseek-chat',

  // CORS配置
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:6081',

  // 日志配置
  logLevel: process.env.LOG_LEVEL || 'debug',
  logDir: process.env.LOG_DIR || './logs',
} as const;
