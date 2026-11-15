-- ============================================================
-- 迁移脚本 213: RAG 个人知识库（配置 / 文档 / 分块）+ knowledge.search 只读工具登记
-- 口径：
--   1) 向量以 JSON number[] 存在 rag_chunks.embedding，检索在应用层算余弦，不引入外部向量库；
--   2) rag_documents 按 user_id 隔离，软删除；分块随文档删除物理清理；
--   3) ai_tools 幂等登记：tool_key 唯一键保证不重复，冲突时只刷新展示类字段，
--      不覆盖 ai_enabled / status / risk_level / read_only，避免重跑把运营手工开关改掉。
-- ============================================================

CREATE TABLE IF NOT EXISTS rag_configs (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT NOT NULL AUTO_INCREMENT,
  base_url VARCHAR(255) NOT NULL COMMENT 'OpenAI 兼容基址（调用时拼 /embeddings）',
  embedding_model VARCHAR(64) NOT NULL COMMENT 'embedding 模型名',
  api_key VARCHAR(255) NOT NULL DEFAULT '' COMMENT 'API Key（接口只返回掩码）',
  timeout INT NOT NULL DEFAULT 30000 COMMENT '请求超时（毫秒）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_rag_config_uuid (uuid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='RAG 配置（单行，id=1）';

CREATE TABLE IF NOT EXISTS rag_documents (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL COMMENT '归属用户',
  title VARCHAR(128) NOT NULL COMMENT '标题',
  source_type VARCHAR(16) NOT NULL COMMENT 'TEXT=粘贴文本；FILE=上传文件',
  file_name VARCHAR(255) DEFAULT NULL COMMENT '上传文件名',
  char_count INT NOT NULL DEFAULT 0 COMMENT '正文字符数',
  chunk_count INT NOT NULL DEFAULT 0 COMMENT '分块数',
  status VARCHAR(16) NOT NULL DEFAULT 'READY' COMMENT 'READY / FAILED',
  error_message VARCHAR(500) DEFAULT NULL COMMENT '失败原因',
  embedding_model VARCHAR(64) DEFAULT NULL COMMENT '入库时使用的 embedding 模型',
  deleted_at DATETIME DEFAULT NULL COMMENT '软删除时间',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_rag_doc_uuid (uuid),
  KEY idx_rag_doc_user (user_id, deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='RAG 知识文档（个人知识库）';

CREATE TABLE IF NOT EXISTS rag_chunks (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT NOT NULL AUTO_INCREMENT,
  document_id BIGINT NOT NULL COMMENT '所属文档',
  user_id BIGINT NOT NULL COMMENT '冗余用户 id，便于检索过滤',
  chunk_index INT NOT NULL COMMENT '块序号（从 0 开始）',
  content TEXT NOT NULL COMMENT '块正文',
  char_count INT NOT NULL DEFAULT 0 COMMENT '正文字符数',
  embedding JSON DEFAULT NULL COMMENT '向量 number[]',
  embedding_model VARCHAR(64) NOT NULL COMMENT '向量所属模型',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_rag_chunk_uuid (uuid),
  KEY idx_rag_chunk_doc (document_id),
  KEY idx_rag_chunk_user_model (user_id, embedding_model)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='RAG 知识分块与向量';

INSERT INTO ai_tools (uuid, tool_key, tool_name, tool_group, risk_level, status, ai_enabled, read_only, audit_visible, owner_module, capability_brief, input_schema, output_summary)
VALUES (UUID(), 'knowledge.search', '个人知识检索', 'KNOWLEDGE', 'READ', 'ACTIVE', 1, 1, 1, 'services/rag',
 '{"key":"knowledge.search","name":"个人知识检索","summary":"从当前用户的个人知识库召回相关片段","inputSchema":{"type":"object","required":["query"],"properties":{"query":{"type":"string"},"topK":{"type":"integer","minimum":1,"maximum":20},"minScore":{"type":"number","minimum":0,"maximum":1}}}}',
 '{"type":"object","required":["query"],"properties":{"query":{"type":"string","description":"要检索的问题或关键词"},"topK":{"type":"integer","minimum":1,"maximum":20},"minScore":{"type":"number","minimum":0,"maximum":1}},"additionalProperties":false}',
 '返回 {items:[{documentId,title,chunkIndex,content,score}],total,model}，content 截断到 800 字')
ON DUPLICATE KEY UPDATE tool_name=VALUES(tool_name), tool_group=VALUES(tool_group), capability_brief=VALUES(capability_brief), input_schema=VALUES(input_schema), output_summary=VALUES(output_summary);
