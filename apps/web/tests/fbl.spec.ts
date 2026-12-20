import { describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveFblSealedBytes } from '../src/lib/fbl'

// File-relative candidates (CI runs vitest from the repo root, so cwd is
// not apps/web): the vendored checkout inside apps/web first, then a
// sibling haven-aol checkout next to this repo.
const candidates = [
  fileURLToPath(new URL('../haven-aol/tests/fixtures/fbl-manifest.json', import.meta.url)),
  fileURLToPath(new URL('../../../../haven-aol/tests/fixtures/fbl-manifest.json', import.meta.url)),
]
const fixturePath = candidates.find((p) => existsSync(p))
const unhex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'))

describe.skipIf(!fixturePath)('FBL large-file reading', () => {
  const fixture = fixturePath ? JSON.parse(readFileSync(fixturePath, 'utf-8')) : {}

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
