/**
 * The two product variants the browser half renders.
 *
 * A variant is the browser-visible half of {@link WorkBuddyVariant}: the routes
 * the card polls and writes, and the copy keys that name the product. It is
 * deliberately NOT the host's variant record — that one carries filesystem
 * paths and platform facts a browser bundle must never see.
 */

import {
  WORKBUDDY_AI_PROBE_PATH,
  WORKBUDDY_AI_STATUS_PATH,
  WORKBUDDY_PROBE_PATH,
  WORKBUDDY_STATUS_PATH,
} from '../shared/paths.ts'
import type { WorkBuddyLocaleKey } from './locales.ts'

/** One variant, as a card renders it. */
export interface WorkBuddyCardVariant {
  /** Provider id; also the key the composer control matches a selection on. */
  readonly id: string
  /** Locale key for the card title. */
  readonly titleKey: WorkBuddyLocaleKey
  /** Locale key for the not-signed-in hint. */
  readonly signedOutKey: WorkBuddyLocaleKey
  /** Status document route. */
  readonly statusPath: string
  /** Control route (write actions: refresh, probe, visibility). */
  readonly probePath: string
  /**
   * The product's own name, used verbatim inside the Agent prompt. Taken from
   * the variant rather than derived from a reason code: the two products fail
   * in the same shapes, so nothing in the failure says which name is right.
   */
  readonly appName: string
  /** Locale key for "no decryption program is configured" on this product. */
  readonly unavailableKey: WorkBuddyLocaleKey
}

/** CN WorkBuddy; the plugin's long-standing card and the default. */
export const CN_CARD_VARIANT: WorkBuddyCardVariant = {
  id: 'workbuddy',
  titleKey: 'title',
  signedOutKey: 'signedOutHint',
  statusPath: WORKBUDDY_STATUS_PATH,
  probePath: WORKBUDDY_PROBE_PATH,
  appName: 'WorkBuddy',
  unavailableKey: 'assistUnavailableCN',
}

/** International WorkBuddy AI. */
export const AI_CARD_VARIANT: WorkBuddyCardVariant = {
  id: 'workbuddy-ai',
  titleKey: 'titleAI',
  signedOutKey: 'signedOutHintAI',
  statusPath: WORKBUDDY_AI_STATUS_PATH,
  probePath: WORKBUDDY_AI_PROBE_PATH,
  appName: 'WorkBuddy AI',
  unavailableKey: 'assistUnavailableAI',
}

/** Both variants, in display order. */
export const CARD_VARIANTS: readonly WorkBuddyCardVariant[] = [CN_CARD_VARIANT, AI_CARD_VARIANT]

/**
 * The separator between a base variant's id and an account slot's suffix.
 *
 * Mirrors `src/accounts.ts`: an account the plugin serves from its own
 * credential copy registers a provider named `<base>--<slug>`, and that slot's
 * routes are the base ones with `/<slug>` appended. Both halves of that rule
 * live here so the browser can resolve a slot without reading the host's
 * variant table.
 */
const SLOT_SEPARATOR = '--'

/**
 * The suffix an account slot appends to its base variant's id.
 *
 * Returns `undefined` for a provider this plugin does not own, and for a
 * malformed suffix — a bare trailing separator must not resolve to a card whose
 * routes would then be read against the primary account's balance.
 */
function slotSuffixOf(provider: string, base: WorkBuddyCardVariant): string | undefined {
  const prefix = `${base.id}${SLOT_SEPARATOR}`
  if (!provider.startsWith(prefix)) return undefined
  const suffix = provider.slice(prefix.length)
  if (suffix === '' || suffix.includes('/')) return undefined
  return suffix
}

/**
 * Cached slot cards, keyed by provider id.
 *
 * Identity matters as much as content here: both composer controls put the
 * resolved card in a `useEffect` dependency list, so a freshly built object on
 * every render would re-run those effects forever — a slot provider would loop
 * fetch → setState → render → fetch. The cache makes `cardVariantFor` return a
 * stable reference, which is what a hook dependency needs.
 */
const SLOT_CARDS = new Map<string, WorkBuddyCardVariant>()

/**
 * The card (and therefore the routes) a selected provider belongs to.
 *
 * Both account slots and the base variants resolve here, which is what lets the
 * composer's balance readout describe *the account actually selected* rather
 * than only the one the client happens to be signed in to.
 */
export function cardVariantFor(provider: string): WorkBuddyCardVariant | undefined {
  const exact = CARD_VARIANTS.find((card) => card.id === provider)
  if (exact !== undefined) return exact
  const cached = SLOT_CARDS.get(provider)
  if (cached !== undefined) return cached
  for (const base of CARD_VARIANTS) {
    const suffix = slotSuffixOf(provider, base)
    if (suffix === undefined) continue
    const slot: WorkBuddyCardVariant = {
      ...base,
      id: provider,
      statusPath: `${base.statusPath}/${suffix}`,
      probePath: `${base.probePath}/${suffix}`,
    }
    SLOT_CARDS.set(provider, slot)
    return slot
  }
  return undefined
}
