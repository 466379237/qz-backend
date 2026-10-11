-- ============================================================
-- 迁移脚本 152: stock_pool 市场状态「已处理」标记
-- 功能：新增 market_status_ack 列，记录用户在个人复盘「市场状态确认」弹窗中
--       最近一次已处理（确认/跳过均算）的 AI 建议状态；
--       同一 AI 建议不重复提醒，仅当 AI 建议变化且仍与已保存状态不一致时才重新提醒。
-- 幂等：重复执行 ALTER ADD COLUMN 会因列已存在报错，由 migrate.ts try/catch 静默跳过；
--       首次落地须手动执行本文件的 ALTER（禁止重跑 db:migrate，见参考手册第十三章）。
-- ============================================================

ALTER TABLE stock_pool
  ADD COLUMN market_status_ack VARCHAR(16) NULL COMMENT '已处理的AI市场状态建议(确认/跳过均记录,同一建议不重复提醒)' AFTER market_status;