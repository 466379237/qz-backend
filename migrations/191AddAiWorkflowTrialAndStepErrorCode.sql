-- 191: 试运行标记 + 细分错误码承载
--
-- 背景：
--   1) 编辑器需要用「未发布的草稿」试运行，产生的 run 必须能与正式执行区分；
--   2) 前端批次视图此前只能靠 error_message 文案匹配区分「日级配额拦截」等失败；
--      run.error_code 是引擎共用粗粒度数值码（2001），口径不能改，
--      因此新增独立的细分码列承载 errorCode（如 QUOTA_DAILY_EXCEEDED）。
--
-- 口径：
--   run_scene      NULL/空 = 正式执行；TRIAL = 编辑器试运行（真调模型，但业务写节点强制 propose）
--   error_code_name 细分错误码字符串；error_code 数值列保持原口径不变
--
-- 幂等：MySQL 8 不支持 ADD COLUMN IF NOT EXISTS，migrate.ts 已按 errno 1060 跳过重复列。
--   每个列单独一条 ALTER，避免「其中一列已存在」导致整条语句被跳过、另一列漏加。

ALTER TABLE `ai_workflow_runs`
  ADD COLUMN `run_scene` VARCHAR(16) DEFAULT NULL COMMENT '执行场景：NULL=正式，TRIAL=编辑器试运行' AFTER `trigger_type`;

ALTER TABLE `ai_workflow_runs`
  ADD COLUMN `error_code_name` VARCHAR(64) DEFAULT NULL COMMENT '细分错误码（如 QUOTA_DAILY_EXCEEDED），error_code 数值口径不变' AFTER `error_code`;

ALTER TABLE `ai_workflow_step_runs`
  ADD COLUMN `error_code_name` VARCHAR(64) DEFAULT NULL COMMENT '细分错误码，前端据此归类，不再匹配 error_message 文案' AFTER `error_message`;
