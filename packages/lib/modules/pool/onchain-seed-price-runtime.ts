/**
 * Runtime seed-price source — the orchard route (Boss cache doctrine
 * 2026-11-29).
 *
 * The baked seed tier (seed-token-prices.ts) is a BUILD-TIME snapshot with a
 * 1-hour read-time age cap. It is structurally dead one hour after every
 * deploy, and when GeckoTerminal rate-walls a visitor the pools page renders
 * dashes for every USD metric while IRIS holds fresh prices for all pool legs
 * (rootstock/STATE, S136 incident).
 *
 * The orchard route (/api/seed-prices) serves the IRIS price plane at runtime
 * with the same SeedPricesBlock contract as the bake. This module mirrors the
 * proven swap-ledger runtime pattern (onchain-swap-ledger-runtime.ts):
 *
 * Laws:
 * - The orchard route is the PRIMARY seed source; the baked registry block is
 *   a FALLBACK that must be flagged stale, never presented as fresh.
 * - Runtime REPLACES baked — never merges. Both describe the same snapshot
 *   class; merging would let a dead baked entry resurrect through the back
 *   door while looking runtime-sourced.
 * - Any failure (non-200, malformed payload, abort, network) resolves to
 *   null — the caller falls back to the bake, never throws into render.
 * - A payload whose every entry is unusable is NO DATA, not empty data: it
 *   resolves to null so the bake is served instead of being replaced by an
 *   empty block. Never zero, never a guess.
 * - Per-entry validation mirrors the bake's own read-time law: a finite
 *   price > 0 with a finite cached_at, keyed by lowercase address. The
 *   1-hour age cap stays enforced by getSeedTokenPrices at read time.
 * - The server stale flag is honoured: a stale serve is returned flagged,
 *   never silently dropped — stale data is allowed to display as stale,
 *   which is exactly the Boss cache doctrine: show something, labelled.
 */

import type { SeedPriceEntry, SeedPricesBlock } from '../tokens/seed-token-prices'

/** The orchard seed-prices route — HTTPS, same origin class as the app. */
export const SEED_PRICES_RUNTIME_URL = 'https://orchard.basednut.com/api/seed-prices'

/** Fetch budget — prices are a small JSON; slow means unavailable. */
const DEFAULT_TIMEOUT_MS = 3_000

/** The served block plus its freshness envelope. */
export type RuntimeSeedPrices = SeedPricesBlock & {
  /** Server-declared staleness — honoured even if savedAt looks recent. */
  stale: boolean
  /** Epoch ms of the served snapshot, when the server sent it. */
  savedAt?: number
}

export interface FetchOptions {
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
}

/** Validate one raw entry — absent, zero, negative, non-finite stay out. */
function parseEntry(raw: unknown): SeedPriceEntry | null {
  if (typeof raw !== 'object' || raw === null) return null
  const entry = raw as Record<string, unknown>

  const price = Number(entry.price_usd)
  const cachedAt = Number(entry.cached_at)
  if (!Number.isFinite(price) || !(price > 0)) return null
  if (!Number.isFinite(cachedAt)) return null

  return {
    price_usd: price,
    source: typeof entry.source === 'string' ? entry.source : null,
    cached_at: cachedAt,
  }
}

/** Read a string field from the payload, or undefined. */
function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Read a finite number field from the payload, or undefined. */
function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Fetch the runtime seed block, defensively parsed.
 *
 * Returns null for every failure mode. The caller must treat null as
 * "fall back to the bake, flagged stale" — never as "no seed prices exist".
 */
export async function fetchRuntimeSeedPrices(
  options: FetchOptions = {}
): Promise<RuntimeSeedPrices | null> {
  const doFetch = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  if (typeof doFetch !== 'function') return null

  const controller = typeof AbortController === 'function' ? new AbortController() : undefined
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined

  try {
    const response = await doFetch(SEED_PRICES_RUNTIME_URL, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller?.signal,
    })

    if (!response || !response.ok) return null

    const payload = (await response.json()) as Record<string, unknown>
    if (typeof payload !== 'object' || payload === null) return null

    const rawTokens = payload.tokens

    if (typeof rawTokens !== 'object' || rawTokens === null || Array.isArray(rawTokens)) {
      return null
    }

    const tokens: Record<string, SeedPriceEntry> = {}

    for (const [address, raw] of Object.entries(rawTokens)) {
      const entry = parseEntry(raw)
      if (entry) tokens[address.toLowerCase()] = entry
    }

    // Zero usable entries is no data, not empty data — serve the bake.
    if (Object.keys(tokens).length === 0) return null

    const rawCount = payload.count

    const count =
      typeof rawCount === 'object' && rawCount !== null
        ? (rawCount as SeedPricesBlock['count'])
        : undefined

    return {
      source: optionalString(payload.source) ?? 'orchard:seed-prices',
      producer: optionalString(payload.producer),
      cadenceSeconds: optionalNumber(payload.cadenceSeconds),
      maxAgeSeconds: optionalNumber(payload.maxAgeSeconds),
      count,
      tokens,
      stale: payload.stale === true,
      savedAt: optionalNumber(payload.savedAt),
    }
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export type SeedSource = 'runtime' | 'baked' | 'none'

export interface EffectiveSeedPrices {
  source: SeedSource
  /** True when the served block is NOT current truth. */
  stale: boolean
  block: SeedPricesBlock | null
}

/**
 * Decide which seed block the display should use, and whether it is
 * trustworthy. Runtime wins outright when present (replace, never merge).
 * The bake is used only as a fallback and is ALWAYS flagged stale — a
 * build-time snapshot is never presented as fresh, even inside its age cap.
 */
export function resolveEffectiveSeedPrices({
  runtime,
  baked,
}: {
  runtime: RuntimeSeedPrices | null
  baked: SeedPricesBlock | null
}): EffectiveSeedPrices {
  if (runtime) {
    return { source: 'runtime', stale: runtime.stale, block: runtime }
  }

  if (baked) {
    return { source: 'baked', stale: true, block: baked }
  }

  return { source: 'none', stale: true, block: null }
}
