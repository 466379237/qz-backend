-- ============================================================
-- 082 调整指标状态字典：BOLL 精简粗选项 + 三字典新增上涨迟滞/下跌企稳
-- 涉及表：data_dicts / stock_pool / holding_snapshots / review_holdings
-- 变更：
--   1. 存量 boll_status「上区」→「上区待涨」、「下区」→「下区待涨」
--   2. 删除 boll_status 粗选项 ITEM：上区、下区
--   3. boll_status / skdj_status / macd_status 新增：上涨迟滞、下跌企稳
--   4. 重排 boll_status 保留项 sort；SKDJ/MACD 新项 sort=5/6
-- ============================================================

-- 1. 三表回填粗粒度 → 细粒度（幂等：仅匹配旧值）
UPDATE stock_pool
SET boll_status = '上区待涨', updated_at = NOW()
WHERE boll_status = '上区';

UPDATE stock_pool
SET boll_status = '下区待涨', updated_at = NOW()
WHERE boll_status = '下区';

UPDATE holding_snapshots
SET boll_status = '上区待涨'
WHERE boll_status = '上区';

UPDATE holding_snapshots
SET boll_status = '下区待涨'
WHERE boll_status = '下区';

UPDATE review_holdings
SET boll_status = '上区待涨', updated_at = NOW()
WHERE boll_status = '上区';

UPDATE review_holdings
SET boll_status = '下区待涨', updated_at = NOW()
WHERE boll_status = '下区';

-- 2. 删除 BOLL 粗选项 ITEM
DELETE FROM data_dicts
WHERE dict_key = 'boll_status'
  AND dict_row_type = 'ITEM'
  AND dict_value IN ('上区', '下区');

-- 3. 确保 BOLL 细粒度 5 项存在（仅跑过 065 的环境补齐；幂等 DELETE + INSERT）
DELETE FROM data_dicts
WHERE dict_key = 'boll_status'
  AND dict_row_type = 'ITEM'
  AND dict_value IN ('上区待涨', '上区下跌', '下区待涨', '下区下跌', '中间');

INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', 'BOLL指标', 'boll_status', '上区待涨', '上区待涨', 1, TRUE, '股价位于布林带上区且动能减弱，待变盘', NOW(), NOW()),
  (UUID(), 'ITEM', 'BOLL指标', 'boll_status', '上区下跌', '上区下跌', 2, TRUE, '股价位于布林带上区并开始回落', NOW(), NOW()),
  (UUID(), 'ITEM', 'BOLL指标', 'boll_status', '下区待涨', '下区待涨', 3, TRUE, '股价位于布林带下区，等待反弹', NOW(), NOW()),
  (UUID(), 'ITEM', 'BOLL指标', 'boll_status', '下区下跌', '下区下跌', 4, TRUE, '股价位于布林带下区并继续下探', NOW(), NOW()),
  (UUID(), 'ITEM', 'BOLL指标', 'boll_status', '中间', '中间', 5, TRUE, '股价位于布林带中轨附近', NOW(), NOW());

-- 4. 幂等：先删同名新值，再插入（表无 (dict_key, dict_value) 唯一约束）
DELETE FROM data_dicts
WHERE dict_key IN ('boll_status', 'skdj_status', 'macd_status')
  AND dict_row_type = 'ITEM'
  AND dict_value IN ('上涨迟滞', '下跌企稳');

INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', 'BOLL指标', 'boll_status', '上涨迟滞', '上涨迟滞', 8, TRUE, '上涨动能减弱、走势迟滞', NOW(), NOW()),
  (UUID(), 'ITEM', 'BOLL指标', 'boll_status', '下跌企稳', '下跌企稳', 9, TRUE, '下跌后企稳、等待方向选择', NOW(), NOW()),
  (UUID(), 'ITEM', 'SKDJ指标', 'skdj_status', '上涨迟滞', '上涨迟滞', 5, TRUE, 'SKDJ上涨动能减弱、走势迟滞', NOW(), NOW()),
  (UUID(), 'ITEM', 'SKDJ指标', 'skdj_status', '下跌企稳', '下跌企稳', 6, TRUE, 'SKDJ下跌后企稳', NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '上涨迟滞', '上涨迟滞', 5, TRUE, 'MACD上涨动能减弱、走势迟滞', NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '下跌企稳', '下跌企稳', 6, TRUE, 'MACD下跌后企稳', NOW(), NOW());

-- 5. 重排 boll_status 保留项 sort（最终 9 项）
UPDATE data_dicts SET sort = 1, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '上区待涨';

UPDATE data_dicts SET sort = 2, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '上区下跌';

UPDATE data_dicts SET sort = 3, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '下区待涨';

UPDATE data_dicts SET sort = 4, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '下区下跌';

UPDATE data_dicts SET sort = 5, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '中间';

UPDATE data_dicts SET sort = 6, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '持续突破';

UPDATE data_dicts SET sort = 7, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '持续下跌';

UPDATE data_dicts SET sort = 8, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '上涨迟滞';

UPDATE data_dicts SET sort = 9, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '下跌企稳';
