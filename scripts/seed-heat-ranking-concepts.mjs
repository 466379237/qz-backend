/**
 * 一次性种子脚本：东财板块热度榜（2026-09-07 全量 212）补充进概念板块库
 *
 * 背景：month-sectors（本月投资板块）页的候选来自 concept_boards（按 userId 隔离），
 * 库中缺少热度榜上的概念板块。本脚本把榜单 212 个板块补充进 admin / ljc 两个账号：
 *   - BK 码优先、名称兜底匹配未删概念，命中则跳过（不覆盖用户手工数据）；
 *   - 未命中则新建概念（仅建板块、不带成分股），remark 记录榜单快照来源；
 *   - 同用户存在同名软删概念时跳过（不复活，避免与 findDuplicateName 逻辑冲突）。
 * 幂等：可重复执行，第二次新建数为 0。
 *
 * 用法：在 qz-backend 目录执行
 *   node scripts/seed-heat-ranking-concepts.mjs
 *
 * 依赖环境变量 DATABASE_URL（可读 .env）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { randomUUID } from 'node:crypto';

/** 榜单快照日期（写入 remark） */
const SNAPSHOT_LABEL = '2026-09-07';
/** 目标账号（按 username 解析 id，避免硬编码 user_id） */
const TARGET_USERNAMES = ['admin', 'ljc'];

/** 东财板块热度榜全量 212（name/code/strength/status，来源 panicMThemeList 2026-09-07 10:16 抓取） */
const HEAT_RANKING = [
  { name: '半导体概念', code: 'BK0917', strength: 40965, status: '退潮' },
  { name: 'PCB', code: 'BK0877', strength: 38594, status: '退潮' },
  { name: '通信技术', code: 'BK1650', strength: 26064, status: '退潮' },
  { name: '元件', code: 'BK0459', strength: 25485, status: '退潮' },
  { name: '国产芯片', code: 'BK0891', strength: 17968, status: '退潮' },
  { name: '机器人概念', code: 'BK1090', strength: 16931, status: '退潮' },
  { name: '新能源车', code: 'BK0900', strength: 15646, status: '退潮' },
  { name: '农林牧渔', code: 'BK0433', strength: 10473, status: '回暖' },
  { name: '消费电子概念', code: 'BK1646', strength: 10355, status: '退潮' },
  { name: '中芯概念', code: 'BK0935', strength: 9280, status: '退潮' },
  { name: '电池技术', code: 'BK1648', strength: 8170, status: '退潮' },
  { name: '通信设备', code: 'BK0448', strength: 7778, status: '退潮' },
  { name: '新材料', code: 'BK0523', strength: 6596, status: '退潮' },
  { name: '光纤概念', code: 'BK1660', strength: 6481, status: '回暖' },
  { name: '农业种植', code: 'BK0888', strength: 6406, status: '回暖' },
  { name: '通用设备', code: 'BK0545', strength: 6050, status: '退潮' },
  { name: '电子化学品Ⅱ', code: 'BK1039', strength: 5960, status: '退潮' },
  { name: '英伟达概念', code: 'BK1161', strength: 5608, status: '退潮' },
  { name: '光刻机', code: 'BK0884', strength: 5513, status: '退潮' },
  { name: '商业航天', code: 'BK0963', strength: 4962, status: '退潮' },
  { name: '人工智能', code: 'BK0800', strength: 4599, status: '退潮' },
  { name: '储能概念', code: 'BK0989', strength: 4585, status: '退潮' },
  { name: '粮食概念', code: 'BK1086', strength: 4378, status: '回暖' },
  { name: '光伏概念', code: 'BK0588', strength: 4229, status: '退潮' },
  { name: '算力概念', code: 'BK1134', strength: 4219, status: '退潮' },
  { name: '光学光电子', code: 'BK1038', strength: 3962, status: '退潮' },
  { name: '消费电子', code: 'BK1037', strength: 3960, status: '退潮' },
  { name: '传感器', code: 'BK0905', strength: 3909, status: '退潮' },
  { name: 'LED概念', code: 'BK0580', strength: 3841, status: '退潮' },
  { name: '并购重组概念', code: 'BK1181', strength: 3668, status: '退潮' },
  { name: '新零售', code: 'BK0825', strength: 3606, status: '回暖' },
  { name: '汽车零部件', code: 'BK0481', strength: 3463, status: '退潮' },
  { name: '专用设备', code: 'BK0910', strength: 3423, status: '退潮' },
  { name: '转基因', code: 'BK0907', strength: 3025, status: '退潮' },
  { name: 'MLCC', code: 'BK0890', strength: 2961, status: '回暖' },
  { name: '军工', code: 'BK0490', strength: 2934, status: '退潮' },
  { name: '医疗器械概念', code: 'BK0668', strength: 2641, status: '回暖' },
  { name: '低空经济', code: 'BK1166', strength: 2581, status: '退潮' },
  { name: '新型工业化', code: 'BK1150', strength: 2495, status: '退潮' },
  { name: '一般零售', code: 'BK0482', strength: 2491, status: '回暖' },
  { name: '电商概念', code: 'BK0665', strength: 2479, status: '退潮' },
  { name: '电力设备', code: 'BK1200', strength: 2408, status: '退潮' },
  { name: '被动元件概念', code: 'BK0976', strength: 2400, status: '退潮' },
  { name: '节能环保', code: 'BK0494', strength: 2327, status: '退潮' },
  { name: '创投', code: 'BK0506', strength: 1946, status: '退潮' },
  { name: 'IGBT概念', code: 'BK1048', strength: 1714, status: '退潮' },
  { name: '土地流转', code: 'BK0632', strength: 1636, status: '回暖' },
  { name: '显示技术', code: 'BK1651', strength: 1500, status: '退潮' },
  { name: '其他电源设备Ⅱ', code: 'BK1034', strength: 1471, status: '回暖' },
  { name: 'BC电池', code: 'BK1148', strength: 1447, status: '退潮' },
  { name: '水产概念', code: 'BK0967', strength: 1441, status: '回暖' },
  { name: '可控核聚变', code: 'BK1163', strength: 1407, status: '退潮' },
  { name: '生态农业', code: 'BK0669', strength: 1345, status: '回暖' },
  { name: '氢能源', code: 'BK0864', strength: 1335, status: '退潮' },
  { name: '车联网(车路云)', code: 'BK0920', strength: 1327, status: '退潮' },
  { name: '塑料', code: 'BK0454', strength: 1324, status: '退潮' },
  { name: '海洋经济', code: 'BK0623', strength: 1302, status: '退潮' },
  { name: '新能源', code: 'BK0493', strength: 1248, status: '退潮' },
  { name: '钙钛矿电池', code: 'BK1094', strength: 1235, status: '退潮' },
  { name: '装修装饰Ⅱ', code: 'BK0725', strength: 1167, status: '回暖' },
  { name: '风能', code: 'BK0595', strength: 1161, status: '退潮' },
  { name: '计算机设备', code: 'BK0735', strength: 1101, status: '退潮' },
  { name: '小金属概念', code: 'BK0695', strength: 1076, status: '退潮' },
  { name: '核能核电', code: 'BK0577', strength: 1050, status: '退潮' },
  { name: '猪肉概念', code: 'BK0882', strength: 1039, status: '退潮' },
  { name: '食品饮料', code: 'BK0438', strength: 1016, status: '回暖' },
  { name: '零售概念', code: 'BK1655', strength: 976, status: '回暖' },
  { name: '非金属材料Ⅱ', code: 'BK1020', strength: 962, status: '回暖' },
  { name: '建筑装饰', code: 'BK1209', strength: 938, status: '退潮' },
  { name: '量子科技', code: 'BK0710', strength: 912, status: '退潮' },
  { name: '培育钻石', code: 'BK1023', strength: 900, status: '回暖' },
  { name: '新型城镇化', code: 'BK1080', strength: 837, status: '退潮' },
  { name: '独角兽', code: 'BK0835', strength: 837, status: '退潮' },
  { name: '玻璃玻纤', code: 'BK0546', strength: 833, status: '退潮' },
  { name: '信创', code: 'BK1104', strength: 827, status: '退潮' },
  { name: '元宇宙概念', code: 'BK1009', strength: 798, status: '退潮' },
  { name: '贬值受益', code: 'BK0812', strength: 785, status: '退潮' },
  { name: '微盘股', code: 'BK1158', strength: 785, status: '退潮' },
  { name: '发电机概念', code: 'BK1014', strength: 783, status: '回暖' },
  { name: 'TOPCon电池', code: 'BK1097', strength: 781, status: '退潮' },
  { name: '首发经济', code: 'BK1186', strength: 781, status: '退潮' },
  { name: '光伏设备', code: 'BK1031', strength: 735, status: '回暖' },
  { name: '家用电器', code: 'BK0456', strength: 720, status: '退潮' },
  { name: '科创板做市股', code: 'BK1108', strength: 711, status: '退潮' },
  { name: 'AI应用', code: 'BK1629', strength: 704, status: '退潮' },
  { name: '有色金属', code: 'BK0478', strength: 681, status: '退潮' },
  { name: '旅游酒店', code: 'BK0485', strength: 681, status: '回暖' },
  { name: '中药概念', code: 'BK0615', strength: 671, status: '回暖' },
  { name: 'AIGC概念', code: 'BK1111', strength: 660, status: '退潮' },
  { name: '养老概念', code: 'BK0653', strength: 650, status: '退潮' },
  { name: '参股银行', code: 'BK0525', strength: 637, status: '退潮' },
  { name: '国产软件', code: 'BK0696', strength: 637, status: '退潮' },
  { name: '婴童概念', code: 'BK0664', strength: 636, status: '退潮' },
  { name: '化学制品', code: 'BK0538', strength: 622, status: '退潮' },
  { name: 'HJT电池', code: 'BK0908', strength: 598, status: '退潮' },
  { name: '冰雪经济', code: 'BK1185', strength: 583, status: '退潮' },
  { name: '电网概念', code: 'BK1647', strength: 572, status: '退潮' },
  { name: '知识产权', code: 'BK0839', strength: 570, status: '退潮' },
  { name: '氟化工概念', code: 'BK0690', strength: 557, status: '退潮' },
  { name: '农化制品', code: 'BK0731', strength: 516, status: '退潮' },
  { name: '磷化工', code: 'BK1010', strength: 500, status: '退潮' },
  { name: '金属新材料', code: 'BK1288', strength: 500, status: '退潮' },
  { name: '创新药', code: 'BK1106', strength: 485, status: '回暖' },
  { name: '纺织服饰', code: 'BK0436', strength: 472, status: '退潮' },
  { name: '社会服务', code: 'BK1214', strength: 471, status: '退潮' },
  { name: '味蕾经济', code: 'BK1653', strength: 460, status: '退潮' },
  { name: '蓝宝石', code: 'BK0674', strength: 445, status: '退潮' },
  { name: '云计算', code: 'BK0579', strength: 409, status: '退潮' },
  { name: '传媒', code: 'BK0486', strength: 394, status: '退潮' },
  { name: '碳基材料', code: 'BK1006', strength: 381, status: '退潮' },
  { name: '钛白粉概念', code: 'BK0805', strength: 375, status: '回暖' },
  { name: '海南自贸', code: 'BK1193', strength: 372, status: '退潮' },
  { name: '在线教育', code: 'BK0662', strength: 365, status: '退潮' },
  { name: '文娱消费', code: 'BK1654', strength: 348, status: '退潮' },
  { name: '空气能热泵', code: 'BK1102', strength: 347, status: '退潮' },
  { name: '百度概念', code: 'BK0845', strength: 336, status: '退潮' },
  { name: '游戏Ⅱ', code: 'BK1046', strength: 333, status: '回暖' },
  { name: '航天航空', code: 'BK0480', strength: 322, status: '退潮' },
  { name: '海工装备', code: 'BK0601', strength: 318, status: '退潮' },
  { name: '电子后视镜', code: 'BK1125', strength: 308, status: '退潮' },
  { name: '稀缺资源', code: 'BK0519', strength: 306, status: '退潮' },
  { name: '轻工制造', code: 'BK1212', strength: 303, status: '退潮' },
  { name: '化学原料', code: 'BK1019', strength: 300, status: '退潮' },
  { name: '互联网服务', code: 'BK0447', strength: 287, status: '退潮' },
  { name: '绿色电力', code: 'BK1024', strength: 286, status: '退潮' },
  { name: '抗菌面料', code: 'BK1116', strength: 281, status: '退潮' },
  { name: '工程建设', code: 'BK0425', strength: 273, status: '退潮' },
  { name: '动力电池回收', code: 'BK1052', strength: 266, status: '退潮' },
  { name: '物流', code: 'BK0422', strength: 266, status: '退潮' },
  { name: '数字经济', code: 'BK1061', strength: 265, status: '退潮' },
  { name: '化工原料', code: 'BK0512', strength: 261, status: '退潮' },
  { name: '化学制药', code: 'BK0465', strength: 258, status: '退潮' },
  { name: '职业教育', code: 'BK1022', strength: 257, status: '退潮' },
  { name: '生物识别', code: 'BK0970', strength: 250, status: '退潮' },
  { name: 'IT服务Ⅱ', code: 'BK1238', strength: 243, status: '退潮' },
  { name: '病原体防治', code: 'BK1657', strength: 241, status: '退潮' },
  { name: '网络安全', code: 'BK0655', strength: 237, status: '退潮' },
  { name: '辅助生殖', code: 'BK0939', strength: 232, status: '回暖' },
  { name: '工业大麻', code: 'BK0856', strength: 229, status: '回暖' },
  { name: '脑机接口', code: 'BK0706', strength: 223, status: '退潮' },
  { name: '地热能', code: 'BK0622', strength: 222, status: '退潮' },
  { name: '中俄贸易概念', code: 'BK1072', strength: 217, status: '退潮' },
  { name: '造纸印刷', code: 'BK0470', strength: 211, status: '退潮' },
  { name: '专业工程', code: 'BK1248', strength: 211, status: '退潮' },
  { name: '大飞机', code: 'BK0814', strength: 182, status: '退潮' },
  { name: '北交所概念', code: 'BK0925', strength: 180, status: '回暖' },
  { name: '交运设备', code: 'BK0429', strength: 174, status: '退潮' },
  { name: '房地产开发', code: 'BK0451', strength: 154, status: '退潮' },
  { name: '磁悬浮概念', code: 'BK0975', strength: 150, status: '退潮' },
  { name: '生物制品', code: 'BK1044', strength: 140, status: '回暖' },
  { name: '专业服务', code: 'BK1043', strength: 136, status: '退潮' },
  { name: '精准诊断', code: 'BK1659', strength: 131, status: '回暖' },
  { name: 'PPP模式', code: 'BK0721', strength: 125, status: '退潮' },
  { name: '油气资源', code: 'BK1649', strength: 116, status: '退潮' },
  { name: '新消费', code: 'BK1652', strength: 99, status: '回暖' },
  { name: '农药兽药', code: 'BK0730', strength: 94, status: '退潮' },
  { name: '民爆概念', code: 'BK1066', strength: 91, status: '退潮' },
  { name: '油气设服', code: 'BK0606', strength: 88, status: '退潮' },
  { name: '医疗服务', code: 'BK0727', strength: 83, status: '回暖' },
  { name: 'REITs概念', code: 'BK0992', strength: 83, status: '退潮' },
  { name: '托育服务', code: 'BK1074', strength: 83, status: '退潮' },
  { name: '工业金属', code: 'BK1287', strength: 78, status: '回暖' },
  { name: '多元金融', code: 'BK0738', strength: 77, status: '退潮' },
  { name: '军工电子Ⅱ', code: 'BK1233', strength: 74, status: '退潮' },
  { name: '医药商业', code: 'BK1042', strength: 67, status: '回暖' },
  { name: '汽车服务', code: 'BK1016', strength: 63, status: '回暖' },
  { name: '煤化工概念', code: 'BK0492', strength: 58, status: '退潮' },
  { name: '创新医疗服务', code: 'BK1658', strength: 57, status: '退潮' },
  { name: '装修建材', code: 'BK0476', strength: 56, status: '退潮' },
  { name: '通信服务', code: 'BK0736', strength: 53, status: '退潮' },
  { name: '互联网金融', code: 'BK0637', strength: 42, status: '退潮' },
  { name: '动物保健Ⅱ', code: 'BK1254', strength: 42, status: '回暖' },
  { name: 'Web3.0', code: 'BK1110', strength: 41, status: '退潮' },
  { name: '雅下水电概念', code: 'BK1192', strength: 37, status: '退潮' },
  { name: '饰品', code: 'BK0734', strength: 36, status: '退潮' },
  { name: '公用事业', code: 'BK0427', strength: 33, status: '退潮' },
  { name: '互联网电商', code: 'BK1268', strength: 30, status: '退潮' },
  { name: '植物照明', code: 'BK1007', strength: 30, status: '退潮' },
  { name: '鸡肉概念', code: 'BK0887', strength: 25, status: '退潮' },
  { name: '橡胶', code: 'BK1018', strength: 22, status: '退潮' },
  { name: '电力', code: 'BK0428', strength: 19, status: '退潮' },
  { name: '广告营销', code: 'BK1220', strength: 17, status: '退潮' },
  { name: '通用航空', code: 'BK0625', strength: 14, status: '退潮' },
  { name: '特色药', code: 'BK1656', strength: 13, status: '回暖' },
  { name: '基础建设', code: 'BK1247', strength: 12, status: '退潮' },
  { name: '钢铁', code: 'BK0479', strength: 12, status: '退潮' },
  { name: '石油石化', code: 'BK0464', strength: 10, status: '退潮' },
  { name: '券商概念', code: 'BK0711', strength: 7, status: '退潮' },
  { name: '超超临界发电', code: 'BK1087', strength: 6, status: '退潮' },
  { name: '银行Ⅱ', code: 'BK0475', strength: 6, status: '退潮' },
  { name: '酿酒概念', code: 'BK0477', strength: 6, status: '回暖' },
  { name: '航运港口', code: 'BK0450', strength: 6, status: '回暖' },
  { name: '生物质能发电', code: 'BK1098', strength: 6, status: '退潮' },
  { name: '煤炭', code: 'BK0437', strength: 6, status: '退潮' },
  { name: '包装材料', code: 'BK0733', strength: 6, status: '退潮' },
  { name: '化学纤维', code: 'BK0471', strength: 6, status: '退潮' },
  { name: '煤炭开采', code: 'BK1250', strength: 6, status: '退潮' },
  { name: '资源开采概念', code: 'BK1017', strength: 6, status: '退潮' },
  { name: '汽车整车', code: 'BK1029', strength: 5, status: '退潮' },
  { name: '水泥', code: 'BK0424', strength: 5, status: '回暖' },
  { name: 'VPN', code: 'BK0885', strength: 5, status: '退潮' },
  { name: '教育', code: 'BK0740', strength: 5, status: '退潮' },
  { name: '船舶制造', code: 'BK0729', strength: 5, status: '退潮' },
  { name: '贸易Ⅱ', code: 'BK0484', strength: 5, status: '回暖' },
  { name: '房地产服务', code: 'BK1045', strength: 5, status: '退潮' },
  { name: 'IPv6', code: 'BK0897', strength: 5, status: '退潮' },
  { name: '贵金属', code: 'BK0732', strength: 5, status: '退潮' },
  { name: '地面兵装Ⅱ', code: 'BK1229', strength: 5, status: '退潮' },
  { name: '能源金属', code: 'BK1015', strength: 4, status: '回暖' },
  { name: '乘用车', code: 'BK1262', strength: 4, status: '退潮' },
  { name: '房屋建设Ⅱ', code: 'BK1246', strength: 4, status: '退潮' },
  { name: '保险Ⅱ', code: 'BK0474', strength: 3, status: '退潮' },
];

/** 归一化为 BK****（与 conceptBoard.service.normalizeBoardCode 一致） */
function normalizeBoardCode(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s) return null;
  const m = s.match(/BK\d+/);
  return m ? m[0] : null;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL');
    process.exit(1);
  }

  // 榜单内部按 BK 码去重（防数据源重复行）
  const ranking = [];
  const rankSeen = new Set();
  for (const item of HEAT_RANKING) {
    const code = normalizeBoardCode(item.code);
    const key = code || item.name;
    if (rankSeen.has(key)) continue;
    rankSeen.add(key);
    ranking.push({ ...item, code });
  }
  console.log(`榜单解析: ${HEAT_RANKING.length} 条，去重后 ${ranking.length} 条`);

  const conn = await mysql.createConnection(databaseUrl);
  console.log('已连接数据库');

  try {
    // 1. 解析目标用户
    const [users] = await conn.query(
      'SELECT id, username FROM users WHERE username IN (?)',
      [TARGET_USERNAMES]
    );
    const userMap = new Map(users.map((u) => [u.username, u.id]));
    for (const uname of TARGET_USERNAMES) {
      if (!userMap.has(uname)) throw new Error(`目标用户 ${uname} 不存在`);
    }

    await conn.beginTransaction();

    const stats = [];
    for (const username of TARGET_USERNAMES) {
      const userId = userMap.get(username);

      // 2. 已有概念索引：BK 码优先、名称兜底（与 upsertFromHotspot 去重规则一致）
      const [activeBoards] = await conn.query(
        'SELECT id, name, board_code FROM concept_boards WHERE user_id = ? AND deleted_at IS NULL',
        [userId]
      );
      const byCode = new Map();
      const byName = new Map();
      for (const b of activeBoards) {
        if (b.board_code) byCode.set(String(b.board_code).toUpperCase(), b);
        byName.set(b.name, b);
      }

      // 3. 同名软删概念保护：不复活、不新建
      const [deletedNames] = await conn.query(
        'SELECT DISTINCT name FROM concept_boards WHERE user_id = ? AND deleted_at IS NOT NULL',
        [userId]
      );
      const deletedNameSet = new Set(deletedNames.map((r) => r.name));

      let created = 0;
      let skipped = 0;
      let skippedDeleted = 0;
      for (const item of ranking) {
        const name = String(item.name || '').trim();
        if (!name) continue;
        const matched = (item.code && byCode.get(item.code)) || byName.get(name);
        if (matched) {
          skipped += 1;
          continue;
        }
        if (deletedNameSet.has(name)) {
          skippedDeleted += 1;
          continue;
        }
        const remark = `东财板块热度榜 ${SNAPSHOT_LABEL} 强度${item.strength} ${item.status}`;
        const now = new Date();
        await conn.query(
          `INSERT INTO concept_boards (uuid, user_id, name, board_code, remark, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [randomUUID(), userId, name, item.code, remark, now, now]
        );
        created += 1;
        // 同批次内防止榜单重复名/码再次插入
        if (item.code) byCode.set(item.code, { id: -1, name });
        byName.set(name, { id: -1, name });
      }

      stats.push({ username, userId, created, skipped, skippedDeleted });
    }

    await conn.commit();

    console.log('补充完成并已提交:');
    for (const s of stats) {
      console.log(
        `  ${s.username} (id=${s.userId}): 新建 ${s.created}，跳过(已存在) ${s.skipped}，跳过(同名软删) ${s.skippedDeleted}`
      );
    }

    // 4. 校验行数
    const [cnt] = await conn.query(
      `SELECT user_id, COUNT(*) AS cnt FROM concept_boards
         WHERE deleted_at IS NULL AND user_id IN (?) GROUP BY user_id`,
      [[...userMap.values()]]
    );
    for (const row of cnt) {
      console.log(`  concept_boards（未删）: user_id=${row.user_id} → ${row.cnt} 条`);
    }
  } catch (err) {
    try {
      await conn.rollback();
    } catch (_) {
      /* ignore */
    }
    console.error('失败（已回滚）:', err.message);
    process.exit(1);
  } finally {
    await conn.end();
  }
}

main();
