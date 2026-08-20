-- ============================================================
-- 094SeedChannels: 从 stock_pool 导入已有渠道商种子数据
-- 将 stock_source 为 NORTH_MASTER / RIDE_THE_WIND / MORNING_STAR
-- 的股票导入到 channels + channel_stocks 表
-- 使用 INSERT...SELECT 避免终端编码问题，NOT EXISTS 保证幂等
-- COLLATE utf8mb4_unicode_ci 解决跨表排序规则冲突
-- ============================================================

-- 1. 插入 3 个渠道商（名称从 data_dicts 获取中文标签）
INSERT INTO channels (uuid, user_id, name, enabled, remark)
SELECT UUID(), 1, dict_label, TRUE, CONCAT('从 stock_pool 导入，来源标识：', dict_value)
FROM data_dicts
WHERE dict_key = 'stock_source'
  AND dict_value IN ('NORTH_MASTER', 'RIDE_THE_WIND', 'MORNING_STAR')
  AND enabled = 1
  AND NOT EXISTS (
    SELECT 1 FROM channels ch
    WHERE ch.user_id = 1
      AND ch.name = data_dicts.dict_label COLLATE utf8mb4_unicode_ci
      AND ch.deleted_at IS NULL
  );

-- 2. 插入渠道商股票（从 stock_pool 去重后导入）
INSERT INTO channel_stocks (uuid, channel_id, user_id, stock_code, stock_name, buy_range, stop_loss_range, position, note)
SELECT
  UUID(),
  ch.id,
  1,
  sub.stock_code,
  sub.stock_name,
  sub.channel_buy_range,
  sub.channel_stop_loss_range,
  sub.channel_position,
  sub.note
FROM (
  SELECT stock_code, stock_name, stock_source,
         channel_buy_range, channel_stop_loss_range, channel_position, note,
         ROW_NUMBER() OVER (PARTITION BY stock_code ORDER BY updated_at DESC) AS rn
  FROM stock_pool
  WHERE stock_source IN ('NORTH_MASTER', 'RIDE_THE_WIND', 'MORNING_STAR')
    AND deleted_at IS NULL
) sub
JOIN data_dicts dd ON dd.dict_value = sub.stock_source COLLATE utf8mb4_unicode_ci
                   AND dd.dict_key = 'stock_source' AND dd.enabled = 1
JOIN channels ch ON ch.user_id = 1
                  AND ch.name = dd.dict_label COLLATE utf8mb4_unicode_ci
                  AND ch.deleted_at IS NULL
WHERE sub.rn = 1
  AND NOT EXISTS (
    SELECT 1 FROM channel_stocks cs
    WHERE cs.channel_id = ch.id
      AND cs.stock_code = sub.stock_code COLLATE utf8mb4_unicode_ci
      AND cs.deleted_at IS NULL
  );
