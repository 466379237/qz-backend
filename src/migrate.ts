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

    // 执行 dict_type 可空迁移（统一使用 dict_key）
    try {
      const removeDictTypeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '008RemoveDictTypeNotNull.sql'));
      for (const stmt of removeDictTypeStatements) {
        await connection.execute(stmt);
      }
      logger.info('008RemoveDictTypeNotNull.sql 迁移完成');
    } catch (error: any) {
      logger.warn('移除 dict_type NOT NULL 迁移执行失败:', error.message);
    }

    // 执行 dict_row_type 字段新增迁移
    try {
      const addDictRowTypeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '009AddDictRowType.sql'));
      for (const stmt of addDictRowTypeStatements) {
        await connection.execute(stmt);
      }
      logger.info('009AddDictRowType.sql 迁移完成');
    } catch (error: any) {
      logger.warn('新增 dict_row_type 迁移执行失败:', error.message);
    }

    // 执行交易方向和是否数据字典迁移
    try {
      const dictSeedStatements = parseSqlFile(join(__dirname, '..', 'migrations', '010AddTradeDirectionAndYesNo.sql'));
      for (const stmt of dictSeedStatements) {
        await connection.execute(stmt);
      }
      logger.info('010AddTradeDirectionAndYesNo.sql 迁移完成');
    } catch (error: any) {
      logger.warn('交易方向/是否数据字典迁移执行失败:', error.message);
    }

    // 执行持仓快照表迁移
    try {
      const snapshotStatements = parseSqlFile(join(__dirname, '..', 'migrations', '011AddHoldingSnapshots.sql'));
      for (const stmt of snapshotStatements) {
        await connection.execute(stmt);
      }
      logger.info('011AddHoldingSnapshots.sql 迁移完成');
    } catch (error: any) {
      logger.warn('持仓快照表迁移执行失败:', error.message);
    }

    // 执行警戒线/撤离线字段迁移
    try {
      const warningStatements = parseSqlFile(join(__dirname, '..', 'migrations', '012AddWarningWithdrawalLine.sql'));
      for (const stmt of warningStatements) {
        await connection.execute(stmt);
      }
      logger.info('012AddWarningWithdrawalLine.sql 迁移完成');
    } catch (error: any) {
      logger.warn('警戒线/撤离线字段迁移执行失败:', error.message);
    }

    // 执行 dict_key 约束迁移
    try {
      const dictKeyStatements = parseSqlFile(join(__dirname, '..', 'migrations', '013AddDictKeyConstraints.sql'));
      for (const stmt of dictKeyStatements) {
        await connection.execute(stmt);
      }
      logger.info('013AddDictKeyConstraints.sql 迁移完成');
    } catch (error: any) {
      logger.warn('dict_key 约束迁移执行失败:', error.message);
    }

    // 执行持股状态字典迁移
    try {
      const statusDictStatements = parseSqlFile(join(__dirname, '..', 'migrations', '014AddHoldingStatusDict.sql'));
      for (const stmt of statusDictStatements) {
        await connection.execute(stmt);
      }
      logger.info('014AddHoldingStatusDict.sql 迁移完成');
    } catch (error: any) {
      logger.warn('持股状态字典迁移执行失败:', error.message);
    }

    // 执行评估字段迁移
    try {
      const assessmentStatements = parseSqlFile(join(__dirname, '..', 'migrations', '015AddAssessmentFields.sql'));
      for (const stmt of assessmentStatements) {
        await connection.execute(stmt);
      }
      logger.info('015AddAssessmentFields.sql 迁移完成');
    } catch (error: any) {
      logger.warn('评估字段迁移执行失败:', error.message);
    }

    // 执行股池表迁移
    try {
      const stockPoolStatements = parseSqlFile(join(__dirname, '..', 'migrations', '018AddStockPool.sql'));
      for (const stmt of stockPoolStatements) {
        await connection.execute(stmt);
      }
      logger.info('018AddStockPool.sql 迁移完成');
    } catch (error: any) {
      logger.warn('股池表迁移执行失败:', error.message);
    }

    await connection.end();
    logger.info('数据库迁移全部完成');
  } catch (error) {
    logger.error('数据库迁移失败:', error);
    process.exit(1);
  }
}

runMigrations();
