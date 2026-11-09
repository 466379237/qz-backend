/**
 * 回填「复盘」原始数据：把 docs/.trae/data.md 中的历史持仓明细写入本地库
 *
 * 写入内容（按 --user 指定的账号，默认 admin + ljc 各一份）：
 *   1) holding_snapshots  每个时间点一个批次（batch_id = yyyyMMddHHmmss）
 *   2) review_records     每个批次一条 PENDING 复盘记录
 *   3) review_holdings    该批次 quantity > 0 的持股明细
 *   4) stock_pool         最后一个时间点的当前持仓（含本轮最高/最低盈亏、警戒/撤离价）
 *
 * 为什么直接写库而不走 upload-snapshot 接口：
 *   上传接口会用腾讯日K重新拉取业务日官方收盘价，取不到即整体中止
 *   （snapshot.provider.ts uploadSnapshot），与「沿用文本价格」的口径冲突。
 *
 * 用法（在 qz-backend 目录执行）：
 *   node scripts/restore-review-data.mjs            # 试运行，只打印计划
 *   node scripts/restore-review-data.mjs --apply    # 实际写库
 *   node scripts/restore-review-data.mjs --user=ljc --apply   # 只写一个账号
 *   node scripts/restore-review-data.mjs --file=../../.trae/data.md --apply
 *
 * 幂等：已存在 (user_id, batch_id) 的批次整体跳过；stock_pool 按 (user_id, stock_code) 更新。
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = path.resolve(__dirname, '../../.trae/data.md');

/** 盈利缓冲区阈值（sys_configs.profit_buffer_threshold 默认值） */
const PROFIT_BUFFER_THRESHOLD = 100;
/** 盈利模式回跌线（data_dicts.pullback_line 默认 40_70） */
const PROFIT_MODE_LINES = { warning: 40, withdrawal: 70 };
/** 亏损模式回跌线（data_dicts.pullback_line_loss 默认 6_10） */
const LOSS_MODE_LINES = { warning: 6, withdrawal: 10 };

/* ============================ 数值与证券类型工具 ============================ */

/** 金额/百分比保留 2 位（四舍五入） */
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const moneyStr = (n) => round2(n).toFixed(2);
const ratioStr = (n) => round2(n).toFixed(2);

/** 证券类型识别（与 src/utils/securityType.ts 口径一致） */
function classifySecurityType(code) {
  const c = String(code ?? '').trim();
  if (/^(5[168]\d{4}|159\d{3})$/.test(c)) return 'ETF';
  if (/^1[12]\d{4}$/.test(c)) return 'CB';
  return 'STOCK';
}

/** 价格小数位：股票 2 位，ETF/可转债 3 位 */
function priceDigits(code) {
  return classifySecurityType(code) === 'STOCK' ? 2 : 3;
}

/** 按证券类型舍入价格，返回 number */
function roundPrice(value, code) {
  return Number(Number(value).toFixed(priceDigits(code)));
}

/** 按证券类型舍入价格，返回数据库字符串 */
function priceStr(value, code) {
  return Number(value).toFixed(priceDigits(code));
}

/* ============================ data.md 解析 ============================ */

/** 名称清洗：取 Markdown 链接文本、还原 \*ST → *ST */
function cleanStockName(raw) {
  const text = String(raw);
  const link = text.match(/\[([^\]]+)\]\([^)]*\)/);
  const name = link ? link[1] : text;
  return name.replace(/\\\*/g, '*').trim();
}

/**
 * 按「灿 + 日期时间」切块，解析管道分隔的持仓行。
 * 无管道（空格分隔）或解析不到有效行的块会在后续被过滤掉。
 */
function parseBlocks(text) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  let cur = null;
  const dateRe = /^(\d{4})年(\d{2})月(\d{2})日\s+(\d{1,2}):(\d{2})/;

  for (const line of lines) {
    const l = line.trim();
    const m = l.match(dateRe);
    if (m) {
      cur = {
        date: `${m[1]}-${m[2]}-${m[3]}`,
        time: `${String(m[4]).padStart(2, '0')}:${m[5]}`,
        rows: [],
        skippedSpaceLines: 0,
      };
      blocks.push(cur);
      continue;
    }
    if (!cur || !l) continue;
    // 表头行
    if (l.includes('证券')) continue;
    // 空格分隔的历史格式（无管道），仅计数用于报告
    if (/^6?\d{5}\s+\S+/.test(l) && !l.includes('|')) {
      cur.skippedSpaceLines += 1;
      continue;
    }

    const parts = l.split('|').map((s) => s.trim());
    if (parts.length < 5) continue;

    const stockCode = parts[0];
    const stockName = cleanStockName(parts[1]);
    const quantity = parseInt(parts[2], 10);
    const latestPrice = parseFloat(parts[3]);
    const costPrice = parseFloat(parts[4]);

    if (!/^\d{6}$/.test(stockCode)) continue;
    if (!Number.isFinite(quantity) || !Number.isFinite(latestPrice) || !Number.isFinite(costPrice)) continue;
    if (quantity < 0 || latestPrice <= 0 || costPrice < 0) continue;

    cur.rows.push({ stockCode, stockName, quantity, latestPrice, costPrice });
  }

  return blocks;
}

/**
 * 名称统一：同一代码在不同时间点可能因 Markdown 链接而清洗成不同名称
 * （如 159278 的「机器人PH」与「机器人」），按出现次数取多数名，次数相同取最后出现的。
 */
function canonicalizeStockNames(blocks) {
  const counter = new Map(); // code -> Map(name -> {count, lastIndex})
  let seq = 0;
  for (const block of blocks) {
    for (const row of block.rows) {
      seq += 1;
      if (!counter.has(row.stockCode)) counter.set(row.stockCode, new Map());
      const names = counter.get(row.stockCode);
      const prev = names.get(row.stockName) || { count: 0, lastIndex: 0 };
      names.set(row.stockName, { count: prev.count + 1, lastIndex: seq });
    }
  }

  const canonical = new Map();
  for (const [code, names] of counter) {
    let best = null;
    for (const [name, stat] of names) {
      if (!best
        || stat.count > best.count
        || (stat.count === best.count && stat.lastIndex > best.lastIndex)) {
        best = { name, ...stat };
      }
    }
    canonical.set(code, best.name);
  }

  for (const block of blocks) {
    for (const row of block.rows) {
      row.stockName = canonical.get(row.stockCode) || row.stockName;
    }
  }
}

/* ============================ 派生指标 ============================ */

/**
 * 计算每行的市值/成本/盈亏与「本轮」指标。
 * 轮次口径：某股票出现 quantity=0 即重置本轮累计（与 snapshot.provider.calculateProfitMetrics 一致）。
 */
function computeMetrics(blocks) {
  /** code -> { hp: 本轮最高盈利, lp: 本轮最低盈利, hprice: 本轮最高价 } */
  const state = new Map();
  let zeroRows = 0;

  for (const block of blocks) {
    for (const row of block.rows) {
      const { stockCode, quantity, latestPrice, costPrice } = row;
      const marketValue = round2(quantity * latestPrice);
      const totalCost = round2(quantity * costPrice);
      const unrealizedPnl = round2(marketValue - totalCost);
      const pnlRatio = totalCost > 0 ? round2(((marketValue - totalCost) / totalCost) * 100) : 0;

      if (quantity <= 0) {
        zeroRows += 1;
        state.delete(stockCode);
        row.metrics = {
          marketValue: '0.00',
          totalCost: '0.00',
          unrealizedPnl: '0.00',
          pnlRatio: '0.00',
          highestProfit: '0.00',
          lowestProfit: '0.00',
          currentDrawdown: '0.00',
          highestPrice: priceStr(0, stockCode),
          warningLine: LOSS_MODE_LINES.warning.toFixed(2),
          withdrawalLine: LOSS_MODE_LINES.withdrawal.toFixed(2),
          warningPrice: priceStr(0, stockCode),
          withdrawalPrice: priceStr(0, stockCode),
          stockStatus: '持有',
          dangerLevel: 'safe',
          isProfit: false,
        };
        continue;
      }

      const s = state.get(stockCode) || { hp: 0, lp: 0, hprice: 0 };
      s.hp = Math.max(s.hp, unrealizedPnl);
      s.lp = Math.min(s.lp, unrealizedPnl);
      s.hprice = Math.max(s.hprice, latestPrice);
      state.set(stockCode, s);

      const useProfitAnchor = s.hp >= PROFIT_BUFFER_THRESHOLD;
      const lines = useProfitAnchor ? PROFIT_MODE_LINES : LOSS_MODE_LINES;

      // 当前跌落：最高盈利 > 0 按盈利回撤比例；否则直接用当前盈亏率
      const currentDrawdown = s.hp > 0
        ? round2(((s.hp - unrealizedPnl) / s.hp) * 100)
        : pnlRatio;

      // 警戒/撤离价：盈利锚点用 highestProfit，亏损锚点用成本总额
      const warningPnl = useProfitAnchor
        ? (s.hp * (100 - lines.warning)) / 100
        : (-totalCost * lines.warning) / 100;
      const withdrawalPnl = useProfitAnchor
        ? (s.hp * (100 - lines.withdrawal)) / 100
        : (-totalCost * lines.withdrawal) / 100;

      const warningPrice = roundPrice(costPrice + warningPnl / quantity, stockCode);
      const withdrawalPrice = roundPrice(costPrice + withdrawalPnl / quantity, stockCode);

      const stockStatus = evaluateStockStatus(
        s.hp, unrealizedPnl, lines.warning, lines.withdrawal, pnlRatio, currentDrawdown,
      );

      row.metrics = {
        marketValue: moneyStr(marketValue),
        totalCost: moneyStr(totalCost),
        unrealizedPnl: moneyStr(unrealizedPnl),
        pnlRatio: ratioStr(pnlRatio),
        highestProfit: moneyStr(s.hp),
        lowestProfit: moneyStr(s.lp),
        currentDrawdown: ratioStr(currentDrawdown),
        highestPrice: priceStr(s.hprice, stockCode),
        warningLine: lines.warning.toFixed(2),
        withdrawalLine: lines.withdrawal.toFixed(2),
        warningPrice: priceStr(warningPrice, stockCode),
        withdrawalPrice: priceStr(withdrawalPrice, stockCode),
        stockStatus,
        dangerLevel: stockStatus === '撤离' ? 'danger' : stockStatus === '紧急' ? 'warning' : 'safe',
        isProfit: s.hp > 0 && useProfitAnchor,
      };
    }
  }

  return { zeroRows };
}

/** 持股状态判定（复刻 snapshot.provider.evaluateStockStatus 的判定顺序） */
function evaluateStockStatus(highestProfit, currentProfit, warningLine, withdrawalLine, pnlRatio, currentDrawdown) {
  // 1) 最高盈利回撤
  if (highestProfit > 0 && withdrawalLine) {
    const drawdownRatio = ((highestProfit - currentProfit) / highestProfit) * 100;
    if (drawdownRatio >= withdrawalLine) return '撤离';
    if (warningLine && drawdownRatio >= warningLine) return '紧急';
  }
  // 2) 价格从最高点跌落
  if (currentDrawdown > 0) {
    if (withdrawalLine && currentDrawdown >= withdrawalLine) return '撤离';
    if (warningLine && currentDrawdown >= warningLine) return '紧急';
  }
  // 3) 当前盈亏率
  if (pnlRatio > 0) return '稳定';
  if (pnlRatio < 0) {
    if (pnlRatio <= -10) return '撤离';
    if (pnlRatio <= -5) return '紧急';
    return '持有';
  }
  return '持有';
}

/* ============================ 表结构守卫 ============================ */

/**
 * 本地库由 `npm run db:migrate` 重建时，部分 ALTER 迁移静默失败，
 * 导致 drizzle 查询引用的列在库中不存在（stock_pool 缺 13 列等），
 * 从而使 listBatches / getReviewById / 股池查询直接 Failed query。
 * 这里只补「复盘链路必需」的缺失列，全部为可空/带默认值的增量列，幂等。
 */
const REQUIRED_COLUMNS = [
  ['holding_snapshots', 'title', "VARCHAR(128) DEFAULT '' COMMENT '批次标题（可选，上传时填写）'"],
  ['review_holdings', 'stock_source', "VARCHAR(32) DEFAULT NULL COMMENT '股票来源（数据字典：stock_source）'"],
  ['review_holdings', 'channel_buy_range', "VARCHAR(64) DEFAULT NULL COMMENT '渠道商调入区间'"],
  ['review_holdings', 'channel_stop_loss_range', "VARCHAR(64) DEFAULT NULL COMMENT '渠道商止损区间'"],
  ['review_holdings', 'channel_position', "VARCHAR(16) DEFAULT NULL COMMENT '渠道商仓位'"],
  ['stock_pool', 'security_type', "VARCHAR(16) NOT NULL DEFAULT 'STOCK' COMMENT '证券类型（STOCK/ETF/CB）'"],
  ['stock_pool', 'grid_base_price', "DECIMAL(10,3) NULL COMMENT '网格交易-基准价'"],
  ['stock_pool', 'grid_sell_qty', "INT NULL COMMENT '网格交易-卖出数量'"],
  ['stock_pool', 'grid_buy_qty', "INT NULL COMMENT '网格交易-买入数量'"],
  ['stock_pool', 'grid_frozen_qty', "INT NULL COMMENT '网格交易-冻结数量'"],
  ['stock_pool', 'grid_price_lower_limit', "DECIMAL(10,3) NULL COMMENT '网格交易-价格下限'"],
  ['stock_pool', 'stop_loss_base_price', "DECIMAL(10,3) NULL COMMENT '止盈止损-基准价'"],
  ['stock_pool', 'take_profit_price', "DECIMAL(10,3) NULL COMMENT '止盈止损-止盈价'"],
  ['stock_pool', 'is_pullback_sell', "VARCHAR(8) NULL COMMENT '止盈止损-是否回落卖出（YES/NO）'"],
  ['stock_pool', 'pullback_sell_percent', "DECIMAL(10,2) NULL COMMENT '止盈止损-回落卖出百分比(%)'"],
  ['stock_pool', 'stop_loss_price', "DECIMAL(10,3) NULL COMMENT '止盈止损-止损价'"],
  ['stock_pool', 'order_quantity', "INT NULL COMMENT '止盈止损-委托数量'"],
  ['stock_pool', 'stop_loss_source', "VARCHAR(16) NULL COMMENT '止盈止损-止损价来源'"],
  ['watchlist', 'dk_status', "VARCHAR(8) DEFAULT NULL COMMENT 'DK状态（D/K）'"],
  ['watchlist', 'boll_status', "VARCHAR(16) DEFAULT NULL COMMENT 'BOLL指标'"],
  ['watchlist', 'ai_summary', "TEXT DEFAULT NULL COMMENT 'AI结论摘要'"],
  ['watchlist', 'ai_raw', "MEDIUMTEXT DEFAULT NULL COMMENT 'AI原始回复'"],
  ['watchlist', 'evaluated_at', "DATETIME DEFAULT NULL COMMENT '测评时间'"],
  ['sector_ma38_score', 'data_status', "VARCHAR(8) NOT NULL DEFAULT 'ok' COMMENT '板块评分数据状态'"],
];

async function collectMissingColumns(conn) {
  const [rows] = await conn.query(
    "SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()",
  );
  const existing = new Set(rows.map((r) => `${r.TABLE_NAME}.${r.COLUMN_NAME}`));
  return REQUIRED_COLUMNS.filter(([table, column]) => !existing.has(`${table}.${column}`));
}

async function applyMissingColumns(conn, missing, apply) {
  if (!missing.length) {
    console.log('表结构检查：复盘链路所需列均已存在\n');
    return;
  }
  console.log(`表结构检查：发现 ${missing.length} 个缺失列`);
  for (const [table, column, ddl] of missing) {
    const sql = `ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${ddl}`;
    if (!apply) {
      console.log(`  [试运行] ${sql}`);
      continue;
    }
    await conn.query(sql);
    console.log(`  ✅ 已补列 ${table}.${column}`);
  }
  console.log('');
}

/* ============================ 写库 ============================ */

const SNAPSHOT_COLUMNS = [
  'uuid', 'user_id', 'batch_id', 'snapshot_date', 'stock_code', 'stock_name',
  'quantity', 'latest_price', 'cost_price', 'market_value', 'total_cost',
  'daily_holding_cost', 'round_holding_cost', 'unrealized_pnl', 'pnl_ratio',
  'highest_profit', 'current_drawdown', 'highest_price',
  'warning_line', 'withdrawal_line', 'warning_price', 'withdrawal_price',
  'stock_status', 'danger_level', 'trend_type', 'trend_days', 'title', 'created_at',
];

const REVIEW_HOLDING_COLUMNS = [
  'uuid', 'review_id', 'stock_code', 'stock_name', 'quantity', 'cost_price', 'latest_price',
  'market_value', 'unrealized_pnl', 'pnl_ratio', 'created_at', 'updated_at',
];

/** stock_pool 写入列（created_at / updated_at 由 SQL 的 NOW() 填充） */
const STOCK_POOL_COLUMNS = [
  'uuid', 'user_id', 'stock_code', 'stock_name', 'security_type',
  'quantity', 'cost_price', 'latest_price', 'market_value', 'unrealized_pnl', 'pnl_ratio',
  'highest_profit', 'lowest_profit', 'current_drawdown', 'highest_price',
  'warning_line', 'withdrawal_line', 'warning_price', 'withdrawal_price',
  'stock_status', 'danger_level', 'is_profit', 'version', 'round_holding_cost',
];

function buildBatchId(block) {
  return `${block.date.replace(/-/g, '')}${block.time.replace(':', '')}00`;
}

/**
 * 本地墙钟时间 → 数据库 DATETIME
 *
 * drizzle/mysql2 读取 DATETIME 时按 UTC 解析，页面再用本地时区(+8)格式化；
 * 因此写库必须存「本地时间 - 8h」，否则晚间 21:23 会被读成次日 05:23。
 * 与仓库 scripts/fixSnapshotDates.mjs 的口径一致。
 */
const LOCAL_UTC_OFFSET_HOURS = 8;

function toDbDateTime(localDateTime) {
  const [datePart, timePart] = localDateTime.split(' ');
  const [y, mo, d] = datePart.split('-').map(Number);
  const [h, mi, s] = timePart.split(':').map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d, h - LOCAL_UTC_OFFSET_HOURS, mi, s || 0));
  const pad = (n) => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())} `
    + `${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}`;
}

function buildSnapshotDate(block) {
  return toDbDateTime(`${block.date} ${block.time}:00`);
}

/** 同日只有一个批次时标题用日期，多批次时带上时间以便区分 */
function buildReviewTitle(block, blocksPerDate) {
  const count = blocksPerDate.get(block.date) || 1;
  return count > 1
    ? `${block.date} ${block.time} 持仓复盘`
    : `${block.date} 持仓复盘`;
}

async function insertSnapshots(conn, userId, block, batchId, snapshotDate, title) {
  const placeholders = block.rows.map(() => `(${SNAPSHOT_COLUMNS.map(() => '?').join(', ')})`).join(', ');
  const values = [];
  for (const row of block.rows) {
    const m = row.metrics;
    values.push(
      randomUUID(),
      userId,
      batchId,
      snapshotDate,
      row.stockCode,
      row.stockName,
      row.quantity,
      priceStr(row.latestPrice, row.stockCode),
      priceStr(row.costPrice, row.stockCode),
      m.marketValue,
      m.totalCost,
      '0.00',
      '0.00',
      m.unrealizedPnl,
      m.pnlRatio,
      m.highestProfit,
      m.currentDrawdown,
      m.highestPrice,
      m.warningLine,
      m.withdrawalLine,
      m.warningPrice,
      m.withdrawalPrice,
      m.stockStatus,
      m.dangerLevel,
      null,
      null,
      title,
      snapshotDate,
    );
  }
  await conn.query(
    `INSERT INTO holding_snapshots (${SNAPSHOT_COLUMNS.map((c) => `\`${c}\``).join(', ')}) VALUES ${placeholders}`,
    values,
  );
}

async function insertReview(conn, userId, block, batchId, snapshotDate, title) {
  const [result] = await conn.query(
    `INSERT INTO review_records
      (uuid, user_id, batch_id, review_time, title, holding_data, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
    [
      randomUUID(),
      userId,
      batchId,
      snapshotDate,
      title,
      JSON.stringify(block.rows.map((r) => ({
        stockCode: r.stockCode,
        stockName: r.stockName,
        quantity: r.quantity,
        latestPrice: r.latestPrice,
        costPrice: r.costPrice,
      }))),
      snapshotDate,
      snapshotDate,
    ],
  );
  return result.insertId;
}

async function insertReviewHoldings(conn, reviewId, block, snapshotDate) {
  const heldRows = block.rows.filter((r) => r.quantity > 0);
  if (!heldRows.length) return 0;
  const placeholders = heldRows.map(() => `(${REVIEW_HOLDING_COLUMNS.map(() => '?').join(', ')})`).join(', ');
  const values = [];
  for (const row of heldRows) {
    values.push(
      randomUUID(),
      reviewId,
      row.stockCode,
      row.stockName,
      row.quantity,
      priceStr(row.costPrice, row.stockCode),
      priceStr(row.latestPrice, row.stockCode),
      row.metrics.marketValue,
      row.metrics.unrealizedPnl,
      row.metrics.pnlRatio,
      snapshotDate,
      snapshotDate,
    );
  }
  await conn.query(
    `INSERT INTO review_holdings (${REVIEW_HOLDING_COLUMNS.map((c) => `\`${c}\``).join(', ')}) VALUES ${placeholders}`,
    values,
  );
  return heldRows.length;
}

async function upsertStockPool(conn, userId, block) {
  const heldRows = block.rows.filter((r) => r.quantity > 0);
  let inserted = 0;
  let updated = 0;

  for (const row of heldRows) {
    const m = row.metrics;
    const [existing] = await conn.query(
      'SELECT id FROM stock_pool WHERE user_id = ? AND stock_code = ? AND deleted_at IS NULL LIMIT 1',
      [userId, row.stockCode],
    );

    const values = [
      userId,
      row.stockCode,
      row.stockName,
      classifySecurityType(row.stockCode),
      row.quantity,
      priceStr(row.costPrice, row.stockCode),
      priceStr(row.latestPrice, row.stockCode),
      m.marketValue,
      m.unrealizedPnl,
      m.pnlRatio,
      m.highestProfit,
      m.lowestProfit,
      m.currentDrawdown,
      m.highestPrice,
      m.warningLine,
      m.withdrawalLine,
      m.warningPrice,
      m.withdrawalPrice,
      m.stockStatus,
      m.dangerLevel,
      m.isProfit ? 1 : 0,
      1,
      '0.00',
    ];

    if (existing.length) {
      const id = existing[0].id;
      await conn.query(
        `UPDATE stock_pool SET
           stock_name = ?, security_type = ?, quantity = ?, cost_price = ?, latest_price = ?,
           market_value = ?, unrealized_pnl = ?, pnl_ratio = ?, highest_profit = ?, lowest_profit = ?,
           current_drawdown = ?, highest_price = ?, warning_line = ?, withdrawal_line = ?,
           warning_price = ?, withdrawal_price = ?, stock_status = ?, danger_level = ?, is_profit = ?,
           round_holding_cost = ?, updated_at = NOW()
         WHERE id = ?`,
        [
          values[2], values[3], values[4], values[5], values[6],
          values[7], values[8], values[9], values[10], values[11],
          values[12], values[13], values[14], values[15],
          values[16], values[17], values[18], values[19], values[20],
          values[22], id,
        ],
      );
      updated += 1;
    } else {
      const cols = STOCK_POOL_COLUMNS;
      await conn.query(
        `INSERT INTO stock_pool (${cols.map((c) => `\`${c}\``).join(', ')}, created_at, updated_at)
         VALUES (${cols.map(() => '?').join(', ')}, NOW(), NOW())`,
        [randomUUID(), ...values],
      );
      inserted += 1;
    }
  }

  return { inserted, updated };
}

/* ============================ 主流程 ============================ */

function parseArgs(argv) {
  const get = (prefix) => {
    const hit = argv.find((a) => a.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : '';
  };
  return {
    apply: argv.includes('--apply'),
    user: get('--user=') || 'all',
    file: get('--file=') ? path.resolve(process.cwd(), get('--file=')) : DEFAULT_FILE,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log('\n========== 回填复盘原始数据 ==========');
  console.log(`模式: ${args.apply ? '★ 实际写库' : '○ 试运行（加 --apply 才会写库）'}`);
  console.log(`数据文件: ${args.file}`);
  console.log(`目标账号: ${args.user}\n`);

  if (!fs.existsSync(args.file)) {
    throw new Error(`数据文件不存在: ${args.file}`);
  }

  // 1. 解析 + 清洗 + 指标
  const allBlocks = parseBlocks(fs.readFileSync(args.file, 'utf8'));
  const blocks = allBlocks.filter((b) => b.rows.length > 0);
  const skippedBlocks = allBlocks.filter((b) => b.rows.length === 0);
  canonicalizeStockNames(blocks);
  const { zeroRows } = computeMetrics(blocks);

  const totalRows = blocks.reduce((sum, b) => sum + b.rows.length, 0);
  const heldRows = blocks.reduce((sum, b) => sum + b.rows.filter((r) => r.quantity > 0).length, 0);
  const blocksPerDate = new Map();
  for (const b of blocks) blocksPerDate.set(b.date, (blocksPerDate.get(b.date) || 0) + 1);

  console.log(`解析结果: ${allBlocks.length} 个时间点，可用 ${blocks.length} 个，共 ${totalRows} 行`);
  console.log(`  其中 quantity=0 清仓行 ${zeroRows} 行，进入复盘持股 ${heldRows} 行`);
  if (skippedBlocks.length) {
    console.log(`  跳过空块: ${skippedBlocks.map((b) => `${b.date} ${b.time}`).join(', ')}`);
  }
  const lastBlock = blocks[blocks.length - 1];
  console.log(`  最后一个时间点: ${lastBlock.date} ${lastBlock.time}（${lastBlock.rows.filter((r) => r.quantity > 0).length} 只持仓）\n`);

  // 2. 连接数据库，解析账号
  const conn = await mysql.createConnection(
    process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms',
  );

  try {
    const [userRows] = await conn.query('SELECT id, username FROM users ORDER BY id');
    const wanted = args.user === 'all'
      ? userRows.filter((u) => ['admin', 'ljc'].includes(u.username))
      : userRows.filter((u) => u.username === args.user);
    if (!wanted.length) {
      throw new Error(`未找到目标账号: ${args.user}（库内账号：${userRows.map((u) => u.username).join(', ')}）`);
    }
    console.log(`目标账号: ${wanted.map((u) => `${u.username}(id=${u.id})`).join(', ')}\n`);

    // 3. 表结构守卫
    const missing = await collectMissingColumns(conn);
    await applyMissingColumns(conn, missing, args.apply);

    // 4. 试运行：打印样例后退出
    if (!args.apply) {
      console.log('样例（第一个时间点前 3 行）:');
      for (const row of blocks[0].rows.slice(0, 3)) {
        console.log(`  ${row.stockCode} ${row.stockName} qty=${row.quantity} 现价=${row.latestPrice} 成本=${row.costPrice}`
          + ` 市值=${row.metrics.marketValue} 盈亏=${row.metrics.unrealizedPnl} 状态=${row.metrics.stockStatus}`);
      }
      console.log('\n将写入 stock_pool 的当前持仓:');
      for (const row of lastBlock.rows.filter((r) => r.quantity > 0)) {
        console.log(`  ${row.stockCode} ${row.stockName} 警戒价=${row.metrics.warningPrice} 撤离价=${row.metrics.withdrawalPrice}`);
      }
      console.log('\n[试运行结束] 未写入任何数据\n');
      return;
    }

    // 5. 实际写库（单事务）
    await conn.beginTransaction();
    const stats = {
      batches: 0,
      snapshots: 0,
      reviews: 0,
      reviewHoldings: 0,
      poolInserted: 0,
      poolUpdated: 0,
      skippedBatches: 0,
    };

    for (const user of wanted) {
      for (const block of blocks) {
        const batchId = buildBatchId(block);
        const snapshotDate = buildSnapshotDate(block);
        const title = buildReviewTitle(block, blocksPerDate);

        const [exists] = await conn.query(
          'SELECT 1 FROM holding_snapshots WHERE user_id = ? AND batch_id = ? LIMIT 1',
          [user.id, batchId],
        );
        if (exists.length) {
          stats.skippedBatches += 1;
          continue;
        }

        await insertSnapshots(conn, user.id, block, batchId, snapshotDate, title);
        stats.snapshots += block.rows.length;

        const reviewId = await insertReview(conn, user.id, block, batchId, snapshotDate, title);
        stats.reviews += 1;
        stats.reviewHoldings += await insertReviewHoldings(conn, reviewId, block, snapshotDate);
        stats.batches += 1;
      }

      const pool = await upsertStockPool(conn, user.id, lastBlock);
      stats.poolInserted += pool.inserted;
      stats.poolUpdated += pool.updated;
    }

    await conn.commit();

    console.log('========== 写入完成 ==========');
    console.log(`新增批次: ${stats.batches}（已存在跳过 ${stats.skippedBatches} 批）`);
    console.log(`holding_snapshots: ${stats.snapshots} 行`);
    console.log(`review_records: ${stats.reviews} 行`);
    console.log(`review_holdings: ${stats.reviewHoldings} 行`);
    console.log(`stock_pool: 新增 ${stats.poolInserted} 行，更新 ${stats.poolUpdated} 行\n`);
  } catch (error) {
    try { await conn.rollback(); } catch { /* 忽略回滚失败 */ }
    throw error;
  } finally {
    await conn.end();
  }
}

main().catch((error) => {
  console.error('\n❌ 回填失败:', error.message);
  process.exit(1);
});
