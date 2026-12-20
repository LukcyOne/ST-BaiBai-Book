import {
  channelCapabilityScope,
  isAmbiguousProxyProtocolError,
  isCapabilityUnsupported,
  isProtocolExcluded,
  isProtocolUnsupportedError,
  markCapabilityUnsupported,
  requestCompletionResult,
  type ChatMsg,
  type ResponseFormat,
  type TextChatMsg,
  type ToolCall,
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
  mergeAndValidateSummaryToolCalls,
  mergeDraftWithCommittedTools,
  mergeRecordSummaryFields,
  mergeSummaryDeltas,
  pickRecordSummaryFields,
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

const MAX_TRUNCATED_HISTORY_CHARS = 400;

function maxRetriesCount(): number {
  return Math.max(0, apiSettings.summaryMaxRetries | 0);
}

function activeSecondaryChannel(sender: StructuredSender): ApiChannel | undefined {
  if (sender.kind !== 'secondary') return undefined;
  return apiSettings.structuredOutputMode === 'off' ? undefined : sender.channel;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function clipForHistory(content: string, truncated: boolean): string {
  if (!truncated || content.length <= MAX_TRUNCATED_HISTORY_CHARS) return content;
  return `${content.slice(0, MAX_TRUNCATED_HISTORY_CHARS)}...(已截断)`;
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
  if (lastErr !== undefined) return toError(lastErr);
  return new Error(raw.trim() ? '摘要失败:AI道歉或掉格式' : '摘要失败:AI空回');
}

function ensureUniqueTurnToolCalls(toolCalls: ToolCall[], usedIds: Set<string>): ToolCall[] {
  let seq = 0;
  const nextId = (): string => {
    while (usedIds.has(`call_${seq}`)) seq += 1;
    const id = `call_${seq}`;
    seq += 1;
    usedIds.add(id);
    return id;
  };
  return toolCalls.map(tc => {
    if (tc.id && !usedIds.has(tc.id)) {
      usedIds.add(tc.id);
      return tc;
    }
    return { ...tc, id: nextId() };
  });
}

function sanitizeToolCallsForHistory(toolCalls: ToolCall[]): ToolCall[] {
  return toolCalls.map(tc => {
    const rawArgs = tc.function.arguments ?? '';
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return tc;
    } catch {
      // 非法 JSON 参数会被 Anthropic/Gemini 兼容网关在修复轮直接 400 拒收
    }
    return {
      ...tc,
      function: {
        ...tc.function,
        arguments: JSON.stringify({ _invalid_json: rawArgs.slice(0, 200) }),
      },
    };
  });
}

function commitProbedCapabilities(
  channel: ApiChannel | undefined,
  scope: string,
  probedCaps: ReadonlyArray<'tools' | 'jsonSchema' | 'jsonObject'>,
): void {
  if (!channel) return;
  for (const cap of probedCaps) {
    markCapabilityUnsupported(channel.url, channel.model, cap, scope);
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
  const capScope = channel ? channelCapabilityScope(channel) : '';
  const mode = apiSettings.structuredOutputMode;
  const strictValidation = Boolean(channel);
  const tiers: SummaryTier[] = [];
  if (channel) {
    if (useToolsAllowed && mode === 'auto' && !isProtocolExcluded(channel, 'tools')) {
      tiers.push('tools');
    }
    if (!isProtocolExcluded(channel, 'response_format')) {
      tiers.push('jsonObject');
    }
  }
  tiers.push('text');

  const maxRetries = maxRetriesCount();
  const probedCaps: Array<'tools' | 'jsonObject'> = [];

  for (const tier of tiers) {
    if (tier !== 'text' && channel && isCapabilityUnsupported(channel.url, channel.model, tier, capScope)) {
      continue;
    }

    if (tier === 'tools' && channel) {
      const tools = buildSummaryTools({
        hasTimeTags: ctx.hasTimeTags,
        includeKnowledge: ctx.includeKnowledge,
        includeVars: ctx.includeVars,
      });
      const convo: ChatMsg[] = [...messages, { role: 'system', content: buildSummaryToolDirective(ctx.hasTimeTags) }];
      let committedTools: Partial<SummaryDelta> = {};
      let recordSummaryDraft: Partial<RecordSummaryFields> = {};
      let contentDraft: { delta: Partial<SummaryDelta>; issueCount: number } | undefined;
      let prevTurnKind: 'toolCalls' | 'contentFallback' | null = null;
      let hasRepairHistory = false;
      const usedToolCallIds = new Set<string>();
      let lastIssues: ValidationIssue[] = [];
      let lastErr: unknown;
      let lastRaw = '';
      let downgraded = false;

      const buildEffectiveView = (): Partial<SummaryDelta> => {
        const draftBase = contentDraft
          ? mergeSummaryDeltas(contentDraft.delta, recordSummaryDraft, { dedupeArrays: true })
          : { ...recordSummaryDraft };
        return mergeDraftWithCommittedTools(draftBase, committedTools, ctx.openPlanCount);
      };

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const res = await requestCompletionResult(channel, convo, {
            protocol: { tools, toolChoice: 'auto', parallelToolCalls: true },
          });
          lastErr = undefined;
          lastRaw = res.content;
          const turnToolCalls = ensureUniqueTurnToolCalls(res.toolCalls, usedToolCallIds);
          const truncated = res.finishReason === 'length';
          console.log('[柏宝书] 摘要工具返回:', {
            tools: turnToolCalls.map(tc => tc.function.name),
            contentLen: res.content.length,
            ...(res.finishReason ? { finishReason: res.finishReason } : {}),
          });

          const isContentTurn = turnToolCalls.length === 0;
          const effectiveBefore = buildEffectiveView();
          const needSummary = summaryIncompleteIssues(effectiveBefore, ctx).length > 0;
          const contentBase = mergeSummaryDeltas(recordSummaryDraft, committedTools, { dedupeArrays: true });
          const existingRecord = pickRecordSummaryFields(
            isContentTurn && prevTurnKind !== 'toolCalls' ? contentBase : effectiveBefore,
          );
          const merged = mergeAndValidateSummaryToolCalls(turnToolCalls, res.content, ctx, {
            requireSummary: needSummary,
            allowZeroCallConfirm: !needSummary && prevTurnKind === 'toolCalls' && !truncated,
            existingRecordSummary: Object.keys(existingRecord).length > 0 ? existingRecord : undefined,
            existingPlans: committedTools.plans,
            draftPlans: isContentTurn ? undefined : contentDraft?.delta.plans,
          });

          if (merged.kind === 'contentFallback') {
            const patch = merged.result.ok ? merged.result.value : merged.fallbackPartial;
            const candidate =
              Object.keys(patch).length > 0
                ? mergeSummaryDeltas(committedTools, patch, { dedupeArrays: true })
                : { ...committedTools };
            const remainingRequired = summaryIncompleteIssues(candidate, ctx);
            if (merged.result.ok && remainingRequired.length === 0 && !truncated && candidate.summary) {
              return { ...candidate, summary: candidate.summary };
            }
            const turnIssues = merged.result.ok ? [...remainingRequired] : [...merged.result.issues];
            if (truncated) {
              console.warn('[柏宝书] 摘要工具正文回退响应触及 max_tokens 截断(finish_reason=length)');
              turnIssues.push({
                path: '$',
                message: '输出达到 max_tokens 上限被截断,请大幅精简思考内容并直接输出完整合法 JSON',
              });
            }
            lastIssues = turnIssues.length ? turnIssues : remainingRequired;
            const shouldReplaceDraft =
              Object.keys(patch).length > 0 &&
              (!contentDraft ||
                (Boolean(patch.summary) && (!contentDraft.delta.summary || lastIssues.length <= contentDraft.issueCount)) ||
                (!contentDraft.delta.summary && lastIssues.length <= contentDraft.issueCount));
            if (shouldReplaceDraft) {
              contentDraft = { delta: patch, issueCount: lastIssues.length };
              if (patch.summary) recordSummaryDraft = {};
            }
          } else {
            if (Object.keys(merged.validatedDelta).length > 0) {
              committedTools = mergeSummaryDeltas(committedTools, merged.validatedDelta, { dedupeArrays: true });
              if (merged.validatedDelta.summary) recordSummaryDraft = {};
            }
            if (!merged.validatedDelta.summary && Object.keys(merged.recordSummaryPartial).length > 0) {
              recordSummaryDraft = mergeRecordSummaryFields(recordSummaryDraft, merged.recordSummaryPartial);
            }

            const effective = buildEffectiveView();
            const remainingRequired = summaryIncompleteIssues(effective, ctx);
            if (merged.ok && remainingRequired.length === 0 && !truncated && effective.summary) {
              return { ...effective, summary: effective.summary };
            }

            const turnIssues = merged.ok ? [...remainingRequired] : [...merged.issues];
            if (truncated) {
              console.warn('[柏宝书] 摘要工具响应触及 max_tokens 截断(finish_reason=length)');
              turnIssues.push({
                path: '$',
                message:
                  '上一轮输出达到 max_tokens 上限被截断,请大幅精简思考内容,仅调用尚未完成或需修复的工具(不要重复已通过的工具);若确无其他域变化请简短确认',
              });
            }
            lastIssues = turnIssues.length ? turnIssues : remainingRequired;
          }

          prevTurnKind = merged.kind;
          if (attempt < maxRetries) {
            const nextNeedSummary = summaryIncompleteIssues(buildEffectiveView(), ctx).length > 0;
            if (turnToolCalls.length > 0 && merged.kind === 'toolCalls') {
              hasRepairHistory = true;
              convo.push(
                {
                  role: 'assistant',
                  content: res.content ? clipForHistory(res.content, truncated) : null,
                  tool_calls: sanitizeToolCallsForHistory(turnToolCalls),
                },
                ...buildToolRepairMessages(turnToolCalls, merged.validToolCallIds, lastIssues, nextNeedSummary),
              );
            } else if (res.content.trim()) {
              hasRepairHistory = true;
              convo.push(
                { role: 'assistant', content: clipForHistory(res.content, truncated) },
                merged.kind === 'contentFallback'
                  ? buildTextRepairMessage(lastIssues, 'summary')
                  : buildToolNoCallRepairMessage(lastIssues, nextNeedSummary),
              );
            }
            console.log(`[柏宝书] 摘要工具校验第 ${attempt + 1} 轮未通过,发起局部修复:`, lastIssues);
          }
        } catch (err) {
          if (!hasRepairHistory && isProtocolUnsupportedError(err, 'tools')) {
            markCapabilityUnsupported(channel.url, channel.model, 'tools', capScope);
            console.warn(
              '[柏宝书] 副 API 端点不支持 tools 协议,本次会话自动降级为 JSON 模式:',
              err instanceof Error ? err.message : String(err),
            );
            downgraded = true;
            break;
          }
          if (!hasRepairHistory && isAmbiguousProxyProtocolError(err)) {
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
      const fallback = buildEffectiveView();
      if (fallback.summary) {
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
    let hasRepairHistory = false;
    let lastIssues: ValidationIssue[] = [];
    let lastErr: unknown;
    let lastRaw = '';
    let downgraded = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res =
          tier === 'jsonObject' && channel
            ? await requestCompletionResult(channel, convo, {
                protocol: { responseFormat: JSON_OBJECT_RESPONSE_FORMAT },
              })
            : { content: await sender.send(convo, sendOpts), toolCalls: [] };
        const raw = res.content;
        const truncated = res.finishReason === 'length';
        lastErr = undefined;
        lastRaw = raw;
        console.log('[柏宝书] 摘要原始返回(未清洗):\n', raw);

        const parsed = extractJsonObject<unknown>(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          lastIssues = [
            {
              path: '$',
              message: truncated
                ? '输出达到 max_tokens 上限被截断,请大幅精简 thinking 内容并直接输出完整合法 JSON'
                : raw.trim()
                  ? '输出不是合法 JSON 对象(可能含未闭合思维链或非 JSON 文本)'
                  : 'AI 返回空内容',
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
            commitProbedCapabilities(channel, capScope, probedCaps);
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
            hasRepairHistory = true;
            convo.push({ role: 'assistant', content: clipForHistory(raw, truncated) }, buildTextRepairMessage(lastIssues, 'summary'));
          }
          console.log(`[柏宝书] 摘要校验第 ${attempt + 1} 轮未通过,发起修复:`, lastIssues);
        }
      } catch (err) {
        if (!hasRepairHistory && tier === 'jsonObject' && channel && isProtocolUnsupportedError(err, 'jsonObject')) {
          markCapabilityUnsupported(channel.url, channel.model, 'jsonObject', capScope);
          console.warn(
            '[柏宝书] 副 API 端点不支持 json_object 协议,本次会话自动降级为纯文本模式:',
            err instanceof Error ? err.message : String(err),
          );
          downgraded = true;
          break;
        }
        if (!hasRepairHistory && tier === 'jsonObject' && channel && isAmbiguousProxyProtocolError(err)) {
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
      commitProbedCapabilities(channel, capScope, probedCaps);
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
    validate: (parsed: unknown, strict: boolean) => ValidationResult<T>;
  },
): Promise<T> {
  const channel = activeSecondaryChannel(sender);
  const capScope = channel ? channelCapabilityScope(channel) : '';
  const strictValidation = Boolean(channel);
  const tiers: FixedShapeTier[] =
    channel && !isProtocolExcluded(channel, 'response_format')
      ? ['jsonSchema', 'jsonObject', 'text']
      : ['text'];
  const maxRetries = maxRetriesCount();
  const probedCaps: Array<'jsonSchema' | 'jsonObject'> = [];

  for (const tier of tiers) {
    if (tier !== 'text' && channel && isCapabilityUnsupported(channel.url, channel.model, tier, capScope)) {
      continue;
    }

    const convo: TextChatMsg[] =
      tier === 'text' ? [...messages] : [...messages, { role: 'system', content: JSON_MODE_DIRECTIVE }];
    let hasRepairHistory = false;
    let lastErr: unknown;
    let lastRaw = '';
    let lastIssues: ValidationIssue[] = [];
    let downgraded = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res =
          tier !== 'text' && channel
            ? await requestCompletionResult(channel, convo, {
                protocol: {
                  responseFormat: tier === 'jsonSchema' ? spec.schemaFormat : JSON_OBJECT_RESPONSE_FORMAT,
                },
              })
            : { content: await sender.send(convo, spec.sendOpts), toolCalls: [] };
        const raw = res.content;
        const truncated = res.finishReason === 'length';
        lastErr = undefined;
        lastRaw = raw;
        console.log(`[柏宝书] ${spec.logLabel}原始返回(未清洗):\n`, raw);

        const parsed = extractJsonObject<unknown>(raw);
        const vr = parsed ? spec.validate(parsed, strictValidation) : null;
        if (vr?.ok) {
          commitProbedCapabilities(channel, capScope, probedCaps);
          return vr.value;
        }

        lastIssues = vr
          ? vr.issues
          : [
              {
                path: '$',
                message: truncated
                  ? '输出达到 max_tokens 上限被截断,请大幅精简 thinking 内容并直接输出完整合法 JSON'
                  : raw.trim()
                    ? '输出不是合法 JSON 对象(可能含未闭合思维链或非 JSON 文本)'
                    : 'AI 返回空内容',
              },
            ];
        if (attempt < maxRetries) {
          if (raw.trim()) {
            hasRepairHistory = true;
            convo.push({ role: 'assistant', content: clipForHistory(raw, truncated) }, buildTextRepairMessage(lastIssues, spec.repairMode));
          }
          console.log(`[柏宝书] ${spec.logLabel}第 ${attempt + 1} 次校验失败,发起修复:`, lastIssues);
        }
      } catch (err) {
        if (!hasRepairHistory && tier !== 'text' && channel && isProtocolUnsupportedError(err, tier)) {
          markCapabilityUnsupported(channel.url, channel.model, tier, capScope);
          console.warn(
            `[柏宝书] 副 API 端点不支持 ${tier} 协议,本次会话自动降级:`,
            err instanceof Error ? err.message : String(err),
          );
          downgraded = true;
          break;
        }
        if (!hasRepairHistory && tier !== 'text' && channel && isAmbiguousProxyProtocolError(err)) {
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
    if (lastErr !== undefined) throw toError(lastErr);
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
    validate: parsed => validateResummary(parsed),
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
    validate: (parsed, strict) => validateBatchFloors(parsed, floorCount, { strict }),
  });
  return result.floors;
}
