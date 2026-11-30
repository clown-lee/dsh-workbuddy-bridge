/**
 * Same-origin route listing every WorkBuddy account this plugin serves.
 *
 * The card cannot derive the per-account route suffixes itself (they come from
 * each account's uid), so the host publishes the mapping here: one row per
 * slot, plus the directory a user drops additional accounts into. Read-only and
 * credential-free, behind the same loopback Host/Origin guard as the status
 * routes.
 *
 * @module dsh-workbuddy-bridge/web-accounts
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { hostIsLoopback, originIsLoopback } from '../llm/loopback.ts'
import { WORKBUDDY_ACCOUNTS_PATH } from '../shared/paths.ts'
import type { WorkBuddyWebAccount, WorkBuddyWebAccounts } from '../shared/paths.ts'

export { WORKBUDDY_ACCOUNTS_PATH } from '../shared/paths.ts'
export type { WorkBuddyWebAccount, WorkBuddyWebAccounts } from '../shared/paths.ts'

/** Constructor dependencies. */
export interface WorkBuddyAccountsRouteOptions {
  /** One row per served account, in the order the card should render them. */
  accounts: () => Promise<readonly WorkBuddyWebAccount[]>
  /** Absolute path of the per-account document directory. */
  directory: () => string
}

/** Redact token-like content before it crosses to the browser. */
function safeMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, '[redacted token]')
    .replace(/(\b(?:code|token|refresh_token|access_token)=)[^&\s]+/giu, '$1[redacted]')
    .slice(0, 500)
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/**
 * The request must be addressed to the loopback interface, and a
 * browser-attached Origin must be loopback too.
 */
function loopbackRequest(req: IncomingMessage): boolean {
  return hostIsLoopback(req.headers.host) && originIsLoopback(req.headers.origin)
}

/** Assemble the accounts document. */
export async function workBuddyWebAccounts(
  deps: WorkBuddyAccountsRouteOptions,
): Promise<WorkBuddyWebAccounts> {
  return { accounts: await deps.accounts(), directory: deps.directory() }
}

/** Build the route handler. */
export function workBuddyAccountsHandler(
  deps: WorkBuddyAccountsRouteOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'GET') {
      json(res, 405, { error: 'method not allowed' })
      return
    }
    if (!loopbackRequest(req)) {
      json(res, 403, { error: 'request-not-trusted' })
      return
    }
    try {
      json(res, 200, await workBuddyWebAccounts(deps))
    } catch (error: unknown) {
      json(res, 500, { error: safeMessage(error) })
    }
  }
}

/** Mount the GET accounts route on an optional webServer context. */
export function registerWorkBuddyAccountsRoute(
  ctx: Context,
  deps: WorkBuddyAccountsRouteOptions & { path: string },
): void {
  const path = deps.path === '' ? WORKBUDDY_ACCOUNTS_PATH : deps.path
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path,
      handler: workBuddyAccountsHandler(deps),
    })
    return () => {
      dispose()
    }
  }, 'dsh-workbuddy-bridge: Web accounts route')
}