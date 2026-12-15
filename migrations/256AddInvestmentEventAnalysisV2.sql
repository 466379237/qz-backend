-- ============================================================
-- 迁移 256：投资事件 AI 核验与复盘筛选数据底座
--   1) investment_events 新增当前指针与列表筛选冗余字段；ai_eval_status 增加 AI_PARTIAL
--   2) review_records 新增 event_scope_json（复盘手动/合并范围配置）
--   3) 新增 5 张表：事实修订 / 状态历史 / 分析版本 / 板块关系 / 板块别名
--   4) 旧事件保守回填修订与状态快照（可知时间取 updated_at，不伪造为 created_at）
--   5) 幂等：建表 IF NOT EXISTS；加列/加索引重复执行由迁移执行器忽略 1060/1061；
--      回填使用 NOT EXISTS 保护，重复执行退出码 0
-- ============================================================

-- ---------- 1) investment_events 新列 ----------
ALTER TABLE investment_events ADD COLUMN current_revision_id BIGINT NULL;
ALTER TABLE investment_events ADD COLUMN current_analysis_version_id BIGINT NULL;
ALTER TABLE investment_events ADD COLUMN fact_status VARCHAR(24) NOT NULL DEFAULT 'NOT_CHECKED';
ALTER TABLE investment_events ADD COLUMN impact_direction VARCHAR(16) NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE investment_events ADD COLUMN impact_strength VARCHAR(16) NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE investment_events ADD COLUMN impact_start_date DATE NULL;
ALTER TABLE investment_events ADD COLUMN impact_end_date DATE NULL;
ALTER TABLE investment_events ADD COLUMN long_term TINYINT(1) NOT NULL DEFAULT 0;

-- ai_eval_status 扩枚举（MODIFY 本身幂等）
ALTER TABLE investment_events MODIFY COLUMN ai_eval_status ENUM('PENDING', 'AI_RUNNING', 'AI_DONE', 'AI_PARTIAL', 'AI_ERROR') NOT NULL DEFAULT 'PENDING';

-- ---------- 2) review_records 事件范围配置 ----------
ALTER TABLE review_records ADD COLUMN event_scope_json JSON NULL;

-- ---------- 3) 新表 ----------
CREATE TABLE IF NOT EXISTS investment_event_revisions (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  event_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  revision_no INT NOT NULL,
  title VARCHAR(200) NOT NULL,
  content TEXT NULL,
  occurred_at DATETIME NOT NULL,
  content_hash VARCHAR(64) NULL,
  backfilled TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ier_event_revision (event_id, revision_no),
  UNIQUE KEY uk_ier_uuid (uuid),
  KEY idx_ier_event_created (event_id, created_at),
  KEY idx_ier_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='关注事件事实原文修订';

CREATE TABLE IF NOT EXISTS investment_event_status_history (
  id BIGINT NOT NULL AUTO_INCREMENT,
  event_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  status_version_no INT NOT NULL,
  fact_revision_id BIGINT NULL,
  status VARCHAR(16) NOT NULL,
  level VARCHAR(16) NOT NULL,
  follow_expire_at DATETIME NULL,
  note TEXT NULL,
  stock_links_json JSON NULL,
  is_deleted TINYINT(1) NOT NULL DEFAULT 0,
  change_reason VARCHAR(24) NOT NULL DEFAULT 'UPDATE',
  backfilled TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_iesh_event_status_version (event_id, status_version_no),
  KEY idx_iesh_event_created (event_id, created_at),
  KEY idx_iesh_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='关注事件状态历史快照';

CREATE TABLE IF NOT EXISTS investment_event_analysis_versions (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  event_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  revision_id BIGINT NOT NULL,
  version_no INT NOT NULL,
  trigger_type VARCHAR(24) NOT NULL DEFAULT 'AI',
  parent_version_id BIGINT NULL,
  workflow_run_id BIGINT NULL,
  ai_mode_id BIGINT NULL,
  ai_model_id BIGINT NULL,
  schema_version VARCHAR(48) NOT NULL DEFAULT 'investment-event-analysis/v2',
  result_json JSON NULL,
  fact_status VARCHAR(24) NOT NULL DEFAULT 'NOT_CHECKED',
  impact_direction VARCHAR(16) NOT NULL DEFAULT 'UNKNOWN',
  impact_strength VARCHAR(16) NOT NULL DEFAULT 'UNKNOWN',
  impact_start_date DATE NULL,
  impact_end_date DATE NULL,
  long_term TINYINT(1) NOT NULL DEFAULT 0,
  information_cutoff_at DATETIME NULL,
  generated_at DATETIME NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'SUCCESS',
  error_code VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ieav_event_version (event_id, version_no),
  UNIQUE KEY uk_ieav_uuid (uuid),
  KEY idx_ieav_user_event_generated (user_id, event_id, generated_at),
  KEY idx_ieav_revision (revision_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='关注事件 AI/人工分析版本';

CREATE TABLE IF NOT EXISTS investment_event_sector_links (
  id BIGINT NOT NULL AUTO_INCREMENT,
  event_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  analysis_version_id BIGINT NOT NULL,
  raw_name VARCHAR(128) NOT NULL DEFAULT '',
  sector_code VARCHAR(32) NULL,
  sector_name VARCHAR(64) NOT NULL DEFAULT '',
  direction VARCHAR(16) NOT NULL DEFAULT 'UNKNOWN',
  strength VARCHAR(16) NOT NULL DEFAULT 'UNKNOWN',
  relevance VARCHAR(16) NOT NULL DEFAULT 'DIRECT',
  match_source VARCHAR(16) NOT NULL DEFAULT 'AI',
  reason TEXT NULL,
  confidence DECIMAL(5,4) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_iesl_user_sector_code (user_id, sector_code),
  KEY idx_iesl_event_version (event_id, analysis_version_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='关注事件分析板块关系';

CREATE TABLE IF NOT EXISTS investment_event_sector_aliases (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  alias_name VARCHAR(128) NOT NULL,
  normalized_alias VARCHAR(128) NOT NULL,
  sector_code VARCHAR(32) NULL,
  sector_name VARCHAR(64) NOT NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'SYSTEM',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_iesa_user_alias (user_id, normalized_alias)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='关注事件板块别名映射';

-- ---------- 4) 旧事件保守回填修订与状态快照 ----------
INSERT INTO investment_event_revisions (
  uuid, event_id, user_id, revision_no, title, content, occurred_at, content_hash, backfilled, created_at
)
SELECT UUID(), e.id, e.user_id, 1, e.title, e.content, e.occurred_at, NULL, 1, e.updated_at
FROM investment_events e
WHERE NOT EXISTS (
  SELECT 1 FROM investment_event_revisions r WHERE r.event_id = e.id AND r.revision_no = 1
);

UPDATE investment_events e
JOIN investment_event_revisions r ON r.event_id = e.id AND r.revision_no = 1
SET e.current_revision_id = r.id
WHERE e.current_revision_id IS NULL;

INSERT INTO investment_event_status_history (
  event_id, user_id, status_version_no, fact_revision_id, status, level,
  follow_expire_at, note, stock_links_json, is_deleted, change_reason, backfilled, created_at
)
SELECT
  e.id,
  e.user_id,
  1,
  (SELECT r.id FROM investment_event_revisions r WHERE r.event_id = e.id AND r.revision_no = 1 LIMIT 1),
  e.status,
  e.level,
  e.follow_expire_at,
  e.note,
  (SELECT JSON_ARRAYAGG(JSON_OBJECT(
      'stockCode', s.stock_code,
      'stockName', s.stock_name,
      'impact', s.impact,
      'reason', s.reason,
      'source', s.source
    ))
   FROM investment_event_stocks s
   WHERE s.event_id = e.id AND s.user_id = e.user_id),
  IF(e.deleted_at IS NULL, 0, 1),
  'BACKFILL',
  1,
  e.updated_at
FROM investment_events e
WHERE NOT EXISTS (
  SELECT 1 FROM investment_event_status_history h WHERE h.event_id = e.id AND h.status_version_no = 1
);
