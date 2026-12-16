-- ============================================================
-- 迁移 259：日复盘单请求四角色（A+B 合并调用）开关配置
--   只新增 3 条 sys_configs，不改任何表结构。
--
--   ai_mode_single_pass_enabled   总开关：false=关闭（默认，行为与改造前完全一致）
--   ai_mode_single_pass_user_ids  灰度用户白名单：逗号分隔的用户 id；* 表示全量；空=不生效
--   ai_mode_single_pass_max_tokens 单请求输出上限：默认 16384，运行时按模型能力夹紧
--
--   幂等：ON DUPLICATE KEY UPDATE 只做空写，不覆盖运维已改写过的值。
-- ============================================================
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_mode_single_pass_enabled', 'false', '单请求四角色总开关', 'ai',
   '开启后，配置了 executionMode=single_pass_roles/two_pass_roles 的多角色模式才走合并调用；关闭时回并行角色路径', 1, NOW(), NOW()),
  (UUID(), 'ai_mode_single_pass_user_ids', '', '单请求四角色灰度白名单', 'ai',
   '灰度用户 id，逗号分隔；* 表示全量；留空表示白名单不生效（仅总开关为 true 且白名单命中才合并）', 1, NOW(), NOW()),
  (UUID(), 'ai_mode_single_pass_max_tokens', '16384', '单请求四角色输出上限', 'ai',
   '单请求同时产出四角色观点与汇总时的 max_tokens，最终按模型能力夹紧', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE config_key = VALUES(config_key);
