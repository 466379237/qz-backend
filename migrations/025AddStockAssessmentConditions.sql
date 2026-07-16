-- ============================================================
-- 迁移脚本 025: 创建股票评估条件表 + 预置评估条件数据字典
-- 用于手动评估判断（Transfer 穿梭框）
-- ============================================================

-- 1. 创建评估条件表
CREATE TABLE IF NOT EXISTS stock_assessment_conditions (
  id INT AUTO_INCREMENT PRIMARY KEY COMMENT '主键',
  stock_code VARCHAR(10) NOT NULL COMMENT '股票代码',
  condition_value VARCHAR(64) NOT NULL COMMENT '条件值（对应 data_dict.dictValue）',
  is_met TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否符合：1=符合, 0=不符合',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  UNIQUE KEY uk_stock_condition (stock_code, condition_value)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='股票评估条件表';

-- 2. 预置评估条件数据字典类目（CATALOG）
INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description)
VALUES
  ('CATALOG', '评估条件', 'assessment_condition', '评估条件', 'assessment_condition', 0, 1, '股票手动评估条件分类');

-- 3. 预置评估条件项（ITEM）
INSERT INTO data_dicts (dict_row_type, dict_key, dict_label, dict_value, sort, enabled, description)
VALUES
  ('ITEM', 'assessment_condition', '成交量放大', 'volume_up', 1, 1, '当日成交量明显放大'),
  ('ITEM', 'assessment_condition', 'MACD金叉', 'macd_golden_cross', 2, 1, 'MACD指标金叉信号'),
  ('ITEM', 'assessment_condition', '均线多头排列', 'ma_bullish', 3, 1, '短期均线在长期均线上方'),
  ('ITEM', 'assessment_condition', '股价站上5日线', 'price_above_ma5', 4, 1, '股价突破5日均线'),
  ('ITEM', 'assessment_condition', 'RSI超卖', 'rsi_oversold', 5, 1, 'RSI指标处于超卖区域'),
  ('ITEM', 'assessment_condition', 'KDJ金叉', 'kdj_golden_cross', 6, 1, 'KDJ指标金叉信号'),
  ('ITEM', 'assessment_condition', '布林带收窄', 'boll_squeeze', 7, 1, '布林带上下轨收窄，即将变盘'),
  ('ITEM', 'assessment_condition', '主力资金流入', 'capital_inflow', 8, 1, '主力资金净流入'),
  ('ITEM', 'assessment_condition', '突破前高', 'break_high', 9, 1, '股价突破前期高点'),
  ('ITEM', 'assessment_condition', '涨停板封单', 'limit_up_seal', 10, 1, '涨停板封单量大'),
  ('ITEM', 'assessment_condition', '利好消息催化', 'positive_news', 11, 1, '有利好消息推动'),
  ('ITEM', 'assessment_condition', '板块联动上涨', 'sector_rally', 12, 1, '所属板块整体走强');
