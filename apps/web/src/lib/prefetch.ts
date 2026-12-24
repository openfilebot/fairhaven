'use client'

/**
 * Media prefetch + open pipeline. Near-viewport (or hovered) media is
 * fetched and pre-opened in the background so entitled views render the real
 * thing straight away; results land in the open cache (`lib/open-cache`).
 * Explicit clicks reuse the same task machinery with progress + cancel.
 */

import { ENUM_TO_MIME, resolveMime, type MediaField, type ThreadRecord } from '@fairhaven/board-core'
import { bytesSource, fblStoredSource, openSealed, singleBlockCarSource, type RandomAccessSource, type SealedObject } from 'haven-aol/stream'
import { isFblRootCandidate } from 'haven-aol'
import { hasUnlocked, parseGateJson } from './aol'
import { fetchResumable } from './retrieve'
import { fetchSealedBytes as fetchSealed } from './sealed-fetch'
import { decryptSourceToPlaintext } from './blob-decrypt'
import { setOpened, getOpened, getSealed, setSealed, deleteSealed } from './open-cache'
import { mediaCacheKeyFor, osMediaCacheDelete, osMediaCacheGet, osMediaCachePut, osReportTransfer } from './os-media-cache'
import { env } from './env'

export type Phase = { s: 'fetching'; received: number; total?: number } | { s: 'opening'; chunk: number; chunks: number }

export interface OpenTask {
  phase: Phase
  promise: Promise<Uint8Array>
  subscribe: (cb: (p: Phase) => void) => () => void
  cancel: () => void
}

function locatorOf(media: MediaField): string {
  return media.piece ?? media.fcid ?? ''
}

/** Sealed video/audio with a known record mime streams in place (MSE) instead of decrypting whole-blob. */
export function isSealedAv(media: MediaField): boolean {
  if (media.piece === undefined) return false
  const label = ENUM_TO_MIME[media.mime]
  return label !== undefined && (label.startsWith('video/') || label.startsWith('audio/'))
}

const tasks = new Map<string, OpenTask>()

/** Sealed media at or below this size may prefetch; larger files wait for a click. */
export const PREFETCH_MAX_BYTES = 8 * 1024 * 1024
const idle = new Set<string>()

/** True when the viewer can open this media right now (clear, or unlocked). */
export function canOpenNow(thread: ThreadRecord, media: MediaField): boolean {
  if (media.piece === undefined) return true
  const gateJson = thread.payload?.gate
  if (!gateJson) return false
  const g = parseGateJson(gateJson)
  if (!g || g.version !== 3 || g.epoch === undefined) return false
  return hasUnlocked(g.gate, g.epoch)
}

/** The live task for this media, if one is running. */
export function inFlight(media: MediaField): OpenTask | undefined {
  return tasks.get(locatorOf(media))
}

async function fetchClearBytes(media: MediaField, signal: AbortSignal, onPhase: (p: Phase) => void): Promise<Uint8Array> {
  if (!media.fcid) throw new Error('no content reference')
  if (!env.ipfsGateway) throw new Error('clear media lives on IPFS — open it in haven-dapp')
  const transferId = `fh-dl-${media.fcid}`
  const label = media.name || `${media.fcid.slice(0, 14)}…`
  osReportTransfer({
    id: transferId,
    direction: 'download',
    label,
    from: 'Online storage',
    to: 'Imageboard (this device)',
    loaded: 0,
    ...(media.size ? { total: media.size } : {}),
    status: 'active',
  })
  try {
    // Resumable: a dropped gateway connection resumes mid-file, not from zero.
    const bytes = await fetchResumable(`${env.ipfsGateway}/ipfs/${encodeURIComponent(media.fcid)}`, {
      signal,
      onProgress: (received, total) => {
        onPhase({ s: 'fetching', received, ...(total !== undefined ? { total } : {}) })
        osReportTransfer({
          id: transferId,
          direction: 'download',
          label,
          from: 'Online storage',
          to: 'Imageboard (this device)',
          loaded: received,
          ...(total ?? media.size ? { total: total ?? media.size } : {}),
          status: 'active',
        })
      },
    })
    osReportTransfer({
      id: transferId,
      direction: 'download',
      label,
      from: 'Online storage',
      to: 'Imageboard (this device)',
      loaded: bytes.length,
      total: bytes.length,
      status: 'done',
    })
    return bytes
  } catch (e) {
    osReportTransfer({
      id: transferId,
      direction: 'download',
      label,
      status: e instanceof DOMException && e.name === 'AbortError' ? 'cancelled' : 'error',
      detail: 'Download failed — try again',
    })
    throw e
  }
}

async function fetchSealedBytes(media: MediaField, thread: ThreadRecord, signal: AbortSignal, onPhase: (p: Phase) => void, forceStorage = false): Promise<Uint8Array> {
  if (!media.piece) throw new Error('no piece reference')
  onPhase({ s: 'fetching', received: 0, ...(media.size ? { total: media.size } : {}) })
  if (signal.aborted) throw new DOMException('Fetch cancelled', 'AbortError')
  const transferId = `fh-dl-${media.piece}`
  const label = media.name || `${media.piece.slice(0, 14)}…`
  osReportTransfer({
    id: transferId,
    direction: 'download',
    label,
    from: 'Online storage',
    to: 'Imageboard (this device)',
    loaded: 0,
    ...(media.size ? { total: media.size } : {}),
    status: 'active',
  })
  try {
    const gateChain = thread.payload?.gate ? parseGateJson(thread.payload.gate)?.gate.chain : undefined
    const bytes = await fetchSealed({
      piece: media.piece,
      owner: thread.owner,
      ...(gateChain ? { gateChain } : {}),
      source: 'fairhaven-web',
      withCdn: env.synapseEnableCdn,
      ...(forceStorage ? { forceStorage: true } : {}),
      signal,
      onProgress: (received, total) => {
        onPhase({ s: 'fetching', received, total: media.size ?? total })
        osReportTransfer({
          id: transferId,
          direction: 'download',
          label,
          from: 'Online storage',
          to: 'Imageboard (this device)',
          loaded: received,
          ...(media.size ?? total ? { total: media.size ?? total } : {}),
          status: 'active',
        })
      },
    })
    onPhase({ s: 'fetching', received: bytes.length, ...(media.size ? { total: media.size } : { total: bytes.length }) })
    osReportTransfer({
      id: transferId,
      direction: 'download',
      label,
      from: 'Online storage',
      to: 'Imageboard (this device)',
      loaded: bytes.length,
      total: media.size ?? bytes.length,
      status: 'done',
    })
    return bytes
  } catch (e) {
    osReportTransfer({
      id: transferId,
      direction: 'download',
      label,
      status: e instanceof DOMException && e.name === 'AbortError' ? 'cancelled' : 'error',
      detail: 'Download failed — try again',
    })
    throw e
  }
}

export function describeError(e: unknown): string {
  if (e instanceof DOMException) return e.message ? `${e.name}: ${e.message}` : e.name
  if (e instanceof Error) return e.message || e.name
  return String(e)
}

async function openMediaBytes(thread: ThreadRecord, media: MediaField, source: RandomAccessSource, onPhase: (p: Phase) => void, signal: AbortSignal): Promise<Uint8Array> {
  if (media.piece === undefined) throw new Error('sealed source without a piece')
  const gateJson = thread.payload?.gate
  if (!gateJson) throw new Error('sealed media without a gate')
  // Text and media share one AES key per post: unwrap via the post's gate
  // record, then open the framed media bytes with progress. The KEK is
  // passed by value into the shared stream module and never stored/logged.
  const { aesKeyForGate } = await import('./aol')
  onPhase({ s: 'opening', chunk: 0, chunks: 0 })
  const aesKey = await aesKeyForGate(gateJson)
  if (signal.aborted) throw new DOMException('Open cancelled', 'AbortError')
  try {
    return await decryptSourceToPlaintext(source, aesKey, signal, (index, total) =>
      onPhase({ s: 'opening', chunk: index + 1, chunks: total }),
    )
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    throw new Error(`opening failed: ${describeError(e)}`)
  }
}

function fetchPieceFor(thread: ThreadRecord, signal: AbortSignal, onPhase?: (received: number, total?: number) => void): (piece: string) => Promise<Uint8Array> {
  const gateChain = thread.payload?.gate ? parseGateJson(thread.payload.gate)?.gate.chain : undefined
  return (piece) =>
    fetchSealed({
      piece,
      owner: thread.owner,
      ...(gateChain ? { gateChain } : {}),
      source: 'fairhaven-web',
      withCdn: env.synapseEnableCdn,
      signal,
      ...(onPhase ? { onProgress: onPhase } : {}),
    })
}

/**
 * The sealed-bytes source for one media field, through the shared
 * `haven-aol/stream` storage layer: an FBL root (dag-cbor `fcid` +
 * manifest `piece`) reassembles via `fblStoredSource` (no piece index =
 * loud error, no legacy single-piece fallback); anything else is the
 * single-block CARv1 piece unwrapped by `singleBlockCarSource`. Only
 * retrieval-policy (owner-scoped Synapse/FilBeam) stays local.
 */
async function sealedSource(thread: ThreadRecord, media: MediaField, signal: AbortSignal, emit: (p: Phase) => void): Promise<RandomAccessSource> {
  if (!media.piece) throw new Error('no piece reference')
  const locator = locatorOf(media)
  const osCacheKey = mediaCacheKeyFor({ piece: media.piece, ...(media.fcid !== undefined ? { fcid: media.fcid } : {}) })
  const fromOs = await osMediaCacheGet(osCacheKey)
  if (fromOs) {
    emit({ s: 'fetching', received: fromOs.length, total: fromOs.length })
    return singleBlockCarSource(bytesSource(fromOs))
  }
  const fetchPiece = fetchPieceFor(thread, signal, (received, total) =>
    emit({ s: 'fetching', received, total: media.size ?? total }),
  )
  if (media.fcid !== undefined && isFblRootCandidate(media.fcid)) {
    const source = await fblStoredSource({
      rootCid: media.fcid,
      manifestBytes: await fetchPiece(media.piece),
      fetchPiece,
      onProgress: (done, total) => emit({ s: 'fetching', received: total > 0 ? Math.round(((media.size ?? 0) * done) / total) : 0, total: media.size }),
    })
    if (source === null) throw new Error('FBL manifest carries no leaf piece index')
    return source
  }
  const pieceBytes = getSealed(locator) ?? (await fetchSealedBytes(media, thread, signal, emit))
  setSealed(locator, pieceBytes)
  emit({ s: 'fetching', received: pieceBytes.length, total: media.size ?? pieceBytes.length })
  void osMediaCachePut(osCacheKey, pieceBytes, { encrypted: true })
  return singleBlockCarSource(bytesSource(pieceBytes))
}

/**
 * Open (but do not decrypt) sealed media for streaming playback: resolves
 * the gate KEK by value and hands a `SealedObject` to
 * `haven-aol/stream-player`. Clear media has no SealedObject and is not
 * handled here.
 */
export async function openSealedMedia(thread: ThreadRecord, media: MediaField, signal: AbortSignal, onPhase: (p: Phase) => void): Promise<SealedObject> {
  const gateJson = thread.payload?.gate
  if (!gateJson) throw new Error('sealed media without a gate')
  const { aesKeyForGate } = await import('./aol')
  const kek = await aesKeyForGate(gateJson)
  if (signal.aborted) throw new DOMException('Fetch cancelled', 'AbortError')
  const source = await sealedSource(thread, media, signal, onPhase)
  return openSealed(source, { kek }, signal)
}

/** Explicit open with progress + cancel. Dedicated to one (thread, media). */
export function openNow(thread: ThreadRecord, media: MediaField): OpenTask {
  const locator = locatorOf(media)
  const existing = tasks.get(locator)
  if (existing) return existing
  const ctrl = new AbortController()
  const subs = new Set<(p: Phase) => void>()
  let phase: Phase = { s: 'fetching', received: 0 }
  const emit = (p: Phase) => {
    phase = p
    for (const cb of subs) cb(p)
  }
  const task: OpenTask = {
    get phase() {
      return phase
    },
    promise: (async () => {
      try {
        let opened: Uint8Array
        if (media.piece !== undefined) {
          const osCacheKey = mediaCacheKeyFor({
            piece: media.piece,
            ...(media.fcid !== undefined ? { fcid: media.fcid } : {}),
          })
          try {
            const source = await sealedSource(thread, media, ctrl.signal, emit)
            opened = await openMediaBytes(thread, media, source, emit, ctrl.signal)
          } catch (e) {
            if (e instanceof DOMException && e.name === 'AbortError') throw e
            // Drop cached sealed bytes so the next manual retry re-fetches cleanly,
            // and surface the actual decryption error instead of masking it behind
            // a throwaway-account StorageManager fallback.
            deleteSealed(locator)
            void osMediaCacheDelete(osCacheKey)
            const msg = e instanceof Error ? e.message : String(e)
            throw new Error(`decryption failed: ${msg}`)
          }
        } else {
          opened = await fetchClearBytes(media, ctrl.signal, emit)
        }
        // Metadata first, magic bytes second: known enum always wins; sniff
        // the decrypted plaintext only when the record mime is absent/unknown.
        const effectiveMime = resolveMime(media.mime, opened)
        setOpened(locator, opened, effectiveMime)
        return opened
      } finally {
        tasks.delete(locator)
        idle.delete(locator)
      }
    })(),
    subscribe: (cb) => {
      subs.add(cb)
      return () => {
        subs.delete(cb)
      }
    },
    cancel: () => ctrl.abort(),
  }
  tasks.set(locator, task)
  return task
}

/** Background prefetches run strictly one at a time. */
export const PREFETCH_CONCURRENCY = 1

interface IdleJob { thread: ThreadRecord; media: MediaField; locator: string; top: number }
const idleQueue: IdleJob[] = []
let idleRunning = 0

export function comparePageOrder(a: { top: number }, b: { top: number }): number {
  return a.top - b.top
}

function pumpIdle(): void {
  while (idleRunning < PREFETCH_CONCURRENCY && idleQueue.length > 0) {
    const job = idleQueue.shift() as IdleJob
    if (getOpened(job.locator) || tasks.has(job.locator)) continue
    idleRunning++
    idle.add(job.locator)
    const task = openNow(job.thread, job.media)
    task.promise.catch(() => undefined).finally(() => {
      idleRunning--
      idle.delete(job.locator)
      pumpIdle()
    })
  }
}

/**
 * Background prefetch: open when entitled, swallow failures, stay cached.
 * Jobs queue in page order (`top` = absolute Y of the tile) and run one at
 * a time, so scrolling a page loads its media top-to-bottom instead of
 * racing every file at once.
 */
export function prefetch(thread: ThreadRecord, media: MediaField, top = Number.POSITIVE_INFINITY): void {
  const locator = locatorOf(media)
  if (!locator || getOpened(locator) || tasks.has(locator)) return
  if (!canOpenNow(thread, media)) return
  if (isSealedAv(media)) return // sealed AV streams via stream-player on click, never whole-blob prefetched
  if (media.piece !== undefined && (media.size ?? 0) > PREFETCH_MAX_BYTES) return
  if (idle.has(locator) || idleQueue.some((j) => j.locator === locator)) return
  idleQueue.push({ thread, media, locator, top })
  idleQueue.sort(comparePageOrder)
  pumpIdle()
}

/** Cancel a background (idle/hover) open; explicit opens are left alone. */
export function cancelIdle(media: MediaField): void {
  const locator = locatorOf(media)
  const qi = idleQueue.findIndex((j) => j.locator === locator)
  if (qi >= 0) idleQueue.splice(qi, 1)
  if (!idle.has(locator)) return
  tasks.get(locator)?.cancel()
}
