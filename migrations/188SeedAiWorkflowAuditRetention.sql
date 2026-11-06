-- 188: AI 工作流操作审计保留期配置（TTL）
--
-- 背景：186 建了 ai_workflow_audit_logs，这张表只增不改（每次创建/草稿/发布/回滚/
--   提示词变更各 1 行），没有清理机制就会无限膨胀，最终拖慢按时间范围的审计查询。
--
-- 策略：按 created_at 保留最近 N 天，默认 365 天。
--   为什么是 365：
--     1) 审计的用途是「谁在什么时候改了哪个版本」，内部追责/复盘通常按年度口径；
--     2) 写入频率极低——只有工作流/提示词变更才写，日常几十行量级，一年不到十万行，
--        体积与索引开销都可接受；
--     3) 365 天同时覆盖「跨财年对比」这类常见诉求，再长收益递减。
--   运营可在 sys_configs 覆盖为更短/更长的值；填非法值（<=0、非数字）时
--   resolveAuditRetentionDays() 会回落 365，清理任务不会因脏配置停摆。
--
-- 幂等：ON DUPLICATE KEY UPDATE 只刷新名称/分组/说明并清软删标记，
--   绝不覆盖运营已填的 config_value（否则重跑迁移会把保留期改回去）。
--
-- 索引：186 已建 idx_ai_wf_audit_created (created_at)，清理按该索引批量扫描，无需新增。

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES (UUID(), 'ai_workflow_audit_retention_days', '365', 'AI 工作流操作审计保留天数', 'ai_workflow',
        'ai_workflow_audit_logs 按 created_at 保留的天数，默认 365；小于 1 或非数字时回落 365', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;
