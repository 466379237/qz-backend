-- ============================================================
-- 048 复盘持股明细表新增风控指标固化字段
-- 新增字段：使用档位 + 警戒价格 + 撤离价格
-- 涉及表：review_holdings
-- 用途：在用户点击"下一只"或"完成个人复盘"按钮时，从 stock_pool 实时数据固化到 review_holdings
--       避免后续 stock_pool 被新上传覆盖导致历史复盘数据显示错乱
-- ============================================================

-- 复盘持股明细表新增风控指标字段（完成个人复盘时从 stock_pool 固化）
ALTER TABLE review_holdings
  ADD COLUMN grid_tier VARCHAR(16) DEFAULT NULL COMMENT '使用档位（完成个人复盘时从 stock_pool 固化）',
  ADD COLUMN warning_price DECIMAL(10,3) DEFAULT NULL COMMENT '警戒价格（完成个人复盘时从 stock_pool 固化）',
  ADD COLUMN withdrawal_price DECIMAL(10,3) DEFAULT NULL COMMENT '撤离价格（完成个人复盘时从 stock_pool 固化）';
