-- ============================================================
-- 迁移 230: 主动ETF持仓快照表 + 复盘主动ETF结果列
--   用途：个人复盘第 5 环节「主动ETF」
--     1) etf_fund_snapshots：按「用户 + ETF + 披露期」保存每期持仓，
--        供本次与上一期对比得出新增/删除（同一披露期重复采集只更新不新增）；
--     2) review_records.active_etf_check：保存本次复盘主动ETF汇总结果
--        （结构见 activeEtf.provider.ts 的结果契约）。
--   幂等：CREATE TABLE IF NOT EXISTS；列存在性由 migrate.ts 的 perStatement 预判。
-- ============================================================

CREATE TABLE IF NOT EXISTS etf_fund_snapshots (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  user_id BIGINT NOT NULL COMMENT '所属用户',
  etf_code VARCHAR(10) NOT NULL COMMENT 'ETF 代码',
  etf_name VARCHAR(64) NOT NULL COMMENT 'ETF 名称',
  fund_type VARCHAR(32) NULL COMMENT '东财基金类型 FTYPE',
  index_code VARCHAR(16) NULL COMMENT '跟踪指数代码；空=主动ETF',
  report_date VARCHAR(10) NOT NULL COMMENT '持仓披露截止日 YYYY-MM-DD',
  source VARCHAR(16) NOT NULL DEFAULT 'f10' COMMENT 'f10=全部披露 / mobile-top10=前十大',
  holding_count INT NOT NULL DEFAULT 0 COMMENT '持仓数量',
  holdings JSON NULL COMMENT '持仓明细数组',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_etf_snapshot_user_code_date (user_id, etf_code, report_date),
  KEY idx_etf_snapshot_user_code (user_id, etf_code, report_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='主动ETF持仓快照（按披露期）';

ALTER TABLE review_records
  ADD COLUMN active_etf_check JSON NULL COMMENT '主动ETF分析结果（个人复盘第5环节）';
