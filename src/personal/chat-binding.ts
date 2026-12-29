import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ChatBindingStore, type StoredBinding } from './chat-binding-store'
import { isGroupChatId } from '../guard'
import { AccountMismatch, SearchParametersRejected, type BindingProof, type UserReadBroker } from '../lark/user-read-broker'

type BindingFailure = 'observation_rejected' | 'outside_window' | 'cancelled' | 'account_mismatch' |
  'no_match' | 'invalid_group_result' | 'search_parameters_rejected' | 'proof_read_failed' | 'save_failed'

interface Binding {
  id: string
  chatId: string
  selfId: string
  boundAt: number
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

/** Only verified mappings survive a disconnect. Request capabilities and proofs stay local. */
export class PersonalWebChatBindingRegistry {
  private account?: string
  private readonly pending = new Map<string, BindingProof>()
  private readonly verifying = new Map<string, BindingProof>()
  private readonly bindings = new Map<string, Binding>()
  private readonly store?: ChatBindingStore
  private generation = new AbortController()

  constructor(private readonly now: () => number = Date.now, directory?: string,
              private readonly warn: (message: string) => void = console.warn,
              private readonly wait: (ms: number, signal: AbortSignal) => Promise<void> =
                (ms, signal) => delay(ms, undefined, { signal })) {
    if (!directory) return
    this.store = new ChatBindingStore(directory)
    try {
      for (const row of this.store.load()) {
        this.account = row.personalAccountId
        this.bindings.set(row.numericChatId, {
          id: randomUUID(), chatId: row.officialChatId, selfId: row.cliUserOpenId, boundAt: row.boundAt
        })
      }
    } catch {
      this.log('load_failed')
    }
  }

  private log(reason: BindingFailure | 'issued' | 'verifying' | 'bound' | 'load_failed' | 'remove_failed') {
    this.warn(JSON.stringify({ event: 'personal_web_binding', reason }))
  }

  private save() {
    if (!this.store) return
    // Explicit projection keeps runtime IDs, proof codes and event contents out of the file.
    this.store.save(Array.from(this.bindings, ([numericChatId, binding]): StoredBinding => ({
      version: 1, personalAccountId: this.account!, numericChatId, officialChatId: binding.chatId,
      cliUserOpenId: binding.selfId, boundAt: binding.boundAt
    })))
  }

  get signal() { return this.generation.signal }

  disconnect() {
    this.generation.abort()
    this.generation = new AbortController()
    this.pending.clear()
    this.verifying.clear()
  }

  clear() {
    this.disconnect()
    this.account = undefined
    this.bindings.clear()
    try { this.store?.remove() } catch {
      this.log('remove_failed')
      return false
    }
    return true
  }

  checkAccount(account: string) {
    if (this.account && this.account !== account) this.clear()
  }

  invalidate(account: string, chat: string) {
    this.checkAccount(account)
    this.pending.delete(chat)
    this.verifying.delete(chat)
    if (!this.bindings.delete(chat)) return
    try { this.save() } catch {
      // A failed partial revocation must never leave a usable stale snapshot.
      this.clear()
    }
  }

  issueCode(personalAccountId: string, numericChatId: string) {
    if (!/^[\w-]{1,128}$/.test(personalAccountId) || !/^\d{1,128}$/.test(numericChatId)) {
      throw new Error('Invalid Personal Web group')
    }
    this.checkAccount(personalAccountId)
    this.account = personalAccountId
    const issued = this.now()
    for (const [chat, proof] of this.pending) if (issued >= proof.expires) this.pending.delete(chat)
    if (this.pending.size >= 128) throw new Error('Too many pending bindings')
    const code = randomBytes(12).toString('hex')
    this.verifying.delete(numericChatId)
    this.pending.set(numericChatId, { issued, expires: issued + 120_000, code })
    this.log('issued')
    return code
  }

  lookup(account: string, chat: string) {
    this.checkAccount(account)
    return this.bindings.get(chat)
  }

  /** Accept only live authenticated sidecar observations. Consume before any asynchronous work. */
  async verifyAndBind(event: Observation, broker: Pick<UserReadBroker, 'proofGroups'>, signal?: AbortSignal) {
    const proof = this.pending.get(event.chat_id)
    if (!proof) return false
    const reject = (reason: BindingFailure) => {
      this.log(reason)
      return false
    }
    const now = this.now()
    if (event.self_user_id !== this.account || event.sender_id !== this.account ||
        event.chat_type !== 'group' || event.sender_type !== 'user' || event.is_backfill !== false ||
        event.text !== proof.code || !Number.isSafeInteger(event.create_time_ms)) return reject('observation_rejected')
    if (event.create_time_ms < proof.issued || event.create_time_ms > now || now >= proof.expires) return reject('outside_window')
    this.pending.delete(event.chat_id)
    this.verifying.set(event.chat_id, proof)
    this.log('verifying')
    const signals = [this.generation.signal, AbortSignal.timeout(proof.expires - now)]
    if (signal) signals.push(signal)
    const budget = AbortSignal.any(signals)
    const live = () => !budget.aborted && this.now() < proof.expires && this.verifying.get(event.chat_id) === proof
    try {
      let verifiedUser: string | undefined
      let retryMs = 1500
      for (;;) {
        if (!live()) return reject('cancelled')
        const { ids, selfId } = await broker.proofGroups(proof, budget)
        if (!live()) return reject('cancelled')
        if (!/^ou_[\w-]{1,128}$/.test(selfId) || (verifiedUser && verifiedUser !== selfId) ||
            [...this.bindings.values()].some(b => b.selfId !== selfId)) {
          this.clear()
          return reject('account_mismatch')
        }
        verifiedUser = selfId
        if (!ids.length) {
          // The live event can precede search indexing. Back off within the original proof window.
          if (this.now() + retryMs >= proof.expires) return reject('no_match')
          await this.wait(retryMs, budget)
          retryMs = Math.min(10_000, retryMs * 2)
          continue
        }
        const unique = [...new Set(ids)]
        if (unique.length !== 1 || !isGroupChatId(unique[0])) return reject('invalid_group_result')
        const previous = this.bindings.get(event.chat_id)
        this.bindings.set(event.chat_id, {
          id: randomUUID(), chatId: unique[0], selfId, boundAt: this.now()
        })
        try { this.save() } catch {
          if (previous) this.bindings.set(event.chat_id, previous)
          else this.bindings.delete(event.chat_id)
          return reject('save_failed')
        }
        this.log('bound')
        return true
      }
    } catch (error) {
      if (!live()) return reject('cancelled')
      if (error instanceof AccountMismatch) {
        this.clear()
        return reject('account_mismatch')
      }
      return reject(error instanceof SearchParametersRejected ? 'search_parameters_rejected' : 'proof_read_failed')
    } finally {
      if (this.verifying.get(event.chat_id) === proof) this.verifying.delete(event.chat_id)
    }
  }
}
