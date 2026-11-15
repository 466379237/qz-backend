-- ============================================================
-- 迁移 205: 废弃固定聊天工作流，改用「写接口 + 通用确认单」
--   聊天确认能力从「每条 CHAT 工作流 + 每个专用前端组件」重构为：
--     大模型判断意图 → 路由到 ai_tools WRITE 写接口 → 建独立确认单 → 通用动态表单回填 → 确认后落库。
--   因此旧的三条 CHAT 工作流 + 只读工具桥接 chat_tool_call_v1 不再被 chatOrchestrator 路由，直接归档。
-- ============================================================

UPDATE ai_workflows
SET enabled = 0, status = 'ARCHIVED', updated_at = NOW()
WHERE workflow_key IN ('dot_register_v1', 'channel_manage_v1', 'investment_event_create_v1', 'chat_tool_call_v1')
  AND deleted_at IS NULL;
