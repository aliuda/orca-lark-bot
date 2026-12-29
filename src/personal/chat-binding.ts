import { randomBytes, randomUUID } from 'node:crypto'
import { isGroupChatId } from '../guard'
import type { BindingProof, UserReadBroker } from '../lark/user-read-broker'

interface Binding {
  id: string
  chatId: string
  selfId: string
  expires: number
}
export interface Observation {
  self_user_id: string
  sender_id: string
  chat_id: string
  chat_type: string
  sender_type: string
  is_backfill: boolean
  text: string
  create_time_ms: number
}

/** One authenticated sidecar connection. Nothing here is a persisted conversation binding. */
export class PersonalWebChatBindingRegistry {
  private account?: string
  private readonly pending = new Map<string, BindingProof>()
  private readonly verifying = new Map<string, BindingProof>()
  private readonly bindings = new Map<string, Binding>()
  private generation = new AbortController()

  constructor(private readonly now: () => number = Date.now) {}

  get signal() { return this.generation.signal }

  clear() {
    this.generation.abort()
    this.generation = new AbortController()
    this.account = undefined
    this.pending.clear()
    this.verifying.clear()
    this.bindings.clear()
  }

  issueCode(personalAccountId: string, numericChatId: string) {
    if (!personalAccountId || !/^\d+$/.test(numericChatId)) throw new Error('Invalid Personal Web group')
    if (this.account !== personalAccountId) this.clear()
    this.account = personalAccountId
    const issued = this.now()
    for (const [chat, proof] of this.pending) if (issued >= proof.expires) this.pending.delete(chat)
    if (this.pending.size >= 128) throw new Error('Too many pending bindings')
    const code = randomBytes(12).toString('hex')
    this.verifying.delete(numericChatId)
    this.bindings.delete(numericChatId)
    this.pending.set(numericChatId, { issued, expires: issued + 120_000, code })
    return code
  }

  lookup(account: string, chat: string) {
    if (this.account !== account) {
      if (this.account) this.clear()
      return
    }
    const binding = this.bindings.get(chat)
    if (binding && this.now() < binding.expires) return binding
    this.bindings.delete(chat)
  }

  /** Accept only live authenticated sidecar observations. Consume before any asynchronous work. */
  async verifyAndBind(event: Observation, broker: Pick<UserReadBroker, 'proofGroups'>, signal?: AbortSignal) {
    const proof = this.pending.get(event.chat_id)
    const now = this.now()
    if (!proof || event.self_user_id !== this.account || event.sender_id !== this.account ||
        event.chat_type !== 'group' || event.sender_type !== 'user' || event.is_backfill !== false ||
        event.text !== proof.code || !Number.isSafeInteger(event.create_time_ms) ||
        event.create_time_ms < proof.issued || event.create_time_ms > now || now >= proof.expires) return false
    this.pending.delete(event.chat_id)
    this.verifying.set(event.chat_id, proof)
    const signals = [this.generation.signal, AbortSignal.timeout(proof.expires - now)]
    if (signal) signals.push(signal)
    const budget = AbortSignal.any(signals)
    try {
      const { ids, selfId } = await broker.proofGroups(proof, budget)
      const unique = [...new Set(ids)]
      if (budget.aborted || this.now() >= proof.expires || this.verifying.get(event.chat_id) !== proof ||
          this.bindings.has(event.chat_id) || unique.length !== 1 || !isGroupChatId(unique[0]) ||
          !/^ou_[\w-]+$/.test(selfId)) return false
      if ([...this.bindings.values()].some(b => b.selfId !== selfId)) {
        this.clear()
        return false
      }
      this.bindings.set(event.chat_id, {
        id: randomUUID(), chatId: unique[0], selfId, expires: this.now() + 86_400_000
      })
      return true
    } catch { return false } finally {
      if (this.verifying.get(event.chat_id) === proof) this.verifying.delete(event.chat_id)
    }
  }
}
