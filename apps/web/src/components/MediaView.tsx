'use client'

import { useEffect, useRef, useState } from 'react'
import { createStreamingPlayback, type MediaElementLike, type StreamingPlayback } from 'haven-aol/stream-player'
import { ENUM_TO_MIME, type MediaField, type ThreadRecord } from '@fairhaven/board-core'
import { blurhashDataUrl, formatBytes, mimeKind, mimeKindForLabel, mimeLabel } from '@/lib/media'
import { parseGateJson } from '@/lib/aol'
import { env } from '@/lib/env'
import { useSession } from '@/store/session'
import { FrostCaptionLine, useFrostAction } from './FrostCaption'
import { Lock } from './Icons'
import { ComicReader } from './ComicReader'
import { getOpened } from '@/lib/open-cache'
import { canOpenNow, describeError, inFlight, isSealedAv, openNow, openSealedMedia, type Phase } from '@/lib/prefetch'
import { usePrefetchMedia } from '@/hooks/usePrefetch'

/**
 * Media on a thread.
 *
 * Holder who can open it:   prefetched + pre-opened in the background (see
 *                           lib/prefetch). Renders a real thumbnail / ready
 *                           player straight away; one click expands.
 * Holder, not yet opened:   click fetches + opens with a text progress line:
 *                             fetching · 3.5 of 8.4 MB · cancel
 *                             opening · 4 of 9 · cancel
 * Not entitled:             frosted tile with a caption saying what to do.
 *
 * Numbers are exact; nothing is invented; the only motion is frost shimmer.
 */
type State = { s: 'idle' } | { s: 'busy'; phase: Phase } | { s: 'open'; url: string; bytes: Uint8Array; mime?: string } | { s: 'error'; msg: string }

/**
 * Sealed video/audio: true streaming through the shared
 * `haven-aol/stream-player` (MSE + seek restart) over `openSealedMedia`.
 * The KEK never reaches this component; playback receives an already-open
 * SealedObject. Where MSE is unavailable the shared player hands back a
 * whole-file Blob URL on the same decrypt path.
 */
function StreamingAv({ thread, media, kind, label, onClose }: { thread: ThreadRecord; media: MediaField; kind: 'video' | 'audio'; label: string; onClose: () => void }) {
  const [url, setUrl] = useState<string | null>(null)
  const [phase, setPhase] = useState<Phase>({ s: 'fetching', received: 0 })
  const [error, setError] = useState<string | null>(null)
  const playbackRef = useRef<StreamingPlayback | null>(null)
  const elRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null)
  const bindEl = (el: HTMLVideoElement | HTMLAudioElement | null) => {
    elRef.current = el
    if (el) playbackRef.current?.bindMedia(el as unknown as MediaElementLike)
  }
  useEffect(() => {
    const ctrl = new AbortController()
    let playback: StreamingPlayback | null = null
    let cancelled = false
    ;(async () => {
      try {
        const sealed = await openSealedMedia(thread, media, ctrl.signal, (p) => { if (!cancelled) setPhase(p) })
        if (cancelled) return
        playback = createStreamingPlayback(sealed, {
          mimeType: mimeLabel(media.mime),
          signal: ctrl.signal,
          onProgress: (received, total) => { if (!cancelled) setPhase({ s: 'fetching', received, total }) },
          onUrl: (u) => { if (!cancelled) setUrl(u) },
          onError: (e) => { if (!cancelled) setError(e.message) },
        })
        playbackRef.current = playback
        if (elRef.current) playback.bindMedia(elRef.current as unknown as MediaElementLike)
        if (playback.url) setUrl(playback.url)
        await playback.done
      } catch (e) {
        if (!cancelled && !(e instanceof DOMException && e.name === 'AbortError')) setError(describeError(e))
      }
    })()
    return () => {
      cancelled = true
      ctrl.abort()
      playback?.stop()
      playbackRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <div className="media-open">
      <div className="file-info">{label} · <a href="#" onClick={(e) => { e.preventDefault(); onClose() }}>close</a></div>
      {error ? (
        <span className="error">{error}</span>
      ) : url ? (
        kind === 'video' ? (
          <video ref={bindEl} src={url} controls autoPlay preload="auto" />
        ) : (
          <audio ref={bindEl} src={url} controls autoPlay />
        )
      ) : (
        <span>streaming · {phase.s === 'fetching' ? `${formatBytes(phase.received)}${phase.total ? ` of ${formatBytes(phase.total)}` : ''}` : `opening · ${phase.chunk} of ${phase.chunks}`}</span>
      )}
    </div>
  )
}

export function MediaView({ thread, media, compact }: { thread: ThreadRecord; media: MediaField; compact?: boolean }) {
  const version = useSession((s) => s.unlockVersion)
  const locator = media.piece ?? media.fcid ?? ''
  const sealed = media.piece !== undefined
  const kind = mimeKind(media.mime)
  const gate = thread.payload?.gate ? parseGateJson(thread.payload.gate) : undefined
  const foreign = sealed && gate && gate.version !== 3
  const entitled = canOpenNow(thread, media)
  const { ref, onMouseEnter, onMouseLeave } = usePrefetchMedia(thread, media)

  const cached = getOpened(locator)
  const [st, setSt] = useState<State>(() => (cached ? { s: 'open', url: cached.url, bytes: cached.bytes, ...(cached.mime ? { mime: cached.mime } : {}) } : { s: 'idle' }))
  const [expanded, setExpanded] = useState(false)
  const [streaming, setStreaming] = useState(false)
  const streamingAv = isSealedAv(media) && entitled && !foreign
  const [cancel, setCancel] = useState<(() => void) | null>(null)
  // Closing an expanded view returns focus to its trigger (the collapsed
  // branch remounts a fresh node, so re-query by data attribute after tick).
  const closeExpanded = () => {
    setExpanded(false)
    requestAnimationFrame(() => {
      ref.current?.querySelector<HTMLElement>('[data-media-trigger]')?.focus({ preventScroll: true })
    })
  }

  // Pick up background prefetch results and in-flight prefetches as they land.
  useEffect(() => {
    if (st.s === 'open') return
    const c = getOpened(locator)
    if (c) {
      setSt({ s: 'open', url: c.url, bytes: c.bytes, ...(c.mime ? { mime: c.mime } : {}) })
      return
    }
    const live = inFlight(media)
    if (live && st.s === 'idle') attach()
    const id = setInterval(() => {
      const c2 = getOpened(locator)
      if (c2) setSt({ s: 'open', url: c2.url, bytes: c2.bytes, ...(c2.mime ? { mime: c2.mime } : {}) })
    }, 800)
    return () => clearInterval(id)
  }, [locator, version, st.s])

  const attach = () => {
    const task = openNow(thread, media)
    setSt({ s: 'busy', phase: task.phase })
    const off = task.subscribe((p) => setSt({ s: 'busy', phase: p }))
    setCancel(() => () => task.cancel())
    task.promise
      .then((bytes) => {
        const c = getOpened(locator)
        setSt({ s: 'open', url: c?.url ?? URL.createObjectURL(new Blob([bytes as BlobPart])), bytes, ...(c?.mime ? { mime: c.mime } : {}) })
      })
      .catch((e) => {
        if (e instanceof DOMException && e.name === 'AbortError') setSt({ s: 'idle' })
        else setSt({ s: 'error', msg: e instanceof Error ? e.message : String(e) })
      })
      .finally(() => {
        off()
        setCancel(null)
      })
  }

  const open = () => {
    if (streamingAv) {
      setStreaming((s) => !s)
      return
    }
    if (st.s === 'open') {
      setExpanded((e) => !e)
      return
    }
    if (!entitled || st.s === 'busy') return
    attach()
  }

  const effectiveKind = st.s === 'open' && !ENUM_TO_MIME[media.mime] && st.mime ? mimeKindForLabel(st.mime) : kind
  const label = [st.s === 'open' && !ENUM_TO_MIME[media.mime] && st.mime ? st.mime : mimeLabel(media.mime), media.size ? formatBytes(media.size) : '', media.name ?? ''].filter(Boolean).join(' · ')
  const hint = media.hint ? blurhashDataUrl(media.hint) : undefined
  const busy = st.s === 'busy'
  const frostState = foreign ? 'foreign' : st.s === 'error' ? 'failed' : busy ? 'unlocking' : 'locked'
  const action = useFrostAction(thread.gate, frostState, foreign ? `v${gate?.version}` : st.s === 'error' ? st.msg : undefined, env.havenDappUrl ? `${env.havenDappUrl}/watch?v=${encodeURIComponent(thread.key)}` : undefined)
  const locked = !entitled && !foreign

  const progress =
    st.s === 'busy' && st.phase.s === 'fetching' ? (
      <span>
        {' '}
        · fetching · {st.phase.total ? `${formatBytes(st.phase.received)} of ${formatBytes(st.phase.total)}` : formatBytes(st.phase.received)}
        {cancel && (
          <>
            {' '}
            ·{' '}
            <a href="#" onClick={(e) => (e.preventDefault(), cancel())}>
              cancel
            </a>
          </>
        )}
      </span>
    ) : st.s === 'busy' && st.phase.s === 'opening' ? (
      <span>
        {' '}
        · opening · {st.phase.chunk} of {st.phase.chunks}
        {cancel && (
          <>
            {' '}
            ·{' '}
            <a href="#" onClick={(e) => (e.preventDefault(), cancel())}>
              cancel
            </a>
          </>
        )}
      </span>
    ) : st.s === 'error' ? (
      <span className="error">
        {' '}
        · {st.msg} ·{' '}
        <a href="#" onClick={(e) => (e.preventDefault(), attach())}>
          retry
        </a>
      </span>
    ) : null

  if (streamingAv && streaming) {
    return (
      <div ref={ref}>
        <StreamingAv thread={thread} media={media} kind={kind as 'video' | 'audio'} label={label} onClose={() => setStreaming(false)} />
      </div>
    )
  }

  // ── Opened: inline preview (thumbnail / ready player), click to expand ──
  if (st.s === 'open') {
    if (expanded) {
      if (effectiveKind === 'comic') {
        return (
          <div className="media-open" ref={ref}>
            <div className="file-info">
              {label} · <a href={st.url} download={media.name ?? 'comic.cbz'}>download</a>
            </div>
            <ComicReader bytes={st.bytes} threadKey={thread.key} {...(media.name ? { name: media.name } : {})} onClose={closeExpanded} />
          </div>
        )
      }
      return (
        <div className="media-open" ref={ref}>
          <div className="file-info">
            {label} ·{' '}
            <a href="#" onClick={(e) => (e.preventDefault(), closeExpanded())}>
              close
            </a>{' '}
            · <a href={st.url} download={media.name ?? 'file'}>download</a>
          </div>
          {effectiveKind === 'image' && <img src={st.url} alt={media.name ?? 'shared picture'} onClick={() => setExpanded(false)} />}
          {effectiveKind === 'video' && <video src={st.url} controls autoPlay preload="auto" />}
          {effectiveKind === 'audio' && <audio src={st.url} controls autoPlay />}
          {effectiveKind === 'pdf' && <iframe src={st.url} title={media.name ?? 'pdf'} />}
          {effectiveKind === 'text' && <pre>{new TextDecoder().decode(st.bytes)}</pre>}
          {effectiveKind === 'comic-rar' && (
            <div className="muted">
              CBR (RAR) archives are not read in the browser. <a href={st.url} download={media.name ?? 'comic.cbr'}>Download</a> and convert to CBZ to read inline.
            </div>
          )}
          {effectiveKind === 'file' && <a href={st.url} download={media.name ?? 'file'}>Download {media.name ?? 'file'}</a>}
        </div>
      )
    }
    // Collapsed but ready: the real thing, small. No extra click to load anything.
    return (
      <div ref={ref}>
        <div className="file-info">
          File: {label} ·{' '}
          <a href="#" data-media-trigger="true" onClick={(e) => (e.preventDefault(), setExpanded(true))}>
            {effectiveKind === 'image' ? 'expand' : effectiveKind === 'video' || effectiveKind === 'audio' ? 'fullsize' : 'open'}
          </a>{' '}
          · <a href={st.url} download={media.name ?? 'file'}>download</a>
        </div>
        <div className={compact ? undefined : 'file'}>
          {effectiveKind === 'image' && <img className="thumb" src={st.url} alt={media.name ?? 'shared picture'} loading="lazy" decoding="async" onClick={() => setExpanded(true)} />}
          {effectiveKind === 'video' && <video className="thumb" src={st.url} controls preload="metadata" />}
          {effectiveKind === 'audio' && <audio src={st.url} controls preload="metadata" />}
          {(effectiveKind === 'pdf' || effectiveKind === 'text' || effectiveKind === 'comic' || effectiveKind === 'comic-rar' || effectiveKind === 'file') && (
            <div className="tile ready" tabIndex={0} data-media-trigger="true" onClick={() => setExpanded(true)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setExpanded(true) } }} role="button" title="Open">
              {hint ? <img src={hint} alt="" style={{ filter: 'none', transform: 'none' }} /> : <span>{mimeLabel(media.mime) || 'file'} · ready</span>}
            </div>
          )}
        </div>
      </div>
    )
  }

  // ── Not opened yet: tile (frosted if not entitled) ─────────────────────
  const tile = (
    <div
      className={`tile${locked || busy ? ' frost' : ''}${busy ? ' shimmer' : ''}`}
      tabIndex={busy ? -1 : 0}
      onKeyDown={(e) => { if (!busy && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); if (locked) action.run(); else open() } }}
      onClick={locked ? action.run : busy ? undefined : open}
      style={{ cursor: busy ? 'default' : 'pointer' }}
      title={locked ? action.label : busy ? 'Loading' : 'Open'}
      role="button"
    >
      {hint ? <img src={hint} alt="" /> : <span>{mimeLabel(media.mime) || 'file'}</span>}
      {locked && <span className="lock"><Lock /></span>}
      {foreign && <span className="lock">↗</span>}
    </div>
  )

  return (
    <div ref={ref} onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}>
      <div className="file-info">
        File: {label}
        {progress}
      </div>
      <div className={compact ? undefined : 'file'}>
        {tile}
        {(locked || foreign) && <FrostCaptionLine action={action} />}
      </div>
      {ENUM_TO_MIME[media.mime] === undefined && media.mime !== 0 && <div className="file-info">unknown type {media.mime}</div>}
    </div>
  )
}
