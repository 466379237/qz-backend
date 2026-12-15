-- 259: 单请求四角色（日复盘合并 LLM 调用）配置项
--
-- 背景：
--   日复盘逐股/总览当前按「4 角色并行 + 1 次汇总」调用模型（每项 5 次）。
--   新增 executionMode=single_pass_roles 后可用 1 次请求产出四角色观点 + 汇总；
--   本迁移只增加配置行，不改任何表结构，也不改 review_overview_v1 / review_stock_v1 定义。
--
-- 语义：
--   1) ai_mode_single_pass_enabled     总开关，默认 false（关闭时行为与改造前完全一致）；
--   2) ai_mode_single_pass_user_ids    灰度用户白名单，逗号分隔用户 id；* = 全量；
--   3) ai_mode_single_pass_max_tokens  单请求输出上限；空/0 时按模式 max_tokens×2 或汇总兜底。
--
-- 幂等 + 尊重运营配置：ON DUPLICATE KEY UPDATE 只刷新名称/分组/描述/启停，
-- 不覆盖运营已改的 config_value（与 185/187/189 的口径一致）。

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_mode_single_pass_enabled', 'false', '单请求四角色总开关', 'ai_mode',
   '开启后，声明 executionMode=single_pass_roles 的多角色模式用 1 次 LLM 请求产出四角色观点与汇总；默认关闭', 1, NOW(), NOW()),
  (UUID(), 'ai_mode_single_pass_user_ids', '', '单请求四角色灰度白名单', 'ai_mode',
   '逗号分隔的用户 id；* 表示全量。仅在总开关开启时生效', 1, NOW(), NOW()),
  (UUID(), 'ai_mode_single_pass_max_tokens', '16384', '单请求四角色输出上限(tokens)', 'ai_mode',
   '单次请求的输出上限；空或 0 时按模式 max_tokens×2 或汇总兜底值，最终按模型能力夹紧', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;
