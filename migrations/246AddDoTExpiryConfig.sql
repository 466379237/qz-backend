-- ============================================================
-- 迁移脚本 246: 做T 记录有效期（期末收敛）配置项
--
-- 背景：
--   constants/doTParams.ts 历史口径为「P0 不自动 EXPIRED，跨日仍为 OPEN/PARTIAL」，
--   于是未完成做T会永久参与持股差额冲减，把真实持仓变动掩盖掉：
--   三个月前挂着的反T，今天仍在「解释」你的持仓变化，账永远是平的。
--   本次引入有效期，到期记录不再冲减差额，逾期量转为「欠仓」提示清理。
--
-- 口径（见 docs/system/DOT-EXPIRY-RECONCILE-PLAN.md）：
--   - 有效期按【交易日】计算，不用自然日；
--   - validDays 缺失 → do_t_expire_default_days（默认 1）
--   - validDays = 0（长期有效）→ do_t_expire_max_days（默认 10）兜底
--   - do_t_expire_enabled 关闭时回退旧口径
--
-- 幂等：WHERE NOT EXISTS 按 config_key 判重，重复执行安全。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'do_t_expire_enabled', 'true', '做T有效期收敛开关', 'do_t',
       '关闭后回退旧口径（所有未完成记录都参与差额冲减），仅在口径异常时紧急使用', 1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'do_t_expire_enabled' AND deleted_at IS NULL
);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'do_t_expire_default_days', '1', '做T默认有效期(交易日)', 'do_t',
       '做T记录未填有效期时采用。到期后不再冲减持股差额，逾期部分会转为「欠仓」提示清理', 1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'do_t_expire_default_days' AND deleted_at IS NULL
);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'do_t_expire_max_days', '10', '做T最长挂账(交易日)', 'do_t',
       '有效期选「长期有效」时的兜底上限，防止僵尸记录永久挂账、掩盖真实持仓变动', 1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'do_t_expire_max_days' AND deleted_at IS NULL
);
