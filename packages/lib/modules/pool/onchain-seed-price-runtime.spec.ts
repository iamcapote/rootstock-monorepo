/**
 * Runtime seed-price source — orchard route (Boss cache doctrine 2026-11-29).
 *
 * The baked seed tier dies 1 hour after every deploy (1h read-time age cap on
 * a build-time snapshot). When GT rate-walls a visitor, tier 2 goes empty too,
 * and every USD metric on the pools page renders '—' while IRIS holds fresh
 * prices for all 24 pool legs.
 *
 * This module mirrors the proven swap-ledger runtime pattern
 * (onchain-swap-ledger-runtime.ts):
 *
 * Laws:
 * - The orchard route is the PRIMARY seed source; the baked registry block is
 *   a FALLBACK that must be flagged stale, never presented as fresh.
 * - Runtime REPLACES baked — never merges. Both describe the same snapshot
 *   class; merging would let a dead baked entry resurrect through the back
 *   door while looking runtime-sourced.
 * - Any failure (non-200, malformed payload, abort, network) resolves to
 *   null — the caller falls back to the bake, never throws into render.
 * - Zero usable entries is NO data, not empty data — the bake is served
 *   rather than replaced by an empty block.
 * - The server stale flag is honoured: a stale serve is returned flagged,
 *   never silently dropped — stale data may display, labelled stale.
 */

import { describe, expect, it, vi } from 'vitest'
import {
  SEED_PRICES_RUNTIME_URL,
  fetchRuntimeSeedPrices,
  resolveEffectiveSeedPrices,
  type RuntimeSeedPrices,
} from './onchain-seed-price-runtime'
import type { SeedPricesBlock } from '../tokens/seed-token-prices'

const NOW = 1_700_000_000_000

const ok = (body: unknown) =>
  Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })

const fail = (status = 500) =>
  Promise.resolve({ ok: false, status, json: () => Promise.resolve({}) })

const runtimeBlock = (over: Partial<RuntimeSeedPrices> = {}): RuntimeSeedPrices => ({
  source: 'iris:token_prices',
  producer: 'orchard-proxy',
  cadenceSeconds: 900,
  maxAgeSeconds: 3600,
  count: { tokens: 2, priced: 2, unpriced: 0 },
  tokens: {
    '0xnuta': { price_usd: 17, source: 'dexscreener-verified', cached_at: NOW / 1000 - 60 },
    '0xnutb': { price_usd: 3, source: 'wrapper:nut-1:1', cached_at: NOW / 1000 - 60 },
  },
  stale: false,
  savedAt: NOW,
  ...over,
})

describe('fetchRuntimeSeedPrices — the primary seed source', () => {
  it('targets the orchard route over https, not iris', () => {
    expect(SEED_PRICES_RUNTIME_URL).toBe('https://orchard.basednut.com/api/seed-prices')
  })

  it('returns a validated block from a well-formed payload', async () => {
    const fetchImpl = vi.fn(() => ok(runtimeBlock()))

    const out = await fetchRuntimeSeedPrices({ fetchImpl: fetchImpl as never })

    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(out?.tokens?.['0xnuta']?.price_usd).toBe(17)
    expect(out?.tokens?.['0xnutb']?.price_usd).toBe(3)
    expect(out?.stale).toBe(false)
    expect(out?.savedAt).toBe(NOW)
  })

  it('resolves to null on a non-200 instead of throwing into the render path', async () => {
    const out = await fetchRuntimeSeedPrices({ fetchImpl: (() => fail(502)) as never })
    expect(out).toBeNull()
  })

  it('resolves to null when the fetch rejects (network / abort)', async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error('aborted')))
    const out = await fetchRuntimeSeedPrices({ fetchImpl: fetchImpl as never })
    expect(out).toBeNull()
  })

  it('resolves to null when tokens is not an object (malformed payload)', async () => {
    const fetchImpl = vi.fn(() => ok({ tokens: [], stale: false }))
    const out = await fetchRuntimeSeedPrices({ fetchImpl: fetchImpl as never })
    expect(out).toBeNull()
  })

  it('drops non-finite, zero, and negative entries — never zeroes, never guesses', async () => {
    const payload = {
      tokens: {
        good: { price_usd: 5, source: 's', cached_at: NOW / 1000 },
        zero: { price_usd: 0, source: 's', cached_at: NOW / 1000 },
        neg: { price_usd: -3, source: 's', cached_at: NOW / 1000 },
        nan: { price_usd: Number.NaN, source: 's', cached_at: NOW / 1000 },
        nocache: { price_usd: 5, source: 's', cached_at: Number.NaN },
      },
      stale: false,
    }

    const fetchImpl = vi.fn(() => ok(payload))

    const out = await fetchRuntimeSeedPrices({ fetchImpl: fetchImpl as never })

    expect(Object.keys(out?.tokens ?? {}).sort()).toEqual(['good'])
  })

  it('a payload with ZERO usable entries resolves to null — no data, not empty data', async () => {
    const fetchImpl = vi.fn(() =>
      ok({ tokens: { dead: { price_usd: 0, source: 's', cached_at: NOW / 1000 } }, stale: false })
    )

    const out = await fetchRuntimeSeedPrices({ fetchImpl: fetchImpl as never })

    expect(out).toBeNull()
  })

  it('lowercases address keys from the payload', async () => {
    const payload = {
      tokens: {
        '0xAAA111': { price_usd: 5, source: 's', cached_at: NOW / 1000 },
      },
      stale: false,
    }

    const fetchImpl = vi.fn(() => ok(payload))

    const out = await fetchRuntimeSeedPrices({ fetchImpl: fetchImpl as never })

    expect(out?.tokens?.['0xaaa111']?.price_usd).toBe(5)
  })

  it('honours the server stale flag — a stale serve is returned flagged, never dropped', async () => {
    const fetchImpl = vi.fn(() => ok(runtimeBlock({ stale: true })))

    const out = await fetchRuntimeSeedPrices({ fetchImpl: fetchImpl as never })

    expect(out?.stale).toBe(true)
    expect(out?.tokens?.['0xnuta']?.price_usd).toBe(17)
  })
})

describe('resolveEffectiveSeedPrices — runtime replaces baked, flagged honestly', () => {
  const bakedBlock: SeedPricesBlock = {
    source: 'iris:nut_token.price_usd',
    tokens: {
      '0xbaked': { price_usd: 2, source: 'build', cached_at: NOW / 1000 - 900_000 },
    },
  }

  it('runtime wins when present — baked is not merged', () => {
    const out = resolveEffectiveSeedPrices({
      runtime: runtimeBlock({ stale: false }),
      baked: bakedBlock,
    })

    expect(out.source).toBe('runtime')
    expect(out.stale).toBe(false)
    expect(out.block?.tokens?.['0xnuta']?.price_usd).toBe(17)
    expect(out.block?.tokens?.['0xbaked']).toBeUndefined()
  })

  it('falls back to the baked block when runtime is null, flagged stale', () => {
    const out = resolveEffectiveSeedPrices({ runtime: null, baked: bakedBlock })

    expect(out.source).toBe('baked')
    expect(out.stale).toBe(true) // the bake is never presented as fresh
    expect(out.block?.tokens?.['0xbaked']?.price_usd).toBe(2)
  })

  it('cold failure (no runtime, no bake) resolves to none, never an invented block', () => {
    const out = resolveEffectiveSeedPrices({ runtime: null, baked: null })

    expect(out.source).toBe('none')
    expect(out.stale).toBe(true)
    expect(out.block).toBeNull()
  })

  it('a stale-flagged runtime still wins, but is marked stale', () => {
    const out = resolveEffectiveSeedPrices({
      runtime: runtimeBlock({ stale: true }),
      baked: bakedBlock,
    })

    expect(out.source).toBe('runtime')
    expect(out.stale).toBe(true)
  })
})
