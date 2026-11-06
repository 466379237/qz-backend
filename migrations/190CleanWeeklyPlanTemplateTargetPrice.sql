-- 190: 移除周计划模板中的目标价占位片段
--
-- 背景：044 种子的 3 条默认模板带有「目标价 ¥{targetPrice}」/「{targetPrice}%」占位符，
--   但 WeeklyPlanDialog 没有目标价输入项，前端只能在填充时用正则把片段整体剔除
--   （见 qz-web/src/views/plans/WeeklyPlanDialog.vue 的 updateContentFromTemplate）。
--   模板源头与产品口径不一致，本迁移把占位符从种子数据里去掉，前端正则退化为无副作用的兜底。
--
-- 口径：机械移除片段，不做语义改写——
--   BUY_STOCK      '买入 {stockName}({stockCode})，目标价 ¥{targetPrice}' → '买入 {stockName}({stockCode})'
--   SELL_STOCK     '卖出 {stockName}({stockCode})，目标价 ¥{targetPrice}' → '卖出 {stockName}({stockCode})'
--   POSITION_CTRL  '仓位控制管理：建议仓位控制在 {targetPrice}% 以下'   → '仓位控制管理：建议仓位控制在以下'
--   （POSITION_CTRL 去占位符后是「控制在以下」，与前端口径一致；如需更自然的措辞请单独发起文案变更）
--
-- 只改仍等于 044 默认值的行：运营在模板管理里改过的内容不覆盖；
-- 即使自定义内容里仍有占位符，前端填充时仍会剔除，不会把占位符带进计划正文。
-- 不改历史 044，保持迁移可追溯。

UPDATE `plan_templates`
SET `content` = '买入 {stockName}({stockCode})',
    `updated_at` = NOW()
WHERE `type` = 'BUY_STOCK'
  AND `content` = '买入 {stockName}({stockCode})，目标价 ¥{targetPrice}';

UPDATE `plan_templates`
SET `content` = '卖出 {stockName}({stockCode})',
    `updated_at` = NOW()
WHERE `type` = 'SELL_STOCK'
  AND `content` = '卖出 {stockName}({stockCode})，目标价 ¥{targetPrice}';

UPDATE `plan_templates`
SET `content` = '仓位控制管理：建议仓位控制在以下',
    `updated_at` = NOW()
WHERE `type` = 'POSITION_CTRL'
  AND `content` = '仓位控制管理：建议仓位控制在 {targetPrice}% 以下';
