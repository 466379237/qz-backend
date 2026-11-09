import { randomUUID } from 'node:crypto';
import { getDb } from '../config/database.js';
import { logger } from '../utils/logger.js';
import { isTradingDay } from '../utils/tradingDays.js';
import { SCHEDULER_TASKS } from './tasks/index.js';

/**
 * 统一调度器
 *
 * 为什么收口：
 *   原先 6 个 runner 各自 setInterval + 各自判断交易日/盘中时段，导致
 *   「新增任务必须改 server.ts」「多实例重复执行」「没有执行记录」三个问题。
 *   这里保留单进程内 setInterval（不引入 node-cron），但把任务注册、时间门禁、
 *   防重入、分布式租约、执行记录集中到一处，任务本身只关心「跑什么」。
 *
 * 单 tick 设计：
 *   基础 tick 固定 1s，每个任务各自维护 nextRunAt；长任务异步派发，互不阻塞。
 *   非盘中时段的任务每 5s 复查一次门禁，避免每秒重复判断交易日。
 *
 * 多实例：
 *   每轮执行前抢 sys_job_locks 的租约（locked_until 到期可抢占），
 *   抢不到就跳过本轮，不写执行记录；租约表缺失时降级为无锁并告警一次，
 *   避免单实例部署因漏跑迁移导致全部任务停摆。
 */

/** 基础心跳：1s（所有任务的最小判断粒度） */
const TICK_MS = 1000;
/** 时间门禁不满足时的复查间隔 */
const GATE_RECHECK_MS = 5000;
/** 默认租约时长（任务实际耗时超过该值会被其它实例抢占） */
const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000;
/** 执行记录保留天数与清理间隔 */
const RUN_LOG_RETENTION_DAYS = 7;
const RUN_LOG_PURGE_INTERVAL_MS = 60 * 60 * 1000;

/** A 股盘中时段（本地时间，与交易所上午/下午盘一致） */
const TRADING_SESSIONS = [
  { start: 9 * 60 + 30, end: 11 * 60 + 30 },
  { start: 13 * 60, end: 15 * 60 },
];

export type SchedulerTaskGate = 'always' | 'trading';

/** 一个可调度任务 */
export interface SchedulerTask {
  /** 唯一键，写入 sys_job_locks / sys_job_runs */
  key: string;
  /** 展示名，用于日志 */
  name: string;
  /** 基准执行间隔 */
  intervalMs: number;
  /** always=全天可跑；trading=仅交易日盘中 */
  gate?: SchedulerTaskGate;
  /** 启动后首次执行延迟，避开启动高峰 */
  initialDelayMs?: number;
  /** 租约时长，默认 10 分钟；长任务按实际耗时放大 */
  lockTtlMs?: number;
  /** 动态间隔（如做T尾盘提速），缺省用 intervalMs */
  resolveIntervalMs?: (now: Date) => number;
  run: (now: Date) => Promise<void>;
}

type JobStatus = 'SUCCESS' | 'FAILED';

interface TaskState {
  task: SchedulerTask;
  nextRunAt: number;
  running: boolean;
  lastRunAt: Date | null;
  lastStatus: JobStatus | null;
  lastDurationMs: number | null;
  lastError: string | null;
  /** 已记录过的门禁跳过键，避免同一天重复刷日志 */
  skippedKey: string | null;
}

export interface SchedulerTaskStatus {
  key: string;
  name: string;
  intervalMs: number;
  gate: SchedulerTaskGate;
  running: boolean;
  lastRunAt: string | null;
  lastStatus: JobStatus | null;
  lastDurationMs: number | null;
  lastError: string | null;
}

class JobScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly states = new Map<string, TaskState>();
  /** 实例标识：每次进程启动唯一，用于识别租约持有者 */
  private readonly instanceId = randomUUID().slice(0, 8);
  private lastRunLogPurgeAt = 0;
  /** 租约表缺失标记：置 true 后不再尝试加锁，降级为单实例语义 */
  private lockUnavailable = false;

  /** 启动调度器（幂等：重复调用直接返回） */
  start(): void {
    if (this.timer) return;
    const nowMs = Date.now();
    for (const task of SCHEDULER_TASKS) {
      if (this.states.has(task.key)) continue;
      this.states.set(task.key, {
        task,
        nextRunAt: nowMs + (task.initialDelayMs ?? 0),
        running: false,
        lastRunAt: null,
        lastStatus: null,
        lastDurationMs: null,
        lastError: null,
        skippedKey: null,
      });
    }
    const summary = SCHEDULER_TASKS
      .map((task) => `${task.name}(${formatInterval(task.intervalMs)}${task.gate === 'trading' ? '·盘中' : ''})`)
      .join('、');
    logger.info(`[scheduler] 统一调度器已启动，实例 ${this.instanceId}，tick ${TICK_MS / 1000}s：${summary}`);
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  /** 停止调度器（测试/热重载用） */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 当前各任务运行态（供健康检查/排查使用） */
  getStatus(): SchedulerTaskStatus[] {
    return [...this.states.values()].map((state) => ({
      key: state.task.key,
      name: state.task.name,
      intervalMs: state.task.intervalMs,
      gate: state.task.gate ?? 'always',
      running: state.running,
      lastRunAt: state.lastRunAt ? state.lastRunAt.toISOString() : null,
      lastStatus: state.lastStatus,
      lastDurationMs: state.lastDurationMs,
      lastError: state.lastError,
    }));
  }

  /** 一轮调度：按任务各自的 nextRunAt 异步派发，长任务不阻塞其它任务 */
  private tick(): void {
    const now = new Date();
    const nowMs = now.getTime();
    for (const state of this.states.values()) {
      if (state.running) continue;
      if (nowMs < state.nextRunAt) continue;
      if (!this.passGate(state, now)) continue;

      const interval = state.task.resolveIntervalMs?.(now) ?? state.task.intervalMs;
      state.nextRunAt = nowMs + Math.max(TICK_MS, interval);
      state.running = true;
      void this.execute(state, now);
    }
    this.maybePurgeRunLogs(nowMs);
  }

  /** 交易日 + 盘中时段门禁；不满足时 5s 后复查，并只在首次跳过时打日志 */
  private passGate(state: TaskState, now: Date): boolean {
    if ((state.task.gate ?? 'always') === 'always') return true;

    const dateKey = formatDateKey(now);
    let reason: string | null = null;
    if (!isTradingDay(dateKey)) reason = `${dateKey} 非交易日`;
    else if (!isTradingSession(now)) reason = '非盘中时段';

    if (reason) {
      const skipKey = `${dateKey}#${reason}`;
      if (state.skippedKey !== skipKey) {
        state.skippedKey = skipKey;
        logger.info(`[scheduler] ${state.task.name} 跳过：${reason}`);
      }
      state.nextRunAt = now.getTime() + GATE_RECHECK_MS;
      return false;
    }
    state.skippedKey = null;
    return true;
  }

  /** 执行一轮：抢租约 → 跑任务 → 释放租约 → 写执行记录 */
  private async execute(state: TaskState, startedAt: Date): Promise<void> {
    const task = state.task;
    const startedMs = Date.now();
    let status: JobStatus = 'SUCCESS';
    let message = '';
    let locked = false;

    try {
      locked = await this.acquireLock(task);
      if (!locked) {
        logger.debug(`[scheduler] ${task.key} 未抢到租约，跳过本轮`);
        return;
      }
      await task.run(startedAt);
    } catch (err: any) {
      status = 'FAILED';
      message = String(err?.message ?? err ?? '未知错误').slice(0, 500);
      logger.error(`[scheduler] ${task.name} 执行失败: ${message}`);
    } finally {
      state.running = false;
      if (locked) {
        await this.releaseLock(task);
        state.lastRunAt = new Date();
        state.lastStatus = status;
        state.lastDurationMs = Date.now() - startedMs;
        state.lastError = status === 'FAILED' ? message : null;
        await this.recordRun(task, status, startedAt, state.lastDurationMs, message);
      }
    }
  }

  /**
   * 抢租约（MySQL 行级租约，无 Redis 依赖）
   *
   * 为什么分两步而不是 INSERT ... ON DUPLICATE KEY UPDATE：
   *   mysql2 默认启用 CLIENT_FOUND_ROWS，重复键但未发生变更时 affectedRows 仍可能返回 1，
   *   无法用 affectedRows 区分「抢到」和「他人持有」。改成：
   *     1) UPDATE 只匹配已过期（或不存在）的行，命中即抢到；
   *     2) 未命中说明行不存在，用 INSERT IGNORE 抢首次创建，重复键返回 0。
   *   两种语句的 affectedRows 语义都不受 FOUND_ROWS 影响。
   */
  private async acquireLock(task: SchedulerTask): Promise<boolean> {
    if (this.lockUnavailable) return true;
    const ttlMs = task.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
    // 租约时长由代码常量决定（非用户输入），直接拼整数避免 INTERVAL 参数在不同 MySQL 版本的兼容问题
    const ttlMicros = Math.max(1, Math.round(ttlMs * 1000));
    const expiresAt = `DATE_ADD(NOW(3), INTERVAL ${ttlMicros} MICROSECOND)`;
    const pool = getDb().$client;
    try {
      const [updated]: any = await pool.query(
        `UPDATE sys_job_locks
            SET locked_by = ?, locked_until = ${expiresAt}
          WHERE job_key = ? AND locked_until <= NOW(3)`,
        [this.instanceId, task.key],
      );
      if (Number(updated?.affectedRows ?? 0) > 0) return true;

      const [inserted]: any = await pool.query(
        `INSERT IGNORE INTO sys_job_locks (job_key, locked_by, locked_until)
         VALUES (?, ?, ${expiresAt})`,
        [task.key, this.instanceId],
      );
      return Number(inserted?.affectedRows ?? 0) > 0;
    } catch (err: any) {
      // 漏跑 198 迁移时降级为无锁运行，避免整个调度体系停摆
      if (err?.errno === 1146) {
        this.lockUnavailable = true;
        logger.error('[scheduler] sys_job_locks 不存在，已降级为无锁运行（仅单实例部署安全），请执行 npm run db:migrate');
        return true;
      }
      throw err;
    }
  }

  /** 释放租约：只释放自己持有的那把锁 */
  private async releaseLock(task: SchedulerTask): Promise<void> {
    if (this.lockUnavailable) return;
    try {
      await getDb().$client.query(
        'UPDATE sys_job_locks SET locked_until = NOW(3), locked_by = \'\' WHERE job_key = ? AND locked_by = ?',
        [task.key, this.instanceId],
      );
    } catch (err: any) {
      // 释放失败最多让租约自然到期，不影响本轮结果
      logger.warn(`[scheduler] ${task.key} 释放租约失败: ${err?.message ?? err}`);
    }
  }

  /** 写执行记录；记录失败只降级为 debug，不影响任务本身 */
  private async recordRun(
    task: SchedulerTask,
    status: JobStatus,
    startedAt: Date,
    durationMs: number,
    message: string,
  ): Promise<void> {
    try {
      await getDb().$client.query(
        `INSERT INTO sys_job_runs (job_key, status, started_at, finished_at, duration_ms, message)
         VALUES (?, ?, ?, NOW(3), ?, ?)`,
        [task.key, status, startedAt, durationMs, message],
      );
    } catch (err: any) {
      logger.debug(`[scheduler] ${task.key} 执行记录写入失败: ${err?.message ?? err}`);
    }
  }

  /** 每小时最多清理一次 7 天前的执行记录，防止高频任务把表撑大 */
  private maybePurgeRunLogs(nowMs: number): void {
    if (nowMs - this.lastRunLogPurgeAt < RUN_LOG_PURGE_INTERVAL_MS) return;
    this.lastRunLogPurgeAt = nowMs;
    try {
      void getDb().$client.query(
        `DELETE FROM sys_job_runs WHERE started_at < DATE_SUB(NOW(3), INTERVAL ${RUN_LOG_RETENTION_DAYS} DAY) LIMIT 5000`,
      ).catch((err: any) => {
        logger.debug(`[scheduler] 执行记录清理失败: ${err?.message ?? err}`);
      });
    } catch (err: any) {
      logger.debug(`[scheduler] 执行记录清理跳过: ${err?.message ?? err}`);
    }
  }
}

/** 本地日期键 YYYY-MM-DD（不能用 toISOString，UTC 在凌晨会跨日） */
function formatDateKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 是否处于 A 股盘中时段（本地时间，区间左闭右开） */
function isTradingSession(date: Date): boolean {
  const minutes = date.getHours() * 60 + date.getMinutes();
  return TRADING_SESSIONS.some((session) => minutes >= session.start && minutes < session.end);
}

/** 间隔展示：秒/分钟/小时 */
function formatInterval(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}min`;
  return `${Math.round(ms / 3_600_000)}h`;
}

export const jobScheduler = new JobScheduler();

/** 启动统一调度器（server.ts 唯一入口） */
export function startScheduler(): void {
  jobScheduler.start();
}

/** 停止统一调度器（测试用） */
export function stopScheduler(): void {
  jobScheduler.stop();
}

/** 调度器运行态（排障/健康检查用） */
export function getSchedulerStatus(): SchedulerTaskStatus[] {
  return jobScheduler.getStatus();
}
