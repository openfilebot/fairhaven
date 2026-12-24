import { describe, expect, it } from 'vitest'
import { openSealed } from 'haven-aol/stream'
import {
  decodeTextPlain,
  deriveFeeKid,
  encodeTextPlain,
  freshAesKey,
  frostLinesFor,
  gateCidForText,
  isFeeEnvelope,
  openAny,
  openFee,
  openFeeRange,
  openText,
  padBucket,
  sealFee,
  sealText,
} from '../src/seal.ts'

describe('text plaintext padding', () => {
  it('buckets lengths', () => {
    expect(padBucket(1)).toBe(256)
    expect(padBucket(256)).toBe(256)
    expect(padBucket(257)).toBe(1024)
    expect(padBucket(1025)).toBe(4096)
    expect(padBucket(4097)).toBe(8192)
  })
  it('round-trips and hides exact length', () => {
    const a = encodeTextPlain('hi')
    const b = encodeTextPlain('a much longer message that still fits the first bucket')
    expect(a.length).toBe(256)
    expect(b.length).toBe(256)
    expect(decodeTextPlain(a)).toBe('hi')
    expect(decodeTextPlain(b)).toBe('a much longer message that still fits the first bucket')
  })
  it('keeps unicode and NUL-free JSON intact', () => {
    const s = 'héllo 🌊 >>deadbeef\n>greentext'
    expect(decodeTextPlain(encodeTextPlain(s))).toBe(s)
  })
  it('rejects oversize', () => {
    expect(() => encodeTextPlain('x'.repeat(5000))).toThrow(/over the 4096/)
  })
})

describe('FEE (FRC-0120) sealing', () => {
  it('seals and opens a small text', async () => {
    const key = freshAesKey()
    const sealed = await sealText('secret', key)
    expect(isFeeEnvelope(sealed)).toBe(true)
    expect(await openText(sealed, key)).toBe('secret')
  })

  it('fails under the wrong key', async () => {
    const sealed = await sealText('secret', freshAesKey())
    await expect(openText(sealed, freshAesKey())).rejects.toThrow()
  })

  it('rejects non-FEE payloads', async () => {
    const key = freshAesKey()
    await expect(openAny(new Uint8Array(64), key)).rejects.toThrow(/not a FEE/)
  })

  it('honours abort signal', async () => {
    const key = freshAesKey()
    const sealed = await sealText('secret', key)
    const ac = new AbortController()
    ac.abort()
    await expect(openAny(sealed, key, undefined, ac.signal)).rejects.toThrow(/cancelled/)
  })

  it('gate cid and frost lines', () => {
    expect(gateCidForText('0xABCD')).toBe('sha256:abcd')
    expect(frostLinesFor(12 + 8 + 256 + 16)).toBe(2)
    expect(frostLinesFor(12 + 8 + 4096 + 16)).toBe(12)
  })

  it('seals, opens, and range-decrypts FEE (FRC-0120) envelopes', async () => {
    const key = freshAesKey()
    const kid = await deriveFeeKid(new TextEncoder().encode('accessol_v3:BaseMainnet:0xabc:1:100'))
    expect(kid.length).toBe(16)

    const plain = new Uint8Array(64 * 1024 + 123)
    for (let i = 0; i < plain.length; i++) plain[i] = i & 0xff
    const sealed = await sealFee(plain, key, { kid, chunkSize: 16 * 1024 })
    expect(isFeeEnvelope(sealed)).toBe(true)

    // Full decrypt via openFee and openAny
    expect(await openFee(sealed, key, { kid })).toEqual(plain)
    expect(await openAny(sealed, key)).toEqual(plain)

    // Range decrypt across chunk boundary (board-core wrapper delegates
    // to the shared haven-aol/stream readRange)
    const slice = await openFeeRange(sealed, key, 16000, 17000, { kid })
    expect(slice).toEqual(plain.subarray(16000, 17000))
    const shared = await openSealed(sealed, { kek: key, kid })
    expect(await shared.readRange(16000, 1000)).toEqual(plain.subarray(16000, 17000))
    expect(await shared.readRange(0, plain.length)).toEqual(plain)
  })
})
