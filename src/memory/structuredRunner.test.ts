import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from '@/api/client';
import { ApiError, resetCapabilityCache } from '@/api/client';
import * as settings from '@/api/settings';
import type { ApiChannel } from '@/api/settings';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import * as notices from '@/st/toast';
import { batchBackfill, checkResummary, currentSummaryPromise, summarizeFloor } from './engine';
import { memory } from './store';
import { createEmptyMemory, type LeafExtra } from './types';

const secondaryChannel: ApiChannel = {
  id: 'ch_sec',
  name: '副通道',
  url: 'https://sec.example.com',
  key: 'sk-sec',
  model: 'sec-model-1',
  temperature: 0.7,
  maxTokens: 4096,
  timeoutSec: 60,
  stream: false,
  excludeParams: [],
  reasoningEffort: '',
};

const msg = (isUser = false, overrides: Partial<STMessage> = {}): STMessage => ({
  name: isUser ? '林舟' : '艾琳',
  is_user: isUser,
  is_system: false,
  mes: isUser ? '我们去档案室看看。' : '艾琳递给林舟一把黄铜钥匙。',
  ...overrides,
});

function useChat(chat: STMessage[]) {
  vi.spyOn(context, 'getContext').mockReturnValue({
    chat,
    name1: '林舟',
    name2: '艾琳',
    getCurrentChatId: () => 'structured-runner-test',
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
  } as unknown as STContext);
}

describe('structuredRunner 与 engine 集成', () => {
  const originalPrompts = { ...settings.apiSettings.prompts };
  const originalSettings = {
    structuredOutputMode: settings.apiSettings.structuredOutputMode,
    summaryMaxRetries: settings.apiSettings.summaryMaxRetries,
    leafBatchThreshold: settings.apiSettings.leafBatchThreshold,
    leafKeepRecent: settings.apiSettings.leafKeepRecent,
    batchMaxFloors: settings.apiSettings.batchMaxFloors,
    batchMaxChars: settings.apiSettings.batchMaxChars,
  };

  beforeEach(() => {
    resetCapabilityCache();
    Object.assign(memory, createEmptyMemory());
    Object.assign(settings.apiSettings.prompts, { summary: '', resummary: '', resummary2: '' });
    Object.assign(settings.apiSettings, {
      structuredOutputMode: 'auto',
      summaryMaxRetries: 1,
      leafBatchThreshold: 0,
      leafKeepRecent: 0,
      batchMaxFloors: 2,
      batchMaxChars: 10000,
    });
    vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
    vi.spyOn(settings, 'getChannelForTask').mockReturnValue(secondaryChannel);
    vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(null);
    vi.spyOn(notices, 'toast').mockImplementation(() => {});
  });

  afterEach(async () => {
    await currentSummaryPromise();
    resetCapabilityCache();
    Object.assign(settings.apiSettings.prompts, originalPrompts);
    Object.assign(settings.apiSettings, originalSettings);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('单楼摘要(独立副 API):1 次并行工具调用写入叶子与派生状态', async () => {
    const chat = [msg(true), msg(false)];
    useChat(chat);

    const spy = vi.spyOn(client, 'requestCompletionResult').mockResolvedValue({
      content: '<thinking>核对物品与人物</thinking>',
      finishReason: 'tool_calls',
      toolCalls: [
        {
          id: 'tc_sum',
          type: 'function',
          function: {
            name: 'record_summary',
            arguments: JSON.stringify({
              summary: '艾琳在档案室把黄铜钥匙交给林舟。',
              timeStart: '2026/9/10 10:00',
              timeEnd: '2026/9/10 10:05',
              location: '档案室',
              locationPath: ['档案室'],
            }),
          },
        },
        {
          id: 'tc_item',
          type: 'function',
          function: {
            name: 'update_items',
            arguments: JSON.stringify({ add: [{ name: '黄铜钥匙', qty: 1, desc: '档案室金库钥匙', carried: true }] }),
          },
        },
        {
          id: 'tc_npc',
          type: 'function',
          function: {
            name: 'update_npcs',
            arguments: JSON.stringify({
              add: [{ name: '艾琳', title: '档案管理员', location: '档案室', affinityInner: 1 }],
            }),
          },
        },
      ],
    });

    await summarizeFloor(1);

    expect(spy).toHaveBeenCalledOnce();
    const [, sentMsgs, opts] = spy.mock.calls[0];
    expect(opts?.protocol?.tools?.map(t => t.function.name)).toContain('record_summary');
    expect(opts?.protocol?.parallelToolCalls).toBe(true);
    expect(sentMsgs.at(-1)).toMatchObject({ role: 'system', content: expect.stringContaining('【工具提交协议') });

    expect(chat[1].extra?.bbs_leaf?.text).toBe('艾琳在档案室把黄铜钥匙交给林舟。');
    expect(memory.items).toEqual([expect.objectContaining({ name: '黄铜钥匙', qty: 1 })]);
    expect(memory.npcs).toEqual([expect.objectContaining({ name: '艾琳', title: '档案管理员', affinityInner: 1 })]);
  });

  it('单楼摘要(工具局部修复):仅回传失败工具报错并合并两轮域结果', async () => {
    const seedLeaf: LeafExtra = {
      id: 'leaf-seed',
      text: '约定去档案室取钥匙。',
      delta: { plans: { add: [{ kind: 'plan', content: '拿到黄铜钥匙' }] } },
      timeStart: '2026/9/10 09:00',
      timeEnd: '2026/9/10 09:30',
      createdAt: 1,
      swipe: 0,
      v: 1,
    };
    const chat = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chat);

    const spy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: '<thinking>核对完成</thinking>',
        toolCalls: [
          {
            id: 'tc_sum',
            type: 'function',
            function: {
              name: 'record_summary',
              arguments: JSON.stringify({
                summary: '林舟拿到黄铜钥匙,原计划了结。',
                timeStart: '2026/9/10 10:00',
                timeEnd: '2026/9/10 10:05',
              }),
            },
          },
          {
            id: 'tc_item',
            type: 'function',
            function: {
              name: 'update_items',
              arguments: JSON.stringify({ add: [{ name: '黄铜钥匙', qty: 1 }] }),
            },
          },
          {
            id: 'tc_plan_bad',
            type: 'function',
            function: {
              name: 'update_plans',
              arguments: JSON.stringify({ resolve: [{ id: 'p99', outcome: 'done' }] }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_plan_fixed',
            type: 'function',
            function: {
              name: 'update_plans',
              arguments: JSON.stringify({ resolve: [{ id: 'p1', outcome: 'done', reason: '已取到钥匙' }] }),
            },
          },
        ],
      });

    await summarizeFloor(2);

    expect(spy).toHaveBeenCalledTimes(2);
    const secondMsgs = spy.mock.calls[1][1];
    const toolReplies = secondMsgs.filter(m => m.role === 'tool');
    expect(toolReplies).toHaveLength(3);
    expect(toolReplies[0]).toMatchObject({ role: 'tool', tool_call_id: 'tc_sum', content: '{"ok":true}' });
    expect(toolReplies[1]).toMatchObject({ role: 'tool', tool_call_id: 'tc_item', content: '{"ok":true}' });
    expect(toolReplies[2]).toMatchObject({ role: 'tool', tool_call_id: 'tc_plan_bad' });
    if (toolReplies[2].role === 'tool') {
      expect(JSON.parse(toolReplies[2].content)).toMatchObject({ ok: false });
      expect(toolReplies[2].content).toContain('p1..p1');
    }

    expect(chat[2].extra?.bbs_leaf?.text).toBe('林舟拿到黄铜钥匙,原计划了结。');
    expect(memory.items).toEqual([expect.objectContaining({ name: '黄铜钥匙', qty: 1 })]);
    expect(memory.plans[0]).toMatchObject({ content: '拿到黄铜钥匙', status: 'resolved', outcome: 'done' });
  });

  it('400 拒绝 tools 后立即降级 json_object 并缓存能力,下一楼零浪费请求', async () => {
    const chat = [msg(true), msg(false), msg(true), msg(false, { mes: '两人继续翻看卷宗。' })];
    useChat(chat);

    const spy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockRejectedValueOnce(new ApiError('副 API 请求失败 (400): tools is not supported for this model', 400))
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '第一楼降级 JSON 成功。',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '第二楼直接走 json_object。',
          timeStart: '2026/9/10 10:05',
          timeEnd: '2026/9/10 10:10',
        }),
        toolCalls: [],
      });

    await summarizeFloor(1);
    await summarizeFloor(3);

    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls[0][2]?.protocol?.tools?.length).toBeGreaterThan(0);
    expect(spy.mock.calls[1][2]?.protocol?.responseFormat).toEqual({ type: 'json_object' });
    expect(spy.mock.calls[2][2]?.protocol?.tools).toBeUndefined();
    expect(spy.mock.calls[2][2]?.protocol?.responseFormat).toEqual({ type: 'json_object' });
    expect(chat[1].extra?.bbs_leaf?.text).toBe('第一楼降级 JSON 成功。');
    expect(chat[3].extra?.bbs_leaf?.text).toBe('第二楼直接走 json_object。');
  });

  it('总结与批量补摘支持 json_schema → json_object → text 自动降级并缓存', async () => {
    settings.apiSettings.leafBatchThreshold = 2;
    const makeLeaf = (id: string, idx: number): LeafExtra => ({
      id,
      text: `第 ${idx} 楼摘要。`,
      delta: {},
      timeStart: `2026/9/10 10:0${idx}`,
      timeEnd: `2026/9/10 10:1${idx}`,
      createdAt: idx,
      swipe: 0,
      v: 1,
    });
    const chat = [
      msg(false, { extra: { bbs_leaf: makeLeaf('lf-1', 1) } }),
      msg(false, { extra: { bbs_leaf: makeLeaf('lf-2', 2) } }),
    ];
    useChat(chat);

    const resSpy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockRejectedValueOnce(new ApiError('副 API 请求失败 (400): json_schema is not supported', 400))
      .mockRejectedValueOnce(new ApiError('副 API 请求失败 (400): response_format json_object not supported', 400));
    const textSpy = vi
      .spyOn(client, 'requestCompletion')
      .mockResolvedValueOnce(JSON.stringify({ summary: '降级纯文本总结成功。' }));

    expect(await checkResummary()).toBe(1);
    expect(resSpy).toHaveBeenCalledTimes(2);
    expect(resSpy.mock.calls[0][2]?.protocol?.responseFormat?.type).toBe('json_schema');
    expect(resSpy.mock.calls[1][2]?.protocol?.responseFormat).toEqual({ type: 'json_object' });
    expect(textSpy).toHaveBeenCalledOnce();
    expect(memory.summaries[0]?.text).toBe('降级纯文本总结成功。');

    const batchChat = [msg(true), msg(false), msg(true), msg(false, { mes: '第二段回复。' })];
    useChat(batchChat);
    textSpy.mockResolvedValueOnce(
      JSON.stringify({
        floors: [
          { n: 1, summary: '批量一楼。', timeStart: '2026/9/10 11:00', timeEnd: '2026/9/10 11:05' },
          { n: 2, summary: '批量二楼。', timeStart: '2026/9/10 11:05', timeEnd: '2026/9/10 11:10' },
        ],
      }),
    );

    const batchRes = await batchBackfill({ floors: [1, 3] });
    expect(batchRes).toMatchObject({ done: 2, total: 2 });
    expect(resSpy).toHaveBeenCalledTimes(2);
    expect(batchChat[1].extra?.bbs_leaf?.text).toBe('批量一楼。');
    expect(batchChat[3].extra?.bbs_leaf?.text).toBe('批量二楼。');
  });

  it('自定义摘要模板跳过 tools 直接使用 json_object', async () => {
    settings.apiSettings.prompts.summary = 'CUSTOM {{content}}';
    const chat = [msg(false)];
    useChat(chat);

    const spy = vi.spyOn(client, 'requestCompletionResult').mockResolvedValue({
      content: JSON.stringify({
        summary: '自定义模板 JSON 摘要。',
        timeStart: '2026/9/10 10:00',
        timeEnd: '2026/9/10 10:05',
      }),
      toolCalls: [],
    });

    await summarizeFloor(0);

    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.calls[0][2]?.protocol?.tools).toBeUndefined();
    expect(spy.mock.calls[0][2]?.protocol?.responseFormat).toEqual({ type: 'json_object' });
    expect(chat[0].extra?.bbs_leaf?.text).toBe('自定义模板 JSON 摘要。');
  });

  it('structuredOutputMode=json 走 json_object 并在严格校验失败时触发定向文本修复', async () => {
    settings.apiSettings.structuredOutputMode = 'json';
    const chat = [msg(false)];
    useChat(chat);

    const textSpy = vi.spyOn(client, 'requestCompletion');
    const resSpy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '初次摘要',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          npcs: { update: [{ name: '艾琳', affinityInner: 99 }] },
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '修复后摘要',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          npcs: { add: [{ name: '艾琳', affinityInner: 2 }] },
        }),
        toolCalls: [],
      });

    await summarizeFloor(0);

    expect(textSpy).not.toHaveBeenCalled();
    expect(resSpy).toHaveBeenCalledTimes(2);
    expect(resSpy.mock.calls[0][2]?.protocol?.responseFormat).toEqual({ type: 'json_object' });
    const repairMsg = resSpy.mock.calls[1][1].at(-1);
    expect(repairMsg?.role).toBe('user');
    expect(repairMsg?.content).toContain('npcs.update[0].affinityInner');
    expect(chat[0].extra?.bbs_leaf?.text).toBe('修复后摘要');
    expect(memory.npcs[0]?.affinityInner).toBe(2);
  });

  it('structuredOutputMode=off 走纯文本路径并在缺失 summary 时触发定向文本修复', async () => {
    settings.apiSettings.structuredOutputMode = 'off';
    const chat = [msg(false)];
    useChat(chat);

    const resSpy = vi.spyOn(client, 'requestCompletionResult');
    const textSpy = vi
      .spyOn(client, 'requestCompletion')
      .mockResolvedValueOnce(JSON.stringify({ npcs: { add: [{ name: '艾琳' }] } }))
      .mockResolvedValueOnce(
        JSON.stringify({
          summary: '补全后的纯文本摘要',
          npcs: { add: [{ name: '艾琳', affinityInner: 2 }] },
        }),
      );

    await summarizeFloor(0);

    expect(resSpy).not.toHaveBeenCalled();
    expect(textSpy).toHaveBeenCalledTimes(2);
    const repairMsg = textSpy.mock.calls[1][1].at(-1);
    expect(repairMsg?.role).toBe('user');
    expect(repairMsg?.content).toContain('summary');
    expect(chat[0].extra?.bbs_leaf?.text).toBe('补全后的纯文本摘要');
    expect(memory.npcs[0]?.affinityInner).toBe(2);
  });

  it('summaryMaxRetries=0 且部分域失败时保留合法 summary 与已通过域保底落盘', async () => {
    settings.apiSettings.summaryMaxRetries = 0;
    const chat = [msg(false)];
    useChat(chat);

    vi.spyOn(client, 'requestCompletionResult').mockResolvedValueOnce({
      content: '',
      toolCalls: [
        {
          id: 'tc_sum',
          type: 'function',
          function: {
            name: 'record_summary',
            arguments: JSON.stringify({
              summary: '保底落盘摘要。',
              timeStart: '2026/9/10 10:00',
              timeEnd: '2026/9/10 10:05',
            }),
          },
        },
        {
          id: 'tc_item',
          type: 'function',
          function: {
            name: 'update_items',
            arguments: JSON.stringify({ add: [{ name: '通行证', qty: 1 }] }),
          },
        },
        {
          id: 'tc_plan_bad',
          type: 'function',
          function: {
            name: 'update_plans',
            arguments: JSON.stringify({ resolve: [{ id: 'p99', outcome: 'done' }] }),
          },
        },
      ],
    });

    await summarizeFloor(0);

    expect(chat[0].extra?.bbs_leaf?.text).toBe('保底落盘摘要。');
    expect(memory.items).toEqual([expect.objectContaining({ name: '通行证', qty: 1 })]);
    expect(chat[0].extra?.bbs_leaf?.delta.plans).toBeUndefined();
  });

  it('tools 模式下正文 JSON 回退重试不会重复累加 items.add(修复成功与耗尽保底)', async () => {
    const seedLeaf: LeafExtra = {
      id: 'leaf-seed-content',
      text: '约定取回钥匙。',
      delta: { plans: { add: [{ kind: 'plan', content: '拿到黄铜钥匙' }] } },
      timeStart: '2026/9/10 09:00',
      timeEnd: '2026/9/10 09:30',
      createdAt: 1,
      swipe: 0,
      v: 1,
    };
    const chat = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chat);

    const spy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '正文回退初稿。',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          items: { add: [{ name: '黄铜钥匙', qty: 1 }] },
          plans: { resolve: [{ id: 'p99', outcome: 'done' }] },
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '正文回退修复版。',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          items: { add: [{ name: '黄铜钥匙', qty: 1 }] },
          plans: { resolve: [{ id: 'p1', outcome: 'done', reason: '已拿到钥匙' }] },
        }),
        toolCalls: [],
      });

    await summarizeFloor(2);

    expect(spy).toHaveBeenCalledTimes(2);
    expect(chat[2].extra?.bbs_leaf?.text).toBe('正文回退修复版。');
    expect(chat[2].extra?.bbs_leaf?.delta.items?.add).toEqual([{ name: '黄铜钥匙', qty: 1 }]);
    expect(memory.items).toEqual([expect.objectContaining({ name: '黄铜钥匙', qty: 1 })]);
    expect(memory.plans[0]).toMatchObject({ content: '拿到黄铜钥匙', status: 'resolved', outcome: 'done' });

    const exhaustChat = [msg(true), msg(false)];
    useChat(exhaustChat);
    spy.mockReset();
    spy
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '耗尽初稿。',
          timeStart: '2026/9/10 11:00',
          timeEnd: '2026/9/10 11:05',
          items: { add: [{ name: '铜币', qty: 3 }] },
          plans: { resolve: [{ id: 'p9', outcome: 'done' }] },
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '耗尽次稿。',
          timeStart: '2026/9/10 11:00',
          timeEnd: '2026/9/10 11:05',
          items: { add: [{ name: '铜币', qty: 3 }] },
          plans: { resolve: [{ id: 'p9', outcome: 'done' }] },
        }),
        toolCalls: [],
      });

    await summarizeFloor(1);

    expect(spy).toHaveBeenCalledTimes(2);
    expect(exhaustChat[1].extra?.bbs_leaf?.text).toBe('耗尽次稿。');
    expect(exhaustChat[1].extra?.bbs_leaf?.delta.items?.add).toEqual([{ name: '铜币', qty: 3 }]);
    expect(memory.items).toEqual([expect.objectContaining({ name: '铜币', qty: 3 })]);
  });

  it('record_summary 首轮缺时间标签时,次轮仅补 timeStart/timeEnd 可复用首轮 summary 成功落盘', async () => {
    const chat = [msg(true), msg(false)];
    useChat(chat);

    const spy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: '<thinking>核对完成</thinking>',
        toolCalls: [
          {
            id: 'tc_sum_no_time',
            type: 'function',
            function: {
              name: 'record_summary',
              arguments: JSON.stringify({ summary: '林舟从艾琳手中接过黄铜钥匙。' }),
            },
          },
          {
            id: 'tc_item',
            type: 'function',
            function: {
              name: 'update_items',
              arguments: JSON.stringify({ add: [{ name: '黄铜钥匙', qty: 1 }] }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_sum_time_only',
            type: 'function',
            function: {
              name: 'record_summary',
              arguments: JSON.stringify({
                timeStart: '2026/9/10 10:00',
                timeEnd: '2026/9/10 10:05',
              }),
            },
          },
        ],
      });

    await summarizeFloor(1);

    expect(spy).toHaveBeenCalledTimes(2);
    const toolReplies = spy.mock.calls[1][1].filter(m => m.role === 'tool');
    expect(toolReplies).toHaveLength(2);
    expect(toolReplies[0]).toMatchObject({ role: 'tool', tool_call_id: 'tc_sum_no_time' });
    if (toolReplies[0].role === 'tool') {
      expect(JSON.parse(toolReplies[0].content)).toMatchObject({ ok: false });
      expect(toolReplies[0].content).toContain('timeStart');
      expect(toolReplies[0].content).toContain('timeEnd');
    }
    expect(toolReplies[1]).toMatchObject({ role: 'tool', tool_call_id: 'tc_item', content: '{"ok":true}' });

    expect(chat[1].extra?.bbs_leaf?.text).toBe('林舟从艾琳手中接过黄铜钥匙。');
    expect(chat[1].extra?.bbs_leaf?.timeStart).toBe('2026/9/10 10:00');
    expect(chat[1].extra?.bbs_leaf?.timeEnd).toBe('2026/9/10 10:05');
    expect(memory.items).toEqual([expect.objectContaining({ name: '黄铜钥匙', qty: 1 })]);
  });

  it('跨轮修复中 update_plans 对同一计划冲突调用会被拒绝并回传 ok:false', async () => {
    settings.apiSettings.summaryMaxRetries = 2;
    const seedLeaf: LeafExtra = {
      id: 'leaf-seed-plan-conflict',
      text: '定下两项计划。',
      delta: {
        plans: {
          add: [
            { kind: 'plan', content: '拿到黄铜钥匙' },
            { kind: 'plan', content: '核对档案室卷宗' },
          ],
        },
      },
      timeStart: '2026/9/10 09:00',
      timeEnd: '2026/9/10 09:30',
      createdAt: 1,
      swipe: 0,
      v: 1,
    };
    const chat = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chat);

    const spy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_sum',
            type: 'function',
            function: {
              name: 'record_summary',
              arguments: JSON.stringify({
                summary: '推迟取钥匙时间并核对卷宗。',
                timeStart: '2026/9/10 10:00',
                timeEnd: '2026/9/10 10:15',
              }),
            },
          },
          {
            id: 'tc_plan_upd',
            type: 'function',
            function: {
              name: 'update_plans',
              arguments: JSON.stringify({ update: [{ id: 'p1', targetTime: '明天' }] }),
            },
          },
          {
            id: 'tc_item_bad',
            type: 'function',
            function: {
              name: 'update_items',
              arguments: JSON.stringify({ add: [{ name: '手电筒', qty: 0 }] }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_item_fix',
            type: 'function',
            function: {
              name: 'update_items',
              arguments: JSON.stringify({ add: [{ name: '手电筒', qty: 1 }] }),
            },
          },
          {
            id: 'tc_plan_conflict',
            type: 'function',
            function: {
              name: 'update_plans',
              arguments: JSON.stringify({ resolve: [{ id: 'p1', outcome: 'done' }] }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_plan_ok',
            type: 'function',
            function: {
              name: 'update_plans',
              arguments: JSON.stringify({ resolve: [{ id: 'p2', outcome: 'done', reason: '已完成核对' }] }),
            },
          },
        ],
      });

    await summarizeFloor(2);

    expect(spy).toHaveBeenCalledTimes(3);
    const thirdMsgs = spy.mock.calls[2][1];
    const secondTurnReplies = thirdMsgs.filter(
      m => m.role === 'tool' && (m.tool_call_id === 'tc_item_fix' || m.tool_call_id === 'tc_plan_conflict'),
    );
    expect(secondTurnReplies).toHaveLength(2);
    expect(secondTurnReplies[0]).toMatchObject({ role: 'tool', tool_call_id: 'tc_item_fix', content: '{"ok":true}' });
    expect(secondTurnReplies[1]).toMatchObject({ role: 'tool', tool_call_id: 'tc_plan_conflict' });
    if (secondTurnReplies[1].role === 'tool') {
      expect(JSON.parse(secondTurnReplies[1].content)).toMatchObject({ ok: false });
      expect(secondTurnReplies[1].content).toContain('p1');
    }

    expect(memory.items).toEqual([expect.objectContaining({ name: '手电筒', qty: 1 })]);
    expect(memory.plans[0]).toMatchObject({ content: '拿到黄铜钥匙', status: 'open', targetTime: '明天' });
    expect(memory.plans[1]).toMatchObject({ content: '核对档案室卷宗', status: 'resolved', outcome: 'done' });
  });

  it('P0: 真实 ST 非流式 200 Bad Request 触发探测降级并在低档成功后缓存能力', async () => {
    const chat = [msg(true), msg(false), msg(true), msg(false, { mes: '继续调查。' })];
    useChat(chat);

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { message: 'Bad Request' }, quota_error: false }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: '第一楼探测降级成功。',
                  timeStart: '2026/9/10 10:00',
                  timeEnd: '2026/9/10 10:05',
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
                  summary: '第二楼直接走缓存。',
                  timeStart: '2026/9/10 10:05',
                  timeEnd: '2026/9/10 10:10',
                }),
              },
            },
          ],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await summarizeFloor(1);
    await summarizeFloor(3);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const body0 = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    const body1 = JSON.parse(fetchMock.mock.calls[1][1]?.body as string);
    const body2 = JSON.parse(fetchMock.mock.calls[2][1]?.body as string);
    expect(JSON.parse(body0.custom_include_body).tools).toBeDefined();
    expect(JSON.parse(body1.custom_include_body).response_format).toEqual({ type: 'json_object' });
    expect(JSON.parse(body2.custom_include_body).response_format).toEqual({ type: 'json_object' });
    expect(chat[1].extra?.bbs_leaf?.text).toBe('第一楼探测降级成功。');
    expect(chat[3].extra?.bbs_leaf?.text).toBe('第二楼直接走缓存。');
  });

  it('P0: 所有档位都返回 ST 200 Bad Request 时不污染能力缓存', async () => {
    const chat = [msg(true), msg(false)];
    useChat(chat);
    settings.apiSettings.summaryMaxRetries = 0;

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json({ error: { message: 'Bad Request' }, quota_error: false }));
    vi.stubGlobal('fetch', fetchMock);

    await summarizeFloor(1);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const scope = client.channelCapabilityScope(secondaryChannel);
    expect(client.isCapabilityUnsupported(secondaryChannel.url, secondaryChannel.model, 'tools', scope)).toBe(false);
    expect(client.isCapabilityUnsupported(secondaryChannel.url, secondaryChannel.model, 'jsonObject', scope)).toBe(false);
  });

  it('修复轮改回正文 JSON 时合并首轮已通过域工具结果而非抹除', async () => {
    const chat = [msg(true), msg(false)];
    useChat(chat);

    vi.spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_item',
            type: 'function',
            function: { name: 'update_items', arguments: JSON.stringify({ add: [{ name: '黄铜钥匙', qty: 1 }] }) },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({ summary: '林舟拿到黄铜钥匙。', timeStart: '2026/9/10 10:00', timeEnd: '2026/9/10 10:05' }),
        toolCalls: [],
      });

    await summarizeFloor(1);
    expect(chat[1].extra?.bbs_leaf?.text).toBe('林舟拿到黄铜钥匙。');
    expect(memory.items).toEqual([expect.objectContaining({ name: '黄铜钥匙', qty: 1 })]);
  });

  it('修复轮重复调用已成功的 update_items / update_vars 不双倍叠加', async () => {
    const seedLeaf: LeafExtra = {
      id: 'leaf-seed-idem',
      text: '初始状态。',
      delta: { varOps: [{ op: 'set', path: 'hp', value: 100 }] },
      timeStart: '2026/9/10 09:00',
      timeEnd: '2026/9/10 09:30',
      createdAt: 1,
      swipe: 0,
      v: 1,
    };
    const chat = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chat);

    vi.spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_sum',
            type: 'function',
            function: { name: 'record_summary', arguments: JSON.stringify({ summary: '受伤并捡到金币。', timeStart: 't1', timeEnd: 't2' }) },
          },
          {
            id: 'tc_item',
            type: 'function',
            function: { name: 'update_items', arguments: JSON.stringify({ add: [{ name: '金币', qty: 10 }] }) },
          },
          {
            id: 'tc_var',
            type: 'function',
            function: { name: 'update_vars', arguments: JSON.stringify({ ops: [{ op: 'add', path: 'hp', delta: -10 }] }) },
          },
          {
            id: 'tc_bad_plan',
            type: 'function',
            function: { name: 'update_plans', arguments: JSON.stringify({ resolve: [{ id: 'p99', outcome: 'done' }] }) },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_item2',
            type: 'function',
            function: { name: 'update_items', arguments: JSON.stringify({ add: [{ name: '金币', qty: 10 }] }) },
          },
          {
            id: 'tc_var2',
            type: 'function',
            function: { name: 'update_vars', arguments: JSON.stringify({ ops: [{ op: 'add', path: 'hp', delta: -10 }] }) },
          },
        ],
      });

    await summarizeFloor(2);
    expect(memory.items).toEqual([expect.objectContaining({ name: '金币', qty: 10 })]);
    expect(memory.vars.hp).toBe(90);
  });

  it('record_summary 局部补时间保留首轮 location/locationPath 与已有 timeStart', async () => {
    const chat = [msg(true), msg(false)];
    useChat(chat);

    const spy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_sum',
            type: 'function',
            function: {
              name: 'record_summary',
              arguments: JSON.stringify({
                summary: '林舟进入档案室。',
                timeStart: '2026/9/10 10:00',
                location: '档案室',
                locationPath: ['王都', '档案室'],
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_sum_fix',
            type: 'function',
            function: {
              name: 'record_summary',
              arguments: JSON.stringify({ timeEnd: '2026/9/10 10:05' }),
            },
          },
        ],
      });

    await summarizeFloor(1);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(chat[1].extra?.bbs_leaf?.timeStart).toBe('2026/9/10 10:00');
    expect(chat[1].extra?.bbs_leaf?.timeEnd).toBe('2026/9/10 10:05');
    expect(chat[1].extra?.bbs_leaf?.delta.location).toBe('档案室');
    expect(chat[1].extra?.bbs_leaf?.delta.locationPath).toEqual(['王都', '档案室']);
  });

  it('tools 模式模型只回思考正文未调工具时,修复提示要求调用工具而非输出纯 JSON', async () => {
    const chat = [msg(true), msg(false)];
    useChat(chat);

    const spy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({ content: '<thinking>先检查一遍</thinking>', toolCalls: [] })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_sum',
            type: 'function',
            function: { name: 'record_summary', arguments: JSON.stringify({ summary: '修复成功。', timeStart: 't1', timeEnd: 't2' }) },
          },
        ],
      });

    await summarizeFloor(1);
    const repairMsg = spy.mock.calls[1][1].at(-1);
    expect(repairMsg?.role).toBe('user');
    expect(repairMsg?.content).toContain('record_summary');
    expect(repairMsg?.content).not.toContain('唯一合法 JSON 对象');
  });

  it('首轮超时但次轮返回格式错误时,不抛出首轮陈旧超时异常', async () => {
    const { runStructuredSummary } = await import('./structuredRunner');
    const mockSend = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('副 API 请求超时(>60秒)'))
      .mockResolvedValueOnce('抱歉,我无法总结这段内容。');
    await expect(
      runStructuredSummary(
        { kind: 'main', send: mockSend, label: 'main' },
        [{ role: 'user', content: 'hi' }],
        {
          validationCtx: {
            hasTimeTags: true,
            openPlanCount: 0,
            lifeDetailCount: 0,
            knowledgeCount: 0,
            includeKnowledge: false,
            includeVars: false,
          },
          useToolsAllowed: false,
        },
      ),
    ).rejects.toThrow('摘要失败:AI道歉或掉格式');
  });

  it('主 API 与 structuredOutputMode=off 恢复宽容旧纯文本路径,不因非致命字段多发修复请求', async () => {
    settings.apiSettings.structuredOutputMode = 'off';
    const chat = [msg(false)];
    useChat(chat);

    const textSpy = vi.spyOn(client, 'requestCompletion').mockResolvedValueOnce(
      JSON.stringify({
        summary: '宽容落盘摘要。',
        time: '2026/9/10 10:05',
        npcs: { add: [{ name: '艾琳', age: 22, title: '骑士', desc: null, affinityInner: 99 }] },
        items: { add: [{ name: '长剑', qty: '1', location: null }] },
      }),
    );

    await summarizeFloor(0);
    expect(textSpy).toHaveBeenCalledOnce();
    expect(chat[0].extra?.bbs_leaf?.text).toBe('宽容落盘摘要。');
    expect(memory.npcs).toEqual([expect.objectContaining({ name: '艾琳', age: '22', title: '骑士' })]);
    expect(memory.items).toEqual([expect.objectContaining({ name: '长剑', qty: 1 })]);
  });

  it('batchBackfill 遇到 ST 非流式 200 Bad Request 时探测降级到 json_object 并缓存 jsonSchema', async () => {
    const batchChat = [msg(true), msg(false), msg(true), msg(false, { mes: '第二段回复。' })];
    useChat(batchChat);

    const resSpy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockRejectedValueOnce(new ApiError('Bad Request'))
      .mockResolvedValueOnce({
        content: JSON.stringify({
          floors: [
            { n: 2, summary: '批量二楼。', timeStart: '2026/9/10 11:05', timeEnd: '2026/9/10 11:10' },
            { n: 1, summary: '批量一楼。', timeStart: '2026/9/10 11:00', timeEnd: '2026/9/10 11:05' },
          ],
        }),
        toolCalls: [],
      });

    const batchRes = await batchBackfill({ floors: [1, 3] });
    expect(batchRes).toMatchObject({ done: 2, total: 2 });
    expect(resSpy).toHaveBeenCalledTimes(2);
    expect(resSpy.mock.calls[0][2]?.protocol?.responseFormat?.type).toBe('json_schema');
    expect(resSpy.mock.calls[1][2]?.protocol?.responseFormat).toEqual({ type: 'json_object' });
    expect(batchChat[1].extra?.bbs_leaf?.text).toBe('批量一楼。');
    expect(batchChat[3].extra?.bbs_leaf?.text).toBe('批量二楼。');
    const scope = client.channelCapabilityScope(secondaryChannel);
    expect(client.isCapabilityUnsupported(secondaryChannel.url, secondaryChannel.model, 'jsonSchema', scope)).toBe(true);
    expect(client.isCapabilityUnsupported(secondaryChannel.url, secondaryChannel.model, 'jsonObject', scope)).toBe(false);
  });

  it('excludeParams 含 tools 时跳过 tools 档位直达 json_object,不注入工具协议提示', async () => {
    vi.spyOn(settings, 'getChannelForTask').mockReturnValue({
      ...secondaryChannel,
      excludeParams: ['tools'],
    });
    const chat = [msg(true), msg(false)];
    useChat(chat);

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({ summary: '排除 tools 直达 JSON。', timeStart: 't1', timeEnd: 't2' }),
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await summarizeFloor(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(JSON.parse(body.custom_include_body).response_format).toEqual({ type: 'json_object' });
    expect(body.messages.at(-1).content).not.toContain('【工具提交协议');
    expect(chat[1].extra?.bbs_leaf?.text).toBe('排除 tools 直达 JSON。');
  });

  it('修复轮(attempt > 0)遇到 ST 200 Bad Request 不污染 tools 能力缓存,且坏 arguments 回传前被规整为合法 JSON', async () => {
    const chat = [msg(true), msg(false)];
    useChat(chat);
    const seenBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_url, init) => {
        seenBodies.push(JSON.parse(init?.body as string));
        return Response.json({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [{ id: 'tc_bad', type: 'function', function: { name: 'record_summary', arguments: '{"summary":"截断' } }],
              },
            },
          ],
        });
      })
      .mockImplementationOnce(async (_url, init) => {
        seenBodies.push(JSON.parse(init?.body as string));
        return Response.json({ error: { message: 'Bad Request' } });
      });
    vi.stubGlobal('fetch', fetchMock);

    await summarizeFloor(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const assistantMsg = (seenBodies[1].messages as Array<{ role: string; tool_calls?: Array<{ function: { arguments: string } }> }>).find(
      m => m.role === 'assistant',
    );
    expect(() => JSON.parse(assistantMsg!.tool_calls![0].function.arguments)).not.toThrow();
    const scope = client.channelCapabilityScope(secondaryChannel);
    expect(client.isCapabilityUnsupported(secondaryChannel.url, secondaryChannel.model, 'tools', scope)).toBe(false);
  });

  it('单次瞬时 Unknown error occurred 不永久禁用 tools 能力', async () => {
    const chat = [msg(true), msg(false)];
    useChat(chat);

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { message: 'Unknown error occurred' } }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'tc_sum',
                    type: 'function',
                    function: {
                      name: 'record_summary',
                      arguments: JSON.stringify({ summary: '同档重试成功。', timeStart: 't1', timeEnd: 't2' }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await summarizeFloor(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(JSON.parse(fetchMock.mock.calls[1][1]?.body as string).custom_include_body).tools).toBeDefined();
    const scope = client.channelCapabilityScope(secondaryChannel);
    expect(client.isCapabilityUnsupported(secondaryChannel.url, secondaryChannel.model, 'tools', scope)).toBe(false);
    expect(chat[1].extra?.bbs_leaf?.text).toBe('同档重试成功。');
  });

  it('首轮 contentFallback 失败后次轮工具修复其他域时保留两轮有效成果', async () => {
    const seedLeaf: LeafExtra = {
      id: 'leaf-seed-mix',
      text: '定下取钥匙计划。',
      delta: { plans: { add: [{ kind: 'plan', content: '拿到黄铜钥匙' }] } },
      timeStart: '2026/9/10 09:00',
      timeEnd: '2026/9/10 09:30',
      createdAt: 1,
      swipe: 0,
      v: 1,
    };
    const chat = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chat);

    vi.spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '拿到钥匙并完成计划。',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          plans: { resolve: [{ id: 'p99', outcome: 'done' }] },
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_plan',
            type: 'function',
            function: { name: 'update_plans', arguments: JSON.stringify({ resolve: [{ id: 'p1', outcome: 'done', reason: '已完成' }] }) },
          },
        ],
      });

    await summarizeFloor(2);
    expect(chat[2].extra?.bbs_leaf?.text).toBe('拿到钥匙并完成计划。');
    expect(memory.plans[0]).toMatchObject({ status: 'resolved', outcome: 'done' });
  });

  it('首轮 record_summary 通过且空载荷域工具被拒后,次轮确认无变化(零调用)干净结束', async () => {
    settings.apiSettings.summaryMaxRetries = 2;
    const chat = [msg(true), msg(false)];
    useChat(chat);

    const spy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_sum',
            type: 'function',
            function: { name: 'record_summary', arguments: JSON.stringify({ summary: '平淡交谈。', timeStart: 't1', timeEnd: 't2' }) },
          },
          {
            id: 'tc_empty',
            type: 'function',
            function: { name: 'update_items', arguments: JSON.stringify({ add: [] }) },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: '确认本楼无物品变更。',
        toolCalls: [],
      });

    await summarizeFloor(1);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(chat[1].extra?.bbs_leaf?.text).toBe('平淡交谈。');
  });

  it('主 API 与 structuredOutputMode=off 批量补摘保持旧版宽容解析(接受字符串 n 与聊天楼号)', async () => {
    settings.apiSettings.structuredOutputMode = 'off';
    settings.apiSettings.summaryMaxRetries = 0;
    const { runStructuredBatchSummary } = await import('./structuredRunner');
    const floors = await runStructuredBatchSummary(
      {
        kind: 'main',
        label: 'main',
        send: async () =>
          JSON.stringify({
            floors: [
              { n: '5', summary: '第五楼摘要', timeStart: 1000, timeEnd: 1005 },
              { n: 7, summary: '第七楼摘要', timeStart: 't1', timeEnd: 't2' },
            ],
          }),
      },
      [{ role: 'user', content: 'batch' }],
      2,
    );
    expect(floors.map(f => f.summary)).toEqual(['第五楼摘要', '第七楼摘要']);
    expect(floors[0].timeStart).toBe('1000');
  });

  it('能力缓存按渠道密钥与协议配置隔离,同中转地址+模型不同 key 不互相污染', async () => {
    const chA: ApiChannel = { ...secondaryChannel, id: 'ch_a', key: 'sk-key-a' };
    const chB: ApiChannel = { ...secondaryChannel, id: 'ch_b', key: 'sk-key-b' };
    const chat = [msg(true), msg(false), msg(true), msg(false)];
    useChat(chat);

    const getChSpy = vi.spyOn(settings, 'getChannelForTask').mockReturnValueOnce(chA).mockReturnValueOnce(chB);
    const resSpy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockRejectedValueOnce(new ApiError('副 API 请求失败 (400): tools is not supported for this model', 400))
      .mockResolvedValueOnce({
        content: JSON.stringify({ summary: '渠道 A 降级成功。', timeStart: 't1', timeEnd: 't2' }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_b',
            type: 'function',
            function: { name: 'record_summary', arguments: JSON.stringify({ summary: '渠道 B 正常走 tools。', timeStart: 't2', timeEnd: 't3' }) },
          },
        ],
      });

    await summarizeFloor(1);
    await summarizeFloor(3);

    expect(getChSpy).toHaveBeenCalledTimes(2);
    expect(resSpy).toHaveBeenCalledTimes(3);
    expect(resSpy.mock.calls[2][2]?.protocol?.tools?.length).toBeGreaterThan(0);
    expect(chat[3].extra?.bbs_leaf?.text).toBe('渠道 B 正常走 tools。');
  });

  it('contentFallback 与 toolCalls 跨轮修复保留首轮有效域、不浪费重试、拦截跨轮计划冲突且不被旧草稿覆盖', async () => {
    settings.apiSettings.summaryMaxRetries = 2;
    const seedLeaf: LeafExtra = {
      id: 'leaf-seed-unify',
      text: '定下取钥匙计划。',
      delta: { plans: { add: [{ kind: 'plan', content: '拿到黄铜钥匙' }] } },
      timeStart: '2026/9/10 09:00',
      timeEnd: '2026/9/10 09:30',
      createdAt: 1,
      swipe: 0,
      v: 1,
    };
    const chat = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chat);

    const spy1 = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '拿到钥匙并完成计划。',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          items: { add: [{ name: '黄铜钥匙', qty: 1 }] },
          plans: { resolve: [{ id: 'p99', outcome: 'done' }] },
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_plan',
            type: 'function',
            function: { name: 'update_plans', arguments: JSON.stringify({ resolve: [{ id: 'p1', outcome: 'done', reason: '已完成' }] }) },
          },
        ],
      });

    await summarizeFloor(2);
    expect(spy1).toHaveBeenCalledTimes(2);
    expect(chat[2].extra?.bbs_leaf?.text).toBe('拿到钥匙并完成计划。');
    expect(memory.items.map(i => i.name)).toContain('黄铜钥匙');
    expect(memory.plans[0]).toMatchObject({ status: 'resolved', outcome: 'done' });

    spy1.mockRestore();

    const chat2 = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chat2);
    const spy2 = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_draft',
            type: 'function',
            function: { name: 'record_summary', arguments: JSON.stringify({ summary: '初稿缺结束时间', timeStart: 't1' }) },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '完整终稿含地图。',
          timeStart: 't1',
          timeEnd: 't2',
          items: { add: [{ name: '地下地图', qty: 1 }] },
          plans: { update: [{ id: 'p1', targetTime: '明天' }], resolve: [{ id: 'p99', outcome: 'done' }] },
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_conflict',
            type: 'function',
            function: { name: 'update_plans', arguments: JSON.stringify({ resolve: [{ id: 'p1', outcome: 'done', reason: '冲突了结' }] }) },
          },
        ],
      });

    await summarizeFloor(2);
    expect(spy2).toHaveBeenCalledTimes(3);
    expect(chat2[2].extra?.bbs_leaf?.text).toBe('完整终稿含地图。');
    expect(chat2[2].extra?.bbs_leaf?.timeEnd).toBe('t2');
    expect(memory.items.map(i => i.name)).toContain('地下地图');
    expect(chat2[2].extra?.bbs_leaf?.delta.plans?.resolve).toBeUndefined();
  });

  it('finishReason=length 截断不视作 ok:true,多轮修复不生成重复 call_0', async () => {
    settings.apiSettings.summaryMaxRetries = 2;
    const seedLeaf: LeafExtra = {
      id: 'leaf-seed-trunc',
      text: '定下取钥匙计划。',
      delta: { plans: { add: [{ kind: 'plan', content: '拿到黄铜钥匙' }] } },
      timeStart: 't0',
      timeEnd: 't0',
      createdAt: 1,
      swipe: 0,
      v: 1,
    };
    const chat = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chat);

    const seenMessages: client.ChatMsg[][] = [];
    const spy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockImplementationOnce(async (_ch, msgs) => {
        seenMessages.push([...msgs]);
        return {
          content: '',
          toolCalls: [
            {
              id: 'call_0',
              type: 'function',
              function: { name: 'record_summary', arguments: JSON.stringify({ summary: '林舟取到钥匙。', timeStart: 't1', timeEnd: 't2' }) },
            },
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'update_plans', arguments: JSON.stringify({ resolve: [{ id: 'p99', outcome: 'done', reason: '错号' }] }) },
            },
          ],
          finishReason: 'tool_calls',
        };
      })
      .mockImplementationOnce(async (_ch, msgs) => {
        seenMessages.push([...msgs]);
        return {
          content: '<thinking>我需要把 p99 改成 p1 但字数超限被截断',
          toolCalls: [],
          finishReason: 'length',
        };
      })
      .mockImplementationOnce(async (_ch, msgs) => {
        seenMessages.push([...msgs]);
        return {
          content: '',
          toolCalls: [
            {
              id: 'call_0',
              type: 'function',
              function: { name: 'update_plans', arguments: JSON.stringify({ resolve: [{ id: 'p1', outcome: 'done', reason: '已取到钥匙' }] }) },
            },
          ],
          finishReason: 'tool_calls',
        };
      });

    await summarizeFloor(2);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(memory.plans[0]).toMatchObject({ status: 'resolved', outcome: 'done' });
    spy.mockRestore();

    const chatDupId = [msg(true), msg(false)];
    useChat(chatDupId);
    const seenDupMsgs: client.ChatMsg[][] = [];
    const dupSpy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockImplementationOnce(async (_ch, msgs) => {
        seenDupMsgs.push([...msgs]);
        return {
          content: '',
          toolCalls: [{ id: 'call_0', type: 'function', function: { name: 'update_items', arguments: JSON.stringify({ add: [{ name: '钥匙', qty: 0 }] }) } }],
        };
      })
      .mockImplementationOnce(async (_ch, msgs) => {
        seenDupMsgs.push([...msgs]);
        return {
          content: '',
          toolCalls: [{ id: 'call_0', type: 'function', function: { name: 'update_items', arguments: JSON.stringify({ add: [{ name: '钥匙', qty: -1 }] }) } }],
        };
      })
      .mockImplementationOnce(async (_ch, msgs) => {
        seenDupMsgs.push([...msgs]);
        return {
          content: '',
          toolCalls: [
            { id: 'call_0', type: 'function', function: { name: 'record_summary', arguments: JSON.stringify({ summary: '补齐。', timeStart: 't1', timeEnd: 't2' }) } },
          ],
        };
      });

    await summarizeFloor(1);
    const lastMsgs = seenDupMsgs[2];
    const assistantCallIds = lastMsgs
      .filter((m): m is Extract<client.ChatMsg, { role: 'assistant' }> => m.role === 'assistant' && Boolean(m.tool_calls?.length))
      .flatMap(m => m.tool_calls!.map(tc => tc.id));
    expect(new Set(assistantCallIds).size).toBe(assistantCallIds.length);
    dupSpy.mockRestore();

    const chatSingleTrunc = [msg(true), msg(false)];
    useChat(chatSingleTrunc);
    settings.apiSettings.summaryMaxRetries = 1;
    const truncSpy = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_only_sum',
            type: 'function',
            function: { name: 'record_summary', arguments: JSON.stringify({ summary: '拿到钥匙。', timeStart: 't1', timeEnd: 't2' }) },
          },
        ],
        finishReason: 'length',
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_item',
            type: 'function',
            function: { name: 'update_items', arguments: JSON.stringify({ add: [{ name: '黄铜钥匙', qty: 1 }] }) },
          },
        ],
        finishReason: 'tool_calls',
      });

    await summarizeFloor(1);
    expect(truncSpy).toHaveBeenCalledTimes(2);
    expect(memory.items.map(i => i.name)).toContain('黄铜钥匙');
  });

  it('流式 HTTP 400 Bad Request 探测降级,首轮瞬时超时后次轮 400 仍可降级,非 Error 异常保留真实原因', async () => {
    settings.apiSettings.summaryMaxRetries = 0;
    const streamChannel: ApiChannel = { ...secondaryChannel, stream: true };
    vi.spyOn(settings, 'getChannelForTask').mockReturnValue(streamChannel);
    const chat = [msg(true), msg(false)];
    useChat(chat);

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('Bad Request', { status: 400 }))
      .mockResolvedValueOnce(
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ summary: '流式降级成功。', timeStart: 't1', timeEnd: 't2' }) } }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    await summarizeFloor(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondExtra = JSON.parse(JSON.parse(fetchMock.mock.calls[1][1]?.body as string).custom_include_body);
    expect(secondExtra.tools).toBeUndefined();
    expect(secondExtra.response_format).toEqual({ type: 'json_object' });
    expect(client.isCapabilityUnsupported(streamChannel.url, streamChannel.model, 'tools', client.channelCapabilityScope(streamChannel))).toBe(true);
    expect(chat[1].extra?.bbs_leaf?.text).toBe('流式降级成功。');

    resetCapabilityCache();
    settings.apiSettings.summaryMaxRetries = 1;
    vi.spyOn(settings, 'getChannelForTask').mockReturnValue(secondaryChannel);
    const chat2 = [msg(true), msg(false)];
    useChat(chat2);
    vi.spyOn(client, 'requestCompletionResult')
      .mockRejectedValueOnce(new ApiError('副 API 请求超时(>60秒)'))
      .mockRejectedValueOnce(new ApiError('副 API 请求失败 (400): tools is not supported for this model', 400))
      .mockResolvedValueOnce({
        content: JSON.stringify({ summary: '超时后次轮降级成功。', timeStart: 't1', timeEnd: 't2' }),
        toolCalls: [],
      });

    await summarizeFloor(1);
    expect(chat2[1].extra?.bbs_leaf?.text).toBe('超时后次轮降级成功。');

    const { runStructuredSummary, runStructuredResummary } = await import('./structuredRunner');
    settings.apiSettings.summaryMaxRetries = 0;
    await expect(
      runStructuredSummary(
        { kind: 'preset', label: 'preset', send: () => Promise.reject('酒馆助手连接中断') },
        [{ role: 'user', content: 'hi' }],
        {
          validationCtx: { hasTimeTags: true, openPlanCount: 0, lifeDetailCount: 0, knowledgeCount: 0, includeKnowledge: false, includeVars: false },
          useToolsAllowed: false,
        },
      ),
    ).rejects.toThrow('酒馆助手连接中断');

    await expect(
      runStructuredResummary(
        { kind: 'main', label: 'main', send: () => Promise.reject('主接口队列已满') },
        [{ role: 'user', content: 'hi' }],
        { level: 1 },
      ),
    ).rejects.toThrow('主接口队列已满');
  });

  it('contentFallback 修复轮替换旧草稿:不双倍叠加修改后的 items、不保留旧 plan 期限、不误拒重复合法 plan、且支持切回 toolCalls 修正', async () => {
    const seedLeaf: LeafExtra = {
      id: 'leaf-seed-cf-repair',
      text: '定下两项计划。',
      delta: {
        plans: {
          add: [
            { kind: 'plan', content: '去码头接应' },
            { kind: 'plan', content: '取回档案室钥匙' },
          ],
        },
      },
      timeStart: '2026/9/10 09:00',
      timeEnd: '2026/9/10 09:30',
      createdAt: 1,
      swipe: 0,
      v: 1,
    };

    settings.apiSettings.summaryMaxRetries = 1;
    const chatA = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chatA);
    const spyA = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '初稿',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          items: { add: [{ name: '金币', qty: 10 }] },
          plans: { update: [{ id: 'p1', targetTime: '明天' }], resolve: [{ id: 'p99', outcome: 'done', reason: '错号' }] },
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '修正稿',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          items: { add: [{ name: '金币', qty: 5 }] },
          plans: { update: [{ id: 'p1', targetTime: '后天' }], resolve: [{ id: 'p2', outcome: 'done', reason: '已取回' }] },
        }),
        toolCalls: [],
      });

    await summarizeFloor(2);
    expect(spyA).toHaveBeenCalledTimes(2);
    expect(chatA[2].extra?.bbs_leaf?.text).toBe('修正稿');
    expect(chatA[2].extra?.bbs_leaf?.delta.items?.add).toEqual([{ name: '金币', qty: 5 }]);
    expect(memory.items).toEqual([expect.objectContaining({ name: '金币', qty: 5 })]);
    expect(memory.plans[0]).toMatchObject({ content: '去码头接应', status: 'open', targetTime: '后天' });
    expect(memory.plans[1]).toMatchObject({ content: '取回档案室钥匙', status: 'resolved', outcome: 'done' });
    spyA.mockRestore();

    settings.apiSettings.summaryMaxRetries = 2;
    const chatB = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chatB);
    const spyB = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '初稿',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          items: { add: [{ name: '黄铜钥匙', qty: 0 }] },
          plans: { resolve: [{ id: 'p1', outcome: 'done', reason: '已完成' }] },
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '修正稿',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          items: { add: [{ name: '黄铜钥匙', qty: 1 }] },
          plans: { resolve: [{ id: 'p1', outcome: 'done', reason: '已完成' }] },
        }),
        toolCalls: [],
      });

    await summarizeFloor(2);
    expect(spyB).toHaveBeenCalledTimes(2);
    expect(memory.items).toEqual([expect.objectContaining({ name: '黄铜钥匙', qty: 1 })]);
    expect(memory.plans[0]).toMatchObject({ content: '去码头接应', status: 'resolved', outcome: 'done' });
    spyB.mockRestore();

    settings.apiSettings.summaryMaxRetries = 1;
    const chatC = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chatC);
    const spyC = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '初稿',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          plans: { update: [{ id: 'p1', targetTime: '明天' }], resolve: [{ id: 'p99', outcome: 'done', reason: '错号' }] },
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_plan_fix',
            type: 'function',
            function: {
              name: 'update_plans',
              arguments: JSON.stringify({
                update: [{ id: 'p1', targetTime: '后天' }],
                resolve: [{ id: 'p2', outcome: 'done', reason: '已取回' }],
              }),
            },
          },
        ],
      });

    await summarizeFloor(2);
    expect(spyC).toHaveBeenCalledTimes(2);
    expect(chatC[2].extra?.bbs_leaf?.text).toBe('初稿');
    expect(memory.plans[0]).toMatchObject({ content: '去码头接应', status: 'open', targetTime: '后天' });
    expect(memory.plans[1]).toMatchObject({ content: '取回档案室钥匙', status: 'resolved', outcome: 'done' });
    spyC.mockRestore();

    settings.apiSettings.summaryMaxRetries = 2;
    const chatD = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chatD);
    const spyD = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_sum',
            type: 'function',
            function: {
              name: 'record_summary',
              arguments: JSON.stringify({ summary: '完成第一项计划并拾取钥匙。', timeStart: 't1', timeEnd: 't2' }),
            },
          },
          {
            id: 'tc_plan_ok',
            type: 'function',
            function: {
              name: 'update_plans',
              arguments: JSON.stringify({ resolve: [{ id: 'p1', outcome: 'done', reason: '已接应' }] }),
            },
          },
          {
            id: 'tc_item_bad',
            type: 'function',
            function: { name: 'update_items', arguments: JSON.stringify({ add: [{ name: '黄铜钥匙', qty: 0 }] }) },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_plan_repeat',
            type: 'function',
            function: {
              name: 'update_plans',
              arguments: JSON.stringify({ resolve: [{ id: 'p1', outcome: 'done', reason: '已接应' }] }),
            },
          },
          {
            id: 'tc_item_ok',
            type: 'function',
            function: { name: 'update_items', arguments: JSON.stringify({ add: [{ name: '黄铜钥匙', qty: 1 }] }) },
          },
        ],
      });

    await summarizeFloor(2);
    expect(spyD).toHaveBeenCalledTimes(2);
    expect(chatD[2].extra?.bbs_leaf?.delta.plans?.resolve).toHaveLength(1);
    expect(memory.items).toEqual([expect.objectContaining({ name: '黄铜钥匙', qty: 1 })]);
    expect(memory.plans[0]).toMatchObject({ content: '去码头接应', status: 'resolved', outcome: 'done' });
  });

  it('contentFallback 切回 toolCalls 修复时已提交工具整域覆盖失败草稿,不双倍叠加 items/vars/plans.add/scenes,且保留 3 轮与非字符串 summary 兜底', async () => {
    const seedLeaf: LeafExtra = {
      id: 'leaf-seed-domain-override',
      text: '初始状态。',
      delta: {
        varOps: [{ op: 'set', path: 'hp', value: 100 }],
        plans: { add: [{ kind: 'plan', content: '去码头接应' }] },
      },
      timeStart: '2026/9/10 09:00',
      timeEnd: '2026/9/10 09:30',
      createdAt: 1,
      swipe: 0,
      v: 1,
    };

    settings.apiSettings.summaryMaxRetries = 1;
    const chat1 = [msg(false, { extra: { bbs_leaf: seedLeaf } }), msg(true), msg(false)];
    useChat(chat1);
    const spy1 = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '在码头拿到补给。',
          timeStart: '2026/9/10 10:00',
          timeEnd: '2026/9/10 10:05',
          items: { add: [{ name: '金币', qty: 10, desc: '战利品' }, { name: '钥匙', qty: 0 }] },
          scenes: { add: [{ path: ['港', '码头'], desc: '旧描述' }] },
          plans: { add: [{ kind: 'plan', content: '明天去码头' }] },
          vars: [{ op: 'add', path: 'hp', delta: 10 }],
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_items',
            type: 'function',
            function: {
              name: 'update_items',
              arguments: JSON.stringify({ add: [{ name: '金币', qty: 5 }, { name: '钥匙', qty: 1 }] }),
            },
          },
          {
            id: 'tc_scenes',
            type: 'function',
            function: { name: 'update_scenes', arguments: JSON.stringify({ add: [{ path: ['港', '码头'], desc: '新描述' }] }) },
          },
          {
            id: 'tc_plans',
            type: 'function',
            function: { name: 'update_plans', arguments: JSON.stringify({ add: [{ kind: 'plan', content: '后天去码头' }] }) },
          },
          {
            id: 'tc_vars',
            type: 'function',
            function: { name: 'update_vars', arguments: JSON.stringify({ ops: [{ op: 'add', path: 'hp', delta: 5 }] }) },
          },
        ],
      });

    await summarizeFloor(2);
    expect(spy1).toHaveBeenCalledTimes(2);
    expect(chat1[2].extra?.bbs_leaf?.text).toBe('在码头拿到补给。');
    expect(memory.items).toEqual([
      expect.objectContaining({ name: '金币', qty: 5 }),
      expect.objectContaining({ name: '钥匙', qty: 1 }),
    ]);
    expect(memory.scenes.find(s => s.name === '码头')?.desc).toBe('新描述');
    expect(memory.plans.filter(p => p.status === 'open').map(p => p.content)).toEqual(['去码头接应', '后天去码头']);
    expect(memory.vars.hp).toBe(105);
    spy1.mockRestore();

    settings.apiSettings.summaryMaxRetries = 2;
    const chat2 = [msg(true), msg(false)];
    useChat(chat2);
    const spy2 = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: JSON.stringify({
          summary: '三轮初稿。',
          timeStart: 't1',
          timeEnd: 't2',
          items: { add: [{ name: '钥匙', qty: 0 }] },
        }),
        toolCalls: [],
      })
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          { id: 'tc_bad', type: 'function', function: { name: 'update_items', arguments: JSON.stringify({ add: [{ name: '钥匙', qty: -1 }] }) } },
        ],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({ items: { add: [{ name: '钥匙', qty: 1 }] } }),
        toolCalls: [],
      });

    await summarizeFloor(1);
    expect(spy2).toHaveBeenCalledTimes(3);
    expect(chat2[1].extra?.bbs_leaf?.text).toBe('三轮初稿。');
    expect(memory.items).toEqual([expect.objectContaining({ name: '钥匙', qty: 1 })]);
    spy2.mockRestore();

    settings.apiSettings.summaryMaxRetries = 1;
    const chat3 = [msg(true), msg(false)];
    useChat(chat3);
    const spy3 = vi
      .spyOn(client, 'requestCompletionResult')
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'tc_sum_partial',
            type: 'function',
            function: { name: 'record_summary', arguments: JSON.stringify({ summary: '首轮部分摘要。' }) },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({ summary: 123, items: { add: [{ name: '长剑', qty: 1 }] } }),
        toolCalls: [],
      });

    await summarizeFloor(1);
    expect(spy3).toHaveBeenCalledTimes(2);
    expect(chat3[1].extra?.bbs_leaf?.text).toBe('首轮部分摘要。');
  });
});



