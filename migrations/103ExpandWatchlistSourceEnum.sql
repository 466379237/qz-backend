-- ============================================================
-- 迁移 103：扩 watchlist.source 枚举，增加 REVIEW / SNAPSHOT
-- 对应代码：types/index.ts CreateWatchlistDto.source 已 SIGNAL|MANUAL|REVIEW|SNAPSHOT
--           schema.ts watchlist.source mysqlEnum 同步 SIGNAL|MANUAL|REVIEW|SNAPSHOT
-- 修复前 DB enum 仅有 SIGNAL|MANUAL，createIfAbsent 传 REVIEW/SNAPSHOT 时
-- MySQL 报 ERROR 1265 Data truncated for column 'source'，并被三处 try/catch 静默吞掉，
-- 导致"复盘/快照清零转入关注"功能表面看像"完全没生效"。
-- ============================================================

ALTER TABLE watchlist
  MODIFY COLUMN source
    ENUM('SIGNAL', 'MANUAL', 'REVIEW', 'SNAPSHOT')
    NOT NULL
    DEFAULT 'MANUAL'
    COMMENT '来源：SIGNAL信号 / MANUAL手动 / REVIEW复盘清零转入 / SNAPSHOT快照上传清零转入';
