import axios from 'axios';
import { CONFIG } from '../config/index.js';
import { logger } from '../utils/logger.js';

/**
 * AI解析结果类型
 */
export interface ParseResult {
  type: 'trade' | 'signal' | null;
  data?: Record<string, any>;
  error?: string;
  confidence: number;
}

/**
 * AI解析服务 — 调用 LLM API 解析短信内容
 */
export class AiParserService {

  /**
   * 构建 System Prompt
   */
  private buildSystemPrompt(): string {
    return `你是一个股票短信解析助手。请将用户提供的短信内容解析为结构化JSON。
根据短信类型，输出以下两种JSON之一：

【交易确认短信】输出格式：
{"type":"trade","data":{"stockCode":"600519","stockName":"贵州茅台","tradeType":"BUY","quantity":100,"price":1688.50,"amount":168850.00,"tradeTime":"2026-06-20 14:35:00"}}

【会员信号短信】输出格式：
{"type":"signal","data":{"sourceName":"牛人团A","stockCode":"000858","stockName":"五粮液","signalType":"BUY","suggestedPrice":156.20,"signalTime":"2026-06-20 09:30:00"}}

如果无法解析，返回：{"type":null,"data":{},"error":"无法识别的短信格式","confidence":0}`;
  }

  /**
   * 构建 User Prompt
   */
  private buildUserPrompt(smsContent: string, smsType?: string): string {
    return `请解析以下${smsType ? smsType + '相关' : ''}短信：\n${smsContent}`;
  }

  /**
   * 调用 LLM API
   */
  private async callLlmApi(prompt: string): Promise<string> {
    try {
      const response = await axios.post(
        CONFIG.llmApiUrl,
        {
          model: CONFIG.llmModel,
          messages: [
            { role: 'system', content: this.buildSystemPrompt() },
            { role: 'user', content: prompt },
          ],
          temperature: 0.1,
          max_tokens: 500,
        },
        {
          headers: {
            'Authorization': `Bearer ${CONFIG.llmApiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 10000,
        }
      );
      return response.data?.choices?.[0]?.message?.content || '';
    } catch (error: any) {
      logger.error('LLM API 调用失败:', error.message);
      throw new Error(`LLM API 调用失败: ${error.message}`);
    }
  }

  /**
   * 校验解析结果 JSON
   */
  private validateParseResult(jsonString: string): ParseResult {
    try {
      const parsed = JSON.parse(jsonString);
      if (!parsed.type || !['trade', 'signal'].includes(parsed.type)) {
        return { type: null, confidence: 0, error: parsed.error || '无法识别的短信格式' };
      }
      return {
        type: parsed.type,
        data: parsed.data || {},
        confidence: parsed.confidence || 0.8,
      };
    } catch {
      return { type: null, confidence: 0, error: 'JSON解析失败' };
    }
  }

  /**
   * 解析短信（异步调用LLM）
   * @param smsContent 短信原文
   * @param smsType 短信类型
   * @returns 解析结果
   */
  async parseSms(smsContent: string, smsType?: string): Promise<ParseResult> {
    if (!CONFIG.llmApiKey) {
      logger.warn('LLM API Key 未配置，跳过AI解析');
      return { type: null, confidence: 0, error: 'LLM API未配置' };
    }

    try {
      const prompt = this.buildUserPrompt(smsContent, smsType);
      const response = await this.callLlmApi(prompt);
      return this.validateParseResult(response);
    } catch (error: any) {
      logger.error('AI解析失败:', error.message);
      return { type: null, confidence: 0, error: error.message };
    }
  }
}

export const aiParserService = new AiParserService();
