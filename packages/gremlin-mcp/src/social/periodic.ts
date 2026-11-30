/**
 * The daily binding pass, in the long-lived MCP process.
 *
 * Bindings are made by the runtime through the tools, so the egg cannot re-check them; this process holds the keys and
 * can. It looks once an hour and the store decides whether a day has passed (`checkDue`), so a restart or a stop costs
 * nothing. A failed check goes stale with its reason and is published to the board; nothing is ever deleted.
 */
import { homeFile } from '../env.js'
import { checkDue, publishBinding } from './check.js'
import { socialStore } from './store.js'
import { tokenFor } from './fetch.js'

const HOUR = 60 * 60_000

export function startSocialChecks(log: (a: string, b?: string) => void = () => {}) {
  const store = socialStore(homeFile('social.json'))
  const token = async (b: { channel: Parameters<typeof tokenFor>[1] }) => tokenFor(store.load().credentials[b.channel], b.channel)
  const run = () =>
    checkDue({
      store,
      token,
      now: () => new Date(),
      publish: publishBinding,
    }).catch((e: Error) => log('binding check failed:', e.message))
  const timer = setInterval(run, HOUR)
  timer.unref()
  return { run, stop: () => clearInterval(timer) }
}
