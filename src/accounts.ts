/**
 * Multi-account support: one plugin-owned credential document per signed-in
 * WorkBuddy account, each registered as its own DSH provider.
 *
 * **Why this exists.** The desktop app keeps exactly one signed-in account per
 * product: `workbuddy-desktop.info` is rewritten on every account switch, so a
 * single variant can only ever serve whoever is signed in *now*. A user with
 * two WorkBuddy subscriptions therefore cannot reach both accounts from one
 * DSH install — switching in the desktop app simply moves the one provider to
 * the other account.
 *
 * The fix is a directory of per-account credential documents
 * (`$DSH_HOME/workbuddy-accounts/<variant>--<uid>.json`, the same on-disk shape
 * as the plugin's own copy so it round-trips through the same reader) plus one
 * provider registration per document. A document is written the first time an
 * account is *seen* — either as the desktop sign-in or as a successful refresh
 * — so the set of accounts grows without any extra step beyond signing each
 * one in once.
 *
 * **Each slot reads only its own file.** A slot store is given a nonexistent
 * `desktopPath`, which makes the desktop branch of `current()` resolve to
 * nothing: the authority for a slot is its own document, never "whoever the
 * desktop app has signed in now". Without that, one slot would adopt the
 * currently-signed-in account's identity on the next refresh and two providers
 * would silently serve the same account.
 *
 * @module dsh-workbuddy-bridge/accounts
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { WorkBuddyCredential } from './credential/store.ts'
import type { WorkBuddyVariant } from './variants.ts'

/** Directory under `$DSH_HOME` holding one document per account. */
const ACCOUNTS_DIRECTORY = 'workbuddy-accounts'

/** On-disk format of a slot document; matches the plugin-owned copy. */
const SLOT_FORMAT_VERSION = 1

/** A sentinel that is never created, used to silence a slot's desktop branch. */
export const WORKBUDDY_SLOT_DESKTOP_SENTINEL = '.no-desktop-sign-in'

/** One account slot: an account plus the provider identity derived from it. */
export interface WorkBuddyAccountSlot {
  /** Provider id registered with DSH, e.g. `workbuddy--3f2a1b8c`. */
  id: string
  /** Route-path segment and filename tag, unique within one variant. */
  slug: string
  /** `account.uid` of the document. */
  uid: string
  /** `account.uin` when the document carried one; the human-recognizable name. */
  uin: string
  /** `account.nickname` when the document carried one. */
  nickname: string
  /** Absolute path of this account's credential document. */
  path: string
  /** Model-group heading, e.g. `WorkBuddy · 330119267881`. */
  displayName: string
}

/** Absolute path of the multi-account directory. */
export function workbuddyAccountsDirectory(): string {
  return join(resolveDshHome(), ACCOUNTS_DIRECTORY)
}

/** Absolute path of one account's document. */
export function workbuddyAccountPath(variant: WorkBuddyVariant, uid: string): string {
  return join(workbuddyAccountsDirectory(), `${variant.id}--${uid}.json`)
}

/**
 * Absolute path a slot store passes as its `desktopPath` to disable the
 * desktop branch: the file is never created, so `readDesktop()` reports
 * `undefined` and the slot's own document is the only authority.
 */
export function workbuddySlotDesktopPath(): string {
  return join(workbuddyAccountsDirectory(), WORKBUDDY_SLOT_DESKTOP_SENTINEL)
}

/**
 * A filesystem- and route-safe tag derived from a uid.
 *
 * Uids are UUIDs, which are safe but long; an 8-character prefix is unique in
 * practice and keeps provider ids, route paths, and filenames readable. The
 * caller resolves the (vanishingly unlikely) collision by appending an index.
 */
function slugOf(uid: string): string {
  const compact = uid.replace(/[^0-9a-z]/giu, '').toLowerCase()
  return compact.slice(0, 8) === '' ? 'account' : compact.slice(0, 8)
}

/** Read a slot document into a slot descriptor, or `undefined` when unusable. */
function slotFromDocument(
  variant: WorkBuddyVariant,
  path: string,
  document: unknown,
): WorkBuddyAccountSlot | undefined {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return undefined
  const record = document as Record<string, unknown>
  if (record['version'] !== SLOT_FORMAT_VERSION) return undefined
  const stored = record['credential']
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return undefined
  const credential = stored as Record<string, unknown>
  const uid = typeof credential['uid'] === 'string' ? credential['uid'].trim() : ''
  if (uid === '') return undefined
  const uin = typeof credential['uin'] === 'string' ? credential['uin'].trim() : ''
  const nickname = typeof credential['nickname'] === 'string' ? credential['nickname'].trim() : ''
  const label = nickname !== '' ? nickname : uin !== '' ? uin : uid.slice(0, 8)
  return {
    id: '',
    slug: slugOf(uid),
    uid,
    uin,
    nickname,
    path,
    displayName: `${variant.displayName} · ${label}`,
  }
}

/**
 * Every usable account slot for one variant, ordered by their human label.
 *
 * Read synchronously on purpose: this runs once per plugin start, before any
 * provider is registered, and the caller needs the complete set to build its
 * runtimes. A malformed or foreign document is skipped rather than thrown —
 * one corrupt file must not cost the user their other accounts.
 */
export function readWorkBuddyAccountSlots(variant: WorkBuddyVariant): WorkBuddyAccountSlot[] {
  const directory = workbuddyAccountsDirectory()
  let names: readonly string[]
  try {
    names = readdirSync(directory)
  } catch {
    return []
  }
  const prefix = `${variant.id}--`
  const slots: WorkBuddyAccountSlot[] = []
  const used = new Set<string>()
  for (const name of [...names].sort()) {
    if (!name.startsWith(prefix) || !name.endsWith('.json') || name.endsWith('.lock')) continue
    const path = join(directory, name)
    let document: unknown
    try {
      document = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      continue
    }
    const slot = slotFromDocument(variant, path, document)
    if (slot === undefined) continue
    // Two uids sharing an 8-character prefix would fight over one provider id
    // and one route path; the index keeps them apart for good.
    let slug = slot.slug
    for (let index = 2; used.has(slug); index += 1) slug = `${slot.slug}-${index}`
    used.add(slug)
    slots.push({ ...slot, slug, id: `${variant.id}--${slug}` })
  }
  return slots.sort(
    (left, right) =>
      left.displayName.localeCompare(right.displayName) || left.uid.localeCompare(right.uid),
  )
}

/**
 * The variant descriptor a slot registers under.
 *
 * Every field that must not be shared with the base variant — the provider id,
 * the three `$DSH_HOME` state files, and the three same-origin routes — gets a
 * per-slot suffix. The rest (region, app names, desktop filename) is inherited:
 * a slot is the same product, just a different account.
 */
export function workbuddySlotVariant(
  base: WorkBuddyVariant,
  slot: WorkBuddyAccountSlot,
): WorkBuddyVariant {
  const tag = slot.slug
  return {
    ...base,
    id: slot.id,
    displayName: slot.displayName,
    ownFilename: `${base.id}--${slot.uid}.json`,
    probeFilename: base.probeFilename.replace(/\.json$/u, `--${tag}.json`),
    catalogFilename: base.catalogFilename.replace(/\.json$/u, `--${tag}.json`),
    visibilityFilename: base.visibilityFilename.replace(/\.json$/u, `--${tag}.json`),
    statusPath: `${base.statusPath}/${tag}`,
    probePath: `${base.probePath}/${tag}`,
    checkinPath: `${base.checkinPath}/${tag}`,
  }
}

/**
 * Persist one account's credential so it keeps its own provider next start.
 *
 * Best effort by design: a failure here costs the user a convenience, never a
 * working sign-in, so the error is swallowed rather than failing the request
 * that happened to trigger the write. Only documents carrying a uid qualify —
 * a uid-less credential cannot be named, addressed, or told apart, so it has no
 * slot to occupy.
 *
 * @param variant - the base (unsuffixed) variant the account belongs to.
 * @param credential - the normalized credential just read or refreshed.
 * @returns the document path that now holds the account, when it was written.
 */
export async function rememberWorkBuddyAccount(
  variant: WorkBuddyVariant,
  credential: WorkBuddyCredential,
): Promise<string | undefined> {
  if (credential.uid === '') return undefined
  const path = workbuddyAccountPath(variant, credential.uid)
  // Already captured: the document is the account's own copy from here on and
  // the store refreshes it in place, so a second write would only re-stage a
  // credential the refresh chain is about to replace.
  if (existsSync(path)) return path
  try {
    await mkdir(workbuddyAccountsDirectory(), { recursive: true, mode: 0o700 })
    await withFileLock(path, async () => {
      await writeFileAtomic(
        path,
        `${JSON.stringify({ version: SLOT_FORMAT_VERSION, credential }, null, 2)}\n`,
        { mode: 0o600, dirMode: 0o700 },
      )
    })
    return path
  } catch {
    return undefined
  }
}

/**
 * Create the multi-account directory up front, so a user can drop documents
 * into it without first guessing the path.
 *
 * Synchronous and silent: `mkdir --recursive` on an existing directory is a
 * no-op, and a read-only home is not a reason to fail plugin start.
 */
export function ensureWorkBuddyAccountsDirectory(): void {
  try {
    mkdirSync(workbuddyAccountsDirectory(), { recursive: true, mode: 0o700 })
  } catch {
    // Nothing to do: the directory is created on the first successful write.
  }
}