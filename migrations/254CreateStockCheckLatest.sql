-- ============================================================
-- 迁移 254: 股票最新成功检查登记 stock_check_latest
--   场景：复盘/检查类流程（关注股购入检查、渠道商持仓检查、复盘逐股、定时AI盯盘）
--         需要按「用户 + 流程 + 股票」判断当天 15:00 后是否已成功检查过，
--         避免同一股票在同一天被重复调用 LLM。
--   规则：
--     - valid_date 仅在成功且北京时间 >= 15:00 时写入当天日期；
--       15:00 前成功或失败均不写，保证「收盘后仍会再检查一次」「失败可重试」。
--     - last_result_json 保存最近一次成功结果快照，供跨复盘复用内容。
--   幂等：CREATE TABLE IF NOT EXISTS。
-- ============================================================

CREATE TABLE IF NOT EXISTS stock_check_latest (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  user_id BIGINT NOT NULL COMMENT '所属用户',
  scene VARCHAR(32) NOT NULL COMMENT 'WATCHLIST_PURCHASE/CHANNEL_HOLDING/REVIEW_STOCK/SCHEDULED_AI_WATCH',
  stock_code VARCHAR(10) NOT NULL COMMENT '证券代码',
  valid_date DATE NULL COMMENT '北京时间15:00后成功检查所属日期；NULL=当日尚未在收盘后成功',
  last_success_at DATETIME NULL COMMENT '最近一次成功检查完成时间（数据库本地时间）',
  last_result_json MEDIUMTEXT NULL COMMENT '最近一次成功结果快照，供跨复盘复用',
  last_run_id BIGINT NULL COMMENT '最近一次成功 run id',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_scl_uuid (uuid),
  UNIQUE KEY uk_scl_user_scene_code (user_id, scene, stock_code),
  KEY idx_scl_user_scene_valid (user_id, scene, valid_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='股票最新成功检查登记（按流程）';
