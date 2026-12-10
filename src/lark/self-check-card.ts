// Owner-DM self-check card sent from the Lark Bot panel (`bridge.probeDm`). Its button comes back
// through `card.action.trigger` to the plugin only: it never wakes a Bot and writes no request.
import { CARD_VALUE_MARK } from './item-cards'

/** `action.value.kind` of the self-check button (never `item`, never a question id). */
export const SELF_CHECK_KIND = 'selfcheck'

function seconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`
}

export function buildSelfCheckCard(params: { probeId: string; latencyMs?: number }): Record<string, unknown> {
  const confirmed = params.latencyMs !== undefined
  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: confirmed
        ? `✅ **往返打通**：卡片送达，按钮回调回到了本机插件（${seconds(params.latencyMs!)}）。\n这张卡不会唤醒任何 Bot。`
        : '这是 Lark Bot 面板发来的**私聊自检卡**。点下面的按钮，面板会显示往返用时。\n不会唤醒任何 Bot，也不会产生请求记录。'
    }
  ]
  if (!confirmed) {
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '我收到了' },
      type: 'primary_filled',
      size: 'medium',
      behaviors: [{ type: 'callback', value: { [CARD_VALUE_MARK]: 1, kind: SELF_CHECK_KIND, probe: params.probeId } }]
    })
  }
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      summary: { content: confirmed ? 'Orca 助手：私聊自检通过' : 'Orca 助手：私聊自检，点一下按钮' }
    },
    header: {
      title: { tag: 'plain_text', content: confirmed ? '私聊自检通过' : 'Lark Bot 私聊自检' },
      template: confirmed ? 'green' : 'blue'
    },
    body: { elements }
  }
}
