import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from './config/index.js';
import { logger } from './utils/logger.js';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 读取 SQL 文件并解析为可执行的语句列表
 * 1. 按分号分割
 * 2. 移除每条语句中的注释行（以 -- 开头的行）
 * 3. 过滤掉空语句
 */
function parseSqlFile(filePath: string): string[] {
  const sql = readFileSync(filePath, 'utf-8');
  return sql
    .split(';')
    .map(s => s.replace(/^\s*--.*$/gm, '').trim()) // 移除注释行
    .filter(s => s.length > 0);
}

/**
 * 数据库迁移脚本
 * 执行 migrations/ 目录下的SQL文件
 */
async function runMigrations() {
  logger.info('开始执行数据库迁移...');

  try {
    const connection = await mysql.createConnection(CONFIG.databaseUrl);
    logger.info('已连接到数据库');

    // 执行初始化迁移
    const initStatements = parseSqlFile(join(__dirname, '..', 'migrations', '001Init.sql'));
    for (const stmt of initStatements) {
      await connection.execute(stmt);
    }
    logger.info('001Init.sql 迁移完成');

    // 执行 v1.1 增量迁移
    try {
      const v11Statements = parseSqlFile(join(__dirname, '..', 'migrations', '002V1_1Addons.sql'));
      for (const stmt of v11Statements) {
        await connection.execute(stmt);
      }
      logger.info('002V1_1Addons.sql 迁移完成');
    } catch {
      logger.warn('v1.1 迁移文件不存在或执行失败，跳过');
    }

    // 执行 v1.2 盈利止损模块迁移
    try {
      const v12Statements = parseSqlFile(join(__dirname, '..', 'migrations', '003AddStopLoss.sql'));
      for (const stmt of v12Statements) {
        await connection.execute(stmt);
      }
      logger.info('003AddStopLoss.sql 迁移完成');
    } catch (error: any) {
      logger.warn('v1.2 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.2 系统配置和数据字典迁移
    try {
      const v12SysStatements = parseSqlFile(join(__dirname, '..', 'migrations', '004AddSysConfigAndDict.sql'));
      for (const stmt of v12SysStatements) {
        await connection.execute(stmt);
      }
      logger.info('004AddSysConfigAndDict.sql 迁移完成');
    } catch (error: any) {
      logger.warn('v1.2 系统配置和数据字典迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.2 数据字典扩展迁移（dict_name、dict_key）
    try {
      const v12DictStatements = parseSqlFile(join(__dirname, '..', 'migrations', '005AddDictNameAndKey.sql'));
      for (const stmt of v12DictStatements) {
        await connection.execute(stmt);
      }
      logger.info('005AddDictNameAndKey.sql 迁移完成');
    } catch (error: any) {
      logger.warn('v1.2 数据字典扩展迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行数据字典软删除迁移
    try {
      const softDeleteStatements = parseSqlFile(join(__dirname, '..', 'migrations', '006AddSoftDeleteToDataDicts.sql'));
      for (const stmt of softDeleteStatements) {
        await connection.execute(stmt);
      }
      logger.info('006AddSoftDeleteToDataDicts.sql 迁移完成');
    } catch (error: any) {
      logger.warn('数据字典软删除迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行系统配置软删除迁移
    try {
      const v13Statements = parseSqlFile(join(__dirname, '..', 'migrations', '006AddSoftDeleteToSysConfigs.sql'));
      for (const stmt of v13Statements) {
        await connection.execute(stmt);
      }
      logger.info('006AddSoftDeleteToSysConfigs.sql 迁移完成');
    } catch (error: any) {
      logger.warn('v1.3 系统配置软删除迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x 股池轮次记录表迁移
    try {
      const roundRecordsStatements = parseSqlFile(join(__dirname, '..', 'migrations', '022AddStockRoundRecords.sql'));
      for (const stmt of roundRecordsStatements) {
        await connection.execute(stmt);
      }
      logger.info('022AddStockRoundRecords.sql 迁移完成');
    } catch (error: any) {
      logger.warn('股池轮次记录表迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x review_records 增加 batchId 迁移
    try {
      const batchIdStatements = parseSqlFile(join(__dirname, '..', 'migrations', '032AddBatchIdToReviewRecords.sql'));
      for (const stmt of batchIdStatements) {
        await connection.execute(stmt);
      }
      logger.info('032AddBatchIdToReviewRecords.sql 迁移完成');
    } catch (error: any) {
      logger.warn('review_records batchId 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x weekly_plans 新增 priority/content/color 列迁移
    try {
      const wpColStatements = parseSqlFile(join(__dirname, '..', 'migrations', '034AddWeeklyPlanColumns.sql'));
      for (const stmt of wpColStatements) {
        await connection.execute(stmt);
      }
      logger.info('034AddWeeklyPlanColumns.sql 迁移完成');
    } catch (error: any) {
      logger.warn('weekly_plans 新增列迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x 补全 weekly_plans 缺失列（plan_date / plan_year / plan_month / target_reached / actual_price / review_note / reviewed_at）
    try {
      const missingStatements = parseSqlFile(join(__dirname, '..', 'migrations', '035AddMissingWeeklyPlanColumns.sql'));
      for (const stmt of missingStatements) {
        await connection.execute(stmt);
      }
      logger.info('035AddMissingWeeklyPlanColumns.sql 迁移完成');
    } catch (error: any) {
      logger.warn('weekly_plans 补全列迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 UUID 字段迁移（所有表新增 uuid 列）
    try {
      const uuidStatements = parseSqlFile(join(__dirname, '..', 'migrations', '040AddUuidToAllTables.sql'));
      for (const stmt of uuidStatements) {
        await connection.execute(stmt);
      }
      logger.info('040AddUuidToAllTables.sql 迁移完成（所有表已新增 uuid 字段）');
    } catch (error: any) {
      logger.warn('UUID字段迁移文件不存在或执行失败，跳过:', error.message);
    }

    // --- 新增 041~042 警戒价格/撤离价格 ---
    try {
      const priceStatements = parseSqlFile(join(__dirname, '..', 'migrations', '041AddWarningWithdrawalPrice.sql'));
      for (const stmt of priceStatements) {
        await connection.execute(stmt);
      }
      logger.info('041AddWarningWithdrawalPrice.sql 迁移完成（股池表 + 快照表新增预警/撤离价格字段）');
    } catch (error: any) {
      logger.warn('041 迁移文件不存在或执行失败，跳过:', error.message);
    }

    try {
      const backfillStatements = parseSqlFile(join(__dirname, '..', 'migrations', '042BackfillWarningWithdrawalPrice.sql'));
      for (const stmt of backfillStatements) {
        await connection.execute(stmt);
      }
      logger.info('042BackfillWarningWithdrawalPrice.sql 迁移完成（回填已有数据的预警/撤离价格）');
    } catch (error: any) {
      logger.warn('042 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x review_records 新增 overall_feeling 和 position_percent 字段迁移
    try {
      const feelingStatements = parseSqlFile(join(__dirname, '..', 'migrations', '043AddOverallFeelingAndPositionPercent.sql'));
      for (const stmt of feelingStatements) {
        await connection.execute(stmt);
      }
      logger.info('043AddOverallFeelingAndPositionPercent.sql 迁移完成');
    } catch (error: any) {
      logger.warn('043 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x 计划模板表及 weekly_plans 新增 plan_type 字段迁移
    try {
      const templateStatements = parseSqlFile(join(__dirname, '..', 'migrations', '044AddPlanTemplatesAndType.sql'));
      for (const stmt of templateStatements) {
        await connection.execute(stmt);
      }
      logger.info('044AddPlanTemplatesAndType.sql 迁移完成');
    } catch (error: any) {
      logger.warn('044 迁移文件不存在或执行失败，跳过:', error.message);
    }

    await connection.end();
    logger.info('数据库迁移全部完成');
  } catch (error) {
    logger.error('数据库迁移失败:', error);
    process.exit(1);
  }
}

runMigrations();
