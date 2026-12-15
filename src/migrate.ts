import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from './config/index.js';
import { logger } from './utils/logger.js';
import { checkMigrationCoverage, formatCoverage } from './utils/migrationCoverage.js';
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

type Connection = Awaited<ReturnType<typeof mysql.createConnection>>;

/** 迁移幂等探测目标 */
type MigrationTarget =
  | { kind: 'table'; name: string }
  | { kind: 'column'; table: string; name: string }
  | { kind: 'index'; table: string; name: string };

/**
 * MODIFY COLUMN 的类型断言。
 * 为什么单独建一类：只判断列是否存在，会把「扩枚举 / 改类型」类迁移误判为已生效
 * （典型事故：watchlist.source 的 ENUM 扩展从未执行，快照转关注写入持续失败）。
 */
interface ColumnTypeCheck {
  table: string;
  column: string;
  /** 期望类型，例如 enum('SIGNAL','MANUAL','REVIEW','SNAPSHOT') 或 varchar(64) */
  expectedType: string;
}

interface MigrationGuardOptions {
  /** 任一目标已存在即视为该文件已生效（用于与后续迁移重叠、或已被后续迁移覆盖的历史文件） */
  skipWhenAnyExists?: MigrationTarget[];
  /** 额外探测 SQL；返回非空结果即视为已生效（用于纯数据迁移） */
  skipWhenSql?: string;
  /** 逐语句幂等：已存在的对象只跳过对应语句，缺失对象继续补建（用于同一文件内部分已存在、部分缺失） */
  perStatement?: boolean;
}

/**
 * 从单条 SQL 中提取「应已存在的对象」（CREATE TABLE / ADD / MODIFY）与「应不存在的对象」（DROP）。
 * 为什么需要：MySQL 8 不支持 ADD COLUMN IF NOT EXISTS，靠 information_schema 预判才能保证重跑不报错。
 */
function collectStatementTargets(statement: string): {
  required: MigrationTarget[];
  forbidden: MigrationTarget[];
  typeChecks: ColumnTypeCheck[];
} {
  const required: MigrationTarget[] = [];
  const forbidden: MigrationTarget[] = [];
  const typeChecks: ColumnTypeCheck[] = [];
  const createTable = /^\s*CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+`?([A-Za-z0-9_]+)`?/i.exec(statement);
  if (createTable) {
    required.push({ kind: 'table', name: createTable[1] });
    return { required, forbidden, typeChecks };
  }
  const alterTable = /^\s*ALTER\s+TABLE\s+`?([A-Za-z0-9_]+)`?\s+([\s\S]*)$/i.exec(statement);
  if (!alterTable) return { required, forbidden, typeChecks };
  const table = alterTable[1];
  const body = alterTable[2];
  // ADD/MODIFY 后面紧跟这些关键字时是索引/约束，不是列
  const NON_COLUMN_KEYWORDS = new Set(['INDEX', 'KEY', 'UNIQUE', 'PRIMARY', 'CONSTRAINT', 'FOREIGN', 'FULLTEXT', 'SPATIAL', 'CHECK']);
  // ADD：列存在即视为已生效
  for (const match of body.matchAll(/ADD\s+(?:COLUMN\s+)?`?([A-Za-z0-9_]+)`?/gi)) {
    if (NON_COLUMN_KEYWORDS.has(match[1].toUpperCase())) continue;
    required.push({ kind: 'column', table, name: match[1] });
  }
  // MODIFY：必须比对列类型，否则「扩枚举 / 改类型」会被列存在性误判为已生效
  for (const match of body.matchAll(/(?:^|,)\s*MODIFY\s+(?:COLUMN\s+)?`?([A-Za-z0-9_]+)`?\s+([A-Za-z]+(?:\s*\([^)]*\))?)/gi)) {
    if (NON_COLUMN_KEYWORDS.has(match[1].toUpperCase())) continue;
    typeChecks.push({ table, column: match[1], expectedType: match[2] });
  }
  for (const match of body.matchAll(/(ADD|DROP)\s+(?:UNIQUE\s+|PRIMARY\s+|FULLTEXT\s+|SPATIAL\s+)?(?:INDEX|KEY)\s+`?([A-Za-z0-9_]+)`?/gi)) {
    const target: MigrationTarget = { kind: 'index', table, name: match[2] };
    if (match[1].toUpperCase() === 'ADD') required.push(target);
    else forbidden.push(target);
  }
  for (const match of body.matchAll(/DROP\s+COLUMN\s+`?([A-Za-z0-9_]+)`?/gi)) {
    forbidden.push({ kind: 'column', table, name: match[1] });
  }
  return { required, forbidden, typeChecks };
}

/** 查询 information_schema，判断表/列/索引是否存在 */
async function migrationTargetExists(connection: Connection, target: MigrationTarget): Promise<boolean> {
  const sql =
    target.kind === 'table'
      ? 'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1'
      : target.kind === 'column'
        ? 'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1'
        : 'SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1';
  const params = target.kind === 'table' ? [target.name] : [target.table, target.name];
  const [rows] = await connection.query(sql, params);
  return (rows as unknown[]).length > 0;
}

/** 规范化类型串（去多余空白、统一小写） */
function normalizeColumnType(type: string): string {
  return type.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 解析 ENUM/SET 的取值集合；非枚举类型返回 null */
function parseEnumValues(type: string): string[] | null {
  const match = /^(enum|set)\s*\(([\s\S]*)\)$/i.exec(type.trim());
  if (!match) return null;
  return match[2]
    .split(',')
    .map(v => v.trim().replace(/^'(.*)'$/, '$1').replace(/''/g, "'").toLowerCase());
}

/**
 * 判断列的当前类型是否已满足迁移期望。
 * 枚举类型按「值集合包含」判断：后续迁移可能继续追加值，已包含即视为满足。
 */
async function columnTypeMatches(connection: Connection, check: ColumnTypeCheck): Promise<boolean> {
  const [rows] = await connection.query(
    'SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1',
    [check.table, check.column],
  );
  const current = (rows as Array<{ COLUMN_TYPE?: string }>)[0]?.COLUMN_TYPE;
  if (!current) return false;

  const expectedEnum = parseEnumValues(check.expectedType);
  if (expectedEnum) {
    const currentEnum = parseEnumValues(current);
    if (!currentEnum) return false;
    return expectedEnum.every(v => currentEnum.includes(v));
  }
  return normalizeColumnType(current) === normalizeColumnType(check.expectedType);
}

/**
 * 幂等执行迁移文件。
 * 判定：文件内所有 ADD/CREATE 目标都已存在、MODIFY COLUMN 的类型也匹配、且待 DROP 对象均不存在
 * → 视为已在库生效，整体跳过；否则照旧执行，失败只告警（保留历史行为，不阻断启动）。
 * 目的：重复执行时不出现 Duplicate column / Duplicate key / Table already exists 报错，
 * 同时避免「扩枚举 / 改类型」类迁移因列已存在而被误跳过。
 */
async function applyMigration(
  connection: Connection,
  filePath: string,
  options: MigrationGuardOptions = {}
): Promise<void> {
  const fileName = filePath.split(/[\\/]/).pop() ?? filePath;
  let statements: string[];
  try {
    statements = parseSqlFile(filePath);
  } catch (error: any) {
    logger.warn(`${fileName} 文件不存在或读取失败，跳过:`, error.message);
    return;
  }

  const required: MigrationTarget[] = [];
  const forbidden: MigrationTarget[] = [];
  const typeChecks: ColumnTypeCheck[] = [];
  for (const statement of statements) {
    const targets = collectStatementTargets(statement);
    required.push(...targets.required);
    forbidden.push(...targets.forbidden);
    typeChecks.push(...targets.typeChecks);
  }

  // 逐语句模式：同一文件里既有已存在对象、又有缺失对象时使用（以现库为准，不重建已存在对象）
  if (options.perStatement) {
    for (const statement of statements) {
      const {
        required: stmtRequired,
        forbidden: stmtForbidden,
        typeChecks: stmtTypeChecks,
      } = collectStatementTargets(statement);
      let satisfied = stmtRequired.length + stmtTypeChecks.length > 0;
      for (const target of stmtRequired) {
        if (!(await migrationTargetExists(connection, target))) {
          satisfied = false;
          break;
        }
      }
      if (satisfied) {
        for (const check of stmtTypeChecks) {
          if (!(await columnTypeMatches(connection, check))) {
            satisfied = false;
            break;
          }
        }
      }
      if (satisfied) {
        for (const target of stmtForbidden) {
          if (await migrationTargetExists(connection, target)) {
            satisfied = false;
            break;
          }
        }
      }
      if (satisfied) {
        logger.info(`⏭️  ${fileName} 该语句已生效，跳过`);
        continue;
      }
      try {
        await connection.execute(statement);
        logger.info(`✅ ${fileName} 该语句执行完成`);
      } catch (error: any) {
        logger.warn(`${fileName} 该语句执行失败，跳过:`, error.message);
      }
    }
    return;
  }

  let applied = false;
  for (const target of options.skipWhenAnyExists ?? []) {
    if (await migrationTargetExists(connection, target)) {
      applied = true;
      break;
    }
  }
  if (!applied && options.skipWhenSql) {
    const [rows] = await connection.query(options.skipWhenSql);
    applied = (rows as unknown[]).length > 0;
  }
  if (!applied && (required.length > 0 || typeChecks.length > 0)) {
    applied = true;
    for (const target of required) {
      if (!(await migrationTargetExists(connection, target))) {
        applied = false;
        break;
      }
    }
    // 列存在还不够：MODIFY COLUMN 必须类型也匹配，否则「扩枚举」永远不生效
    if (applied) {
      for (const check of typeChecks) {
        if (!(await columnTypeMatches(connection, check))) {
          applied = false;
          break;
        }
      }
    }
    if (applied) {
      for (const target of forbidden) {
        if (await migrationTargetExists(connection, target)) {
          applied = false;
          break;
        }
      }
    }
  }

  if (applied) {
    logger.info(`⏭️  ${fileName} 已生效，跳过`);
    return;
  }

  try {
    for (const statement of statements) {
      await connection.execute(statement);
    }
    logger.info(`✅ ${fileName} 执行完成`);
  } catch (error: any) {
    logger.warn(`${fileName} 执行失败，跳过:`, error.message);
  }
}

/**
 * 数据库迁移脚本
 * 执行 migrations/ 目录下的SQL文件
 */
async function runMigrations() {
  logger.info('开始执行数据库迁移...');

  // 迁移覆盖率自检：只把 SQL 放进 migrations/ 并不会被执行，必须在本文件显式注册。
  // 这里只做不到 3ms 的只读文件比对，缺注册只告警不阻断（避免历史欠账把正常迁移卡死）。
  const coverage = checkMigrationCoverage();
  if (coverage.missing.length > 0 || coverage.orphaned.length > 0) {
    logger.warn(`[migrate] 迁移覆盖率不一致：${formatCoverage(coverage)}`);
  } else {
    logger.info(`[migrate] 迁移覆盖率一致（${coverage.totalFiles} 个文件全部已注册）`);
  }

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

    // 029：weekly_plans 复盘字段（含 week_start_date/week_end_date）。与 035 有 5 列重叠，
    // 故必须排在 034/035 之前：先由 029 建齐重叠列，035 再逐列补齐剩余列。
    await applyMigration(connection, join(__dirname, '..', 'migrations', '029AddReviewFieldsToWeeklyPlans.sql'));

    // 034：weekly_plans 新增 priority/content/color 列（幂等：列已存在则整体跳过）
    await applyMigration(connection, join(__dirname, '..', 'migrations', '034AddWeeklyPlanColumns.sql'));

    // 035：补全 weekly_plans 缺失列。必须逐语句幂等：文件内与 029 有 5 列重叠，
    // 整条 ALTER 会因 Duplicate column 失败并把同语句里的 plan_year/plan_month 一起丢掉。
    await applyMigration(connection, join(__dirname, '..', 'migrations', '035AddMissingWeeklyPlanColumns.sql'), {
      perStatement: true,
    });

    // 036 口径（以现库为准）：
    // - review_records.idx_review_records_user_time 现库已是 4 列（由 130 覆盖），文件里的 3 列同名定义不执行，也不 DROP 重建；
    // - review_holdings 的 idx_review_holdings_review / idx_review_holdings_stock 现库缺失，按「缺失对象」补建。
    // 因此用逐语句幂等：已存在的索引跳过该语句，缺失的索引继续创建。
    await applyMigration(connection, join(__dirname, '..', 'migrations', '036AddReviewIndexes.sql'), {
      perStatement: true,
    });

    // ============================================================
    // P1 补注册：A 类「已在库生效」的历史迁移（逐块显式注册）
    // 幂等由 applyMigration 的存在性判定保证：重复执行不产生 Duplicate 报错。
    // 口径（以现库为准）：迁移文件只用于补齐缺失对象，绝不覆盖/改写现库既有结构。
    //   - 036：idx_review_records_user_time 现库 4 列（130 覆盖）→ 文件 3 列不执行；review_holdings 两索引缺失 → 补建。
    //   - 110：scheduled_ai_runs.direction 现库 varchar(255) → 文件 varchar(32) 不执行，不做 MODIFY。
    // 排除项：010/014/023/026/039/054（破坏式数据迁移，等 P3 改为「只补缺失」）、
    //        038（字典项需先补数据，P3）、096/007/020/021Set/100（B/C/D 类，废弃）。
    // ============================================================
    await applyMigration(connection, join(__dirname, '..', 'migrations', '008RemoveDictTypeNotNull.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '009AddDictRowType.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '011AddHoldingSnapshots.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '012AddWarningWithdrawalLine.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '013AddDictKeyConstraints.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '015AddAssessmentFields.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '017AddBatchIdToSnapshots.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '018AddStockPool.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '019AddProfitMetricsToSnapshots.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '021AddVersionToStockPool.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '024AddStockSourceToStockPool.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '025AddStockAssessmentConditions.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '027AddLockFieldsToStockPool.sql'));
    // 028 为纯 INSERT 数据迁移，靠字典行存在性判断是否已生效
    await applyMigration(connection, join(__dirname, '..', 'migrations', '028AddDeficientStatusToDict.sql'), {
      skipWhenSql: "SELECT 1 FROM data_dicts WHERE dict_key = 'holding_status' AND dict_value = '欠缺' AND deleted_at IS NULL LIMIT 1",
    });
    await applyMigration(connection, join(__dirname, '..', 'migrations', '030AddReviewTables.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '031UpdateReviewStatus.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '033AddReviewHoldingStatus.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '036AddCalendarEventsTable.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '037ExtendCalendarEventColor.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '053AddCompletionRateToWeeklyPlans.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '055AddDkStatusToTables.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '056AddIsProfitToStockPool.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '060CreateAiModels.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '063AddStockSourceToTradingRounds.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '064CreateClearedHoldingsHistory.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '068AddUserIdIsolation.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '079AddWatchlistPurchaseCheck.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '082AddInvestmentEvents.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '094SeedChannels.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '102AddClearedConditionTypesAndBackup.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '103ExpandWatchlistSourceEnum.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '104AddConditionTradingExtendedFields.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '126SetStockAiModeToHoldingAnalysis.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '129AddChipSnapshots.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '130AddReviewRecordsListIndex.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '148AddStockPoolMarketStatus.sql'));
    await applyMigration(connection, join(__dirname, '..', 'migrations', '152AddStockPoolMarketStatusAck.sql'));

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

    // 执行 v1.x 网格交易档位推荐系统迁移（grid_tier 字段 + grid_trading_count 配置）
    try {
      const gridTierStatements = parseSqlFile(join(__dirname, '..', 'migrations', '045AddGridTierAndConfig.sql'));
      for (const stmt of gridTierStatements) {
        await connection.execute(stmt);
      }
      logger.info('045AddGridTierAndConfig.sql 迁移完成（网格交易档位推荐系统）');
    } catch (error: any) {
      logger.warn('045 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x 股价趋势分析迁移（trend_type/trend_days 字段 + trend_flat_threshold 配置）
    try {
      const trendStatements = parseSqlFile(join(__dirname, '..', 'migrations', '046AddTrendAnalysis.sql'));
      for (const stmt of trendStatements) {
        await connection.execute(stmt);
      }
      logger.info('046AddTrendAnalysis.sql 迁移完成（股价趋势分析：连涨/连跌/横盘）');
    } catch (error: any) {
      logger.warn('046 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x 趋势参考字典迁移（stock_trend_rules：连涨/连跌/横盘 对应的买卖点位规律）
    try {
      const trendRulesStatements = parseSqlFile(join(__dirname, '..', 'migrations', '047AddStockTrendRulesDict.sql'));
      for (const stmt of trendRulesStatements) {
        await connection.execute(stmt);
      }
      logger.info('047AddStockTrendRulesDict.sql 迁移完成（趋势参考字典：7 条规律）');
    } catch (error: any) {
      logger.warn('047 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x review_holdings 新增风控指标固化字段迁移（grid_tier/warning_price/withdrawal_price）
    try {
      const reviewMetricsStatements = parseSqlFile(join(__dirname, '..', 'migrations', '048AddGridTierAndPricesToReviewHoldings.sql'));
      for (const stmt of reviewMetricsStatements) {
        await connection.execute(stmt);
      }
      logger.info('048AddGridTierAndPricesToReviewHoldings.sql 迁移完成（复盘持股新增使用档位/警戒价格/撤离价格字段）');
    } catch (error: any) {
      logger.warn('048 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x 新增盈利缓冲区阈值配置项迁移（profit_buffer_threshold）
    try {
      const bufferStatements = parseSqlFile(join(__dirname, '..', 'migrations', '049AddProfitBufferThreshold.sql'));
      for (const stmt of bufferStatements) {
        await connection.execute(stmt);
      }
      logger.info('049AddProfitBufferThreshold.sql 迁移完成（新增盈利缓冲区阈值配置项，默认 100 元）');
    } catch (error: any) {
      logger.warn('049 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x 新增亏损模式专用回跌线字典迁移（pullback_line_loss，默认套餐 6_10）
    try {
      const lossLineStatements = parseSqlFile(join(__dirname, '..', 'migrations', '050AddPullbackLineLossDict.sql'));
      for (const stmt of lossLineStatements) {
        await connection.execute(stmt);
      }
      logger.info('050AddPullbackLineLossDict.sql 迁移完成（新增亏损模式专用回跌线字典，默认套餐 6_10）');
    } catch (error: any) {
      logger.warn('050 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x 新增"来自渠道商"评估条件字典项迁移
    try {
      const channelSourceStatements = parseSqlFile(join(__dirname, '..', 'migrations', '051AddChannelSourceAssessment.sql'));
      for (const stmt of channelSourceStatements) {
        await connection.execute(stmt);
      }
      logger.info('051AddChannelSourceAssessment.sql 迁移完成（新增"来自渠道商"评估条件）');
    } catch (error: any) {
      logger.warn('051 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x 多天计划支持迁移（weekly_plans 新增 group_id / plan_end_date 字段及索引）
    try {
      const multiDayStatements = parseSqlFile(join(__dirname, '..', 'migrations', '052AddMultiDayPlanFields.sql'));
      for (const stmt of multiDayStatements) {
        await connection.execute(stmt);
      }
      logger.info('052AddMultiDayPlanFields.sql 迁移完成（多天计划支持：group_id / plan_end_date 字段及索引）');
    } catch (error: any) {
      logger.warn('052 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.2 股票标签功能迁移（stock_pool 新增 stock_tags 字段 + 数据字典）
    try {
      const tagStatements = parseSqlFile(join(__dirname, '..', 'migrations', '057AddStockTagsDict.sql'));
      for (const stmt of tagStatements) {
        await connection.execute(stmt);
      }
      logger.info('057AddStockTagsDict.sql 迁移完成（股票标签：stock_tags 字段 + 数据字典）');
    } catch (error: any) {
      logger.warn('057 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 v1.x 行业多选扩列迁移（stock_pool.industry varchar(64) -> varchar(255)）
    try {
      const industryLenStatements = parseSqlFile(join(__dirname, '..', 'migrations', '058ExtendIndustryLength.sql'));
      for (const stmt of industryLenStatements) {
        await connection.execute(stmt);
      }
      logger.info('058ExtendIndustryLength.sql 迁移完成（行业多选：industry 列扩展为 varchar(255)）');
    } catch (error: any) {
      logger.warn('058 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 AI 技能管理迁移（ai_skills + ai_skill_versions 表 + ai 分组配置 + 示例数据）
    try {
      const aiSkillStatements = parseSqlFile(join(__dirname, '..', 'migrations', '059CreateAiSkills.sql'));
      for (const stmt of aiSkillStatements) {
        await connection.execute(stmt);
      }
      logger.info('059CreateAiSkills.sql 迁移完成（AI 技能管理：ai_skills / ai_skill_versions 表 + ai 分组配置）');
    } catch (error: any) {
      logger.warn('059 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行妙想金融 skills 内容入库迁移（ai_skills / ai_skill_versions 新增 content 列，幂等）
    // 说明：6 条技能数据由 scripts/run-mx-skills-migration.mjs 参数化导入（含 SKILL.md 全文），
    //       避免长文本嵌入 SQL 被 parseSqlFile 分号/注释解析破坏。
    try {
      const mxSkillStatements = parseSqlFile(join(__dirname, '..', 'migrations', '061AddMxSkills.sql'));
      for (const stmt of mxSkillStatements) {
        await connection.execute(stmt);
      }
      logger.info('061AddMxSkills.sql 迁移完成（AI 技能管理：content 列，妙想金融 skills 数据请运行 scripts/run-mx-skills-migration.mjs）');
    } catch (error: any) {
      logger.warn('061 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 智能体调试台迁移（ai_modes + ai_mode_runs 表）
    try {
      const aiModeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '062CreateAiModes.sql'));
      for (const stmt of aiModeStatements) {
        await connection.execute(stmt);
      }
      logger.info('062CreateAiModes.sql 迁移完成（智能体调试台：ai_modes / ai_mode_runs 表）');
    } catch (error: any) {
      logger.warn('062 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行 BOLL 指标迁移（data_dicts 新增 boll_status 字典 + 三张表新增 boll_status 字段）
    try {
      const bollStatements = parseSqlFile(join(__dirname, '..', 'migrations', '065AddBollStatus.sql'));
      for (const stmt of bollStatements) {
        await connection.execute(stmt);
      }
      logger.info('065AddBollStatus.sql 迁移完成（BOLL 指标：boll_status 字典 + 三张表字段）');
    } catch (error: any) {
      logger.warn('065 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行渠道商价格字段迁移（stock_pool 新增调入区间/止损区间/仓位）
    try {
      const channelStatements = parseSqlFile(join(__dirname, '..', 'migrations', '066AddChannelRangeFields.sql'));
      for (const stmt of channelStatements) {
        await connection.execute(stmt);
      }
      logger.info('066AddChannelRangeFields.sql 迁移完成（stock_pool 新增渠道商调入区间/止损区间/仓位字段）');
    } catch (error: any) {
      logger.warn('066 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行股票方案数据字典迁移（盈利模式固利/创高，亏本模式静待/做T/即将放弃）
    try {
      const stockPlanStatements = parseSqlFile(join(__dirname, '..', 'migrations', '067AddStockPlanDict.sql'));
      for (const stmt of stockPlanStatements) {
        await connection.execute(stmt);
      }
      logger.info('067AddStockPlanDict.sql 迁移完成（股票方案：stock_plan_profit / stock_plan_loss）');
    } catch (error: any) {
      logger.warn('067 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 执行用户角色升级迁移（SUPER_ADMIN / ADMIN，ljc 升为最高权限）
    try {
      const userRoleStatements = parseSqlFile(join(__dirname, '..', 'migrations', '069UserRolesAndSuperAdmin.sql'));
      for (const stmt of userRoleStatements) {
        await connection.execute(stmt);
      }
      logger.info('069UserRolesAndSuperAdmin.sql 迁移完成（角色：SUPER_ADMIN / ADMIN）');
    } catch (error: any) {
      logger.warn('069 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 日资金持有成本 + 本轮累计（快照/股池字段 + 常用配置）
    try {
      const holdingCostStatements = parseSqlFile(join(__dirname, '..', 'migrations', '070AddDailyHoldingCost.sql'));
      for (const stmt of holdingCostStatements) {
        await connection.execute(stmt);
      }
      logger.info('070AddDailyHoldingCost.sql 迁移完成（日/本轮持有成本 + daily_holding_cost_rate）');
    } catch (error: any) {
      logger.warn('070 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 复盘管理默认 智能体（sys_configs.review_ai_mode_id）
    try {
      const reviewAiModeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '071AddReviewAiModeConfig.sql'));
      for (const stmt of reviewAiModeStatements) {
        await connection.execute(stmt);
      }
      logger.info('071AddReviewAiModeConfig.sql 迁移完成（复盘智能体配置 review_ai_mode_id）');
    } catch (error: any) {
      logger.warn('071 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 真多 Agent 模式字段（run_mode / agent_config）；种子数据请运行 scripts/run-072-migration.mjs
    try {
      const multiAgentStatements = parseSqlFile(join(__dirname, '..', 'migrations', '072AddMultiAgentAiMode.sql'));
      for (const stmt of multiAgentStatements) {
        await connection.execute(stmt);
      }
      logger.info('072AddMultiAgentAiMode.sql 迁移完成（run_mode/agent_config；种子请跑 run-072-migration.mjs）');
    } catch (error: any) {
      logger.warn('072 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 操作记录表（券商成交明细导入存档）
    try {
      const operationRecordsStatements = parseSqlFile(join(__dirname, '..', 'migrations', '073AddOperationRecords.sql'));
      for (const stmt of operationRecordsStatements) {
        await connection.execute(stmt);
      }
      logger.info('073AddOperationRecords.sql 迁移完成（operation_records 操作记录表）');
    } catch (error: any) {
      logger.warn('073 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 热点风向 智能体 / 大模型常用配置
    try {
      const hotspotAiStatements = parseSqlFile(join(__dirname, '..', 'migrations', '074AddHotspotAiConfig.sql'));
      for (const stmt of hotspotAiStatements) {
        await connection.execute(stmt);
      }
      logger.info('074AddHotspotAiConfig.sql 迁移完成（hotspot_ai_mode_id / hotspot_ai_model_id）');
    } catch (error: any) {
      logger.warn('074 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 关注列表测评字段（DK/BOLL/AI 结论）
    try {
      const watchlistEvalStatements = parseSqlFile(join(__dirname, '..', 'migrations', '075AddWatchlistEvalFields.sql'));
      for (const stmt of watchlistEvalStatements) {
        await connection.execute(stmt);
      }
      logger.info('075AddWatchlistEvalFields.sql 迁移完成（watchlist dk/boll/ai 字段）');
    } catch (error: any) {
      logger.warn('075 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 股票测评 智能体 / 大模型常用配置
    try {
      const stockEvalAiStatements = parseSqlFile(join(__dirname, '..', 'migrations', '076AddStockEvalAiConfig.sql'));
      for (const stmt of stockEvalAiStatements) {
        await connection.execute(stmt);
      }
      logger.info('076AddStockEvalAiConfig.sql 迁移完成（stock_eval_ai_mode_id / stock_eval_ai_model_id）');
    } catch (error: any) {
      logger.warn('076 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 股票 智能体（复盘 / 测评共用）
    try {
      const stockAiStatements = parseSqlFile(join(__dirname, '..', 'migrations', '077AddStockAiModeConfig.sql'));
      for (const stmt of stockAiStatements) {
        await connection.execute(stmt);
      }
      logger.info('077AddStockAiModeConfig.sql 迁移完成（stock_ai_mode_id）');
    } catch (error: any) {
      logger.warn('077 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // SKDJ 指标（data_dicts 新增 skdj_status 字典 + 三张表新增 skdj_status 字段）
    try {
      const skdjStatements = parseSqlFile(join(__dirname, '..', 'migrations', '078AddSkdjStatus.sql'));
      for (const stmt of skdjStatements) {
        await connection.execute(stmt);
      }
      logger.info('078AddSkdjStatus.sql 迁移完成（SKDJ 指标：skdj_status 字典 + 三张表字段）');
    } catch (error: any) {
      logger.warn('078 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // MACD 指标（data_dicts 新增 macd_status 字典 + 三张表新增 macd_status 字段）
    try {
      const macdStatements = parseSqlFile(join(__dirname, '..', 'migrations', '080AddMacdStatus.sql'));
      for (const stmt of macdStatements) {
        await connection.execute(stmt);
      }
      logger.info('080AddMacdStatus.sql 迁移完成（MACD 指标：macd_status 字典 + 三张表字段）');
    } catch (error: any) {
      logger.warn('080 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 股票来源历史别名归一化（东方财富自选 → SELF_SELECT 等）
    try {
      const normalizeSourceStatements = parseSqlFile(join(__dirname, '..', 'migrations', '081NormalizeStockSource.sql'));
      for (const stmt of normalizeSourceStatements) {
        await connection.execute(stmt);
      }
      logger.info('081NormalizeStockSource.sql 迁移完成（股票来源别名归一化）');
    } catch (error: any) {
      logger.warn('081 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 指标状态字典：BOLL 精简上区/下区 + 三字典新增上涨迟滞/下跌企稳
    try {
      const indicatorStatusStatements = parseSqlFile(join(__dirname, '..', 'migrations', '082AdjustIndicatorStatusDicts.sql'));
      for (const stmt of indicatorStatusStatements) {
        await connection.execute(stmt);
      }
      logger.info('082AdjustIndicatorStatusDicts.sql 迁移完成（指标状态字典调整）');
    } catch (error: any) {
      logger.warn('082 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 定时计划表 + weekly_plans.scheduled_plan_id
    try {
      const scheduledStatements = parseSqlFile(join(__dirname, '..', 'migrations', '083AddScheduledPlans.sql'));
      for (const stmt of scheduledStatements) {
        await connection.execute(stmt);
      }
      logger.info('083AddScheduledPlans.sql 迁移完成（定时计划）');
    } catch (error: any) {
      logger.warn('083 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 概念板块库
    try {
      const conceptStatements = parseSqlFile(join(__dirname, '..', 'migrations', '084CreateConceptBoards.sql'));
      for (const stmt of conceptStatements) {
        await connection.execute(stmt);
      }
      logger.info('084CreateConceptBoards.sql 迁移完成（概念板块库）');
    } catch (error: any) {
      logger.warn('084 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 定时计划：任务类型 + 执行时刻
    try {
      const scheduledTaskStatements = parseSqlFile(join(__dirname, '..', 'migrations', '085AddScheduledPlanTaskType.sql'));
      for (const stmt of scheduledTaskStatements) {
        await connection.execute(stmt);
      }
      logger.info('085AddScheduledPlanTaskType.sql 迁移完成（定时计划任务类型）');
    } catch (error: any) {
      logger.warn('085 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 概念板块增加东财 BK 码
    try {
      const boardCodeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '086AddConceptBoardCode.sql'));
      for (const stmt of boardCodeStatements) {
        await connection.execute(stmt);
      }
      logger.info('086AddConceptBoardCode.sql 迁移完成（概念板块 board_code）');
    } catch (error: any) {
      logger.warn('086 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 定时计划：今日执行状态
    try {
      const runStatusStatements = parseSqlFile(join(__dirname, '..', 'migrations', '087AddScheduledPlanRunStatus.sql'));
      for (const stmt of runStatusStatements) {
        await connection.execute(stmt);
      }
      logger.info('087AddScheduledPlanRunStatus.sql 迁移完成（定时计划执行状态）');
    } catch (error: any) {
      logger.warn('087 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 条件交易：止盈止损数据字典 + stock_pool 新增条件交易字段
    try {
      const conditionStatements = parseSqlFile(join(__dirname, '..', 'migrations', '088AddConditionTrading.sql'));
      for (const stmt of conditionStatements) {
        await connection.execute(stmt);
      }
      logger.info('088AddConditionTrading.sql 迁移完成（条件交易字段 + 止盈止损字典）');
    } catch (error: any) {
      logger.warn('088 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // ETF / 可转债复盘 智能体配置（etf_ai_mode_id / cb_ai_mode_id，空值由脚本回填）
    try {
      const typeAiModeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '089AddTypeAiModeConfig.sql'));
      for (const stmt of typeAiModeStatements) {
        await connection.execute(stmt);
      }
      logger.info('089AddTypeAiModeConfig.sql 迁移完成（ETF/可转债复盘智能体配置）');
    } catch (error: any) {
      logger.warn('089 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 关注事件-股票关联表（手动 + AI 自动同步）
    try {
      const eventStockStatements = parseSqlFile(join(__dirname, '..', 'migrations', '090AddInvestmentEventStocks.sql'));
      for (const stmt of eventStockStatements) {
        await connection.execute(stmt);
      }
      logger.info('090AddInvestmentEventStocks.sql 迁移完成（关注事件-股票关联表）');
    } catch (error: any) {
      logger.warn('090 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // ETF / 可转债网格交易档位字典（grid_trading_etf / grid_trading_cb）
    try {
      const gridTradingTypeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '091AddGridTradingTypeDicts.sql'));
      for (const stmt of gridTradingTypeStatements) {
        await connection.execute(stmt);
      }
      logger.info('091AddGridTradingTypeDicts.sql 迁移完成（ETF/可转债网格交易档位字典）');
    } catch (error: any) {
      logger.warn('091 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // weekly_plans 计划标题字段（title，支持无具体股票的计划如仓位控制）
    try {
      const titleStatements = parseSqlFile(join(__dirname, '..', 'migrations', '092AddTitleToWeeklyPlans.sql'));
      for (const stmt of titleStatements) {
        await connection.execute(stmt);
      }
      logger.info('092AddTitleToWeeklyPlans.sql 迁移完成（weekly_plans.title 计划标题字段）');
    } catch (error: any) {
      logger.warn('092 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 渠道商管理（channels + channel_stocks）
    try {
      const channelMgmtStatements = parseSqlFile(join(__dirname, '..', 'migrations', '093CreateChannels.sql'));
      for (const stmt of channelMgmtStatements) {
        await connection.execute(stmt);
      }
      logger.info('093CreateChannels.sql 迁移完成（渠道商管理：channels / channel_stocks 表）');
    } catch (error: any) {
      logger.warn('渠道商管理迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 本月投资板块选择表（monthly_sector_selections）
    try {
      const monthlySectorStatements = parseSqlFile(join(__dirname, '..', 'migrations', '097CreateMonthlySectorSelections.sql'));
      for (const stmt of monthlySectorStatements) {
        await connection.execute(stmt);
      }
      logger.info('097CreateMonthlySectorSelections.sql 迁移完成（本月投资板块选择表）');
    } catch (error: any) {
      logger.warn('097 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 渠道商持仓检查（review_records 增加 channel_holding_check 字段）
    try {
      const channelHoldingStatements = parseSqlFile(join(__dirname, '..', 'migrations', '098AddChannelHoldingCheck.sql'));
      for (const stmt of channelHoldingStatements) {
        await connection.execute(stmt);
      }
      logger.info('098AddChannelHoldingCheck.sql 迁移完成（渠道商持仓检查字段）');
    } catch (error: any) {
      logger.warn('098 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 定时计划：提前一个工作日提醒
    try {
      const remindStatements = parseSqlFile(join(__dirname, '..', 'migrations', '099AddScheduledPlanRemindWorkday.sql'));
      for (const stmt of remindStatements) {
        await connection.execute(stmt);
      }
      logger.info('099AddScheduledPlanRemindWorkday.sql 迁移完成（定时计划提前提醒）');
    } catch (error: any) {
      logger.warn('099 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // MACD 扩充（金叉/死叉细分零上零下 + 新增红柱放大/绿柱缩短）+ 量能状态字典 + 三张表 volume_status 字段
    try {
      const volumeMacdStatements = parseSqlFile(join(__dirname, '..', 'migrations', '101AddVolumeStatusAndExpandMacd.sql'));
      for (const stmt of volumeMacdStatements) {
        await connection.execute(stmt);
      }
      logger.info('101AddVolumeStatusAndExpandMacd.sql 迁移完成（MACD扩充字典10项 + 量能状态字典8项 + 三表volume_status字段）');
    } catch (error: any) {
      logger.warn('101 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // review_holdings 新增股票来源 + 渠道商 3 字段（stock_source / channel_buy_range / channel_stop_loss_range / channel_position）+ 历史数据从 stock_pool 回补
    try {
      const reviewSourceStatements = parseSqlFile(join(__dirname, '..', 'migrations', '105AddStockSourceToReviewHoldings.sql'));
      for (const stmt of reviewSourceStatements) {
        await connection.execute(stmt);
      }
      logger.info('105AddStockSourceToReviewHoldings.sql 迁移完成（review_holdings 新增 stock_source + 渠道三字段，并从 stock_pool 回补历史数据）');
    } catch (error: any) {
      logger.warn('105 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 38战法 MA3/MA8 相差值历史表
    try {
      const maDiffStatements = parseSqlFile(join(__dirname, '..', 'migrations', '106AddStockMaDiffHistory.sql'));
      for (const stmt of maDiffStatements) {
        await connection.execute(stmt);
      }
      logger.info('106AddStockMaDiffHistory.sql 迁移完成（MA3/MA8相差值历史表）');
    } catch (error: any) {
      logger.warn('106 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 定时计划：交割日类型（内置 3 个交割日规则独立启停）
    try {
      const deliveryTypeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '107AddScheduledPlanDeliveryType.sql'));
      for (const stmt of deliveryTypeStatements) {
        await connection.execute(stmt);
      }
      logger.info('107AddScheduledPlanDeliveryType.sql 迁移完成（定时计划交割日类型 delivery_type）');
    } catch (error: any) {
      logger.warn('107 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 股池：历史最大亏损字段（亏损模式创新低锚点）
    try {
      const lowestProfitStatements = parseSqlFile(join(__dirname, '..', 'migrations', '108AddStockPoolLowestProfit.sql'));
      for (const stmt of lowestProfitStatements) {
        await connection.execute(stmt);
      }
      logger.info('108AddStockPoolLowestProfit.sql 迁移完成（股池历史最大亏损 lowest_profit）');
    } catch (error: any) {
      logger.warn('108 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 109：网格交易冻结点 grid_freeze_points 列（幂等：列已存在则整体跳过）
    await applyMigration(connection, join(__dirname, '..', 'migrations', '109AddGridFreezePoints.sql'));

    // 110 口径（以现库为准）：scheduled_ai_runs.direction 现库为 varchar(255)，文件里的 varchar(32) 不执行；
    // 目标对象（ai_template 列 / direction 列 / scheduled_ai_runs 表）已存在即整体跳过，不做 MODIFY。
    await applyMigration(connection, join(__dirname, '..', 'migrations', '110AddScheduledPlanAiAnalysis.sql'));

    // 全局提示系统：待办计划提醒时间点配置（幂等）
    try {
      const planRemindStatements = parseSqlFile(join(__dirname, '..', 'migrations', '111AddPlanRemindTimesConfig.sql'));
      for (const stmt of planRemindStatements) {
        await connection.execute(stmt);
      }
      logger.info('111AddPlanRemindTimesConfig.sql 迁移完成（待办计划提醒时间点 plan_remind_times）');
    } catch (error: any) {
      logger.warn('111 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 网格交易冻结数量：stock_pool 新增 grid_frozen_qty 列（幂等）
    try {
      const gridFrozenQtyStatements = parseSqlFile(join(__dirname, '..', 'migrations', '112AddGridFrozenQty.sql'));
      for (const stmt of gridFrozenQtyStatements) {
        await connection.execute(stmt);
      }
      logger.info('112AddGridFrozenQty.sql 迁移完成（网格交易冻结数量 grid_frozen_qty）');
    } catch (error: any) {
      logger.warn('112 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 关注事件持续关注到期时间：investment_events 新增 follow_expire_at 列 + 存量回填
    try {
      const followExpireStatements = parseSqlFile(join(__dirname, '..', 'migrations', '113AddFollowExpireToInvestmentEvents.sql'));
      for (const stmt of followExpireStatements) {
        await connection.execute(stmt);
      }
      logger.info('113AddFollowExpireToInvestmentEvents.sql 迁移完成（关注到期时间 follow_expire_at）');
    } catch (error: any) {
      logger.warn('113 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 评估条件数据字典新增"均线38战法"（strategy_ma38，幂等）
    try {
      const ma38StrategyStatements = parseSqlFile(join(__dirname, '..', 'migrations', '114AddMa38StrategyAssessmentCondition.sql'));
      for (const stmt of ma38StrategyStatements) {
        await connection.execute(stmt);
      }
      logger.info('114AddMa38StrategyAssessmentCondition.sql 迁移完成（评估条件新增"均线38战法" strategy_ma38）');
    } catch (error: any) {
      logger.warn('114 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 智能体新增 temperature / max_tokens 可配置字段
    try {
      const aiModeTempStatements = parseSqlFile(join(__dirname, '..', 'migrations', '115AddAiModeTemperatureMaxTokens.sql'));
      for (const stmt of aiModeTempStatements) {
        await connection.execute(stmt);
      }
      logger.info('115AddAiModeTemperatureMaxTokens.sql 迁移完成（ai_modes temperature/max_tokens）');
    } catch (error: any) {
      logger.warn('115 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // AI 运行记录 token 用量 + 模型单价
    try {
      const aiUsageStatements = parseSqlFile(join(__dirname, '..', 'migrations', '116AddAiRunUsageAndModelPrice.sql'));
      for (const stmt of aiUsageStatements) {
        await connection.execute(stmt);
      }
      logger.info('116AddAiRunUsageAndModelPrice.sql 迁移完成（ai_mode_runs usage/cost + ai_models 单价）');
    } catch (error: any) {
      logger.warn('116 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 智能体-技能绑定中间表（ai_mode_skills + 回填）
    try {
      const aiModeSkillStatements = parseSqlFile(join(__dirname, '..', 'migrations', '117CreateAiModeSkills.sql'));
      for (const stmt of aiModeSkillStatements) {
        await connection.execute(stmt);
      }
      logger.info('117CreateAiModeSkills.sql 迁移完成（ai_mode_skills 中间表 + skill_ids 回填）');
    } catch (error: any) {
      logger.warn('117 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 战法管理系统：strategies 表 + trading_rounds.strategy_id + 内置战法播种（幂等）
    try {
      const strategyStatements = parseSqlFile(join(__dirname, '..', 'migrations', '118AddStrategies.sql'));
      for (const stmt of strategyStatements) {
        await connection.execute(stmt);
      }
      logger.info('118AddStrategies.sql 迁移完成（战法管理表 strategies + trading_rounds.strategy_id + 内置战法播种）');
    } catch (error: any) {
      logger.warn('118 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 战法契约：strategies 加输入/输出字段/契约备注列 + 内置战法契约播种（幂等）
    try {
      const contractStatements = parseSqlFile(join(__dirname, '..', 'migrations', '119AddStrategyContract.sql'));
      for (const stmt of contractStatements) {
        await connection.execute(stmt);
      }
      logger.info('119AddStrategyContract.sql 迁移完成（strategies 契约列 + 内置战法契约播种）');
    } catch (error: any) {
      logger.warn('119 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 渠道商持仓检查 智能体 / 大模型常用配置（幂等）
    try {
      const chAiConfigStatements = parseSqlFile(join(__dirname, '..', 'migrations', '120AddChannelHoldingAiModeConfig.sql'));
      for (const stmt of chAiConfigStatements) {
        await connection.execute(stmt);
      }
      logger.info('120AddChannelHoldingAiModeConfig.sql 迁移完成（channel_holding_ai_mode_id / channel_holding_ai_model_id）');
    } catch (error: any) {
      logger.warn('120 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 止盈止损新增回落卖出百分比字段：stock_pool 新增 pullback_sell_percent 列（幂等）
    try {
      const pullbackPctStatements = parseSqlFile(join(__dirname, '..', 'migrations', '121AddPullbackSellPercent.sql'));
      for (const stmt of pullbackPctStatements) {
        await connection.execute(stmt);
      }
      logger.info('121AddPullbackSellPercent.sql 迁移完成（止盈止损回落卖出百分比 pullback_sell_percent）');
    } catch (error: any) {
      logger.warn('121 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 网格交易推荐参数：sys_configs 新增 grid_trading_amount 金额配置（幂等）
    try {
      const gridAmountStatements = parseSqlFile(join(__dirname, '..', 'migrations', '122AddGridAmountConfig.sql'));
      for (const stmt of gridAmountStatements) {
        await connection.execute(stmt);
      }
      logger.info('122AddGridAmountConfig.sql 迁移完成（网格交易金额 grid_trading_amount）');
    } catch (error: any) {
      logger.warn('122 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 网格交易价格下限：stock_pool 新增 grid_price_lower_limit 列（幂等）
    try {
      const gridLowerLimitStatements = parseSqlFile(join(__dirname, '..', 'migrations', '123AddGridPriceLowerLimit.sql'));
      for (const stmt of gridLowerLimitStatements) {
        await connection.execute(stmt);
      }
      logger.info('123AddGridPriceLowerLimit.sql 迁移完成（网格交易价格下限 grid_price_lower_limit）');
    } catch (error: any) {
      logger.warn('123 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 内置 MACD战法：strategies 播种 + 契约播种 + 评估条件字典（幂等）
    try {
      const macdStrategyStatements = parseSqlFile(join(__dirname, '..', 'migrations', '124AddMacdStrategy.sql'));
      for (const stmt of macdStrategyStatements) {
        await connection.execute(stmt);
      }
      logger.info('124AddMacdStrategy.sql 迁移完成（内置 MACD战法播种 + 契约 + 评估条件字典 strategy_macd）');
    } catch (error: any) {
      logger.warn('124 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 内置 MACD快速战法（6/13/5）：strategies 播种 + 契约播种 + 评估条件字典（幂等）
    try {
      const macdFastStrategyStatements = parseSqlFile(join(__dirname, '..', 'migrations', '125AddMacdFastStrategy.sql'));
      for (const stmt of macdFastStrategyStatements) {
        await connection.execute(stmt);
      }
      logger.info('125AddMacdFastStrategy.sql 迁移完成（内置 MACD快速战法播种 + 契约 + 评估条件字典 strategy_macd_fast）');
    } catch (error: any) {
      logger.warn('125 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 板块热度积分表 + 有效期配置播种（幂等）
    try {
      const sectorHeatStatements = parseSqlFile(join(__dirname, '..', 'migrations', '127CreateSectorHeatScores.sql'));
      for (const stmt of sectorHeatStatements) {
        await connection.execute(stmt);
      }
      logger.info('127CreateSectorHeatScores.sql 迁移完成（sector_heat_scores 表 + sector_heat_valid_days=16 配置）');
    } catch (error: any) {
      logger.warn('127 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 止盈止损-止损价来源字段（个人复盘一键填充记忆，幂等）
    try {
      const stopLossSourceStatements = parseSqlFile(join(__dirname, '..', 'migrations', '128AddStopLossSource.sql'));
      for (const stmt of stopLossSourceStatements) {
        await connection.execute(stmt);
      }
      logger.info('128AddStopLossSource.sql 迁移完成（stock_pool.stop_loss_source 列）');
    } catch (error: any) {
      logger.warn('128 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 周分析定时汇总结果表（每交易日10点定时生成 + 手动落库，幂等）
    try {
      const weeklyAnalysisStatements = parseSqlFile(join(__dirname, '..', 'migrations', '130AddWeeklyAnalysisRuns.sql'));
      for (const stmt of weeklyAnalysisStatements) {
        await connection.execute(stmt);
      }
      logger.info('130AddWeeklyAnalysisRuns.sql 迁移完成（weekly_analysis_runs 表）');
    } catch (error: any) {
      logger.warn('130 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 板块改造：stock_pool.industry 扩列为 varchar(512)，语义由行业字典改为板块名多选（幂等）
    try {
      const sectorStatements = parseSqlFile(join(__dirname, '..', 'migrations', '131ExtendIndustryToSector.sql'));
      for (const stmt of sectorStatements) {
        await connection.execute(stmt);
      }
      logger.info('131ExtendIndustryToSector.sql 迁移完成（stock_pool.industry 行业→板块，varchar(512)）');
    } catch (error: any) {
      logger.warn('131 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 关注股评分分级：watchlist 新增 watch_score 累计积分 + watch_level 派生级别（幂等）
    try {
      const watchScoreStatements = parseSqlFile(join(__dirname, '..', 'migrations', '132AddWatchScore.sql'));
      for (const stmt of watchScoreStatements) {
        await connection.execute(stmt);
      }
      logger.info('132AddWatchScore.sql 迁移完成（关注股评分分级 watch_score/watch_level）');
    } catch (error: any) {
      logger.warn('132 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 股票类型数据字典（stock_type：普通股票/主力股票，幂等）
    try {
      const stockTypeDictStatements = parseSqlFile(join(__dirname, '..', 'migrations', '133AddStockTypeDict.sql'));
      for (const stmt of stockTypeDictStatements) {
        await connection.execute(stmt);
      }
      logger.info('133AddStockTypeDict.sql 迁移完成（股票类型数据字典 stock_type）');
    } catch (error: any) {
      logger.warn('133 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // stock_pool 新增股票类型列（stock_type，默认普通股票 NORMAL，幂等）
    try {
      const stockTypeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '134AddStockTypeToStockPool.sql'));
      for (const stmt of stockTypeStatements) {
        await connection.execute(stmt);
      }
      logger.info('134AddStockTypeToStockPool.sql 迁移完成（stock_pool.stock_type 列）');
    } catch (error: any) {
      logger.warn('134 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 板块38战法评分表（sector_ma38_score，个人复盘落库+板块综合排序，幂等）
    try {
      const ma38ScoreStatements = parseSqlFile(join(__dirname, '..', 'migrations', '135AddSectorMa38Score.sql'));
      for (const stmt of ma38ScoreStatements) {
        await connection.execute(stmt);
      }
      logger.info('135AddSectorMa38Score.sql 迁移完成（板块38战法评分表 sector_ma38_score）');
    } catch (error: any) {
      logger.warn('135 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 定时AI盯盘 direction 列加宽：LLM 可能输出超 32 字的方向长文本，VARCHAR(32) 触发 Data too long（幂等）
    try {
      const dirWidthStatements = parseSqlFile(join(__dirname, '..', 'migrations', '136AddScheduledAiRunDirectionWidth.sql'));
      for (const stmt of dirWidthStatements) {
        await connection.execute(stmt);
      }
      logger.info('136AddScheduledAiRunDirectionWidth.sql 迁移完成（scheduled_ai_runs.direction → varchar(255)）');
    } catch (error: any) {
      logger.warn('136 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 板块38战法评分表新增板块K线序列列（点击板块名弹窗渲染K线+MA3/MA8，幂等）
    try {
      const ma38KlineStatements = parseSqlFile(join(__dirname, '..', 'migrations', '137AddSectorMa38Kline.sql'));
      for (const stmt of ma38KlineStatements) {
        await connection.execute(stmt);
      }
      logger.info('137AddSectorMa38Kline.sql 迁移完成（sector_ma38_score.kline_json 列）');
    } catch (error: any) {
      logger.warn('137 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 概念板块新增全市场真实成分股数列（板块38面板显示真实成分数，缺失自动回填）
    try {
      const stockCountStatements = parseSqlFile(join(__dirname, '..', 'migrations', '138AddConceptBoardStockCount.sql'));
      for (const stmt of stockCountStatements) {
        await connection.execute(stmt);
      }
      logger.info('138AddConceptBoardStockCount.sql 迁移完成（concept_boards.stock_count 列）');
    } catch (error: any) {
      logger.warn('138 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 战法方向明细表（每股×每战法最新「看涨/看跌」方向，供个股详情与首页多空模块查询）
    try {
      const strategyDirectionStatements = parseSqlFile(join(__dirname, '..', 'migrations', '139AddStockStrategyDirection.sql'));
      for (const stmt of strategyDirectionStatements) {
        await connection.execute(stmt);
      }
      logger.info('139AddStockStrategyDirection.sql 迁移完成（stock_strategy_direction 表）');
    } catch (error: any) {
      logger.warn('139 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 备忘录表（个人复盘「添加备忘」用的无固定日期记录，幂等）
    try {
      const memosStatements = parseSqlFile(join(__dirname, '..', 'migrations', '140AddMemosTable.sql'));
      for (const stmt of memosStatements) {
        await connection.execute(stmt);
      }
      logger.info('140AddMemosTable.sql 迁移完成（memos 备忘录表）');
    } catch (error: any) {
      logger.warn('140 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 取消「月」概念：monthly_sector_selections 改为用户级单一选择（删 year/month 列与旧索引）
    try {
      const sectorNoMonthStatements = parseSqlFile(join(__dirname, '..', 'migrations', '141RemoveMonthFromMonthlySectorSelections.sql'));
      for (const stmt of sectorNoMonthStatements) {
        await connection.execute(stmt);
      }
      logger.info('141RemoveMonthFromMonthlySectorSelections.sql 迁移完成（投资板块取消按月）');
    } catch (error: any) {
      logger.warn('141 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 登录后自动查询板块38评分开关（sys_configs.ma38_auto_query，分组 sector）
    try {
      const ma38AutoQueryStatements = parseSqlFile(join(__dirname, '..', 'migrations', '142AddMa38AutoQueryConfig.sql'));
      for (const stmt of ma38AutoQueryStatements) {
        await connection.execute(stmt);
      }
      logger.info('142AddMa38AutoQueryConfig.sql 迁移完成（登录后自动查询板块评分开关）');
    } catch (error: any) {
      logger.warn('142 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 143：sector_ma38_score.data_source 列（幂等：列已存在则整体跳过）
    await applyMigration(connection, join(__dirname, '..', 'migrations', '143AddSectorMa38DataSource.sql'));

    // 股票类价格统一 2 位小数（ETF/可转债保留 3 位，列定义保持不变）
    try {
      const priceScaleStatements = parseSqlFile(join(__dirname, '..', 'migrations', '144NormalizeStockPriceTo2Digits.sql'));
      for (const stmt of priceScaleStatements) {
        await connection.execute(stmt);
      }
      logger.info('144NormalizeStockPriceTo2Digits.sql 迁移完成（股票价格归一 2 位）');
    } catch (error: any) {
      logger.warn('144 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 板块热度有效期 16 → 9 天（sys_configs.sector_heat_valid_days，幂等）
    try {
      const heatValidDaysStatements = parseSqlFile(join(__dirname, '..', 'migrations', '145SetSectorHeatValidDays9.sql'));
      for (const stmt of heatValidDaysStatements) {
        await connection.execute(stmt);
      }
      logger.info('145SetSectorHeatValidDays9.sql 迁移完成（板块热度有效期 9 天）');
    } catch (error: any) {
      logger.warn('145 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 首页网格交易监控字段：stock_pool 新增即将买入/卖出价、监控最新价、触发标记、最后检查时间（幂等）
    try {
      const gridMonitorStatements = parseSqlFile(join(__dirname, '..', 'migrations', '146AddGridTradingMonitor.sql'));
      for (const stmt of gridMonitorStatements) {
        await connection.execute(stmt);
      }
      logger.info('146AddGridTradingMonitor.sql 迁移完成（首页网格交易监控字段）');
    } catch (error: any) {
      logger.warn('146 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 数据源黑白名单管理字典（news_source_blacklist / news_source_whitelist，资讯来源过滤，幂等）
    try {
      const newsSourceDictStatements = parseSqlFile(join(__dirname, '..', 'migrations', '147AddNewsSourceDicts.sql'));
      for (const stmt of newsSourceDictStatements) {
        await connection.execute(stmt);
      }
      logger.info('147AddNewsSourceDicts.sql 迁移完成（数据源黑白名单管理字典）');
    } catch (error: any) {
      logger.warn('147 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 内置 OBV能量潮战法：strategies 播种 + 契约播种 + 评估条件字典（幂等）
    try {
      const obvStrategyStatements = parseSqlFile(join(__dirname, '..', 'migrations', '148AddObvStrategy.sql'));
      for (const stmt of obvStrategyStatements) {
        await connection.execute(stmt);
      }
      logger.info('148AddObvStrategy.sql 迁移完成（内置 OBV能量潮战法播种 + 契约 + 评估条件字典 strategy_obv）');
    } catch (error: any) {
      logger.warn('148 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 内置 RSI相对强弱战法：strategies 播种 + 契约播种 + 评估条件字典（幂等）
    try {
      const rsiStrategyStatements = parseSqlFile(join(__dirname, '..', 'migrations', '149AddRsiStrategy.sql'));
      for (const stmt of rsiStrategyStatements) {
        await connection.execute(stmt);
      }
      logger.info('149AddRsiStrategy.sql 迁移完成（内置 RSI相对强弱战法播种 + 契约 + 评估条件字典 strategy_rsi）');
    } catch (error: any) {
      logger.warn('149 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 网格交易策略模式重构：trading_strategy 字典旧值清除（532/352）+ 平衡木/跷跷板两种模式
    // + grid_status_factors 更新为平衡木等比缩放系数 + 新增 grid_seesaw_factors 跷跷板不对称系数
    try {
      const gridStrategyModesStatements = parseSqlFile(join(__dirname, '..', 'migrations', '150AddGridStrategyModes.sql'));
      for (const stmt of gridStrategyModesStatements) {
        await connection.execute(stmt);
      }
      logger.info('150AddGridStrategyModes.sql 迁移完成（网格交易策略模式重构：平衡木 + 跷跷板）');
    } catch (error: any) {
      logger.warn('150 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 周复盘表：weekly_reviews（每用户每周一条主记录）+ weekly_review_stocks（个股决策）
    try {
      const weeklyReviewStatements = parseSqlFile(join(__dirname, '..', 'migrations', '151AddWeeklyReviews.sql'));
      for (const stmt of weeklyReviewStatements) {
        await connection.execute(stmt);
      }
      logger.info('151AddWeeklyReviews.sql 迁移完成（周复盘：weekly_reviews / weekly_review_stocks 表）');
    } catch (error: any) {
      logger.warn('151 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 聊天窗口：chat_conversations（会话）+ chat_messages（消息）+ 常用设置两条配置
    try {
      const chatStatements = parseSqlFile(join(__dirname, '..', 'migrations', '153AddChatTables.sql'));
      for (const stmt of chatStatements) {
        await connection.execute(stmt);
      }
      logger.info('153AddChatTables.sql 迁移完成（聊天：chat_conversations / chat_messages + chat_ai_mode_id 配置）');
    } catch (error: any) {
      logger.warn('153 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 前端埋点：analytics_events（行为事件表）
    try {
      const analyticsStatements = parseSqlFile(join(__dirname, '..', 'migrations', '154AddAnalyticsEvents.sql'));
      for (const stmt of analyticsStatements) {
        await connection.execute(stmt);
      }
      logger.info('154AddAnalyticsEvents.sql 迁移完成（埋点：analytics_events 表）');
    } catch (error: any) {
      logger.warn('154 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 埋点总开关配置：analytics_enabled（常用设置里可视化控制）
    try {
      const analyticsCfgStatements = parseSqlFile(join(__dirname, '..', 'migrations', '155AddAnalyticsEnabledConfig.sql'));
      for (const stmt of analyticsCfgStatements) {
        await connection.execute(stmt);
      }
      logger.info('155AddAnalyticsEnabledConfig.sql 迁移完成（埋点开关 analytics_enabled）');
    } catch (error: any) {
      logger.warn('155 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 日内做T：主记录表 + 成交明细表（只读持仓、不回写快照，幂等）
    try {
      const dotRecordsStatements = parseSqlFile(join(__dirname, '..', 'migrations', '156CreateIntradayTRecords.sql'));
      for (const stmt of dotRecordsStatements) {
        await connection.execute(stmt);
      }
      logger.info('156CreateIntradayTRecords.sql 迁移完成（intraday_t_records / intraday_t_fills）');
    } catch (error: any) {
      logger.warn('156 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 日内做T：条件单标记操作流水（幂等）
    try {
      const dotConditionStatements = parseSqlFile(join(__dirname, '..', 'migrations', '157CreateIntradayTConditionLogs.sql'));
      for (const stmt of dotConditionStatements) {
        await connection.execute(stmt);
      }
      logger.info('157CreateIntradayTConditionLogs.sql 迁移完成（intraday_t_condition_logs）');
    } catch (error: any) {
      logger.warn('157 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 日内做T：费率/阈值配置（group=do_t，幂等）
    try {
      const dotConfigStatements = parseSqlFile(join(__dirname, '..', 'migrations', '158AddDoTConfigs.sql'));
      for (const stmt of dotConfigStatements) {
        await connection.execute(stmt);
      }
      logger.info('158AddDoTConfigs.sql 迁移完成（10 项 do_t 费率/阈值配置）');
    } catch (error: any) {
      logger.warn('158 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 日内做T：监听名单表（「准备做T」股票，软删后恢复原行）+ 名单上限配置（幂等）
    try {
      const dotWatchStatements = parseSqlFile(join(__dirname, '..', 'migrations', '159CreateDoTWatchStocks.sql'));
      for (const stmt of dotWatchStatements) {
        await connection.execute(stmt);
      }
      logger.info('159CreateDoTWatchStocks.sql 迁移完成（do_t_watch_stocks / do_t_watch_max）');
    } catch (error: any) {
      logger.warn('159 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 日内做T：监听名单「监听时段」（时长档位 + 到期窗口 + 索引 + 2 项配置；重复执行时列/索引已存在会报 1060/1061）
    try {
      const dotWatchWindowStatements = parseSqlFile(join(__dirname, '..', 'migrations', '160AddDoTWatchMonitorWindow.sql'));
      for (const stmt of dotWatchWindowStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('160AddDoTWatchMonitorWindow.sql 迁移完成（monitor 时段字段 / idx_dot_watch_active）');
    } catch (error: any) {
      logger.warn('160 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // ============================================================
    // 161：盘中做T提醒表（历史缺口补注册）
    // 为什么单独补：该 SQL 文件早已存在，但本文件从未注册，重新初始化库时不会被执行，
    // 依赖它的盘中提醒查询会直接 Failed query。本批与「迁移覆盖率自检」一起修掉这个机制缺口。
    // 幂等：文件内为 CREATE TABLE IF NOT EXISTS。
    // ============================================================
    try {
      const intradayAlertsStatements = parseSqlFile(join(__dirname, '..', 'migrations', '161CreateIntradayTAlerts.sql'));
      for (const stmt of intradayAlertsStatements) {
        await connection.execute(stmt);
      }
      logger.info('161CreateIntradayTAlerts.sql 迁移完成（intraday_t_alerts）');
    } catch (error: any) {
      // 本批新增的迁移失败必须显式失败，不再静默跳过（静默跳过曾导致后续建表缺失）
      logger.error('161 迁移执行失败:', error.message);
      throw error;
    }

    // ============================================================
    // 162~165：AI 工作流 P0 B1（表结构 + 只读工具注册表 + 灰度配置）
    // 幂等口径：162/163/164 为 CREATE TABLE IF NOT EXISTS，
    //           164/165 的 seed 为 INSERT ... ON DUPLICATE KEY UPDATE。
    // 失败策略：任一文件失败即抛错终止（不静默跳过），由外层 catch 统一 process.exit(1)。
    // ============================================================
    // 逐块显式注册（不使用循环 + 变量拼路径）：覆盖率自检靠正则识别本文件里
    // 「join(__dirname, '..', 'migrations', '文件名')」这类字面量调用，用变量会让自检误判"未注册"。
    try {
      const aiWorkflowTablesStatements = parseSqlFile(join(__dirname, '..', 'migrations', '162CreateAiWorkflowTables.sql'));
      for (const stmt of aiWorkflowTablesStatements) {
        await connection.execute(stmt);
      }
      logger.info('162CreateAiWorkflowTables.sql 迁移完成（AI 工作流定义/版本/节点三表）');
    } catch (error: any) {
      logger.error('162 迁移执行失败:', error.message);
      throw error;
    }

    try {
      const aiWorkflowRunStatements = parseSqlFile(join(__dirname, '..', 'migrations', '163CreateAiWorkflowRunTables.sql'));
      for (const stmt of aiWorkflowRunStatements) {
        await connection.execute(stmt);
      }
      logger.info('163CreateAiWorkflowRunTables.sql 迁移完成（AI 工作流执行记录/节点 trace 两表）');
    } catch (error: any) {
      logger.error('163 迁移执行失败:', error.message);
      throw error;
    }

    try {
      const aiToolsStatements = parseSqlFile(join(__dirname, '..', 'migrations', '164CreateAiTools.sql'));
      for (const stmt of aiToolsStatements) {
        await connection.execute(stmt);
      }
      logger.info('164CreateAiTools.sql 迁移完成（只读工具注册表 ai_tools + 12 条 seed）');
    } catch (error: any) {
      logger.error('164 迁移执行失败:', error.message);
      throw error;
    }

    try {
      const aiWorkflowConfigStatements = parseSqlFile(join(__dirname, '..', 'migrations', '165SeedAiWorkflowConfigs.sql'));
      for (const stmt of aiWorkflowConfigStatements) {
        await connection.execute(stmt);
      }
      logger.info('165SeedAiWorkflowConfigs.sql 迁移完成（AI 工作流 8 个灰度/执行参数）');
    } catch (error: any) {
      logger.error('165 迁移执行失败:', error.message);
      throw error;
    }

    try {
      // 167：股票测评工作流定义 seed（1 版本 + 7 节点）；编号 166 留给后续 B5 灰度补充，stock_eval_v1 从 167 起
      const stockEvalWorkflowStatements = parseSqlFile(join(__dirname, '..', 'migrations', '167SeedStockEvalWorkflow.sql'));
      for (const stmt of stockEvalWorkflowStatements) {
        await connection.execute(stmt);
      }
      logger.info('167SeedStockEvalWorkflow.sql 迁移完成（stock_eval_v1 定义 seed）');
    } catch (error: any) {
      logger.error('167 迁移执行失败:', error.message);
      throw error;
    }

    try {
      // 168：C-D 运行期列 + 变量快照表 + 幂等表。逐条执行，1060/1061 视为「已存在」跳过，保证可重跑
      const aiWorkflowRuntimeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '168AddAiWorkflowRuntimeColumns.sql'));
      for (const stmt of aiWorkflowRuntimeStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) {
            logger.warn(`168 跳过已存在的列/索引: ${error.message}`);
            continue;
          }
          throw error;
        }
      }
      logger.info('168AddAiWorkflowRuntimeColumns.sql 迁移完成（shadow_mode/迭代列/变量快照/幂等表）');
    } catch (error: any) {
      logger.error('168 迁移执行失败:', error.message);
      throw error;
    }

    try {
      // 169：M1 第 1 条业务链路——投资事件解读工作流定义 seed + 单流程开关；全部 ON DUPLICATE KEY UPDATE，可重跑
      const investmentEventWorkflowStatements = parseSqlFile(join(__dirname, '..', 'migrations', '169SeedInvestmentEventWorkflow.sql'));
      for (const stmt of investmentEventWorkflowStatements) {
        await connection.execute(stmt);
      }
      logger.info('169SeedInvestmentEventWorkflow.sql 迁移完成（investment_event_v1 定义 seed + 单流程开关）');
    } catch (error: any) {
      logger.error('169 迁移执行失败:', error.message);
      throw error;
    }

    try {
      // 170：M1 第 2 条业务链路——定时 AI 盯盘工作流定义 seed + 单流程开关；全部 ON DUPLICATE KEY UPDATE，可重跑
      const scheduledAiWatchWorkflowStatements = parseSqlFile(join(__dirname, '..', 'migrations', '170SeedScheduledAiWatchWorkflow.sql'));
      for (const stmt of scheduledAiWatchWorkflowStatements) {
        await connection.execute(stmt);
      }
      logger.info('170SeedScheduledAiWatchWorkflow.sql 迁移完成（scheduled_ai_watch_v1 定义 seed + 单流程开关）');
    } catch (error: any) {
      logger.error('170 迁移执行失败:', error.message);
      throw error;
    }

    try {
      // 171：scheduled_ai_runs 同日唯一约束（软删感知生成列 + 唯一索引），修复并发 check-then-act 双写
      // 逐条执行，1060/1061 视为「已存在」跳过，保证可重跑
      const scheduledAiRunsUniqueStatements = parseSqlFile(join(__dirname, '..', 'migrations', '171AddScheduledAiRunsActiveUnique.sql'));
      for (const stmt of scheduledAiRunsUniqueStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) {
            logger.warn(`171 跳过已存在的列/索引: ${error.message}`);
            continue;
          }
          throw error;
        }
      }
      logger.info('171AddScheduledAiRunsActiveUnique.sql 迁移完成（active_uniq_key 生成列 + 唯一索引）');
    } catch (error: any) {
      logger.error('171 迁移执行失败:', error.message);
      throw error;
    }

    try {
      // 172：热点周度复盘工作流定义 seed + 单流程开关（M1 第 3 条）
      const weeklyReviewWorkflowStatements = parseSqlFile(join(__dirname, '..', 'migrations', '172SeedHotspotWeeklyReviewWorkflow.sql'));
      for (const stmt of weeklyReviewWorkflowStatements) {
        await connection.execute(stmt);
      }
      logger.info('172SeedHotspotWeeklyReviewWorkflow.sql 迁移完成（hotspot_weekly_review_v1 定义 seed + 单流程开关）');
    } catch (error: any) {
      logger.error('172 迁移执行失败:', error.message);
      throw error;
    }

    try {
      // 173：写节点账本 ai_workflow_write_ledger（M2 写副作用能力）
      const writeLedgerStatements = parseSqlFile(join(__dirname, '..', 'migrations', '173AddAiWorkflowWriteLedger.sql'));
      for (const stmt of writeLedgerStatements) {
        await connection.execute(stmt);
      }
      logger.info('173AddAiWorkflowWriteLedger.sql 迁移完成（行级写幂等账本）');
    } catch (error: any) {
      logger.error('173 迁移执行失败:', error.message);
      throw error;
    }

    // 174：stock_pool 有效行唯一约束（软删行不参与去重）
    try {
      const stockPoolUniqueStatements = parseSqlFile(join(__dirname, '..', 'migrations', '174AddStockPoolActiveUnique.sql'));
      for (const stmt of stockPoolUniqueStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 1060=列已存在，1061=索引已存在 → 幂等重跑直接跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('174AddStockPoolActiveUnique.sql 迁移完成（stock_pool 有效行唯一约束）');
    } catch (error: any) {
      logger.error('174 迁移执行失败:', error.message);
      throw error;
    }

    // 175：人工确认待办 ai_workflow_approvals（C-F approval）
    try {
      const approvalStatements = parseSqlFile(join(__dirname, '..', 'migrations', '175CreateAiWorkflowApprovals.sql'));
      for (const stmt of approvalStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 1060=列已存在，1061=索引已存在 → 幂等重跑直接跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('175CreateAiWorkflowApprovals.sql 迁移完成（人工确认待办 + 审计）');
    } catch (error: any) {
      logger.error('175 迁移执行失败:', error.message);
      throw error;
    }

    // 176：提示词资产库 + step trace 的提示词版本列（C-F prompt）
    try {
      const promptAssetStatements = parseSqlFile(join(__dirname, '..', 'migrations', '176CreateAiPromptAssets.sql'));
      for (const stmt of promptAssetStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 1060=列已存在，1061=索引已存在 → 幂等重跑直接跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('176CreateAiPromptAssets.sql 迁移完成（提示词资产/版本 + run 版本记录列）');
    } catch (error: any) {
      logger.error('176 迁移执行失败:', error.message);
      throw error;
    }

    // 180：热点风向查询工作流 hotspot_query_v1 + 写节点业务批次幂等表（M2 第 1 条）
    try {
      const hotspotQueryStatements = parseSqlFile(join(__dirname, '..', 'migrations', '180SeedHotspotQueryWorkflow.sql'));
      for (const stmt of hotspotQueryStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 1060=列已存在，1061=索引已存在 → 幂等重跑直接跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('180SeedHotspotQueryWorkflow.sql 迁移完成（hotspot_query_v1 定义 seed + 写批次幂等表 + 双开关）');
    } catch (error: any) {
      logger.error('180 迁移执行失败:', error.message);
      throw error;
    }

    // 181：写批次占位清理（保留期配置 + created_at 索引）（M2 缺口 1 修复）
    try {
      const writeClaimsCleanupStatements = parseSqlFile(join(__dirname, '..', 'migrations', '181AddWriteClaimsCleanupConfig.sql'));
      for (const stmt of writeClaimsCleanupStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 1060=列已存在，1061=索引已存在 → 幂等重跑直接跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('181AddWriteClaimsCleanupConfig.sql 迁移完成（写批次占位保留期 + created_at 索引）');
    } catch (error: any) {
      logger.error('181 迁移执行失败:', error.message);
      throw error;
    }

    // 182：关注股购入检查工作流 watchlist_purchase_v1 + 单流程开关（M2 第 2 条）
    try {
      const watchlistPurchaseStatements = parseSqlFile(join(__dirname, '..', 'migrations', '182SeedWatchlistPurchaseWorkflow.sql'));
      for (const stmt of watchlistPurchaseStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时 DDL 可能返回已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('182SeedWatchlistPurchaseWorkflow.sql 迁移完成（watchlist_purchase_v1 定义 seed + 单流程开关）');
    } catch (error: any) {
      logger.error('182 迁移执行失败:', error.message);
      throw error;
    }

    // 183：渠道商持仓检查工作流 channel_holding_v1 + 单流程开关（M2 第 3 条）
    try {
      const channelHoldingStatements = parseSqlFile(join(__dirname, '..', 'migrations', '183SeedChannelHoldingWorkflow.sql'));
      for (const stmt of channelHoldingStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时 DDL 可能返回已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('183SeedChannelHoldingWorkflow.sql 迁移完成（channel_holding_v1 定义 seed + 单流程开关）');
    } catch (error: any) {
      logger.error('183 迁移执行失败:', error.message);
      throw error;
    }

    // 184：复盘总览工作流 review_overview_v1 + 单流程开关（M3 第 1 条）
    try {
      const reviewOverviewStatements = parseSqlFile(join(__dirname, '..', 'migrations', '184SeedReviewOverviewWorkflow.sql'));
      for (const stmt of reviewOverviewStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时 DDL 可能返回已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('184SeedReviewOverviewWorkflow.sql 迁移完成（review_overview_v1 定义 seed + 单流程开关）');
    } catch (error: any) {
      logger.error('184 迁移执行失败:', error.message);
      throw error;
    }

    // 185：复盘逐股工作流 review_stock_v1 + 单流程开关（M3 第 2 条）
    try {
      const reviewStockStatements = parseSqlFile(join(__dirname, '..', 'migrations', '185SeedReviewStockWorkflow.sql'));
      for (const stmt of reviewStockStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时 DDL 可能返回已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('185SeedReviewStockWorkflow.sql 迁移完成（review_stock_v1 定义 seed + 单流程开关）');
    } catch (error: any) {
      logger.error('185 迁移执行失败:', error.message);
      throw error;
    }

    // 186：工作流操作审计表（U3 后端留痕）
    try {
      const auditLogStatements = parseSqlFile(join(__dirname, '..', 'migrations', '186CreateAiWorkflowAuditLogs.sql'));
      for (const stmt of auditLogStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时 DDL 可能返回已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('186CreateAiWorkflowAuditLogs.sql 迁移完成（ai_workflow_audit_logs）');
    } catch (error: any) {
      logger.error('186 迁移执行失败:', error.message);
      throw error;
    }

    // 187：日级配额闸门配置项（默认空 = 不限）
    try {
      const dailyQuotaStatements = parseSqlFile(join(__dirname, '..', 'migrations', '187SeedDailyQuotaConfigs.sql'));
      for (const stmt of dailyQuotaStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('187SeedDailyQuotaConfigs.sql 迁移完成（日级调用/成本上限，默认关）');
    } catch (error: any) {
      logger.error('187 迁移执行失败:', error.message);
      throw error;
    }

    // 188：审计表保留期配置（TTL，默认 365 天）
    try {
      const auditRetentionStatements = parseSqlFile(join(__dirname, '..', 'migrations', '188SeedAiWorkflowAuditRetention.sql'));
      for (const stmt of auditRetentionStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('188SeedAiWorkflowAuditRetention.sql 迁移完成（审计保留天数，默认 365）');
    } catch (error: any) {
      logger.error('188 迁移执行失败:', error.message);
      throw error;
    }

    // 189：日级配额建议值（1000 次 / 15 元，仅填空值）
    try {
      const dailyQuotaStatements = parseSqlFile(join(__dirname, '..', 'migrations', '189SeedDailyQuotaValues.sql'));
      for (const stmt of dailyQuotaStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('189SeedDailyQuotaValues.sql 迁移完成（日级上限 1000 次 / 15 元）');
    } catch (error: any) {
      logger.error('189 迁移执行失败:', error.message);
      throw error;
    }

    // 190：周计划模板去掉目标价占位片段
    try {
      const planTemplateStatements = parseSqlFile(join(__dirname, '..', 'migrations', '190CleanWeeklyPlanTemplateTargetPrice.sql'));
      for (const stmt of planTemplateStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('190CleanWeeklyPlanTemplateTargetPrice.sql 迁移完成（周计划模板去目标价占位）');
    } catch (error: any) {
      logger.error('190 迁移执行失败:', error.message);
      throw error;
    }

    // 191：试运行标记 + 细分错误码承载
    try {
      const trialSceneStatements = parseSqlFile(join(__dirname, '..', 'migrations', '191AddAiWorkflowTrialAndStepErrorCode.sql'));
      for (const stmt of trialSceneStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('191AddAiWorkflowTrialAndStepErrorCode.sql 迁移完成（run_scene / error_code_name）');
    } catch (error: any) {
      logger.error('191 迁移执行失败:', error.message);
      throw error;
    }

    // 192：补齐工作流 LLM 节点缺失的智能体配置行（event / watchlist / weekly，只建行不写值）
    try {
      const workflowAiModeConfigStatements = parseSqlFile(join(__dirname, '..', 'migrations', '192RepairWorkflowAiModeConfigs.sql'));
      for (const stmt of workflowAiModeConfigStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('192RepairWorkflowAiModeConfigs.sql 迁移完成（补齐 event/watchlist/weekly 智能体配置行）');
    } catch (error: any) {
      logger.error('192 迁移执行失败:', error.message);
      throw error;
    }

    // 193：聊天编排 + 本人确认字段
    try {
      const chatOrchestrationStatements = parseSqlFile(join(__dirname, '..', 'migrations', '193AddChatOrchestrationColumns.sql'));
      for (const stmt of chatOrchestrationStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('193AddChatOrchestrationColumns.sql 迁移完成（approval allow_self_approve / chat orchestration_json）');
    } catch (error: any) {
      logger.error('193 迁移执行失败:', error.message);
      throw error;
    }

    // 194：聊天工作流 seed（做T 登记 / 工具桥接 / 大盘广度工具）
    try {
      const chatWorkflowStatements = parseSqlFile(join(__dirname, '..', 'migrations', '194SeedChatWorkflows.sql'));
      for (const stmt of chatWorkflowStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('194SeedChatWorkflows.sql 迁移完成（dot_register_v1 / chat_tool_call_v1 / market.breadth）');
    } catch (error: any) {
      logger.error('194 迁移执行失败:', error.message);
      throw error;
    }

    // 195：聊天工作流编排配置
    try {
      const chatConfigStatements = parseSqlFile(join(__dirname, '..', 'migrations', '195SeedChatOrchestrationConfigs.sql'));
      for (const stmt of chatConfigStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('195SeedChatOrchestrationConfigs.sql 迁移完成（聊天编排配置）');
    } catch (error: any) {
      logger.error('195 迁移执行失败:', error.message);
      throw error;
    }

    // 196：复盘逐股 review_stock_v1 批量内按证券类型分流（v2 发布）
    try {
      const reviewStockBranchStatements = parseSqlFile(join(__dirname, '..', 'migrations', '196SeedReviewStockTypeBranch.sql'));
      for (const stmt of reviewStockBranchStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时 DDL 可能返回已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('196SeedReviewStockTypeBranch.sql 迁移完成（review_stock_v1 v2：批量内 branch 按证券类型分流）');
    } catch (error: any) {
      logger.error('196 迁移执行失败:', error.message);
      throw error;
    }

    // 197：聊天渠道商管理工作流 channel_manage_v1 + 写开关 + 开启聊天编排
    try {
      const channelManageStatements = parseSqlFile(join(__dirname, '..', 'migrations', '197SeedChannelManageWorkflow.sql'));
      for (const stmt of channelManageStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('197SeedChannelManageWorkflow.sql 迁移完成（channel_manage_v1：渠道商/股票新增删除）');
    } catch (error: any) {
      logger.error('197 迁移执行失败:', error.message);
      throw error;
    }

    // 198：统一调度器基础表（任务租约锁 + 执行记录）
    try {
      const schedulerStatements = parseSqlFile(join(__dirname, '..', 'migrations', '198CreateSchedulerTables.sql'));
      for (const stmt of schedulerStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 表已存在视为已落地（CREATE TABLE IF NOT EXISTS 理论上不会走到这里）
          if (error?.errno === 1050) continue;
          throw error;
        }
      }
      logger.info('198CreateSchedulerTables.sql 迁移完成（sys_job_locks / sys_job_runs）');
    } catch (error: any) {
      logger.error('198 迁移执行失败:', error.message);
      throw error;
    }

    // 199：修正渠道商名称错别字（早盘之心 → 早盘之星）
    // 纯数据迁移：库里已没有「早盘之心」视为已生效，避免每次启动重复执行
    await applyMigration(connection, join(__dirname, '..', 'migrations', '199FixChannelNameTypo.sql'), {
      skipWhenSql: "SELECT 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM channels WHERE name = '早盘之心' AND deleted_at IS NULL)",
    });

    // 200：修正渠道商名称与 stock_source 字典不一致（北向大师5号 → 北向大师）
    // 纯数据迁移：库里已没有「北向大师5号」视为已生效，避免每次启动重复执行
    await applyMigration(connection, join(__dirname, '..', 'migrations', '200FixChannelNameNorthMaster5.sql'), {
      skipWhenSql: "SELECT 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM channels WHERE name = '北向大师5号' AND deleted_at IS NULL)",
    });

    // 201：聊天「创建关注事件」工作流 investment_event_create_v1 + 写开关
    try {
      const investmentEventCreateStatements = parseSqlFile(join(__dirname, '..', 'migrations', '201SeedInvestmentEventCreateWorkflow.sql'));
      for (const stmt of investmentEventCreateStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('201SeedInvestmentEventCreateWorkflow.sql 迁移完成（investment_event_create_v1：聊天创建关注事件）');
    } catch (error: any) {
      logger.error('201 迁移执行失败:', error.message);
      throw error;
    }

    // 202：交易前复习（内容 / 已读回执 / 内容版本） + 总开关
    try {
      const preTradeReviewStatements = parseSqlFile(join(__dirname, '..', 'migrations', '202CreatePreTradeReview.sql'));
      for (const stmt of preTradeReviewStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时 DDL 可能返回已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('202CreatePreTradeReview.sql 迁移完成（pre_trade_review_items/reads/meta + 总开关）');
    } catch (error: any) {
      logger.error('202 迁移执行失败:', error.message);
      throw error;
    }

    // 203：11:30 自动退出独立开关
    try {
      const autoLogoutStatements = parseSqlFile(join(__dirname, '..', 'migrations', '203AddTradingDisciplineAutoLogoutConfig.sql'));
      for (const stmt of autoLogoutStatements) {
        await connection.execute(stmt);
      }
      logger.info('203AddTradingDisciplineAutoLogoutConfig.sql 迁移完成（trading_discipline_auto_logout_enabled）');
    } catch (error: any) {
      logger.error('203 迁移执行失败:', error.message);
      throw error;
    }

    // 204：备忘录潜伏规则字段（规则类型 / 适用月份 / 动作 / 板块）
    try {
      const memoRuleStatements = parseSqlFile(join(__dirname, '..', 'migrations', '204AddMemoRuleFields.sql'));
      for (const stmt of memoRuleStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时列已存在（1060），视为已落地跳过
          if (error?.errno === 1060) continue;
          throw error;
        }
      }
      logger.info('204AddMemoRuleFields.sql 迁移完成（memos 潜伏规则字段）');
    } catch (error: any) {
      logger.error('204 迁移执行失败:', error.message);
      throw error;
    }

    // 201（聊天动态化）：ai_tools.form_schema + ai_chat_confirmations + 6 个 WRITE 写工具
    try {
      const chatWriteStatements = parseSqlFile(join(__dirname, '..', 'migrations', '201SeedChatWriteTools.sql'));
      for (const stmt of chatWriteStatements) {
        try {
          // 该文件包含 SET @变量 / PREPARE / EXECUTE，prepared statement 协议不支持，
          // 必须用文本协议 query；否则后续所有迁移（含备忘录事件字段）都会被阻断。
          await connection.query(stmt);
        } catch (error: any) {
          // 重复执行时列/表已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('201SeedChatWriteTools.sql 迁移完成（WRITE 写工具 + 确认单表）');
    } catch (error: any) {
      logger.error('201SeedChatWriteTools 迁移执行失败:', error.message);
      throw error;
    }

    // 205：归档旧固定聊天工作流（dot/channel/investment_event），改走写接口 + 确认单
    try {
      const disableLegacyStatements = parseSqlFile(join(__dirname, '..', 'migrations', '205DisableLegacyChatWorkflows.sql'));
      for (const stmt of disableLegacyStatements) {
        await connection.execute(stmt);
      }
      logger.info('205DisableLegacyChatWorkflows.sql 迁移完成（归档旧聊天工作流）');
    } catch (error: any) {
      logger.error('205DisableLegacyChatWorkflows 迁移执行失败:', error.message);
      throw error;
    }

    // 206：关注列表业务标识（止损破位自动转入关注打标）
    try {
      const watchlistTagStatements = parseSqlFile(join(__dirname, '..', 'migrations', '206AddWatchlistTag.sql'));
      for (const stmt of watchlistTagStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时列/索引已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('206AddWatchlistTag.sql 迁移完成（watchlist.watch_tag）');
    } catch (error: any) {
      logger.error('206AddWatchlistTag 迁移执行失败:', error.message);
      throw error;
    }

    // 207：移除备忘录完成状态（is_done 列与索引）
    try {
      const memoIsDoneDropStatements = parseSqlFile(join(__dirname, '..', 'migrations', '207DropMemoIsDone.sql'));
      for (const stmt of memoIsDoneDropStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时索引/列已不存在（1091），视为已落地跳过
          if (error?.errno === 1091) continue;
          throw error;
        }
      }
      logger.info('207DropMemoIsDone.sql 迁移完成（移除 memos.is_done）');
    } catch (error: any) {
      logger.error('207DropMemoIsDone 迁移执行失败:', error.message);
      throw error;
    }

    // 208：备忘录重定义为「影响交易的事件」（事件日期区间 + 影响方向/说明 + 多标的表）
    try {
      const memoEventStatements = parseSqlFile(join(__dirname, '..', 'migrations', '208AddMemoEventFields.sql'));
      for (const stmt of memoEventStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时列/表已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('208AddMemoEventFields.sql 迁移完成（memos 事件字段 + memo_targets）');
    } catch (error: any) {
      logger.error('208AddMemoEventFields 迁移执行失败:', error.message);
      throw error;
    }

    // 209：复盘总览新增「备忘录上下文」节点（review_overview_v1 v2 发布）
    try {
      const reviewMemoNodeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '209SeedReviewOverviewMemoNode.sql'));
      for (const stmt of reviewMemoNodeStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时节点行已存在（1060/1061）等，视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('209SeedReviewOverviewMemoNode.sql 迁移完成（review_overview_v1 v2 + 备忘录上下文节点）');
    } catch (error: any) {
      logger.error('209SeedReviewOverviewMemoNode 迁移执行失败:', error.message);
      throw error;
    }

    // 210：子工作流调用关系（父子 run 关联，跨层等待续跑用）
    try {
      const parentRunStatements = parseSqlFile(join(__dirname, '..', 'migrations', '210AddWorkflowParentRun.sql'));
      for (const stmt of parentRunStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时列/索引已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('210AddWorkflowParentRun.sql 迁移完成（父子 run 关联）');
    } catch (error: any) {
      logger.error('210AddWorkflowParentRun 迁移执行失败:', error.message);
      throw error;
    }

    // 211：聊天总工作流 chat_master_v1 + 示例子流程 chat_dot_confirm_v1 + 入口开关
    try {
      const chatMasterStatements = parseSqlFile(join(__dirname, '..', 'migrations', '211SeedChatMasterWorkflow.sql'));
      for (const stmt of chatMasterStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时列/表已存在（1060/1061），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('211SeedChatMasterWorkflow.sql 迁移完成（chat_master_v1 / chat_dot_confirm_v1）');
    } catch (error: any) {
      logger.error('211SeedChatMasterWorkflow 迁移执行失败:', error.message);
      throw error;
    }

    // 212：聊天读写全部切换工作流（6 条写子流程 + chat_master_v1 v3 + 写开关 + 入口启用）
    try {
      const chatAllWorkflowStatements = parseSqlFile(join(__dirname, '..', 'migrations', '212SeedChatAllWorkflows.sql'));
      for (const stmt of chatAllWorkflowStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时列/索引已存在（1060/1061/1091），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061 || error?.errno === 1091) continue;
          throw error;
        }
      }
      logger.info('212SeedChatAllWorkflows.sql 迁移完成（聊天读写全部走工作流）');
    } catch (error: any) {
      logger.error('212SeedChatAllWorkflows 迁移执行失败:', error.message);
      throw error;
    }

    // 213：RAG 个人知识库（rag_configs / rag_documents / rag_chunks + knowledge.search 只读工具登记）
    try {
      const ragStatements = parseSqlFile(join(__dirname, '..', 'migrations', '213CreateRagKnowledge.sql'));
      for (const stmt of ragStatements) {
        await connection.execute(stmt);
      }
      logger.info('213CreateRagKnowledge.sql 迁移完成（RAG 个人知识库 + knowledge.search 工具）');
    } catch (error: any) {
      logger.error('213CreateRagKnowledge 迁移执行失败:', error.message);
      throw error;
    }

    // 214：清理智能体-技能绑定中的悬空技能 ID（技能表历史重建残留，幂等）
    try {
      const orphanStatements = parseSqlFile(join(__dirname, '..', 'migrations', '214CleanAiModeSkillOrphans.sql'));
      for (const stmt of orphanStatements) {
        await connection.execute(stmt);
      }
      logger.info('214CleanAiModeSkillOrphans.sql 迁移完成（清理 ai_mode_skills 悬空绑定）');
    } catch (error: any) {
      logger.warn('214CleanAiModeSkillOrphans 迁移执行失败，跳过:', error.message);
    }

    // 215：行情数据源注册表（页面负责增删启停，工作流只负责顺序）
    try {
      const dataSourcesStatements = parseSqlFile(join(__dirname, '..', 'migrations', '215CreateDataSources.sql'));
      for (const stmt of dataSourcesStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('215CreateDataSources.sql 迁移完成（data_sources + 7 条本域种子）');
    } catch (error: any) {
      logger.error('215CreateDataSources 迁移执行失败:', error.message);
      throw error;
    }

    // 216：行情数据获取只读工具（data.quote.fetch / data.kline.fetch / data.sector.fetch）
    try {
      const marketToolsStatements = parseSqlFile(join(__dirname, '..', 'migrations', '216SeedMarketDataTools.sql'));
      for (const stmt of marketToolsStatements) {
        await connection.execute(stmt);
      }
      logger.info('216SeedMarketDataTools.sql 迁移完成（3 个 data.* 只读工具）');
    } catch (error: any) {
      logger.error('216SeedMarketDataTools 迁移执行失败:', error.message);
      throw error;
    }

    // 217：行情数据获取工作流（market_quote_v1 / market_kline_v1 / market_sector_v1）
    try {
      const marketWorkflowStatements = parseSqlFile(join(__dirname, '..', 'migrations', '217SeedMarketDataWorkflows.sql'));
      for (const stmt of marketWorkflowStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061 || error?.errno === 1091) continue;
          throw error;
        }
      }
      logger.info('217SeedMarketDataWorkflows.sql 迁移完成（三条数据获取工作流，已发布）');
    } catch (error: any) {
      logger.error('217SeedMarketDataWorkflows 迁移执行失败:', error.message);
      throw error;
    }

    // 218：纠正股票智能体配置误选为 ETF/可转债智能体（幂等）
    try {
      const stockAiModeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '218FixStockAiModeConfig.sql'));
      for (const stmt of stockAiModeStatements) {
        await connection.execute(stmt);
      }
      logger.info('218FixStockAiModeConfig.sql 迁移完成（股票智能体配置纠正）');
    } catch (error: any) {
      logger.error('218FixStockAiModeConfig 迁移执行失败:', error.message);
      throw error;
    }

    // 219：外盘指数获取工具 + 工作流（data.overseasIndex.fetch / market_overseas_index_v1）
    try {
      const overseasMarketStatements = parseSqlFile(join(__dirname, '..', 'migrations', '219SeedOverseasMarketWorkflow.sql'));
      for (const stmt of overseasMarketStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061 || error?.errno === 1091) continue;
          throw error;
        }
      }
      logger.info('219SeedOverseasMarketWorkflow.sql 迁移完成（外盘指数工具 + 工作流，已发布）');
    } catch (error: any) {
      logger.error('219SeedOverseasMarketWorkflow 迁移执行失败:', error.message);
      throw error;
    }

    // 220：外盘首选源改为新浪全球指数（sina-global）+ 源级重试 + 工作流 v2（新浪 → 东财 → 镜像）
    try {
      const overseasSinaStatements = parseSqlFile(join(__dirname, '..', 'migrations', '220SeedOverseasMarketSinaSource.sql'));
      for (const stmt of overseasSinaStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061 || error?.errno === 1091) continue;
          throw error;
        }
      }
      logger.info('220SeedOverseasMarketSinaSource.sql 迁移完成（新浪全球指数源 + 工作流 v2）');
    } catch (error: any) {
      logger.error('220SeedOverseasMarketSinaSource 迁移执行失败:', error.message);
      throw error;
    }

    // 221：个人复盘买入计划 / 条件单主表（P0 只记录与成交匹配，不判行情触发）
    try {
      const buyPlansStatements = parseSqlFile(join(__dirname, '..', 'migrations', '221CreateBuyPlans.sql'));
      for (const stmt of buyPlansStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061 || error?.errno === 1091) continue;
          throw error;
        }
      }
      logger.info('221CreateBuyPlans.sql 迁移完成（买入计划/条件单）');
    } catch (error: any) {
      logger.error('221CreateBuyPlans 迁移执行失败:', error.message);
      throw error;
    }

    // 222：股票基数表（首次成交即基数，做T按未完成数量动态折算）
    try {
      const stockBaselinesStatements = parseSqlFile(join(__dirname, '..', 'migrations', '222CreateStockBaselines.sql'));
      for (const stmt of stockBaselinesStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061 || error?.errno === 1091) continue;
          throw error;
        }
      }
      logger.info('222CreateStockBaselines.sql 迁移完成（股票基数）');
    } catch (error: any) {
      logger.error('222CreateStockBaselines 迁移执行失败:', error.message);
      throw error;
    }

    // 223：违纪记录表（只提醒，不阻断复盘）
    try {
      const disciplineStatements = parseSqlFile(join(__dirname, '..', 'migrations', '223CreateDisciplineViolations.sql'));
      for (const stmt of disciplineStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          if (error?.errno === 1060 || error?.errno === 1061 || error?.errno === 1091) continue;
          throw error;
        }
      }
      logger.info('223CreateDisciplineViolations.sql 迁移完成（违纪记录）');
    } catch (error: any) {
      logger.error('223CreateDisciplineViolations 迁移执行失败:', error.message);
      throw error;
    }

    // 224：买入计划/违纪检测配置（group=review）
    try {
      const buyPlanConfigStatements = parseSqlFile(join(__dirname, '..', 'migrations', '224SeedBuyPlanConfigs.sql'));
      for (const stmt of buyPlanConfigStatements) {
        await connection.execute(stmt);
      }
      logger.info('224SeedBuyPlanConfigs.sql 迁移完成（4 项 review 配置）');
    } catch (error: any) {
      logger.error('224SeedBuyPlanConfigs 迁移执行失败:', error.message);
      throw error;
    }

    // 225：股票股感训练（会话 / 条件单 / 成交明细 / 成交 / 每日快照）
    try {
      const trainingStatements = parseSqlFile(join(__dirname, '..', 'migrations', '225CreateStockSenseTraining.sql'));
      for (const stmt of trainingStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时表/索引已存在（1050/1060/1061），视为已落地跳过
          if (error?.errno === 1050 || error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('225CreateStockSenseTraining.sql 迁移完成（股感训练五表）');
    } catch (error: any) {
      logger.error('225CreateStockSenseTraining 迁移执行失败:', error.message);
      throw error;
    }

    // 226：股票日K本地缓存 + 行情工作流 DB 优先（market_kline_v1 v2）
    try {
      const klineCacheStatements = parseSqlFile(join(__dirname, '..', 'migrations', '226AddKlineDbCache.sql'));
      for (const stmt of klineCacheStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时表/索引/唯一键已存在（1050/1060/1061/1091），视为已落地跳过
          if (error?.errno === 1050 || error?.errno === 1060 || error?.errno === 1061 || error?.errno === 1091) continue;
          throw error;
        }
      }
      logger.info('226AddKlineDbCache.sql 迁移完成（日K缓存表 + 工作流 v2 + 开关）');
    } catch (error: any) {
      logger.error('226AddKlineDbCache 迁移执行失败:', error.message);
      throw error;
    }

    // 227：做T记录「已转基数」审计列（做T数转基数后从统计中排除）
    try {
      const baselineConvertedStatements = parseSqlFile(join(__dirname, '..', 'migrations', '227AddBaselineConvertedToIntradayT.sql'));
      for (const stmt of baselineConvertedStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 列已存在（1060）视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061 || error?.errno === 1091) continue;
          throw error;
        }
      }
      logger.info('227AddBaselineConvertedToIntradayT.sql 迁移完成（做T已转基数列）');
    } catch (error: any) {
      logger.error('227AddBaselineConvertedToIntradayT 迁移执行失败:', error.message);
      throw error;
    }

    // 228：系统告警记录表（行情工作流配额超限等关键异常落库）
    try {
      const alertLogStatements = parseSqlFile(join(__dirname, '..', 'migrations', '228AddSysAlertLogs.sql'));
      for (const stmt of alertLogStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 表/索引已存在（1050/1060/1061）视为已落地跳过
          if (error?.errno === 1050 || error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('228AddSysAlertLogs.sql 迁移完成（系统告警记录表）');
    } catch (error: any) {
      logger.error('228AddSysAlertLogs 迁移执行失败:', error.message);
      throw error;
    }

    // 229：关闭日级 LLM 预算（置 0 = 不限）+ DeepSeek 模型超时兜底
    try {
      const llmLimitStatements = parseSqlFile(join(__dirname, '..', 'migrations', '229TuneLlmLimits.sql'));
      for (const stmt of llmLimitStatements) {
        await connection.execute(stmt);
      }
      logger.info('229TuneLlmLimits.sql 迁移完成（日级预算关闭 + DeepSeek 超时兜底）');
    } catch (error: any) {
      logger.error('229TuneLlmLimits 迁移执行失败:', error.message);
      throw error;
    }

    // 230：主动ETF持仓快照表 + review_records.active_etf_check（个人复盘第5环节）
    await applyMigration(connection, join(__dirname, '..', 'migrations', '230CreateEtfFundSnapshots.sql'), {
      perStatement: true,
    });

    // 231：主动ETF持仓采集工作流（review_active_etf_v1）
    try {
      const reviewActiveEtfStatements = parseSqlFile(join(__dirname, '..', 'migrations', '231SeedReviewActiveEtfWorkflow.sql'));
      for (const stmt of reviewActiveEtfStatements) {
        await connection.execute(stmt);
      }
      logger.info('231SeedReviewActiveEtfWorkflow.sql 迁移完成（主动ETF采集工作流）');
    } catch (error: any) {
      logger.error('231SeedReviewActiveEtfWorkflow 迁移执行失败:', error.message);
      throw error;
    }

    // 232：个人复盘持股数量增减 → 聊天窗正T/反T 主动提示（chat_holding_change_v1）
    try {
      const chatHoldingChangeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '232SeedChatHoldingChangeWorkflow.sql'));
      for (const stmt of chatHoldingChangeStatements) {
        await connection.execute(stmt);
      }
      logger.info('232SeedChatHoldingChangeWorkflow.sql 迁移完成（持股变动聊天提示工作流）');
    } catch (error: any) {
      logger.error('232SeedChatHoldingChangeWorkflow 迁移执行失败:', error.message);
      throw error;
    }

    // 233：统一周/月复盘 — weekly_analysis_runs 增加 period 列 + 复合唯一键
    try {
      const periodColumnStatements = parseSqlFile(join(__dirname, '..', 'migrations', '233AddPeriodToAnalysisRuns.sql'));
      for (const stmt of periodColumnStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时 DDL 返回已存在（1060 列 / 1061 键），视为已落地跳过
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('233AddPeriodToAnalysisRuns.sql 迁移完成（weekly_analysis_runs.period + uk_user_date_period）');
    } catch (error: any) {
      logger.error('233 迁移执行失败:', error.message);
      throw error;
    }

    // 234：统一周期复盘工作流定义 seed（period_review_v1，period=week|month）
    try {
      const periodReviewWorkflowStatements = parseSqlFile(join(__dirname, '..', 'migrations', '234SeedPeriodReviewWorkflow.sql'));
      for (const stmt of periodReviewWorkflowStatements) {
        await connection.execute(stmt);
      }
      logger.info('234SeedPeriodReviewWorkflow.sql 迁移完成（period_review_v1 定义 seed）');
    } catch (error: any) {
      logger.error('234 迁移执行失败:', error.message);
      throw error;
    }

    // 235：股感训练分时回放 — 分钟K缓存表 + 开关（默认关闭）
    try {
      const minuteBarStatements = parseSqlFile(join(__dirname, '..', 'migrations', '235AddStockMinuteBars.sql'));
      for (const stmt of minuteBarStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时 DDL 返回已存在（1050 表 / 1061 键），视为已落地跳过
          if (error?.errno === 1050 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('235AddStockMinuteBars.sql 迁移完成（stock_minute_bars + 训练分时开关）');
    } catch (error: any) {
      logger.error('235 迁移执行失败:', error.message);
      throw error;
    }

    // 236：持仓做T对账结果表 + 对账开关
    try {
      const reconcileStatements = parseSqlFile(join(__dirname, '..', 'migrations', '236CreateStockReconcileChecks.sql'));
      for (const stmt of reconcileStatements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 重复执行时表已存在（1050），视为已落地跳过
          if (error?.errno === 1050) continue;
          throw error;
        }
      }
      logger.info('236CreateStockReconcileChecks.sql 迁移完成（stock_reconcile_checks + 对账开关）');
    } catch (error: any) {
      logger.error('236 迁移执行失败:', error.message);
      throw error;
    }

    // 237：持仓做T对账工作流 stock_reconcile_v1
    try {
      const reconcileWorkflowStatements = parseSqlFile(join(__dirname, '..', 'migrations', '237SeedStockReconcileWorkflow.sql'));
      for (const stmt of reconcileWorkflowStatements) {
        await connection.execute(stmt);
      }
      logger.info('237SeedStockReconcileWorkflow.sql 迁移完成（stock_reconcile_v1 定义 seed）');
    } catch (error: any) {
      logger.error('237 迁移执行失败:', error.message);
      throw error;
    }

    // 238：新增交易询问流程 chat_new_trade_inquiry_v1
    try {
      const newTradeInquiryStatements = parseSqlFile(join(__dirname, '..', 'migrations', '238SeedNewTradeInquiryWorkflow.sql'));
      for (const stmt of newTradeInquiryStatements) {
        await connection.execute(stmt);
      }
      logger.info('238SeedNewTradeInquiryWorkflow.sql 迁移完成（chat_new_trade_inquiry_v1 定义 seed）');
    } catch (error: any) {
      logger.error('238 迁移执行失败:', error.message);
      throw error;
    }

    // 239：聊天意图识别智能体（多笔解析）+ chat_master_v1 v4
    try {
      const chatIntentStatements = parseSqlFile(join(__dirname, '..', 'migrations', '239SeedChatIntentAgent.sql'));
      for (const stmt of chatIntentStatements) {
        await connection.execute(stmt);
      }
      logger.info('239SeedChatIntentAgent.sql 迁移完成（chat-dot-intent + 聊天意图识别模式 + chat_master_v1 v4）');
    } catch (error: any) {
      logger.error('239 迁移执行失败:', error.message);
      throw error;
    }

    // 240：做T首腿触发条件字段 + 聊天确认表单扩容
    try {
      const doTTriggerStatements = parseSqlFile(join(__dirname, '..', 'migrations', '240AddDoTTriggerFields.sql'));
      for (const stmt of doTTriggerStatements) {
        try {
          // 含 SET @变量 / PREPARE / EXECUTE，prepared statement 协议不支持，必须用文本协议
          await connection.query(stmt);
        } catch (error: any) {
          // 列已存在（1060）/ 键已存在（1061）视为已落地
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('240AddDoTTriggerFields.sql 迁移完成（intraday_t_records 触发条件 5 列 + 表单扩容）');
    } catch (error: any) {
      logger.error('240 迁移执行失败:', error.message);
      throw error;
    }

    // 241：做T聊天确认表单字段精简（去掉可用资金/目标收益率，取消「首腿」说法）
    try {
      const doTConfirmStatements = parseSqlFile(join(__dirname, '..', 'migrations', '241UpdateDoTConfirmFields.sql'));
      for (const stmt of doTConfirmStatements) {
        await connection.query(stmt);
      }
      logger.info('241UpdateDoTConfirmFields.sql 迁移完成（form_schema 字段精简与改名）');
    } catch (error: any) {
      logger.error('241 迁移执行失败:', error.message);
      throw error;
    }

    // 242：做T聊天确认卡「条件单」对齐股感训练（trigger_params + 表单扩容）
    try {
      const doTConditionStatements = parseSqlFile(join(__dirname, '..', 'migrations', '242AddDoTConditionParams.sql'));
      for (const stmt of doTConditionStatements) {
        try {
          await connection.query(stmt);
        } catch (error: any) {
          // 列已存在（1060）/ 键已存在（1061）视为已落地
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('242AddDoTConditionParams.sql 迁移完成（trigger_params + 条件单表单）');
    } catch (error: any) {
      logger.error('242 迁移执行失败:', error.message);
      throw error;
    }

    // 243：股感训练网格条件单买入暂停（可用资金不足）
    try {
      const trainingBuyPauseStatements = parseSqlFile(join(__dirname, '..', 'migrations', '243AddTrainingOrderBuyPause.sql'));
      for (const stmt of trainingBuyPauseStatements) {
        try {
          await connection.query(stmt);
        } catch (error: any) {
          // 列已存在（1060）/ 键已存在（1061）视为已落地
          if (error?.errno === 1060 || error?.errno === 1061) continue;
          throw error;
        }
      }
      logger.info('243AddTrainingOrderBuyPause.sql 迁移完成（training_order 买入暂停 4 列）');
    } catch (error: any) {
      logger.error('243 迁移执行失败:', error.message);
      throw error;
    }

    // 244：做T聊天确认表单移除「日期」字段（openTime 改由后端按复盘日补默认值）
    try {
      const dotRemoveOpenTimeStatements = parseSqlFile(join(__dirname, '..', 'migrations', '244RemoveDotOpenTimeField.sql'));
      for (const stmt of dotRemoveOpenTimeStatements) {
        await connection.execute(stmt);
      }
      logger.info('244RemoveDotOpenTimeField.sql 迁移完成（form_schema 移除 openTime 字段）');
    } catch (error: any) {
      logger.error('244 迁移执行失败:', error.message);
      throw error;
    }

    // 245：聊天确认卡条件单彻底统一（form_schema 瘦身 + 提示词只输出 triggerMode）
    try {
      const chatConditionFormStatements = parseSqlFile(join(__dirname, '..', 'migrations', '245SimplifyChatConditionForm.sql'));
      for (const stmt of chatConditionFormStatements) {
        await connection.execute(stmt);
      }
      logger.info('245SimplifyChatConditionForm.sql 迁移完成（聊天条件单统一组件）');
    } catch (error: any) {
      logger.error('245 迁移执行失败:', error.message);
      throw error;
    }

    // 246：做T 记录有效期（期末收敛）配置项
    try {
      const dotExpiryStatements = parseSqlFile(join(__dirname, '..', 'migrations', '246AddDoTExpiryConfig.sql'));
      for (const stmt of dotExpiryStatements) {
        await connection.execute(stmt);
      }
      logger.info('246AddDoTExpiryConfig.sql 迁移完成（做T有效期三个配置项）');
    } catch (error: any) {
      logger.error('246 迁移执行失败:', error.message);
      throw error;
    }

    // 股票指标字典专家梳理：歧义值改名 + 三表回填 + 按看多/观望/看空重排 + 小白副文案
    try {
      const indicatorRenameStatements = parseSqlFile(join(__dirname, '..', 'migrations', '247RenameIndicatorStatusDicts.sql'));
      for (const stmt of indicatorRenameStatements) {
        await connection.execute(stmt);
      }
      logger.info('247RenameIndicatorStatusDicts.sql 迁移完成（指标字典改值回填三表 + 分组重排 + 小白副文案）');
    } catch (error: any) {
      logger.warn('247 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 248：stock_source 字典新增「不再持有」（NOT_HOLDING）
    // 渠道商股票被取消后，个人复盘环节1确认时前端自动把持仓来源调整为该值
    // 纯字典种子数据：SQL 内 NOT EXISTS 幂等守卫，重复执行影响 0 行
    try {
      const notHoldingDictStatements = parseSqlFile(join(__dirname, '..', 'migrations', '248AddNotHoldingStockSourceDict.sql'));
      for (const stmt of notHoldingDictStatements) {
        await connection.execute(stmt);
      }
      logger.info('248AddNotHoldingStockSourceDict.sql 迁移完成（stock_source 新增 不再持有/NOT_HOLDING）');
    } catch (error: any) {
      logger.warn('248 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 249：三号战法信号状态表 stock_strategy_runs
    // 个人复盘个股页「三号战法 v9」卡片的数据源；建表语句带 IF NOT EXISTS，重复执行无副作用
    try {
      const strategyRunsStatements = parseSqlFile(join(__dirname, '..', 'migrations', '249CreateStockStrategyRuns.sql'));
      for (const stmt of strategyRunsStatements) {
        await connection.execute(stmt);
      }
      logger.info('249CreateStockStrategyRuns.sql 迁移完成（新建 stock_strategy_runs）');
    } catch (error: any) {
      logger.warn('249 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 250：战法测试模版表 strategy_test_templates
    // 战法管理页「测试」环节的模版存储；建表语句带 IF NOT EXISTS，重复执行无副作用
    try {
      const strategyTestTemplatesStatements = parseSqlFile(join(__dirname, '..', 'migrations', '250CreateStrategyTestTemplates.sql'));
      for (const stmt of strategyTestTemplatesStatements) {
        await connection.execute(stmt);
      }
      logger.info('250CreateStrategyTestTemplates.sql 迁移完成（新建 strategy_test_templates）');
    } catch (error: any) {
      logger.warn('250 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 251：关注股票分类收敛（status → WATCHING/HOLDING/EXITED，删除 watch_level）
    // 说明：文件内既有 UPDATE 也有改列/删列，必须 perStatement 逐条判断，已生效语句自动跳过
    try {
      await applyMigration(connection, join(__dirname, '..', 'migrations', '251RefactorWatchlistCategory.sql'), {
        perStatement: true,
      });
      logger.info('251RefactorWatchlistCategory.sql 迁移完成（关注股票 4 分类）');
    } catch (error: any) {
      logger.warn('251 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 252：关注股参数快照 + 趋势筛选阈值（每列单独 ALTER，配合 perStatement 幂等重跑）
    try {
      await applyMigration(connection, join(__dirname, '..', 'migrations', '252AddWatchlistParamSnapshot.sql'), {
        perStatement: true,
      });
      logger.info('252AddWatchlistParamSnapshot.sql 迁移完成（关注股参数与趋势筛选）');
    } catch (error: any) {
      logger.warn('252 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 253：通用技术面判断子工作流 tech_pattern_judge_v1
    // 只读子流程（洗盘结构/破位有效性/洗盘结束五维），供其他链路以 workflow 节点复用
    try {
      const techPatternStatements = parseSqlFile(join(__dirname, '..', 'migrations', '253SeedTechPatternJudgeWorkflow.sql'));
      for (const stmt of techPatternStatements) {
        await connection.execute(stmt);
      }
      logger.info('253SeedTechPatternJudgeWorkflow.sql 迁移完成（tech_pattern_judge_v1 定义 seed）');
    } catch (error: any) {
      logger.warn('253 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 254：股票最新成功检查登记 stock_check_latest
    // 复盘/检查类流程按「用户+流程+股票」判断当天 15:00 后是否已成功检查，用于跳过与跨复盘复用
    try {
      const stockCheckLatestStatements = parseSqlFile(join(__dirname, '..', 'migrations', '254CreateStockCheckLatest.sql'));
      for (const stmt of stockCheckLatestStatements) {
        await connection.execute(stmt);
      }
      logger.info('254CreateStockCheckLatest.sql 迁移完成（新建 stock_check_latest）');
    } catch (error: any) {
      logger.warn('254 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 255：大模型调用日志表 llm_call_logs
    // 每次真实模型调用落一行，保留 7 天；建表语句带 IF NOT EXISTS，重复执行无副作用
    try {
      const llmCallLogStatements = parseSqlFile(join(__dirname, '..', 'migrations', '255CreateLlmCallLogs.sql'));
      for (const stmt of llmCallLogStatements) {
        await connection.execute(stmt);
      }
      logger.info('255CreateLlmCallLogs.sql 迁移完成（新建 llm_call_logs）');
    } catch (error: any) {
      logger.warn('255 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 256：投资事件 AI 核验与复盘筛选数据底座
    try {
      const eventAnalysisV2Statements = parseSqlFile(join(__dirname, '..', 'migrations', '256AddInvestmentEventAnalysisV2.sql'));
      for (const stmt of eventAnalysisV2Statements) {
        try {
          await connection.execute(stmt);
        } catch (error: any) {
          // 1060=列已存在，1061=索引已存在，1050=表已存在 → 幂等重跑跳过
          if ([1050, 1060, 1061].includes(Number(error?.errno))) continue;
          throw error;
        }
      }
      logger.info('256AddInvestmentEventAnalysisV2.sql 迁移完成（事件修订/状态历史/分析版本/板块关系）');
    } catch (error: any) {
      logger.warn('256 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 257：投资事件解读工作流 v2（证据核验 + 写节点版本化落库）
    try {
      const eventWorkflowV2Statements = parseSqlFile(join(__dirname, '..', 'migrations', '257SeedInvestmentEventWorkflowV2.sql'));
      for (const stmt of eventWorkflowV2Statements) {
        await connection.execute(stmt);
      }
      logger.info('257SeedInvestmentEventWorkflowV2.sql 迁移完成（investment_event_v1 v2）');
    } catch (error: any) {
      logger.warn('257 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 258：复盘事件语义筛选工作流 investment_event_review_screen_v1
    try {
      const reviewEventScreenStatements = parseSqlFile(join(__dirname, '..', 'migrations', '258SeedReviewEventScreenWorkflowV1.sql'));
      for (const stmt of reviewEventScreenStatements) {
        await connection.execute(stmt);
      }
      logger.info('258SeedReviewEventScreenWorkflowV1.sql 迁移完成（investment_event_review_screen_v1）');
    } catch (error: any) {
      logger.warn('258 迁移文件不存在或执行失败，跳过:', error.message);
    }

    // 259：单请求四角色（日复盘合并 LLM 调用）配置项
    // 只加配置行：总开关（默认 false）/ 用户灰度白名单 / 单请求 max_tokens；不改表结构
    try {
      const singlePassConfigStatements = parseSqlFile(join(__dirname, '..', 'migrations', '259AddAiModeSinglePassConfig.sql'));
      for (const stmt of singlePassConfigStatements) {
        await connection.execute(stmt);
      }
      logger.info('259AddAiModeSinglePassConfig.sql 迁移完成（单请求四角色配置）');
    } catch (error: any) {
      logger.warn('259 迁移文件不存在或执行失败，跳过:', error.message);
    }

    await connection.end();
    logger.info('数据库迁移全部完成');  } catch (error) {
    logger.error('数据库迁移失败:', error);
    process.exit(1);
  }
}

runMigrations();
