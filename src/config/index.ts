import 'dotenv/config';

/**
 * 环境变量配置加载
 * 所有配置项统一从这里导出
 */
export const CONFIG = {
  // 服务配置
  port: parseInt(process.env.PORT || '3000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',

  // 数据库配置
  databaseUrl: process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms',

  // Redis配置
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379/0',

  // JWT配置
  jwtSecret: process.env.JWT_SECRET || 'default-jwt-secret-change-in-production',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',

  // LLM API配置
  llmApiUrl: process.env.LLM_API_URL || 'https://api.deepseek.com/v1/chat/completions',
  llmApiKey: process.env.LLM_API_KEY || '',
  llmModel: process.env.LLM_MODEL || 'deepseek-chat',

  // CORS配置
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',

  // 日志配置
  logLevel: process.env.LOG_LEVEL || 'debug',
  logDir: process.env.LOG_DIR || './logs',
} as const;
