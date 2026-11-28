/**
 * The daily check-in route's HTTP surface.
 *
 * One GET per variant. Without a query it reports where today's unattended
 * check-in stands; `?force=1` re-runs it now. The route is read-shaped but can
 * write (a claim), which is why it sits behind the same loopback Host/Origin
 * guard as the status route rather than accepting a cross-site GET.
 *
 * @module dsh-workbuddy-bridge/web/checkin
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { WorkBuddyCheckinService } from '../checkin/service.ts'
import { hostIsLoopback, originIsLoopback } from '../llm/loopback.ts'
import { WORKBUDDY_CHECKIN_PATH } from '../shared/paths.ts'

/** What the route needs from the host half. */
export interface WorkBuddyCheckinRouteOptions {
  /** Override the CN path; the international variant passes its own. */
  path?: string
  /** The per-variant scheduler. */
  checkin: WorkBuddyCheckinService
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/** Redact an error to something a card may show. */
function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
}

/**
 * Build the route handler.
 * @param deps - the scheduler and the path override.
 * @returns a Node request handler.
 */
export function workBuddyCheckinHandler(
  deps: WorkBuddyCheckinRouteOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    if (!hostIsLoopback(req.headers.host) || !originIsLoopback(req.headers.origin)) {
      json(res, 403, { error: 'forbidden' })
      return
    }
    if (req.method !== 'GET') {
      json(res, 405, { error: 'method not allowed' })
      return
    }
    // A malformed query must not turn a read into a 500: anything that is not
    // an explicit force is a plain read.
    let force = false
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const value = url.searchParams.get('force')
      force = value === '1' || value === 'true'
    } catch {
      force = false
    }
    try {
      json(res, 200, force ? await deps.checkin.run({ force: true }) : deps.checkin.snapshot())
    } catch (error: unknown) {
      json(res, 500, { error: safeMessage(error) })
    }
  }
}

/**
 * Mount the check-in route on an optional webServer context.
 * @param ctx - the webServer-bearing context.
 * @param deps - the scheduler and the path override.
 */
export function registerWorkBuddyCheckinRoute(
  ctx: Context,
  deps: WorkBuddyCheckinRouteOptions,
): void {
  const path = deps.path ?? WORKBUDDY_CHECKIN_PATH
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path,
      handler: workBuddyCheckinHandler(deps),
    })
    return () => {
      dispose()
    }
  }, 'dsh-workbuddy-bridge: Web check-in route')
}
