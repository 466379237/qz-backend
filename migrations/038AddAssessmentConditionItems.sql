-- ============================================================
-- 迁移脚本 038: assessment_condition 数据字典新增两个字典项
-- "行情大跌" 和 "相关正面新闻"
-- ============================================================

-- 获取当前 assessment_condition 的最大 sort 值
-- 手动算一下目前已有的 ITEM 数量
INSERT INTO data_dicts (dict_row_type, dict_key, dict_label, dict_value, sort, enabled, description)
VALUES
  ('ITEM', 'assessment_condition', '行情大跌', 'market_plunge', 13, 1, '行情出现大幅下跌'),
  ('ITEM', 'assessment_condition', '相关正面新闻', 'related_positive_news', 14, 1, '有相关的正面新闻报道');
