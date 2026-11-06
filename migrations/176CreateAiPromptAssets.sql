-- 176: 提示词资产库 ai_prompt_assets / ai_prompt_asset_versions（C-F prompt）
-- 作用：把散落在 provider 代码里的提示词抽成可配置资产；改内容只生成新版本，旧版本永不覆盖，
--       便于回答「某次 run 到底用了哪一版提示词」。
-- 幂等：CREATE TABLE IF NOT EXISTS + ALTER TABLE ADD COLUMN（重复执行由 migrate.ts 跳过 1060）。
-- 版本模型：资产（asset_key 唯一）1 → N 版本（(prompt_asset_id, version_no) 唯一，内容不可变），
--           current_version_id 指向当前生效版本；启停只改资产 status，不删版本。

CREATE TABLE IF NOT EXISTS ai_prompt_assets (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  asset_key VARCHAR(64) NOT NULL COMMENT '业务唯一键，llm 节点 promptAssetKey 引用',
  asset_name VARCHAR(128) NOT NULL,
  description VARCHAR(500) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE' COMMENT 'ACTIVE / DISABLED',
  current_version_id BIGINT NULL COMMENT '当前生效版本 id',
  current_version_no INT NULL COMMENT '当前生效版本号',
  variables_json TEXT NULL COMMENT '当前版本的变量声明快照（JSON 数组）',
  created_by BIGINT NOT NULL DEFAULT 0,
  updated_by BIGINT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_prompt_asset_uuid (uuid),
  UNIQUE KEY uk_ai_prompt_asset_key (asset_key),
  KEY idx_ai_prompt_asset_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='提示词资产主表';

CREATE TABLE IF NOT EXISTS ai_prompt_asset_versions (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  prompt_asset_id BIGINT NOT NULL,
  version_no INT NOT NULL COMMENT '同一资产内自增，从 1 起',
  content MEDIUMTEXT NOT NULL COMMENT '提示词正文，支持 {{变量}} 占位',
  variables_json TEXT NOT NULL COMMENT '变量声明（JSON 数组）',
  remark VARCHAR(255) NULL,
  created_by BIGINT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_prompt_ver_uuid (uuid),
  UNIQUE KEY uk_ai_prompt_ver_asset_no (prompt_asset_id, version_no),
  KEY idx_ai_prompt_ver_asset (prompt_asset_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='提示词资产版本（内容不可变）';

-- run 记录「这次执行用了哪一版提示词」：落在 step trace 上，按 runId 可一次查出
ALTER TABLE ai_workflow_step_runs
  ADD COLUMN prompt_asset_key VARCHAR(64) NULL COMMENT '本次引用的提示词资产 key（未引用为 NULL）';
ALTER TABLE ai_workflow_step_runs
  ADD COLUMN prompt_asset_version_id BIGINT NULL COMMENT '本次实际使用的提示词版本 id';
ALTER TABLE ai_workflow_step_runs
  ADD COLUMN prompt_asset_version_no INT NULL COMMENT '本次实际使用的提示词版本号';
