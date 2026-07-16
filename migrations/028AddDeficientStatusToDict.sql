-- ============================================================
-- 迁移脚本 028: 向 holding_status 字典追加「欠缺」状态
-- 功能：新增 ITEM 行，sort=6，作为锁定值不足的展示状态
-- ============================================================

INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES ('ITEM', '持股状态', 'holding_status', '欠缺', '欠缺', 6, TRUE, '锁定值不足，持仓数量或金额未达到锁定要求', NOW(), NOW());
