-- ============================================================
-- 迁移 215: 行情数据源注册表 data_sources
--   口径：
--     1) 页面负责「源是否存在 / 是否启用 / 超时 / 重试」，工作流只负责源顺序；
--     2) 种子只落本域三类 QUOTE/KLINE/SECTOR 共 7 条，非本域源（本地库/合成/
--        东财 datacenter/F10/腾讯指数兜底）不进表，后续批次再按各自分类接入；
--     3) 幂等：source_key 唯一；重跑只刷新展示字段，不覆盖运营改过的
--        enabled / timeout_ms / retry_count。
-- ============================================================

CREATE TABLE IF NOT EXISTS data_sources (
  uuid VARCHAR(36) NOT NULL COMMENT '外部标识',
  id BIGINT NOT NULL AUTO_INCREMENT,
  source_key VARCHAR(64) NOT NULL COMMENT '与 adapters sourceKey 一致，如 sina-hq',
  source_name VARCHAR(64) NOT NULL COMMENT '中文展示名',
  category ENUM('QUOTE','KLINE','SECTOR') NOT NULL COMMENT '数据源分类',
  level VARCHAR(4) NOT NULL DEFAULT 'L2' COMMENT 'L1 权威 / L2 实时 / L3 延迟 / L4 合成',
  host VARCHAR(128) NULL COMMENT '展示用主机（不参与请求）',
  timeout_ms INT NOT NULL DEFAULT 8000 COMMENT '单源超时(毫秒)',
  retry_count INT NOT NULL DEFAULT 0 COMMENT '单源重试次数(0=不重试)',
  enabled TINYINT(1) NOT NULL DEFAULT 1 COMMENT '启停：停用后 fail-closed 自动降级',
  description VARCHAR(255) NULL COMMENT '说明',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_data_source_uuid (uuid),
  UNIQUE KEY uk_data_source_key (source_key),
  KEY idx_data_source_category (category, enabled, deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='行情数据源注册表（页面管理增删启停，工作流只排序）';

-- 种子 7 条（本域三类）
INSERT INTO data_sources (uuid, source_key, source_name, category, level, host, timeout_ms, retry_count, enabled, description)
VALUES
  (UUID(), 'sina-hq', '新浪实时行情', 'QUOTE', 'L2', 'hq.sinajs.cn', 8000, 0, 1, '新浪实时行情（GBK 解码），行情首选源'),
  (UUID(), 'eastmoney-push2', '东财 push2 实时/板块', 'QUOTE', 'L2', 'push2.eastmoney.com', 8000, 0, 1, '东财 push2，实时行情兜底 / 板块指数日K'),
  (UUID(), 'eastmoney-push2delay', '东财 push2 延迟镜像', 'SECTOR', 'L3', 'push2delay.eastmoney.com', 8000, 0, 1, '东财 push2 主域被 WAF 拦截时的同构延迟镜像'),
  (UUID(), 'tencent-ifzq', '腾讯日K主源', 'KLINE', 'L2', 'web.ifzq.gtimg.cn', 8000, 0, 1, '腾讯日K主源（qfqday 前复权）'),
  (UUID(), 'tencent-qq-proxy', '腾讯日K备用', 'KLINE', 'L2', 'proxy.finance.qq.com', 8000, 0, 1, '腾讯日K备用（同结构同单位）'),
  (UUID(), 'sina-kline', '新浪日K兜底', 'KLINE', 'L2', 'quotes.sina.cn', 8000, 0, 1, '新浪日K兜底（volume 单位股→÷100 归一为手）'),
  (UUID(), 'mx-data', '妙想权威数据', 'SECTOR', 'L1', 'mkapi2.dfcfs.com', 10000, 0, 1, '妙想板块每日收盘价（需 MX_APIKEY），板块首选源')
ON DUPLICATE KEY UPDATE
  source_name = VALUES(source_name),
  category = VALUES(category),
  level = VALUES(level),
  host = VALUES(host),
  description = VALUES(description),
  deleted_at = NULL;
