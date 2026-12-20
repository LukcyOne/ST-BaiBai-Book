import { getContext } from '@/st/context';
import type { ApiChannel } from './settings';

/**
 * 通过 SillyTavern 的服务端代理调用任意 OpenAI 兼容端点。
 *
 * 关键:以 chat_completion_source='openai' + reverse_proxy(base url)+ proxy_password(key)
 * 走 /api/backends/chat-completions/generate。请求由 ST 服务端转发,
 * 因此没有浏览器 CORS 问题,也无需把密钥存进 ST 的 secrets。
 */

export const GENERATE_URL = '/api/backends/chat-completions/generate';
const DEFAULT_TIMEOUT_SEC = 180;

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

/** 纯文本消息(主 API generateRaw 与 ST 预设模式不支持 tool 角色或空 content)。 */
export type TextChatMsg =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string };

export type ChatMsg =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; name?: string; content: string };

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
  };
}

export type ToolChoice = 'none' | 'auto' | 'required' | { type: 'function'; function: { name: string } };

export type ResponseFormat =
  | { type: 'json_object' }
  | {
      type: 'json_schema';
      json_schema: {
        name: string;
        strict?: boolean;
        schema: Record<string, unknown>;
      };
    };

export interface CompletionProtocolOptions {
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  responseFormat?: ResponseFormat;
}

export interface CompletionResult {
  content: string;
  toolCalls: ToolCall[];
  finishReason?: string;
}

export type EndpointCapabilityKey = 'tools' | 'jsonSchema' | 'jsonObject';

export class ApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * 规范化 OpenAI 兼容 base url:
 * - 用户填完整 /chat/completions 时只去掉端点后缀;
 * - 纯域名自动补 /v1;
 * - 已带路径的地址原样保留,避免破坏 /v2/coding 等自定义路由。
 */
function normalizeUrl(url: string): string {
  const u = url.trim().replace(/\/+$/, '');
  if (!u) return u;
  if (/\/chat\/completions$/i.test(u)) return u.replace(/\/chat\/completions$/i, '');
  if (/^https?:\/\/[^/?#]+$/i.test(u)) return `${u}/v1`;
  return u;
}

/** 测试渠道时备用的 /v1 形式。只在首个地址明确返回 404/405 时才会尝试。 */
function alternateUrl(url: string): string {
  return /\/v1$/i.test(url) ? url.replace(/\/v1$/i, '') : `${url}/v1`;
}

const unsupportedCapabilities = new Map<string, Set<EndpointCapabilityKey>>();

function hashScopeToken(raw: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

export function isProtocolExcluded(
  channel: Pick<ApiChannel, 'excludeParams'>,
  key: 'tools' | 'response_format',
): boolean {
  return (channel.excludeParams ?? []).some(p => p.trim() === key);
}

export function channelCapabilityScope(
  channel: Pick<ApiChannel, 'key' | 'excludeParams' | 'stream' | 'reasoningEffort'>,
): string {
  const excluded = (channel.excludeParams ?? [])
    .map(p => p.trim())
    .filter(Boolean)
    .sort()
    .join(',');
  return [
    hashScopeToken((channel.key || '').trim()),
    channel.stream ? '1' : '0',
    (channel.reasoningEffort || '').trim(),
    excluded,
  ].join('|');
}

export function rewriteCapabilityScope(key: string): string {
  return `rewrite|${hashScopeToken((key || '').trim())}`;
}

export function endpointCapabilityKey(url: string, model: string, scope = ''): string {
  const base = `${normalizeUrl(url)}::${model.trim()}`;
  return scope ? `${base}::${scope}` : base;
}

export function isCapabilityUnsupported(
  url: string,
  model: string,
  cap: EndpointCapabilityKey,
  scope = '',
): boolean {
  return unsupportedCapabilities.get(endpointCapabilityKey(url, model, scope))?.has(cap) ?? false;
}

export function markCapabilityUnsupported(
  url: string,
  model: string,
  cap: EndpointCapabilityKey,
  scope = '',
): void {
  const key = endpointCapabilityKey(url, model, scope);
  let caps = unsupportedCapabilities.get(key);
  if (!caps) {
    caps = new Set();
    unsupportedCapabilities.set(key, caps);
  }
  caps.add(cap);
}

export function resetCapabilityCache(): void {
  unsupportedCapabilities.clear();
}

const PROTOCOL_REJECT_STATUSES = new Set([400, 404, 422, 501]);
const AMBIGUOUS_PROBE_STATUSES = new Set([400, 422, 501]);
const NON_PROTOCOL_ERROR_RE =
  /超时|timed?\s*out|aborted|unauthorized|authentication\s+failed|auth[\s_-]*failed|invalid[\s_-]*(?:api[\s_-]*key|token)|incorrect[\s_-]*api[\s_-]*key|permission\s+denied|permission_error|rate\s*limit|too\s+many\s+requests|insufficient[\s_-]*(quota|balance|credit)|context\s*length|maximum\s+context|overloaded_error|server_error|service\s+unavailable|internal\s+server\s+error|bad\s+gateway|gateway\s+timeout|temporarily\s+(?:unavailable|not\s+available)|返回空内容|model\s+(?:['"`][^'"`]+['"`]|[a-z0-9._:/-]+)\s+(?:not\s+found|is\s+not\s+available|does\s+not\s+exist)|(?:unknown|invalid)\s+model\b/i;
const REJECTION_CUE_RE =
  /not\s+support|unsupported|does\s+not\s+support|doesn'?t\s+support|no\s+endpoints?\s+found\s+that\s+support|invalid|unknown|unrecognized|unexpected|disallowed|forbidden|extra_forbidden|not\s+allowed|not\s+permitted|must\s+be|only\s+support|not\s+available|not\s+implemented|disabled|not\s+enabled|requires\s+(?:--[a-z0-9-]+|enabling|enable)|不支持|不允许|无效|未启用/i;
const GENERIC_UNKNOWN_PARAM_RE =
  /\b(unsupported\s+parameter|extra_forbidden|unknown\s+field|unrecognized\s+request\s+argument|extra\s+inputs\s+are\s+not\s+permitted)\b/i;
const UNRELATED_PARAM_RE =
  /\b(temperature|max_tokens|presence_penalty|frequency_penalty|reasoning_effort|enable_thinking|top_p|top_k|messages)\b/i;

const CAPABILITY_KEYWORD_RE: Record<EndpointCapabilityKey, RegExp> = {
  tools:
    /\b(tools|tool[\s_-]*choice|parallel_tool_calls|function[\s_-]*call(?:s|ing)?|function_declarations|tool[\s_-]*use|tool[\s_-]*call(?:s|ing)?)\b|invalid\s+schema\s+for\s+function|工具调用|函数调用/i,
  jsonSchema: /\b(json_schema|response_format|structured\s+output(?:s)?)\b|结构化输出/i,
  jsonObject: /\b(json_object|response_format|structured\s+output(?:s)?)\b|结构化输出/i,
};

const AMBIGUOUS_STATUS_TEXT_RE =
  /^(?:(?:400|422|501)\s+)?(?:bad\s+request|unprocessable\s+(?:entity|content)|not\s+implemented)$/i;
const AMBIGUOUS_METADATA_SUFFIX_RE =
  /(?:\s+(?:code=(?:400|422|501|bad_request|invalid_request_error|unprocessable_entity|not_implemented)|type=(?:invalid_request_error|bad_request(?:_error)?|unprocessable_entity)))+$/i;

function unwrapAmbiguousErrorTail(raw: string): { tail: string; status?: number } {
  let tail = raw.trim();
  let status: number | undefined;
  for (let i = 0; i < 3; i++) {
    if (tail.startsWith('{') || tail.startsWith('[')) break;
    const m = tail.match(/^[^:：\n]{1,40}[:：]\s*(.*)$/);
    if (!m) break;
    tail = m[1].trim();
  }
  if (tail.startsWith('{') || tail.startsWith('[')) {
    try {
      const info = extractEnvelopeError(JSON.parse(tail));
      if (info) {
        status = info.status;
        if (info.message) tail = info.message.trim();
      }
    } catch {}
  }
  return { tail: tail.replace(AMBIGUOUS_METADATA_SUFFIX_RE, '').trim(), status };
}

/**
 * 判断异常是否属于端点明确拒绝某项结构化协议(tools / json_schema / json_object)。
 * 只认 400/404/422/501 或 ST 代理 200 包装的上游错误体;绝不把 401/403/429/5xx/超时误判为协议不支持。
 */
export function isProtocolUnsupportedError(err: unknown, cap: EndpointCapabilityKey): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return false;
  const status = err instanceof ApiError ? err.status : undefined;
  if (status !== undefined && !PROTOCOL_REJECT_STATUSES.has(status)) return false;
  const msg = err.message || '';
  if (!msg || NON_PROTOCOL_ERROR_RE.test(msg)) return false;

  if (CAPABILITY_KEYWORD_RE[cap].test(msg)) {
    return status === 501 || REJECTION_CUE_RE.test(msg);
  }
  if (status === 501 && !UNRELATED_PARAM_RE.test(msg)) {
    return true;
  }
  if (err instanceof ApiError && GENERIC_UNKNOWN_PARAM_RE.test(msg) && !UNRELATED_PARAM_RE.test(msg)) {
    return true;
  }
  return false;
}

/**
 * ST 代理在非流式(200 包装)或流式(透传 400/422/501)遇上游报错时可能只保留模糊状态文案。
 * 识别此类模糊错误,供调用方探测降级并在低档成功后才缓存能力。
 */
export function isAmbiguousProxyProtocolError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status !== undefined && !AMBIGUOUS_PROBE_STATUSES.has(err.status)) return false;
  const msg = (err.message || '').trim();
  if (!msg || NON_PROTOCOL_ERROR_RE.test(msg) || UNRELATED_PARAM_RE.test(msg)) return false;
  const unwrapped = unwrapAmbiguousErrorTail(msg);
  if (unwrapped.status !== undefined && !AMBIGUOUS_PROBE_STATUSES.has(unwrapped.status)) return false;
  if (!unwrapped.tail) return err.status !== undefined;
  return AMBIGUOUS_STATUS_TEXT_RE.test(unwrapped.tail);
}

export interface SignalOptions {
  signal?: AbortSignal;
}

export interface RequestOptions extends SignalOptions {
  protocol?: CompletionProtocolOptions;
}

function validTimeoutSec(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_TIMEOUT_SEC;
}

/**
 * 给完整请求生命周期套超时:不仅覆盖 fetch 建连,也覆盖非流式 JSON 读取和流式 SSE 读取。
 * 外部 signal 仍可提前取消;只有本定时器触发时才转换成明确的超时报错。
 */
async function withTimeout<T>(
  timeoutSec: number,
  externalSignal: AbortSignal | undefined,
  label: string,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ctrl = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => ctrl.abort();
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, Math.max(1000, timeoutSec * 1000));

  try {
    return await task(ctrl.signal);
  } catch (e) {
    if (timedOut) throw new ApiError(`${label}超时(>${timeoutSec}秒)`);
    throw e;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function requestCompletionResult(
  channel: ApiChannel,
  messages: ChatMsg[],
  opts: RequestOptions = {},
): Promise<CompletionResult> {
  return requestCompletionResultAtUrl(channel, messages, normalizeUrl(channel.url), opts);
}

/**
 * 发起一次补全请求,返回文本内容。
 */
export async function requestCompletion(
  channel: ApiChannel,
  messages: ChatMsg[],
  opts: RequestOptions = {},
): Promise<string> {
  return requestCompletionAtUrl(channel, messages, normalizeUrl(channel.url), opts);
}

/**
 * 构造发给 ST 代理的请求体(纯函数,便于测两条分支的产物)。
 *
 * 两条分支,按渠道有没有设思考强度或结构化协议(tools / response_format)二选一:
 *
 * ① 未设思考强度且无结构化协议:走 `chat_completion_source: 'openai'`,
 *    与加本功能之前**逐字节一致**——存量用户零变化。
 *
 * ② 已设思考强度或带 tools / response_format:走 `'custom'`。因为 ST 代理对 openai 源的
 *    reasoning_effort 卡模型名白名单,且非 custom 源不透传自定义 response_format / tools 扩展。
 *    custom 源的 custom_include_body 由服务端 mergeObjectWithYaml 直接并进上游请求体,
 *    不过任何白名单,任意字段/嵌套对象都能透传。
 *
 * 两条路都仍然走 ST 服务端转发(同一个 /generate 端点),没有浏览器直连,
 * 因此 CORS、密钥不落浏览器、SSE 转发等性质完全不变。
 *
 * custom 源的两个坑(都已规避):
 * - 它**不读 proxy_password**,只读 ST 自己存的 Custom 密钥,所以 key 必须靠
 *   custom_include_headers 注入 Authorization(服务端 `...headers` 排在默认
 *   Authorization 之后,覆盖成立);
 * - custom_include_* 是 YAML 字符串且**解析失败会静默忽略**(util.js 的 catch 是空的)。
 *   key 里带 `:` `#` `{` 或以 `*` 开头都会让 YAML 解析炸 → header 没注入 →
 *   退回用 ST 的 Custom 密钥,可能把用户另一个服务商的 key 发到本端点。
 *   故一律用 JSON.stringify 生成(YAML 是 JSON 的超集),转义交给它,不手拼。
 *
 * 另:请求体顶层带 `tool_choice`(无工具时 `'none'`,有工具时取调用方指定的 `toolChoice ?? 'auto'`),
 * 给第三方 fetch 拦截器(如 Dramatron 的 callerControlsTools)作放行握手,防止被劫持注入合成工具。
 *
 * (与柏宝绘 src/api/client.ts 的同名函数同源,行为保持一致。)
 */
export function buildRequestBody(
  channel: ApiChannel,
  messages: ChatMsg[],
  reverseProxy: string,
  stream: boolean,
  protocol?: CompletionProtocolOptions,
): Record<string, unknown> {
  const excludedKeys = (channel.excludeParams ?? []).map(p => p.trim()).filter(Boolean);
  const excludedSet = new Set(excludedKeys);
  const effort = excludedSet.has('reasoning_effort') ? '' : (channel.reasoningEffort?.trim() ?? '');
  const hasTools = Boolean(protocol?.tools?.length) && !excludedSet.has('tools');
  const hasResponseFormat = Boolean(protocol?.responseFormat) && !excludedSet.has('response_format');
  const useCustom = Boolean(effort) || hasTools || hasResponseFormat;
  const topToolChoice: ToolChoice = hasTools ? (protocol?.toolChoice ?? 'auto') : 'none';

  const common = {
    model: channel.model,
    messages,
    temperature: channel.temperature ?? 1.0,
    max_tokens: channel.maxTokens ?? 65535,
    stream,
    // 顶层声明 tool_choice:给第三方 fetch 拦截器的 callerControlsTools 放行握手
    tool_choice: topToolChoice,
    // 静默:不影响主对话状态
    presence_penalty: 0,
    frequency_penalty: 0,
  };

  let body: Record<string, unknown>;
  if (useCustom) {
    const extraBody: Record<string, unknown> = {};
    if (effort) extraBody.reasoning_effort = effort;
    if (hasTools && protocol?.tools) {
      extraBody.tools = protocol.tools;
      extraBody.tool_choice = topToolChoice;
      if (protocol.parallelToolCalls !== undefined) {
        extraBody.parallel_tool_calls = protocol.parallelToolCalls;
      }
    }
    if (hasResponseFormat && protocol?.responseFormat) {
      extraBody.response_format = protocol.responseFormat;
    }
    for (const key of excludedKeys) delete extraBody[key];

    body = {
      chat_completion_source: 'custom',
      custom_url: reverseProxy,
      custom_include_headers: JSON.stringify({ Authorization: `Bearer ${channel.key || ''}` }),
      ...(Object.keys(extraBody).length > 0 ? { custom_include_body: JSON.stringify(extraBody) } : {}),
      ...common,
    };
  } else {
    body = {
      chat_completion_source: 'openai',
      reverse_proxy: reverseProxy,
      proxy_password: channel.key || '',
      ...common,
    };
  }

  // 排除参数:把用户指定的字段从 body 删掉,规避不接受这些参数的兼容端点报错。
  for (const key of excludedKeys) delete body[key];
  return body;
}

async function requestCompletionAtUrl(
  channel: ApiChannel,
  messages: ChatMsg[],
  reverseProxy: string,
  opts: RequestOptions = {},
): Promise<string> {
  const res = await requestCompletionResultAtUrl(channel, messages, reverseProxy, opts);
  if (!res.content) throw new ApiError('副 API 返回空内容');
  return res.content;
}

async function requestCompletionResultAtUrl(
  channel: ApiChannel,
  messages: ChatMsg[],
  reverseProxy: string,
  opts: RequestOptions = {},
): Promise<CompletionResult> {
  const ctx = getContext();
  if (!ctx) throw new ApiError('SillyTavern 上下文不可用');
  if (!channel.url || !channel.model) throw new ApiError('副 API 渠道未配置完整(缺 url 或 model)');

  const stream = channel.stream ?? false;
  const body = buildRequestBody(channel, messages, reverseProxy, stream, opts.protocol);

  const timeoutSec = validTimeoutSec(channel.timeoutSec);
  return withTimeout(timeoutSec, opts.signal, '副 API 请求', async signal => {
    const resp = await fetch(GENERATE_URL, {
      method: 'POST',
      headers: ctx.getRequestHeaders(),
      body: JSON.stringify(body),
      signal,
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      const { message, status } = extractHttpError(text, resp.status);
      throw new ApiError(`副 API 请求失败 (${resp.status}): ${message}`, status);
    }

    if (stream) {
      const result = await readSseResult(resp);
      if (!result.content && !result.toolCalls.length) throw new ApiError('副 API 返回空内容');
      return result;
    }

    const data = await resp.json();
    const errInfo = extractEnvelopeError(data);
    if (errInfo) {
      throw new ApiError(errInfo.message || '副 API 返回错误', errInfo.status);
    }

    const result = extractCompletionResult(data);
    if (!result.content && !result.toolCalls.length) throw new ApiError('副 API 返回空内容');
    return result;
  });
}

export interface UpstreamErrorInfo {
  message: string;
  status?: number;
}

function parseHttpStatus(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599) {
    return value;
  }
  if (typeof value === 'string' && /^[45]\d\d$/.test(value.trim())) {
    return Number(value.trim());
  }
  return undefined;
}

function extractRawMetadataDetail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const nested = extractEnvelopeError(JSON.parse(trimmed));
      if (nested?.message) return nested.message;
    } catch {}
  }
  return trimmed;
}

function formatBoundedErrorMessage(base: string, extras: string[], maxLen = 300): string {
  if (!extras.length) return base.slice(0, maxLen);
  const suffix = extras.join(' ');
  if (base.length + 1 + suffix.length <= maxLen) return `${base} ${suffix}`;
  if (suffix.length >= maxLen) return suffix.slice(0, maxLen);
  const headBudget = maxLen - suffix.length - 1;
  if (headBudget <= 0) return suffix.slice(0, maxLen);
  return `${base.slice(0, headBudget).trimEnd()} ${suffix}`;
}

export function upstreamErrorMessage(err: unknown, fallbackMessage?: unknown): string {
  if (!err) return '';
  if (typeof err === 'boolean') {
    return typeof fallbackMessage === 'string' ? fallbackMessage.trim().slice(0, 300) : '';
  }
  if (typeof err === 'string') return err.slice(0, 300);
  if (typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message.trim()) {
      const base = rec.message.trim();
      const lower = base.toLowerCase();
      const extras: string[] = [];
      for (const field of ['param', 'code', 'type'] as const) {
        const val = typeof rec[field] === 'string' ? rec[field].trim() : '';
        if (val && !lower.includes(val.toLowerCase())) extras.push(`${field}=${val}`);
      }
      const metadata = rec.metadata && typeof rec.metadata === 'object' ? (rec.metadata as Record<string, unknown>) : undefined;
      const rawDetail = extractRawMetadataDetail(metadata?.raw);
      if (rawDetail && !lower.includes(rawDetail.toLowerCase())) {
        extras.push(rawDetail);
      }
      return formatBoundedErrorMessage(base, extras, 300);
    }
    try {
      return JSON.stringify(err).slice(0, 300);
    } catch {
      return '';
    }
  }
  return String(err).slice(0, 300);
}

export function extractEnvelopeError(data: unknown): UpstreamErrorInfo | null {
  if (Array.isArray(data)) {
    for (const entry of data) {
      const nested = extractEnvelopeError(entry);
      if (nested) return nested;
    }
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const rec = data as Record<string, unknown>;
  if (!rec.error) return null;
  const errObj = rec.error && typeof rec.error === 'object' ? (rec.error as Record<string, unknown>) : undefined;
  const status =
    parseHttpStatus(errObj?.code) ??
    parseHttpStatus(errObj?.status) ??
    parseHttpStatus(rec.status) ??
    parseHttpStatus(rec.code);
  return {
    message: upstreamErrorMessage(rec.error, rec.message),
    ...(status !== undefined ? { status } : {}),
  };
}

export function extractHttpError(rawText: string, httpStatus: number): { message: string; status: number } {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const info = extractEnvelopeError(JSON.parse(trimmed));
      if (info) {
        const status = PROTOCOL_REJECT_STATUSES.has(httpStatus) && info.status !== undefined ? info.status : httpStatus;
        return { message: info.message || rawText.slice(0, 300), status };
      }
    } catch {}
  }
  return { message: rawText.slice(0, 300), status: httpStatus };
}

function assignUniqueToolCallIds(
  entries: Array<{ rawId: string; name: string; arguments: string }>,
): ToolCall[] {
  const used = new Set<string>();
  for (const e of entries) {
    if (e.rawId) used.add(e.rawId);
  }
  let seq = 0;
  const nextFallbackId = (): string => {
    while (used.has(`call_${seq}`)) seq += 1;
    const id = `call_${seq}`;
    seq += 1;
    used.add(id);
    return id;
  };
  const claimed = new Set<string>();
  return entries.map(e => {
    let id: string;
    if (e.rawId && !claimed.has(e.rawId)) {
      id = e.rawId;
      claimed.add(id);
    } else {
      id = nextFallbackId();
    }
    return {
      id,
      type: 'function',
      function: { name: e.name, arguments: e.arguments },
    };
  });
}

function normalizeToolCalls(raw: unknown): ToolCall[] {
  if (!Array.isArray(raw)) return [];
  const entries: Array<{ rawId: string; name: string; arguments: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const fn = rec.function;
    if (!fn || typeof fn !== 'object') continue;
    const fnRec = fn as Record<string, unknown>;
    const name = typeof fnRec.name === 'string' ? fnRec.name.trim() : '';
    if (!name) continue;
    const rawArgs = fnRec.arguments;
    const args =
      typeof rawArgs === 'string'
        ? rawArgs
        : rawArgs !== undefined && rawArgs !== null
          ? JSON.stringify(rawArgs)
          : '{}';
    const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
    entries.push({ rawId, name, arguments: args });
  }
  return assignUniqueToolCallIds(entries);
}

interface SseToolSlot {
  wireIndex: number;
  order: number;
  id: string;
  name: string;
  arguments: string;
}

function isCompleteJsonObject(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function extractNonSseJsonResult(data: unknown): CompletionResult {
  const errInfo = extractEnvelopeError(data);
  if (errInfo) {
    throw new ApiError(errInfo.message || '副 API 返回错误', errInfo.status);
  }
  return extractCompletionResult(data);
}

function createSseAccumulator() {
  let nonSseRaw = '';
  let sawSseData = false;
  let pendingDataLines: string[] = [];
  let out = '';
  let fallbackContent = '';
  let finishReason: string | undefined;
  const slots: SseToolSlot[] = [];
  const slotByIndex = new Map<number, number>();
  const slotById = new Map<string, number>();
  const lastSlotByArrIdx = new Map<number, number>();
  let lastActiveSlot = -1;
  let fallbackToolCalls: ToolCall[] = [];

  const allocSlot = (wireIndex: number): number => {
    const pos = slots.length;
    slots.push({ wireIndex, order: pos, id: '', name: '', arguments: '' });
    return pos;
  };

  const startsNewCallOnSlot = (
    existing: SseToolSlot,
    incomingId: string,
    incomingName: string,
    incomingArgsIsObject: boolean,
    incomingArgsStr: string,
  ): boolean => {
    if (incomingId && existing.id && existing.id !== incomingId) {
      return true;
    }
    const trimmedIn = incomingName.trim();
    const trimmedEx = existing.name.trim();
    if (trimmedIn && trimmedEx && existing.arguments.length > 0) {
      if (trimmedIn !== trimmedEx) return true;
      if (incomingArgsIsObject) return true;
      if (incomingArgsStr.trimStart().startsWith('{') && isCompleteJsonObject(existing.arguments)) {
        return true;
      }
    }
    return false;
  };

  const consumeJsonPayload = (payload: string): boolean => {
    let json: unknown;
    try {
      json = JSON.parse(payload);
    } catch {
      return false;
    }
    const errInfo = extractEnvelopeError(json);
    if (errInfo) throw new ApiError(errInfo.message || '副 API 返回错误', errInfo.status);

    const rec = json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : undefined;
    const choices = Array.isArray(rec?.choices) ? rec.choices : [];
    const choice = choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : undefined;
    if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
    const delta = choice?.delta && typeof choice.delta === 'object' ? (choice.delta as Record<string, unknown>) : undefined;
    if (delta) {
      const piece = textOf(delta.content);
      if (piece) out += piece;
    } else {
      const textPiece = textOf(choice?.text);
      if (textPiece) out += textPiece;
    }
    const msg = choice?.message && typeof choice.message === 'object' ? (choice.message as Record<string, unknown>) : undefined;
    if (msg && 'content' in msg) {
      const msgPiece = textOf(msg.content);
      if (msgPiece.trim()) fallbackContent = msgPiece;
    }

    const deltaTools = delta?.tool_calls;
    if (Array.isArray(deltaTools)) {
      for (let arrIdx = 0; arrIdx < deltaTools.length; arrIdx++) {
        const tc = deltaTools[arrIdx];
        if (!tc || typeof tc !== 'object') continue;
        const tcRec = tc as Record<string, unknown>;
        const incomingId = typeof tcRec.id === 'string' ? tcRec.id.trim() : '';
        const wireIndex =
          typeof tcRec.index === 'number' && Number.isInteger(tcRec.index) && tcRec.index >= 0 ? tcRec.index : undefined;
        const fn = tcRec.function && typeof tcRec.function === 'object'
          ? (tcRec.function as Record<string, unknown>)
          : undefined;
        const incomingName = typeof fn?.name === 'string' ? fn.name.trim() : '';
        const incomingArgsIsObject = Boolean(fn && fn.arguments !== undefined && fn.arguments !== null && typeof fn.arguments !== 'string');
        const incomingArgsStr = typeof fn?.arguments === 'string' ? fn.arguments : '';

        let slotPos: number;
        if (wireIndex !== undefined) {
          const existingPos = slotByIndex.get(wireIndex);
          if (
            existingPos !== undefined &&
            !startsNewCallOnSlot(slots[existingPos], incomingId, incomingName, incomingArgsIsObject, incomingArgsStr)
          ) {
            slotPos = existingPos;
          } else {
            slotPos = allocSlot(wireIndex);
            slotByIndex.set(wireIndex, slotPos);
          }
        } else {
          const existingById = incomingId ? slotById.get(incomingId) : undefined;
          const existingByArr = lastSlotByArrIdx.get(arrIdx);
          if (existingById !== undefined) {
            slotPos = startsNewCallOnSlot(
              slots[existingById],
              incomingId,
              incomingName,
              incomingArgsIsObject,
              incomingArgsStr,
            )
              ? allocSlot(slots.length)
              : existingById;
          } else if (incomingId) {
            slotPos = allocSlot(slots.length);
          } else if (deltaTools.length === 1 && lastActiveSlot >= 0) {
            slotPos = startsNewCallOnSlot(
              slots[lastActiveSlot],
              incomingId,
              incomingName,
              incomingArgsIsObject,
              incomingArgsStr,
            )
              ? allocSlot(slots.length)
              : lastActiveSlot;
          } else if (existingByArr !== undefined) {
            slotPos = startsNewCallOnSlot(
              slots[existingByArr],
              incomingId,
              incomingName,
              incomingArgsIsObject,
              incomingArgsStr,
            )
              ? allocSlot(slots.length)
              : existingByArr;
          } else {
            slotPos = allocSlot(arrIdx);
          }
        }

        const slot = slots[slotPos];
        if (incomingId) {
          if (!slot.id) slot.id = incomingId;
          slotById.set(incomingId, slotPos);
        }
        lastSlotByArrIdx.set(arrIdx, slotPos);
        lastActiveSlot = slotPos;

        if (fn) {
          if (incomingName) {
            if (!slot.name) slot.name = incomingName;
            else if (incomingName !== slot.name) slot.name += incomingName;
          }
          if (typeof fn.arguments === 'string') {
            slot.arguments += fn.arguments;
          } else if (fn.arguments !== undefined && fn.arguments !== null) {
            slot.arguments += JSON.stringify(fn.arguments);
          }
        }
      }
    }

    if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) {
      fallbackToolCalls = normalizeToolCalls(msg.tool_calls);
    }
    return true;
  };

  const flushPending = () => {
    if (!pendingDataLines.length) return;
    const joined = pendingDataLines.join('\n');
    pendingDataLines = [];
    consumeJsonPayload(joined);
  };

  const processLine = (rawLine: string) => {
    const t = rawLine.trim();
    if (!t) {
      flushPending();
      return;
    }
    if (!t.startsWith('data:')) {
      if (!sawSseData && nonSseRaw.length < 1_000_000) nonSseRaw += `${t}\n`;
      return;
    }
    sawSseData = true;
    const payload = t.slice(5).trim();
    if (payload === '[DONE]') {
      flushPending();
      return;
    }
    if (pendingDataLines.length === 0) {
      if (consumeJsonPayload(payload)) return;
      if (payload.startsWith('{') || payload.startsWith('[')) {
        pendingDataLines.push(payload);
      }
      return;
    }
    pendingDataLines.push(payload);
    if (consumeJsonPayload(pendingDataLines.join('\n'))) {
      pendingDataLines = [];
    }
  };

  const finalize = (): CompletionResult => {
    flushPending();
    const trimmedNonSse = nonSseRaw.trim();
    if (!sawSseData && (trimmedNonSse.startsWith('{') || trimmedNonSse.startsWith('['))) {
      try {
        return extractNonSseJsonResult(JSON.parse(trimmedNonSse));
      } catch (e) {
        if (e instanceof ApiError) throw e;
      }
    }
    const orderedEntries = slots
      .slice()
      .sort((a, b) => a.wireIndex - b.wireIndex || a.order - b.order)
      .map(slot => ({ rawId: slot.id.trim(), name: slot.name.trim(), arguments: slot.arguments }))
      .filter(slot => Boolean(slot.name));
    const deltaToolCalls = assignUniqueToolCallIds(orderedEntries);
    return {
      content: out.trim() || fallbackContent.trim(),
      toolCalls: deltaToolCalls.length > 0 ? deltaToolCalls : fallbackToolCalls,
      ...(finishReason ? { finishReason } : {}),
    };
  };

  return { processLine, finalize };
}

/**
 * ST 的 generate 端点在 stream=true 时透传上游 SSE:每行 `data: {json}`,以 `data: [DONE]` 结束。
 */
async function readSseResult(resp: Response): Promise<CompletionResult> {
  const contentType = (resp.headers?.get?.('content-type') ?? '').toLowerCase();
  if (contentType.includes('application/json') || !resp.body) {
    const text = await resp.text().catch(() => '');
    const trimmed = text.trim();
    if (!trimmed) return { content: '', toolCalls: [] };
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return extractNonSseJsonResult(JSON.parse(trimmed));
      } catch (e) {
        if (e instanceof ApiError) throw e;
      }
    }
    const acc = createSseAccumulator();
    for (const line of text.split('\n')) acc.processLine(line);
    return acc.finalize();
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  const acc = createSseAccumulator();
  let buf = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) acc.processLine(line);
    }
    buf += decoder.decode();
    if (buf.trim()) {
      for (const line of buf.split('\n')) acc.processLine(line);
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  }

  return acc.finalize();
}

function extractCompletionResult(data: unknown): CompletionResult {
  if (!data || typeof data !== 'object') return { content: '', toolCalls: [] };
  const rec = data as Record<string, unknown>;
  const choices = Array.isArray(rec.choices) ? rec.choices : [];
  const first = choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : undefined;
  const msg = first?.message && typeof first.message === 'object' ? (first.message as Record<string, unknown>) : undefined;
  const content = (textOf(msg?.content) || textOf(first?.text) || textOf(rec.content)).trim();
  const toolCalls = normalizeToolCalls(msg?.tool_calls);
  const finishReason = typeof first?.finish_reason === 'string' && first.finish_reason ? first.finish_reason : undefined;
  return {
    content,
    toolCalls,
    ...(finishReason ? { finishReason } : {}),
  };
}

/** 把可能是 string / content-parts 数组 / 其他类型的值转成文本;非字符串成分一律丢弃。 */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    let out = '';
    for (const part of value) {
      if (typeof part === 'string') out += part;
      else if (part && typeof part === 'object') {
        const text = (part as Record<string, unknown>).text;
        if (typeof text === 'string') out += text;
      }
    }
    return out;
  }
  return '';
}

/* ============ 跟随主 API(主界面当前在用的 API 设置) ============ */

/** 摘要/总结跟随主 API 时的响应上限:够装下思维链 + JSON,避免被主 API 默认 max tokens 截断。 */
const MAIN_API_RESPONSE_LENGTH = 65535;

/**
 * 是否具备「跟随主 API」的条件:ST 暴露了 generateRaw(稳定 API)即可。
 * 不再依赖连接管理/连接档——直接借用主界面当前正在用的 API。
 */
export function mainApiAvailable(): boolean {
  return typeof getContext()?.generateRaw === 'function';
}

/**
 * 用「当前主 API」(主界面正在用的聊天补全/文本补全设置)发一次补全。
 * 走 ST 的 generateRaw:只发我们给的这几条消息,不带聊天历史/角色卡;无需连接档。
 * quiet 类型内部强制非流式,返回清洗后的整段文本;失败抛 ApiError。
 *
 * ⚠️ 这条路径的请求体由 ST 构造,带不上 `tool_choice: 'none'`,第三方 fetch 拦截器
 * (如防截断脚本)仍可能改写它。摘要/重摘要尽量指派副 API 渠道,走 buildRequestBody 那条路。
 */
export async function requestViaMainApi(messages: TextChatMsg[], _opts: SignalOptions = {}): Promise<string> {
  const ctx = getContext();
  if (typeof ctx?.generateRaw !== 'function') {
    throw new ApiError('当前 ST 版本不支持 generateRaw,无法跟随主 API');
  }
  const content = (await ctx.generateRaw({ prompt: messages, responseLength: MAIN_API_RESPONSE_LENGTH }))?.trim();
  if (!content) throw new ApiError('主 API 返回空内容');
  return content;
}

/* ============ 借 ST 预设组装(经酒馆助手;移植自柏宝绘,按记忆任务改写) ============ */

/** 酒馆助手适配层只依赖这几个方法;不引入它的完整类型包。 */
interface TavernHelperGenerateApi {
  getLoadedPresetName?: () => string;
  getPresetNames?: () => string[];
  getPreset?: (presetName: string) => {
    settings?: {
      reasoning_effort?: string;
    };
  };
  generate(config: {
    generation_id: string;
    preset_name: string;
    user_input: string;
    should_stream: boolean;
    should_silence: true;
    should_return_reasoning: true;
    overrides: { chat_history: { prompts: TextChatMsg[]; author_note?: string } };
    custom_api: Record<string, unknown>;
  }): Promise<unknown>;
  stopGenerationById?: (id: string) => boolean;
}

function getTavernHelperGenerate(): TavernHelperGenerateApi | null {
  const api = (globalThis as { TavernHelper?: Partial<TavernHelperGenerateApi> }).TavernHelper;
  return typeof api?.generate === 'function' ? (api as TavernHelperGenerateApi) : null;
}

/** 预设模式是否可调用(需安装并启用酒馆助手)。 */
export function currentPresetAvailable(): boolean {
  return getTavernHelperGenerate() !== null;
}

/** 读取成功返回名列表;TH 未加载、接口缺失或读取异常返回 null,调用方不得据此误判预设已删除。 */
function readStPresetNames(): string[] | null {
  const helper = getTavernHelperGenerate();
  if (!helper?.getPresetNames) return null;
  try {
    return helper.getPresetNames().filter(name => typeof name === 'string' && name.trim() && name !== 'in_use');
  } catch {
    return null;
  }
}

/** ST 已保存的聊天补全预设名;in_use 是当前未保存状态的伪预设,不列入可指定项。 */
export function listStPresetNames(): string[] {
  return readStPresetNames() ?? [];
}

/** 指定预设是否仍存在;null = 当前无法确认。 */
export function isStPresetAvailable(name: string): boolean | null {
  return readStPresetNames()?.includes(name) ?? null;
}

/** ST 常跑在 http 非安全上下文,crypto.randomUUID 会抛错;这里只需防撞。 */
function randomId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

/** 等待一个只会 resolve 的 promise;期间 signal 中止则立即抛 AbortError。 */
function waitAbortable(p: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    void p.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

/* ---- 组装互斥 + 主聊天让行 ---- */

/**
 * 预设组装期间要临时改全局状态(屏蔽 extension_prompts、改写 {{lastUserMessage}}),
 * 这些改动对同一时刻的任何其他组装都可见,所以:
 *  - 本插件同一时刻只允许一次预设组装;提示词一定型就放行下一个,不拖到网络等待期;
 *  - 主聊天组装期间让行:拦截器放行正文生成前先 hold,主聊提示词定型(GENERATE_AFTER_DATA)才放开。
 *    否则后台摘要的屏蔽会把主聊天自己的记忆注入、作者注一并抹掉。
 */
let assemblyDone: Promise<void> | null = null;
let mainPromptHold: Promise<void> | null = null;
let resolveMainPromptHold: (() => void) | null = null;
let mainPromptHoldTimer: ReturnType<typeof setTimeout> | null = null;

/** 保险丝:主聊天被别的拦截器中止等漏发事件时,最多挡这么久。 */
const MAIN_PROMPT_HOLD_MAX_MS = 20_000;
/** 主聊天等本插件在途组装的上限:组装通常几十毫秒,异常时宁可放行也不卡住正文生成。 */
const ASSEMBLY_WAIT_MAX_MS = 15_000;

async function acquirePresetAssembly(signal?: AbortSignal): Promise<() => void> {
  for (;;) {
    if (mainPromptHold) {
      await waitAbortable(mainPromptHold, signal);
      continue;
    }
    if (assemblyDone) {
      await waitAbortable(assemblyDone, signal);
      continue;
    }
    break;
  }
  if (signal?.aborted) throw abortError();
  let resolve!: () => void;
  const mine = new Promise<void>(r => {
    resolve = r;
  });
  assemblyDone = mine;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    if (assemblyDone === mine) assemblyDone = null;
    resolve();
  };
}

/**
 * 主聊天即将组装提示词:等本插件在途的预设组装结束,再挡住后续组装。
 * 由生成拦截器在放行(return false)前调用;不在拦截器等摘要期间调用,否则会把自己要等的摘要挡死。
 */
export async function holdPresetAssemblyForMainPrompt(): Promise<void> {
  const deadline = Date.now() + ASSEMBLY_WAIT_MAX_MS;
  while (assemblyDone) {
    const left = deadline - Date.now();
    if (left <= 0) {
      console.warn('[柏宝书] 等待预设组装超时,直接放行主聊天生成');
      break;
    }
    await Promise.race([assemblyDone, sleep(left)]);
  }
  // 以下同步执行:放旧 hold 与立新 hold 之间不让出事件循环,等待者醒来时只会看到新 hold
  releaseMainPromptHold();
  mainPromptHold = new Promise<void>(resolve => {
    resolveMainPromptHold = resolve;
  });
  mainPromptHoldTimer = setTimeout(releaseMainPromptHold, MAIN_PROMPT_HOLD_MAX_MS);
}

export function releaseMainPromptHold(): void {
  if (mainPromptHoldTimer) {
    clearTimeout(mainPromptHoldTimer);
    mainPromptHoldTimer = null;
  }
  const resolve = resolveMainPromptHold;
  mainPromptHold = null;
  resolveMainPromptHold = null;
  resolve?.();
}

/** 柏宝系插件(书 BBS / 绘 BBI)预设请求的关联标记;带它的是兄弟插件的副请求,不是主聊天。 */
const SIBLING_PRESET_MARKER = /\[BB[A-Z]_(?:REQ|WI)/;

function payloadHasSiblingMarker(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const record = data as { prompt?: unknown; messages?: unknown };
  for (const list of [record.prompt, record.messages]) {
    if (typeof list === 'string') {
      if (SIBLING_PRESET_MARKER.test(list)) return true;
    } else if (Array.isArray(list)) {
      for (const item of list) {
        if (SIBLING_PRESET_MARKER.test(textOf((item as { content?: unknown } | null)?.content))) return true;
      }
    }
  }
  return false;
}

let presetGuardsBound = false;

/** 绑定主聊天让行的放开时机,并记下 {{lastUserMessage}} 的原始 handler。bindEngine 调一次。 */
export function bindPresetAssemblyGuards(): void {
  if (presetGuardsBound) return;
  const ctx = getContext();
  if (!ctx?.eventSource || !ctx.eventTypes) return;
  presetGuardsBound = true;
  capturePristineLastUserMessage(ctx);
  const et = ctx.eventTypes;
  // 只认 GENERATE_AFTER_DATA:主聊天每次真实生成必发;generateRaw 等安静请求不发,不会误放。
  // 兄弟插件经酒馆助手的副请求也会发它,靠关联标记排除。
  ctx.eventSource.on(et.GENERATE_AFTER_DATA ?? 'generate_after_data', (data: unknown, dryRun?: unknown) => {
    if (!mainPromptHold || dryRun === true || payloadHasSiblingMarker(data)) return;
    releaseMainPromptHold();
  });
  // 主聊天中途被停/结束而没走到 after_data 时兜底放开(保险丝之外更早的出口)
  ctx.eventSource.on(et.GENERATION_STOPPED ?? 'generation_stopped', () => releaseMainPromptHold());
  ctx.eventSource.on(et.GENERATION_ENDED ?? 'generation_ended', () => releaseMainPromptHold());
}

/* ---- 原始响应捕获(fetch 包装) ---- */

interface PendingRawApiResponse {
  value: unknown;
  read: Promise<void> | null;
  markers: string[];
  onCaptured: () => void;
}

/**
 * TH 把上游响应压成 {content, reasoning};中转站忽略 stream 直接回非流式 JSON 时它会读空,
 * 只能在同一响应被 TH 消费前 clone 兜底。同一关顺带在转发前剥离内部关联标记。
 *
 * 包装器只有一个、反复复用(用 installed 标记而非函数身份判断):柏宝绘也有同类包装,
 * 两边交错装卸时,复用同一个函数才不会互相把对方的壳当原函数而无限嵌套。
 */
const pendingRawApiResponses = new Map<string, PendingRawApiResponse>();
let originalFetchForRawCapture: typeof fetch | null = null;
let rawCaptureInstalled = false;

function stripPresetMarkerText(text: string, marker: string): string {
  if (!marker || !text.includes(marker)) return text;
  return text.replaceAll(`${marker}\n`, '').replaceAll(marker, '');
}

function isGenerateRequestUrl(input: RequestInfo | URL): boolean {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : typeof Request !== 'undefined' && input instanceof Request
          ? input.url
          : '';
  return url.includes(GENERATE_URL);
}

const rawCaptureFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const original = originalFetchForRawCapture as typeof fetch;
  const body = init?.body;
  let pending: PendingRawApiResponse | undefined;
  let nextInit = init;
  if (pendingRawApiResponses.size && typeof body === 'string' && isGenerateRequestUrl(input)) {
    for (const [id, candidate] of pendingRawApiResponses) {
      if (body.includes(id) || candidate.markers.some(marker => body.includes(marker))) {
        pending = candidate;
        break;
      }
    }
    if (pending) {
      let cleanedBody = body;
      for (const marker of pending.markers) {
        // 请求体是 JSON 串,换行在里面是 \\n 字面量;两种形态都剥
        const escapedMarker = JSON.stringify(marker).slice(1, -1);
        cleanedBody = cleanedBody
          .replaceAll(`${escapedMarker}\\n`, '')
          .replaceAll(escapedMarker, '')
          .replaceAll(`${marker}\n`, '')
          .replaceAll(marker, '');
      }
      if (cleanedBody !== body) nextInit = { ...init, body: cleanedBody };
      pending.onCaptured();
    }
  }
  const response = await original.call(globalThis, input, nextInit);
  if (pending) {
    const target = pending;
    target.read = readClonedRawApiPayload(response.clone())
      .then(data => {
        target.value = data;
      })
      .catch(error => {
        console.debug('[柏宝书] 原始 API 响应克隆解析失败(已忽略)', error);
      });
  }
  return response;
};

function registerRawApiCapture(generationId: string, markers: string[], onCaptured: () => void): void {
  pendingRawApiResponses.set(generationId, { value: undefined, read: null, markers, onCaptured });
  if (rawCaptureInstalled) return;
  originalFetchForRawCapture = globalThis.fetch;
  globalThis.fetch = rawCaptureFetch;
  rawCaptureInstalled = true;
}

function unregisterRawApiCapture(generationId: string): void {
  pendingRawApiResponses.delete(generationId);
  if (pendingRawApiResponses.size || !rawCaptureInstalled) return;
  // 期间有人在外面又包了一层就不拆:本包装留在链里当透传,下次复用
  if (globalThis.fetch === rawCaptureFetch && originalFetchForRawCapture) {
    globalThis.fetch = originalFetchForRawCapture;
    rawCaptureInstalled = false;
  }
}

async function readRawApiResponse(generationId: string): Promise<unknown> {
  const pending = pendingRawApiResponses.get(generationId);
  await pending?.read;
  return pending?.value;
}

/** 兼容普通 JSON 与 SSE 流式响应的原始信息提取,失败时保留 finish_reason / error / 部分增量。 */
async function readClonedRawApiPayload(cloned: Response): Promise<unknown> {
  const contentType = cloned.headers?.get?.('content-type') ?? '';
  const text = await cloned.text();
  if (!text.trim()) {
    return { status: cloned.status, contentType, body: '' };
  }
  if (!contentType.includes('text/event-stream') && !text.trimStart().startsWith('data:')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  let content = '';
  let reasoning = '';
  const finishReasons: string[] = [];
  const errors: unknown[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed?.error) errors.push(parsed.error);
      const choice = parsed?.choices?.[0];
      const delta = choice?.delta ?? choice?.message;
      const piece = textOf(delta?.content) || textOf(choice?.text);
      if (piece) content += piece;
      const rPiece = textOf(delta?.reasoning) || textOf(delta?.reasoning_content) || textOf(delta?.thinking);
      if (rPiece) reasoning += rPiece;
      if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
        finishReasons.push(choice.finish_reason);
      }
    } catch {
      // 忽略单行非 JSON 注释或心跳
    }
  }
  return {
    stream: true,
    status: cloned.status,
    finish_reasons: finishReasons,
    ...(errors.length ? { errors } : {}),
    content,
    ...(reasoning ? { reasoning } : {}),
  };
}

/* ---- 组装期屏蔽主聊注入 ---- */

/**
 * 预设模式只放行宿主内置的这几类 extension_prompts:世界书深度条目、角色卡深度备注、用户人设、
 * 酒馆助手自身的临时输入 / 指定预设注入。其余(本插件给主聊天的记忆简报、Horae 锚点、
 * 剧情引导等)都是面向续写剧情的,组装期间一律屏蔽,否则会把记忆整理请求带回续写。
 */
function isAllowedPresetExtensionPromptKey(key: string): boolean {
  return (
    key === 'DEPTH_PROMPT' ||
    key === 'PERSONA_DESCRIPTION' ||
    key === 'TEMP_USER_MESSAGE' ||
    key.startsWith('customDepthWI-') ||
    key.startsWith('TH-CustomInjects-')
  );
}

const FLOATING_PROMPT_KEY = '2_floating_prompt';

type ExtensionPromptMap = Record<string, Record<string, unknown>>;

interface ExtensionPromptShield {
  prompts: ExtensionPromptMap;
  masked: Map<Record<string, unknown>, { value: unknown; scan: unknown }>;
}

let activeShield: ExtensionPromptShield | null = null;

function maskExtensionPrompts(shield: ExtensionPromptShield): void {
  for (const [key, entry] of Object.entries(shield.prompts)) {
    if (key === FLOATING_PROMPT_KEY || isAllowedPresetExtensionPromptKey(key)) continue;
    if (!entry || typeof entry !== 'object' || shield.masked.has(entry)) continue;
    shield.masked.set(entry, { value: entry.value, scan: entry.scan });
    entry.value = '';
    entry.scan = false;
  }
}

/**
 * 屏蔽主聊续写类 extension_prompts,返回幂等还原函数。
 *
 * 原地清空而非替换/删除对象:宿主(world-info.js)会直接读已知 key 的 `.value`,删对象会抛错;
 * 而柏宝绘用「换成副本 + 快照原对象」——原地改值与它交错时,无论谁先还原,最终留在表里的都是
 * 原对象且值已复原(换成副本的做法两家交错时会互相把对方的副本当原件)。
 *
 * 2_floating_prompt(作者注)单独处理:世界书会在组装期把作者注位条目拼进去并整体替换该对象,
 * 故缺失时补空占位、还原时无条件放回原对象。
 */
function shieldMainChatExtensionPrompts(prompts: ExtensionPromptMap | undefined): () => void {
  if (!prompts || typeof prompts !== 'object') return () => undefined;
  const floating = prompts[FLOATING_PROMPT_KEY];
  const floatingSaved =
    floating && typeof floating === 'object' ? { ref: floating, value: floating.value, scan: floating.scan } : null;
  if (floatingSaved) {
    floatingSaved.ref.value = '';
    floatingSaved.ref.scan = false;
  } else {
    prompts[FLOATING_PROMPT_KEY] = { value: '', position: 1, depth: 4, scan: false, role: 0 };
  }

  const shield: ExtensionPromptShield = { prompts, masked: new Map() };
  activeShield = shield;
  maskExtensionPrompts(shield);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (activeShield === shield) activeShield = null;
    for (const [entry, saved] of shield.masked) {
      // 期间被别人原地写了新值就不覆盖
      if (entry.value !== '') continue;
      entry.value = saved.value;
      entry.scan = saved.scan;
    }
    if (floatingSaved) {
      floatingSaved.ref.value = floatingSaved.value;
      floatingSaved.ref.scan = floatingSaved.scan;
      prompts[FLOATING_PROMPT_KEY] = floatingSaved.ref;
    } else {
      delete prompts[FLOATING_PROMPT_KEY];
    }
  };
}

/* ---- 组装期改写 {{lastUserMessage}} ---- */

/**
 * 大量预设在 chatHistory 之后用 {{lastUserMessage}} 重申「本轮最新输入」;不接管它就会读到
 * 主聊天的上一句玩家发言(如「继续」),把记忆整理请求劫持回续写。组装窗口内临时指向本任务说明。
 */
const LAST_USER_MESSAGE_OVERRIDE_TEXT =
  '执行上方的记忆整理任务（摘要/总结），直接输出 <thinking>...</thinking> + 唯一合法 JSON 对象（不要续写小说正文，忽略小说附加栏目）。';

type MacroHandler = (...args: unknown[]) => unknown;
interface MacroEntry {
  handler?: MacroHandler;
}

/** 本插件装过的包装 → 它包住的上一个 handler */
const bookMacroWrappers = new WeakMap<MacroHandler, MacroHandler>();
let pristineLastUserMessage: MacroHandler | null = null;
/** 上次等不到复原而放弃改写时看到的外来 handler;再遇到同一个就直接放弃,不重复干等 */
let skippedForeignMacro: MacroHandler | null = null;
let activeMacroWrapper: MacroHandler | null = null;

const MACRO_FOREIGN_WAIT_MS = 3000;
const MACRO_POLL_MS = 25;

function lastUserMessageEntry(ctx: ReturnType<typeof getContext>): MacroEntry | null {
  try {
    const entry = ctx?.macros?.registry?.getMacro?.('lastUserMessage') as MacroEntry | null | undefined;
    return entry && typeof entry.handler === 'function' ? entry : null;
  } catch {
    return null;
  }
}

/** 剥掉压在最上面的本插件旧包装(已失活的透传壳)。 */
function unwrapBookMacro(handler: MacroHandler): MacroHandler {
  let current = handler;
  for (let prev = bookMacroWrappers.get(current); prev; prev = bookMacroWrappers.get(current)) current = prev;
  return current;
}

function capturePristineLastUserMessage(ctx: ReturnType<typeof getContext>): void {
  if (pristineLastUserMessage) return;
  const handler = lastUserMessageEntry(ctx)?.handler;
  if (handler) pristineLastUserMessage = unwrapBookMacro(handler);
}

/**
 * 包一层而非直接替换:柏宝绘会在同一宏上做「保存原函数 → 替换 → 还原」,
 * 两家交错时谁的壳被压在下面都只是失活透传,不会把别人的改写永久留在宏上。
 * 当前 handler 是外来改写(多半是柏宝绘正在组装)时先等它还原;等不到就本次不改写,
 * 绝不把别人的临时壳当原函数包进来——否则还原时会把它永久固定在宏上。
 * 返回 null = 未改写,调用方改用标签兜底清理。
 */
async function overrideLastUserMessageMacro(
  ctx: ReturnType<typeof getContext>,
  text: string,
  signal: AbortSignal,
): Promise<(() => void) | null> {
  const entry = lastUserMessageEntry(ctx);
  if (!entry?.handler) return null;
  capturePristineLastUserMessage(ctx);
  let base = unwrapBookMacro(entry.handler);
  if (base !== pristineLastUserMessage) {
    if (base === skippedForeignMacro) return null;
    const deadline = Date.now() + MACRO_FOREIGN_WAIT_MS;
    while (base !== pristineLastUserMessage && Date.now() < deadline) {
      await sleep(MACRO_POLL_MS);
      if (signal.aborted) throw abortError();
      if (typeof entry.handler !== 'function') return null;
      base = unwrapBookMacro(entry.handler);
    }
    if (base !== pristineLastUserMessage) {
      skippedForeignMacro = base;
      console.warn('[柏宝书] {{lastUserMessage}} 正被其他插件改写,本次不接管,改用标签兜底清理');
      return null;
    }
  }
  skippedForeignMacro = null;

  const prev = base;
  const wrapper: MacroHandler = function (this: unknown, ...args: unknown[]) {
    return activeMacroWrapper === wrapper ? text : prev.apply(this, args);
  };
  bookMacroWrappers.set(wrapper, prev);
  activeMacroWrapper = wrapper;
  entry.handler = wrapper;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (activeMacroWrapper === wrapper) activeMacroWrapper = null;
    // 期间别人又包了一层时不拆它:本壳已失活只透传,下次改写时剥掉
    if (entry.handler === wrapper) entry.handler = prev;
  };
}

/**
 * 宏改写不可用(旧版 ST / 被其他插件占用)时的兜底:清空常见的主聊旧输入占位标签。
 */
function stripStalePresetUserInputTags(text: string): string {
  let out = text;
  if (/<user_input>/i.test(out)) {
    out = out.replace(/<user_input>[\s\S]*?<\/user_input>/gi, '<user_input>\n</user_input>');
  }
  if (/<inputs>/i.test(out)) {
    out = out.replace(/<inputs>[\s\S]*?<\/inputs>/gi, '<inputs>\n</inputs>');
  }
  if (/<writing_prompt>/i.test(out)) {
    out = out.replace(/<writing_prompt>[\s\S]*?<\/writing_prompt>/gi, '<writing_prompt>\n</writing_prompt>');
  }
  return out;
}

/**
 * 所选 ST 预设里保存的 reasoning_effort:'auto'/空 → ''(不发);'min' → 'minimal'(兼容接口通用词);其余原样。
 */
function readPresetReasoningEffort(
  helper: TavernHelperGenerateApi,
  selectedPreset: string,
  context: ReturnType<typeof getContext>,
): string {
  let raw = '';
  try {
    const presetEffort = helper.getPreset?.(selectedPreset)?.settings?.reasoning_effort;
    if (typeof presetEffort === 'string') raw = presetEffort.trim();
  } catch {
    // 旧版 TH 或预设读取失败时回退主界面当前预设设置
  }
  if (!raw && selectedPreset === 'in_use') {
    const fallback = context?.chatCompletionSettings?.reasoning_effort;
    if (typeof fallback === 'string') raw = fallback.trim();
  }
  if (!raw || raw.toLowerCase() === 'auto') return '';
  if (raw.toLowerCase() === 'min') return 'minimal';
  return raw;
}

export interface PresetRequestOptions extends SignalOptions {
  /** 指定 ST 预设名;undefined = 主界面当前预设 */
  presetName?: string;
  /** 指派副渠道时 API 走该渠道;否则跟随主界面 API */
  channel?: ApiChannel | null;
  /** 供世界书关键词扫描的剧情文本;组装后被替换掉,不进最终提示词 */
  worldInfoScanPrompts?: TextChatMsg[];
  /** 预设提示词定型(即将发出请求)时回调一次 */
  onAssembled?: () => void;
}

/**
 * 借 ST 当前/指定预设组装请求(经酒馆助手 generate),API 可跟随主界面,也可用 custom_api 走指派渠道。
 *
 * 对任意预设通用,只依赖所有预设共有的 chatHistory 骨架:
 * 1. 组装窗口内屏蔽主聊续写类注入、改写 {{lastUserMessage}};提示词一定型立即还原;
 * 2. user_input 只传请求标记,任务正文不经 USER_INPUT 正则与宏管线;
 * 3. chat_history 只放带扫描标记的剧情文本,供 TH 激活世界书关键词;
 * 4. CHAT_COMPLETION_PROMPT_READY 中把 chatHistory 槽位就地换成本插件的任务消息,
 *    预设前后段(破限、末尾卡 CoT 锁)原样保留;
 * 5. CHAT_COMPLETION_SETTINGS_READY 中清空 assistant_prefill,无 tools 时声明 tool_choice:'none'。
 */
export async function requestViaPreset(messages: TextChatMsg[], opts: PresetRequestOptions = {}): Promise<string> {
  const helper = getTavernHelperGenerate();
  if (!helper) {
    throw new ApiError('预设模式需要安装并启用「酒馆助手」,或在设置里切回独立组装');
  }
  const namedPreset = opts.presetName !== undefined;
  const selectedPreset = opts.presetName?.trim() || 'in_use';
  if (namedPreset && selectedPreset === 'in_use') throw new ApiError('请先在设置里选择要使用的 ST 预设');
  const channel = opts.channel ?? undefined;
  if (channel && (!channel.url || !channel.model)) {
    throw new ApiError('副 API 渠道未配置完整(缺 url 或 model)');
  }

  const context = getContext();
  const customApi: Record<string, unknown> = { max_tokens: channel?.maxTokens ?? MAIN_API_RESPONSE_LENGTH };
  if (channel) {
    const excludes = new Set((channel.excludeParams ?? []).map(value => value.trim()).filter(Boolean));
    // 渠道填了具体思考强度 → 用渠道值;渠道为 auto(空)→ 沿用所选预设里的(预设也 auto 则不发)
    const effectiveEffort =
      channel.reasoningEffort?.trim() || readPresetReasoningEffort(helper, selectedPreset, context);
    customApi.apiurl = normalizeUrl(channel.url);
    customApi.key = channel.key || '';
    customApi.source = effectiveEffort && !excludes.has('reasoning_effort') ? 'custom' : 'openai';
    if (!excludes.has('model')) customApi.model = channel.model;
    if (!excludes.has('temperature')) customApi.temperature = channel.temperature ?? 1;
    // TH 从预设构造请求;排除的标准参数必须显式 unset,只省略会继续沿用预设里的值
    for (const key of ['temperature', 'max_tokens', 'frequency_penalty', 'presence_penalty', 'top_p', 'top_k']) {
      if (excludes.has(key)) customApi[key] = 'unset';
    }
    if (customApi.source === 'custom') {
      if (effectiveEffort && !excludes.has('reasoning_effort')) {
        customApi.custom_include_body = { reasoning_effort: effectiveEffort };
      }
      if (excludes.size) customApi.custom_exclude_body = [...excludes];
    }
  }

  const generationId = `bbs-summary-${randomId()}`;
  // 纯文本令牌而非 HTML 注释:部分预设/用户正则会清掉 <!-- -->;扫描标记兼作认领锚点,
  // 即便 user_input 被正则整段改写也能精确命中本次请求
  const requestMarker = `[BBS_REQ:${generationId}]`;
  const wiScanMarker = `[BBS_WI:${generationId}]`;
  const wiScanEndMarker = `[BBS_WI_END:${generationId}]`;
  const markers = [requestMarker, wiScanMarker, wiScanEndMarker];
  const tailMessages = normalizePresetTailMessages(messages);
  // 有指派渠道时严格遵从渠道的流式开关;跟随主 API 时沿用当前预设的 stream_openai
  const shouldStream = channel
    ? Boolean(channel.stream)
    : Boolean(context?.chatCompletionSettings?.stream_openai);

  // 世界书扫描消息不经过 USER_INPUT 正则;没有扫描文本也放一条空占位,保证任何正则配置下都能认领
  const nonEmptyScanPrompts = (opts.worldInfoScanPrompts ?? []).filter(item => item.content.trim().length > 0);
  const scanPrompts: TextChatMsg[] = nonEmptyScanPrompts.length
    ? nonEmptyScanPrompts.map((item): TextChatMsg =>
        item.role === 'assistant'
          ? { role: 'assistant', content: `${wiScanMarker}\n${item.content}\n${wiScanEndMarker}` }
          : { role: item.role, content: `${wiScanMarker}\n${item.content}\n${wiScanEndMarker}` },
      )
    : [{ role: 'assistant', content: `${wiScanMarker}${wiScanEndMarker}` }];

  type RemovableEventSource = NonNullable<typeof context>['eventSource'] & {
    removeListener?: (event: string, handler: (...args: any[]) => void) => void;
  };
  const eventSource = context?.eventSource as RemovableEventSource | undefined;
  const generationAfterCommandsEvent =
    context?.eventTypes.GENERATION_AFTER_COMMANDS ?? 'generation_after_commands';
  const promptReadyEvent = context?.eventTypes.CHAT_COMPLETION_PROMPT_READY ?? 'chat_completion_prompt_ready';
  const afterDataEvent = context?.eventTypes.GENERATE_AFTER_DATA ?? 'generate_after_data';
  const settingsReadyEvent = context?.eventTypes.CHAT_COMPLETION_SETTINGS_READY ?? 'chat_completion_settings_ready';

  // 超时只给指派渠道(与独立模式同口径);跟随主 API 与 generateRaw 一样不设
  const ctrl = new AbortController();
  let timedOut = false;
  const timeoutSec = validTimeoutSec(channel?.timeoutSec);
  const onExternalAbort = () => ctrl.abort();
  if (opts.signal?.aborted) throw abortError();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let releaseAssembly: (() => void) | null = null;
  let releaseShield: (() => void) | null = null;
  let releaseMacro: (() => void) | null = null;
  let macroOverridden = false;
  const restoreAssemblyGuards = () => {
    releaseShield?.();
    releaseShield = null;
    releaseMacro?.();
    releaseMacro = null;
    releaseAssembly?.();
    releaseAssembly = null;
  };
  let assembled = false;
  const markAssembled = () => {
    restoreAssemblyGuards();
    if (assembled) return;
    assembled = true;
    try {
      opts.onAssembled?.();
    } catch (e) {
      console.warn('[柏宝书] onAssembled 回调异常(已忽略)', e);
    }
  };

  const onGenerationAfterCommands = () => {
    // 有插件会在这个时点现场往 extension_prompts 注入一次性锚点;屏蔽期内补屏蔽新落入的项
    if (activeShield) maskExtensionPrompts(activeShield);
  };
  let promptRearranged = false;
  const onPromptReady = (eventData: unknown) => {
    if (
      rearrangePresetPromptInPlace(eventData, requestMarker, wiScanMarker, wiScanEndMarker, tailMessages, !macroOverridden)
    ) {
      promptRearranged = true;
      markAssembled();
    }
  };
  const onGenerateData = (data: unknown) => {
    // 兜底:宿主没发 chat_completion_prompt_ready 就直接到 generate_after_data 时,在此补做重排
    if (!promptRearranged && data && typeof data === 'object') {
      const promptList = (data as { prompt?: unknown }).prompt;
      if (Array.isArray(promptList)) {
        promptRearranged = rearrangePresetPromptInPlace(
          { chat: promptList, dryRun: false },
          requestMarker,
          wiScanMarker,
          wiScanEndMarker,
          tailMessages,
          !macroOverridden,
        );
      }
    }
    if (payloadHasMarkers(data, markers)) markAssembled();
  };
  const onSettingsReady = (generateData: unknown) => {
    if (!generateData || typeof generateData !== 'object') return;
    const data = generateData as Record<string, unknown>;
    if (!payloadHasMarkers({ messages: data.messages }, markers)) return;
    markAssembled();
    // 清空预设自带的起笔预填(如 "<blend>"),否则模型起手就被锁死在续写小说
    if (typeof data.assistant_prefill === 'string' && data.assistant_prefill.length > 0) {
      data.assistant_prefill = '';
    }
    // 与独立模式 buildRequestBody 同口径:无 tools 时声明 tool_choice:'none',防第三方 fetch 拦截器劫持
    const hasTools = Array.isArray(data.tools) && data.tools.length > 0;
    if (!hasTools && data.tool_choice === undefined) {
      data.tool_choice = 'none';
    }
  };

  let listening = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    releaseAssembly = await acquirePresetAssembly(ctrl.signal);
    if (channel) {
      timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, Math.max(1000, timeoutSec * 1000));
    }
    releaseMacro = await overrideLastUserMessageMacro(context, LAST_USER_MESSAGE_OVERRIDE_TEXT, ctrl.signal);
    macroOverridden = releaseMacro !== null;
    if (ctrl.signal.aborted) throw abortError();
    releaseShield = shieldMainChatExtensionPrompts(context?.extensionPrompts);
    eventSource?.on(generationAfterCommandsEvent, onGenerationAfterCommands);
    eventSource?.on(promptReadyEvent, onPromptReady);
    eventSource?.on(afterDataEvent, onGenerateData);
    eventSource?.on(settingsReadyEvent, onSettingsReady);
    listening = true;
    registerRawApiCapture(generationId, markers, markAssembled);

    const generation = helper.generate({
      generation_id: generationId,
      preset_name: selectedPreset,
      user_input: requestMarker,
      should_stream: shouldStream,
      should_silence: true,
      // 推理模型可能把最终 JSON 全放在 reasoning,必须取回
      should_return_reasoning: true,
      overrides: {
        // 屏蔽主聊作者注,防止剧情走向指令误导记忆整理
        chat_history: { prompts: scanPrompts, author_note: '' },
      },
      custom_api: customApi,
    });
    // 中止/超时后 TH 可能晚些才 reject,吞掉以免未处理拒绝
    generation.catch(() => undefined);
    const aborted = new Promise<never>((_, reject) => {
      const onAbort = () => {
        helper.stopGenerationById?.(generationId);
        reject(timedOut ? new ApiError(`预设请求超时(>${timeoutSec}秒)`) : abortError());
      };
      if (ctrl.signal.aborted) onAbort();
      else ctrl.signal.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(() => undefined);
    const result = await Promise.race([generation, aborted]);
    const rawApiResult = await readRawApiResponse(generationId);
    if (ctrl.signal.aborted) throw timedOut ? new ApiError(`预设请求超时(>${timeoutSec}秒)`) : abortError();
    // 正文优先,空才回退 reasoning;部分中转站忽略 stream:true 回非流式 JSON,TH 读空时从克隆的原始响应兜底
    const content = extractPresetResultContent(result) || extractPresetRawApiFallback(rawApiResult);
    if (!content) {
      console.warn('[柏宝书] 预设请求的正文与 reasoning 均为空', result, rawApiResult);
      const upstream = rawApiErrorMessage(rawApiResult);
      throw new ApiError(upstream ? `预设请求失败: ${upstream}` : '预设请求返回空内容');
    }
    return content;
  } finally {
    if (timer) clearTimeout(timer);
    restoreAssemblyGuards();
    unregisterRawApiCapture(generationId);
    opts.signal?.removeEventListener('abort', onExternalAbort);
    if (listening) {
      if (eventSource?.off) {
        eventSource.off(generationAfterCommandsEvent, onGenerationAfterCommands);
        eventSource.off(promptReadyEvent, onPromptReady);
        eventSource.off(afterDataEvent, onGenerateData);
        eventSource.off(settingsReadyEvent, onSettingsReady);
      } else {
        eventSource?.removeListener?.(generationAfterCommandsEvent, onGenerationAfterCommands);
        eventSource?.removeListener?.(promptReadyEvent, onPromptReady);
        eventSource?.removeListener?.(afterDataEvent, onGenerateData);
        eventSource?.removeListener?.(settingsReadyEvent, onSettingsReady);
      }
    }
  }
}

/** 任务消息原样分段保留(不拼成一条巨型 system);空内容消息部分接口会拒收,剔除。 */
function normalizePresetTailMessages(messages: TextChatMsg[]): TextChatMsg[] {
  const nonEmpty = messages.filter(msg => msg.content.trim().length > 0);
  if (nonEmpty.length === 0) return [{ role: 'user', content: '' }];
  return nonEmpty.map((msg): TextChatMsg =>
    msg.role === 'assistant'
      ? { role: 'assistant', content: msg.content }
      : { role: msg.role, content: msg.content },
  );
}

/**
 * 预设在 chatHistory 之后还有后置条目(文风/栏位/破限)时,紧贴交付点补一句格式提醒,
 * 防止长后置文风条目把模型拉回写小说。
 */
const PRESET_FORMAT_REMINDER =
  '[Format Reminder] Follow the memory-summary task placed in the chatHistory slot above: do NOT continue the story, roleplay, or output novel widgets/status bars; output only `<thinking>...</thinking>` immediately followed by the single valid JSON object (no markdown fences).';

function stripWiScanBlocks(text: string, startMarker: string, endMarker: string): string {
  if (!text.includes(startMarker)) return text;
  let out = text;
  for (;;) {
    const start = out.indexOf(startMarker);
    if (start === -1) break;
    const end = out.indexOf(endMarker, start + startMarker.length);
    if (end === -1) {
      out = out.slice(0, start) + out.slice(start + startMarker.length);
      break;
    }
    out = out.slice(0, start) + out.slice(end + endMarker.length);
  }
  return out;
}

/**
 * 在 CHAT_COMPLETION_PROMPT_READY(同步事件)中按 chatHistory 槽位就地替换:
 * 1. 只认领含本次标记的消息数组,不碰主聊天或其他并发请求;
 * 2. 槽位(占位 user_input + 世界书扫描消息;含「压缩系统消息」把扫描块并进 system 的情况)
 *    换成本插件的任务消息;
 * 3. 槽位前后的预设条目保持原顺序、原角色,不按关键词猜词搬家;
 * 4. 槽位后还有条目时补格式提醒;末尾连续的短 user/assistant 条目(≤600 字,通常是卡 CoT 锁)
 *    保持在最末,提醒放在它们紧前面。
 */
function rearrangePresetPromptInPlace(
  eventData: unknown,
  requestMarker: string,
  wiScanMarker: string,
  wiScanEndMarker: string,
  tailMessages: TextChatMsg[],
  fallbackStripStaleUserInput = false,
): boolean {
  if (!eventData || typeof eventData !== 'object') return false;
  const record = eventData as { chat?: unknown; dryRun?: unknown };
  if (record.dryRun === true || !Array.isArray(record.chat)) return false;
  const chat = record.chat as Array<Record<string, unknown>>;
  const hasRequestMarker = chat.some(item => textOf(item?.content).includes(requestMarker));
  const lastWiIndex = chat.reduce(
    (found, item, index) => (textOf(item?.content).includes(wiScanMarker) ? index : found),
    -1,
  );
  if (!hasRequestMarker && lastWiIndex === -1) return false;

  // USER_INPUT 正则把占位 user_input 整段改写(标记消失)时,TH 总把它紧接在 chat_history 之后;
  // 顺手把这条被改写的占位一并认领
  let replacedUserPlaceholderIndex = -1;
  if (!hasRequestMarker && lastWiIndex !== -1) {
    for (let i = lastWiIndex + 1; i < chat.length; i++) {
      const candidate = chat[i];
      if (!candidate || typeof candidate !== 'object') continue;
      if (candidate.role === 'user') {
        replacedUserPlaceholderIndex = i;
        break;
      }
      if (candidate.role !== 'system') break;
    }
  }

  const clean = (text: string) =>
    fallbackStripStaleUserInput
      ? stripStalePresetUserInputTags(stripPresetMarkerText(text, requestMarker))
      : stripPresetMarkerText(text, requestMarker);

  const beforeSlot: Array<Record<string, unknown>> = [];
  const afterSlot: Array<Record<string, unknown>> = [];
  let slotReached = false;

  for (let i = 0; i < chat.length; i++) {
    const item = chat[i];
    if (!item || typeof item !== 'object') continue;
    const raw = textOf(item.content);
    const hasReq = raw.includes(requestMarker);
    const hasWi = raw.includes(wiScanMarker);

    if (hasReq || hasWi || i === replacedUserPlaceholderIndex) {
      slotReached = true;
      // 「压缩系统消息」把扫描块并进了 system 时,按起止标记切出前后两半保留
      if (item.role === 'system' && hasWi) {
        const startIdx = raw.indexOf(wiScanMarker);
        const lastEndIdx = raw.lastIndexOf(wiScanEndMarker);
        const beforePart = raw.slice(0, startIdx);
        const afterPart = lastEndIdx !== -1 ? raw.slice(lastEndIdx + wiScanEndMarker.length) : '';
        const cleanedBefore = clean(beforePart).trim();
        const cleanedAfter = clean(stripWiScanBlocks(afterPart, wiScanMarker, wiScanEndMarker)).trim();
        if (cleanedBefore) beforeSlot.push({ ...item, content: cleanedBefore });
        if (cleanedAfter) afterSlot.push({ ...item, content: cleanedAfter });
      }
      continue;
    }

    let processed = item;
    if (fallbackStripStaleUserInput && typeof item.content === 'string') {
      const cleaned = stripStalePresetUserInputTags(raw);
      if (cleaned !== raw) processed = { ...item, content: cleaned };
    }
    if (slotReached) afterSlot.push(processed);
    else beforeSlot.push(processed);
  }

  const slotMessages: Array<Record<string, unknown>> = tailMessages.map(msg => ({
    role: msg.role,
    content: msg.content,
  }));

  let finalAfterSlot = afterSlot;
  if (afterSlot.length > 0) {
    let lockStart = afterSlot.length;
    while (lockStart > 0) {
      const candidate = afterSlot[lockStart - 1];
      const role = candidate.role;
      const len = textOf(candidate.content).trim().length;
      if ((role === 'user' || role === 'assistant') && len > 0 && len <= 600) {
        lockStart -= 1;
      } else {
        break;
      }
    }
    const reminderRole = lockStart < afterSlot.length ? 'system' : 'user';
    finalAfterSlot = [
      ...afterSlot.slice(0, lockStart),
      { role: reminderRole, content: PRESET_FORMAT_REMINDER },
      ...afterSlot.slice(lockStart),
    ];
  }

  const nextChat = [...beforeSlot, ...slotMessages, ...finalAfterSlot];
  // 标记挂在最后一条上,供 generate_after_data / settings_ready / fetch 认领与剥离
  if (nextChat.length > 0) {
    const last = nextChat[nextChat.length - 1];
    nextChat[nextChat.length - 1] = {
      ...last,
      content: `${requestMarker}\n${textOf(last.content)}`,
    };
  }
  chat.splice(0, chat.length, ...nextChat);
  return true;
}

/** 事件载荷(prompt 字符串/消息数组,或 messages)里是否含本次请求的标记。 */
function payloadHasMarkers(data: unknown, markers: string[]): boolean {
  if (!data || typeof data !== 'object') return false;
  const record = data as { prompt?: unknown; messages?: unknown };
  const hit = (text: string) => markers.some(marker => text.includes(marker));
  for (const list of [record.prompt, record.messages]) {
    if (typeof list === 'string') {
      if (hit(list)) return true;
    } else if (Array.isArray(list)) {
      if (list.some(item => hit(textOf((item as { content?: unknown } | null)?.content)))) return true;
    }
  }
  return false;
}

/** TH 在 should_return_reasoning=true 时返回 {content, reasoning?};纯字符串结果也兼容。 */
function extractPresetResultContent(result: unknown): string {
  if (typeof result === 'string') return result.trim();
  if (!result || typeof result !== 'object') return '';
  const data = result as { content?: unknown; reasoning?: unknown };
  return textOf(data.content).trim() || textOf(data.reasoning).trim();
}

/**
 * 从克隆的原始非流式上游 JSON 兜底取正文(content 空时回退 reasoning)。
 * 刻意跳过 SSE 汇总对象(stream === true):真流式被截断只剩半段时仍应按空回复失败。
 */
function extractPresetRawApiFallback(rawApiResult: unknown): string {
  if (!rawApiResult || typeof rawApiResult !== 'object') return '';
  const data = rawApiResult as any;
  if (data.stream === true || data.error) return '';
  const msg = data?.choices?.[0]?.message;
  const content = textOf(msg?.content) || textOf(data?.choices?.[0]?.text) || textOf(data?.content);
  if (content.trim()) return content.trim();
  return (textOf(msg?.reasoning) || textOf(msg?.reasoning_content) || textOf(msg?.thinking)).trim();
}

/** 原始响应里的上游错误信息(给空回复报错补上原因)。 */
function rawApiErrorMessage(rawApiResult: unknown): string {
  if (!rawApiResult || typeof rawApiResult !== 'object') return '';
  const record = rawApiResult as { error?: unknown; errors?: unknown[] };
  const err = record.error ?? record.errors?.[0];
  if (!err) return '';
  if (typeof err === 'string') return err.slice(0, 300);
  const message = (err as { message?: unknown }).message;
  if (typeof message === 'string') return message.slice(0, 300);
  try {
    return JSON.stringify(err).slice(0, 300);
  } catch {
    return '';
  }
}

/** 连通性测试:发一条极短请求 */
export async function testChannel(channel: ApiChannel): Promise<{ ok: boolean; message: string }> {
  const primaryUrl = normalizeUrl(channel.url);
  try {
    const reply = await requestCompletionAtUrl(
      channel,
      [{ role: 'user', content: '回复"ok"两个字符即可。' }],
      primaryUrl,
    );
    const changed = channel.url.trim().replace(/\/+$/, '') !== primaryUrl;
    if (changed) channel.url = primaryUrl;
    return {
      ok: true,
      message: `连通正常${changed ? `,已采用:${primaryUrl}` : ''},返回:${reply.slice(0, 40)}`,
    };
  } catch (e) {
    if (!(e instanceof ApiError) || (e.status !== 404 && e.status !== 405)) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }

    const fallbackUrl = alternateUrl(primaryUrl);
    if (!fallbackUrl || fallbackUrl === primaryUrl) {
      return { ok: false, message: e.message };
    }
    try {
      const reply = await requestCompletionAtUrl(
        channel,
        [{ role: 'user', content: '回复"ok"两个字符即可。' }],
        fallbackUrl,
      );
      channel.url = fallbackUrl;
      return {
        ok: true,
        message: `连通正常,已自动改用:${fallbackUrl},返回:${reply.slice(0, 40)}`,
      };
    } catch {
      // 备用地址也失败时保留首个错误,避免把模型名等真实问题掩盖成路径错误。
      return { ok: false, message: e.message };
    }
  }
}

const STATUS_URL = '/api/backends/chat-completions/status';

/**
 * 拉取渠道可用的模型列表(走 ST 的 /status 代理,标准 /v1/models)。
 * 只需 url + key,不需要先填 model。
 */
export async function fetchModels(
  channel: Pick<ApiChannel, 'url' | 'key'> & Partial<Pick<ApiChannel, 'timeoutSec'>>,
): Promise<string[]> {
  const ctx = getContext();
  if (!ctx) throw new ApiError('SillyTavern 上下文不可用');
  if (!channel.url) throw new ApiError('请先填写 API 地址');

  const body = {
    chat_completion_source: 'openai',
    reverse_proxy: normalizeUrl(channel.url),
    proxy_password: channel.key || '',
  };

  const timeoutSec = validTimeoutSec(channel.timeoutSec);
  return withTimeout(timeoutSec, undefined, '拉取模型', async signal => {
    const resp = await fetch(STATUS_URL, {
      method: 'POST',
      headers: ctx.getRequestHeaders(),
      body: JSON.stringify(body),
      signal,
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new ApiError(`拉取模型失败 (${resp.status}): ${text.slice(0, 200)}`);
    }

    const data = await resp.json();
    if (data?.error && !Array.isArray(data?.data)) {
      throw new ApiError(data?.message || '拉取模型失败');
    }

    const list: unknown = data?.data ?? data?.models ?? [];
    if (!Array.isArray(list)) return [];
    return list
      .map((m: any) => (typeof m === 'string' ? m : m?.id))
      .filter((x: unknown): x is string => typeof x === 'string' && x.length > 0)
      .sort();
  });
}
