/**
 * Daily check-in protocol for the WorkBuddy billing gateway.
 *
 * Two POSTs on the billing host (`www.codebuddy.cn` for CN, `www.workbuddy.ai`
 * for the international product), both answering the same `{code,msg,data}`
 * envelope every other billing call uses:
 *
 * - `/v2/billing/meter/checkin-activity-status` reports the running campaign
 *   and whether today is already claimed.
 * - `/v2/billing/meter/daily-checkin` claims today's credit.
 *
 * Measured 2026-11-28 against a CN account: the status call answered
 * `active: true, today_checked_in: false, daily_credit: 100, streak_days: 47,
 * total_credits: 4700`, and the claim answered `{code: 0, data: {credit: 100,
 * streak_days: 48}}` with `today_checked_in` flipping to `true` on the next
 * status read. The claim is idempotent on the gateway side: a second claim on
 * an already-claimed day answers `code: 0` again, so the *status* read — not
 * the claim's return code — is what tells the plugin whether credit was
 * actually granted.
 */

/** Status endpoint, relative to the billing host. */
export const CHECKIN_STATUS_PATH = '/v2/billing/meter/checkin-activity-status'

/** Claim endpoint, relative to the billing host. */
export const CHECKIN_CLAIM_PATH = '/v2/billing/meter/daily-checkin'

/** The campaign as the gateway describes it, normalized to camelCase. */
export interface WorkBuddyCheckinCampaign {
  /** Whether the campaign is running right now. */
  active: boolean
  /** Whether today's credit is already claimed by this account. */
  todayCheckedIn: boolean
  /** Consecutive days checked in, as the gateway counts them. */
  streakDays: number
  /** Credit a normal day is worth. */
  dailyCredit: number
  /** Credit today is worth (may differ on streak or promo days). */
  todayCredit: number
  /** Lifetime credit accumulated through the campaign. */
  totalCredits: number
  /** Human name of the campaign, e.g. `Buddy加油站`. */
  activityName: string
  /** Campaign window start, verbatim from the gateway (local time string). */
  startTime: string
  /** Campaign window end, verbatim from the gateway (local time string). */
  endTime: string
}

/** What one claim granted. */
export interface WorkBuddyCheckinClaim {
  /** Credit granted by this claim. */
  credit: number
  /** Streak length after the claim. */
  streakDays: number
  /** Whether today landed on a streak-bonus day. */
  isStreakDay: boolean
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function asBoolean(value: unknown): boolean {
  return value === true
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Normalize a check-in status payload.
 *
 * Tolerant by construction: the gateway has already shipped both spellings of
 * several fields over the campaign's life (`today_checked_in` beside
 * `did_checked_in`), and a missing field must read as "not claimed" rather
 * than crash the scheduler.
 * @param data - the envelope's `data` member.
 * @returns the campaign, or undefined when the payload is not an object.
 */
export function parseCheckinCampaign(data: unknown): WorkBuddyCheckinCampaign | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  return {
    active: asBoolean(record['active']),
    todayCheckedIn: asBoolean(record['today_checked_in']) || asBoolean(record['did_checked_in']),
    streakDays: asNumber(record['streak_days']),
    dailyCredit: asNumber(record['daily_credit']),
    todayCredit: asNumber(record['today_credit']),
    totalCredits: asNumber(record['total_credits']),
    activityName: asString(record['activity_name']),
    startTime: asString(record['start_time']),
    endTime: asString(record['end_time']),
  }
}

/**
 * Normalize a claim response.
 *
 * `code: 0` alone does not prove credit was granted — a repeated claim on an
 * already-claimed day answers `code: 0` too — so callers confirm with a status
 * read (see {@link WorkBuddyCheckinClaim}).
 * @param data - the envelope's `data` member.
 * @returns the granted credit, or undefined when the payload is not an object.
 */
export function parseCheckinClaim(data: unknown): WorkBuddyCheckinClaim | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  return {
    credit: asNumber(record['credit']),
    streakDays: asNumber(record['streak_days']),
    isStreakDay: asBoolean(record['is_streak_day']),
  }
}

/** The China Standard Time offset; the campaign's day boundary is Beijing midnight. */
const BEIJING_OFFSET_MS = 8 * 3600_000

/** One day, in milliseconds. */
const DAY_MS = 86_400_000

/**
 * The Beijing calendar day an instant falls on, as `YYYY-MM-DD`.
 *
 * Computed rather than formatted through `Intl` on purpose: the day key decides
 * whether the scheduler has already run today, so it must not depend on the
 * host's ICU data or the system time zone.
 * @param nowMs - epoch milliseconds.
 * @returns the Beijing day key.
 */
export function beijingDayKey(nowMs: number): string {
  const shifted = new Date(nowMs + BEIJING_OFFSET_MS)
  const year = shifted.getUTCFullYear().toString().padStart(4, '0')
  const month = (shifted.getUTCMonth() + 1).toString().padStart(2, '0')
  const day = shifted.getUTCDate().toString().padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * Milliseconds from an instant to the next Beijing midnight.
 *
 * The scheduler waits this long before it re-arms, so the wait and the day key
 * come from the same arithmetic and cannot disagree across a clock change.
 * @param nowMs - epoch milliseconds.
 * @returns milliseconds until the next Beijing 00:00.
 */
export function msUntilNextBeijingMidnight(nowMs: number): number {
  const shifted = nowMs + BEIJING_OFFSET_MS
  return DAY_MS - (shifted % DAY_MS)
}
