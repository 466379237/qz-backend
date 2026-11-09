-- ============================================================
-- 迁移 198: 统一调度器基础表
--   1) sys_job_locks：任务租约锁，多实例部署时保证同一任务同一时刻只跑一份
--   2) sys_job_runs：任务执行记录，用于排查「为什么这轮没跑 / 跑失败」
-- 幂等：CREATE TABLE IF NOT EXISTS，可重复执行。
-- ============================================================

CREATE TABLE IF NOT EXISTS sys_job_locks (
  job_key VARCHAR(64) NOT NULL COMMENT '任务唯一键（与 SchedulerTask.key 一致）',
  locked_by VARCHAR(128) NOT NULL DEFAULT '' COMMENT '持有租约的实例标识',
  locked_until DATETIME(3) NOT NULL COMMENT '租约到期时刻，到期后可被其它实例抢占',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (job_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='统一调度器任务租约';

CREATE TABLE IF NOT EXISTS sys_job_runs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  job_key VARCHAR(64) NOT NULL COMMENT '任务唯一键',
  status VARCHAR(16) NOT NULL COMMENT 'SUCCESS / FAILED',
  started_at DATETIME(3) NOT NULL COMMENT '本轮开始时刻',
  finished_at DATETIME(3) NOT NULL COMMENT '本轮结束时刻',
  duration_ms INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '耗时（毫秒）',
  message VARCHAR(500) NOT NULL DEFAULT '' COMMENT '失败原因（成功为空）',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_job_started (job_key, started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='统一调度器任务执行记录';
