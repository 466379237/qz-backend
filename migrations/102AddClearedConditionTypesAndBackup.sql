-- ============================================================
-- 迁移脚本 102: 清零持仓历史表追加条件交易自动清空痕迹
-- 功能：
--   1. cleared_condition_types：清零时被自动清空的条件交易类型（JSON 字符串数组），如 ["止盈止损","网格交易"]
--      用于「关注股票购入检查」前端今日横幅展示："XX 已清仓转入关注，已自动清理条件交易（止盈止损、网格交易）"
--   2. condition_backup：清零前 stock_pool 条件交易字段原值备份（JSON 对象）
--      用于误清时 SQL 脚本恢复（清条件交易是破坏性操作）
-- ============================================================

-- 1. 幂等处理：若列已存在则跳过（MySQL 8+ 没有 CREATE OR REPLACE COLUMN，所以先查后 ALTER 的做法这里用存储过程兜底；或直接 ALTER，报错时捕获忽略）
--    执行时若列已存在 MySQL 会报 Duplicate column name，属预期范围

-- 2. 追加 cleared_condition_types JSON 列
ALTER TABLE cleared_holdings_history
  ADD COLUMN cleared_condition_types JSON NULL
  COMMENT '清零时自动清空的条件交易类型（JSON字符串数组：止盈止损/回落卖出/反弹买入/网格交易/锁定），用于当日确认提醒'
  AFTER reason;

-- 3. 追加 condition_backup JSON 列（条件交易字段原值备份，误清可恢复）
ALTER TABLE cleared_holdings_history
  ADD COLUMN condition_backup JSON NULL
  COMMENT '清零前条件交易字段备份（JSON对象：stopProfitLoss/pullbackSellPeak/pullbackSellCumulative/bounceBuyLow/bounceBuyCumulative/gridTrading/stockLock/amountLock）'
  AFTER cleared_condition_types;
