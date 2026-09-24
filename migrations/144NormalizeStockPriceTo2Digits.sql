-- ============================================================
-- 144 股票类价格统一 2 位小数（列定义保持 DECIMAL(10,3)，ETF/可转债保留 3 位）
-- 背景：展示与业务口径统一为「股票 2 位、ETF·转债 3 位」；MySQL 单列无法按行变精度，
--       故列定义不变，只把「股票」类存量价格四舍五入到 2 位
-- 排除规则：证券代码后缀为 ETF(51/56/58/159) 或可转债(11/12) 的行不动
--           （后缀锚定、不加 ^，兼容 sh600745 / 1.600745 之类的带市场前缀代码）
-- 口径来源：qz-web/src/utils/securityType.js、qz-backend/src/utils/securityType.ts
-- 幂等：重复执行 ROUND(x,2) 无副作用
-- ============================================================

UPDATE stock_pool
SET cost_price = ROUND(cost_price, 2),
    latest_price = ROUND(latest_price, 2),
    highest_price = ROUND(highest_price, 2),
    warning_price = ROUND(warning_price, 2),
    withdrawal_price = ROUND(withdrawal_price, 2),
    grid_base_price = ROUND(grid_base_price, 2),
    grid_price_lower_limit = ROUND(grid_price_lower_limit, 2),
    stop_loss_base_price = ROUND(stop_loss_base_price, 2),
    take_profit_price = ROUND(take_profit_price, 2),
    stop_loss_price = ROUND(stop_loss_price, 2),
    pullback_sell_peak = ROUND(pullback_sell_peak, 2),
    bounce_buy_low = ROUND(bounce_buy_low, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';

UPDATE trades SET price = ROUND(price, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';

UPDATE stop_loss_configs SET stop_loss_price = ROUND(stop_loss_price, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';

UPDATE cleared_holdings_history
SET cost_price = ROUND(cost_price, 2), latest_price = ROUND(latest_price, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';

UPDATE signals SET suggested_price = ROUND(suggested_price, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';

UPDATE weekly_plans
SET target_price = ROUND(target_price, 2), actual_price = ROUND(actual_price, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';

UPDATE stock_prices
SET current_price = ROUND(current_price, 2), highest_price = ROUND(highest_price, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';

UPDATE holding_snapshots
SET latest_price = ROUND(latest_price, 2),
    cost_price = ROUND(cost_price, 2),
    highest_price = ROUND(highest_price, 2),
    warning_price = ROUND(warning_price, 2),
    withdrawal_price = ROUND(withdrawal_price, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';

UPDATE review_holdings
SET cost_price = ROUND(cost_price, 2),
    latest_price = ROUND(latest_price, 2),
    warning_price = ROUND(warning_price, 2),
    withdrawal_price = ROUND(withdrawal_price, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';

UPDATE operation_records SET avg_price = ROUND(avg_price, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';

UPDATE stock_ma_diff_history SET ma3 = ROUND(ma3, 2), ma8 = ROUND(ma8, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';

UPDATE chip_snapshots
SET current_price = ROUND(current_price, 2),
    avg_cost = ROUND(avg_cost, 2),
    peak_price = ROUND(peak_price, 2),
    cost_low90 = ROUND(cost_low90, 2),
    cost_high90 = ROUND(cost_high90, 2)
WHERE stock_code NOT REGEXP '(5[168][0-9]{4}|159[0-9]{3}|1[12][0-9]{4})$';