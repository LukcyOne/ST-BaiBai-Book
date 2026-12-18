import {
  isCapabilityUnsupported,
  isProtocolUnsupportedError,
  markCapabilityUnsupported,
  requestCompletionResult,
  type ChatMsg,
  type TextChatMsg,
} from '@/api/client';
import { apiSettings, type ApiChannel } from '@/api/settings';
import { extractJsonObject } from './json';
import {
  BATCH_SUMMARY_RESPONSE_FORMAT,
  buildSummaryToolDirective,
  buildSummaryTools,
  buildTextRepairMessage,
  buildToolRepairMessages,
  JSON_MODE_DIRECTIVE,
  JSON_OBJECT_RESPONSE_FORMAT,
  mergeAndValidateSummaryToolCalls,
  mergeSummaryDeltas,
  RESUMMARY_RESPONSE_FORMAT,
  validateBatchFloors,
  validateResummary,
  validateSummaryDelta,
  type BatchFloorEntry,
  type SummaryValidationContext,
  type ValidatedSummaryDelta,
  type ValidationIssue,
} from './structured';
import type { SummaryDelta } from './types';

/**
 * 统一结构化执行器:协调协议分层降级、端点能力缓存、边界校验与局部修复闭环。
 *  - 主 API 与 ST 预设模式始终走 text 档,保持原有提示词与行为完全不变;
 *  - 独立副 API 按 structuredOutputMode 自动启用 tools / json_schema / json_object,
 *    遇到端点协议拒绝(400/422/501 等)立即记入会话缓存并降级,不白白消耗重试额度。
 */

export interface StructuredSendOptions {
  worldInfoScanPrompts?: TextChatMsg[];
  onAssembled?: () => void;
}

export interface StructuredSender {
  send: (messages: TextChatMsg[], opts?: StructuredSendOptions) => Promise<string>;
  label: string;
  preset: boolean;
  /** 仅独立副 API 渠道有值;主 API 与 ST 预设模式为 undefined */
  channel?: ApiChannel;
}

type SummaryTier = 'tools' | 'jsonObject' | 'text';
type FixedShapeTier = 'jsonSchema' | 'jsonObject' | 'text';

function maxRetriesCount(): number {
  return Math.max(0, apiSettings.summaryMaxRetries | 0);
}

function activeSecondaryChannel(sender: StructuredSender): ApiChannel | undefined {
  if (sender.preset || !sender.channel) return undefined;
  return apiSettings.structuredOutputMode === 'off' ? undefined : sender.channel;
}

function summaryIncompleteIssues(
  accumulated: Partial<SummaryDelta>,
  ctx: SummaryValidationContext,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!accumulated.summary) {
    issues.push({ path: 'record_summary', message: '缺少必填工具调用 record_summary(至少需提供 summary)' });
  }
  if (!ctx.hasTimeTags) {
    if (!accumulated.timeStart) {
      issues.push({ path: 'timeStart', message: '正文无时间标签,必须提供非空 timeStart' });
    }
    if (!accumulated.timeEnd) {
      issues.push({ path: 'timeEnd', message: '正文无时间标签,必须提供非空 timeEnd' });
    }
  }
  return issues;
}

function summaryErrorFromRaw(raw: string, lastErr: unknown): Error {
  if (lastErr instanceof Error) return lastErr;
  return new Error(raw.trim() ? '摘要失败:AI道歉或掉格式' : '摘要失败:AI空回');
}

/**
 * 单楼摘要执行器:独立副 API 在内置模板下优先走按域拆分 Tool Calling,
 * 不支持或关闭时自动降级到 json_object → text,并执行统一边界校验与局部修复。
 */
export async function runStructuredSummary(
  sender: StructuredSender,
  messages: TextChatMsg[],
  opts: {
    validationCtx: SummaryValidationContext;
    useToolsAllowed: boolean;
    sendOpts?: StructuredSendOptions;
  },
): Promise<ValidatedSummaryDelta> {
  const { validationCtx: ctx, useToolsAllowed, sendOpts } = opts;
  const channel = activeSecondaryChannel(sender);
  const mode = apiSettings.structuredOutputMode;
  const tiers: SummaryTier[] = channel
    ? useToolsAllowed && (mode === 'auto' || mode === 'tools')
      ? ['tools', 'jsonObject', 'text']
      : ['jsonObject', 'text']
    : ['text'];

  const maxRetries = maxRetriesCount();

  for (const tier of tiers) {
    if (tier !== 'text' && channel && isCapabilityUnsupported(channel.url, channel.model, tier)) {
      continue;
    }

    if (tier === 'tools' && channel) {
      const tools = buildSummaryTools({
        hasTimeTags: ctx.hasTimeTags,
        includeKnowledge: ctx.includeKnowledge,
        includeVars: ctx.includeVars,
      });
      const convo: ChatMsg[] = [...messages, { role: 'system', content: buildSummaryToolDirective(ctx.hasTimeTags) }];
      let accumulated: Partial<SummaryDelta> = {};
      let lastIssues: ValidationIssue[] = [];
      let lastErr: unknown;
      let lastRaw = '';
      let downgraded = false;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const res = await requestCompletionResult(channel, convo, {
            protocol: { tools, toolChoice: 'auto', parallelToolCalls: true },
          });
          lastRaw = res.content;
          console.log('[柏宝书] 摘要工具返回:', {
            tools: res.toolCalls.map(tc => tc.function.name),
            contentLen: res.content.length,
          });

          const needSummary = summaryIncompleteIssues(accumulated, ctx).length > 0;
          const merged = mergeAndValidateSummaryToolCalls(res.toolCalls, res.content, ctx, {
            requireSummary: needSummary,
          });
          accumulated = mergeSummaryDeltas(accumulated, merged.mergedPartial);

          const remainingRequired = summaryIncompleteIssues(accumulated, ctx);
          if (merged.result.ok && remainingRequired.length === 0 && accumulated.summary) {
            return accumulated as ValidatedSummaryDelta;
          }

          const turnIssues = merged.result.ok ? remainingRequired : merged.result.issues;
          lastIssues = turnIssues.length ? turnIssues : remainingRequired;

          if (attempt < maxRetries) {
            if (res.toolCalls.length > 0) {
              convo.push(
                { role: 'assistant', content: res.content || null, tool_calls: res.toolCalls },
                ...buildToolRepairMessages(res.toolCalls, merged.validToolCallIds, lastIssues),
              );
            } else if (res.content.trim()) {
              convo.push(
                { role: 'assistant', content: res.content },
                buildTextRepairMessage(lastIssues, 'summary'),
              );
            }
            console.log(`[柏宝书] 摘要工具校验第 ${attempt + 1} 轮未通过,发起局部修复:`, lastIssues);
          }
        } catch (err) {
          if (isProtocolUnsupportedError(err, 'tools')) {
            markCapabilityUnsupported(channel.url, channel.model, 'tools');
            console.warn(
              '[柏宝书] 副 API 端点不支持 tools 协议,本次会话自动降级为 JSON 模式:',
              err instanceof Error ? err.message : String(err),
            );
            downgraded = true;
            break;
          }
          lastErr = err;
          if (attempt < maxRetries) {
            console.log(`[柏宝书] 第 ${attempt + 1} 次尝试失败,重试:`, err instanceof Error ? err.message : String(err));
          }
        }
      }

      if (downgraded) continue;
      if (accumulated.summary) {
        console.warn('[柏宝书] 摘要修复额度已用尽,保留已校验字段保底落盘:', lastIssues);
        return accumulated as ValidatedSummaryDelta;
      }
      throw summaryErrorFromRaw(lastRaw, lastErr);
    }

    // jsonObject 档或 text 档(含主 API 与 ST 预设模式)
    const convo: TextChatMsg[] =
      tier === 'jsonObject'
        ? [...messages, { role: 'system', content: JSON_MODE_DIRECTIVE }]
        : [...messages];
    let bestPartial: Partial<SummaryDelta> | undefined;
    let lastIssues: ValidationIssue[] = [];
    let lastErr: unknown;
    let lastRaw = '';
    let downgraded = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const raw =
          tier === 'jsonObject' && channel
            ? (
                await requestCompletionResult(channel, convo, {
                  protocol: { responseFormat: JSON_OBJECT_RESPONSE_FORMAT },
                })
              ).content
            : await sender.send(convo, sendOpts);
        lastRaw = raw;
        console.log('[柏宝书] 摘要原始返回(未清洗):\n', raw);

        const parsed = extractJsonObject<unknown>(raw);
        if (!parsed) {
          lastIssues = [
            {
              path: '$',
              message: raw.trim() ? '输出不是合法 JSON 对象(可能含未闭合思维链或非 JSON 文本)' : 'AI 返回空内容',
            },
          ];
        } else {
          const vr = validateSummaryDelta(parsed, ctx);
          if (vr.ok) return vr.value;
          lastIssues = vr.issues;
          if (vr.partial?.summary) bestPartial = vr.partial;
        }

        if (attempt < maxRetries) {
          if (raw.trim()) {
            convo.push({ role: 'assistant', content: raw }, buildTextRepairMessage(lastIssues, 'summary'));
          }
          console.log(`[柏宝书] 摘要校验第 ${attempt + 1} 轮未通过,发起修复:`, lastIssues);
        }
      } catch (err) {
        if (tier === 'jsonObject' && channel && isProtocolUnsupportedError(err, 'jsonObject')) {
          markCapabilityUnsupported(channel.url, channel.model, 'jsonObject');
          console.warn(
            '[柏宝书] 副 API 端点不支持 json_object 协议,本次会话自动降级为纯文本模式:',
            err instanceof Error ? err.message : String(err),
          );
          downgraded = true;
          break;
        }
        lastErr = err;
        if (attempt < maxRetries) {
          console.log(`[柏宝书] 第 ${attempt + 1} 次尝试失败,重试:`, err instanceof Error ? err.message : String(err));
        }
      }
    }

    if (downgraded) continue;
    if (bestPartial?.summary) {
      console.warn('[柏宝书] 摘要修复额度已用尽,保留已校验字段保底落盘:', lastIssues);
      return bestPartial as ValidatedSummaryDelta;
    }
    throw summaryErrorFromRaw(lastRaw, lastErr);
  }

  throw new Error('摘要失败:无可用协议档位');
}

/**
 * 总结 / 二次总结执行器(固定形状 { thinking, summary }):
 * 独立副 API 自动走 json_schema → json_object → text 降级链;主 API / 预设走 text。
 */
export async function runStructuredResummary(
  sender: StructuredSender,
  messages: TextChatMsg[],
  opts: {
    level: number;
    logLabel?: string;
    sendOpts?: StructuredSendOptions;
  },
): Promise<{ summary: string }> {
  const channel = activeSecondaryChannel(sender);
  const tiers: FixedShapeTier[] = channel ? ['jsonSchema', 'jsonObject', 'text'] : ['text'];
  const maxRetries = maxRetriesCount();
  const what = opts.level === 1 ? '总结' : '二次总结';
  const logLabel = opts.logLabel ?? '总结';

  for (const tier of tiers) {
    if (tier !== 'text' && channel && isCapabilityUnsupported(channel.url, channel.model, tier)) {
      continue;
    }

    const convo: TextChatMsg[] =
      tier === 'text' ? [...messages] : [...messages, { role: 'system', content: JSON_MODE_DIRECTIVE }];
    let lastErr: unknown;
    let lastRaw = '';
    let downgraded = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const raw =
          tier !== 'text' && channel
            ? (
                await requestCompletionResult(channel, convo, {
                  protocol: {
                    responseFormat:
                      tier === 'jsonSchema' ? RESUMMARY_RESPONSE_FORMAT : JSON_OBJECT_RESPONSE_FORMAT,
                  },
                })
              ).content
            : await sender.send(convo, opts.sendOpts);
        lastRaw = raw;
        console.log(`[柏宝书] ${logLabel}原始返回(未清洗):\n`, raw);

        const parsed = extractJsonObject<unknown>(raw);
        const vr = parsed ? validateResummary(parsed) : null;
        if (vr?.ok) return vr.value;

        const issues: ValidationIssue[] = vr
          ? vr.issues
          : [
              {
                path: '$',
                message: raw.trim() ? '输出不是合法 JSON 对象(可能含未闭合思维链或非 JSON 文本)' : 'AI 返回空内容',
              },
            ];
        if (attempt < maxRetries) {
          if (raw.trim()) {
            convo.push({ role: 'assistant', content: raw }, buildTextRepairMessage(issues, 'resummary'));
          }
          console.log(`[柏宝书] ${logLabel}第 ${attempt + 1} 次校验失败,发起修复:`, issues);
        }
      } catch (err) {
        if (tier !== 'text' && channel && isProtocolUnsupportedError(err, tier)) {
          markCapabilityUnsupported(channel.url, channel.model, tier);
          console.warn(
            `[柏宝书] 副 API 端点不支持 ${tier} 协议,本次会话自动降级:`,
            err instanceof Error ? err.message : String(err),
          );
          downgraded = true;
          break;
        }
        lastErr = err;
        if (attempt < maxRetries) {
          console.log(`[柏宝书] 第 ${attempt + 1} 次尝试失败,重试:`, err instanceof Error ? err.message : String(err));
        }
      }
    }

    if (downgraded) continue;
    if (lastErr instanceof Error) throw lastErr;
    throw new Error(lastRaw.trim() ? `${what}失败:AI道歉或掉格式` : `${what}失败:AI空回`);
  }

  throw new Error(`${what}失败:无可用协议档位`);
}

/**
 * 批量补摘执行器(固定形状 { thinking, floors: [...] }):
 * 独立副 API 自动走 json_schema → json_object → text 降级链;严格校验 floors 长度与非空 summary。
 */
export async function runStructuredBatchSummary(
  sender: StructuredSender,
  messages: TextChatMsg[],
  floorCount: number,
  opts: {
    sendOpts?: StructuredSendOptions;
  } = {},
): Promise<BatchFloorEntry[]> {
  const channel = activeSecondaryChannel(sender);
  const tiers: FixedShapeTier[] = channel ? ['jsonSchema', 'jsonObject', 'text'] : ['text'];
  const maxRetries = maxRetriesCount();

  for (const tier of tiers) {
    if (tier !== 'text' && channel && isCapabilityUnsupported(channel.url, channel.model, tier)) {
      continue;
    }

    const convo: TextChatMsg[] =
      tier === 'text' ? [...messages] : [...messages, { role: 'system', content: JSON_MODE_DIRECTIVE }];
    let lastErr: unknown;
    let lastRaw = '';
    let lastReason = '';
    let downgraded = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const raw =
          tier !== 'text' && channel
            ? (
                await requestCompletionResult(channel, convo, {
                  protocol: {
                    responseFormat:
                      tier === 'jsonSchema' ? BATCH_SUMMARY_RESPONSE_FORMAT : JSON_OBJECT_RESPONSE_FORMAT,
                  },
                })
              ).content
            : await sender.send(convo, opts.sendOpts);
        lastRaw = raw;
        console.log('[柏宝书] 批量摘要原始返回(未清洗):\n', raw);

        const parsed = extractJsonObject<unknown>(raw);
        const vr = parsed ? validateBatchFloors(parsed, floorCount) : null;
        if (vr?.ok) return vr.value.floors;

        const issues: ValidationIssue[] = vr
          ? vr.issues
          : [
              {
                path: '$',
                message: raw.trim() ? '输出不是合法 JSON 对象(可能含未闭合思维链或非 JSON 文本)' : 'AI 返回空内容',
              },
            ];
        lastReason = issues.map(i => `${i.path}: ${i.message}`).join('; ');
        if (attempt < maxRetries) {
          if (raw.trim()) {
            convo.push({ role: 'assistant', content: raw }, buildTextRepairMessage(issues, 'batch'));
          }
          console.log(`[柏宝书] 批量摘要第 ${attempt + 1} 次校验失败,发起修复:`, issues);
        }
      } catch (err) {
        if (tier !== 'text' && channel && isProtocolUnsupportedError(err, tier)) {
          markCapabilityUnsupported(channel.url, channel.model, tier);
          console.warn(
            `[柏宝书] 副 API 端点不支持 ${tier} 协议,本次会话自动降级:`,
            err instanceof Error ? err.message : String(err),
          );
          downgraded = true;
          break;
        }
        lastErr = err;
        if (attempt < maxRetries) {
          console.log(`[柏宝书] 第 ${attempt + 1} 次尝试失败,重试:`, err instanceof Error ? err.message : String(err));
        }
      }
    }

    if (downgraded) continue;
    if (lastErr instanceof Error) throw lastErr;
    throw new Error(
      lastRaw.trim()
        ? `批量摘要失败:${lastReason || 'AI道歉或掉格式'}`
        : '批量摘要失败:AI空回',
    );
  }

  throw new Error('批量摘要失败:无可用协议档位');
}
