'use client'

/**
 * The web client's one whole-plaintext decryption entry point: every sealed
 * board payload is a FEE (FRC-0120) scheme 2 envelope opened with the
 * gate-recovered KEK through the shared `haven-aol/stream` module.
 * Sealed video/audio playback does not use this — it streams via
 * `haven-aol/stream-player` (see `lib/prefetch` `openSealedMedia` and
 * `components/MediaView`). There are no legacy formats and no backwards
 * compatibility: non-FEE bytes fail loudly in the shared module.
 *
 * @module lib/blob-decrypt
 */

import { concatenateChunks, openSealed, type DecryptProgress, type RandomAccessSource } from 'haven-aol/stream'

export type { DecryptProgress }

/** Decrypt a sealed source to full plaintext (KEK by value, never stored/logged). */
export async function decryptSourceToPlaintext(
  source: RandomAccessSource,
  kek: Uint8Array,
  signal?: AbortSignal,
  onChunkProgress?: DecryptProgress,
): Promise<Uint8Array> {
  const sealed = await openSealed(source, { kek }, signal)
  const chunks: Uint8Array[] = []
  for await (const chunk of sealed.chunks({ ...(signal ? { signal } : {}), ...(onChunkProgress ? { onProgress: onChunkProgress } : {}) })) {
    chunks.push(chunk)
  }
  return concatenateChunks(chunks)
}
