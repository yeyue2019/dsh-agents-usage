/** Carry settled credits from each loopback request back to its owning model stream. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
                                                       

export const WORKBUDDY_CREDIT_HEADER = 'x-dsh-workbuddy-credit-request'

                   
                     
                  
 

const current = new AsyncLocalStorage         ()
const pending = new Map                 ()

/** Only the authenticated local shim receives this process-local correlation ID. */
export function workBuddyCreditRequestId()                     {
  return current.getStore()?.id
}

/** Accept a charge only while the request that owns the correlation ID is live. */
export function recordWorkBuddyCredit(id                               , credit        )       {
  const capture = typeof id === 'string' ? pending.get(id) : undefined
  if (capture === undefined || !Number.isFinite(credit) || credit < 0) return
  const total = (capture.credits ?? 0) + credit
  if (Number.isFinite(total)) capture.credits = total
}

/**
 * Include WorkBuddy accounting in the normal message usage. A null amount
 * records a WorkBuddy call with no reported charge. Hold usage until finish or
 * EOF so the shim has consumed the settlement frame.
 */
export async function* captureWorkBuddyCredits(
  stream                                  ,
)                             {
  const capture          = { id: randomUUID() }
  const iterator = current.run(capture, () => stream()[Symbol.asyncIterator]())
  pending.set(capture.id, capture)
  let done = false
  let usage                                                     
  try {
    for (;;) {
      const result = await current.run(capture, () => iterator.next())
      done = result.done === true
      if (done || result.value.type === 'finish') {
        if (usage !== undefined) {
          const accountedUsage = { ...usage.usage, workbuddyCredits: capture.credits ?? null }
          yield { ...usage, usage: accountedUsage }
          usage = undefined
        }
        if (done) break
      }
      if (result.value.type === 'usage') usage = result.value
      else yield result.value
    }
  } finally {
    pending.delete(capture.id)
    if (!done) await current.run(capture, () => iterator.return?.())
  }
}
