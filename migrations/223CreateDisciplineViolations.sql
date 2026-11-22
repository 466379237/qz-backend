-- ============================================================
-- 迁移 223: 违纪记录表 discipline_violations
--   口径：
--     1) 违纪只提醒：不阻断复盘、不阻断快照上传、不阻断完成个人复盘；
--     2) severity=INFO 表示「提示」（如新增股票未建计划），severity=WARN 表示「违纪」
--        （存量持仓出现无法被已登记做T解释的净增仓）；
--     3) 幂等唯一键 (user_id, trade_date, stock_code, violation_type)：
--        重复检测只刷新 delta/操作内容，不回退用户已处理的状态；
--     4) import_batch_id 只留痕，不进唯一键（NULL 会让唯一键失去幂等作用）；
--     5) P0 状态只有 PENDING/ACKNOWLEDGED/DISMISSED/WAIVED，
--        classification/resolved_t_record_id 为 P1 聊天补录预留列。
-- 幂等性：CREATE TABLE IF NOT EXISTS，重复执行安全
-- ============================================================

CREATE TABLE IF NOT EXISTS discipline_violations (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL COMMENT '对外唯一标识',
  user_id BIGINT NOT NULL COMMENT '所属用户ID（所有查询按此隔离）',
  trade_date DATE NOT NULL COMMENT '违纪发生日（成交日）',
  detected_at DATETIME NOT NULL COMMENT '检测时刻',
  review_id BIGINT NULL COMMENT '检测所在复盘 review_records.id',
  stock_code VARCHAR(10) NOT NULL COMMENT '证券代码',
  stock_name VARCHAR(32) NOT NULL COMMENT '证券名称',
  violation_type VARCHAR(24) NOT NULL COMMENT 'UNRECORDED_BUY=新增股票无计划 / UNRECORDED_T=存量净增仓未登记',
  severity VARCHAR(8) NOT NULL DEFAULT 'INFO' COMMENT 'INFO=提示 / WARN=违纪',
  operation_type VARCHAR(16) NOT NULL DEFAULT 'BUY' COMMENT 'BUY/SELL',
  operation_time VARCHAR(8) NULL COMMENT '成交时间 HH:mm:ss',
  operation_detail VARCHAR(255) NOT NULL COMMENT '操作内容（自动拼装）',
  delta_qty INT NULL COMMENT '相对基数的增量股数',
  delta_amount DECIMAL(14,2) NULL COMMENT '增量成交额',
  baseline_id BIGINT NULL COMMENT '关联 stock_baselines.id',
  import_batch_id VARCHAR(20) NOT NULL DEFAULT '' COMMENT '操作记录导入批次（仅留痕）',
  operation_record_ids JSON NULL COMMENT '涉及的 operation_records.id 数组',
  occurrence_no INT NOT NULL DEFAULT 1 COMMENT '该用户当日第几条（插入时聚合）',
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING' COMMENT 'PENDING/ACKNOWLEDGED/DISMISSED/WAIVED',
  classification VARCHAR(16) NULL COMMENT 'P1 预留：ADD_POSITION/T_RECORD/OTHER',
  resolved_t_record_id BIGINT NULL COMMENT 'P1 预留：补录成功后的做T记录',
  note VARCHAR(255) NULL COMMENT '用户说明/豁免原因',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_dv_uuid (uuid),
  UNIQUE KEY uk_dv_biz (user_id, trade_date, stock_code, violation_type),
  KEY idx_dv_user_date (user_id, trade_date, status),
  KEY idx_dv_status (user_id, status, detected_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='违纪记录（只提醒，不阻断复盘）';
