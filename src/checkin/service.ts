/**
 * Daily check-in scheduler.
 *
 * WorkBuddy hands out a little credit every day through a campaign on the
 * billing gateway (see {@link module:checkin/protocol}). The desktop app asks
 * the user to click; this service does it unattended, once per Beijing day,
 * and exposes what happened so the plugin card and the status route can show
 * it.
 *
 * Why a scheduler inside the plugin rather than a host-side cron: the campaign
 * day boundary is Beijing midnight regardless of where the host runs, the
 * claim only makes sense while a credential is present, and a missed run is
 * worthless (the gateway counts *days*, not attempts) — so the retry loop is
 * shaped around the local day key and stops as soon as the status says the day
 * is claimed.
 */

import type { WorkBuddyCredentialStore } from '../credential/store.ts'
import type { WorkBuddyUpstreamClient } from '../protocol/client.ts'
import type { WorkBuddyVariant } from '../variants.ts'
import type { WorkBuddyWebCheckin, WorkBuddyWebCheckinState } from '../shared/paths.ts'
import { beijingDayKey, msUntilNextBeijingMidnight, type WorkBuddyCheckinCampaign } from './protocol.ts'

/** Constructor dependencies. */
export interface WorkBuddyCheckinServiceOptions {
  /** The product this service claims for. */
  variant: WorkBuddyVariant
  /** Credential source; the claim needs a live token. */
  store: WorkBuddyCredentialStore
  /** Upstream client providing the two billing calls. */
  client: WorkBuddyUpstreamClient
  /** Whether automatic check-in is switched on right now, read at each run. */
  enabled: () => boolean
  /** Clock, injectable for tests. */
  now?: () => number
  /** Diagnostic sink; the service never throws at the caller. */
  log?: (message: string) => void
}

/** How long after plugin start the first attempt runs, so it does not race the loader. */
const FIRST_ATTEMPT_DELAY_MS = 5_000

/**
 * How long after Beijing midnight the next attempt runs.
 *
 * A little slack, because the campaign's own day rollover is not instant on the
 * gateway side and a claim fired at exactly 00:00:00 can still be answered for
 * the previous day.
 */
const MIDNIGHT_SLACK_MS = 90_000

/** One day's unattended check-in. */
export class WorkBuddyCheckinService {
  readonly #options: WorkBuddyCheckinServiceOptions
  readonly #now: () => number
  #state: WorkBuddyWebCheckinState = 'idle'
  #day: string
  #atMs: number | undefined
  #credit: number | undefined
  #streakDays: number | undefined
  #activityName: string | undefined
  #totalCredits: number | undefined
  #error: string | undefined
  #timer: NodeJS.Timeout | undefined
  #inflight: Promise<WorkBuddyWebCheckin> | undefined
  #stopped = false

  constructor(options: WorkBuddyCheckinServiceOptions) {
    this.#options = options
    this.#now = options.now ?? (() => Date.now())
    this.#day = beijingDayKey(this.#now())
  }

  /** The current answer, for the status route and the card. */
  snapshot(): WorkBuddyWebCheckin {
    return {
      enabled: this.#options.enabled(),
      state: this.#state,
      day: this.#day,
      ...(this.#atMs === undefined ? {} : { atMs: this.#atMs }),
      ...(this.#credit === undefined ? {} : { credit: this.#credit }),
      ...(this.#streakDays === undefined ? {} : { streakDays: this.#streakDays }),
      ...(this.#activityName === undefined ? {} : { activityName: this.#activityName }),
      ...(this.#totalCredits === undefined ? {} : { totalCredits: this.#totalCredits }),
      ...(this.#error === undefined ? {} : { error: this.#error }),
    }
  }

  /**
   * Attempt today's check-in once.
   *
   * Single-flight: the status route can be polled by an impatient card while
   * the scheduler is mid-run, and two concurrent claims would both be answered
   * `code: 0` while only one granted credit.
   * @param options - `force` re-runs even when today is already claimed.
   * @returns the answer for the day after this run.
   */
  async run(options: { force?: boolean } = {}): Promise<WorkBuddyWebCheckin> {
    if (this.#inflight !== undefined) return await this.#inflight
    const work = this.#runOnce(options.force === true).finally(() => {
      this.#inflight = undefined
    })
    this.#inflight = work
    return await work
  }

  /** Arm the first attempt and then the daily re-arm. */
  start(): void {
    if (this.#stopped) return
    this.#arm(FIRST_ATTEMPT_DELAY_MS)
  }

  /** Cancel the pending timer; safe to call twice. */
  dispose(): void {
    this.#stopped = true
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
  }

  #arm(delayMs: number): void {
    if (this.#stopped) return
    if (this.#timer !== undefined) clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.#tick()
    }, Math.max(0, delayMs))
    // Never hold the process open for a timer that only re-reads a web page.
    this.#timer.unref?.()
  }

  async #tick(): Promise<void> {
    if (this.#stopped) return
    try {
      await this.run()
    } catch (error: unknown) {
      this.#options.log?.(
        `workbuddy check-in tick failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    // Re-arm for the next Beijing day, recomputed after the run so a long
    // attempt does not skew the boundary.
    if (!this.#stopped) this.#arm(msUntilNextBeijingMidnight(this.#now()) + MIDNIGHT_SLACK_MS)
  }

  async #runOnce(force: boolean): Promise<WorkBuddyWebCheckin> {
    const now = this.#now()
    this.#day = beijingDayKey(now)
    if (!force && !this.#options.enabled()) return this.snapshot()
    if (!force && this.#state === 'claimed') return this.snapshot()

    this.#state = 'checking'
    try {
      const credential = await this.#options.store.resolve()
      const campaign = await this.#options.client.fetchCheckinCampaign(credential)
      this.#absorb(campaign)
      if (!campaign.active) {
        this.#state = 'inactive'
        this.#error = 'the gateway is not running the check-in campaign right now'
        return this.#finish(now)
      }
      if (campaign.todayCheckedIn) {
        this.#state = 'claimed'
        this.#error = undefined
        return this.#finish(now)
      }
      const claim = await this.#options.client.claimCheckin(credential)
      // The claim's own `code: 0` is not proof: confirm against the campaign,
      // which is the only answer that reflects the account's real day state.
      const after = await this.#options.client.fetchCheckinCampaign(credential)
      this.#absorb(after)
      if (after.todayCheckedIn) {
        this.#state = 'claimed'
        this.#credit = claim.credit
        this.#error = undefined
      } else {
        this.#state = 'failed'
        this.#error = 'the gateway accepted the claim but did not mark today as checked in'
      }
      return this.#finish(now)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      // A missing credential is a report, not a failure to retry: the next
      // midnight run will pick it up once the user signs in.
      this.#state = isSignedOut(message) ? 'signed-out' : 'failed'
      this.#error = message.slice(0, 300)
      return this.#finish(now)
    }
  }

  #absorb(campaign: WorkBuddyCheckinCampaign): void {
    this.#streakDays = campaign.streakDays
    this.#activityName = campaign.activityName
    this.#totalCredits = campaign.totalCredits
  }

  #finish(nowMs: number): WorkBuddyWebCheckin {
    this.#atMs = nowMs
    this.#day = beijingDayKey(nowMs)
    return this.snapshot()
  }
}

/** Whether an error message says "there is no credential", rather than "the claim failed". */
function isSignedOut(message: string): boolean {
  return /no credential|signed out|not signed in|missing credential/i.test(message)
}
