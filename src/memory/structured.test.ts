import { describe, expect, it } from 'vitest';
import type { ToolCall } from '@/api/client';
import {
  BATCH_SUMMARY_RESPONSE_FORMAT,
  buildSummaryToolDirective,
  buildSummaryTools,
  buildTextRepairMessage,
  buildToolRepairMessages,
  JSON_MODE_DIRECTIVE,
  mergeAndValidateSummaryToolCalls,
  mergeSummaryDeltas,
  parseQueryRewriteJson,
  QUERY_REWRITE_JSON_DIRECTIVE,
  QUERY_REWRITE_RESPONSE_FORMAT,
  RESUMMARY_RESPONSE_FORMAT,
  SUMMARY_TOOL_NAMES,
  validateBatchFloors,
  validateResummary,
  validateSummaryDelta,
  type SummaryValidationContext,
} from './structured';

const baseCtx: SummaryValidationContext = {
  hasTimeTags: false,
  openPlanCount: 2,
  lifeDetailCount: 2,
  knowledgeCount: 2,
  includeKnowledge: true,
  includeVars: true,
};

function toolCall(id: string, name: string, args: unknown): ToolCall {
  return {
    id,
    type: 'function',
    function: {
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
    },
  };
}

describe('buildSummaryTools 与固定 ResponseFormat', () => {
  it('按开关精确控制 record_summary 时间字段、update_knowledge 与 update_vars', () => {
    const full = buildSummaryTools({ hasTimeTags: false, includeKnowledge: true, includeVars: true });
    expect(full.map(t => t.function.name)).toEqual([...SUMMARY_TOOL_NAMES]);
    const recFull = full.find(t => t.function.name === 'record_summary')!;
    expect((recFull.function.parameters.required as string[])).toEqual(['summary', 'timeStart', 'timeEnd']);
    expect(recFull.function.parameters.properties).toHaveProperty('timeStart');
    expect(recFull.function.parameters.properties).toHaveProperty('timeEnd');

    const minimal = buildSummaryTools({ hasTimeTags: true, includeKnowledge: false, includeVars: false });
    expect(minimal.map(t => t.function.name)).not.toContain('update_knowledge');
    expect(minimal.map(t => t.function.name)).not.toContain('update_vars');
    const recMin = minimal.find(t => t.function.name === 'record_summary')!;
    expect((recMin.function.parameters.required as string[])).toEqual(['summary']);
    expect(recMin.function.parameters.properties).not.toHaveProperty('timeStart');
    expect(recMin.function.parameters.properties).not.toHaveProperty('timeEnd');
  });

  it('稀疏域工具不启用 strict:true,且 update_life_details 不暴露 tier', () => {
    const tools = buildSummaryTools({ hasTimeTags: false, includeKnowledge: true, includeVars: true });
    for (const tool of tools) {
      expect(tool.function.strict).toBeUndefined();
    }
    const life = tools.find(t => t.function.name === 'update_life_details')!;
    const props = life.function.parameters.properties as Record<string, { items?: { properties?: Record<string, unknown> } }>;
    expect(props.update.items?.properties).not.toHaveProperty('tier');
    expect(props.add.items?.properties).not.toHaveProperty('tier');
  });

  it('update_npcs 好感字段使用显式 type 的 anyOf(integer enum | null),且 update_knowledge.add.who 说明下游忽略非名册角色', () => {
    const tools = buildSummaryTools({ hasTimeTags: false, includeKnowledge: true, includeVars: true });
    const npcsTool = tools.find(t => t.function.name === 'update_npcs')!;
    const npcProps = npcsTool.function.parameters.properties as Record<
      string,
      { items?: { properties?: Record<string, Record<string, unknown>> } }
    >;
    for (const bucket of ['add', 'update'] as const) {
      for (const field of ['affinityInner', 'affinityOuter'] as const) {
        const schema = npcProps[bucket].items?.properties?.[field];
        expect(schema).toBeDefined();
        expect(schema).not.toHaveProperty('enum');
        expect(schema?.anyOf).toEqual([
          { type: 'integer', enum: [-2, -1, 0, 1, 2] },
          { type: 'null' },
        ]);
      }
    }

    const knowledgeTool = tools.find(t => t.function.name === 'update_knowledge')!;
    const knowledgeProps = knowledgeTool.function.parameters.properties as {
      add: { items: { properties: { who: { description?: string } } } };
    };
    expect(knowledgeProps.add.items.properties.who.description).toContain('下游忽略');
  });

  it('固定形状 schema 均启用 strict:true 且 batch 不带 minItems/maxItems', () => {
    for (const fmt of [RESUMMARY_RESPONSE_FORMAT, BATCH_SUMMARY_RESPONSE_FORMAT, QUERY_REWRITE_RESPONSE_FORMAT]) {
      expect(fmt.type).toBe('json_schema');
      if (fmt.type === 'json_schema') {
        expect(fmt.json_schema.strict).toBe(true);
        expect(fmt.json_schema.schema.additionalProperties).toBe(false);
      }
    }
    if (BATCH_SUMMARY_RESPONSE_FORMAT.type === 'json_schema') {
      const floorsSchema = (BATCH_SUMMARY_RESPONSE_FORMAT.json_schema.schema.properties as Record<string, Record<string, unknown>>).floors;
      expect(floorsSchema).not.toHaveProperty('minItems');
      expect(floorsSchema).not.toHaveProperty('maxItems');
    }
    // JSON 模式指令须显式含 "JSON" 字样,避免 OpenAI/DeepSeek json_object 400
    expect(JSON_MODE_DIRECTIVE).toContain('JSON');
    expect(QUERY_REWRITE_JSON_DIRECTIVE).toContain('JSON');
    expect(buildSummaryToolDirective(false)).toContain('timeStart');
    expect(buildSummaryToolDirective(true)).toContain('无需传 timeStart/timeEnd');
  });
});

describe('mergeAndValidateSummaryToolCalls:并行域工具归并', () => {
  it('正确合并并行调用的全部 10 个域工具,并支持 valueJson 与重复域调用叠加', () => {
    const calls: ToolCall[] = [
      toolCall('tc1', 'record_summary', {
        summary: '林舟在档案室从艾琳手里接过黄铜钥匙。',
        timeStart: '2026/9/10 09:00',
        timeEnd: '2026/9/10 09:15',
        location: '档案室',
        locationPath: ['王都', '档案室'],
      }),
      toolCall('tc2', 'update_scene_focus', {
        situation: '林舟与艾琳在档案室核对卷宗。',
        participants: ['林舟', '艾琳'],
        pendingBeat: '准备前往地下金库。',
      }),
      toolCall('tc3', 'update_protagonist', { outfit: '黑色大衣', condition: '' }),
      toolCall('tc4', 'update_items', { add: [{ name: '黄铜钥匙', qty: 1, carried: true }] }),
      toolCall('tc5', 'update_items', { add: [{ name: '手电筒', qty: 1 }], remove: ['旧地图'] }),
      toolCall('tc6', 'update_scenes', {
        add: [{ path: ['王都', '档案室'], desc: '石砌旧档案室' }],
        reparent: [{ node: ['旧亭'], newPath: ['王都', '旧亭'] }],
      }),
      toolCall('tc7', 'update_npcs', {
        update: [{ name: '艾琳', affinityInner: 1, affinityOuter: null, affinityNote: '交出钥匙表示初步信任' }],
      }),
      toolCall('tc8', 'update_plans', {
        add: [{ kind: 'plan', content: '打开地下金库', targetTime: '今晚' }],
        update: [{ id: 'p1', targetTime: '明天上午' }],
        resolve: [{ id: 'p2', outcome: 'done', reason: '已取到钥匙' }],
      }),
      toolCall('tc9', 'update_life_details', {
        add: [{ subject: '艾琳', text: '喝茶不加糖', topics: ['饮食'], anchors: ['茶'] }],
        update: [{ id: 'd1', text: '习惯早起' }],
        archive: ['d2'],
      }),
      toolCall('tc10', 'update_knowledge', {
        add: [{ who: '艾琳', text: '知道林舟来查档案' }, { who: '路人甲', text: '非名册角色由下游过滤' }],
        update: [{ id: 'k1', text: '确认林舟是王室密使' }],
        remove: ['k2'],
      }),
      toolCall('tc11', 'update_vars', {
        ops: [
          { op: 'add', path: '信任度', delta: 5 },
          { op: 'set', path: '标记.档案室', value: true },
          { op: 'assign', path: '阵营', key: '档案局', valueJson: '{"态度":"合作","声望":20}' },
        ],
      }),
    ];

    const out = mergeAndValidateSummaryToolCalls(calls, '<thinking>核对完成</thinking>', baseCtx);
    expect(out.kind).toBe('toolCalls');
    if (out.kind !== 'toolCalls') return;
    expect(out.validToolCallIds.size).toBe(11);
    expect(out.ok).toBe(true);

    expect(out.validatedDelta).toEqual({
      summary: '林舟在档案室从艾琳手里接过黄铜钥匙。',
      timeStart: '2026/9/10 09:00',
      timeEnd: '2026/9/10 09:15',
      location: '档案室',
      locationPath: ['王都', '档案室'],
      sceneFocus: {
        situation: '林舟与艾琳在档案室核对卷宗。',
        participants: ['林舟', '艾琳'],
        pendingBeat: '准备前往地下金库。',
      },
      protagonist: { outfit: '黑色大衣', condition: '' },
      items: {
        add: [
          { name: '黄铜钥匙', qty: 1, carried: true },
          { name: '手电筒', qty: 1 },
        ],
        remove: ['旧地图'],
      },
      scenes: {
        add: [{ path: ['王都', '档案室'], desc: '石砌旧档案室' }],
        reparent: [{ node: ['旧亭'], newPath: ['王都', '旧亭'] }],
      },
      npcs: {
        update: [{ name: '艾琳', affinityInner: 1, affinityOuter: null, affinityNote: '交出钥匙表示初步信任' }],
      },
      plans: {
        add: [{ kind: 'plan', content: '打开地下金库', targetTime: '今晚' }],
        update: [{ id: 'p1', targetTime: '明天上午' }],
        resolve: [{ id: 'p2', outcome: 'done', reason: '已取到钥匙' }],
      },
      lifeDetails: {
        add: [{ subject: '艾琳', text: '喝茶不加糖', topics: ['饮食'], anchors: ['茶'] }],
        update: [{ id: 'd1', text: '习惯早起' }],
        archive: ['d2'],
      },
      knowledge: {
        add: [
          { who: '艾琳', text: '知道林舟来查档案' },
          { who: '路人甲', text: '非名册角色由下游过滤' },
        ],
        update: [{ id: 'k1', text: '确认林舟是王室密使' }],
        remove: ['k2'],
      },
      vars: [
        { op: 'add', path: '信任度', delta: 5 },
        { op: 'set', path: '标记.档案室', value: true },
        { op: 'assign', path: '阵营', key: '档案局', value: { 态度: '合作', 声望: 20 } },
      ],
    });
  });

  it('update_scene_focus 传 clear:true 时规整为 sceneFocus:null', () => {
    const out = mergeAndValidateSummaryToolCalls(
      [
        toolCall('tc1', 'record_summary', { summary: '众人各自散去。', timeStart: 't1', timeEnd: 't2' }),
        toolCall('tc2', 'update_scene_focus', { clear: true }),
      ],
      '',
      baseCtx,
    );
    expect(out.kind).toBe('toolCalls');
    if (out.kind === 'toolCalls') {
      expect(out.ok).toBe(true);
      expect(out.validatedDelta.sceneFocus).toBeNull();
    }
  });

  it('模型未调工具但正文含合法 JSON 时自动回退解析', () => {
    const raw = '<thinking>ok</thinking>{"summary":"正文兜底摘要","timeStart":"t1","timeEnd":"t2"}';
    const out = mergeAndValidateSummaryToolCalls([], raw, baseCtx);
    expect(out.kind).toBe('contentFallback');
    if (out.kind !== 'contentFallback') return;
    expect(out.result.ok).toBe(true);
    if (out.result.ok) expect(out.result.value.summary).toBe('正文兜底摘要');
  });

  it('修复轮(requireSummary:false)只提交修复的域工具即可通过校验', () => {
    const out = mergeAndValidateSummaryToolCalls(
      [toolCall('tc_fix', 'update_plans', { resolve: [{ id: 'p1', outcome: 'done' }] })],
      '',
      baseCtx,
      { requireSummary: false },
    );
    expect(out.kind).toBe('toolCalls');
    if (out.kind !== 'toolCalls') return;
    expect(out.ok).toBe(true);
    expect(out.validToolCallIds.has('tc_fix')).toBe(true);
    const merged = mergeSummaryDeltas(
      { summary: '已有摘要', timeStart: 't1', timeEnd: 't2', items: { add: [{ name: '钥匙', qty: 1 }] } },
      out.validatedDelta,
    );
    expect(merged.summary).toBe('已有摘要');
    expect(merged.items?.add).toHaveLength(1);
    expect(merged.plans?.resolve).toEqual([{ id: 'p1', outcome: 'done' }]);
  });

  it('record_summary 缺少时间时把已校验字段留在 recordSummaryPartial,修复轮仅补时间可复用', () => {
    const turn1 = mergeAndValidateSummaryToolCalls(
      [
        toolCall('tc_sum', 'record_summary', { summary: '林舟拿到黄铜钥匙。', location: '档案室', locationPath: ['王都', '档案室'] }),
        toolCall('tc_item', 'update_items', { add: [{ name: '黄铜钥匙', qty: 1 }] }),
      ],
      '',
      baseCtx,
    );
    expect(turn1.kind).toBe('toolCalls');
    if (turn1.kind !== 'toolCalls') return;
    expect(turn1.ok).toBe(false);
    expect(turn1.validToolCallIds.has('tc_sum')).toBe(false);
    expect(turn1.validToolCallIds.has('tc_item')).toBe(true);
    expect(turn1.validatedDelta).toEqual({ items: { add: [{ name: '黄铜钥匙', qty: 1 }] } });
    expect(turn1.recordSummaryPartial).toEqual({
      summary: '林舟拿到黄铜钥匙。',
      location: '档案室',
      locationPath: ['王都', '档案室'],
    });

    const turn2 = mergeAndValidateSummaryToolCalls(
      [toolCall('tc_time_fix', 'record_summary', { timeStart: '2026/9/10 10:00', timeEnd: '2026/9/10 10:05' })],
      '',
      baseCtx,
      { requireSummary: true, existingRecordSummary: turn1.recordSummaryPartial },
    );
    expect(turn2.kind).toBe('toolCalls');
    if (turn2.kind !== 'toolCalls') return;
    expect(turn2.ok).toBe(true);
    expect(turn2.validToolCallIds.has('tc_time_fix')).toBe(true);
    expect(turn2.validatedDelta).toEqual({
      summary: '林舟拿到黄铜钥匙。',
      location: '档案室',
      locationPath: ['王都', '档案室'],
      timeStart: '2026/9/10 10:00',
      timeEnd: '2026/9/10 10:05',
    });
  });
});

describe('边界校验器:拦截非法字段并精确定位', () => {
  it('拦截越界短序号、非法好感档位、同计划 update+resolve 冲突、非正数量与坏 valueJson', () => {
    const res = validateSummaryDelta(
      {
        summary: '测试摘要',
        timeStart: 't1',
        timeEnd: 't2',
        items: { add: [{ name: '药水', qty: 0 }] },
        npcs: { update: [{ name: '艾琳', affinityInner: 80, affinityOuter: '友善' }] },
        plans: {
          update: [{ id: 'p1', targetTime: '明天' }],
          resolve: [{ id: 'p1', outcome: 'done' }, { id: 'p9', outcome: 'invalid' }],
        },
        lifeDetails: { update: [{ id: 'd9', text: '越界' }] },
        knowledge: { remove: ['k9'] },
        vars: [{ op: 'set', path: 'x', valueJson: '{bad json' }],
      },
      baseCtx,
    );

    expect(res.ok).toBe(false);
    if (res.ok) return;
    const paths = res.issues.map(i => i.path);
    expect(paths).toContain('items.add[0].qty');
    expect(paths).toContain('npcs.update[0].affinityInner');
    expect(paths).toContain('npcs.update[0].affinityOuter');
    expect(paths).toContain('plans.resolve[0]');
    expect(paths).toContain('plans.resolve[1].id');
    expect(paths).toContain('lifeDetails.update[0].id');
    expect(paths).toContain('knowledge.remove[0]');
    expect(paths).toContain('vars[0].valueJson');
    expect(res.partial?.summary).toBe('测试摘要');
  });

  it('缺少 record_summary 或参数解析失败时生成精准的 role:tool 局部修复消息', () => {
    const calls: ToolCall[] = [
      toolCall('tc_ok', 'update_items', { add: [{ name: '钥匙', qty: 1 }] }),
      toolCall('tc_bad_plan', 'update_plans', { resolve: [{ id: 'p9', outcome: 'done' }] }),
      toolCall('tc_bad_json', 'update_npcs', '{broken'),
    ];
    const out = mergeAndValidateSummaryToolCalls(calls, '', baseCtx);
    expect(out.kind).toBe('toolCalls');
    if (out.kind !== 'toolCalls') return;
    expect(out.ok).toBe(false);

    expect(out.validToolCallIds.has('tc_ok')).toBe(true);
    expect(out.validToolCallIds.has('tc_bad_plan')).toBe(false);
    expect(out.validToolCallIds.has('tc_bad_json')).toBe(false);
    expect(out.issues.some(i => i.path === 'record_summary')).toBe(true);

    const repairMsgs = buildToolRepairMessages(calls, out.validToolCallIds, out.issues);
    expect(repairMsgs).toHaveLength(4);
    expect(repairMsgs[0]).toEqual({
      role: 'tool',
      tool_call_id: 'tc_ok',
      name: 'update_items',
      content: JSON.stringify({ ok: true }),
    });
    expect(repairMsgs[1].role).toBe('tool');
    if (repairMsgs[1].role === 'tool') {
      expect(JSON.parse(repairMsgs[1].content)).toMatchObject({ ok: false });
      expect(repairMsgs[1].content).toContain('p1..p2');
    }
    expect(repairMsgs[2].role).toBe('tool');
    if (repairMsgs[2].role === 'tool') {
      expect(JSON.parse(repairMsgs[2].content)).toMatchObject({ ok: false });
    }
    expect(repairMsgs[3].role).toBe('user');
    expect(repairMsgs[3].content).toContain('record_summary');
    expect(repairMsgs[3].content).toContain('不要重复调用已返回 ok:true 的工具');
  });

  it('跨调用 update_plans 冲突(同轮双调用与跨轮修复)拒绝冲突调用并标记 toolCallId', () => {
    const sameTurnCalls: ToolCall[] = [
      toolCall('tc_sum', 'record_summary', { summary: '测试冲突', timeStart: 't1', timeEnd: 't2' }),
      toolCall('tc_upd', 'update_plans', { update: [{ id: 'p1', targetTime: '明天' }] }),
      toolCall('tc_res', 'update_plans', { resolve: [{ id: 'p1', outcome: 'done' }] }),
    ];
    const sameTurn = mergeAndValidateSummaryToolCalls(sameTurnCalls, '', baseCtx);
    expect(sameTurn.kind).toBe('toolCalls');
    if (sameTurn.kind !== 'toolCalls') return;
    expect(sameTurn.ok).toBe(false);
    expect(sameTurn.validToolCallIds.has('tc_sum')).toBe(true);
    expect(sameTurn.validToolCallIds.has('tc_upd')).toBe(true);
    expect(sameTurn.validToolCallIds.has('tc_res')).toBe(false);
    expect(sameTurn.validatedDelta.plans).toEqual({ update: [{ id: 'p1', targetTime: '明天' }] });
    expect(sameTurn.issues).toEqual([
      expect.objectContaining({ toolCallId: 'tc_res', toolName: 'update_plans' }),
    ]);
    const repairMsgs = buildToolRepairMessages(sameTurnCalls, sameTurn.validToolCallIds, sameTurn.issues);
    expect(repairMsgs[1]).toMatchObject({ role: 'tool', tool_call_id: 'tc_upd', content: '{"ok":true}' });
    expect(repairMsgs[2]).toMatchObject({ role: 'tool', tool_call_id: 'tc_res' });
    if (repairMsgs[2].role === 'tool') {
      expect(JSON.parse(repairMsgs[2].content)).toMatchObject({ ok: false });
      expect(repairMsgs[2].content).toContain('p1');
    }

    const reverseCalls: ToolCall[] = [
      toolCall('tc_sum', 'record_summary', { summary: '反向冲突', timeStart: 't1', timeEnd: 't2' }),
      toolCall('tc_res', 'update_plans', { resolve: [{ id: 'p1', outcome: 'done' }] }),
      toolCall('tc_upd', 'update_plans', { update: [{ id: 'p1', targetTime: '明天' }] }),
    ];
    const reversed = mergeAndValidateSummaryToolCalls(reverseCalls, '', baseCtx);
    expect(reversed.kind).toBe('toolCalls');
    if (reversed.kind !== 'toolCalls') return;
    expect(reversed.ok).toBe(false);
    expect(reversed.validToolCallIds.has('tc_res')).toBe(true);
    expect(reversed.validToolCallIds.has('tc_upd')).toBe(false);
    expect(reversed.validatedDelta.plans).toEqual({ resolve: [{ id: 'p1', outcome: 'done' }] });
    expect(reversed.issues).toEqual([
      expect.objectContaining({ toolCallId: 'tc_upd', toolName: 'update_plans' }),
    ]);

    const crossTurnCalls: ToolCall[] = [
      toolCall('tc_res_cross', 'update_plans', { resolve: [{ id: 'p1', outcome: 'done' }] }),
    ];
    const crossTurn = mergeAndValidateSummaryToolCalls(crossTurnCalls, '', baseCtx, {
      requireSummary: false,
      existingPlans: { update: [{ id: 'p1', targetTime: '明天' }] },
    });
    expect(crossTurn.kind).toBe('toolCalls');
    if (crossTurn.kind !== 'toolCalls') return;
    expect(crossTurn.ok).toBe(false);
    expect(crossTurn.validToolCallIds.has('tc_res_cross')).toBe(false);
    expect(crossTurn.validatedDelta.plans).toBeUndefined();
    expect(crossTurn.issues).toEqual([
      expect.objectContaining({ toolCallId: 'tc_res_cross', toolName: 'update_plans' }),
    ]);
    const crossRepairMsgs = buildToolRepairMessages(crossTurnCalls, crossTurn.validToolCallIds, crossTurn.issues);
    expect(crossRepairMsgs[0]).toMatchObject({ role: 'tool', tool_call_id: 'tc_res_cross' });
    if (crossRepairMsgs[0].role === 'tool') {
      expect(JSON.parse(crossRepairMsgs[0].content)).toMatchObject({ ok: false });
      expect(crossRepairMsgs[0].content).toContain('p1');
    }
  });

  it('includeKnowledge=false 时静默忽略模型硬塞的 knowledge 而不报错', () => {
    const res = validateSummaryDelta(
      {
        summary: '简单对话。',
        timeStart: 't1',
        timeEnd: 't2',
        knowledge: { update: [{ id: 'k99', text: '忽略' }] },
      },
      { ...baseCtx, includeKnowledge: false, knowledgeCount: 0 },
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.knowledge).toBeUndefined();
  });

  it('buildTextRepairMessage 输出精准路径清单', () => {
    const msg = buildTextRepairMessage([{ path: 'floors', message: '长度必须等于 3' }], 'batch');
    expect(msg.role).toBe('user');
    expect(msg.content).toContain('floors: 长度必须等于 3');
    expect(msg.content).toContain('floors 数组');
  });
});

describe('validateBatchFloors / validateResummary / parseQueryRewriteJson', () => {
  it('validateBatchFloors 校验精确楼数与每楼非空 summary', () => {
    expect(
      validateBatchFloors(
        {
          thinking: 'ok',
          floors: [
            { n: 1, summary: '第一楼摘要', timeStart: 't1', timeEnd: 't2' },
            { n: 2, summary: '第二楼摘要', timeStart: 't2', timeEnd: 't3' },
          ],
        },
        2,
      ),
    ).toEqual({
      ok: true,
      value: {
        floors: [
          { n: 1, summary: '第一楼摘要', timeStart: 't1', timeEnd: 't2' },
          { n: 2, summary: '第二楼摘要', timeStart: 't2', timeEnd: 't3' },
        ],
      },
    });

    const wrongLen = validateBatchFloors({ floors: [{ n: 1, summary: '只有一楼' }] }, 2);
    expect(wrongLen.ok).toBe(false);
    if (!wrongLen.ok) {
      expect(wrongLen.issues[0].path).toBe('floors');
      expect(wrongLen.partial?.floors).toHaveLength(1);
    }

    const emptySummary = validateBatchFloors({ floors: [{ n: 1, summary: '   ' }] }, 1);
    expect(emptySummary.ok).toBe(false);
  });

  it('validateResummary 校验非空 summary', () => {
    expect(validateResummary({ thinking: 'checked', summary: '合并总结' })).toEqual({
      ok: true,
      value: { summary: '合并总结' },
    });
    expect(validateResummary({ summary: '' }).ok).toBe(false);
    expect(validateResummary(null).ok).toBe(false);
  });

  it('parseQueryRewriteJson 解析并去重清洗 JSON,对纯文本 INTENT/Q 返回 null 以便回退', () => {
    expect(
      parseQueryRewriteJson(
        '```json\n{"intent":"「林舟追问钥匙下落」","queries":["林舟 钥匙","林舟 钥匙"," 档案室 艾琳 "]}\n```',
      ),
    ).toEqual({
      intent: '「林舟追问钥匙下落」',
      queries: ['林舟 钥匙', '档案室 艾琳'],
    });
    expect(parseQueryRewriteJson('INTENT: 追问钥匙\nQ1: 林舟 钥匙')).toBeNull();
    expect(parseQueryRewriteJson('{"intent":"","queries":[]}')).toBeNull();
  });
});

describe('schema 与边界校验回归', () => {
  it('update_vars 参数均声明显式 type/anyOf,且 schema 与提示词关键约束对齐', () => {
    const tools = buildSummaryTools({ hasTimeTags: false, includeKnowledge: true, includeVars: true });
    const varsTool = tools.find(t => t.function.name === 'update_vars')!;
    const opProps = (varsTool.function.parameters.properties as {
      ops: { items: { properties: Record<string, { type?: string; anyOf?: unknown[]; description?: string }> } };
    }).ops.items.properties;
    for (const key of ['op', 'path', 'key', 'value', 'valueJson', 'delta']) {
      expect(Boolean(opProps[key].type || opProps[key].anyOf?.length)).toBe(true);
    }

    const lifeTool = tools.find(t => t.function.name === 'update_life_details')!;
    const lifeAddReq = (lifeTool.function.parameters.properties as { add: { items: { required?: string[] } } }).add.items.required;
    expect(lifeAddReq).toContain('subject');

    const plansTool = tools.find(t => t.function.name === 'update_plans')!;
    const planResReq = (plansTool.function.parameters.properties as { resolve: { items: { required?: string[] } } }).resolve.items.required;
    expect(planResReq).toContain('reason');

    const npcsTool = tools.find(t => t.function.name === 'update_npcs')!;
    const npcProps = (npcsTool.function.parameters.properties as {
      add: { items: { properties: Record<string, { description?: string }> } };
    }).add.items.properties;
    expect(npcProps.affinityInner.description).not.toBe(npcProps.affinityOuter.description);

    expect(QUERY_REWRITE_JSON_DIRECTIVE).toContain('5');
  });

  it('错键或空载荷的域工具调用被拒绝而非返回 ok:true 静默丢弃', () => {
    const out = mergeAndValidateSummaryToolCalls(
      [
        toolCall('tc_sum', 'record_summary', { summary: '发生变动。', timeStart: 't1', timeEnd: 't2' }),
        toolCall('tc_vars_bad', 'update_vars', { vars: [{ op: 'add', path: '好感度', delta: 5 }] }),
        toolCall('tc_items_wrap', 'update_items', { items: { add: [{ name: '钥匙', qty: 1 }] } }),
        toolCall('tc_empty', 'update_protagonist', {}),
      ],
      '',
      baseCtx,
    );
    expect(out.kind).toBe('toolCalls');
    if (out.kind !== 'toolCalls') return;
    expect(out.ok).toBe(false);
    expect(out.validToolCallIds.has('tc_sum')).toBe(true);
    expect(out.validToolCallIds.has('tc_vars_bad')).toBe(false);
    expect(out.validToolCallIds.has('tc_items_wrap')).toBe(false);
    expect(out.validToolCallIds.has('tc_empty')).toBe(false);
  });

  it('工具参数为合法 JSON 且正文含三反引号或 </thinking> 时正常解析', () => {
    const args = JSON.stringify({
      summary: '林舟在黑板上抄下代码:\n```txt\nhello\n```\n并合上了</thinking>笔记。',
      timeStart: 't1',
      timeEnd: 't2',
    });
    const out = mergeAndValidateSummaryToolCalls([toolCall('tc_sum', 'record_summary', args)], '', baseCtx);
    expect(out.kind).toBe('toolCalls');
    if (out.kind !== 'toolCalls') return;
    expect(out.ok).toBe(true);
    expect(out.validatedDelta.summary).toContain('```txt');
    expect(out.validatedDelta.summary).toContain('</thinking>');
  });

  it('可选子字段与桶为 null 时视为省略,数字 age 规整为字符串,不误杀整条 NPC/物品', () => {
    const res = validateSummaryDelta(
      {
        summary: '遇见艾琳并获得长剑。',
        timeStart: 't1',
        timeEnd: 't2',
        protagonist: { outfit: '黑袍', condition: null },
        items: { add: [{ name: '长剑', qty: 1, desc: null, location: null }], remove: null },
        npcs: { add: [{ name: '艾琳', age: 22, title: '骑士', desc: null, location: '大厅' }], remove: null },
        plans: { add: [{ kind: 'plan', content: '调查档案室', targetTime: null }], resolve: null },
        lifeDetails: { add: [{ subject: '艾琳', text: '不喝咖啡', until: null }], archive: null },
      },
      baseCtx,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.protagonist).toEqual({ outfit: '黑袍' });
    expect(res.value.items?.add).toEqual([{ name: '长剑', qty: 1 }]);
    expect(res.value.npcs?.add).toEqual([{ name: '艾琳', age: '22', title: '骑士', location: '大厅' }]);
    expect(res.value.plans?.add).toEqual([{ kind: 'plan', content: '调查档案室' }]);
    expect(res.value.lifeDetails?.add).toEqual([{ subject: '艾琳', text: '不喝咖啡' }]);
  });

  it('拒绝下游无法解析的 plan:... 以及越界/伪造的 detail:/know: 编号', () => {
    const res = validateSummaryDelta(
      {
        summary: '测试编号边界。',
        timeStart: 't1',
        timeEnd: 't2',
        plans: { resolve: [{ id: 'plan:leaf-1#0', outcome: 'done' }] },
        lifeDetails: { remove: ['detail:fake'] },
        knowledge: { remove: ['know:fake'] },
      },
      { ...baseCtx, openPlanCount: 1, lifeDetailCount: 0, knowledgeCount: 0 },
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const paths = res.issues.map(i => i.path);
    expect(paths).toContain('plans.resolve[0].id');
    expect(paths).toContain('lifeDetails.remove[0]');
    expect(paths).toContain('knowledge.remove[0]');
  });

  it('validateVarsField 在 value:null 与有效 valueJson 并存时优先解析 valueJson', () => {
    const res = validateSummaryDelta(
      {
        summary: '更新阵营。',
        timeStart: 't1',
        timeEnd: 't2',
        vars: [{ op: 'set', path: '阵营', value: null, valueJson: '{"态度":"合作"}' }],
      },
      baseCtx,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.vars).toEqual([{ op: 'set', path: '阵营', value: { 态度: '合作' } }]);
    }
  });

  it('sceneFocus.participants 非法时不向 partial 写入空数组覆盖旧参与者', () => {
    const res = validateSummaryDelta(
      { summary: '交谈中。', timeStart: 't1', timeEnd: 't2', sceneFocus: { situation: '在档案室', participants: '林舟、艾琳' } },
      baseCtx,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.partial?.sceneFocus).toBeUndefined();
    }
  });

  it('mergeSummaryDeltas 变更 location 但未给 locationPath 时清除旧 locationPath', () => {
    const merged = mergeSummaryDeltas(
      { summary: 'A', location: '旧房间', locationPath: ['王都', '旧房间'] },
      { location: '新街道' },
    );
    expect(merged.location).toBe('新街道');
    expect(merged.locationPath).toBeUndefined();
  });

  it('validateBatchFloors 按 n 纠正乱序排列并拦截重复或越界 n', () => {
    const reordered = validateBatchFloors(
      {
        floors: [
          { n: 2, summary: '第二楼' },
          { n: 1, summary: '第一楼' },
        ],
      },
      2,
    );
    expect(reordered.ok).toBe(true);
    if (reordered.ok) {
      expect(reordered.value.floors.map(f => f.summary)).toEqual(['第一楼', '第二楼']);
    }

    const dup = validateBatchFloors(
      {
        floors: [
          { n: 1, summary: '第一楼' },
          { n: 1, summary: '重复序号' },
        ],
      },
      2,
    );
    expect(dup.ok).toBe(false);
  });

  it('validateBatchFloors 拒绝部分条目缺 n 防止楼层静默错位,并拒绝空串时间', () => {
    const partialN = validateBatchFloors(
      {
        floors: [
          { n: 2, summary: '第二楼' },
          { summary: '第一楼' },
        ],
      },
      2,
    );
    expect(partialN.ok).toBe(false);

    const emptyTime = validateBatchFloors(
      {
        floors: [{ n: 1, summary: '第一楼', timeStart: '', timeEnd: '' }],
      },
      1,
    );
    expect(emptyTime.ok).toBe(false);
  });

  it('validateVarsField 容忍 add/remove 空 valueJson,优先解析非空 valueJson,剥离空白 key 并校验根路径约束', () => {
    const addEmptyJson = validateSummaryDelta(
      { summary: 'ok', timeStart: 't1', timeEnd: 't2', vars: [{ op: 'add', path: '信任度', delta: 5, valueJson: '' }] },
      baseCtx,
    );
    expect(addEmptyJson.ok).toBe(true);

    const preferValueJson = validateSummaryDelta(
      {
        summary: 'ok',
        timeStart: 't1',
        timeEnd: 't2',
        vars: [
          { op: 'set', path: '阵营', value: '', valueJson: '{"态度":"合作"}' },
          { op: 'set', path: '标签', value: {}, valueJson: '["a","b"]' },
        ],
      },
      baseCtx,
    );
    expect(preferValueJson.ok).toBe(true);
    if (preferValueJson.ok) {
      expect(preferValueJson.value.vars).toEqual([
        { op: 'set', path: '阵营', value: { 态度: '合作' } },
        { op: 'set', path: '标签', value: ['a', 'b'] },
      ]);
    }

    const blankKey = validateSummaryDelta(
      { summary: 'ok', timeStart: 't1', timeEnd: 't2', vars: [{ op: 'assign', path: '列表', key: '', value: '新项' }] },
      baseCtx,
    );
    expect(blankKey.ok).toBe(true);
    if (blankKey.ok) {
      expect(blankKey.value.vars?.[0].key).toBeUndefined();
    }

    const floatKey = validateSummaryDelta(
      { summary: 'ok', timeStart: 't1', timeEnd: 't2', vars: [{ op: 'assign', path: '列表', key: 1.5, value: 'x' }] },
      baseCtx,
    );
    expect(floatKey.ok).toBe(false);

    const rootAdd = validateSummaryDelta(
      { summary: 'ok', timeStart: 't1', timeEnd: 't2', vars: [{ op: 'add', path: '', delta: 1 }] },
      baseCtx,
    );
    expect(rootAdd.ok).toBe(false);
  });

  it('record_summary 修复轮传空串保留 prior 字段,同轮双失败调用以较新调用为准', () => {
    const emptyFix = mergeAndValidateSummaryToolCalls(
      [toolCall('tc_fix', 'record_summary', { timeStart: '', timeEnd: '2026/1/1 10:10', location: '' })],
      '',
      baseCtx,
      {
        requireSummary: true,
        existingRecordSummary: {
          summary: '到了客栈',
          timeStart: '2026/1/1 10:00',
          location: '归雁客栈',
          locationPath: ['王都', '归雁客栈'],
        },
      },
    );
    expect(emptyFix.kind).toBe('toolCalls');
    if (emptyFix.kind === 'toolCalls') {
      expect(emptyFix.ok).toBe(true);
      expect(emptyFix.validatedDelta.timeStart).toBe('2026/1/1 10:00');
      expect(emptyFix.validatedDelta.location).toBe('归雁客栈');
      expect(emptyFix.validatedDelta.locationPath).toEqual(['王都', '归雁客栈']);
    }

    const dualFail = mergeAndValidateSummaryToolCalls(
      [
        toolCall('tc1', 'record_summary', { summary: '旧稿', location: '旧房' }),
        toolCall('tc2', 'record_summary', { summary: '新稿', location: '新街', timeStart: 't1' }),
      ],
      '',
      baseCtx,
    );
    expect(dualFail.kind).toBe('toolCalls');
    if (dualFail.kind === 'toolCalls') {
      expect(dualFail.recordSummaryPartial.summary).toBe('新稿');
      expect(dualFail.recordSummaryPartial.location).toBe('新街');
    }
  });

  it('contentFallback 改 location 时清旧 locationPath,并拦截跨轮 plans 冲突', () => {
    const out = mergeAndValidateSummaryToolCalls(
      [],
      JSON.stringify({
        summary: '到了新码头',
        timeStart: 't1',
        timeEnd: 't2',
        location: '码头',
        plans: { resolve: [{ id: 'p1', outcome: 'done', reason: '完成' }] },
      }),
      baseCtx,
      {
        requireSummary: false,
        existingRecordSummary: { summary: '旧', location: '客栈', locationPath: ['王都', '客栈'] },
        existingPlans: { update: [{ id: 'p1', targetTime: '明天' }] },
      },
    );
    expect(out.kind).toBe('contentFallback');
    if (out.kind === 'contentFallback') {
      expect(out.result.ok).toBe(false);
      expect(out.fallbackPartial.location).toBe('码头');
      expect(out.fallbackPartial.locationPath).toBeUndefined();
    }
  });

  it('拦截嵌套未知键、空壳 update、缺 subject/qty 与 clear+situation 冲突', () => {
    const out = mergeAndValidateSummaryToolCalls(
      [
        toolCall('tc_sum', 'record_summary', { summary: 'ok', timeStart: 't1', timeEnd: 't2' }),
        toolCall('tc_npc', 'update_npcs', { update: [{ name: '艾琳', appearance: '黑长直' }] }),
        toolCall('tc_item', 'update_items', { update: [{ name: '长剑', quantity: 2 }] }),
        toolCall('tc_item_add', 'update_items', { add: [{ name: '药水' }] }),
        toolCall('tc_life', 'update_life_details', { add: [{ text: '喝茶不加糖' }] }),
        toolCall('tc_focus', 'update_scene_focus', { clear: true, situation: '仍在交谈' }),
      ],
      '',
      baseCtx,
    );
    expect(out.kind).toBe('toolCalls');
    if (out.kind === 'toolCalls') {
      expect(out.ok).toBe(false);
      expect(out.validToolCallIds.has('tc_npc')).toBe(false);
      expect(out.validToolCallIds.has('tc_item')).toBe(false);
      expect(out.validToolCallIds.has('tc_item_add')).toBe(false);
      expect(out.validToolCallIds.has('tc_life')).toBe(false);
      expect(out.validToolCallIds.has('tc_focus')).toBe(false);
    }
  });

  it('mergeSummaryDeltas 跨轮去重不误删单次 patch 内的合法重复操作', () => {
    const merged = mergeSummaryDeltas(
      { vars: [{ op: 'set', path: 'day', value: 2 }] },
      { vars: [{ op: 'add', path: 'hp', delta: -5 }, { op: 'add', path: 'hp', delta: -5 }] },
      { dedupeArrays: true },
    );
    expect(merged.vars).toEqual([
      { op: 'set', path: 'day', value: 2 },
      { op: 'add', path: 'hp', delta: -5 },
      { op: 'add', path: 'hp', delta: -5 },
    ]);
  });

  it('Gemini 兼容:工具 schema 不含空 properties 的 object,且 reparent.descs 兼容数组与对象', () => {
    const tools = buildSummaryTools({ hasTimeTags: false, includeKnowledge: true, includeVars: true });
    const varsTool = tools.find(t => t.function.name === 'update_vars')!;
    const valueAnyOf = (
      varsTool.function.parameters.properties as { ops: { items: { properties: { value: { anyOf: Array<{ type?: string }> } } } } }
    ).ops.items.properties.value.anyOf;
    expect(valueAnyOf.some(t => t.type === 'object')).toBe(false);

    const scenesTool = tools.find(t => t.function.name === 'update_scenes')!;
    const descsSchema = (
      scenesTool.function.parameters.properties as {
        reparent: { items: { properties: { descs: { type?: string; properties?: Record<string, unknown> } } } };
      }
    ).reparent.items.properties.descs;
    expect(descsSchema.type === 'object' && !descsSchema.properties).toBe(false);

    const fromArr = mergeAndValidateSummaryToolCalls(
      [
        toolCall('tc_sum', 'record_summary', { summary: 'ok', timeStart: 't1', timeEnd: 't2' }),
        toolCall('tc_scene', 'update_scenes', {
          reparent: [{ node: ['家'], newPath: ['翠湖小区', '家'], descs: [{ name: '翠湖小区', desc: '老式小区' }] }],
        }),
      ],
      '',
      baseCtx,
    );
    expect(fromArr.kind).toBe('toolCalls');
    if (fromArr.kind === 'toolCalls') {
      expect(fromArr.ok).toBe(true);
      expect(fromArr.validatedDelta.scenes?.reparent?.[0].descs).toEqual({ 翠湖小区: '老式小区' });
    }
  });

  it('修复轮 requireSummary=false 时模型确认无变化(零工具调用)视为完成,且 parseQueryRewriteJson 兼容 INTENT/Q 键', () => {
    const zeroCall = mergeAndValidateSummaryToolCalls([], '明白,本楼无其他变更。', baseCtx, {
      requireSummary: false,
      existingRecordSummary: { summary: '已有摘要', timeStart: 't1', timeEnd: 't2' },
    });
    expect(zeroCall.kind).toBe('toolCalls');
    if (zeroCall.kind === 'toolCalls') {
      expect(zeroCall.ok).toBe(true);
    }

    expect(
      parseQueryRewriteJson(JSON.stringify({ INTENT: '查找钥匙', Q1: '档案室 钥匙', Q2: '艾琳 抽屉' })),
    ).toEqual({
      intent: '查找钥匙',
      queries: ['档案室 钥匙', '艾琳 抽屉'],
    });
  });

  it('vars 拒绝 set/add 携带 key,trim 路径并拒绝纯点号路径', () => {
    const rootSetWithKey = validateSummaryDelta(
      {
        summary: 'ok',
        timeStart: 't1',
        timeEnd: 't2',
        vars: [{ op: 'set', path: '', key: '魔法议会', value: { 声望: 50 } }],
      },
      baseCtx,
    );
    expect(rootSetWithKey.ok).toBe(false);

    const addWithKey = validateSummaryDelta(
      {
        summary: 'ok',
        timeStart: 't1',
        timeEnd: 't2',
        vars: [{ op: 'add', path: '阵营', key: '王国', delta: 5 }],
      },
      baseCtx,
    );
    expect(addWithKey.ok).toBe(false);

    const dotPath = validateSummaryDelta(
      {
        summary: 'ok',
        timeStart: 't1',
        timeEnd: 't2',
        vars: [{ op: 'add', path: '.', delta: 5 }],
      },
      baseCtx,
    );
    expect(dotPath.ok).toBe(false);

    const spacesRoot = validateSummaryDelta(
      {
        summary: 'ok',
        timeStart: 't1',
        timeEnd: 't2',
        vars: [{ op: 'assign', path: '  ', key: '好感度', value: 10 }],
      },
      baseCtx,
    );
    expect(spacesRoot.ok).toBe(true);
    if (spacesRoot.ok) {
      expect(spacesRoot.value.vars?.[0].path).toBe('');
    }
  });

  it('validateSummaryDelta 拒绝顶层未知键,修复轮 contentFallback 不放行裸工具参数 JSON', () => {
    const unknownTop = validateSummaryDelta(
      { summary: '拿到钥匙。', timeStart: 't1', timeEnd: 't2', update_items: { add: [{ name: '钥匙', qty: 1 }] }, varOps: [] },
      baseCtx,
    );
    expect(unknownTop.ok).toBe(false);
    if (!unknownTop.ok) {
      expect(unknownTop.partial?.summary).toBe('拿到钥匙。');
    }

    const repairBareArgs = mergeAndValidateSummaryToolCalls(
      [],
      JSON.stringify({ resolve: [{ id: 'p1', outcome: 'done', reason: '已拿到钥匙' }] }),
      baseCtx,
      {
        requireSummary: false,
        existingRecordSummary: { summary: '林舟取到钥匙。', timeStart: 't1', timeEnd: 't2' },
      },
    );
    expect(repairBareArgs.kind).toBe('contentFallback');
    if (repairBareArgs.kind === 'contentFallback') {
      expect(repairBareArgs.result.ok).toBe(false);
    }

    const repairEmptyObj = mergeAndValidateSummaryToolCalls([], '{}', baseCtx, {
      requireSummary: false,
      existingRecordSummary: { summary: '林舟取到钥匙。', timeStart: 't1', timeEnd: 't2' },
    });
    expect(repairEmptyObj.kind).toBe('contentFallback');
    if (repairEmptyObj.kind === 'contentFallback') {
      expect(repairEmptyObj.result.ok).toBe(false);
    }
  });

  it('NPC 不可清空字段传空串不构成有效更新;sceneFocus 要求 participants 且 clear:true 容忍空默认值', () => {
    const emptyNpcUpdate = validateSummaryDelta(
      {
        summary: 'ok',
        timeStart: 't1',
        timeEnd: 't2',
        npcs: { update: [{ name: '艾琳', gender: '', age: '', ties: '', personality: '' }] },
      },
      baseCtx,
    );
    expect(emptyNpcUpdate.ok).toBe(false);

    const missingParticipants = validateSummaryDelta(
      {
        summary: 'ok',
        timeStart: 't1',
        timeEnd: 't2',
        sceneFocus: { situation: '在档案室核对卷宗' },
      },
      baseCtx,
    );
    expect(missingParticipants.ok).toBe(false);

    const clearWithEmptyDefaults = mergeAndValidateSummaryToolCalls(
      [
        toolCall('tc_sum', 'record_summary', { summary: 'ok', timeStart: 't1', timeEnd: 't2' }),
        toolCall('tc_clear', 'update_scene_focus', {
          clear: true,
          situation: '',
          participants: [],
          tension: '',
          pendingBeat: '',
        }),
      ],
      '',
      baseCtx,
    );
    expect(clearWithEmptyDefaults.kind).toBe('toolCalls');
    if (clearWithEmptyDefaults.kind === 'toolCalls') {
      expect(clearWithEmptyDefaults.ok).toBe(true);
      expect(clearWithEmptyDefaults.validatedDelta.sceneFocus).toBeNull();
    }
  });

  it('工具未知键只报一次,buildToolRepairMessages 超过 12 条错误不丢全局 record_summary 缺失,且拦截同桶重复计划编号', () => {
    const singleUnknown = mergeAndValidateSummaryToolCalls(
      [
        toolCall('tc_sum', 'record_summary', { summary: 'ok', timeStart: 't1', timeEnd: 't2' }),
        toolCall('tc_npc', 'update_npcs', { bogus: 1, remove: ['路人'] }),
      ],
      '',
      baseCtx,
    );
    expect(singleUnknown.kind).toBe('toolCalls');
    if (singleUnknown.kind === 'toolCalls') {
      expect(singleUnknown.ok).toBe(false);
      expect(singleUnknown.issues.filter(i => i.message.includes('bogus'))).toHaveLength(1);
    }

    const manyBadItems = Array.from({ length: 14 }, (_, i) => ({ name: `坏物${i}`, qty: 0 }));
    const overCap = mergeAndValidateSummaryToolCalls(
      [toolCall('tc_items', 'update_items', { add: manyBadItems })],
      '',
      baseCtx,
    );
    expect(overCap.kind).toBe('toolCalls');
    if (overCap.kind === 'toolCalls') {
      const repairMsgs = buildToolRepairMessages(
        [toolCall('tc_items', 'update_items', { add: manyBadItems })],
        overCap.validToolCallIds,
        overCap.issues,
        true,
      );
      const userMsg = repairMsgs.find(m => m.role === 'user');
      expect(userMsg && 'content' in userMsg ? userMsg.content : '').toContain('record_summary');
    }

    const dupResolve = validateSummaryDelta(
      {
        summary: 'ok',
        timeStart: 't1',
        timeEnd: 't2',
        plans: {
          resolve: [
            { id: 'p1', outcome: 'done', reason: '已完成' },
            { id: 'p1', outcome: 'cancelled', reason: '已取消' },
          ],
        },
      },
      baseCtx,
    );
    expect(dupResolve.ok).toBe(false);
  });

  it('跨轮重复完全一致的 update_plans 按幂等放行,不同变更与同轮重复仍拒绝', () => {
    const identicalRepeat = mergeAndValidateSummaryToolCalls(
      [toolCall('tc_rep', 'update_plans', { resolve: [{ id: 'p1', outcome: 'done', reason: '已取回' }] })],
      '',
      baseCtx,
      {
        requireSummary: false,
        existingPlans: { resolve: [{ id: 'p1', outcome: 'done', reason: '已取回' }] },
      },
    );
    expect(identicalRepeat.kind).toBe('toolCalls');
    if (identicalRepeat.kind === 'toolCalls') {
      expect(identicalRepeat.ok).toBe(true);
      expect(identicalRepeat.validToolCallIds.has('tc_rep')).toBe(true);
    }

    const mutatedRepeat = mergeAndValidateSummaryToolCalls(
      [toolCall('tc_mut', 'update_plans', { update: [{ id: 'p1', targetTime: '后天' }] })],
      '',
      baseCtx,
      {
        requireSummary: false,
        existingPlans: { update: [{ id: 'p1', targetTime: '明天' }] },
      },
    );
    expect(mutatedRepeat.kind).toBe('toolCalls');
    if (mutatedRepeat.kind === 'toolCalls') {
      expect(mutatedRepeat.ok).toBe(false);
      expect(mutatedRepeat.validToolCallIds.has('tc_mut')).toBe(false);
    }

    const sameTurnDup = mergeAndValidateSummaryToolCalls(
      [
        toolCall('tc_a', 'update_plans', { resolve: [{ id: 'p1', outcome: 'done', reason: '已取回' }] }),
        toolCall('tc_b', 'update_plans', { resolve: [{ id: 'p1', outcome: 'done', reason: '已取回' }] }),
      ],
      '',
      baseCtx,
      { requireSummary: false },
    );
    expect(sameTurnDup.kind).toBe('toolCalls');
    if (sameTurnDup.kind === 'toolCalls') {
      expect(sameTurnDup.ok).toBe(false);
      expect(sameTurnDup.validToolCallIds.has('tc_a')).toBe(true);
      expect(sameTurnDup.validToolCallIds.has('tc_b')).toBe(false);
    }
  });
});



