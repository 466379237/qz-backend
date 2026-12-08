-- ============================================================
-- 迁移 250: 战法测试模版 strategy_test_templates
--   场景：战法管理页新增「测试」环节，用户可为每个战法保存多套
--         「股票 + 时间区间 + 金额 + 测试规则」模版，并记录最近一次测试结果。
--   规则：
--     - rule_type 为空表示内置战法默认 direction_follow；
--     - 自建战法必须指定指标规则或条件单规则；
--     - last_result_json 只存最近一次测试的指标/成交/权益曲线摘要，不另建 run 表。
--   幂等：CREATE TABLE IF NOT EXISTS。
-- ============================================================

CREATE TABLE IF NOT EXISTS strategy_test_templates (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  user_id BIGINT NOT NULL COMMENT '所属用户',
  strategy_id BIGINT NOT NULL COMMENT 'strategies.id',
  name VARCHAR(64) NOT NULL COMMENT '模版名称',
  stock_code VARCHAR(10) NOT NULL COMMENT '测试股票代码',
  stock_name VARCHAR(32) NOT NULL DEFAULT '' COMMENT '测试股票名称',
  start_date DATE NOT NULL COMMENT '回测开始日',
  end_date DATE NOT NULL COMMENT '回测结束日',
  initial_cash DECIMAL(14,2) NOT NULL COMMENT '初始资金',
  order_amount DECIMAL(14,2) NOT NULL COMMENT '单笔买入金额',
  rule_type VARCHAR(32) NULL COMMENT '测试规则：空=direction_follow；指标规则或条件单规则',
  rule_params JSON NULL COMMENT '规则参数',
  is_default TINYINT NOT NULL DEFAULT 0 COMMENT '1=该战法默认模版',
  last_result_json JSON NULL COMMENT '最近一次测试结果（指标+成交+权益曲线）',
  last_run_at DATETIME NULL COMMENT '最近一次测试时间',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_stt_uuid (uuid),
  KEY idx_stt_user_strategy (user_id, strategy_id, updated_at),
  KEY idx_stt_user_default (user_id, strategy_id, is_default)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='战法测试模版';
