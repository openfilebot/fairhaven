'use client'

/**
 * Media prefetch + open pipeline. Near-viewport (or hovered) media is
 * fetched and pre-opened in the background so entitled views render the real
 * thing straight away; results land in the open cache (`lib/open-cache`).
 * Explicit clicks reuse the same task machinery with progress + cancel.
 */

import { openAny, resolveMime, type MediaField, type ThreadRecord } from '@fairhaven/board-core'
import { hasUnlocked, parseGateJson } from './aol'
import { fetchResumable } from './retrieve'
import { fetchSealedBytes as fetchSealed } from './sealed-fetch'
import { resolveFblSealedBytes } from './fbl'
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

async function openMediaBytes(thread: ThreadRecord, media: MediaField, stored: Uint8Array, onPhase: (p: Phase) => void, signal: AbortSignal): Promise<Uint8Array> {
  if (media.piece === undefined) return stored
  const gateJson = thread.payload?.gate
  if (!gateJson) throw new Error('sealed media without a gate')
  // Text and media share one AES key per post: unwrap via the post's gate
  // record, then open the framed media bytes with progress.
  const { aesKeyForGate } = await import('./aol')
  onPhase({ s: 'opening', chunk: 0, chunks: 0 })
  const aesKey = await aesKeyForGate(gateJson)
  if (signal.aborted) throw new DOMException('Open cancelled', 'AbortError')
  try {
    return await openAny(stored, aesKey, (p) => onPhase({ s: 'opening', chunk: p.chunk, chunks: p.chunks }), signal)
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    throw new Error(`opening failed: ${describeError(e)}`)
  }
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
        const osCacheKey = mediaCacheKeyFor({
          ...(media.piece !== undefined ? { piece: media.piece } : {}),
          ...(media.fcid !== undefined ? { fcid: media.fcid } : {}),
        })
        let stored = media.piece !== undefined ? getSealed(locator) : undefined
        if (!stored && osCacheKey) {
          const fromOs = await osMediaCacheGet(osCacheKey)
          if (fromOs) {
            stored = fromOs
            if (media.piece !== undefined) setSealed(locator, stored)
          }
        }
        if (!stored) {
          if (media.piece !== undefined && media.fcid !== undefined) {
            // FBL large file: manifest piece + root fcid. Null means legacy
            // single-piece sealed bytes.
            const gateChain = thread.payload?.gate ? parseGateJson(thread.payload.gate)?.gate.chain : undefined
            stored = (await resolveFblSealedBytes(media.piece, media.fcid, (piece) =>
              fetchSealed({
                piece,
                owner: thread.owner,
                ...(gateChain ? { gateChain } : {}),
                source: 'fairhaven-web',
                withCdn: env.synapseEnableCdn,
                signal: ctrl.signal,
                onProgress: (received, total) => emit({ s: 'fetching', received, total: media.size ?? total }),
              }))) ?? (await fetchSealedBytes(media, thread, ctrl.signal, emit))
          } else if (media.piece !== undefined) {
            stored = await fetchSealedBytes(media, thread, ctrl.signal, emit)
          } else {
            stored = await fetchClearBytes(media, ctrl.signal, emit)
          }
          if (media.piece !== undefined) setSealed(locator, stored)
          void osMediaCachePut(osCacheKey, stored, { encrypted: media.piece !== undefined })
        } else {
          emit({ s: 'fetching', received: stored.length, total: stored.length })
        }
        let opened: Uint8Array
        try {
          opened = await openMediaBytes(thread, media, stored, emit, ctrl.signal)
        } catch (e) {
          if (e instanceof DOMException && e.name === 'AbortError') throw e
          // Drop cached sealed bytes so the next manual retry re-fetches cleanly,
          // and surface the actual decryption error instead of masking it behind
          // a throwaway-account StorageManager fallback.
          if (media.piece !== undefined) {
            deleteSealed(locator)
            void osMediaCacheDelete(osCacheKey)
          }
          const msg = e instanceof Error ? e.message : String(e)
          throw new Error(`decryption failed: ${msg}`)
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
