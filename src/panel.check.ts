// Scenarios rendered by `orca plugin check` (each runs on a fresh host with the real worker).
// `autoConnect: false` keeps offline checks deterministic without dialing open.feishu.cn.
import { defineCheck } from 'orca/testing'
import { STORAGE_KEYS } from './store'
import type { BridgeSnapshot } from './types'
import { appSecretKey, SECRET_APP_SECRET } from './worker'

const NOW = Date.now()

export default defineCheck({
  unconfigured: {
    settings: {
      autoConnect: false,
      appId: '',
      targetBot: 'MyBot',
      webhookUrl: ''
    }
  },
  oneclick_awaiting_first_dm: {
    // After one-click creation: credentials saved, creator only expected as Owner, MCP tool seen.
    settings: {
      autoConnect: false,
      appId: 'cli_example_created_app',
      domain: 'https://open.feishu.cn',
      targetBot: 'MyBot',
      webhookUrl: ''
    },
    secrets: {
      [SECRET_APP_SECRET]: 'example_placeholder_secret'
    },
    storage: {
      [STORAGE_KEYS.owner]: {
        expectedOwnerOpenId: 'ou_example_creator',
        expectedOwnerAppId: 'cli_example_created_app',
        expectedOwnerSetAt: NOW - 120_000,
        expectedOwnerMismatchAt: NOW - 30_000
      },
      [STORAGE_KEYS.setup]: { mcpLastSeenAt: NOW - 60_000 }
    }
  },
  paired_idle: {
    settings: {
      autoConnect: false,
      appId: 'cli_example_app_id',
      domain: 'https://open.feishu.cn',
      targetBot: 'MyBot',
      webhookUrl: '',
      allowedChatIds: 'oc_group_alpha'
    },
    secrets: {
      [SECRET_APP_SECRET]: 'example_placeholder_secret'
    },
    storage: {
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_example_owner',
        ownerDmChatId: 'oc_example_dm',
        pairedAt: NOW - 600_000
      }
    }
  },
  active_requests: {
    settings: {
      autoConnect: false,
      appId: 'cli_example_app_id',
      domain: 'https://open.feishu.cn',
      targetBot: 'MyBot',
      webhookUrl: '',
      botRoutes: 'Coder=https://hooks.example.test/coder',
      allowedChatIds: 'oc_group_alpha'
    },
    secrets: {
      [SECRET_APP_SECRET]: 'example_placeholder_secret'
    },
    storage: {
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_example_owner',
        ownerDmChatId: 'oc_example_dm',
        pairedAt: NOW - 3_600_000,
        pendingCode: {
          code: '482913',
          createdAt: NOW - 60_000,
          expiresAt: NOW + 540_000,
          attempts: 0,
          maxAttempts: 5
        }
      },
      [STORAGE_KEYS.dedupe]: [
        { messageId: 'om_msg_1', seenAt: NOW - 120_000 },
        { messageId: 'om_msg_2', seenAt: NOW - 60_000 }
      ],
      [STORAGE_KEYS.requests]: [
        {
          requestId: 'req_demo_1',
          messageId: 'om_msg_1',
          chatId: 'oc_example_dm',
          chatType: 'p2p',
          conversationKey: 'https://open.feishu.cn|cli_example_app_id|mybot|oc_example_dm|dm:oc_example_dm',
          senderOpenId: 'ou_example_owner',
          senderName: 'Owner',
          rawText: '帮我看下今天的 PR 进展',
          promptText: '帮我看下今天的 PR 进展',
          targetBot: 'MyBot',
          status: 'posted',
          outcome: 'completed',
          progressHistory: [],
          finalAnswer: '已完成检查：当前有 2 个 PR 待合并。',
          createdAt: NOW - 120_000,
          updatedAt: NOW - 95_000,
          deadlineAt: NOW + 180_000
        },
        {
          requestId: 'req_demo_2',
          messageId: 'om_msg_2',
          chatId: 'oc_group_alpha',
          chatType: 'group',
          threadId: 'omt_thread_9',
          conversationKey: 'https://open.feishu.cn|cli_example_app_id|coder|oc_group_alpha|thread:omt_thread_9',
          senderOpenId: 'ou_example_owner',
          senderName: 'Owner',
          rawText: '@MyBot /Coder 跑一遍单测并汇报结果',
          promptText: '跑一遍单测并汇报结果',
          targetBot: 'Coder',
          status: 'dispatched',
          progressHistory: [{ at: NOW - 45_000, stage: 'Testing', text: '正在执行单元测试…' }],
          createdAt: NOW - 60_000,
          updatedAt: NOW - 45_000,
          deadlineAt: NOW + 240_000
        },
        {
          requestId: 'ntf_demo_1',
          kind: 'notify',
          messageId: 'om_msg_1',
          chatId: 'oc_example_dm',
          chatType: 'p2p',
          conversationKey: 'conv_0f4c2a9e8b7d6c5a4f3e2d1c0b9a8f7e',
          senderOpenId: '',
          senderName: 'MyBot',
          rawText: '夜间回归已跑完：412 通过，0 失败。',
          promptText: '夜间回归已跑完：412 通过，0 失败。',
          targetBot: 'MyBot',
          status: 'posted',
          outcome: 'completed',
          progressHistory: [],
          createdAt: NOW - 30_000,
          updatedAt: NOW - 30_000,
          postedAt: NOW - 30_000,
          deadlineAt: NOW - 30_000
        }
      ]
    }
  },
  multi_app_overview: {
    settings: {
      autoConnect: false,
      appId: 'cli_primary_bot_01',
      domain: 'https://open.feishu.cn',
      targetBot: '主理人',
      webhookUrl: 'https://hooks.example.test/primary',
      botRoutes: [
        '产品顾问=https://hooks.example.test/product',
        '运维小助手=https://hooks.example.test/ops',
        'Issue管家=https://hooks.example.test/issue'
      ].join('\n'),
      allowedChatIds: 'oc_orca_hq'
    },
    secrets: {
      [SECRET_APP_SECRET]: 'example_placeholder_secret_1',
      [appSecretKey('cli_primary_bot_01')]: 'example_placeholder_secret_1',
      [appSecretKey('cli_dev_bot_02')]: 'example_placeholder_secret_2',
      [appSecretKey('cli_codex_bot_03')]: 'example_placeholder_secret_3'
    },
    storage: {
      [STORAGE_KEYS.apps]: [
        {
          appId: 'cli_primary_bot_01',
          domain: 'https://open.feishu.cn',
          targetBot: '主理人',
          webhookUrl: 'https://hooks.example.test/primary',
          botRoutes: '',
          allowedChatIds: 'oc_orca_hq',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          legacyPrimary: true,
          createdAt: NOW - 86_400_000,
          updatedAt: NOW - 3_600_000
        },
        {
          appId: 'cli_dev_bot_02',
          domain: 'https://open.feishu.cn',
          targetBot: '研发专家',
          webhookUrl: 'https://hooks.example.test/dev',
          botRoutes: '',
          allowedChatIds: 'oc_orca_hq, oc_dev_room',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          createdAt: NOW - 7_200_000,
          updatedAt: NOW - 1_800_000
        },
        {
          appId: 'cli_codex_bot_03',
          domain: 'https://open.feishu.cn',
          targetBot: 'Codex',
          webhookUrl: '',
          botRoutes: '',
          allowedChatIds: 'oc_orca_hq',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          enabled: true,
          createdAt: NOW - 600_000,
          updatedAt: NOW - 600_000
        }
      ],
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_example_owner_01',
        ownerDmChatId: 'oc_example_dm_01',
        ownerUnionId: 'on_example_union',
        ownerName: 'Owner',
        pairedAt: NOW - 7_200_000
      },
      [STORAGE_KEYS.owners]: {
        cli_dev_bot_02: {
          expectedOwnerUnionId: 'on_example_union',
          expectedOwnerAppId: 'cli_dev_bot_02',
          copiedFromAppId: 'cli_primary_bot_01',
          ownerName: 'Owner',
          expectedOwnerSetAt: NOW - 300_000
        },
        cli_codex_bot_03: {}
      },
      [STORAGE_KEYS.setup]: { mcpLastSeenAt: NOW - 30_000 },
      [STORAGE_KEYS.requests]: [
        {
          requestId: 'req_multi_1',
          appId: 'cli_primary_bot_01',
          messageId: 'om_m1',
          chatId: 'oc_example_dm_01',
          chatType: 'p2p',
          conversationKey: 'conv_primary_dm',
          senderOpenId: 'ou_example_owner_01',
          senderName: 'Owner',
          rawText: '同步今日待办优先级',
          promptText: '同步今日待办优先级',
          targetBot: '主理人',
          status: 'posted',
          outcome: 'completed',
          progressHistory: [],
          finalAnswer: '已整理 3 项优先事项与对应责任人。',
          createdAt: NOW - 240_000,
          updatedAt: NOW - 200_000,
          deadlineAt: NOW + 360_000
        },
        {
          requestId: 'req_multi_2',
          appId: 'cli_dev_bot_02',
          messageId: 'om_m2',
          chatId: 'oc_orca_hq',
          chatType: 'group',
          threadId: 'omt_dev_1',
          conversationKey: 'conv_dev_group',
          senderOpenId: 'ou_example_owner_02',
          senderName: 'Owner',
          rawText: '@研发专家 检查 multi-bot PR 单测覆盖率',
          promptText: '检查 multi-bot PR 单测覆盖率',
          targetBot: '研发专家',
          status: 'dispatched',
          progressHistory: [{ at: NOW - 30_000, stage: 'Testing', text: '正在执行回归测试…' }],
          createdAt: NOW - 60_000,
          updatedAt: NOW - 30_000,
          deadlineAt: NOW + 540_000
        },
        {
          requestId: 'ntf_multi_3',
          appId: 'cli_primary_bot_01',
          kind: 'notify',
          messageId: 'om_m1',
          chatId: 'oc_orca_hq',
          chatType: 'group',
          conversationKey: 'conv_hq_notify',
          senderOpenId: '',
          senderName: '主理人',
          rawText: '自动化巡检完成：7 个 Bot 状态健康。',
          promptText: '自动化巡检完成：7 个 Bot 状态健康。',
          targetBot: '主理人',
          status: 'posted',
          outcome: 'completed',
          progressHistory: [],
          createdAt: NOW - 15_000,
          updatedAt: NOW - 15_000,
          postedAt: NOW - 15_000,
          deadlineAt: NOW - 15_000
        }
      ]
    }
  },
  multi_app_live_demo: {
    requests: {
      'bridge.getSnapshot': (): BridgeSnapshot => {
        const primaryConn = {
          state: 'connected' as const,
          since: NOW - 3_600_000,
          lastEventAt: NOW - 15_000,
          transportKind: 'direct' as const,
          callbackUrl: 'http://127.0.0.1:41937',
          botOpenId: 'ou_…bot1',
          botName: '主理人',
          botInfoStatus: 'ok' as const,
          botInfoLastAttemptAt: NOW - 3_600_000,
          botInfoRetryCount: 0
        }
        const primaryOwner = {
          ownerOpenId: 'ou_…own1',
          ownerDmChatId: 'oc_…dm01',
          ownerUnionId: 'on_…un01',
          ownerName: 'Owner',
          pairedAt: NOW - 7_200_000
        }
        return {
          apps: [
            {
              appId: 'cli_primary_bot_01',
              domain: 'https://open.feishu.cn',
              targetBot: '主理人',
              enabled: true,
              legacyPrimary: true,
              hasAppSecret: true,
              webhookConfigured: true,
              webhookUrlPreview: 'https://hooks.orca.test/…',
              routes: [
                {
                  name: '主理人',
                  webhookConfigured: true,
                  webhookUrlPreview: 'https://hooks.orca.test/…',
                  isDefault: true
                }
              ],
              allowedChatIds: ['oc_orca_hq'],
              allowGroupPrefixWithoutMention: false,
              groupReplyMode: 'in-place',
              connection: primaryConn,
              ownerPairing: primaryOwner,
              stats: { totalRequests: 12, inFlight: 0, completed: 12, failedOrTimeout: 0, notifications: 3 }
            },
            {
              appId: 'cli_dev_bot_02',
              domain: 'https://open.feishu.cn',
              targetBot: '研发专家',
              enabled: true,
              hasAppSecret: true,
              webhookConfigured: true,
              webhookUrlPreview: 'https://hooks.orca.test/…',
              routes: [
                {
                  name: '研发专家',
                  webhookConfigured: true,
                  webhookUrlPreview: 'https://hooks.orca.test/…',
                  isDefault: true
                }
              ],
              allowedChatIds: ['oc_orca_hq', 'oc_dev_room'],
              allowGroupPrefixWithoutMention: false,
              groupReplyMode: 'in-place',
              connection: {
                state: 'connected',
                since: NOW - 1_200_000,
                transportKind: 'direct',
                callbackUrl: 'http://127.0.0.1:41937',
                botInfoStatus: 'retrying',
                botInfoError: 'bot/v3/info timeout after 5000ms',
                botInfoLastAttemptAt: NOW - 12_000,
                botInfoRetryCount: 2
              },
              ownerPairing: {
                expectedOwnerUnionId: 'on_…un01',
                expectedOwnerAppId: 'cli_dev_bot_02',
                copiedFromAppId: 'cli_primary_bot_01',
                ownerName: 'Owner',
                expectedOwnerSetAt: NOW - 300_000
              },
              stats: { totalRequests: 5, inFlight: 1, completed: 4, failedOrTimeout: 0, notifications: 1 }
            },
            {
              appId: 'cli_codex_bot_03',
              domain: 'https://open.feishu.cn',
              targetBot: 'Codex',
              enabled: true,
              hasAppSecret: true,
              webhookConfigured: false,
              webhookUrlPreview: '',
              routes: [{ name: 'Codex', webhookConfigured: false, webhookUrlPreview: '', isDefault: true }],
              allowedChatIds: ['oc_orca_hq'],
              allowGroupPrefixWithoutMention: false,
              groupReplyMode: 'in-place',
              connection: {
                state: 'offline',
                since: NOW - 600_000,
                transportKind: 'direct',
                botInfoStatus: 'idle',
                botInfoRetryCount: 0
              },
              ownerPairing: {},
              stats: { totalRequests: 0, inFlight: 0, completed: 0, failedOrTimeout: 0, notifications: 0 }
            }
          ],
          connection: primaryConn,
          targetBot: '主理人',
          appId: 'cli_primary_bot_01',
          domain: 'https://open.feishu.cn',
          hasAppSecret: true,
          webhookConfigured: true,
          webhookUrlPreview: 'https://hooks.orca.test/…',
          routes: [
            {
              name: '主理人',
              webhookConfigured: true,
              webhookUrlPreview: 'https://hooks.orca.test/…',
              isDefault: true
            }
          ],
          discoveredBotRoutes: [
            {
              name: '主理人',
              webhookConfigured: true,
              webhookUrlPreview: 'https://hooks.orca.test/…',
              isDefault: true
            },
            {
              name: '研发专家',
              webhookConfigured: true,
              webhookUrlPreview: 'https://hooks.orca.test/…',
              isDefault: false
            },
            {
              name: '产品顾问',
              webhookConfigured: true,
              webhookUrlPreview: 'https://hooks.orca.test/…',
              isDefault: false
            },
            {
              name: '运维小助手',
              webhookConfigured: true,
              webhookUrlPreview: 'https://hooks.orca.test/…',
              isDefault: false
            },
            {
              name: 'Issue管家',
              webhookConfigured: true,
              webhookUrlPreview: 'https://hooks.orca.test/…',
              isDefault: false
            }
          ],
          allowedChatIds: ['oc_orca_hq'],
          requestTimeoutSec: 600,
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          ownerPairing: primaryOwner,
          registration: { state: 'idle' },
          setup: {
            pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
            mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
            pluginDirSource: 'module',
            mcpLastSeenAt: NOW - 20_000
          },
          recentRequests: [
            {
              requestId: 'req_demo_1',
              appId: 'cli_primary_bot_01',
              kind: 'request',
              messageId: 'om_demo_1',
              chatId: 'oc_…dm01',
              chatType: 'p2p',
              conversationKey: 'conv_demo_primary',
              targetBot: '主理人',
              senderName: 'Owner',
              status: 'posted',
              outcome: 'completed',
              promptSummary: '同步今日待办优先级',
              answerPreview: '已整理 3 项优先事项与对应责任人。',
              createdAt: NOW - 180_000,
              updatedAt: NOW - 150_000
            },
            {
              requestId: 'req_demo_2',
              appId: 'cli_dev_bot_02',
              kind: 'request',
              messageId: 'om_demo_2',
              chatId: 'oc_orca_hq',
              chatType: 'group',
              threadId: 'omt_demo_2',
              conversationKey: 'conv_demo_dev',
              targetBot: '研发专家',
              senderName: 'Owner',
              status: 'dispatched',
              promptSummary: '检查 multi-app PR 单测覆盖率',
              createdAt: NOW - 60_000,
              updatedAt: NOW - 30_000
            },
            {
              requestId: 'ntf_demo_3',
              appId: 'cli_primary_bot_01',
              kind: 'notify',
              messageId: 'om_demo_3',
              chatId: 'oc_orca_hq',
              chatType: 'group',
              conversationKey: 'conv_demo_notify',
              targetBot: '主理人',
              senderName: '主理人',
              status: 'posted',
              outcome: 'completed',
              promptSummary: '自动化巡检完成：各 Bot 桥接通道健康。',
              createdAt: NOW - 15_000,
              updatedAt: NOW - 15_000
            }
          ],
          stats: {
            totalRequests: 17,
            inFlight: 1,
            completed: 16,
            failedOrTimeout: 0,
            notifications: 4,
            dedupedMessages: 42,
            bindingsCount: 8
          }
        }
      }
    }
  }
})
