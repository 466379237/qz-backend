-- ============================================================
-- 迁移脚本 162: AI 工作流定义 / 版本 / 节点定义（P0 地基）
-- 说明：
--   1) 三张表全部 CREATE TABLE IF NOT EXISTS，重复执行安全；
--   2) ai_workflows 只存元数据与「当前生效版本指针」，不放任何大字段；
--   3) ai_workflow_versions.definition 是版本快照（JSON，列表接口不 select）；
--   4) ai_workflow_nodes 是 definition 的摊平视图，用于发布前校验与按类型统计；
--   5) 唯一键命名统一加 ai_wf 前缀，避免与既有表索引重名。
-- ============================================================

CREATE TABLE IF NOT EXISTS ai_workflows (
  uuid VARCHAR(36) NOT NULL COMMENT '对外标识',
  id BIGINT NOT NULL AUTO_INCREMENT COMMENT '内部主键',
  workflow_key VARCHAR(64) NOT NULL COMMENT '稳定业务键，如 stock_eval_v1；代码只认这个',
  workflow_name VARCHAR(128) NOT NULL COMMENT '展示名',
  description VARCHAR(500) DEFAULT NULL COMMENT '用途说明',
  biz_scene VARCHAR(32) NOT NULL DEFAULT 'STOCK_EVAL' COMMENT '业务场景归属',
  status VARCHAR(16) NOT NULL DEFAULT 'DRAFT' COMMENT 'DRAFT/PUBLISHED/DISABLED',
  current_version_id BIGINT DEFAULT NULL COMMENT '当前生效版本，NULL 表示从未发布',
  enabled TINYINT(1) NOT NULL DEFAULT 0 COMMENT '单流程开关（与 sys_configs 双保险，读取以配置优先）',
  created_by BIGINT DEFAULT NULL COMMENT '创建人 userId',
  updated_by BIGINT DEFAULT NULL COMMENT '最后修改人 userId',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_wf_workflow_uuid (uuid),
  UNIQUE KEY uk_ai_wf_workflow_key (workflow_key),
  KEY idx_ai_wf_workflow_status (status),
  KEY idx_ai_wf_workflow_scene (biz_scene, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 工作流定义（元数据）';

CREATE TABLE IF NOT EXISTS ai_workflow_versions (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT NOT NULL AUTO_INCREMENT,
  workflow_id BIGINT NOT NULL COMMENT '关联 ai_workflows.id',
  version_no INT NOT NULL COMMENT '同 workflow 内从 1 递增',
  definition JSON NOT NULL COMMENT '版本快照 {nodes:[],edges:[]}，列表接口不 select',
  definition_hash VARCHAR(64) NOT NULL COMMENT '规范化 JSON 的 sha256，用于判重',
  status VARCHAR(16) NOT NULL DEFAULT 'DRAFT' COMMENT 'DRAFT/PUBLISHED/ARCHIVED',
  published_at DATETIME DEFAULT NULL,
  published_by BIGINT DEFAULT NULL,
  remark VARCHAR(255) DEFAULT NULL COMMENT '变更说明',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_wf_version_uuid (uuid),
  UNIQUE KEY uk_ai_wf_version_no (workflow_id, version_no),
  KEY idx_ai_wf_version_status (workflow_id, status),
  KEY idx_ai_wf_version_published (status, published_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 工作流版本（不可变快照）';

CREATE TABLE IF NOT EXISTS ai_workflow_nodes (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT NOT NULL AUTO_INCREMENT,
  version_id BIGINT NOT NULL COMMENT '关联 ai_workflow_versions.id',
  node_key VARCHAR(64) NOT NULL COMMENT '版本内唯一节点键',
  node_type VARCHAR(16) NOT NULL COMMENT 'start/llm/rule/tool/end（P0 闭集，无 retrieve）',
  node_name VARCHAR(128) NOT NULL COMMENT '展示名',
  handler_key VARCHAR(64) DEFAULT NULL COMMENT 'llm/rule/tool 必填；start/end 为空',
  seq INT NOT NULL DEFAULT 0 COMMENT '声明顺序（仅展示与排错，执行以 edges 为准）',
  config JSON DEFAULT NULL COMMENT '节点参数，只允许白名单标量键',
  timeout_ms INT DEFAULT NULL COMMENT '为空取全局 ai_workflow_node_timeout_ms',
  max_retry INT DEFAULT NULL COMMENT '为空取全局 ai_workflow_node_max_retry',
  next_node_key VARCHAR(64) DEFAULT NULL COMMENT '单出边冗余，便于排查',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_wf_node_uuid (uuid),
  UNIQUE KEY uk_ai_wf_node_key (version_id, node_key),
  KEY idx_ai_wf_node_type (version_id, node_type),
  KEY idx_ai_wf_node_seq (version_id, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 工作流节点定义（版本摊平）';
