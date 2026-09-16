-- 复盘记录列表排序索引加固：使 ORDER BY review_time DESC, created_at DESC 完全走索引、免 filesort
-- 背景：列表之前 SELECT * 全行 + filesort 超大 JSON 触 ER_OUT_OF_SORTMEMORY(5000)，已改瘦投影；
--       本索引让排序走索引，从结构上彻底消除 filesort。
-- 注意：实际库中原有单列索引名为 idx_review_records_user_id（schema.ts 期望 idx_review_records_user_time 未落地），
--       故此处 drop 真实存在的单列索引，再建 schema.ts 同名复合索引。
-- 落地方式：勿跑 npm run db:migrate（无幂等账本），用 docker exec 单独幂等执行下述 DDL。
ALTER TABLE review_records DROP INDEX idx_review_records_user_id;
ALTER TABLE review_records ADD INDEX idx_review_records_user_time (user_id, deleted_at, review_time, created_at);