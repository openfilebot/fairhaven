import { describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { resolveFblSealedBytes } from '../src/lib/fbl'

const candidates = [
  resolve(process.cwd(), 'haven-aol/tests/fixtures/fbl-manifest.json'),
  resolve(process.cwd(), '../../haven-aol/tests/fixtures/fbl-manifest.json'),
  resolve(process.cwd(), '../../../haven-aol/tests/fixtures/fbl-manifest.json'),
]
const fixturePath = candidates.find((p) => existsSync(p))
const unhex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'))

describe.skipIf(!fixturePath)('FBL large-file reading', () => {
  const fixture = JSON.parse(readFileSync(fixturePath!, 'utf-8'))

  for (const name of ['flat', 'nested'] as const) {
    it(`reassembles the ${name} file from its manifest and leaf pieces`, async () => {
      const v = fixture[name]
      const byPiece = new Map<string, Uint8Array>([
        [v.manifestPieceCid, unhex(v.manifestPieceHex)],
        ...v.leaves.map((l: { piece: string; pieceBytesHex: string }) => [l.piece, unhex(l.pieceBytesHex)]),
      ])
      const fetchPiece = vi.fn(async (piece: string) => {
        const bytes = byPiece.get(piece)
        if (!bytes) throw new Error(`unknown piece ${piece}`)
        return bytes
      })

      const out = await resolveFblSealedBytes(v.manifestPieceCid, v.rootCid, fetchPiece)
      expect(out).toEqual(unhex(v.fileHex))
      // Manifest piece first, then each leaf piece in order.
      expect(fetchPiece.mock.calls.map((c) => c[0])).toEqual([
        v.manifestPieceCid,
        ...v.leaves.map((l: { piece: string }) => l.piece),
      ])
    })
  }

  it('returns null for a non-FBL (raw codec) root without fetching', async () => {
    const fetchPiece = vi.fn(async () => new Uint8Array())
    expect(await resolveFblSealedBytes('bagaX', 'bafkreif', fetchPiece)).toBeNull()
    expect(fetchPiece).not.toHaveBeenCalled()
  })

  it('returns null for a manifest without an index (legacy)', async () => {
    const fetchPiece = vi.fn(async () => unhex(fixture.noIndexManifestCarHex))
    expect(await resolveFblSealedBytes(fixture.noIndexManifestPieceCid, fixture.noIndexRootCid, fetchPiece)).toBeNull()
  })

  it('returns null for non-CAR manifest bytes', async () => {
    const v = fixture.flat
    const fetchPiece = vi.fn(async () => new Uint8Array([1, 2, 3]))
    expect(await resolveFblSealedBytes(v.manifestPieceCid, v.rootCid, fetchPiece)).toBeNull()
  })
})
