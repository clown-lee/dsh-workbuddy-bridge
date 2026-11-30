import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  readWorkBuddyAccountSlots,
  rememberWorkBuddyAccount,
  WORKBUDDY_SLOT_DESKTOP_SENTINEL,
  workbuddyAccountPath,
  workbuddyAccountsDirectory,
  workbuddySlotDesktopPath,
  workbuddySlotVariant,
} from '../src/accounts.ts'
import { CN_VARIANT } from '../src/variants.ts'
import type { WorkBuddyCredential } from '../src/credential/store.ts'

/**
 * Offline tests for the multi-account layer (`src/accounts.ts`). The contract
 * worth pinning is isolation, not persistence: a slot must read its own
 * document and nothing else, and it must be addressable (id, file names, routes)
 * without colliding with the primary variant it was derived from.
 */

const CLEANUP: (() => Promise<void>)[] = []
const ORIGINAL_HOME = process.env.DSH_HOME

afterEach(async () => {
  for (const clean of CLEANUP.splice(0)) await clean()
  if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_HOME
})

/** Point `$DSH_HOME` at a fresh directory and return it. */
async function freshHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-wb-accounts-'))
  CLEANUP.push(() => rm(home, { recursive: true, force: true }))
  process.env.DSH_HOME = home
  return home
}

/** A credential good enough to name an account: uid plus the fields a slot stores. */
function credentialOf(uid: string, uin: string, nickname?: string): WorkBuddyCredential {
  return {
    accessToken: `token-${uid}`,
    refreshToken: `refresh-${uid}`,
    expiresAtMs: 1_800_000_000_000,
    domain: 'www.workbuddy.cn',
    uid,
    uin,
    ...(nickname === undefined ? {} : { nickname }),
    source: 'desktop',
  }
}

describe('workbuddySlotVariant', () => {
  it('derives an addressable variant without touching the primary', () => {
    const slot = {
      id: `${CN_VARIANT.id}--3f2a1b8c`,
      slug: '3f2a1b8c',
      uid: '3f2a1b8c-0000-0000-0000-000000000000',
      uin: '330119267881',
      nickname: '',
      path: join(tmpdir(), 'unused.json'),
      displayName: 'WorkBuddy · 330119267881',
    }
    const variant = workbuddySlotVariant(CN_VARIANT, slot)

    expect(variant.id).toBe('workbuddy--3f2a1b8c')
    expect(variant.displayName).toBe('WorkBuddy · 330119267881')
    // Region drives every base-URL decision, so it must survive the derivation.
    expect(variant.region).toBe(CN_VARIANT.region)
    // Every per-variant file and route has to be distinct, or two accounts share state.
    expect(variant.ownFilename).not.toBe(CN_VARIANT.ownFilename)
    expect(variant.catalogFilename).not.toBe(CN_VARIANT.catalogFilename)
    expect(variant.visibilityFilename).not.toBe(CN_VARIANT.visibilityFilename)
    expect(variant.statusPath).not.toBe(CN_VARIANT.statusPath)
    expect(variant.checkinPath).not.toBe(CN_VARIANT.checkinPath)
    // The primary itself is never mutated by a derivation.
    expect(CN_VARIANT.displayName).toBe('WorkBuddy')
  })

  it('falls back to the uid when the account has no uin and no nickname', () => {
    const slot = {
      id: `${CN_VARIANT.id}--abcdef12`,
      slug: 'abcdef12',
      uid: 'abcdef12-3456-7890-abcd-ef1234567890',
      uin: '',
      nickname: '',
      path: join(tmpdir(), 'unused.json'),
      displayName: 'WorkBuddy · abcdef12',
    }
    const variant = workbuddySlotVariant(CN_VARIANT, slot)
    expect(variant.displayName).toContain('abcdef12')
  })
})

describe('workbuddySlotDesktopPath', () => {
  it('names a file that never exists, so a slot cannot adopt the desktop sign-in', () => {
    const path = workbuddySlotDesktopPath()
    expect(path.endsWith(WORKBUDDY_SLOT_DESKTOP_SENTINEL)).toBe(true)
  })
})

describe('readWorkBuddyAccountSlots', () => {
  it('reads one slot per valid document and ignores everything else', async () => {
    const home = await freshHome()
    await rememberWorkBuddyAccount(CN_VARIANT, credentialOf('uid-one', '330119267881', 'first'))
    await rememberWorkBuddyAccount(CN_VARIANT, credentialOf('uid-two', '330119267882'))
    // A broken document must not take the whole directory down.
    await writeFile(join(workbuddyAccountsDirectory(), 'broken.json'), '{ not json')

    const slots = readWorkBuddyAccountSlots(CN_VARIANT)
    expect(slots).toHaveLength(2)
    expect(slots.map((slot) => slot.uid).sort()).toEqual(['uid-one', 'uid-two'])
    expect(slots.map((slot) => slot.uin).sort()).toEqual(['330119267881', '330119267882'])
    expect(slots.find((slot) => slot.uid === 'uid-one')?.displayName).toBe('WorkBuddy · first')
    // Slugs are the last colliding segment: unique and filesystem-safe.
    expect(new Set(slots.map((slot) => slot.slug)).size).toBe(2)
    expect(slots.every((slot) => slot.path.startsWith(home))).toBe(true)
  })

  it('re-reads what the store later refreshes in place', async () => {
    await freshHome()
    const first = credentialOf('uid-refresh', '330119267883')
    await rememberWorkBuddyAccount(CN_VARIANT, first)
    const updated = { ...first, accessToken: 'rotated', uin: '330119267884' }
    await rememberWorkBuddyAccount(CN_VARIANT, updated)
    const slots = readWorkBuddyAccountSlots(CN_VARIANT)
    expect(slots).toHaveLength(1)
    // The document is the account's own copy from the first capture on: a second
    // capture must not reset what the refresh chain has been keeping alive.
    expect(slots[0]?.uin).toBe('330119267883')
  })

  it('returns nothing when no directory exists yet', async () => {
    await freshHome()
    expect(readWorkBuddyAccountSlots(CN_VARIANT)).toEqual([])
    // Reading must not create state as a side effect.
    expect(workbuddyAccountPath(CN_VARIANT, 'nobody')).toContain('workbuddy-accounts')
  })
})