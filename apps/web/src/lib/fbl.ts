'use client'

/**
 * FBL large-file reading for gated media.
 *
 * A large sealed file is stored under one FBL root CID (`fcid` on the
 * record) whose manifest piece (`piece`) holds a CARv1 mapping each leaf
 * to its own piece. Readers resolve the root through haven-aol 0.3.0
 * (`parseManifestCar` / `leafPiecesFromManifest` / `createFblReader`):
 * manifest blocks come from the manifest piece itself, leaf bytes come
 * from each leaf's piece via the existing sealed fetch. No new on-chain
 * fields: the manifest index is the only discovery mechanism.
 *
 * Piece retrieval returns the piece as stored: a single-block CARv1
 * envelope around the payload (mirroring foc-cache `CarV1.unwrapPayload`
 * and haven-cli's `extract_car_bytes`). The manifest piece wraps the
 * manifest CAR as one raw block; each leaf piece wraps its leaf block.
 * Both are unwrapped below before use. Bytes that are not a CAR at all
 * pass through unchanged.
 */

export type FetchPieceBytes = (piece: string) => Promise<Uint8Array>

const READ_CHUNK = 1024 * 1024

type HavenAol = typeof import('haven-aol')

function cidHex(cid: Uint8Array): string {
  return [...cid].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function parseCar(sdk: HavenAol, bytes: Uint8Array): Map<string, Uint8Array> | null {
  try {
    return sdk.parseManifestCar(bytes)
  } catch {
    return null
  }
}

/** The sole block's bytes when a parsed CAR carries exactly one block. */
function soleBlock(blocks: Map<string, Uint8Array>): Uint8Array | null {
  if (blocks.size !== 1) return null
  for (const v of blocks.values()) return v
  return null
}

/**
 * Manifest blocks for a fetched manifest piece, or null when the piece is
 * not a manifest CAR in either stored form (bare manifest CAR, or a
 * single-block CAR wrapping one).
 */
function manifestBlocks(sdk: HavenAol, pieceBytes: Uint8Array, fcid: string): Map<string, Uint8Array> | null {
  const direct = parseCar(sdk, pieceBytes)
  if (!direct) return null
  if (sdk.leafPiecesFromManifest(fcid, direct)) return direct
  const inner = soleBlock(direct)
  if (inner) {
    const unwrapped = parseCar(sdk, inner)
    if (unwrapped) return unwrapped
  }
  return direct
}

/**
 * Stored leaf bytes for a fetched leaf piece: the leaf's block out of its
 * single-block CAR envelope, or the bytes as fetched when they already
 * are the stored bytes (length match, or not a CAR we can read).
 */
function unwrapLeafBytes(sdk: HavenAol, pieceBytes: Uint8Array, leaf: { cid: string; length: number }): Uint8Array {
  if (leaf.length > 0 && pieceBytes.length === leaf.length) return pieceBytes
  const blocks = parseCar(sdk, pieceBytes)
  if (blocks) {
    const byCid = blocks.get(cidHex(sdk.cidStrToBytes(leaf.cid)))
    if (byCid) return byCid
    const sole = soleBlock(blocks)
    if (sole) return sole
  }
  return pieceBytes
}

/** Full stored (still-sealed) bytes for an FBL file, or null when legacy. */
export async function resolveFblSealedBytes(piece: string, fcid: string, fetchPiece: FetchPieceBytes): Promise<Uint8Array | null> {
  const sdk = await import('haven-aol')
  if (!sdk.isFblRootCandidate(fcid)) return null
  const manifest = await fetchPiece(piece)
  const blocks = manifestBlocks(sdk, manifest, fcid)
  if (!blocks) return null
  const leaves = sdk.leafPiecesFromManifest(fcid, blocks)
  if (!leaves) return null

  const leafBytes = new Map<string, Uint8Array>()
  for (const leaf of leaves) leafBytes.set(leaf.cid, unwrapLeafBytes(sdk, await fetchPiece(leaf.piece), leaf))

  const reader = sdk.createFblReader({
    rootCid: sdk.cidStrToBytes(fcid),
    fetchBlock: (cid: Uint8Array) => {
      const fromManifest = blocks.get(cidHex(cid))
      if (fromManifest) return fromManifest
      const leaf = leafBytes.get(sdk.cidBytesToStr(cid))
      if (leaf) return leaf
      throw new Error(`FBL block ${sdk.cidBytesToStr(cid)} not in manifest or leaf pieces`)
    },
  })
  const total = reader.size()
  const out = new Uint8Array(total)
  for (let off = 0; off < total; off += READ_CHUNK) {
    out.set(reader.readRange(off, Math.min(READ_CHUNK, total - off)), off)
  }
  return out
}
