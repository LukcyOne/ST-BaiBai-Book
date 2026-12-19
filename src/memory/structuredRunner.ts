import {
  isAmbiguousProxyProtocolError,
  isCapabilityUnsupported,
  isProtocolUnsupportedError,
  markCapabilityUnsupported,
  requestCompletionResult,
  type ChatMsg,
  type ResponseFormat,
  type TextChatMsg,
} from '@/api/client';
import { apiSettings, type ApiChannel } from '@/api/settings';
import { extractJsonObject } from './json';
import {
  BATCH_SUMMARY_RESPONSE_FORMAT,
  buildSummaryToolDirective,
  buildSummaryTools,
  buildTextRepairMessage,
  buildToolNoCallRepairMessage,
  buildToolRepairMessages,
  JSON_MODE_DIRECTIVE,
  JSON_OBJECT_RESPONSE_FORMAT,
  mergeAcrossRepairTurns,
  mergeAndValidateSummaryToolCalls,
  mergeRecordSummaryFields,
  parseJsonObjectRaw,
  RESUMMARY_RESPONSE_FORMAT,
  validateBatchFloors,
  validateResummary,
  validateSummaryDelta,
  type BatchFloorEntry,
  type RecordSummaryFields,
  type SummaryValidationContext,
  type ValidatedSummaryDelta,
  type ValidationIssue,
  type ValidationResult,
} from './structured';
import type { SummaryDelta } from './types';

export interface StructuredSendOptions {
  worldInfoScanPrompts?: TextChatMsg[];
  onAssembled?: () => void;
}

export type StructuredSender =
  | {
      kind: 'secondary';
      send: (messages: TextChatMsg[], opts?: StructuredSendOptions) => Promise<string>;
      label: string;
      channel: ApiChannel;
    }
  | {
      kind: 'main';
      send: (messages: TextChatMsg[], opts?: StructuredSendOptions) => Promise<string>;
      label: string;
    }
  | {
      kind: 'preset';
      send: (messages: TextChatMsg[], opts?: StructuredSendOptions) => Promise<string>;
      label: string;
    };

type SummaryTier = 'tools' | 'jsonObject' | 'text';
type FixedShapeTier = 'jsonSchema' | 'jsonObject' | 'text';

function maxRetriesCount(): number {
  return Math.max(0, apiSettings.summaryMaxRetries | 0);
}

function activeSecondaryChannel(sender: StructuredSender): ApiChannel | undefined {
  if (sender.kind !== 'secondary') return undefined;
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

function commitProbedCapabilities(
  channel: ApiChannel | undefined,
  probedCaps: ReadonlyArray<'tools' | 'jsonSchema' | 'jsonObject'>,
): void {
  if (!channel) return;
  for (const cap of probedCaps) {
    markCapabilityUnsupported(channel.url, channel.model, cap);
  }
}

/**
 * 单楼摘要执行器:独立副 API 在内置模板下优先走按域拆分 Tool Calling,
 * 不支持或关闭时自动降级到 json_object → text,并执行统一边界校验与局部修复。
 * 主 API / ST 预设 / 格式约束 off 保持旧版宽容纯文本口径,仅在 JSON 或 summary 缺失时附错误反馈重试。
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
  const strictValidation = Boolean(channel);
  const tiers: SummaryTier[] = channel
    ? useToolsAllowed && mode === 'auto'
      ? ['tools', 'jsonObject', 'text']
      : ['jsonObject', 'text']
    : ['text'];

  const maxRetries = maxRetriesCount();
  const probedCaps: Array<'tools' | 'jsonObject'> = [];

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
      let recordSummaryPartial: Partial<RecordSummaryFields> = {};
      let fallbackCandidate: Partial<SummaryDelta> | undefined;
      let lastIssues: ValidationIssue[] = [];
      let lastErr: unknown;
      let lastRaw = '';
      let downgraded = false;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const res = await requestCompletionResult(channel, convo, {
            protocol: { tools, toolChoice: 'auto', parallelToolCalls: true },
          });
          lastErr = undefined;
          lastRaw = res.content;
          console.log('[柏宝书] 摘要工具返回:', {
            tools: res.toolCalls.map(tc => tc.function.name),
            contentLen: res.content.length,
          });

          const needSummary = summaryIncompleteIssues(accumulated, ctx).length > 0;
          const existingRecord = mergeRecordSummaryFields(recordSummaryPartial, {
            ...(accumulated.summary ? { summary: accumulated.summary } : {}),
            ...(accumulated.timeStart ? { timeStart: accumulated.timeStart } : {}),
            ...(accumulated.timeEnd ? { timeEnd: accumulated.timeEnd } : {}),
            ...(accumulated.location ? { location: accumulated.location } : {}),
            ...(accumulated.locationPath !== undefined ? { locationPath: accumulated.locationPath } : {}),
          });
          const merged = mergeAndValidateSummaryToolCalls(res.toolCalls, res.content, ctx, {
            requireSummary: needSummary,
            existingRecordSummary: Object.keys(existingRecord).length > 0 ? existingRecord : undefined,
            existingPlans: accumulated.plans,
          });

          if (merged.kind === 'contentFallback') {
            if (merged.result.ok) {
              commitProbedCapabilities(channel, probedCaps);
              const combined = mergeAcrossRepairTurns(accumulated, merged.result.value);
              return { ...combined, summary: combined.summary ?? merged.result.value.summary };
            }
            const combinedPartial = mergeAcrossRepairTurns(accumulated, merged.fallbackPartial);
            if (combinedPartial.summary) {
              fallbackCandidate = combinedPartial;
            }
            lastIssues = merged.result.issues;
          } else {
            accumulated = mergeAcrossRepairTurns(accumulated, merged.validatedDelta);
            if (Object.keys(merged.recordSummaryPartial).length > 0) {
              recordSummaryPartial = mergeRecordSummaryFields(recordSummaryPartial, merged.recordSummaryPartial);
            }
            if (recordSummaryPartial.summary) {
              fallbackCandidate = mergeAcrossRepairTurns(accumulated, recordSummaryPartial);
            }

            const remainingRequired = summaryIncompleteIssues(accumulated, ctx);
            if (merged.ok && remainingRequired.length === 0 && accumulated.summary) {
              commitProbedCapabilities(channel, probedCaps);
              return { ...accumulated, summary: accumulated.summary };
            }

            const turnIssues = merged.ok ? remainingRequired : merged.issues;
            lastIssues = turnIssues.length ? turnIssues : remainingRequired;
          }

          if (attempt < maxRetries) {
            if (res.toolCalls.length > 0 && merged.kind === 'toolCalls') {
              convo.push(
                { role: 'assistant', content: res.content || null, tool_calls: res.toolCalls },
                ...buildToolRepairMessages(res.toolCalls, merged.validToolCallIds, lastIssues),
              );
            } else if (res.content.trim()) {
              convo.push(
                { role: 'assistant', content: res.content },
                merged.kind === 'contentFallback'
                  ? buildTextRepairMessage(lastIssues, 'summary')
                  : buildToolNoCallRepairMessage(lastIssues),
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
          if (isAmbiguousProxyProtocolError(err)) {
            probedCaps.push('tools');
            console.warn(
              '[柏宝书] 副 API 代理返回模糊错误,尝试降级到 JSON 模式验证 tools 能力:',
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
      const fallback = accumulated.summary ? accumulated : fallbackCandidate;
      if (fallback?.summary) {
        commitProbedCapabilities(channel, probedCaps);
        console.warn('[柏宝书] 摘要修复额度已用尽,保留已校验字段保底落盘:', lastIssues);
        return { ...fallback, summary: fallback.summary };
      }
      throw summaryErrorFromRaw(lastRaw, lastErr);
    }

    const convo: TextChatMsg[] =
      tier === 'jsonObject'
        ? [...messages, { role: 'system', content: JSON_MODE_DIRECTIVE }]
        : [...messages];
    let bestPartial: Partial<SummaryDelta> | undefined;
    let bestPartialIssues = Infinity;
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
        lastErr = undefined;
        lastRaw = raw;
        console.log('[柏宝书] 摘要原始返回(未清洗):\n', raw);

        const parsed = tier === 'jsonObject' ? parseJsonObjectRaw(raw) : extractJsonObject<unknown>(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          lastIssues = [
            {
              path: '$',
              message: raw.trim() ? '输出不是合法 JSON 对象(可能含未闭合思维链或非 JSON 文本)' : 'AI 返回空内容',
            },
          ];
        } else if (!strictValidation) {
          const d = parsed as SummaryDelta;
          const summary = typeof d.summary === 'string' ? d.summary.trim() : '';
          if (summary) {
            return { ...d, summary };
          }
          lastIssues = [{ path: 'summary', message: '必须提供非空摘要正文 summary' }];
        } else {
          const vr = validateSummaryDelta(parsed, ctx);
          if (vr.ok) {
            commitProbedCapabilities(channel, probedCaps);
            return vr.value;
          }
          lastIssues = vr.issues;
          if (vr.partial?.summary && vr.issues.length <= bestPartialIssues) {
            bestPartial = vr.partial;
            bestPartialIssues = vr.issues.length;
          }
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
        if (tier === 'jsonObject' && channel && isAmbiguousProxyProtocolError(err)) {
          probedCaps.push('jsonObject');
          console.warn(
            '[柏宝书] 副 API 代理返回模糊错误,尝试降级到纯文本模式验证 json_object 能力:',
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
      commitProbedCapabilities(channel, probedCaps);
      console.warn('[柏宝书] 摘要修复额度已用尽,保留已校验字段保底落盘:', lastIssues);
      return { ...bestPartial, summary: bestPartial.summary };
    }
    throw summaryErrorFromRaw(lastRaw, lastErr);
  }

  throw new Error('摘要失败:无可用协议档位');
}

async function runFixedShapeJson<T>(
  sender: StructuredSender,
  messages: TextChatMsg[],
  spec: {
    schemaFormat: ResponseFormat;
    repairMode: 'resummary' | 'batch';
    logLabel: string;
    errorSubject: string;
    includeIssueReason?: boolean;
    sendOpts?: StructuredSendOptions;
    validate: (parsed: unknown) => ValidationResult<T>;
  },
): Promise<T> {
  const channel = activeSecondaryChannel(sender);
  const tiers: FixedShapeTier[] = channel ? ['jsonSchema', 'jsonObject', 'text'] : ['text'];
  const maxRetries = maxRetriesCount();
  const probedCaps: Array<'jsonSchema' | 'jsonObject'> = [];

  for (const tier of tiers) {
    if (tier !== 'text' && channel && isCapabilityUnsupported(channel.url, channel.model, tier)) {
      continue;
    }

    const convo: TextChatMsg[] =
      tier === 'text' ? [...messages] : [...messages, { role: 'system', content: JSON_MODE_DIRECTIVE }];
    let lastErr: unknown;
    let lastRaw = '';
    let lastIssues: ValidationIssue[] = [];
    let downgraded = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const raw =
          tier !== 'text' && channel
            ? (
                await requestCompletionResult(channel, convo, {
                  protocol: {
                    responseFormat: tier === 'jsonSchema' ? spec.schemaFormat : JSON_OBJECT_RESPONSE_FORMAT,
                  },
                })
              ).content
            : await sender.send(convo, spec.sendOpts);
        lastErr = undefined;
        lastRaw = raw;
        console.log(`[柏宝书] ${spec.logLabel}原始返回(未清洗):\n`, raw);

        const parsed = tier === 'text' ? extractJsonObject<unknown>(raw) : parseJsonObjectRaw(raw);
        const vr = parsed ? spec.validate(parsed) : null;
        if (vr?.ok) {
          commitProbedCapabilities(channel, probedCaps);
          return vr.value;
        }

        lastIssues = vr
          ? vr.issues
          : [
              {
                path: '$',
                message: raw.trim() ? '输出不是合法 JSON 对象(可能含未闭合思维链或非 JSON 文本)' : 'AI 返回空内容',
              },
            ];
        if (attempt < maxRetries) {
          if (raw.trim()) {
            convo.push({ role: 'assistant', content: raw }, buildTextRepairMessage(lastIssues, spec.repairMode));
          }
          console.log(`[柏宝书] ${spec.logLabel}第 ${attempt + 1} 次校验失败,发起修复:`, lastIssues);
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
        if (tier !== 'text' && channel && isAmbiguousProxyProtocolError(err)) {
          probedCaps.push(tier);
          console.warn(
            `[柏宝书] 副 API 代理返回模糊错误,尝试降级验证 ${tier} 能力:`,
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
    if (!lastRaw.trim()) throw new Error(`${spec.errorSubject}失败:AI空回`);
    const detail = spec.includeIssueReason
      ? lastIssues.map(i => `${i.path}: ${i.message}`).join('; ') || 'AI道歉或掉格式'
      : 'AI道歉或掉格式';
    throw new Error(`${spec.errorSubject}失败:${detail}`);
  }

  throw new Error(`${spec.errorSubject}失败:无可用协议档位`);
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
  const what = opts.level === 1 ? '总结' : '二次总结';
  return runFixedShapeJson(sender, messages, {
    schemaFormat: RESUMMARY_RESPONSE_FORMAT,
    repairMode: 'resummary',
    logLabel: opts.logLabel ?? '总结',
    errorSubject: what,
    sendOpts: opts.sendOpts,
    validate: validateResummary,
  });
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
  const result = await runFixedShapeJson(sender, messages, {
    schemaFormat: BATCH_SUMMARY_RESPONSE_FORMAT,
    repairMode: 'batch',
    logLabel: '批量摘要',
    errorSubject: '批量摘要',
    includeIssueReason: true,
    sendOpts: opts.sendOpts,
    validate: parsed => validateBatchFloors(parsed, floorCount),
  });
  return result.floors;
}
