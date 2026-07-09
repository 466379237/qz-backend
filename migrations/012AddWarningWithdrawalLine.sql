-- 止损配置表：新增警戒线、撤离线、持股状态字段
ALTER TABLE stop_loss_configs
  ADD COLUMN warning_line DECIMAL(5,2) DEFAULT NULL COMMENT '警戒线（百分比），盈利上涨后跌破此比例预警',
  ADD COLUMN withdrawal_line DECIMAL(5,2) DEFAULT NULL COMMENT '撤离线（百分比），跌破此比例建议撤离',
  ADD COLUMN holding_status VARCHAR(16) DEFAULT '持有' COMMENT '持股状态：持有/试探/稳定/紧急/撤离';
