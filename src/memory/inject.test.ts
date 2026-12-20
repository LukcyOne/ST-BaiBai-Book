import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick } from 'vue';
import * as settings from '@/api/settings';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import { getInjectedHistory } from '@/public/query';
import { bindEngine } from './engine';
import {
  buildHistoryInjectionText,
  buildInjectionText,
  buildStateInjectionText,
  estimateInjectionTokenBreakdown,
  refreshInjection,
} from './inject';
import { memory } from './store';
import { createEmptyMemory, type LeafExtra } from './types';

const HISTORY_SLOT = 'baibai_book_memory_history';
const STATE_SLOT = 'baibai_book_memory_state';

const originalSettings = {
  enabled: settings.apiSettings.enabled,
  autoSummaryEnabled: settings.apiSettings.autoSummaryEnabled,
  summaryOnlyMode: settings.apiSettings.summaryOnlyMode,
  injection: { ...settings.apiSettings.injection },
};

function aiMessage(overrides: Partial<STMessage> = {}, leafOverrides: Partial<LeafExtra> = {}): STMessage {
  return {
    name: '艾琳',
    is_user: false,
    is_system: false,
    mes: '林舟和艾琳在港口的旧灯塔下碰头。',
    extra: {
      bbs_leaf: {
        id: 'leaf-1',
        text: '林舟与艾琳在旧灯塔下交换了暗号并约好午夜行动。',
        delta: {},
        timeStart: '2026/9/10 20:00',
        timeEnd: '2026/9/10 20:30',
        createdAt: 1,
        swipe: 0,
        v: 1,
        ...leafOverrides,
      },
    },
    ...overrides,
  };
}

function seedMemoryAndChat() {
  const hiddenAi = aiMessage(
    { is_system: true, extra: { bbs_hidden: true, bbs_leaf: aiMessage().extra!.bbs_leaf } },
  );
  const visibleAi = aiMessage(
    { is_system: false, mes: '<bbs_start>2026/9/11 09:00</bbs_start>清晨海雾散开。<bbs_end>2026/9/11 09:15</bbs_end>' },
    { id: 'leaf-2', text: '清晨海雾散开,两人出发前往码头。', timeStart: '2026/9/11 09:00', timeEnd: '2026/9/11 09:15', createdAt: 2 },
  );
  const chat: STMessage[] = [hiddenAi, visibleAi];

  Object.assign(memory, createEmptyMemory());
  memory.state.time = '2026/9/11 09:15';
  memory.state.location = '旧码头';
  memory.protagonist.identity = '私家侦探';
  memory.protagonist.outfit = '深色风衣';

  const setExtensionPrompt = vi.fn();
  const ctx = {
    chat,
    chatMetadata: {},
    name1: '林舟',
    name2: '艾琳',
    getCurrentChatId: () => 'inject-history-test',
    setExtensionPrompt,
    eventSource: { on: vi.fn() },
    eventTypes: {
      USER_MESSAGE_RENDERED: 'user_message_rendered',
      GENERATION_STARTED: 'generation_started',
      MESSAGE_SWIPED: 'message_swiped',
      MESSAGE_EDITED: 'message_edited',
      MESSAGE_DELETED: 'message_deleted',
      CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
      CHAT_CHANGED: 'chat_changed',
    },
  } as unknown as STContext;

  vi.spyOn(context, 'getContext').mockReturnValue(ctx);
  return { chat, ctx, setExtensionPrompt };
}

function lastPromptFor(spy: ReturnType<typeof vi.fn>, key: string): string | undefined {
  const calls = spy.mock.calls.filter(call => call[0] === key);
  return calls.length ? (calls.at(-1)?.[1] as string) : undefined;
}

beforeEach(() => {
  Object.assign(memory, createEmptyMemory());
  settings.apiSettings.enabled = true;
  settings.apiSettings.autoSummaryEnabled = true;
  settings.apiSettings.summaryOnlyMode = false;
  Object.assign(settings.apiSettings.injection, {
    history: true,
    sceneFocus: true,
    lifeDetails: true,
    protagonist: true,
    npcs: true,
    npcAffinity: true,
    items: true,
    scenes: true,
    knowledge: true,
  });
  vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  settings.apiSettings.enabled = originalSettings.enabled;
  settings.apiSettings.autoSummaryEnabled = originalSettings.autoSummaryEnabled;
  settings.apiSettings.summaryOnlyMode = originalSettings.summaryOnlyMode;
  Object.assign(settings.apiSettings.injection, originalSettings.injection);
});

describe('剧情摘要注入开关 (apiSettings.injection.history)', () => {
  it('开启时注入 [历史剧情摘要],关闭时返回空串且不影响状态注入', () => {
    seedMemoryAndChat();

    const historyOn = buildHistoryInjectionText();
    expect(historyOn).toContain('[历史剧情摘要]');
    expect(historyOn).toContain('林舟与艾琳在旧灯塔下交换了暗号并约好午夜行动。');
    expect(historyOn).not.toContain('清晨海雾散开,两人出发前往码头。');

    const stateOn = buildStateInjectionText();
    expect(stateOn).toContain('[当前状态]');
    expect(stateOn).toContain('私家侦探');
    expect(buildInjectionText()).toContain('[历史剧情摘要]');
    expect(buildInjectionText()).toContain('[当前状态]');

    settings.apiSettings.injection.history = false;

    expect(buildHistoryInjectionText()).toBe('');
    expect(buildStateInjectionText()).toBe(stateOn);
    expect(buildInjectionText()).not.toContain('[历史剧情摘要]');
    expect(buildInjectionText()).toContain('[当前状态]');
  });

  it('独立于「仅注入剧情摘要」模式:两者可任意组合', () => {
    seedMemoryAndChat();

    settings.apiSettings.summaryOnlyMode = true;
    settings.apiSettings.injection.history = true;
    expect(buildHistoryInjectionText()).toContain('[历史剧情摘要]');
    expect(buildStateInjectionText()).toBe('');

    settings.apiSettings.injection.history = false;
    expect(buildHistoryInjectionText()).toBe('');
    expect(buildStateInjectionText()).toBe('');
  });

  it('refreshInjection 关闭剧情摘要时清空 history 槽并保留 state 槽,重开即恢复', () => {
    const { setExtensionPrompt } = seedMemoryAndChat();

    settings.apiSettings.injection.history = false;
    refreshInjection();

    expect(lastPromptFor(setExtensionPrompt, HISTORY_SLOT)).toBe('');
    expect(lastPromptFor(setExtensionPrompt, STATE_SLOT)).toContain('[当前状态]');
    expect(lastPromptFor(setExtensionPrompt, STATE_SLOT)).toContain('私家侦探');

    settings.apiSettings.injection.history = true;
    refreshInjection();

    expect(lastPromptFor(setExtensionPrompt, HISTORY_SLOT)).toContain('[历史剧情摘要]');
    expect(lastPromptFor(setExtensionPrompt, HISTORY_SLOT)).toContain('旧灯塔下交换了暗号');
  });

  it('estimateInjectionTokenBreakdown 在关闭剧情摘要时 summary 归零且 other 保持非零', () => {
    seedMemoryAndChat();

    const enabledBreakdown = estimateInjectionTokenBreakdown();
    expect(enabledBreakdown.summary).toBeGreaterThan(0);
    expect(enabledBreakdown.other).toBeGreaterThan(0);

    settings.apiSettings.injection.history = false;
    const disabledBreakdown = estimateInjectionTokenBreakdown();
    expect(disabledBreakdown.summary).toBe(0);
    expect(disabledBreakdown.other).toBe(enabledBreakdown.other);
  });

  it('getInjectedHistory ({{bbsInjectedHistory}}) 不受剧情摘要自动注入开关关闭影响', () => {
    seedMemoryAndChat();
    settings.apiSettings.injection.history = false;

    const history = getInjectedHistory();
    expect(history.nodes).toHaveLength(1);
    expect(history.nodes[0].id).toBe('leaf-1');
    expect(history.text).toContain('林舟与艾琳在旧灯塔下交换了暗号并约好午夜行动。');
    expect(history.relativeText).toContain('林舟与艾琳在旧灯塔下交换了暗号并约好午夜行动。');
    expect(history.text).not.toContain('清晨海雾散开,两人出发前往码头。');
  });

  it('bindEngine 监听 injection 开关变化并立即刷新 ST 提示槽', async () => {
    const { setExtensionPrompt } = seedMemoryAndChat();
    const scope = effectScope();

    try {
      scope.run(() => bindEngine());
      setExtensionPrompt.mockClear();

      settings.apiSettings.injection.history = false;
      await nextTick();
      expect(lastPromptFor(setExtensionPrompt, HISTORY_SLOT)).toBe('');
      expect(lastPromptFor(setExtensionPrompt, STATE_SLOT)).toContain('[主角当前状态]');

      setExtensionPrompt.mockClear();
      settings.apiSettings.injection.protagonist = false;
      await nextTick();
      expect(lastPromptFor(setExtensionPrompt, STATE_SLOT)).not.toContain('[主角当前状态]');

      setExtensionPrompt.mockClear();
      settings.apiSettings.injection.history = true;
      await nextTick();
      expect(lastPromptFor(setExtensionPrompt, HISTORY_SLOT)).toContain('[历史剧情摘要]');
    } finally {
      scope.stop();
    }
  });
});

describe('旧版配置向后兼容 (hydrateSettings / normalize)', () => {
  async function hydrateWith(storedSettings: Record<string, unknown>) {
    vi.resetModules();
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });
    const freshContext = await import('@/st/context');
    const freshSettings = await import('@/api/settings');
    const extensionSettings: Record<string, unknown> = {
      baibai_book: storedSettings,
    };
    const saveSettingsDebounced = vi.fn();
    vi.spyOn(freshContext, 'getContext').mockReturnValue({
      extensionSettings,
      saveSettingsDebounced,
    } as unknown as STContext);

    freshSettings.hydrateSettings();
    return {
      apiSettings: freshSettings.apiSettings,
      extensionSettings,
      saveSettingsDebounced,
    };
  }

  it('老配置缺少 injection.history 时默认回退为 true 且保留其余开关值', async () => {
    const { apiSettings: hydrated } = await hydrateWith({
      ui: { theme: 'day', navPosition: 'auto' },
      wiPatternsSeeded: true,
      injection: {
        sceneFocus: false,
        protagonist: true,
      },
    });

    expect(hydrated.injection.history).toBe(true);
    expect(hydrated.injection.sceneFocus).toBe(false);
    expect(hydrated.injection.protagonist).toBe(true);
  });

  it('配置中 injection.history 非布尔值时回退为 true,显式 false 时保持 false 并支持回写落盘', async () => {
    const { apiSettings: invalid } = await hydrateWith({
      ui: { theme: 'day', navPosition: 'auto' },
      wiPatternsSeeded: true,
      injection: { history: 'false' },
    });
    expect(invalid.injection.history).toBe(true);

    const { apiSettings: disabled, extensionSettings, saveSettingsDebounced } = await hydrateWith({
      ui: { theme: 'day', navPosition: 'auto' },
      wiPatternsSeeded: true,
      injection: { history: false },
    });
    expect(disabled.injection.history).toBe(false);

    saveSettingsDebounced.mockClear();
    disabled.injection.history = true;
    await nextTick();
    expect((extensionSettings.baibai_book as { injection: { history: boolean } }).injection.history).toBe(true);
    expect(saveSettingsDebounced).toHaveBeenCalled();
  });
});
