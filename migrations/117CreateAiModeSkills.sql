-- ============================================================
-- 117 AI 模式-技能绑定中间表（ai_mode_skills）
-- 涉及表：新建 ai_mode_skills；回填自 ai_modes.skill_ids
-- 用途：M11 替代逗号分隔字符串，可加唯一约束/索引，支持反查技能被哪些模式绑定
-- 说明：ai_modes.skill_ids 旧列保留不删（回滚兜底），代码不再写入
-- ============================================================

CREATE TABLE IF NOT EXISTS ai_mode_skills (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  mode_id BIGINT NOT NULL COMMENT '关联 ai_modes.id',
  skill_id BIGINT NOT NULL COMMENT '关联 ai_skills.id',
  sort INT NOT NULL DEFAULT 0 COMMENT '拼接顺序（保持原逗号串顺序）',
  UNIQUE KEY uk_mode_skill (mode_id, skill_id),
  INDEX idx_skill_id (skill_id)
);

-- 回填：逗号分隔 skill_ids 拆行，原顺序写入 sort（JSON_TABLE 需 MySQL 8.0+）
-- 注意：migrate.ts 每次启动都会重跑本文件，因此回填必须幂等：
--   1) JOIN ai_skills 只回填技能表中真实存在的 ID，避免把历史悬空 ID 反复写回；
--   2) ON DUPLICATE KEY 命中 (mode_id, skill_id) 唯一键时只更新 sort，不再报错。
INSERT INTO ai_mode_skills (mode_id, skill_id, sort)
SELECT m.id, CAST(jt.skill_id AS UNSIGNED), jt.idx - 1
FROM ai_modes m
JOIN JSON_TABLE(
  CONCAT('["', REPLACE(m.skill_ids, ',', '","'), '"]'),
  '$[*]' COLUMNS (idx FOR ORDINALITY, skill_id VARCHAR(10) PATH '$')
) jt
JOIN ai_skills s ON s.id = CAST(jt.skill_id AS UNSIGNED)
WHERE m.deleted_at IS NULL
  AND m.skill_ids IS NOT NULL
  AND m.skill_ids <> ''
ON DUPLICATE KEY UPDATE sort = VALUES(sort);
