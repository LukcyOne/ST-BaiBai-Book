import type { ChatMsg, ResponseFormat, ToolCall, ToolDefinition } from '@/api/client';
import { extractJsonObject } from './json';
import { cleanNpcAffinityLevel } from './npcRelations';
import type {
  ItemDelta,
  JsonValue,
  LifeDetailAdd,
  LifeDetailUpdate,
  NpcDelta,
  PlanOutcome,
  PlanResolveItem,
  PlanUpdateItem,
  ProtagonistDelta,
  SceneDelta,
  SceneFocus,
  SceneReparent,
  SummaryDelta,
  VarOp,
} from './types';

export const SUMMARY_TOOL_NAMES = [
  'record_summary',
  'update_scene_focus',
  'update_protagonist',
  'update_items',
  'update_scenes',
  'update_npcs',
  'update_plans',
  'update_life_details',
  'update_knowledge',
  'update_vars',
] as const;

export type SummaryToolName = (typeof SUMMARY_TOOL_NAMES)[number];
export const SUMMARY_TOOL_NAME_SET: ReadonlySet<string> = new Set(SUMMARY_TOOL_NAMES);

export interface SummaryToolOptions {
  hasTimeTags: boolean;
  includeKnowledge: boolean;
  includeVars: boolean;
}

export interface ValidationIssue {
  path: string;
  message: string;
  toolCallId?: string;
  toolName?: string;
}

export interface SummaryValidationContext {
  hasTimeTags: boolean;
  openPlanCount: number;
  lifeDetailCount: number;
  knowledgeCount: number;
  includeKnowledge: boolean;
  includeVars: boolean;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; issues: ValidationIssue[]; partial?: Partial<T> };

export type ValidatedSummaryDelta = SummaryDelta & { summary: string };

export interface BatchFloorEntry {
  n?: number;
  summary: string;
  timeStart?: string;
  timeEnd?: string;
}

export interface ValidatedBatchResult {
  floors: BatchFloorEntry[];
}

export type RecordSummaryFields = Pick<
  SummaryDelta,
  'summary' | 'timeStart' | 'timeEnd' | 'location' | 'locationPath'
>;

export type ToolMergeValidationOutput =
  | {
      kind: 'contentFallback';
      result: ValidationResult<ValidatedSummaryDelta>;
      fallbackPartial: Partial<SummaryDelta>;
    }
  | {
      kind: 'toolCalls';
      ok: boolean;
      issues: ValidationIssue[];
      validToolCallIds: Set<string>;
      validatedDelta: Partial<SummaryDelta>;
      recordSummaryPartial: Partial<RecordSummaryFields>;
    };

export const JSON_OBJECT_RESPONSE_FORMAT: ResponseFormat = { type: 'json_object' };

export const RESUMMARY_RESPONSE_FORMAT: ResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'bbs_resummary',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        thinking: { type: 'string', description: '简要核对记录(可留空字符串)' },
        summary: { type: 'string', description: '最终合并后的总结正文' },
      },
      required: ['thinking', 'summary'],
      additionalProperties: false,
    },
  },
};

// 不写 minItems/maxItems:OpenAI strict 与部分代理会直接 400 拒绝数组长度关键字,精确楼数由边界校验器把关。
export const BATCH_SUMMARY_RESPONSE_FORMAT: ResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'bbs_batch_summary',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        thinking: { type: 'string', description: '逐楼核对记录(可留空字符串)' },
        floors: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              n: { type: 'integer', description: '楼层序号(从 1 开始)' },
              summary: { type: 'string', description: '该楼层叙事摘要正文' },
              timeStart: { type: 'string', description: '该楼起始故事内时间(必填,不可留空)' },
              timeEnd: { type: 'string', description: '该楼结束故事内时间(必填,不可留空)' },
            },
            required: ['n', 'summary', 'timeStart', 'timeEnd'],
            additionalProperties: false,
          },
        },
      },
      required: ['thinking', 'floors'],
      additionalProperties: false,
    },
  },
};

export const QUERY_REWRITE_RESPONSE_FORMAT: ResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'bbs_query_rewrite',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        intent: { type: 'string', description: '当前剧情与交互意图的 2-4 句客观描述' },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: '固定生成 5 条覆盖不同维度的简短检索查询句',
        },
      },
      required: ['intent', 'queries'],
      additionalProperties: false,
    },
  },
};

export function buildSummaryToolDirective(hasTimeTags: boolean): string {
  const timeTip = hasTimeTags
    ? '正文已有时间标签,无需传 timeStart/timeEnd。'
    : '正文无时间标签,调用 record_summary 时必须一并提供 timeStart 与 timeEnd。';
  return [
    '【工具提交协议(覆盖上文输出格式要求)】',
    '1. 先在普通回复正文里完成简短 <thinking>...</thinking> 逐项核对(不要在正文写 JSON),随后在同一轮并行调用工具提交结果。',
    `2. 必须调用 record_summary 提交本楼摘要(以及发生变化的 location/locationPath);${timeTip}`,
    '3. 仅对本楼实际发生变化的域并行调用对应 update_* 工具,无变化的域不要调用。',
    '4. 上文所有事实核对、记录门槛、覆盖语义、时间与人名规范照常生效。',
  ].join('\n');
}

export const JSON_MODE_DIRECTIVE =
  '【JSON 格式约束(覆盖上文输出格式要求)】直接输出唯一合法的 JSON 对象,不要在 JSON 外输出 <thinking> 标签、解释文字或 Markdown 代码块围栏;如需简要核对记录,请写入 JSON 的 "thinking" 字符串字段。其余业务字段名与规则与上文完全一致。';

export const QUERY_REWRITE_JSON_DIRECTIVE =
  '【JSON 格式约束】不要输出 INTENT:/Q: 纯文本行,直接输出唯一合法的 JSON 对象 {"intent":"...","queries":["..."]}(不要代码块围栏或额外说明),保持原有的 2–4 句意图描述以及固定生成 5 条覆盖不同维度的简短检索查询句。';

/* ============ 单楼摘要按域拆分工具注册表(不设 strict:true,避免 OpenAI strict 拒收可选稀疏字段) ============ */

const NPC_AFFINITY_INNER_SCHEMA = {
  anyOf: [{ type: 'integer', enum: [-2, -1, 0, 1, 2] }, { type: 'null' }],
  description: '对主角的内心真实好恶/亲近倾向五档估计(-2 到 2);null 表示明确恢复未知;无变化省略',
};

const NPC_AFFINITY_OUTER_SCHEMA = {
  anyOf: [{ type: 'integer', enum: [-2, -1, 0, 1, 2] }, { type: 'null' }],
  description: '对主角相对稳定的外在表现态度五档估计(-2 到 2);null 表示明确恢复未知;无变化省略',
};

const NPC_ENTRY_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: '角色姓名(必填)' },
    gender: { type: 'string', description: '性别(档案层,短值)' },
    age: { type: 'string', description: '年龄原文(首次明确或纠正时填写)' },
    relation: { type: 'string', description: '与主角的关系(覆盖型,空字符串清空)' },
    ties: { type: 'string', description: '与其他角色的重要长期关系(分号分隔)' },
    title: { type: 'string', description: '身份/职业一句话(空字符串清空)' },
    desc: { type: 'string', description: '长期固定外貌特征(空字符串清空)' },
    personality: { type: 'string', description: '简单性格' },
    outfit: { type: 'string', description: '当前着装(即时层覆盖型,空字符串清空)' },
    condition: { type: 'string', description: '当前身体/健康状态(即时层覆盖型,空字符串清空)' },
    important: { type: 'boolean', description: '是否剧情主要角色' },
    follow: { type: 'boolean', description: '是否随主角同行(默认定点 false)' },
    location: { type: 'string', description: '定点所在地(空字符串表示离场且去向不明)' },
    affinityInner: NPC_AFFINITY_INNER_SCHEMA,
    affinityOuter: NPC_AFFINITY_OUTER_SCHEMA,
    affinityNote: { type: 'string', description: '一句好感依据/表现说明(空字符串清空)' },
  },
  required: ['name'],
  additionalProperties: false,
};

export function buildSummaryTools(opts: SummaryToolOptions): ToolDefinition[] {
  const recordProps: Record<string, unknown> = {
    summary: { type: 'string', description: '本楼层叙事摘要正文(必填)' },
  };
  const recordRequired = ['summary'];
  if (!opts.hasTimeTags) {
    recordProps.timeStart = { type: 'string', description: '本楼起始故事内时间(必填)' };
    recordProps.timeEnd = { type: 'string', description: '本楼结束故事内时间(必填)' };
    recordRequired.push('timeStart', 'timeEnd');
  }
  recordProps.location = { type: 'string', description: '当前地点发生变化时填新地点' };
  recordProps.locationPath = {
    type: 'array',
    items: { type: 'string' },
    description: '与 location 配套的已知场景节点完整路径(由粗到细);无法对应已知节点时给空数组',
  };

  const tools: ToolDefinition[] = [
    {
      type: 'function',
      function: {
        name: 'record_summary',
        description: '提交本楼层的核心叙事摘要(必填),以及本楼发生变化的当前地点与场景定位路径。',
        parameters: {
          type: 'object',
          properties: recordProps,
          required: recordRequired,
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_scene_focus',
        description: '整卡覆盖当前互动局势卡,或传 clear:true 清空(仅本楼局势有变化时调用)。',
        parameters: {
          type: 'object',
          properties: {
            clear: { type: 'boolean', description: '为 true 时清空当前局势卡' },
            situation: { type: 'string', description: '当前局面一句话(非清空时必填)' },
            participants: { type: 'array', items: { type: 'string' }, description: '当前在场参与者名单(非清空时必填)' },
            tension: { type: 'string', description: '明确且持续的互动张力(无则省略)' },
            pendingBeat: { type: 'string', description: '正文明确预告/已启动待结果的即将发生之事(无则省略)' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_protagonist',
        description: '更新主角客观档案(省略字段保持旧值,传空字符串""表示明确清空)。',
        parameters: {
          type: 'object',
          properties: {
            gender: { type: 'string', description: '性别/性别表现(空串清空)' },
            age: { type: 'string', description: '年龄原文(空串清空)' },
            identity: { type: 'string', description: '当前身份/职业/地位(空串清空)' },
            appearance: { type: 'string', description: '稳定外貌/身体特征(空串清空)' },
            outfit: { type: 'string', description: '当前着装(空串清空)' },
            condition: { type: 'string', description: '当前身体状态/健康(恢复正常传空串清空)' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_items',
        description: '提交本楼物品清单的新增、变更与移除(仅物品有变化时调用)。',
        parameters: {
          type: 'object',
          properties: {
            add: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  qty: { type: 'number', description: '获得的数量(正数)' },
                  desc: { type: 'string' },
                  carried: { type: 'boolean', description: '是否随身(省略视为随身,放某地填 false)' },
                  location: { type: 'string', description: 'carried=false 时的存放地点' },
                },
                required: ['name', 'qty'],
                additionalProperties: false,
              },
            },
            update: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  qty: { type: 'number', description: '变更后的新数量(非负数)' },
                  desc: { type: 'string' },
                  carried: { type: 'boolean' },
                  location: { type: 'string' },
                },
                required: ['name'],
                additionalProperties: false,
              },
            },
            remove: { type: 'array', items: { type: 'string' }, description: '按物品名移除' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_scenes',
        description: '提交本楼场景/地点树的新增、描述更新或重设父级(仅地点树有变化时调用)。',
        parameters: {
          type: 'object',
          properties: {
            add: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'array', items: { type: 'string' }, description: '完整地理路径(由粗到细)' },
                  desc: { type: 'string', description: '地点客观简述(可省)' },
                },
                required: ['path'],
                additionalProperties: false,
              },
            },
            update: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'array', items: { type: 'string' } },
                  desc: { type: 'string', description: '更新后的地点描述(空字符串清空描述)' },
                },
                required: ['path', 'desc'],
                additionalProperties: false,
              },
            },
            reparent: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  node: { type: 'array', items: { type: 'string' }, description: '节点当前完整路径' },
                  newPath: { type: 'array', items: { type: 'string' }, description: '迁移后的新完整路径' },
                  descs: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string', description: '新路径上该层级的地名' },
                        desc: { type: 'string', description: '该层级的客观简述' },
                      },
                      required: ['name', 'desc'],
                      additionalProperties: false,
                    },
                    description: '新路径上需补充描述的层级列表(可省)',
                  },
                },
                required: ['node', 'newPath'],
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_npcs',
        description: '提交本楼 NPC 名册的新增、状态/档案/好感更新与移除(仅 NPC 有变化时调用)。',
        parameters: {
          type: 'object',
          properties: {
            add: { type: 'array', items: NPC_ENTRY_SCHEMA },
            update: { type: 'array', items: NPC_ENTRY_SCHEMA },
            remove: { type: 'array', items: { type: 'string' }, description: '按角色名移除(永久退场/死亡)' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_plans',
        description: '提交本楼计划/悬念的新增、改期更新与了结(同一编号不可同时 update 与 resolve)。',
        parameters: {
          type: 'object',
          properties: {
            add: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['plan', 'suspense'] },
                  content: { type: 'string' },
                  createdTime: { type: 'string' },
                  targetTime: { type: 'string' },
                },
                required: ['kind', 'content'],
                additionalProperties: false,
              },
            },
            update: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '短序号如 p1/p2' },
                  content: { type: 'string' },
                  targetTime: { type: 'string', description: '新期限(空字符串清除旧期限)' },
                },
                required: ['id'],
                additionalProperties: false,
              },
            },
            resolve: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '短序号如 p1/p2' },
                  outcome: { type: 'string', enum: ['done', 'cancelled', 'failed'] },
                  reason: { type: 'string', description: '一句话了结原因(必填)' },
                },
                required: ['id', 'outcome', 'reason'],
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_life_details',
        description: '提交本楼生活小档案的新增、更新、沉降或删除(不包含手动投放层 tier)。',
        parameters: {
          type: 'object',
          properties: {
            add: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  subject: { type: 'string', description: 'user 表示主角,其他填主要角色名(必填)' },
                  text: { type: 'string' },
                  topics: { type: 'array', items: { type: 'string' } },
                  anchors: { type: 'array', items: { type: 'string' } },
                  until: { type: 'string', description: '故事内到期时间(长期偏好可省略)' },
                },
                required: ['subject', 'text'],
                additionalProperties: false,
              },
            },
            update: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '短序号如 d1/d2' },
                  subject: { type: 'string' },
                  text: { type: 'string' },
                  topics: { type: 'array', items: { type: 'string' } },
                  anchors: { type: 'array', items: { type: 'string' } },
                  until: { type: 'string', description: '故事内到期时间(空字符串表示清除旧时效)' },
                },
                required: ['id'],
                additionalProperties: false,
              },
            },
            archive: { type: 'array', items: { type: 'string' }, description: '沉降的短序号如 d1/d2' },
            remove: { type: 'array', items: { type: 'string' }, description: '删除的短序号如 d1/d2' },
          },
          additionalProperties: false,
        },
      },
    },
  ];

  if (opts.includeKnowledge) {
    tools.push({
      type: 'function',
      function: {
        name: 'update_knowledge',
        description: '提交本楼角色对主角了解清单的新增、更新与删除(仅涉及角色认知变化时调用)。',
        parameters: {
          type: 'object',
          properties: {
            add: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  who: { type: 'string', description: '知情角色名(须在 NPC 名册中,非名册角色将在下游忽略)' },
                  text: { type: 'string', description: '该角色知道或以为的主角之事' },
                },
                required: ['who', 'text'],
                additionalProperties: false,
              },
            },
            update: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: '短序号如 k1/k2' },
                  text: { type: 'string' },
                },
                required: ['id', 'text'],
                additionalProperties: false,
              },
            },
            remove: { type: 'array', items: { type: 'string' }, description: '删除的短序号如 k1/k2' },
          },
          additionalProperties: false,
        },
      },
    });
  }

  if (opts.includeVars) {
    tools.push({
      type: 'function',
      function: {
        name: 'update_vars',
        description: '提交本楼自定义变量的路径修改命令列表(仅变量状态变化时调用)。',
        parameters: {
          type: 'object',
          properties: {
            ops: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  op: { type: 'string', enum: ['set', 'assign', 'remove', 'add'] },
                  path: { type: 'string', description: '点/括号路径,空字符串表示根对象' },
                  key: {
                    anyOf: [{ type: 'string' }, { type: 'integer' }],
                    description: 'assign/remove 用的对象键(字符串)或数组下标(整数)',
                  },
                  value: {
                    anyOf: [
                      { type: 'string' },
                      { type: 'number' },
                      { type: 'boolean' },
                      { type: 'null' },
                    ],
                    description: 'set/assign 写入的标量 JSON 值(对象或数组请用 valueJson)',
                  },
                  valueJson: { type: 'string', description: '若写入对象或数组,用合法 JSON 字符串提供 value' },
                  delta: { type: 'number', description: 'add 命令的数值增量(负数表示减)' },
                },
                required: ['op', 'path'],
                additionalProperties: false,
              },
            },
          },
          required: ['ops'],
          additionalProperties: false,
        },
      },
    });
  }

  return tools;
}

const TOOL_ALLOWED_KEYS: Record<SummaryToolName, ReadonlySet<string>> = {
  record_summary: new Set(['summary', 'timeStart', 'timeEnd', 'location', 'locationPath']),
  update_scene_focus: new Set(['clear', 'situation', 'participants', 'tension', 'pendingBeat']),
  update_protagonist: new Set(['gender', 'age', 'identity', 'appearance', 'outfit', 'condition']),
  update_items: new Set(['add', 'update', 'remove']),
  update_scenes: new Set(['add', 'update', 'reparent']),
  update_npcs: new Set(['add', 'update', 'remove']),
  update_plans: new Set(['add', 'update', 'resolve']),
  update_life_details: new Set(['add', 'update', 'archive', 'remove']),
  update_knowledge: new Set(['add', 'update', 'remove']),
  update_vars: new Set(['ops']),
};

const SUMMARY_DELTA_TOP_KEYS: ReadonlySet<string> = new Set([
  'thinking',
  'summary',
  'time',
  'timeStart',
  'timeEnd',
  'location',
  'locationPath',
  'sceneFocus',
  'protagonist',
  'items',
  'scenes',
  'npcs',
  'plans',
  'lifeDetails',
  'knowledge',
  'vars',
]);

const SCENE_FOCUS_KEYS: ReadonlySet<string> = new Set(['situation', 'participants', 'tension', 'pendingBeat']);
const PROTAGONIST_KEYS: ReadonlySet<string> = new Set(['gender', 'age', 'identity', 'appearance', 'outfit', 'condition']);
const ITEM_ENTRY_KEYS: ReadonlySet<string> = new Set(['name', 'qty', 'desc', 'carried', 'location']);
const SCENE_ADD_UPDATE_KEYS: ReadonlySet<string> = new Set(['path', 'desc']);
const SCENE_REPARENT_KEYS: ReadonlySet<string> = new Set(['node', 'newPath', 'descs']);
const SCENE_REPARENT_DESC_KEYS: ReadonlySet<string> = new Set(['name', 'desc']);
const PLAN_ADD_KEYS: ReadonlySet<string> = new Set(['kind', 'content', 'createdTime', 'targetTime']);
const PLAN_UPDATE_KEYS: ReadonlySet<string> = new Set(['id', 'content', 'targetTime']);
const PLAN_RESOLVE_KEYS: ReadonlySet<string> = new Set(['id', 'outcome', 'reason']);
const LIFE_DETAIL_ADD_KEYS: ReadonlySet<string> = new Set(['subject', 'text', 'topics', 'anchors', 'until']);
const LIFE_DETAIL_UPDATE_KEYS: ReadonlySet<string> = new Set(['id', 'subject', 'text', 'topics', 'anchors', 'until']);
const KNOWLEDGE_ADD_KEYS: ReadonlySet<string> = new Set(['who', 'subject', 'name', 'text']);
const KNOWLEDGE_UPDATE_KEYS: ReadonlySet<string> = new Set(['id', 'text']);
const VAR_OP_KEYS: ReadonlySet<string> = new Set(['op', 'path', 'key', 'value', 'valueJson', 'delta']);

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  issues: ValidationIssue[],
): void {
  const unknownKeys = Object.keys(obj).filter(k => !allowed.has(k));
  if (unknownKeys.length > 0) {
    issues.push({
      path,
      message: `包含未定义字段 ${unknownKeys.join(', ')}(仅允许: ${[...allowed].join(', ')})`,
    });
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function extractPlainObject(raw: string): Record<string, unknown> | null {
  const extracted = extractJsonObject<unknown>(raw);
  return isPlainObject(extracted) ? extracted : null;
}

function nonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(item => typeof item === 'string');
}

function parsePlanRefKey(raw: unknown, openPlanCount: number): string | null {
  const s = nonEmptyString(raw);
  if (!s) return null;
  const m = s.match(/^p?(\d+)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n < 1 || n > openPlanCount) return null;
  return `p${n}`;
}

function isValidDetailRef(raw: unknown, lifeDetailCount: number): boolean {
  const s = nonEmptyString(raw);
  if (!s) return false;
  const m = s.match(/^d(\d+)$/i);
  if (!m) return false;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 && n <= lifeDetailCount;
}

function isValidKnowledgeRef(raw: unknown, knowledgeCount: number): boolean {
  const s = nonEmptyString(raw);
  if (!s) return false;
  const m = s.match(/^k(\d+)$/i);
  if (!m) return false;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 && n <= knowledgeCount;
}

function validateSceneFocusField(raw: unknown, issues: ValidationIssue[]): SceneFocus | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isPlainObject(raw)) {
    issues.push({ path: 'sceneFocus', message: '必须是对象或 null' });
    return undefined;
  }
  checkAllowedKeys(raw, SCENE_FOCUS_KEYS, 'sceneFocus', issues);
  const situation = nonEmptyString(raw.situation);
  if (!situation) {
    issues.push({ path: 'sceneFocus.situation', message: '必须是非空字符串' });
    return undefined;
  }
  if (!isStringArray(raw.participants)) {
    issues.push({ path: 'sceneFocus.participants', message: '必须提供在场参与者名单字符串数组' });
    return undefined;
  }
  const participants = raw.participants.map(s => s.trim()).filter(Boolean);
  const out: SceneFocus = { situation, participants };
  if (raw.tension !== undefined && raw.tension !== null) {
    if (typeof raw.tension !== 'string') issues.push({ path: 'sceneFocus.tension', message: '必须是字符串' });
    else if (raw.tension.trim()) out.tension = raw.tension.trim();
  }
  if (raw.pendingBeat !== undefined && raw.pendingBeat !== null) {
    if (typeof raw.pendingBeat !== 'string') issues.push({ path: 'sceneFocus.pendingBeat', message: '必须是字符串' });
    else if (raw.pendingBeat.trim()) out.pendingBeat = raw.pendingBeat.trim();
  }
  return out;
}

function validateProtagonistField(raw: unknown, issues: ValidationIssue[]): ProtagonistDelta | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    issues.push({ path: 'protagonist', message: '必须是对象' });
    return undefined;
  }
  checkAllowedKeys(raw, PROTAGONIST_KEYS, 'protagonist', issues);
  const out: ProtagonistDelta = {};
  const keys = ['gender', 'age', 'identity', 'appearance', 'outfit', 'condition'] as const;
  for (const key of keys) {
    const val = raw[key];
    if (val === undefined || val === null) continue;
    if (key === 'age' && typeof val === 'number' && Number.isFinite(val)) {
      out.age = String(val);
      continue;
    }
    if (typeof val !== 'string') {
      issues.push({ path: `protagonist.${key}`, message: '必须是字符串(空串表示清空)' });
      continue;
    }
    out[key] = val.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

function validateItemEntry(
  entry: unknown,
  mode: 'add' | 'update',
  prefix: string,
  issues: ValidationIssue[],
): ItemDelta | null {
  if (!isPlainObject(entry)) {
    issues.push({ path: prefix, message: '必须是对象' });
    return null;
  }
  const beforeIssues = issues.length;
  checkAllowedKeys(entry, ITEM_ENTRY_KEYS, prefix, issues);
  const name = nonEmptyString(entry.name);
  if (!name) {
    issues.push({ path: `${prefix}.name`, message: '必须是非空字符串' });
    return null;
  }
  const item: ItemDelta = { name };
  let qtyFailed = false;
  if (entry.qty !== undefined && entry.qty !== null) {
    if (typeof entry.qty !== 'number' || !Number.isFinite(entry.qty) || (mode === 'add' ? entry.qty <= 0 : entry.qty < 0)) {
      issues.push({
        path: `${prefix}.qty`,
        message: mode === 'add' ? '必须是大于 0 的有限数字' : '必须是非负有限数字',
      });
      qtyFailed = true;
    } else {
      item.qty = entry.qty;
    }
  } else if (mode === 'add') {
    issues.push({ path: `${prefix}.qty`, message: '新增物品必须提供大于 0 的有限数字 qty' });
    qtyFailed = true;
  }
  if (entry.desc !== undefined && entry.desc !== null) {
    if (typeof entry.desc !== 'string') {
      issues.push({ path: `${prefix}.desc`, message: '必须是字符串' });
    } else if (entry.desc.trim()) {
      item.desc = entry.desc.trim();
    }
  }
  if (entry.carried !== undefined && entry.carried !== null) {
    if (typeof entry.carried !== 'boolean') {
      issues.push({ path: `${prefix}.carried`, message: '必须是布尔值' });
    } else {
      item.carried = entry.carried;
    }
  }
  if (entry.location !== undefined && entry.location !== null) {
    if (typeof entry.location !== 'string') {
      issues.push({ path: `${prefix}.location`, message: '必须是字符串' });
    } else if (entry.location.trim()) {
      item.location = entry.location.trim();
    }
  }
  if (mode === 'add' && qtyFailed) return null;
  if (mode === 'update' && Object.keys(item).length <= 1) {
    if (issues.length === beforeIssues) {
      issues.push({ path: prefix, message: 'items.update 至少需提供一项变更字段' });
    }
    return null;
  }
  return item;
}

function validateItemsField(raw: unknown, issues: ValidationIssue[]): SummaryDelta['items'] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    issues.push({ path: 'items', message: '必须是对象' });
    return undefined;
  }
  checkAllowedKeys(raw, TOOL_ALLOWED_KEYS.update_items, 'items', issues);
  const out: NonNullable<SummaryDelta['items']> = {};

  for (const bucket of ['add', 'update'] as const) {
    const list = raw[bucket];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) {
      issues.push({ path: `items.${bucket}`, message: '必须是数组' });
      continue;
    }
    const valid: ItemDelta[] = [];
    list.forEach((entry, idx) => {
      const cleaned = validateItemEntry(entry, bucket, `items.${bucket}[${idx}]`, issues);
      if (cleaned) valid.push(cleaned);
    });
    if (valid.length) out[bucket] = valid;
  }

  if (raw.remove !== undefined && raw.remove !== null) {
    if (!Array.isArray(raw.remove)) {
      issues.push({ path: 'items.remove', message: '必须是字符串数组' });
    } else {
      const valid: string[] = [];
      raw.remove.forEach((entry, idx) => {
        const name = nonEmptyString(entry);
        if (!name) issues.push({ path: `items.remove[${idx}]`, message: '必须是非空物品名字符串' });
        else valid.push(name);
      });
      if (valid.length) out.remove = valid;
    }
  }

  return Object.keys(out).length ? out : undefined;
}

function validateNonEmptyPath(raw: unknown, pathLabel: string, issues: ValidationIssue[]): string[] | null {
  if (!isStringArray(raw)) {
    issues.push({ path: pathLabel, message: '必须是非空字符串数组' });
    return null;
  }
  const cleaned = raw.map(s => s.trim()).filter(Boolean);
  if (!cleaned.length) {
    issues.push({ path: pathLabel, message: '路径不能为空数组' });
    return null;
  }
  return cleaned;
}

function validateScenesField(raw: unknown, issues: ValidationIssue[]): SummaryDelta['scenes'] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    issues.push({ path: 'scenes', message: '必须是对象' });
    return undefined;
  }
  checkAllowedKeys(raw, TOOL_ALLOWED_KEYS.update_scenes, 'scenes', issues);
  const out: NonNullable<SummaryDelta['scenes']> = {};

  if (raw.add !== undefined && raw.add !== null) {
    if (!Array.isArray(raw.add)) {
      issues.push({ path: 'scenes.add', message: '必须是数组' });
    } else {
      const valid: SceneDelta[] = [];
      raw.add.forEach((entry, idx) => {
        const prefix = `scenes.add[${idx}]`;
        if (!isPlainObject(entry)) {
          issues.push({ path: prefix, message: '必须是对象' });
          return;
        }
        checkAllowedKeys(entry, SCENE_ADD_UPDATE_KEYS, prefix, issues);
        const path = validateNonEmptyPath(entry.path, `${prefix}.path`, issues);
        if (!path) return;
        if (entry.desc !== undefined && entry.desc !== null && typeof entry.desc !== 'string') {
          issues.push({ path: `${prefix}.desc`, message: '必须是字符串' });
          return;
        }
        const desc = typeof entry.desc === 'string' && entry.desc.trim() ? entry.desc.trim() : undefined;
        valid.push(desc ? { path, desc } : { path });
      });
      if (valid.length) out.add = valid;
    }
  }

  if (raw.update !== undefined && raw.update !== null) {
    if (!Array.isArray(raw.update)) {
      issues.push({ path: 'scenes.update', message: '必须是数组' });
    } else {
      const valid: SceneDelta[] = [];
      raw.update.forEach((entry, idx) => {
        const prefix = `scenes.update[${idx}]`;
        if (!isPlainObject(entry)) {
          issues.push({ path: prefix, message: '必须是对象' });
          return;
        }
        checkAllowedKeys(entry, SCENE_ADD_UPDATE_KEYS, prefix, issues);
        const path = validateNonEmptyPath(entry.path, `${prefix}.path`, issues);
        if (!path) return;
        if (typeof entry.desc !== 'string') {
          issues.push({ path: `${prefix}.desc`, message: '必须提供字符串 desc(空串表示清空描述)' });
          return;
        }
        valid.push({ path, desc: entry.desc.trim() });
      });
      if (valid.length) out.update = valid;
    }
  }

  if (raw.reparent !== undefined && raw.reparent !== null) {
    if (!Array.isArray(raw.reparent)) {
      issues.push({ path: 'scenes.reparent', message: '必须是数组' });
    } else {
      const valid: SceneReparent[] = [];
      raw.reparent.forEach((entry, idx) => {
        const prefix = `scenes.reparent[${idx}]`;
        if (!isPlainObject(entry)) {
          issues.push({ path: prefix, message: '必须是对象' });
          return;
        }
        checkAllowedKeys(entry, SCENE_REPARENT_KEYS, prefix, issues);
        const node = validateNonEmptyPath(entry.node, `${prefix}.node`, issues);
        const newPath = validateNonEmptyPath(entry.newPath, `${prefix}.newPath`, issues);
        if (!node || !newPath) return;
        let descs: Record<string, string> | undefined;
        if (entry.descs !== undefined && entry.descs !== null) {
          if (Array.isArray(entry.descs)) {
            descs = {};
            for (let i = 0; i < entry.descs.length; i++) {
              const item = entry.descs[i];
              const itemPath = `${prefix}.descs[${i}]`;
              if (!isPlainObject(item)) {
                issues.push({ path: itemPath, message: '必须是 { name, desc } 对象' });
                return;
              }
              checkAllowedKeys(item, SCENE_REPARENT_DESC_KEYS, itemPath, issues);
              const k = nonEmptyString(item.name);
              const v = nonEmptyString(item.desc);
              if (!k) {
                issues.push({ path: `${itemPath}.name`, message: '必须是非空地名字符串' });
                return;
              }
              if (!v) {
                issues.push({ path: `${itemPath}.desc`, message: '必须是非空描述字符串' });
                return;
              }
              descs[k] = v;
            }
          } else if (isPlainObject(entry.descs)) {
            descs = {};
            for (const [k, v] of Object.entries(entry.descs)) {
              if (v === undefined || v === null) continue;
              if (typeof v !== 'string') {
                issues.push({ path: `${prefix}.descs.${k}`, message: '必须是字符串' });
                return;
              }
              if (k.trim() && v.trim()) descs[k.trim()] = v.trim();
            }
          } else {
            issues.push({ path: `${prefix}.descs`, message: '必须是 { name, desc } 数组或字符串映射对象' });
            return;
          }
        }
        valid.push(descs && Object.keys(descs).length ? { node, newPath, descs } : { node, newPath });
      });
      if (valid.length) out.reparent = valid;
    }
  }

  return Object.keys(out).length ? out : undefined;
}

const NPC_CLEARABLE_STRING_KEYS: ReadonlySet<string> = new Set([
  'relation',
  'title',
  'desc',
  'outfit',
  'condition',
  'location',
  'affinityNote',
]);

const NPC_STRING_KEYS = [
  'gender',
  'age',
  'relation',
  'ties',
  'title',
  'desc',
  'personality',
  'outfit',
  'condition',
  'location',
  'affinityNote',
] as const;

const NPC_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'name',
  ...NPC_STRING_KEYS,
  'important',
  'follow',
  'affinityInner',
  'affinityOuter',
]);

function validateNpcEntry(
  entry: unknown,
  mode: 'add' | 'update',
  prefix: string,
  issues: ValidationIssue[],
): NpcDelta | null {
  if (!isPlainObject(entry)) {
    issues.push({ path: prefix, message: '必须是对象' });
    return null;
  }
  const beforeIssues = issues.length;
  checkAllowedKeys(entry, NPC_ENTRY_KEYS, prefix, issues);
  const name = nonEmptyString(entry.name);
  if (!name) {
    issues.push({ path: `${prefix}.name`, message: '必须是非空字符串' });
    return null;
  }
  const out: NpcDelta = { name };
  for (const key of NPC_STRING_KEYS) {
    const val = entry[key];
    if (val === undefined || val === null) continue;
    if (key === 'age' && typeof val === 'number' && Number.isFinite(val)) {
      out.age = String(val);
      continue;
    }
    if (typeof val !== 'string') {
      issues.push({ path: `${prefix}.${key}`, message: '必须是字符串' });
    } else {
      const trimmed = val.trim();
      if (trimmed || NPC_CLEARABLE_STRING_KEYS.has(key)) {
        out[key] = trimmed;
      }
    }
  }
  for (const key of ['important', 'follow'] as const) {
    const val = entry[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== 'boolean') {
      issues.push({ path: `${prefix}.${key}`, message: '必须是布尔值' });
    } else {
      out[key] = val;
    }
  }
  for (const key of ['affinityInner', 'affinityOuter'] as const) {
    if (entry[key] === undefined) continue;
    const cleaned = cleanNpcAffinityLevel(entry[key]);
    if (cleaned === undefined) {
      issues.push({ path: `${prefix}.${key}`, message: '必须是 -2 到 2 的整数或 null(未知)' });
    } else {
      out[key] = cleaned;
    }
  }
  if (mode === 'update' && Object.keys(out).length <= 1) {
    if (issues.length === beforeIssues) {
      issues.push({ path: prefix, message: 'npcs.update 至少需提供一项变更字段' });
    }
    return null;
  }
  return out;
}

function validateNpcsField(raw: unknown, issues: ValidationIssue[]): SummaryDelta['npcs'] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    issues.push({ path: 'npcs', message: '必须是对象' });
    return undefined;
  }
  checkAllowedKeys(raw, TOOL_ALLOWED_KEYS.update_npcs, 'npcs', issues);
  const out: NonNullable<SummaryDelta['npcs']> = {};

  for (const bucket of ['add', 'update'] as const) {
    const list = raw[bucket];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) {
      issues.push({ path: `npcs.${bucket}`, message: '必须是数组' });
      continue;
    }
    const valid: NpcDelta[] = [];
    list.forEach((entry, idx) => {
      const cleaned = validateNpcEntry(entry, bucket, `npcs.${bucket}[${idx}]`, issues);
      if (cleaned) valid.push(cleaned);
    });
    if (valid.length) out[bucket] = valid;
  }

  if (raw.remove !== undefined && raw.remove !== null) {
    if (!Array.isArray(raw.remove)) {
      issues.push({ path: 'npcs.remove', message: '必须是字符串数组' });
    } else {
      const valid: string[] = [];
      raw.remove.forEach((entry, idx) => {
        const name = nonEmptyString(entry);
        if (!name) issues.push({ path: `npcs.remove[${idx}]`, message: '必须是非空角色名字符串' });
        else valid.push(name);
      });
      if (valid.length) out.remove = valid;
    }
  }

  return Object.keys(out).length ? out : undefined;
}

interface PlanValidationExisting {
  sameTurnUpdateKeys?: ReadonlySet<string>;
  sameTurnResolveKeys?: ReadonlySet<string>;
  committedUpdateByKey?: ReadonlyMap<string, string>;
  committedResolveByKey?: ReadonlyMap<string, string>;
  draftUpdateKeys?: ReadonlySet<string>;
  draftResolveKeys?: ReadonlySet<string>;
}

function validatePlansField(
  raw: unknown,
  openPlanCount: number,
  issues: ValidationIssue[],
  existing?: PlanValidationExisting,
): SummaryDelta['plans'] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    issues.push({ path: 'plans', message: '必须是对象' });
    return undefined;
  }
  checkAllowedKeys(raw, TOOL_ALLOWED_KEYS.update_plans, 'plans', issues);
  const out: NonNullable<SummaryDelta['plans']> = {};
  const updatedKeys = new Set<string>(existing?.sameTurnUpdateKeys);
  const resolvedKeys = new Set<string>(existing?.sameTurnResolveKeys);

  if (raw.add !== undefined && raw.add !== null) {
    if (!Array.isArray(raw.add)) {
      issues.push({ path: 'plans.add', message: '必须是数组' });
    } else {
      const valid: NonNullable<NonNullable<SummaryDelta['plans']>['add']> = [];
      raw.add.forEach((entry, idx) => {
        const prefix = `plans.add[${idx}]`;
        if (!isPlainObject(entry)) {
          issues.push({ path: prefix, message: '必须是对象' });
          return;
        }
        checkAllowedKeys(entry, PLAN_ADD_KEYS, prefix, issues);
        const content = nonEmptyString(entry.content);
        if (!content) {
          issues.push({ path: `${prefix}.content`, message: '必须是非空字符串' });
          return;
        }
        let kind: 'plan' | 'suspense' = 'plan';
        if (entry.kind !== undefined && entry.kind !== null) {
          if (entry.kind !== 'plan' && entry.kind !== 'suspense') {
            issues.push({ path: `${prefix}.kind`, message: '只能是 "plan" 或 "suspense"' });
            return;
          }
          kind = entry.kind;
        }
        const item: NonNullable<NonNullable<SummaryDelta['plans']>['add']>[number] = { kind, content };
        if (entry.createdTime !== undefined && entry.createdTime !== null) {
          if (typeof entry.createdTime !== 'string') {
            issues.push({ path: `${prefix}.createdTime`, message: '必须是字符串' });
            return;
          }
          if (entry.createdTime.trim()) item.createdTime = entry.createdTime.trim();
        }
        if (entry.targetTime !== undefined && entry.targetTime !== null) {
          if (typeof entry.targetTime !== 'string') {
            issues.push({ path: `${prefix}.targetTime`, message: '必须是字符串' });
            return;
          }
          if (entry.targetTime.trim()) item.targetTime = entry.targetTime.trim();
        }
        valid.push(item);
      });
      if (valid.length) out.add = valid;
    }
  }

  if (raw.update !== undefined && raw.update !== null) {
    if (!Array.isArray(raw.update)) {
      issues.push({ path: 'plans.update', message: '必须是数组' });
    } else {
      const valid: PlanUpdateItem[] = [];
      raw.update.forEach((entry, idx) => {
        const prefix = `plans.update[${idx}]`;
        if (!isPlainObject(entry)) {
          issues.push({ path: prefix, message: '必须是对象' });
          return;
        }
        checkAllowedKeys(entry, PLAN_UPDATE_KEYS, prefix, issues);
        const key = parsePlanRefKey(entry.id, openPlanCount);
        if (!key) {
          issues.push({
            path: `${prefix}.id`,
            message:
              openPlanCount > 0
                ? `无效的计划编号(当前仅允许 p1..p${openPlanCount})`
                : '当前没有未了结计划可更新',
          });
          return;
        }
        if (
          resolvedKeys.has(key) ||
          existing?.committedResolveByKey?.has(key) ||
          existing?.draftResolveKeys?.has(key)
        ) {
          issues.push({ path: prefix, message: `计划 ${key} 不能在同一楼同时 update 和 resolve` });
          return;
        }
        if (updatedKeys.has(key)) {
          issues.push({ path: prefix, message: `计划 ${key} 不能在同一楼重复 update` });
          return;
        }
        const item: PlanUpdateItem = { id: key };
        if (entry.content !== undefined && entry.content !== null) {
          if (typeof entry.content !== 'string') {
            issues.push({ path: `${prefix}.content`, message: '必须是字符串' });
            return;
          }
          if (entry.content.trim()) item.content = entry.content.trim();
        }
        if (entry.targetTime !== undefined && entry.targetTime !== null) {
          if (typeof entry.targetTime !== 'string') {
            issues.push({ path: `${prefix}.targetTime`, message: '必须是字符串' });
            return;
          }
          item.targetTime = entry.targetTime.trim();
        }
        if (item.content === undefined && item.targetTime === undefined) {
          issues.push({ path: prefix, message: 'update 至少需提供非空 content 或 targetTime' });
          return;
        }
        const prevCommitted = existing?.committedUpdateByKey?.get(key);
        if (prevCommitted !== undefined && prevCommitted !== stableJson(item)) {
          issues.push({ path: prefix, message: `计划 ${key} 不能在同一楼重复 update` });
          return;
        }
        updatedKeys.add(key);
        valid.push(item);
      });
      if (valid.length) out.update = valid;
    }
  }

  if (raw.resolve !== undefined && raw.resolve !== null) {
    if (!Array.isArray(raw.resolve)) {
      issues.push({ path: 'plans.resolve', message: '必须是数组' });
    } else {
      const valid: PlanResolveItem[] = [];
      raw.resolve.forEach((entry, idx) => {
        const prefix = `plans.resolve[${idx}]`;
        if (typeof entry === 'string') {
          const key = parsePlanRefKey(entry, openPlanCount);
          if (!key) {
            issues.push({
              path: prefix,
              message:
                openPlanCount > 0
                  ? `无效的计划编号(当前仅允许 p1..p${openPlanCount})`
                  : '当前没有未了结计划可了结',
            });
            return;
          }
          if (
            updatedKeys.has(key) ||
            existing?.committedUpdateByKey?.has(key) ||
            existing?.draftUpdateKeys?.has(key)
          ) {
            issues.push({ path: prefix, message: `计划 ${key} 不能在同一楼同时 update 和 resolve` });
            return;
          }
          if (resolvedKeys.has(key)) {
            issues.push({ path: prefix, message: `计划 ${key} 不能在同一楼重复 resolve` });
            return;
          }
          const prevCommitted = existing?.committedResolveByKey?.get(key);
          if (prevCommitted !== undefined && prevCommitted !== stableJson(key)) {
            issues.push({ path: prefix, message: `计划 ${key} 不能在同一楼重复 resolve` });
            return;
          }
          resolvedKeys.add(key);
          valid.push(key);
          return;
        }
        if (!isPlainObject(entry)) {
          issues.push({ path: prefix, message: '必须是对象或计划编号字符串' });
          return;
        }
        checkAllowedKeys(entry, PLAN_RESOLVE_KEYS, prefix, issues);
        const key = parsePlanRefKey(entry.id, openPlanCount);
        if (!key) {
          issues.push({
            path: `${prefix}.id`,
            message:
              openPlanCount > 0
                ? `无效的计划编号(当前仅允许 p1..p${openPlanCount})`
                : '当前没有未了结计划可了结',
          });
          return;
        }
        if (
          updatedKeys.has(key) ||
          existing?.committedUpdateByKey?.has(key) ||
          existing?.draftUpdateKeys?.has(key)
        ) {
          issues.push({ path: prefix, message: `计划 ${key} 不能在同一楼同时 update 和 resolve` });
          return;
        }
        if (resolvedKeys.has(key)) {
          issues.push({ path: prefix, message: `计划 ${key} 不能在同一楼重复 resolve` });
          return;
        }
        let outcome: PlanOutcome | undefined;
        if (entry.outcome !== undefined && entry.outcome !== null) {
          if (entry.outcome !== 'done' && entry.outcome !== 'cancelled' && entry.outcome !== 'failed') {
            issues.push({ path: `${prefix}.outcome`, message: '只能是 "done"、"cancelled" 或 "failed"' });
            return;
          }
          outcome = entry.outcome;
        }
        if (entry.reason !== undefined && entry.reason !== null && typeof entry.reason !== 'string') {
          issues.push({ path: `${prefix}.reason`, message: '必须是字符串' });
          return;
        }
        const item: Exclude<PlanResolveItem, string> = { id: key };
        if (outcome) item.outcome = outcome;
        if (typeof entry.reason === 'string' && entry.reason.trim()) item.reason = entry.reason.trim();
        const prevCommitted = existing?.committedResolveByKey?.get(key);
        if (prevCommitted !== undefined && prevCommitted !== stableJson(item)) {
          issues.push({ path: prefix, message: `计划 ${key} 不能在同一楼重复 resolve` });
          return;
        }
        resolvedKeys.add(key);
        valid.push(item);
      });
      if (valid.length) out.resolve = valid;
    }
  }

  return Object.keys(out).length ? out : undefined;
}

function validateLifeDetailsField(
  raw: unknown,
  lifeDetailCount: number,
  issues: ValidationIssue[],
): SummaryDelta['lifeDetails'] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    issues.push({ path: 'lifeDetails', message: '必须是对象' });
    return undefined;
  }
  checkAllowedKeys(raw, TOOL_ALLOWED_KEYS.update_life_details, 'lifeDetails', issues);
  const out: NonNullable<SummaryDelta['lifeDetails']> = {};

  if (raw.add !== undefined && raw.add !== null) {
    if (!Array.isArray(raw.add)) {
      issues.push({ path: 'lifeDetails.add', message: '必须是数组' });
    } else {
      const valid: LifeDetailAdd[] = [];
      raw.add.forEach((entry, idx) => {
        const prefix = `lifeDetails.add[${idx}]`;
        if (!isPlainObject(entry)) {
          issues.push({ path: prefix, message: '必须是对象' });
          return;
        }
        checkAllowedKeys(entry, LIFE_DETAIL_ADD_KEYS, prefix, issues);
        const subject = nonEmptyString(entry.subject);
        if (!subject) {
          issues.push({ path: `${prefix}.subject`, message: '必须提供所属人物 subject(user 或主要角色名)' });
          return;
        }
        const text = nonEmptyString(entry.text);
        if (!text) {
          issues.push({ path: `${prefix}.text`, message: '必须是非空字符串' });
          return;
        }
        const item: LifeDetailAdd = { subject, text };
        if (entry.topics !== undefined && entry.topics !== null) {
          if (!isStringArray(entry.topics)) {
            issues.push({ path: `${prefix}.topics`, message: '必须是字符串数组' });
          } else {
            item.topics = entry.topics.map(s => s.trim()).filter(Boolean);
          }
        }
        if (entry.anchors !== undefined && entry.anchors !== null) {
          if (!isStringArray(entry.anchors)) {
            issues.push({ path: `${prefix}.anchors`, message: '必须是字符串数组' });
          } else {
            item.anchors = entry.anchors.map(s => s.trim()).filter(Boolean);
          }
        }
        if (entry.until !== undefined && entry.until !== null) {
          if (typeof entry.until !== 'string') {
            issues.push({ path: `${prefix}.until`, message: '必须是字符串' });
          } else if (entry.until.trim()) {
            item.until = entry.until.trim();
          }
        }
        valid.push(item);
      });
      if (valid.length) out.add = valid;
    }
  }

  if (raw.update !== undefined && raw.update !== null) {
    if (!Array.isArray(raw.update)) {
      issues.push({ path: 'lifeDetails.update', message: '必须是数组' });
    } else {
      const valid: LifeDetailUpdate[] = [];
      raw.update.forEach((entry, idx) => {
        const prefix = `lifeDetails.update[${idx}]`;
        if (!isPlainObject(entry)) {
          issues.push({ path: prefix, message: '必须是对象' });
          return;
        }
        const beforeIssues = issues.length;
        checkAllowedKeys(entry, LIFE_DETAIL_UPDATE_KEYS, prefix, issues);
        if (!isValidDetailRef(entry.id, lifeDetailCount)) {
          issues.push({
            path: `${prefix}.id`,
            message:
              lifeDetailCount > 0
                ? `无效的档案编号(当前仅允许 d1..d${lifeDetailCount})`
                : '当前没有生活小档案可更新',
          });
          return;
        }
        const item: LifeDetailUpdate = { id: String(entry.id).trim() };
        if (entry.subject !== undefined && entry.subject !== null) {
          if (typeof entry.subject !== 'string') {
            issues.push({ path: `${prefix}.subject`, message: '必须是字符串' });
          } else if (entry.subject.trim()) {
            item.subject = entry.subject.trim();
          }
        }
        if (entry.text !== undefined && entry.text !== null) {
          if (typeof entry.text !== 'string') {
            issues.push({ path: `${prefix}.text`, message: '必须是字符串' });
          } else if (entry.text.trim()) {
            item.text = entry.text.trim();
          }
        }
        if (entry.topics !== undefined && entry.topics !== null) {
          if (!isStringArray(entry.topics)) {
            issues.push({ path: `${prefix}.topics`, message: '必须是字符串数组' });
          } else {
            item.topics = entry.topics.map(s => s.trim()).filter(Boolean);
          }
        }
        if (entry.anchors !== undefined && entry.anchors !== null) {
          if (!isStringArray(entry.anchors)) {
            issues.push({ path: `${prefix}.anchors`, message: '必须是字符串数组' });
          } else {
            item.anchors = entry.anchors.map(s => s.trim()).filter(Boolean);
          }
        }
        if (entry.until !== undefined && entry.until !== null) {
          if (typeof entry.until !== 'string') {
            issues.push({ path: `${prefix}.until`, message: '必须是字符串' });
          } else {
            item.until = entry.until.trim();
          }
        }
        if (Object.keys(item).length <= 1) {
          if (issues.length === beforeIssues) {
            issues.push({ path: prefix, message: 'lifeDetails.update 至少需提供一项变更字段' });
          }
          return;
        }
        valid.push(item);
      });
      if (valid.length) out.update = valid;
    }
  }

  for (const bucket of ['archive', 'remove'] as const) {
    const list = raw[bucket];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) {
      issues.push({ path: `lifeDetails.${bucket}`, message: '必须是编号字符串数组' });
      continue;
    }
    const valid: string[] = [];
    list.forEach((entry, idx) => {
      if (!isValidDetailRef(entry, lifeDetailCount)) {
        issues.push({
          path: `lifeDetails.${bucket}[${idx}]`,
          message:
            lifeDetailCount > 0
              ? `无效的档案编号(当前仅允许 d1..d${lifeDetailCount})`
              : `当前没有生活小档案可 ${bucket}`,
        });
      } else {
        valid.push(String(entry).trim());
      }
    });
    if (valid.length) out[bucket] = valid;
  }

  return Object.keys(out).length ? out : undefined;
}

// 仅校验字段形态与 kN 编号边界;NPC 名册归属过滤留给下游 finalizeKnowledge 统一处理。
function validateKnowledgeShape(
  raw: unknown,
  knowledgeCount: number,
  issues: ValidationIssue[],
): SummaryDelta['knowledge'] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    issues.push({ path: 'knowledge', message: '必须是对象' });
    return undefined;
  }
  checkAllowedKeys(raw, TOOL_ALLOWED_KEYS.update_knowledge, 'knowledge', issues);
  const out: NonNullable<SummaryDelta['knowledge']> = {};

  if (raw.add !== undefined && raw.add !== null) {
    if (!Array.isArray(raw.add)) {
      issues.push({ path: 'knowledge.add', message: '必须是数组' });
    } else {
      const valid: NonNullable<NonNullable<SummaryDelta['knowledge']>['add']> = [];
      raw.add.forEach((entry, idx) => {
        const prefix = `knowledge.add[${idx}]`;
        if (!isPlainObject(entry)) {
          issues.push({ path: prefix, message: '必须是对象' });
          return;
        }
        checkAllowedKeys(entry, KNOWLEDGE_ADD_KEYS, prefix, issues);
        const who = nonEmptyString(entry.who) ?? nonEmptyString(entry.subject) ?? nonEmptyString(entry.name);
        const text = nonEmptyString(entry.text);
        if (!who) {
          issues.push({ path: `${prefix}.who`, message: '必须是非空字符串' });
          return;
        }
        if (!text) {
          issues.push({ path: `${prefix}.text`, message: '必须是非空字符串' });
          return;
        }
        valid.push({ who, text });
      });
      if (valid.length) out.add = valid;
    }
  }

  if (raw.update !== undefined && raw.update !== null) {
    if (!Array.isArray(raw.update)) {
      issues.push({ path: 'knowledge.update', message: '必须是数组' });
    } else {
      const valid: NonNullable<NonNullable<SummaryDelta['knowledge']>['update']> = [];
      raw.update.forEach((entry, idx) => {
        const prefix = `knowledge.update[${idx}]`;
        if (!isPlainObject(entry)) {
          issues.push({ path: prefix, message: '必须是对象' });
          return;
        }
        checkAllowedKeys(entry, KNOWLEDGE_UPDATE_KEYS, prefix, issues);
        if (!isValidKnowledgeRef(entry.id, knowledgeCount)) {
          issues.push({
            path: `${prefix}.id`,
            message:
              knowledgeCount > 0
                ? `无效的了解条目编号(当前仅允许 k1..k${knowledgeCount})`
                : '当前没有了解条目可更新',
          });
          return;
        }
        const text = nonEmptyString(entry.text);
        if (!text) {
          issues.push({ path: `${prefix}.text`, message: '必须是非空字符串' });
          return;
        }
        valid.push({ id: String(entry.id).trim(), text });
      });
      if (valid.length) out.update = valid;
    }
  }

  if (raw.remove !== undefined && raw.remove !== null) {
    if (!Array.isArray(raw.remove)) {
      issues.push({ path: 'knowledge.remove', message: '必须是编号字符串数组' });
    } else {
      const valid: string[] = [];
      raw.remove.forEach((entry, idx) => {
        if (!isValidKnowledgeRef(entry, knowledgeCount)) {
          issues.push({
            path: `knowledge.remove[${idx}]`,
            message:
              knowledgeCount > 0
                ? `无效的了解条目编号(当前仅允许 k1..k${knowledgeCount})`
                : '当前没有了解条目可删除',
          });
        } else {
          valid.push(String(entry).trim());
        }
      });
      if (valid.length) out.remove = valid;
    }
  }

  return Object.keys(out).length ? out : undefined;
}

function validateVarsField(raw: unknown, issues: ValidationIssue[]): VarOp[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    issues.push({ path: 'vars', message: '必须是变量命令数组' });
    return undefined;
  }
  const valid: VarOp[] = [];
  raw.forEach((entry, idx) => {
    const prefix = `vars[${idx}]`;
    if (!isPlainObject(entry)) {
      issues.push({ path: prefix, message: '必须是对象' });
      return;
    }
    checkAllowedKeys(entry, VAR_OP_KEYS, prefix, issues);
    const op = entry.op;
    if (op !== 'set' && op !== 'assign' && op !== 'remove' && op !== 'add') {
      issues.push({ path: `${prefix}.op`, message: '只能是 "set"、"assign"、"remove" 或 "add"' });
      return;
    }
    if (typeof entry.path !== 'string') {
      issues.push({ path: `${prefix}.path`, message: '必须是字符串(空串表示根)' });
      return;
    }
    const trimmedPath = entry.path.trim();
    const pathSegments = trimmedPath ? trimmedPath.split('.').filter(Boolean) : [];
    if (trimmedPath !== '' && pathSegments.length === 0) {
      issues.push({ path: `${prefix}.path`, message: '路径不能仅包含点号(根路径请使用空字符串 "")' });
      return;
    }
    const vo: VarOp = { op, path: trimmedPath };
    if (entry.key !== undefined && entry.key !== null) {
      if (typeof entry.key === 'string') {
        const trimmed = entry.key.trim();
        if (trimmed) vo.key = trimmed;
      } else if (typeof entry.key === 'number' && Number.isInteger(entry.key) && entry.key >= 0) {
        vo.key = entry.key;
      } else {
        issues.push({ path: `${prefix}.key`, message: '必须是字符串或非负整数下标' });
        return;
      }
    }
    if ((op === 'set' || op === 'add') && vo.key !== undefined) {
      issues.push({
        path: `${prefix}.key`,
        message: `${op} 命令不支持 key 字段(请改用 assign,或将键写入 path)`,
      });
      return;
    }

    const isRoot = pathSegments.length === 0;
    if (op === 'set' || op === 'assign') {
      let resolvedValue: JsonValue | undefined;
      let hasValue = false;
      if (entry.valueJson !== undefined && entry.valueJson !== null) {
        if (typeof entry.valueJson !== 'string') {
          issues.push({ path: `${prefix}.valueJson`, message: '必须是合法 JSON 字符串' });
          return;
        }
        if (entry.valueJson.trim()) {
          try {
            resolvedValue = JSON.parse(entry.valueJson) as JsonValue;
            hasValue = true;
          } catch {
            issues.push({ path: `${prefix}.valueJson`, message: '不是合法 JSON 字符串' });
            return;
          }
        }
      }
      if (!hasValue && entry.value !== undefined) {
        resolvedValue = entry.value as JsonValue;
        hasValue = true;
      }
      if (!hasValue) {
        issues.push({ path: `${prefix}.value`, message: `${op} 命令必须提供 value 或 valueJson` });
        return;
      }
      if (isRoot && op === 'set' && !isPlainObject(resolvedValue)) {
        issues.push({ path: `${prefix}.value`, message: '根路径 set 命令的 value 必须是对象' });
        return;
      }
      if (isRoot && op === 'assign' && vo.key === undefined) {
        issues.push({ path: `${prefix}.key`, message: '根路径 assign 命令必须提供非空 key' });
        return;
      }
      vo.value = resolvedValue;
    } else if (op === 'add') {
      if (isRoot) {
        issues.push({ path: `${prefix}.path`, message: 'add 命令不能直接作用于空根路径' });
        return;
      }
      if (typeof entry.delta !== 'number' || !Number.isFinite(entry.delta)) {
        issues.push({ path: `${prefix}.delta`, message: 'add 命令必须提供有限数字 delta' });
        return;
      }
      vo.delta = entry.delta;
    } else if (isRoot && vo.key === undefined) {
      issues.push({ path: `${prefix}.key`, message: '根路径 remove 命令必须提供非空 key' });
      return;
    }
    valid.push(vo);
  });
  return valid.length ? valid : undefined;
}

/**
 * 校验单楼摘要增量对象(JSON 模式与正文回退共用)。
 * 即使存在非致命字段错误,只要合法部分(尤其 summary)存在也会填入 partial,供耗尽重试时保底落盘。
 */
export function validateSummaryDelta(
  raw: unknown,
  ctx: SummaryValidationContext,
  opts: { existingPlans?: SummaryDelta['plans'] } = {},
): ValidationResult<ValidatedSummaryDelta> {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: '输出必须是合法 JSON 对象' }] };
  }
  const issues: ValidationIssue[] = [];
  const partial: Partial<SummaryDelta> = {};
  checkAllowedKeys(raw, SUMMARY_DELTA_TOP_KEYS, '$', issues);

  const summary = nonEmptyString(raw.summary);
  if (!summary) {
    issues.push({ path: 'summary', message: '必须提供非空摘要正文 summary' });
  } else {
    partial.summary = summary;
  }

  if (raw.time !== undefined && raw.time !== null) {
    if (typeof raw.time !== 'string') issues.push({ path: 'time', message: '必须是字符串' });
    else if (raw.time.trim()) partial.time = raw.time.trim();
  }
  if (raw.timeStart !== undefined && raw.timeStart !== null) {
    if (typeof raw.timeStart !== 'string') issues.push({ path: 'timeStart', message: '必须是字符串' });
    else if (raw.timeStart.trim()) partial.timeStart = raw.timeStart.trim();
  }
  if (raw.timeEnd !== undefined && raw.timeEnd !== null) {
    if (typeof raw.timeEnd !== 'string') issues.push({ path: 'timeEnd', message: '必须是字符串' });
    else if (raw.timeEnd.trim()) partial.timeEnd = raw.timeEnd.trim();
  }
  if (!ctx.hasTimeTags) {
    if (!partial.timeStart) issues.push({ path: 'timeStart', message: '正文无时间标签,必须提供非空 timeStart' });
    if (!partial.timeEnd) issues.push({ path: 'timeEnd', message: '正文无时间标签,必须提供非空 timeEnd' });
  }

  if (raw.location !== undefined && raw.location !== null) {
    if (typeof raw.location !== 'string') issues.push({ path: 'location', message: '必须是字符串' });
    else if (raw.location.trim()) partial.location = raw.location.trim();
  }
  if (raw.locationPath !== undefined && raw.locationPath !== null) {
    if (!isStringArray(raw.locationPath)) {
      issues.push({ path: 'locationPath', message: '必须是字符串数组' });
    } else {
      partial.locationPath = raw.locationPath.map(s => s.trim()).filter(Boolean);
    }
  }

  const sceneFocus = validateSceneFocusField(raw.sceneFocus, issues);
  if (sceneFocus !== undefined) partial.sceneFocus = sceneFocus;

  const protagonist = validateProtagonistField(raw.protagonist, issues);
  if (protagonist) partial.protagonist = protagonist;

  const items = validateItemsField(raw.items, issues);
  if (items) partial.items = items;

  const scenes = validateScenesField(raw.scenes, issues);
  if (scenes) partial.scenes = scenes;

  const npcs = validateNpcsField(raw.npcs, issues);
  if (npcs) partial.npcs = npcs;

  const plans = validatePlansField(
    raw.plans,
    ctx.openPlanCount,
    issues,
    opts.existingPlans
      ? {
          committedUpdateByKey: indexPlanOps(opts.existingPlans.update, ctx.openPlanCount),
          committedResolveByKey: indexPlanOps(opts.existingPlans.resolve, ctx.openPlanCount),
        }
      : undefined,
  );
  if (plans) partial.plans = plans;

  const lifeDetails = validateLifeDetailsField(raw.lifeDetails, ctx.lifeDetailCount, issues);
  if (lifeDetails) partial.lifeDetails = lifeDetails;

  if (ctx.includeKnowledge) {
    const knowledge = validateKnowledgeShape(raw.knowledge, ctx.knowledgeCount, issues);
    if (knowledge) partial.knowledge = knowledge;
  }

  if (ctx.includeVars) {
    const vars = validateVarsField(raw.vars, issues);
    if (vars) partial.vars = vars;
  }

  if (issues.length === 0 && partial.summary) {
    return { ok: true, value: { ...partial, summary: partial.summary } };
  }
  return {
    ok: false,
    issues,
    ...(Object.keys(partial).length > 0 ? { partial } : {}),
  };
}

function stableJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  const rec = v as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter(k => rec[k] !== undefined)
    .sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
}

function concatOpt<T>(a?: T[], b?: T[], dedupeAcrossBase = false): T[] | undefined {
  if (!a?.length) return b?.length ? [...b] : undefined;
  if (!b?.length) return [...a];
  if (!dedupeAcrossBase) return [...a, ...b];
  const baseCounts = new Map<string, number>();
  for (const item of a) {
    const key = stableJson(item);
    baseCounts.set(key, (baseCounts.get(key) ?? 0) + 1);
  }
  const out = [...a];
  for (const item of b) {
    const key = stableJson(item);
    const remaining = baseCounts.get(key) ?? 0;
    if (remaining > 0) {
      baseCounts.set(key, remaining - 1);
      continue;
    }
    out.push(item);
  }
  return out;
}

export function mergeSummaryDeltas(
  base: Partial<SummaryDelta>,
  patch: Partial<SummaryDelta>,
  opts: { dedupeArrays?: boolean } = {},
): Partial<SummaryDelta> {
  const dedupeArrays = opts.dedupeArrays ?? false;
  const out: Partial<SummaryDelta> = { ...base };

  if (patch.summary !== undefined) out.summary = patch.summary;
  if (patch.time !== undefined) out.time = patch.time;
  if (patch.timeStart !== undefined) out.timeStart = patch.timeStart;
  if (patch.timeEnd !== undefined) out.timeEnd = patch.timeEnd;
  if (patch.location !== undefined) {
    if (patch.location !== base.location && patch.locationPath === undefined) {
      delete out.locationPath;
    }
    out.location = patch.location;
  }
  if (patch.locationPath !== undefined) out.locationPath = [...patch.locationPath];
  if (patch.sceneFocus !== undefined) out.sceneFocus = patch.sceneFocus;

  if (patch.protagonist) {
    out.protagonist = { ...base.protagonist, ...patch.protagonist };
  }

  if (patch.items) {
    const add = concatOpt(base.items?.add, patch.items.add, dedupeArrays);
    const update = concatOpt(base.items?.update, patch.items.update, dedupeArrays);
    const remove = concatOpt(base.items?.remove, patch.items.remove, dedupeArrays);
    const merged = { ...(add ? { add } : {}), ...(update ? { update } : {}), ...(remove ? { remove } : {}) };
    if (Object.keys(merged).length > 0) out.items = merged;
  }

  if (patch.scenes) {
    const add = concatOpt(base.scenes?.add, patch.scenes.add, dedupeArrays);
    const update = concatOpt(base.scenes?.update, patch.scenes.update, dedupeArrays);
    const reparent = concatOpt(base.scenes?.reparent, patch.scenes.reparent, dedupeArrays);
    const merged = {
      ...(add ? { add } : {}),
      ...(update ? { update } : {}),
      ...(reparent ? { reparent } : {}),
    };
    if (Object.keys(merged).length > 0) out.scenes = merged;
  }

  if (patch.npcs) {
    const add = concatOpt(base.npcs?.add, patch.npcs.add, dedupeArrays);
    const update = concatOpt(base.npcs?.update, patch.npcs.update, dedupeArrays);
    const remove = concatOpt(base.npcs?.remove, patch.npcs.remove, dedupeArrays);
    const merged = { ...(add ? { add } : {}), ...(update ? { update } : {}), ...(remove ? { remove } : {}) };
    if (Object.keys(merged).length > 0) out.npcs = merged;
  }

  if (patch.plans) {
    const add = concatOpt(base.plans?.add, patch.plans.add, dedupeArrays);
    const update = concatOpt(base.plans?.update, patch.plans.update, dedupeArrays);
    const resolve = concatOpt(base.plans?.resolve, patch.plans.resolve, dedupeArrays);
    const merged = {
      ...(add ? { add } : {}),
      ...(update ? { update } : {}),
      ...(resolve ? { resolve } : {}),
    };
    if (Object.keys(merged).length > 0) out.plans = merged;
  }

  if (patch.lifeDetails) {
    const add = concatOpt(base.lifeDetails?.add, patch.lifeDetails.add, dedupeArrays);
    const update = concatOpt(base.lifeDetails?.update, patch.lifeDetails.update, dedupeArrays);
    const archive = concatOpt(base.lifeDetails?.archive, patch.lifeDetails.archive, dedupeArrays);
    const remove = concatOpt(base.lifeDetails?.remove, patch.lifeDetails.remove, dedupeArrays);
    const merged = {
      ...(add ? { add } : {}),
      ...(update ? { update } : {}),
      ...(archive ? { archive } : {}),
      ...(remove ? { remove } : {}),
    };
    if (Object.keys(merged).length > 0) out.lifeDetails = merged;
  }

  if (patch.knowledge) {
    const add = concatOpt(base.knowledge?.add, patch.knowledge.add, dedupeArrays);
    const update = concatOpt(base.knowledge?.update, patch.knowledge.update, dedupeArrays);
    const remove = concatOpt(base.knowledge?.remove, patch.knowledge.remove, dedupeArrays);
    const merged = { ...(add ? { add } : {}), ...(update ? { update } : {}), ...(remove ? { remove } : {}) };
    if (Object.keys(merged).length > 0) out.knowledge = merged;
  }

  if (patch.vars) {
    const vars = concatOpt(base.vars, patch.vars, dedupeArrays);
    if (vars) out.vars = vars;
  }

  return out;
}

export function mergeRecordSummaryFields(
  base: Partial<RecordSummaryFields>,
  patch: Partial<RecordSummaryFields>,
): Partial<RecordSummaryFields> {
  const out: Partial<RecordSummaryFields> = { ...base };
  if (patch.summary !== undefined) out.summary = patch.summary;
  if (patch.timeStart !== undefined) out.timeStart = patch.timeStart;
  if (patch.timeEnd !== undefined) out.timeEnd = patch.timeEnd;
  if (patch.location !== undefined) {
    if (patch.location !== base.location && patch.locationPath === undefined) {
      delete out.locationPath;
    }
    out.location = patch.location;
  }
  if (patch.locationPath !== undefined) out.locationPath = [...patch.locationPath];
  return out;
}

function isSummaryToolName(name: string): name is SummaryToolName {
  return SUMMARY_TOOL_NAME_SET.has(name);
}

function collectPlanRefKeys(
  items: ReadonlyArray<PlanUpdateItem | PlanResolveItem> | undefined,
  openPlanCount: number,
): Set<string> {
  const keys = new Set<string>();
  if (!items) return keys;
  for (const item of items) {
    const rawId = typeof item === 'string' ? item : item.id;
    const key = parsePlanRefKey(rawId, openPlanCount);
    if (key) keys.add(key);
  }
  return keys;
}

function indexPlanOps(
  items: ReadonlyArray<PlanUpdateItem | PlanResolveItem> | undefined,
  openPlanCount: number,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!items) return map;
  for (const item of items) {
    const rawId = typeof item === 'string' ? item : item.id;
    const key = parsePlanRefKey(rawId, openPlanCount);
    if (!key) continue;
    const normalized = typeof item === 'string' ? key : { ...item, id: key };
    map.set(key, stableJson(normalized));
  }
  return map;
}

export function mergeDraftWithCommittedTools(
  draft: Partial<SummaryDelta>,
  committed: Partial<SummaryDelta>,
  openPlanCount: number,
): Partial<SummaryDelta> {
  if (Object.keys(draft).length === 0) return { ...committed };
  if (Object.keys(committed).length === 0) return { ...draft };
  const baseDraft: Partial<SummaryDelta> = { ...draft };
  for (const key of ['protagonist', 'items', 'scenes', 'npcs', 'lifeDetails', 'knowledge', 'vars'] as const) {
    if (committed[key] !== undefined) delete baseDraft[key];
  }
  if (baseDraft.plans && committed.plans) {
    const committedUpd = collectPlanRefKeys(committed.plans.update, openPlanCount);
    const committedRes = collectPlanRefKeys(committed.plans.resolve, openPlanCount);
    const nextAdd = committed.plans.add?.length ? undefined : baseDraft.plans.add;
    const nextUpdate = baseDraft.plans.update?.filter(item => {
      const key = parsePlanRefKey(item.id, openPlanCount);
      return !key || !committedUpd.has(key);
    });
    const nextResolve = baseDraft.plans.resolve?.filter(item => {
      const key = parsePlanRefKey(typeof item === 'string' ? item : item.id, openPlanCount);
      return !key || !committedRes.has(key);
    });
    const nextPlans: NonNullable<SummaryDelta['plans']> = {
      ...(nextAdd?.length ? { add: nextAdd } : {}),
      ...(nextUpdate?.length ? { update: nextUpdate } : {}),
      ...(nextResolve?.length ? { resolve: nextResolve } : {}),
    };
    if (Object.keys(nextPlans).length > 0) baseDraft.plans = nextPlans;
    else delete baseDraft.plans;
  }
  return mergeSummaryDeltas(baseDraft, committed, { dedupeArrays: true });
}

export function pickRecordSummaryFields(slice: Partial<SummaryDelta>): Partial<RecordSummaryFields> {
  const out: Partial<RecordSummaryFields> = {};
  if (slice.summary !== undefined) out.summary = slice.summary;
  if (slice.timeStart !== undefined) out.timeStart = slice.timeStart;
  if (slice.timeEnd !== undefined) out.timeEnd = slice.timeEnd;
  if (slice.location !== undefined) out.location = slice.location;
  if (slice.locationPath !== undefined) out.locationPath = [...slice.locationPath];
  return out;
}

const TOOLS_CHECKED_IN_DISPATCHER: ReadonlySet<SummaryToolName> = new Set([
  'record_summary',
  'update_scene_focus',
  'update_vars',
]);

function hasNonEmptySceneFocusPayload(args: Record<string, unknown>): boolean {
  for (const key of ['situation', 'tension', 'pendingBeat'] as const) {
    const val = args[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== 'string' || val.trim().length > 0) return true;
  }
  const participants = args.participants;
  if (participants === undefined || participants === null) return false;
  if (!Array.isArray(participants)) return true;
  return participants.some(p => typeof p !== 'string' || p.trim().length > 0);
}

function validateSingleToolCall(
  name: SummaryToolName,
  args: Record<string, unknown>,
  ctx: SummaryValidationContext,
  extra: {
    existingRecordSummary?: Partial<RecordSummaryFields>;
    existingPlans?: PlanValidationExisting;
  } = {},
): { issues: ValidationIssue[]; slice: Partial<SummaryDelta> } {
  const issues: ValidationIssue[] = [];
  const slice: Partial<SummaryDelta> = {};

  if ((name === 'update_knowledge' && !ctx.includeKnowledge) || (name === 'update_vars' && !ctx.includeVars)) {
    return { issues, slice };
  }

  if (TOOLS_CHECKED_IN_DISPATCHER.has(name)) {
    const allowed = TOOL_ALLOWED_KEYS[name];
    const unknownKeys = Object.keys(args).filter(k => !allowed.has(k));
    if (unknownKeys.length > 0) {
      issues.push({
        path: name,
        message: `包含未定义参数 ${unknownKeys.join(', ')}(仅允许: ${[...allowed].join(', ')})`,
      });
    }
  }

  switch (name) {
    case 'record_summary': {
      const prior = extra.existingRecordSummary;
      const rawSummary = args.summary;
      if (rawSummary !== undefined && rawSummary !== null && typeof rawSummary !== 'string') {
        issues.push({ path: 'summary', message: '必须是字符串' });
      } else {
        const summary = nonEmptyString(rawSummary) ?? nonEmptyString(prior?.summary);
        if (!summary) issues.push({ path: 'summary', message: '必须提供非空摘要正文 summary' });
        else slice.summary = summary;
      }

      if (args.timeStart !== undefined && args.timeStart !== null && typeof args.timeStart !== 'string') {
        issues.push({ path: 'timeStart', message: '必须是字符串' });
      } else {
        const timeStart = nonEmptyString(args.timeStart) ?? nonEmptyString(prior?.timeStart);
        if (timeStart) slice.timeStart = timeStart;
      }

      if (args.timeEnd !== undefined && args.timeEnd !== null && typeof args.timeEnd !== 'string') {
        issues.push({ path: 'timeEnd', message: '必须是字符串' });
      } else {
        const timeEnd = nonEmptyString(args.timeEnd) ?? nonEmptyString(prior?.timeEnd);
        if (timeEnd) slice.timeEnd = timeEnd;
      }

      if (!ctx.hasTimeTags) {
        if (!slice.timeStart) issues.push({ path: 'timeStart', message: '正文无时间标签,必须提供非空 timeStart' });
        if (!slice.timeEnd) issues.push({ path: 'timeEnd', message: '正文无时间标签,必须提供非空 timeEnd' });
      }

      let locationChanged = false;
      if (args.location !== undefined && args.location !== null && typeof args.location !== 'string') {
        issues.push({ path: 'location', message: '必须是字符串' });
      } else {
        const nextLocation = nonEmptyString(args.location);
        if (nextLocation) {
          slice.location = nextLocation;
          locationChanged = nextLocation !== prior?.location;
        } else if (prior?.location) {
          slice.location = prior.location;
        }
      }

      if (args.locationPath !== undefined && args.locationPath !== null) {
        if (!isStringArray(args.locationPath)) issues.push({ path: 'locationPath', message: '必须是字符串数组' });
        else slice.locationPath = args.locationPath.map(s => s.trim()).filter(Boolean);
      } else if (!locationChanged && prior?.locationPath !== undefined) {
        slice.locationPath = [...prior.locationPath];
      }
      return { issues, slice };
    }
    case 'update_scene_focus': {
      if (args.clear !== undefined && args.clear !== null && typeof args.clear !== 'boolean') {
        issues.push({ path: 'clear', message: '必须是布尔值' });
        return { issues, slice };
      }
      if (args.clear === true) {
        if (hasNonEmptySceneFocusPayload(args)) {
          issues.push({ path: 'clear', message: 'clear:true 不能与非空局势字段同时提供' });
          return { issues, slice };
        }
        slice.sceneFocus = null;
        return { issues, slice };
      }
      const focus = validateSceneFocusField(
        {
          ...(args.situation !== undefined ? { situation: args.situation } : {}),
          ...(args.participants !== undefined ? { participants: args.participants } : {}),
          ...(args.tension !== undefined ? { tension: args.tension } : {}),
          ...(args.pendingBeat !== undefined ? { pendingBeat: args.pendingBeat } : {}),
        },
        issues,
      );
      if (focus !== undefined) slice.sceneFocus = focus;
      return { issues, slice };
    }
    case 'update_protagonist': {
      const protagonist = validateProtagonistField(args, issues);
      if (protagonist) slice.protagonist = protagonist;
      if (issues.length === 0 && !slice.protagonist) {
        issues.push({ path: name, message: '未提供任何有效主角变更字段(无变化请不要调用此工具)' });
      }
      return { issues, slice };
    }
    case 'update_items': {
      const items = validateItemsField(args, issues);
      if (items) slice.items = items;
      if (issues.length === 0 && !slice.items) {
        issues.push({ path: name, message: '未提供任何有效物品变更(无变化请不要调用此工具)' });
      }
      return { issues, slice };
    }
    case 'update_scenes': {
      const scenes = validateScenesField(args, issues);
      if (scenes) slice.scenes = scenes;
      if (issues.length === 0 && !slice.scenes) {
        issues.push({ path: name, message: '未提供任何有效地点变更(无变化请不要调用此工具)' });
      }
      return { issues, slice };
    }
    case 'update_npcs': {
      const npcs = validateNpcsField(args, issues);
      if (npcs) slice.npcs = npcs;
      if (issues.length === 0 && !slice.npcs) {
        issues.push({ path: name, message: '未提供任何有效 NPC 变更(无变化请不要调用此工具)' });
      }
      return { issues, slice };
    }
    case 'update_plans': {
      const plans = validatePlansField(args, ctx.openPlanCount, issues, extra.existingPlans);
      if (plans) slice.plans = plans;
      if (issues.length === 0 && !slice.plans) {
        issues.push({ path: name, message: '未提供任何有效计划变更(无变化请不要调用此工具)' });
      }
      return { issues, slice };
    }
    case 'update_life_details': {
      const lifeDetails = validateLifeDetailsField(args, ctx.lifeDetailCount, issues);
      if (lifeDetails) slice.lifeDetails = lifeDetails;
      if (issues.length === 0 && !slice.lifeDetails) {
        issues.push({ path: name, message: '未提供任何有效生活小档案变更(无变化请不要调用此工具)' });
      }
      return { issues, slice };
    }
    case 'update_knowledge': {
      const knowledge = validateKnowledgeShape(args, ctx.knowledgeCount, issues);
      if (knowledge) slice.knowledge = knowledge;
      if (issues.length === 0 && !slice.knowledge) {
        issues.push({ path: name, message: '未提供任何有效了解清单变更(无变化请不要调用此工具)' });
      }
      return { issues, slice };
    }
    case 'update_vars': {
      if (!Array.isArray(args.ops) || args.ops.length === 0) {
        issues.push({ path: 'ops', message: '必须提供非空变量命令数组 ops' });
        return { issues, slice };
      }
      const vars = validateVarsField(args.ops, issues);
      if (vars) slice.vars = vars;
      return { issues, slice };
    }
    default: {
      const _exhaustive: never = name;
      return _exhaustive;
    }
  }
}

export function mergeAndValidateSummaryToolCalls(
  toolCalls: ToolCall[],
  content: string,
  ctx: SummaryValidationContext,
  opts: {
    requireSummary?: boolean;
    allowZeroCallConfirm?: boolean;
    existingRecordSummary?: Partial<RecordSummaryFields>;
    existingPlans?: SummaryDelta['plans'];
    draftPlans?: SummaryDelta['plans'];
  } = {},
): ToolMergeValidationOutput {
  const requireSummary = opts.requireSummary ?? true;
  const allowZeroCallConfirm = opts.allowZeroCallConfirm ?? !requireSummary;
  const validToolCallIds = new Set<string>();
  const priorRecord = opts.existingRecordSummary;

  if (toolCalls.length === 0) {
    // 某些模型在带 tools 时仍直接把 JSON 写在正文里:允许回退解析正文 JSON,避免白白重发一轮。
    const parsed = extractPlainObject(content);
    if (parsed) {
      const hasOwnDeltaKey = Object.keys(parsed).some(k => k !== 'thinking' && SUMMARY_DELTA_TOP_KEYS.has(k));
      const enriched: Record<string, unknown> = { ...parsed };
      if (priorRecord) {
        const isBlank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && !v.trim());
        if (isBlank(enriched.summary) && priorRecord.summary) enriched.summary = priorRecord.summary;
        if (isBlank(enriched.timeStart) && priorRecord.timeStart) enriched.timeStart = priorRecord.timeStart;
        if (isBlank(enriched.timeEnd) && priorRecord.timeEnd) enriched.timeEnd = priorRecord.timeEnd;
        const parsedLoc = nonEmptyString(enriched.location);
        const locationChanged = Boolean(parsedLoc && parsedLoc !== priorRecord.location);
        if (isBlank(enriched.location) && priorRecord.location) enriched.location = priorRecord.location;
        if (
          (enriched.locationPath === undefined || enriched.locationPath === null) &&
          !locationChanged &&
          priorRecord.locationPath !== undefined
        ) {
          enriched.locationPath = [...priorRecord.locationPath];
        }
      }
      const rawResult = validateSummaryDelta(enriched, ctx, { existingPlans: opts.existingPlans });
      const result: ValidationResult<ValidatedSummaryDelta> =
        priorRecord && !hasOwnDeltaKey && rawResult.ok
          ? {
              ok: false,
              issues: [{ path: '$', message: '修复轮正文 JSON 未包含任何有效的摘要或域更新字段' }],
              partial: rawResult.value,
            }
          : rawResult;
      return {
        kind: 'contentFallback',
        result,
        fallbackPartial: result.ok ? result.value : (result.partial ?? {}),
      };
    }
    if (!requireSummary && allowZeroCallConfirm) {
      return {
        kind: 'toolCalls',
        ok: true,
        issues: [],
        validToolCallIds,
        validatedDelta: {},
        recordSummaryPartial: {},
      };
    }
    return {
      kind: 'toolCalls',
      ok: false,
      issues: [
        {
          path: 'tools',
          message: requireSummary
            ? '未调用 record_summary 工具,且正文未包含有效 JSON'
            : '未调用所需修复工具,且正文未包含有效 JSON',
        },
      ],
      validToolCallIds,
      validatedDelta: {},
      recordSummaryPartial: {},
    };
  }

  const allIssues: ValidationIssue[] = [];
  let validatedDelta: Partial<SummaryDelta> = {};
  let recordSummaryPartial: Partial<RecordSummaryFields> = {};
  let sawRecordSummary = false;
  const sameTurnPlanUpdateKeys = new Set<string>();
  const sameTurnPlanResolveKeys = new Set<string>();
  const committedPlanUpdateByKey = indexPlanOps(opts.existingPlans?.update, ctx.openPlanCount);
  const committedPlanResolveByKey = indexPlanOps(opts.existingPlans?.resolve, ctx.openPlanCount);
  const draftPlanUpdateKeys = collectPlanRefKeys(opts.draftPlans?.update, ctx.openPlanCount);
  const draftPlanResolveKeys = collectPlanRefKeys(opts.draftPlans?.resolve, ctx.openPlanCount);

  for (const tc of toolCalls) {
    const rawName = tc.function.name;
    const rawArgs = tc.function.arguments ?? '';
    const parsedArgs = rawArgs.trim() === '' ? {} : extractPlainObject(rawArgs);
    if (!parsedArgs) {
      allIssues.push({
        path: rawName,
        message: '工具参数不是合法 JSON 对象',
        toolCallId: tc.id,
        toolName: rawName,
      });
      continue;
    }
    if (!isSummaryToolName(rawName)) {
      allIssues.push({
        path: rawName,
        message: `未知工具名 "${rawName}"`,
        toolCallId: tc.id,
        toolName: rawName,
      });
      continue;
    }
    const name = rawName;
    if (name === 'record_summary') sawRecordSummary = true;

    const currentPriorRecord = mergeRecordSummaryFields(priorRecord ?? {}, recordSummaryPartial);
    const { issues, slice } = validateSingleToolCall(name, parsedArgs, ctx, {
      existingRecordSummary: Object.keys(currentPriorRecord).length > 0 ? currentPriorRecord : undefined,
      existingPlans: {
        sameTurnUpdateKeys: sameTurnPlanUpdateKeys,
        sameTurnResolveKeys: sameTurnPlanResolveKeys,
        committedUpdateByKey: committedPlanUpdateByKey,
        committedResolveByKey: committedPlanResolveByKey,
        draftUpdateKeys: draftPlanUpdateKeys,
        draftResolveKeys: draftPlanResolveKeys,
      },
    });
    for (const issue of issues) {
      allIssues.push({ ...issue, toolCallId: tc.id, toolName: name });
    }
    if (issues.length === 0) {
      validToolCallIds.add(tc.id);
      validatedDelta = mergeSummaryDeltas(validatedDelta, slice);
      if (name === 'record_summary') {
        recordSummaryPartial = mergeRecordSummaryFields(recordSummaryPartial, pickRecordSummaryFields(slice));
      }
      if (name === 'update_plans' && slice.plans) {
        for (const k of collectPlanRefKeys(slice.plans.update, ctx.openPlanCount)) {
          sameTurnPlanUpdateKeys.add(k);
        }
        for (const k of collectPlanRefKeys(slice.plans.resolve, ctx.openPlanCount)) {
          sameTurnPlanResolveKeys.add(k);
        }
      }
    } else if (name === 'record_summary' && !validatedDelta.summary) {
      const partialFields = pickRecordSummaryFields(slice);
      if (Object.keys(partialFields).length > 0) {
        recordSummaryPartial = mergeRecordSummaryFields(recordSummaryPartial, partialFields);
      }
    }
  }

  if (requireSummary && !validatedDelta.summary && !sawRecordSummary) {
    allIssues.push({
      path: 'record_summary',
      message: '缺少必填工具调用 record_summary(至少需提供 summary)',
    });
  }

  return {
    kind: 'toolCalls',
    ok: allIssues.length === 0 && (Boolean(validatedDelta.summary) || !requireSummary),
    issues: allIssues,
    validToolCallIds,
    validatedDelta,
    recordSummaryPartial,
  };
}

export function buildToolRepairMessages(
  toolCalls: ToolCall[],
  validToolCallIds: Set<string>,
  issues: ValidationIssue[],
  requireSummary = true,
): ChatMsg[] {
  const out: ChatMsg[] = [];
  const issuesByCall = new Map<string, ValidationIssue[]>();

  for (const issue of issues) {
    if (issue.toolCallId) {
      const list = issuesByCall.get(issue.toolCallId) ?? [];
      list.push(issue);
      issuesByCall.set(issue.toolCallId, list);
    }
  }

  for (const tc of toolCalls) {
    if (validToolCallIds.has(tc.id)) {
      out.push({
        role: 'tool',
        tool_call_id: tc.id,
        name: tc.function.name,
        content: JSON.stringify({ ok: true }),
      });
    } else {
      const errs = (issuesByCall.get(tc.id) ?? []).map(i => `${i.path}: ${i.message}`);
      out.push({
        role: 'tool',
        tool_call_id: tc.id,
        name: tc.function.name,
        content: JSON.stringify({ ok: false, errors: errs.length ? errs : ['参数校验失败'] }),
      });
    }
  }

  const hint = requireSummary
    ? '上一轮工具调用存在以下校验错误,请仅重新调用失败或缺失的工具来修复(不要重复调用已返回 ok:true 的工具):'
    : '上一轮工具调用存在以下校验错误,请仅重新调用失败的工具来修复(不要重复调用已返回 ok:true 的工具;若该域实际无变化则无需调用任何工具,直接简短确认即可):';
  const lines: string[] = [hint];
  const prioritized = [
    ...issues.filter(i => !i.toolCallId),
    ...issues.filter(i => Boolean(i.toolCallId)),
  ];
  for (const issue of prioritized.slice(0, 12)) {
    const scope = issue.toolName ? `[${issue.toolName}] ` : '';
    lines.push(`- ${scope}${issue.path}: ${issue.message}`);
  }
  if (prioritized.length > 12) {
    lines.push(`(另有 ${prioritized.length - 12} 条同类错误)`);
  }
  out.push({ role: 'user', content: lines.join('\n') });
  return out;
}

export function buildToolNoCallRepairMessage(
  issues: ValidationIssue[],
  requireSummary = true,
): { role: 'user'; content: string } {
  const lines = [
    '上一轮未调用所需工具,问题如下:',
    ...issues.slice(0, 12).map(i => `- ${i.path}: ${i.message}`),
    requireSummary
      ? '请直接调用对应工具提交结果(至少调用 record_summary 提交本楼摘要),不要只在正文输出思考或说明。'
      : '请直接调用需要修复的对应工具提交结果,不要重复调用已通过的工具。',
  ];
  return { role: 'user', content: lines.join('\n') };
}

export function buildTextRepairMessage(
  issues: ValidationIssue[],
  mode: 'summary' | 'batch' | 'resummary',
): { role: 'user'; content: string } {
  const targetLabel =
    mode === 'batch'
      ? '包含完整 floors 数组的唯一合法 JSON 对象'
      : mode === 'resummary'
        ? '包含非空 summary 字段的唯一合法 JSON 对象'
        : '符合上文字段约束的唯一合法 JSON 对象';
  const lines = [
    '上一轮输出未通过格式校验,问题如下:',
    ...issues.slice(0, 12).map(i => `- ${i.path}: ${i.message}`),
    `请直接返回修正后的${targetLabel},不要附加解释或 Markdown 代码块围栏。`,
  ];
  return { role: 'user', content: lines.join('\n') };
}

function optionalBatchTime(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.trim() || undefined;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return undefined;
}

export function validateBatchFloors(
  raw: unknown,
  expectedCount: number,
  opts: { strict?: boolean } = {},
): ValidationResult<ValidatedBatchResult> {
  const strict = opts.strict ?? true;
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: '输出必须是合法 JSON 对象' }] };
  }
  if (!Array.isArray(raw.floors)) {
    return { ok: false, issues: [{ path: 'floors', message: '缺少 floors 数组' }] };
  }
  const issues: ValidationIssue[] = [];
  if (raw.floors.length !== expectedCount) {
    issues.push({
      path: 'floors',
      message: `floors 数组长度必须等于 ${expectedCount}(实际 ${raw.floors.length})`,
    });
  }
  const floors: BatchFloorEntry[] = [];
  const seenN = new Set<number>();
  const hasAnyN = strict && raw.floors.some(e => isPlainObject(e) && e.n !== undefined && e.n !== null);
  let allHaveValidN = strict && hasAnyN && raw.floors.length === expectedCount;

  raw.floors.forEach((entry, idx) => {
    const prefix = `floors[${idx}]`;
    if (!isPlainObject(entry)) {
      issues.push({ path: prefix, message: '必须是对象' });
      allHaveValidN = false;
      return;
    }
    const summary = nonEmptyString(entry.summary);
    if (!summary) {
      issues.push({ path: `${prefix}.summary`, message: '必须提供非空摘要正文 summary' });
      allHaveValidN = false;
      return;
    }
    const item: BatchFloorEntry = { summary };
    if (strict) {
      if (entry.n !== undefined && entry.n !== null) {
        if (typeof entry.n !== 'number' || !Number.isInteger(entry.n) || entry.n < 1 || entry.n > expectedCount) {
          issues.push({ path: `${prefix}.n`, message: `楼层序号 n 必须是 1..${expectedCount} 的整数` });
          allHaveValidN = false;
        } else if (seenN.has(entry.n)) {
          issues.push({ path: `${prefix}.n`, message: `楼层序号 n=${entry.n} 重复` });
          allHaveValidN = false;
        } else {
          seenN.add(entry.n);
          item.n = entry.n;
        }
      } else if (hasAnyN) {
        issues.push({ path: `${prefix}.n`, message: `部分楼层已带序号 n,所有楼层必须提供完整的 1..${expectedCount} 序号` });
        allHaveValidN = false;
      }

      if (entry.timeStart !== undefined && entry.timeStart !== null) {
        const ts = nonEmptyString(entry.timeStart);
        if (!ts) issues.push({ path: `${prefix}.timeStart`, message: 'timeStart 必须是非空字符串' });
        else item.timeStart = ts;
      }
      if (entry.timeEnd !== undefined && entry.timeEnd !== null) {
        const te = nonEmptyString(entry.timeEnd);
        if (!te) issues.push({ path: `${prefix}.timeEnd`, message: 'timeEnd 必须是非空字符串' });
        else item.timeEnd = te;
      }
    } else {
      const ts = optionalBatchTime(entry.timeStart);
      if (ts) item.timeStart = ts;
      const te = optionalBatchTime(entry.timeEnd);
      if (te) item.timeEnd = te;
    }
    floors.push(item);
  });

  if (issues.length === 0 && floors.length === expectedCount) {
    const ordered = allHaveValidN ? floors.slice().sort((a, b) => (a.n ?? 0) - (b.n ?? 0)) : floors;
    return { ok: true, value: { floors: ordered } };
  }
  return {
    ok: false,
    issues,
    ...(floors.length > 0 ? { partial: { floors } } : {}),
  };
}

export function validateResummary(raw: unknown): ValidationResult<{ summary: string }> {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: '输出必须是合法 JSON 对象' }] };
  }
  const summary = nonEmptyString(raw.summary);
  if (!summary) {
    return { ok: false, issues: [{ path: 'summary', message: '必须提供非空总结正文 summary' }] };
  }
  return { ok: true, value: { summary } };
}

export function sanitizeRewriteText(text: string, maxLen: number): string {
  return String(text || '')
    .trim()
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function parseQueryRewriteJson(
  raw: string,
  limits: { maxQueries?: number; maxIntentLen?: number; maxQueryLen?: number } = {},
): { intent: string; queries: string[] } | null {
  const parsed = extractPlainObject(raw);
  if (!parsed) return null;

  const maxQueries = limits.maxQueries ?? 6;
  const maxIntentLen = limits.maxIntentLen ?? 360;
  const maxQueryLen = limits.maxQueryLen ?? 220;

  let rawQueries: unknown[] | null = null;
  if (Array.isArray(parsed.queries)) {
    rawQueries = parsed.queries;
  } else if (Array.isArray(parsed.Q)) {
    rawQueries = parsed.Q;
  } else if (Array.isArray(parsed.q)) {
    rawQueries = parsed.q;
  } else {
    const numbered = Object.entries(parsed)
      .map(([k, v]) => {
        const m = k.match(/^q(\d+)$/i);
        return m && typeof v === 'string' ? { n: Number(m[1]), v } : null;
      })
      .filter((item): item is { n: number; v: string } => Boolean(item))
      .sort((a, b) => a.n - b.n)
      .map(item => item.v);
    if (numbered.length > 0) rawQueries = numbered;
  }
  if (!rawQueries) return null;

  const rawIntent = parsed.intent ?? parsed.INTENT ?? parsed.Intent;
  const intent = typeof rawIntent === 'string' ? sanitizeRewriteText(rawIntent, maxIntentLen) : '';
  const queries: string[] = [];
  const seen = new Set<string>();
  for (const item of rawQueries) {
    if (typeof item !== 'string') continue;
    const q = sanitizeRewriteText(item, maxQueryLen);
    if (!q) continue;
    const key = q.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(q);
    if (queries.length >= maxQueries) break;
  }
  if (!intent && queries.length === 0) return null;
  return { intent, queries };
}
