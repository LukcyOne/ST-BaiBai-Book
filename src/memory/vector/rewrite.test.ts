import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCapabilityCache } from '@/api/client';
import { apiSettings } from '@/api/settings';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import { memory } from '../store';
import { createEmptyMemory } from '../types';
import { parseResponse, rewriteQuery } from './rewrite';

const msg = (isUser: boolean, mes: string): STMessage => ({
  name: isUser ? '林舟' : '艾琳',
  is_user: isUser,
  is_system: false,
  mes,
});

describe('query rewrite:parseResponse', () => {
  it('优先解析 JSON 格式并去重清洗', () => {
    expect(
      parseResponse(
        JSON.stringify({
          intent: '林舟追问地下金库钥匙的下落。',
          queries: ['林舟 地下金库 钥匙', '林舟 地下金库 钥匙', '艾琳 档案室 交接'],
        }),
      ),
    ).toEqual({
      intent: '林舟追问地下金库钥匙的下落。',
      queries: ['林舟 地下金库 钥匙', '艾琳 档案室 交接'],
    });
  });

  it('兼容旧版 INTENT/Q 文本行并剥离 <think> 块', () => {
    const raw = [
      '<think>INTENT: 干扰文本\nQ1: 干扰查询</think>',
      'INTENT: 两人核对旧档案中的秘密约定。',
      '1. Q1: 档案室 秘密约定',
      '- Q2: 艾琳 黄铜钥匙',
    ].join('\n');
    expect(parseResponse(raw)).toEqual({
      intent: '两人核对旧档案中的秘密约定。',
      queries: ['档案室 秘密约定', '艾琳 黄铜钥匙'],
    });
  });
});

describe('query rewrite:response_format 自动降级与能力缓存', () => {
  const originalMode = apiSettings.structuredOutputMode;
  const originalVector = JSON.parse(JSON.stringify(apiSettings.vector));

  beforeEach(() => {
    resetCapabilityCache();
    Object.assign(memory, createEmptyMemory());
    apiSettings.structuredOutputMode = 'auto';
    apiSettings.vector.embedding.url = 'https://vec.example.com/v1';
    apiSettings.vector.embedding.key = 'sk-vec';
    apiSettings.vector.queryRewrite = {
      url: '',
      key: '',
      model: 'rewrite-model',
      timeoutSec: 30,
      retries: 0,
    };
    vi.spyOn(context, 'getContext').mockReturnValue({
      chat: [msg(true, '钥匙放哪了?'), msg(false, '就在档案室的抽屉里。')],
      name1: '林舟',
      name2: '艾琳',
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    } as unknown as STContext);
  });

  afterEach(() => {
    resetCapabilityCache();
    apiSettings.structuredOutputMode = originalMode;
    Object.assign(apiSettings.vector, originalVector);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('json_schema 正常路径:在 custom_include_body 透传 response_format 且保持开头唯一 system', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: '林舟询问钥匙存放位置,艾琳告知在档案室抽屉里。',
                queries: ['档案室 抽屉 钥匙', '林舟 艾琳 钥匙下落'],
              }),
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await rewriteQuery();
    expect(res).toEqual({
      intent: '林舟询问钥匙存放位置,艾琳告知在档案室抽屉里。',
      queries: ['档案室 抽屉 钥匙', '林舟 艾琳 钥匙下落'],
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    const extra = JSON.parse(body.custom_include_body as string);
    expect(extra.enable_thinking).toBe(false);
    expect(extra.response_format.type).toBe('json_schema');
    expect(body.messages.filter((m: { role: string }) => m.role === 'system')).toHaveLength(1);
    expect(body.messages[0].role).toBe('system');
    expect(body.messages.at(-1).role).toBe('user');
    expect(body.messages.at(-1).content).toContain('【JSON 格式约束】');
  });

  it('400 拒 json_schema、ST 200 error 拒 json_object 时自动降级到纯文本并缓存', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('response_format json_schema is not supported', { status: 400 }))
      .mockResolvedValueOnce(
        Response.json({ error: { message: 'This model does not support response_format json_object' } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: 'INTENT: 寻找钥匙位置\nQ1: 档案室 钥匙' } }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: 'INTENT: 第二次查询\nQ1: 抽屉 钥匙' } }],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const r1 = await rewriteQuery();
    const r2 = await rewriteQuery();

    expect(r1).toEqual({ intent: '寻找钥匙位置', queries: ['档案室 钥匙'] });
    expect(r2).toEqual({ intent: '第二次查询', queries: ['抽屉 钥匙'] });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const extra0 = JSON.parse(JSON.parse(fetchMock.mock.calls[0][1]?.body as string).custom_include_body);
    const extra1 = JSON.parse(JSON.parse(fetchMock.mock.calls[1][1]?.body as string).custom_include_body);
    const body2 = JSON.parse(fetchMock.mock.calls[2][1]?.body as string);
    const extra2 = JSON.parse(body2.custom_include_body);
    const extra3 = JSON.parse(JSON.parse(fetchMock.mock.calls[3][1]?.body as string).custom_include_body);

    expect(extra0.response_format.type).toBe('json_schema');
    expect(extra1.response_format).toEqual({ type: 'json_object' });
    expect(extra2).toEqual({ enable_thinking: false });
    expect(body2.messages.at(-1).content).not.toContain('【JSON 格式约束】');
    expect(extra3).toEqual({ enable_thinking: false });
  });

  it('structuredOutputMode=off 时直接走传统文本协议', async () => {
    apiSettings.structuredOutputMode = 'off';
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        choices: [{ message: { content: 'INTENT: 旧协议\nQ1: 钥匙' } }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await rewriteQuery();
    expect(res).toEqual({ intent: '旧协议', queries: ['钥匙'] });
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(JSON.parse(body.custom_include_body)).toEqual({ enable_thinking: false });
    expect(body.messages.at(-1).content).not.toContain('【JSON 格式约束】');
  });

  it('P0: ST 非流式 200 Bad Request(如 DeepSeek 拒 json_schema)探测降级到 json_object 并缓存', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { message: 'Bad Request' }, quota_error: false }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: '林舟追问钥匙下落。',
                  queries: ['林舟 钥匙 档案室', '艾琳 抽屉 钥匙'],
                }),
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: '第二次重写直达 json_object。',
                  queries: ['档案室 卷宗'],
                }),
              },
            },
          ],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const r1 = await rewriteQuery();
    const r2 = await rewriteQuery();
    expect(r1.queries).toEqual(['林舟 钥匙 档案室', '艾琳 抽屉 钥匙']);
    expect(r2.queries).toEqual(['档案室 卷宗']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const extra0 = JSON.parse(JSON.parse(fetchMock.mock.calls[0][1]?.body as string).custom_include_body);
    const extra1 = JSON.parse(JSON.parse(fetchMock.mock.calls[1][1]?.body as string).custom_include_body);
    const extra2 = JSON.parse(JSON.parse(fetchMock.mock.calls[2][1]?.body as string).custom_include_body);
    expect(extra0.response_format.type).toBe('json_schema');
    expect(extra1.response_format).toEqual({ type: 'json_object' });
    expect(extra2.response_format).toEqual({ type: 'json_object' });
  });

  it('HTTP 501 不触发 5xx 重试,直接降级;非 message 结构化 error 体保留诊断信息', async () => {
    apiSettings.vector.queryRewrite.retries = 2;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('json_schema not implemented', { status: 501 }))
      .mockResolvedValueOnce(
        Response.json({
          error: { detail: [{ type: 'extra_forbidden', loc: ['body', 'response_format'], msg: 'Extra inputs are not permitted' }] },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: 'INTENT: 降级文本\nQ1: 档案室 钥匙' } }],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await rewriteQuery();
    expect(res).toEqual({ intent: '降级文本', queries: ['档案室 钥匙'] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('JSON 档位不向末尾 user 消息发送矛盾的 INTENT/Q 行输出指令,且兼容 INTENT/Q1..Q5 键名回退', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                INTENT: '林舟追问钥匙位置',
                Q1: '档案室 抽屉 钥匙',
                Q2: '艾琳 钥匙下落',
              }),
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await rewriteQuery();
    expect(res).toEqual({
      intent: '林舟追问钥匙位置',
      queries: ['档案室 抽屉 钥匙', '艾琳 钥匙下落'],
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(body.messages.at(-1).content).toContain('【JSON 格式约束】');
    expect(body.messages.at(-1).content).not.toContain('一行INTENT加恰好5行Q');
  });

  it('纯 HTTP 501 Not Implemented 与 ST 布尔 error+message 均正确触发降级', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('Not Implemented', { status: 501 }))
      .mockResolvedValueOnce(Response.json({ error: true, message: 'Bad Request' }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: 'INTENT: 文本兜底\nQ1: 档案室 钥匙' } }],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await rewriteQuery();
    expect(res).toEqual({ intent: '文本兜底', queries: ['档案室 钥匙'] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('HTTP 200 数字 503 错误不污染能力缓存,直接 HTTP 400 Bad Request 触发探测降级', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ error: { code: 503, message: 'Structured output service temporarily not available' } }),
      )
      .mockResolvedValueOnce(new Response('Bad Request', { status: 400 }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: JSON.stringify({ intent: '降级到 json_object', queries: ['档案室 钥匙'] }) } }],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(rewriteQuery()).rejects.toThrow(/503|temporarily not available/i);

    const res = await rewriteQuery();
    expect(res).toEqual({ intent: '降级到 json_object', queries: ['档案室 钥匙'] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const extra1 = JSON.parse(JSON.parse(fetchMock.mock.calls[1][1]?.body as string).custom_include_body);
    const extra2 = JSON.parse(JSON.parse(fetchMock.mock.calls[2][1]?.body as string).custom_include_body);
    expect(extra1.response_format.type).toBe('json_schema');
    expect(extra2.response_format).toEqual({ type: 'json_object' });
  });

  it('HTTP 400 JSON Bad Request 与 HTTP 200 带 type=invalid_request_error 的 Bad Request 均触发探测降级', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { message: 'Bad Request' } }, { status: 400 }))
      .mockResolvedValueOnce(
        Response.json({ error: { message: 'Bad Request', type: 'invalid_request_error' } }, { status: 200 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: 'INTENT: 两档降级后纯文本成功\nQ1: 档案室 钥匙' } }],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await rewriteQuery();
    expect(res).toEqual({ intent: '两档降级后纯文本成功', queries: ['档案室 钥匙'] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const extra0 = JSON.parse(JSON.parse(fetchMock.mock.calls[0][1]?.body as string).custom_include_body);
    const extra1 = JSON.parse(JSON.parse(fetchMock.mock.calls[1][1]?.body as string).custom_include_body);
    const extra2 = JSON.parse(JSON.parse(fetchMock.mock.calls[2][1]?.body as string).custom_include_body);
    expect(extra0.response_format.type).toBe('json_schema');
    expect(extra1.response_format).toEqual({ type: 'json_object' });
    expect(extra2).toEqual({ enable_thinking: false });
  });
});



