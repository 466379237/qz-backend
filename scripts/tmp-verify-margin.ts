/**
 * 临时验证脚本：打印妙想融资查询的原始结构，定位融资列名（验证后删除）
 * 运行：cd qz-backend && npx tsx scripts/tmp-verify-margin.ts
 */
import 'dotenv/config';
import axios from 'axios';

const MX_QUERY_URL = 'https://mkapi2.dfcfs.com/finskillshub/api/claw/query';
const apiKey = String(process.env.MX_APIKEY || '').trim();

async function run() {
  const query = '贵州茅台 融资余额 融资买入额 融券余额';
  console.log('查询:', query, '| apiKey 配置:', !!apiKey);
  const resp = await axios.post(
    MX_QUERY_URL,
    { toolQuery: query },
    { headers: { 'Content-Type': 'application/json', apikey: apiKey }, timeout: 90000 },
  );
  const inner = resp.data?.data?.data?.searchDataResultDTO || {};
  const tables = Array.isArray(inner.dataTableDTOList) ? inner.dataTableDTOList : [];
  const tags = Array.isArray(inner.entityTagDTOList) ? inner.entityTagDTOList : [];
  console.log('表数量:', tables.length, '| 标签数:', tags.length);
  tags.forEach((t: any, i: number) => {
    console.log(`[tag${i}] fullName=${t?.fullName} secuCode=${t?.secuCode} marketChar=${t?.marketChar}`);
  });
  tables.forEach((tb: any, i: number) => {
    console.log(`\n[table${i}] title=${tb?.title}`);
    console.log('  nameMap=', JSON.stringify(tb?.nameMap || {}));
    const table = tb?.table || {};
    console.log('  headName=', JSON.stringify(table.headName || []));
    for (const [k, v] of Object.entries(table)) {
      if (k === 'headName') continue;
      console.log(`  key=${k} value=`, JSON.stringify(v));
    }
  });
}

run().catch((e) => {
  console.error('❌', e?.response?.data || e?.message || e);
});