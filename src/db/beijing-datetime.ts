import { datetime } from 'drizzle-orm/mysql-core';
import type {
  DatetimeFsp,
  MySqlDateTimeBuilderInitial,
  MySqlDateTimeStringBuilderInitial,
} from 'drizzle-orm/mysql-core';
import { formatBeijingDateTime, parseBeijingDateTime } from '../config/timezone.js';

type DateTimeConfig = {
  mode?: 'date' | 'string';
  fsp?: DatetimeFsp;
};

/**
 * Date 模式 DATETIME 的统一北京时间编解码。
 *
 * 普通 Drizzle datetime 默认 toISOString：即使 MySQL 会话改成 +08，仍会写 UTC 字面值。
 * 这里显式把 Date 转成北京墙钟；读取时把无时区字符串按 +08 还原为真实时刻。
 * mode:'string' 保持驱动返回字符串的原契约，不在这里强制转 Date。
 */
export function beijingDateTime(name: string, config: DateTimeConfig & { mode: 'string' }): MySqlDateTimeStringBuilderInitial<string>;
export function beijingDateTime(name: string, config?: DateTimeConfig & { mode?: 'date' }): MySqlDateTimeBuilderInitial<string>;
export function beijingDateTime(name: string, config: DateTimeConfig = {}) {
  if (config.mode === 'string') return datetime(name, { ...config, mode: 'string' });

  const builder: any = datetime(name, { ...config, mode: 'date' });
  const originalBuild = builder.build.bind(builder);
  builder.build = (table: any) => {
    const column: any = originalBuild(table);
    column.mapToDriverValue = (value: Date) => formatBeijingDateTime(value, config.fsp ?? 0);
    column.mapFromDriverValue = (value: string | Date) => (
      value instanceof Date ? value : parseBeijingDateTime(value)
    );
    return column;
  };
  return builder;
}
