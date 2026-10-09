-- ============================================================
-- 迁移脚本 147: 添加数据源黑白名单管理字典
-- 功能：
--   1. 清理旧的 news_source_blacklist / news_source_whitelist 数据（幂等处理）
--   2. 插入 CATALOG 类目行（新闻源黑名单 / 新闻源白名单）
--   3. 插入 ITEM 字典值行（黑名单：nanhuangic.com；白名单：权威财经源）
-- 说明：
--   dict_value 存裸域名（小写、不带 www.），资讯查询按「相等或子域名」匹配；
--   黑名单命中剔除条目，白名单命中排序加权。管理入口：系统设置 → 数据字典。
-- ============================================================

-- 1. 清理旧数据（幂等处理，避免重复）
DELETE FROM data_dicts WHERE dict_key IN ('news_source_blacklist', 'news_source_whitelist');

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'CATALOG', '新闻源黑名单', 'news_source_blacklist', '', '', 0, TRUE, '资讯数据源黑名单：命中的来源域名（含子域名）资讯直接剔除', NOW(), NOW()),
  (UUID(), 'CATALOG', '新闻源白名单', 'news_source_whitelist', '', '', 0, TRUE, '资讯数据源白名单：命中的权威来源排序加权提前', NOW(), NOW());

-- 3. 插入 ITEM 字典值行
-- 3.1 黑名单（不权威来源：IC 供应商网站等转载旧闻）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', '新闻源黑名单', 'news_source_blacklist', '南皇电子', 'nanhuangic.com', 1, TRUE, 'IC 现货供应商网站，转载旧闻冒充新资讯', NOW(), NOW());

-- 3.2 白名单（权威财经源）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', '新闻源白名单', 'news_source_whitelist', '东方财富', 'eastmoney.com', 1, TRUE, '权威财经门户', NOW(), NOW()),
  (UUID(), 'ITEM', '新闻源白名单', 'news_source_whitelist', '财联社', 'cls.cn', 2, TRUE, '权威财经快讯', NOW(), NOW()),
  (UUID(), 'ITEM', '新闻源白名单', 'news_source_whitelist', '证券时报', 'stcn.com', 3, TRUE, '权威证券媒体', NOW(), NOW()),
  (UUID(), 'ITEM', '新闻源白名单', 'news_source_whitelist', '中国证券报', 'cs.com.cn', 4, TRUE, '权威证券媒体', NOW(), NOW()),
  (UUID(), 'ITEM', '新闻源白名单', 'news_source_whitelist', '上海证券报', 'cnstock.com', 5, TRUE, '权威证券媒体', NOW(), NOW()),
  (UUID(), 'ITEM', '新闻源白名单', 'news_source_whitelist', '第一财经', 'yicai.com', 6, TRUE, '权威财经媒体', NOW(), NOW()),
  (UUID(), 'ITEM', '新闻源白名单', 'news_source_whitelist', '财新网', 'caixin.com', 7, TRUE, '权威财经媒体', NOW(), NOW()),
  (UUID(), 'ITEM', '新闻源白名单', 'news_source_whitelist', '巨潮资讯', 'cninfo.com.cn', 8, TRUE, '证监会指定信息披露平台', NOW(), NOW()),
  (UUID(), 'ITEM', '新闻源白名单', 'news_source_whitelist', '21经济网', '21jingji.com', 9, TRUE, '权威财经媒体', NOW(), NOW());
