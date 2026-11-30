-- ============================================================
-- 迁移 236: 持仓做T对账结果表 + 开关
--   场景：进入个人复盘-个股页时，自动校验
--        上一交易日快照数量 + 当日正T首腿买入 - 当日反T首腿卖出 = 最新持有数量
--   1) stock_reconcile_checks：按「用户 + 股票 + 复盘日」保存一次对账结果，
--      result_json 保留全部检查项与异常明细，供页面标签与后续排查；
--   2) sys_configs：stock_reconcile_enabled / stock_reconcile_workflow_key。
--   幂等：CREATE TABLE IF NOT EXISTS；sys_configs 用 ON DUPLICATE KEY UPDATE。
-- ============================================================

CREATE TABLE IF NOT EXISTS stock_reconcile_checks (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  user_id BIGINT NOT NULL COMMENT '所属用户',
  stock_code VARCHAR(10) NOT NULL COMMENT '证券代码',
  stock_name VARCHAR(32) NOT NULL DEFAULT '' COMMENT '证券名称',
  trade_date DATE NOT NULL COMMENT '复盘日',
  prev_snapshot_date DATE NULL COMMENT '上一交易日快照日期',
  prev_qty INT NOT NULL DEFAULT 0 COMMENT '上一交易日快照数量',
  current_qty INT NOT NULL DEFAULT 0 COMMENT '当日最新持有数量',
  t_buy_qty INT NOT NULL DEFAULT 0 COMMENT '当日正T首腿买入合计',
  t_sell_qty INT NOT NULL DEFAULT 0 COMMENT '当日反T首腿卖出合计',
  t_count INT NOT NULL DEFAULT 0 COMMENT '当日做T记录笔数',
  expected_qty INT NOT NULL DEFAULT 0 COMMENT '期望数量（上一快照 + 买 - 卖）',
  residual_qty INT NOT NULL DEFAULT 0 COMMENT '差额（当前 - 期望），正=未登记买入，负=未登记卖出',
  balanced TINYINT NOT NULL DEFAULT 0 COMMENT '1=平衡',
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING' COMMENT 'BALANCED/UNBALANCED/RESOLVED/SKIPPED',
  risk_level VARCHAR(8) NOT NULL DEFAULT 'NONE' COMMENT 'NONE/LOW/MEDIUM/HIGH',
  result_json JSON NULL COMMENT '检查项/异常明细/快照/做T汇总全量',
  suggestion VARCHAR(255) NULL COMMENT '处理建议',
  run_id BIGINT NULL COMMENT '对账工作流 run id',
  checked_at DATETIME NULL COMMENT '最近一次检查时间',
  resolved_at DATETIME NULL COMMENT '标记已处理时间',
  resolved_by BIGINT NULL COMMENT '标记已处理的用户',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_src_user_stock_date (user_id, stock_code, trade_date),
  KEY idx_src_user_date (user_id, trade_date, balanced)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='持仓做T对账检查结果';

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'stock_reconcile_enabled', 'true', '持仓做T对账开关', 'ai',
   '个人复盘进入个股页时是否自动跑持仓对账检查（纯规则，不调用大模型）', 1, NOW(), NOW()),
  (UUID(), 'stock_reconcile_workflow_key', 'stock_reconcile_v1', '持仓做T对账工作流 key', 'ai',
   '空=关闭；填 workflowKey 后由该工作流执行对账检查', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;
