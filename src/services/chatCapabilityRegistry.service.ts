import { aiToolService } from './aiTool.service.js';
import { channelService } from './channel.service.js';
import { logger } from '../utils/logger.js';

/**
 * 聊天可调用能力注册表（聊天动态化）
 *
 * 口径：
 *   1) 只读工具：ai_enabled=1 + ACTIVE + READ + read_only=1（复用 aiToolService.getAllowedTools）；
 *   2) 写接口：ai_enabled=1 + ACTIVE + WRITE + read_only=0 + formSchema 非空（复用 aiToolService.getAllowedWriteTools）；
 *      写接口不直接执行，必须由 chatWriteActionService 建确认单、用户回填后确认；
 *   3) 不再把「工作流」作为聊天能力暴露：写操作统一登记为 ai_tools 的 WRITE 工具，
 *      由大模型按意图路由到具体 toolKey，前端按 formSchema 渲染通用动态表单；
 *   4) 渠道商 id 无法由模型推断，随目录下发当前用户的渠道商清单（id + 名称），
 *      写接口的 channelId 只能从该清单选择，避免模型编造 id。
 */

export interface ChatToolCapability {
  key: string;
  name: string;
  description: string;
  inputSchema: any;
}

/** 可被聊天路由到的写接口（需确认），含 formSchema 供前端渲染确认表单 */
export interface ChatWriteToolCapability {
  key: string;
  name: string;
  description: string;
  inputSchema: any;
  formSchema: any;
}

/** 路由提示词用的渠道商字典项（只暴露 id 与名称） */
export interface ChatChannelOption {
  id: number;
  name: string;
}

export interface ChatCapabilityCatalog {
  tools: ChatToolCapability[];
  writeTools: ChatWriteToolCapability[];
  /** 当前用户的渠道商清单：仅当本次有 channel 类写接口时才查 */
  channels: ChatChannelOption[];
}

/** 渠道商写接口前缀：命中才需要下发渠道商清单 */
const CHANNEL_WRITE_PREFIX = 'write.channel.';

class ChatCapabilityRegistryService {
  /** 汇总当前可被聊天调用的只读工具、写接口与渠道商字典 */
  async list(params: { userId?: number } = {}): Promise<ChatCapabilityCatalog> {
    const toolList = await aiToolService.getList({ pageSize: 200, aiEnabled: true, status: 'ACTIVE' });
    const tools: ChatToolCapability[] = (toolList.list ?? [])
      .filter((tool) => tool.riskLevel === 'READ' && tool.readOnly)
      .map((tool) => ({
        key: tool.toolKey,
        name: tool.toolName,
        description: String(tool.description ?? '').trim(),
        inputSchema: null,
      }));

    // 工具入参 schema 需要详情接口才有；这里一次性补齐，数量受 ai_enabled 限制，成本可控
    for (const tool of tools) {
      const detail = await aiToolService.getDetail(tool.key);
      tool.inputSchema = detail?.inputSchema ?? {};
    }

    const writeTools: ChatWriteToolCapability[] = (await aiToolService.getAllowedWriteTools()).map((tool) => ({
      key: tool.toolKey,
      name: tool.toolName,
      description: String(tool.formSchema?.title ?? tool.toolName ?? '').trim(),
      inputSchema: tool.inputSchema ?? {},
      formSchema: tool.formSchema,
    }));

    return { tools, writeTools, channels: await this.loadChannels(params.userId, writeTools) };
  }

  /**
   * 渠道商字典：只在「有渠道商写接口 + 有 userId」时查询。
   * 查询失败降级为空清单（聊天不因此报错，模型会留空由用户手填）。
   */
  private async loadChannels(
    userId: number | undefined,
    writeTools: ChatWriteToolCapability[],
  ): Promise<ChatChannelOption[]> {
    if (!userId) return [];
    if (!writeTools.some((tool) => tool.key.startsWith(CHANNEL_WRITE_PREFIX))) return [];
    try {
      const rows = await channelService.listOptions(Number(userId));
      return (rows ?? [])
        .map((item: any) => ({ id: Number(item.id), name: String(item.name ?? '') }))
        .filter((item) => Number.isFinite(item.id) && item.id > 0);
    } catch (error: any) {
      logger.warn(`[chat] 渠道商清单加载失败，路由将不下发渠道商字典: ${error?.message || error}`);
      return [];
    }
  }
}

export const chatCapabilityRegistry = new ChatCapabilityRegistryService();
