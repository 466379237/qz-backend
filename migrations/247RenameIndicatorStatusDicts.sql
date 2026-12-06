-- ============================================================
-- 247 股票指标字典专家梳理：歧义值改名 + 三表回填 + 分组重排 + 小白副文案
-- 涉及表：data_dicts / stock_pool / holding_snapshots / review_holdings
-- 变更：
--   1. 三表回填：boll_status 改 5 值、macd_status 改 4 值（幂等：仅匹配旧值）
--   2. boll_status / macd_status 字典改值（label=value 同步改）+ 按看多/观望/看空重排 sort
--   3. skdj_status / volume_status 不改值，仅按信号分组重排 sort + description 润色为小白文案
--   4. dk_status 仅改 label：D状态→D（偏买入）、K状态→K（偏卖出）
-- 依据计划：docs/.trae/documents/股票指标下拉框专家梳理与小白友好优化-plan2.md
-- ============================================================

-- ============================================================
-- Part 1：三表存量数据回填（必须在字典改值后语义一致；幂等）
-- ============================================================

-- 1.1 BOLL：上区待涨 → 上轨整理
UPDATE stock_pool SET boll_status = '上轨整理', updated_at = NOW() WHERE boll_status = '上区待涨';
UPDATE holding_snapshots SET boll_status = '上轨整理' WHERE boll_status = '上区待涨';
UPDATE review_holdings SET boll_status = '上轨整理', updated_at = NOW() WHERE boll_status = '上区待涨';

-- 1.2 BOLL：上区下跌 → 上轨回落
UPDATE stock_pool SET boll_status = '上轨回落', updated_at = NOW() WHERE boll_status = '上区下跌';
UPDATE holding_snapshots SET boll_status = '上轨回落' WHERE boll_status = '上区下跌';
UPDATE review_holdings SET boll_status = '上轨回落', updated_at = NOW() WHERE boll_status = '上区下跌';

-- 1.3 BOLL：下区待涨 → 下轨蓄势
UPDATE stock_pool SET boll_status = '下轨蓄势', updated_at = NOW() WHERE boll_status = '下区待涨';
UPDATE holding_snapshots SET boll_status = '下轨蓄势' WHERE boll_status = '下区待涨';
UPDATE review_holdings SET boll_status = '下轨蓄势', updated_at = NOW() WHERE boll_status = '下区待涨';

-- 1.4 BOLL：下区下跌 → 下轨下探
UPDATE stock_pool SET boll_status = '下轨下探', updated_at = NOW() WHERE boll_status = '下区下跌';
UPDATE holding_snapshots SET boll_status = '下轨下探' WHERE boll_status = '下区下跌';
UPDATE review_holdings SET boll_status = '下轨下探', updated_at = NOW() WHERE boll_status = '下区下跌';

-- 1.5 BOLL：中间 → 中轨附近
UPDATE stock_pool SET boll_status = '中轨附近', updated_at = NOW() WHERE boll_status = '中间';
UPDATE holding_snapshots SET boll_status = '中轨附近' WHERE boll_status = '中间';
UPDATE review_holdings SET boll_status = '中轨附近', updated_at = NOW() WHERE boll_status = '中间';

-- 1.6 MACD：零上金叉 → 零轴上金叉
UPDATE stock_pool SET macd_status = '零轴上金叉', updated_at = NOW() WHERE macd_status = '零上金叉';
UPDATE holding_snapshots SET macd_status = '零轴上金叉' WHERE macd_status = '零上金叉';
UPDATE review_holdings SET macd_status = '零轴上金叉', updated_at = NOW() WHERE macd_status = '零上金叉';

-- 1.7 MACD：零下金叉 → 零轴下金叉
UPDATE stock_pool SET macd_status = '零轴下金叉', updated_at = NOW() WHERE macd_status = '零下金叉';
UPDATE holding_snapshots SET macd_status = '零轴下金叉' WHERE macd_status = '零下金叉';
UPDATE review_holdings SET macd_status = '零轴下金叉', updated_at = NOW() WHERE macd_status = '零下金叉';

-- 1.8 MACD：零上死叉 → 零轴上死叉
UPDATE stock_pool SET macd_status = '零轴上死叉', updated_at = NOW() WHERE macd_status = '零上死叉';
UPDATE holding_snapshots SET macd_status = '零轴上死叉' WHERE macd_status = '零上死叉';
UPDATE review_holdings SET macd_status = '零轴上死叉', updated_at = NOW() WHERE macd_status = '零上死叉';

-- 1.9 MACD：零下死叉 → 零轴下死叉
UPDATE stock_pool SET macd_status = '零轴下死叉', updated_at = NOW() WHERE macd_status = '零下死叉';
UPDATE holding_snapshots SET macd_status = '零轴下死叉' WHERE macd_status = '零下死叉';
UPDATE review_holdings SET macd_status = '零轴下死叉', updated_at = NOW() WHERE macd_status = '零下死叉';

-- ============================================================
-- Part 2：boll_status 字典改值 + 小白副文案 + 分组重排（看多1-3 / 观望4-6 / 看空7-9）
-- ============================================================

UPDATE data_dicts SET dict_label = '上轨整理', dict_value = '上轨整理', description = '股价冲到布林上轨后动能减弱，可能变盘，先别追高', sort = 5, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '上区待涨';

UPDATE data_dicts SET dict_label = '上轨回落', dict_value = '上轨回落', description = '股价从上轨区开始回落，短线转弱信号', sort = 7, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '上区下跌';

UPDATE data_dicts SET dict_label = '下轨蓄势', dict_value = '下轨蓄势', description = '股价贴近布林下轨等待反弹，低位机会区', sort = 1, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '下区待涨';

UPDATE data_dicts SET dict_label = '下轨下探', dict_value = '下轨下探', description = '股价贴着下轨继续阴跌，弱势，不要急于抄底', sort = 8, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '下区下跌';

UPDATE data_dicts SET dict_label = '中轨附近', dict_value = '中轨附近', description = '股价在中轨附近震荡，方向不明先观望', sort = 4, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '中间';

UPDATE data_dicts SET dict_label = '持续突破', dict_value = '持续突破', description = '沿上轨强势上行，趋势最强阶段', sort = 2, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '持续突破';

UPDATE data_dicts SET dict_label = '持续下跌', dict_value = '持续下跌', description = '沿下轨持续走弱，规避为主', sort = 9, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '持续下跌';

UPDATE data_dicts SET dict_label = '上涨迟滞', dict_value = '上涨迟滞', description = '还在涨但越涨越慢，警惕上涨力量衰竭', sort = 6, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '上涨迟滞';

UPDATE data_dicts SET dict_label = '下跌企稳', dict_value = '下跌企稳', description = '下跌后止跌横盘，可能反转向上', sort = 3, updated_at = NOW()
WHERE dict_key = 'boll_status' AND dict_row_type = 'ITEM' AND dict_value = '下跌企稳';

-- ============================================================
-- Part 3：macd_status 字典改值 + 小白副文案 + 分组重排（看多1-5 / 观望6-7 / 看空8-10）
-- ============================================================

UPDATE data_dicts SET dict_label = '零轴上金叉', dict_value = '零轴上金叉', description = '零轴上方金叉，最强看多信号', sort = 1, updated_at = NOW()
WHERE dict_key = 'macd_status' AND dict_row_type = 'ITEM' AND dict_value = '零上金叉';

UPDATE data_dicts SET dict_label = '零轴下金叉', dict_value = '零轴下金叉', description = '零轴下方金叉，弱势反弹，谨慎看多', sort = 2, updated_at = NOW()
WHERE dict_key = 'macd_status' AND dict_row_type = 'ITEM' AND dict_value = '零下金叉';

UPDATE data_dicts SET dict_label = '红柱放大', dict_value = '红柱放大', description = '红柱持续变长，上涨动能增强', sort = 3, updated_at = NOW()
WHERE dict_key = 'macd_status' AND dict_row_type = 'ITEM' AND dict_value = '红柱放大';

UPDATE data_dicts SET dict_label = '趋势向上', dict_value = '趋势向上', description = 'DIF/DEA 向上运行，中期趋势走强', sort = 4, updated_at = NOW()
WHERE dict_key = 'macd_status' AND dict_row_type = 'ITEM' AND dict_value = '趋势向上';

UPDATE data_dicts SET dict_label = '下跌企稳', dict_value = '下跌企稳', description = '绿柱缩短走平，下跌接近尾声，可能反转', sort = 5, updated_at = NOW()
WHERE dict_key = 'macd_status' AND dict_row_type = 'ITEM' AND dict_value = '下跌企稳';

UPDATE data_dicts SET dict_label = '绿柱缩短', dict_value = '绿柱缩短', description = '绿柱在缩短但还没翻红，空头减弱先观望', sort = 6, updated_at = NOW()
WHERE dict_key = 'macd_status' AND dict_row_type = 'ITEM' AND dict_value = '绿柱缩短';

UPDATE data_dicts SET dict_label = '上涨迟滞', dict_value = '上涨迟滞', description = '红柱在缩短，上涨动能减弱', sort = 7, updated_at = NOW()
WHERE dict_key = 'macd_status' AND dict_row_type = 'ITEM' AND dict_value = '上涨迟滞';

UPDATE data_dicts SET dict_label = '零轴上死叉', dict_value = '零轴上死叉', description = '零轴上方死叉，强势股高位回调信号', sort = 8, updated_at = NOW()
WHERE dict_key = 'macd_status' AND dict_row_type = 'ITEM' AND dict_value = '零上死叉';

UPDATE data_dicts SET dict_label = '零轴下死叉', dict_value = '零轴下死叉', description = '零轴下方死叉，弱势延续，规避为主', sort = 9, updated_at = NOW()
WHERE dict_key = 'macd_status' AND dict_row_type = 'ITEM' AND dict_value = '零下死叉';

UPDATE data_dicts SET dict_label = '趋势向下', dict_value = '趋势向下', description = 'DIF/DEA 向下运行，中期趋势走弱', sort = 10, updated_at = NOW()
WHERE dict_key = 'macd_status' AND dict_row_type = 'ITEM' AND dict_value = '趋势向下';

-- ============================================================
-- Part 4：skdj_status 不改值，按信号分组重排 + 小白副文案（看多1-3 / 观望4 / 看空5-6）
-- ============================================================

UPDATE data_dicts SET description = 'SKDJ低位金叉，短线买入信号', sort = 1, updated_at = NOW()
WHERE dict_key = 'skdj_status' AND dict_row_type = 'ITEM' AND dict_value = '金叉';

UPDATE data_dicts SET description = 'SKDJ持续向上，短线趋势走强', sort = 2, updated_at = NOW()
WHERE dict_key = 'skdj_status' AND dict_row_type = 'ITEM' AND dict_value = '趋势向上';

UPDATE data_dicts SET description = 'SKDJ超跌后企稳，短线可能反弹', sort = 3, updated_at = NOW()
WHERE dict_key = 'skdj_status' AND dict_row_type = 'ITEM' AND dict_value = '下跌企稳';

UPDATE data_dicts SET description = 'SKDJ上涨变慢，短线动能减弱先观望', sort = 4, updated_at = NOW()
WHERE dict_key = 'skdj_status' AND dict_row_type = 'ITEM' AND dict_value = '上涨迟滞';

UPDATE data_dicts SET description = 'SKDJ高位死叉，短线卖出信号', sort = 5, updated_at = NOW()
WHERE dict_key = 'skdj_status' AND dict_row_type = 'ITEM' AND dict_value = '死叉';

UPDATE data_dicts SET description = 'SKDJ持续向下，短线趋势走弱', sort = 6, updated_at = NOW()
WHERE dict_key = 'skdj_status' AND dict_row_type = 'ITEM' AND dict_value = '趋势向下';

-- ============================================================
-- Part 5：volume_status 不改值，按信号分组重排 + 小白副文案（看多1-3 / 观望4-5 / 看空6-8）
-- ============================================================

UPDATE data_dicts SET description = '成交量放大且股价上涨，价量齐升，健康上涨', sort = 1, updated_at = NOW()
WHERE dict_key = 'volume_status' AND dict_row_type = 'ITEM' AND dict_value = '放量上涨';

UPDATE data_dicts SET description = '下跌但没人卖（缩量），抛压衰竭，跌不动了', sort = 2, updated_at = NOW()
WHERE dict_key = 'volume_status' AND dict_row_type = 'ITEM' AND dict_value = '缩量下跌';

UPDATE data_dicts SET description = '成交量极度萎缩到地量，常见于底部区域', sort = 3, updated_at = NOW()
WHERE dict_key = 'volume_status' AND dict_row_type = 'ITEM' AND dict_value = '地量';

UPDATE data_dicts SET description = '成交量与之前基本持平，方向不明先观望', sort = 4, updated_at = NOW()
WHERE dict_key = 'volume_status' AND dict_row_type = 'ITEM' AND dict_value = '平量';

UPDATE data_dicts SET description = '上涨但成交量在缩，没资金跟，上涨动力存疑', sort = 5, updated_at = NOW()
WHERE dict_key = 'volume_status' AND dict_row_type = 'ITEM' AND dict_value = '缩量上涨';

UPDATE data_dicts SET description = '成交量放大且股价下跌，恐慌抛售，短线回避', sort = 6, updated_at = NOW()
WHERE dict_key = 'volume_status' AND dict_row_type = 'ITEM' AND dict_value = '放量下跌';

UPDATE data_dicts SET description = '成交量放大但股价不涨，疑似主力出货，警惕', sort = 7, updated_at = NOW()
WHERE dict_key = 'volume_status' AND dict_row_type = 'ITEM' AND dict_value = '放量滞涨';

UPDATE data_dicts SET description = '突发巨量成交，常见于阶段顶部，警惕见顶', sort = 8, updated_at = NOW()
WHERE dict_key = 'volume_status' AND dict_row_type = 'ITEM' AND dict_value = '天量';

-- ============================================================
-- Part 6：dk_status 仅改 label（值 D/K 不动，无需回填业务表）
-- ============================================================

UPDATE data_dicts SET dict_label = 'D（偏买入）', updated_at = NOW()
WHERE dict_key = 'dk_status' AND dict_row_type = 'ITEM' AND dict_value = 'D';

UPDATE data_dicts SET dict_label = 'K（偏卖出）', updated_at = NOW()
WHERE dict_key = 'dk_status' AND dict_row_type = 'ITEM' AND dict_value = 'K';
