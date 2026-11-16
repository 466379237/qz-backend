-- ============================================================
-- 迁移脚本 218：纠正股票智能体配置误选为 ETF/可转债智能体（幂等）
-- 说明：
--   1) stock_ai_mode_id 指向「可转债AI测评（多角色）」时，股票复盘/测评会按可转债口径分析
--      （输出「缺少可转债溢价率、强赎线」等错位文案），且与股票类型不匹配。
--   2) 仅在当前指向 ETF/可转债 类型智能体、且存在「股票AI测评（多角色）」时才纠正，
--      避免覆盖运营已正确配置的值。
--   3) 运行期另有类型校验兜底（review/stockEval 解析智能体时按名称识别类型并回退）。
-- ============================================================

UPDATE sys_configs
SET config_value = (
  SELECT m.id FROM ai_modes m
  WHERE m.mode_name = '股票AI测评（多角色）' AND m.deleted_at IS NULL
  LIMIT 1
)
WHERE config_key = 'stock_ai_mode_id'
  AND EXISTS (
    SELECT 1 FROM ai_modes cur
    WHERE cur.id = CAST(sys_configs.config_value AS UNSIGNED)
      AND cur.deleted_at IS NULL
      AND (cur.mode_name LIKE '%可转债%' OR cur.mode_name LIKE '%ETF%')
  )
  AND EXISTS (
    SELECT 1 FROM ai_modes m
    WHERE m.mode_name = '股票AI测评（多角色）' AND m.deleted_at IS NULL
  );
