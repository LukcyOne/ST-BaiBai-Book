import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiChannel } from '@/api/settings';
import * as context from '@/st/context';
import type { STContext } from '@/st/context';
import { RESUMMARY_THINKING_CHECKLIST } from '@/memory/prompts';
import {
  ApiError,
  buildRequestBody,
  endpointCapabilityKey,
  extractEnvelopeError,
  isAmbiguousProxyProtocolError,
  isCapabilityUnsupported,
  isProtocolUnsupportedError,
  markCapabilityUnsupported,
  requestCompletion,
  requestCompletionResult,
  resetCapabilityCache,
  upstreamErrorMessage,
  type ToolDefinition,
} from './client';

const channel: ApiChannel = {
  id: 'ch1',
  name: '测试渠道',
  url: 'https://api.example.com',
  key: 'k',
  model: 'm',
  temperature: 1,
  maxTokens: 1024,
  timeoutSec: 60,
  stream: false,
  excludeParams: [],
  reasoningEffort: '',
};

const sampleTool: ToolDefinition = {
  type: 'function',
  function: {
    name: 'record_summary',
    description: 'Record floor summary',
    parameters: {
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
      additionalProperties: false,
    },
  },
};

describe('buildRequestBody:思考强度与两条源分支', () => {
  const msgs = [{ role: 'user' as const, content: 'hi' }];
  const build = (over: Partial<ApiChannel> = {}) =>
    buildRequestBody({ ...channel, ...over }, msgs, 'https://api.example.com/v1', false);

  it('未设思考强度 → 走 openai 源(除新增的 tool_choice 外,请求体与加功能前一致)', () => {
    expect(build()).toEqual({
      chat_completion_source: 'openai',
      reverse_proxy: 'https://api.example.com/v1',
      proxy_password: 'k',
      model: 'm',
      messages: msgs,
      temperature: 1,
      max_tokens: 1024,
      stream: false,
      tool_choice: 'none',
      presence_penalty: 0,
      frequency_penalty: 0,
    });
  });

  it('两条源分支都带 tool_choice:none(给防截断类 fetch 拦截器的放行握手)', () => {
    // Dramatron 等拦截器看到调用方自带 tool_choice 就不注入合成工具;
    // 若用户真想让第三方改写,可用 excludeParams 删掉它。
    expect(build().tool_choice).toBe('none');
    expect(build({ reasoningEffort: 'high' }).tool_choice).toBe('none');
    expect(build({ excludeParams: ['tool_choice'] }).tool_choice).toBeUndefined();
  });

  it('设了思考强度 → 切 custom 源,并经 custom_include_body 透传', () => {
    const body = build({ reasoningEffort: 'high' });
    expect(body.chat_completion_source).toBe('custom');
    expect(body.custom_url).toBe('https://api.example.com/v1');
    // 顶层不发 reasoning_effort:openai/custom 源都卡模型名白名单,
    // 模型名恰好命中时会覆盖掉我们真正想发的值
    expect(body.reasoning_effort).toBeUndefined();
    expect(JSON.parse(body.custom_include_body as string)).toEqual({ reasoning_effort: 'high' });
  });

  it('custom 源必须靠 header 带 key:proxy_password 在该源下不被读取', () => {
    const body = build({ reasoningEffort: 'high' });
    expect(body.proxy_password).toBeUndefined();
    expect(JSON.parse(body.custom_include_headers as string)).toEqual({
      Authorization: 'Bearer k',
    });
  });

  it('key 含 YAML 元字符时仍能安全注入(靠 JSON.stringify 转义)', () => {
    // 手拼 YAML 会在这类 key 上解析失败;而 ST 的 mergeObjectWithYaml 是静默忽略,
    // header 注入失败 → 退回读 ST 自己的 Custom 密钥 → 可能把别家的 key 发到本端点。
    const nasty = 'sk-a:b#c{d}e*f "g"';
    const body = build({ reasoningEffort: 'high', key: nasty });
    expect(JSON.parse(body.custom_include_headers as string).Authorization).toBe(`Bearer ${nasty}`);
  });

  it('空白字符串视同未设(不误切 custom 源)', () => {
    expect(build({ reasoningEffort: '   ' }).chat_completion_source).toBe('openai');
  });

  it('取值不做白名单:非常规值原样透传', () => {
    const body = build({ reasoningEffort: '我自己的档位' });
    expect(JSON.parse(body.custom_include_body as string).reasoning_effort).toBe('我自己的档位');
  });

  it('excludeParams 在两条分支下都照常生效', () => {
    expect(build({ excludeParams: ['temperature'] }).temperature).toBeUndefined();
    expect(
      build({ excludeParams: ['temperature'], reasoningEffort: 'high' }).temperature,
    ).toBeUndefined();
  });
});

describe('buildRequestBody:tools 与 response_format 透传', () => {
  const msgs = [{ role: 'user' as const, content: 'summarize' }];

  it('带 tools 时切 custom 源,顶层 tool_choice 与 custom_include_body 保持一致', () => {
    const body = buildRequestBody(channel, msgs, 'https://api.example.com/v1', false, {
      tools: [sampleTool],
      toolChoice: 'required',
      parallelToolCalls: true,
    });
    expect(body.chat_completion_source).toBe('custom');
    expect(body.custom_url).toBe('https://api.example.com/v1');
    expect(body.tool_choice).toBe('required');
    expect(JSON.parse(body.custom_include_body as string)).toEqual({
      tools: [sampleTool],
      tool_choice: 'required',
      parallel_tool_calls: true,
    });
  });

  it('带 response_format(json_schema / json_object) 时走 custom 源并保持 tool_choice:none', () => {
    const schemaFmt = {
      type: 'json_schema' as const,
      json_schema: {
        name: 'bbs_resummary',
        strict: true,
        schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false },
      },
    };
    const b1 = buildRequestBody(channel, msgs, 'https://api.example.com/v1', false, { responseFormat: schemaFmt });
    expect(b1.chat_completion_source).toBe('custom');
    expect(b1.tool_choice).toBe('none');
    expect(JSON.parse(b1.custom_include_body as string)).toEqual({ response_format: schemaFmt });

    const b2 = buildRequestBody(channel, msgs, 'https://api.example.com/v1', false, {
      responseFormat: { type: 'json_object' },
    });
    expect(b2.chat_completion_source).toBe('custom');
    expect(b2.tool_choice).toBe('none');
    expect(JSON.parse(b2.custom_include_body as string)).toEqual({ response_format: { type: 'json_object' } });
  });

  it('reasoningEffort 与 tools 同时启用时一并写进 custom_include_body', () => {
    const body = buildRequestBody(
      { ...channel, reasoningEffort: 'medium' },
      msgs,
      'https://api.example.com/v1',
      false,
      { tools: [sampleTool], parallelToolCalls: true },
    );
    expect(body.tool_choice).toBe('auto');
    expect(JSON.parse(body.custom_include_body as string)).toEqual({
      reasoning_effort: 'medium',
      tools: [sampleTool],
      tool_choice: 'auto',
      parallel_tool_calls: true,
    });
  });

  it('excludeParams 同时剔除顶层字段与 custom_include_body 内的字段', () => {
    const body = buildRequestBody(
      { ...channel, excludeParams: ['parallel_tool_calls', 'presence_penalty'] },
      msgs,
      'https://api.example.com/v1',
      false,
      { tools: [sampleTool], parallelToolCalls: true },
    );
    expect(body.presence_penalty).toBeUndefined();
    expect(JSON.parse(body.custom_include_body as string)).toEqual({
      tools: [sampleTool],
      tool_choice: 'auto',
    });
  });

  it('空 tools 且无 responseFormat 时维持 openai 源', () => {
    const body = buildRequestBody(channel, msgs, 'https://api.example.com/v1', false, { tools: [] });
    expect(body.chat_completion_source).toBe('openai');
    expect(body.tool_choice).toBe('none');
  });
});

describe('visible compression audit transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([false, true] as const)('keeps the checklist and raw audit (stream=%s)', async stream => {
    vi.spyOn(context, 'getContext').mockReturnValue({
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    } as unknown as STContext);
    const raw = '<thinking>F1 | verified</thinking>{"summary":"Verified facts."}';
    const response = stream
      ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: raw } }] })}\n\ndata: [DONE]\n\n`)
      : Response.json({ choices: [{ message: { content: raw } }] });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);
    const messages = [
      { role: 'system' as const, content: 'Task schema and compression rules.' },
      { role: 'user' as const, content: 'Compress the supplied summaries.' },
      { role: 'system' as const, content: RESUMMARY_THINKING_CHECKLIST },
    ];

    expect(await requestCompletion({ ...channel, stream }, messages)).toBe(raw);
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    // 已取消预填充:请求体逐字保留传入消息,不再裁掉尾 assistant
    expect(body.messages).toEqual(messages);
    expect(body.messages[0]).toEqual(messages[0]);
    expect(body.messages).toContainEqual({ role: 'system', content: RESUMMARY_THINKING_CHECKLIST });
    expect(messages).toHaveLength(3);
  });
});

describe('requestCompletionResult:tool_calls 解析(非流式与 SSE 流式)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mockStContext() {
    vi.spyOn(context, 'getContext').mockReturnValue({
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    } as unknown as STContext);
  }

  it('非流式:content 为 null 但有 tool_calls 时正常返回,缺失 id 自动补稳定编号', async () => {
    mockStContext();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [
                  { type: 'function', function: { name: 'record_summary', arguments: '{"summary":"进入档案室"}' } },
                  { id: 'call_items', type: 'function', function: { name: 'update_items', arguments: { add: [{ name: '钥匙', qty: 1 }] } } },
                ],
              },
            },
          ],
        }),
      ),
    );

    const res = await requestCompletionResult(channel, [{ role: 'user', content: 'hi' }], {
      protocol: { tools: [sampleTool] },
    });
    expect(res).toEqual({
      content: '',
      finishReason: 'tool_calls',
      toolCalls: [
        { id: 'call_0', type: 'function', function: { name: 'record_summary', arguments: '{"summary":"进入档案室"}' } },
        { id: 'call_items', type: 'function', function: { name: 'update_items', arguments: '{"add":[{"name":"钥匙","qty":1}]}' } },
      ],
    });
  });

  it('非流式:content 与 tool_calls 都为空时仍抛 ApiError', async () => {
    mockStContext();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({ choices: [{ message: { content: null, tool_calls: [] } }] }),
      ),
    );

    await expect(requestCompletionResult(channel, [{ role: 'user', content: 'hi' }])).rejects.toThrow(
      '副 API 返回空内容',
    );
  });

  it('流式 SSE:同流拼接 <thinking> 正文与 2 个并行 delta.tool_calls 分片', async () => {
    mockStContext();
    const chunks = [
      { choices: [{ delta: { content: '<thinking>核对' } }] },
      { choices: [{ delta: { content: '物品</thinking>' } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'tc_a', type: 'function', function: { name: 'record_summary', arguments: '{"summary":' } },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 1, id: 'tc_b', type: 'function', function: { name: 'update_items', arguments: '{"add":[' } },
                { index: 0, function: { arguments: '"拿到黄铜钥匙"}' } },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            finish_reason: 'tool_calls',
            delta: {
              tool_calls: [
                { index: 1, function: { arguments: '{"name":"黄铜钥匙","qty":1}]}' } },
              ],
            },
          },
        ],
      },
    ];
    const sse = chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(sse)));

    const res = await requestCompletionResult(
      { ...channel, stream: true },
      [{ role: 'user', content: 'hi' }],
      { protocol: { tools: [sampleTool], parallelToolCalls: true } },
    );
    expect(res).toEqual({
      content: '<thinking>核对物品</thinking>',
      finishReason: 'tool_calls',
      toolCalls: [
        { id: 'tc_a', type: 'function', function: { name: 'record_summary', arguments: '{"summary":"拿到黄铜钥匙"}' } },
        { id: 'tc_b', type: 'function', function: { name: 'update_items', arguments: '{"add":[{"name":"黄铜钥匙","qty":1}]}' } },
      ],
    });
  });

  it('流式 SSE:末块通过 message.tool_calls 返回时也能兜底提取', async () => {
    mockStContext();
    const sse =
      `data: ${JSON.stringify({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [{ id: 'tc_final', type: 'function', function: { name: 'record_summary', arguments: '{"summary":"ok"}' } }],
            },
          },
        ],
      })}\n\ndata: [DONE]\n\n`;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(sse)));

    const res = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(res.content).toBe('');
    expect(res.toolCalls).toEqual([
      { id: 'tc_final', type: 'function', function: { name: 'record_summary', arguments: '{"summary":"ok"}' } },
    ]);
  });
});

describe('端点协议能力缓存与错误识别', () => {
  afterEach(() => {
    resetCapabilityCache();
  });

  it('识别 400/422/501 及 ST 代理 200 包装的协议不支持报错', () => {
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (400): tools is not supported for this model', 400), 'tools'),
    ).toBe(true);
    expect(
      isProtocolUnsupportedError(
        new ApiError('副 API 请求失败 (422): {"detail":[{"type":"extra_forbidden","loc":["body","parallel_tool_calls"]}]}', 422),
        'tools',
      ),
    ).toBe(true);
    expect(
      isProtocolUnsupportedError(
        new ApiError('副 API 请求失败 (400): response_format type json_schema is not supported', 400),
        'jsonSchema',
      ),
    ).toBe(true);
    expect(
      isProtocolUnsupportedError(
        new ApiError('This model does not support response_format json_object'),
        'jsonObject',
      ),
    ).toBe(true);
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (400): Unsupported parameter', 400), 'tools'),
    ).toBe(true);
  });

  it('绝不将 401/403/429/5xx/超时/中止/无关参数报错误判为协议不支持', () => {
    expect(isProtocolUnsupportedError(new ApiError('副 API 请求失败 (401): Invalid API key', 401), 'tools')).toBe(false);
    expect(isProtocolUnsupportedError(new ApiError('副 API 请求失败 (403): Forbidden tools access', 403), 'tools')).toBe(false);
    expect(isProtocolUnsupportedError(new ApiError('副 API 请求失败 (429): Rate limit exceeded', 429), 'jsonSchema')).toBe(false);
    expect(isProtocolUnsupportedError(new ApiError('副 API 请求失败 (500): tools handler crashed', 500), 'tools')).toBe(false);
    expect(isProtocolUnsupportedError(new ApiError('副 API 请求超时(>60秒)'), 'tools')).toBe(false);
    expect(isProtocolUnsupportedError(new DOMException('Aborted', 'AbortError'), 'jsonObject')).toBe(false);
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (400): Unsupported parameter: temperature', 400), 'tools'),
    ).toBe(false);
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (400): json_schema is not supported', 400), 'tools'),
    ).toBe(false);
  });

  it('能力缓存按规范化 url + model 隔离,并支持清空', () => {
    expect(endpointCapabilityKey('https://api.example.com/', ' gpt-4o ')).toBe(
      endpointCapabilityKey('https://api.example.com/v1/chat/completions', 'gpt-4o'),
    );
    expect(isCapabilityUnsupported('https://api.example.com', 'm1', 'tools')).toBe(false);
    markCapabilityUnsupported('https://api.example.com/v1', 'm1', 'tools');
    expect(isCapabilityUnsupported('https://api.example.com', ' m1 ', 'tools')).toBe(true);
    expect(isCapabilityUnsupported('https://api.example.com', 'm1', 'jsonObject')).toBe(false);
    expect(isCapabilityUnsupported('https://api.example.com', 'm2', 'tools')).toBe(false);
    resetCapabilityCache();
    expect(isCapabilityUnsupported('https://api.example.com', 'm1', 'tools')).toBe(false);
  });

  it('excludeParams 含 tools 时不残留孤立的 tool_choice 与 parallel_tool_calls', () => {
    const body = buildRequestBody(
      { ...channel, excludeParams: ['tools'] },
      [{ role: 'user', content: 'summarize' }],
      'https://api.example.com/v1',
      false,
      { tools: [sampleTool], toolChoice: 'auto', parallelToolCalls: true },
    );
    expect(body.chat_completion_source).toBe('openai');
    expect(body.custom_include_body).toBeUndefined();
    expect(body.tool_choice).toBe('none');
  });

  it('404 模型名含 tools 关键字或 400 拒绝 enable_thinking/鉴权失败 不误判为协议不支持;函数 schema 400 识别为 tools 不支持', () => {
    expect(
      isProtocolUnsupportedError(new ApiError("副 API 请求失败 (404): model 'my-tools-model' not found", 404), 'tools'),
    ).toBe(false);
    expect(
      isProtocolUnsupportedError(
        new ApiError('副 API 请求失败 (422): extra_forbidden field enable_thinking', 422),
        'jsonSchema',
      ),
    ).toBe(false);
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (400): Authentication failed: invalid token', 400), 'tools'),
    ).toBe(false);
    expect(
      isProtocolUnsupportedError(
        new ApiError("副 API 请求失败 (400): Invalid schema for function 'update_vars': missing type", 400),
        'tools',
      ),
    ).toBe(true);
  });
});

describe('requestCompletionResult:非标代理与流式边界回归', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mockStContext() {
    vi.spyOn(context, 'getContext').mockReturnValue({
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    } as unknown as STContext);
  }

  it('流式 SSE 省略 index 连续发 2 个工具(续片无 id 或重复 id)均正确归槽', async () => {
    mockStContext();
    const noIdContinuation = [
      { choices: [{ delta: { tool_calls: [{ id: 'call_1', function: { name: 'record_summary', arguments: '{"sum' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ function: { arguments: 'mary":"ok"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ id: 'call_2', function: { name: 'update_items', arguments: '{"add":[' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ function: { arguments: '{"name":"钥匙","qty":1}]}' } }] } }] },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(noIdContinuation.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'),
      ),
    );
    const r1 = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(r1.toolCalls).toEqual([
      { id: 'call_1', type: 'function', function: { name: 'record_summary', arguments: '{"summary":"ok"}' } },
      { id: 'call_2', type: 'function', function: { name: 'update_items', arguments: '{"add":[{"name":"钥匙","qty":1}]}' } },
    ]);

    const repeatedId = [
      { choices: [{ delta: { tool_calls: [{ id: 'call_1', function: { name: 'record_summary', arguments: '{"summary":"ok"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ id: 'call_2', function: { name: 'update_items', arguments: '{"add":[' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ id: 'call_2', function: { arguments: '{"name":"钥匙","qty":1}]}' } }] } }] },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(repeatedId.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'),
      ),
    );
    const r2 = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(r2.toolCalls).toEqual([
      { id: 'call_1', type: 'function', function: { name: 'record_summary', arguments: '{"summary":"ok"}' } },
      { id: 'call_2', type: 'function', function: { name: 'update_items', arguments: '{"add":[{"name":"钥匙","qty":1}]}' } },
    ]);
  });

  it('流式 SSE 代理对不同 id 复用 index:0 时拆成独立工具调用', async () => {
    mockStContext();
    const reusedIndex = [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'record_summary', arguments: '{"summary":"ok"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_2', function: { name: 'update_items', arguments: '{"add":[]}' } }] } }] },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(reusedIndex.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'),
      ),
    );
    const res = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(res.toolCalls).toEqual([
      { id: 'call_1', type: 'function', function: { name: 'record_summary', arguments: '{"summary":"ok"}' } },
      { id: 'call_2', type: 'function', function: { name: 'update_items', arguments: '{"add":[]}' } },
    ]);
  });

  it('流式 SSE 末块 delta.content 为空串且附带整段 message.content 时不重复拼接', async () => {
    mockStContext();
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: '{"summary":"hi"}' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: '' }, message: { content: '{"summary":"hi"}' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(sse)));
    const res = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(res.content).toBe('{"summary":"hi"}');
  });

  it('缺省或重复 tool_call.id 生成全局唯一编号不发生碰撞', async () => {
    mockStContext();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  { id: 'call_1', type: 'function', function: { name: 'record_summary', arguments: '{"summary":"ok"}' } },
                  { type: 'function', function: { name: 'update_items', arguments: '{"add":[]}' } },
                  { id: 'call_1', type: 'function', function: { name: 'update_plans', arguments: '{}' } },
                ],
              },
            },
          ],
        }),
      ),
    );
    const res = await requestCompletionResult(channel, [{ role: 'user', content: 'hi' }]);
    expect(new Set(res.toolCalls.map(t => t.id)).size).toBe(3);
  });

  it('流式渠道收到 HTTP 200 JSON 错误或非 SSE JSON 回复时正确提取错误与内容', async () => {
    mockStContext();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: { message: 'tools is not supported for this model' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ choices: [{ message: { content: '{"summary":"fallback"}' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
    );

    let err: unknown;
    try {
      await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ApiError);
    expect((err as Error).message).toContain('tools is not supported');
    expect(isProtocolUnsupportedError(err, 'tools')).toBe(true);

    const res = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(res.content).toBe('{"summary":"fallback"}');
  });

  it('流式 SSE 末块为标准 delta:{} 且附带 message.content 时不重复拼接正文', async () => {
    mockStContext();
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: '{"summary":"hi"}' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, message: { content: '{"summary":"hi"}' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(sse)));
    const res = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(res.content).toBe('{"summary":"hi"}');
  });

  it('流式 SSE 不同 index 带重复 id 或省略 id 复用 index:0 时均拆成独立工具调用', async () => {
    mockStContext();
    const dupIdSse = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'record_summary', arguments: '{"summary":"ok"}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_1', function: { name: 'update_items', arguments: '{"add":[]}' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    const noIdReusedIndexSse = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'record_summary', arguments: '{"summary":"ok"}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'update_items', arguments: '{"add":[]}' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(dupIdSse))
        .mockResolvedValueOnce(new Response(noIdReusedIndexSse)),
    );

    const r1 = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(r1.toolCalls.map(t => t.function.name)).toEqual(['record_summary', 'update_items']);
    expect(new Set(r1.toolCalls.map(t => t.id)).size).toBe(2);

    const r2 = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(r2.toolCalls.map(t => t.function.name)).toEqual(['record_summary', 'update_items']);
    expect(r2.toolCalls.map(t => t.function.arguments)).toEqual(['{"summary":"ok"}', '{"add":[]}']);
  });

  it('保留结构化错误 param/code,识别布尔 error 与纯 HTTP 501,且不将 Unknown error occurred 当作协议探测错误', async () => {
    mockStContext();
    const msg = upstreamErrorMessage({ message: 'Invalid parameter', param: 'tools', code: 'unsupported_parameter' });
    expect(isProtocolUnsupportedError(new ApiError(msg), 'tools')).toBe(true);
    expect(isProtocolUnsupportedError(new ApiError('副 API 请求失败 (501): Not Implemented', 501), 'jsonSchema')).toBe(true);
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (404): No endpoints found that support tool use', 404), 'tools'),
    ).toBe(true);
    expect(
      isProtocolUnsupportedError(new ApiError("副 API 请求失败 (404): model 'my-tools-model' is not available", 404), 'tools'),
    ).toBe(false);
    expect(isAmbiguousProxyProtocolError(new ApiError('Unknown error occurred'))).toBe(false);
    expect(isAmbiguousProxyProtocolError(new ApiError('Bad Request'))).toBe(true);

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: true, message: 'Bad Request' })),
    );
    await expect(requestCompletionResult(channel, [{ role: 'user', content: 'hi' }])).rejects.toThrow('Bad Request');
  });

  it('HTTP 200 包装的上游错误保留数字状态码与 OpenRouter metadata.raw,超长消息不截断 param/code', async () => {
    mockStContext();
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({ error: { code: 503, message: 'Upstream provider temporarily not available for tool use' } }),
        )
        .mockResolvedValueOnce(
          Response.json({ error: { code: 403, message: 'Forbidden: tools access denied on your plan' } }),
        )
        .mockResolvedValueOnce(
          Response.json({ error: { code: 400, message: 'Unsupported parameter' } }),
        )
        .mockResolvedValueOnce(
          Response.json({
            error: {
              code: 400,
              message: 'Provider returned error',
              metadata: { raw: JSON.stringify({ error: { message: 'response_format type json_schema is not supported' } }) },
            },
          }),
        ),
    );

    const capture = async () => {
      try {
        await requestCompletionResult(channel, [{ role: 'user', content: 'hi' }]);
        return null;
      } catch (e) {
        return e;
      }
    };

    const err503 = await capture();
    expect(err503).toBeInstanceOf(ApiError);
    expect((err503 as ApiError).status).toBe(503);
    expect(isProtocolUnsupportedError(err503, 'tools')).toBe(false);

    const err403 = await capture();
    expect(err403).toBeInstanceOf(ApiError);
    expect((err403 as ApiError).status).toBe(403);
    expect(isProtocolUnsupportedError(err403, 'tools')).toBe(false);

    const err400 = await capture();
    expect(err400).toBeInstanceOf(ApiError);
    expect((err400 as ApiError).status).toBe(400);
    expect(isProtocolUnsupportedError(err400, 'tools')).toBe(true);

    const errOpenRouter = await capture();
    expect(errOpenRouter).toBeInstanceOf(ApiError);
    expect((errOpenRouter as ApiError).status).toBe(400);
    expect(isProtocolUnsupportedError(errOpenRouter, 'jsonSchema')).toBe(true);

    const longMsg = upstreamErrorMessage({
      message: `Invalid request payload: ${'x'.repeat(320)}`,
      param: 'tools',
      code: 'unsupported_parameter',
    });
    expect(longMsg).toContain('param=tools');
    expect(isProtocolUnsupportedError(new ApiError(longMsg, 400), 'tools')).toBe(true);
  });

  it('识别 vLLM/复数/disabled/for this model 拒收与流式 400/422 模糊错误,不误判无引号模型错误', () => {
    expect(
      isProtocolUnsupportedError(
        new ApiError('副 API 请求失败 (400): "auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set', 400),
        'tools',
      ),
    ).toBe(true);
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (400): Tool calls are disabled for this endpoint', 400), 'tools'),
    ).toBe(true);
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (400): Function calls are not enabled', 400), 'tools'),
    ).toBe(true);
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (400): Unsupported parameter for this model', 400), 'tools'),
    ).toBe(true);
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (501): Not implemented for this model', 501), 'jsonSchema'),
    ).toBe(true);

    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (404): Model my-tools-model is not available', 404), 'tools'),
    ).toBe(false);
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (400): Unknown model: my-tools-model', 400), 'tools'),
    ).toBe(false);
    expect(
      isProtocolUnsupportedError(new ApiError('副 API 请求失败 (400): Invalid model: my-tools-model', 400), 'tools'),
    ).toBe(false);

    expect(isAmbiguousProxyProtocolError(new ApiError('副 API 请求失败 (400): Bad Request', 400))).toBe(true);
    expect(isAmbiguousProxyProtocolError(new ApiError('副 API 请求失败 (422): Unprocessable Entity', 422))).toBe(true);
    expect(isAmbiguousProxyProtocolError(new ApiError('副 API 请求失败 (400): ', 400))).toBe(true);
    expect(isAmbiguousProxyProtocolError(new ApiError('400 Bad Request'))).toBe(true);
    expect(isAmbiguousProxyProtocolError(new ApiError('Query 重写 API 错误:Upstream: Bad Request'))).toBe(true);
    expect(isAmbiguousProxyProtocolError(new ApiError('副 API 请求失败 (400): Invalid API key', 400))).toBe(false);
  });

  it('流式响应兼容 application/json 误标 SSE、多行 data 事件、Gemini 数组错误包与同工具槽位边界', async () => {
    mockStContext();
    const mislabeledSse = `data: ${JSON.stringify({ choices: [{ delta: { content: '{"summary":"sse-ok"}' } }] })}\n\ndata: [DONE]\n\n`;
    const multilineSse = [
      'data: {',
      'data:   "choices": [{ "delta": { "content": "{\\"summary\\":\\"multi\\"}" } }]',
      'data: }',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const geminiArrayErr = JSON.stringify([{ error: { code: 400, message: 'Function calling is not enabled for this model' } }]);
    const sameToolObjectArgsSse = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'update_items', arguments: { add: [{ name: '钥匙', qty: 1 }] } } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'update_items', arguments: { add: [{ name: '地图', qty: 1 }] } } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    const untrimmedNameSse = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'record_summary ', arguments: '{"sum' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'record_summary', arguments: 'mary":"ok"}' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(mislabeledSse, { status: 200, headers: { 'content-type': 'application/json' } }))
        .mockResolvedValueOnce(new Response(multilineSse, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
        .mockResolvedValueOnce(new Response(geminiArrayErr, { status: 200, headers: { 'content-type': 'application/json' } }))
        .mockResolvedValueOnce(new Response(sameToolObjectArgsSse, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
        .mockResolvedValueOnce(new Response(untrimmedNameSse, { status: 200, headers: { 'content-type': 'text/event-stream' } })),
    );

    const rMislabeled = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(rMislabeled.content).toBe('{"summary":"sse-ok"}');

    const rMultiline = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(rMultiline.content).toBe('{"summary":"multi"}');

    let geminiErr: unknown;
    try {
      await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    } catch (e) {
      geminiErr = e;
    }
    expect(geminiErr).toBeInstanceOf(ApiError);
    expect((geminiErr as ApiError).status).toBe(400);
    expect(isProtocolUnsupportedError(geminiErr, 'tools')).toBe(true);

    const rSameTool = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(rSameTool.toolCalls).toHaveLength(2);
    expect(rSameTool.toolCalls.map(t => JSON.parse(t.function.arguments))).toEqual([
      { add: [{ name: '钥匙', qty: 1 }] },
      { add: [{ name: '地图', qty: 1 }] },
    ]);

    const rUntrimmed = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(rUntrimmed.toolCalls).toHaveLength(1);
    expect(rUntrimmed.toolCalls[0].function.name).toBe('record_summary');
    expect(rUntrimmed.toolCalls[0].function.arguments).toBe('{"summary":"ok"}');
  });

  it('HTTP 400/422 JSON 错误体与带 OpenAI type/code 后缀的 Bad Request 识别为模糊协议错误,不误判鉴权或模型错', async () => {
    mockStContext();
    expect(
      isAmbiguousProxyProtocolError(new ApiError('副 API 请求失败 (400): {"error":{"message":"Bad Request"}}', 400)),
    ).toBe(true);
    expect(
      isAmbiguousProxyProtocolError(
        new ApiError('副 API 请求失败 (422): {"error":{"message":"Unprocessable Entity"}}', 422),
      ),
    ).toBe(true);
    expect(
      isAmbiguousProxyProtocolError(new ApiError('副 API 请求失败 (400): {"error":true,"message":"Bad Request"}', 400)),
    ).toBe(true);

    const openAiBadReq = extractEnvelopeError({ error: { message: 'Bad Request', type: 'invalid_request_error' } });
    expect(openAiBadReq).not.toBeNull();
    expect(isAmbiguousProxyProtocolError(new ApiError(openAiBadReq!.message, openAiBadReq!.status))).toBe(true);

    const code400BadReq = extractEnvelopeError({ error: { message: 'Bad Request', code: '400' } });
    expect(code400BadReq).not.toBeNull();
    expect(isAmbiguousProxyProtocolError(new ApiError(code400BadReq!.message, code400BadReq!.status))).toBe(true);

    const authBadReq = extractEnvelopeError({ error: { message: 'Bad Request', type: 'authentication_error' } });
    expect(isAmbiguousProxyProtocolError(new ApiError(authBadReq!.message, authBadReq!.status))).toBe(false);

    const modelBadReq = extractEnvelopeError({ error: { message: 'Bad Request', code: 'model_not_found' } });
    expect(isAmbiguousProxyProtocolError(new ApiError(modelBadReq!.message, modelBadReq!.status))).toBe(false);

    const tempBadReq = extractEnvelopeError({ error: { message: 'Bad Request', param: 'temperature' } });
    expect(isAmbiguousProxyProtocolError(new ApiError(tempBadReq!.message, tempBadReq!.status))).toBe(false);

    const status503BadReq = extractEnvelopeError({ error: { message: 'Bad Request', code: '503' } });
    expect(isAmbiguousProxyProtocolError(new ApiError(status503BadReq!.message, status503BadReq!.status))).toBe(false);

    const noNumericStatusErr = extractEnvelopeError({
      error: { message: 'Unsupported parameter', code: 'unsupported_parameter', type: 'invalid_request_error' },
    });
    expect(
      isProtocolUnsupportedError(new ApiError(noNumericStatusErr!.message, noNumericStatusErr!.status), 'tools'),
    ).toBe(true);

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(
        Response.json(
          {
            error: {
              message: `Invalid request payload: ${'x'.repeat(320)}`,
              param: 'tools',
              code: 'unsupported_parameter',
            },
          },
          { status: 400 },
        ),
      ),
    );
    let longHttpErr: unknown;
    try {
      await requestCompletionResult(channel, [{ role: 'user', content: 'hi' }]);
    } catch (e) {
      longHttpErr = e;
    }
    expect(longHttpErr).toBeInstanceOf(ApiError);
    expect((longHttpErr as ApiError).status).toBe(400);
    expect(isProtocolUnsupportedError(longHttpErr, 'tools')).toBe(true);
  });

  it('流式 SSE 重复 id(省略 index 或复用 index:0)拆成独立工具调用,空白 delta 不吞掉 message.content', async () => {
    mockStContext();
    const dupIdNoIndexSse = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'dup_1', function: { name: 'record_summary', arguments: '{"summary":"ok"}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'dup_1', function: { name: 'update_items', arguments: '{"add":[]}' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    const dupIdSameIndexSse = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'dup_1', function: { name: 'record_summary', arguments: '{"summary":"ok"}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'dup_1', function: { name: 'update_items', arguments: '{"add":[]}' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    const whitespaceDeltaFallbackSse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: ' \n\t ' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, message: { content: '{"summary":"from-fallback"}' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(dupIdNoIndexSse))
        .mockResolvedValueOnce(new Response(dupIdSameIndexSse))
        .mockResolvedValueOnce(new Response(whitespaceDeltaFallbackSse)),
    );

    const r1 = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(r1.toolCalls.map(t => t.function.name)).toEqual(['record_summary', 'update_items']);
    expect(r1.toolCalls.map(t => t.function.arguments)).toEqual(['{"summary":"ok"}', '{"add":[]}']);
    expect(new Set(r1.toolCalls.map(t => t.id)).size).toBe(2);

    const r2 = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(r2.toolCalls.map(t => t.function.name)).toEqual(['record_summary', 'update_items']);
    expect(r2.toolCalls.map(t => t.function.arguments)).toEqual(['{"summary":"ok"}', '{"add":[]}']);
    expect(new Set(r2.toolCalls.map(t => t.id)).size).toBe(2);

    const r3 = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(r3.content).toBe('{"summary":"from-fallback"}');
  });

  it('HTTP 400 JSON 内嵌 503/401 状态码保留真实状态不触发模糊降级,流式尾部空白 message.content 不覆盖已有正文', async () => {
    mockStContext();
    const trailingBlankMsgSse = [
      `data: ${JSON.stringify({ choices: [{ message: { content: '{"summary":"real"}' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ message: { content: '   ' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ error: { message: 'Bad Request', code: 503 } }, { status: 400 }))
        .mockResolvedValueOnce(Response.json({ error: { message: 'Bad Request', code: 401 } }, { status: 400 }))
        .mockResolvedValueOnce(new Response(trailingBlankMsgSse)),
    );

    const captureErr = async () => {
      try {
        await requestCompletionResult(channel, [{ role: 'user', content: 'hi' }]);
        return null;
      } catch (e) {
        return e;
      }
    };

    const err503 = await captureErr();
    expect(err503).toBeInstanceOf(ApiError);
    expect((err503 as ApiError).status).toBe(503);
    expect(isAmbiguousProxyProtocolError(err503)).toBe(false);

    const err401 = await captureErr();
    expect(err401).toBeInstanceOf(ApiError);
    expect((err401 as ApiError).status).toBe(401);
    expect(isAmbiguousProxyProtocolError(err401)).toBe(false);

    const sseRes = await requestCompletionResult({ ...channel, stream: true }, [{ role: 'user', content: 'hi' }]);
    expect(sseRes.content).toBe('{"summary":"real"}');
  });
});



