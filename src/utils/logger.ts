import winston from 'winston';
import { CONFIG } from '../config/index.js';

/**
 * Winston 日志工具
 * 控制台 + 文件日志
 */
const logDir = CONFIG.logDir;

export const logger = winston.createLogger({
  level: CONFIG.logLevel,
  format: winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.errors({ stack: true }),
    winston.format.printf(({ timestamp, level, message, stack }) => {
      return `${timestamp} [${level.toUpperCase()}] ${message}${stack ? '\n' + stack : ''}`;
    })
  ),
  transports: [
    // 控制台输出
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.printf(({ timestamp, level, message, stack }) => {
          return `${timestamp} [${level}] ${message}${stack ? '\n' + stack : ''}`;
        })
      ),
    }),
    // 文件输出 - 错误日志
    new winston.transports.File({
      filename: `${logDir}/error.log`,
      level: 'error',
      maxsize: 10485760, // 10MB
      maxFiles: 7,
    }),
    // 文件输出 - 综合日志
    new winston.transports.File({
      filename: `${logDir}/combined.log`,
      maxsize: 10485760,
      maxFiles: 30,
    }),
  ],
});
