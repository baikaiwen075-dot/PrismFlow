import jsQR from 'jsqr'

export type ScreenScanResult =
  | { status: 'decoded'; data: string }
  | { status: 'not_found' }
  | { status: 'cancelled' }
  | { status: 'unsupported' }

function tryRegion(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
): string | null {
  const rx = Math.max(0, Math.floor(x))
  const ry = Math.max(0, Math.floor(y))
  const rw = Math.floor(Math.min(w, ctx.canvas.width - rx))
  const rh = Math.floor(Math.min(h, ctx.canvas.height - ry))
  if (rw < 32 || rh < 32) return null
  const imageData = ctx.getImageData(rx, ry, rw, rh)
  const hit = jsQR(imageData.data, rw, rh, { inversionAttempts: 'attemptBoth' })
  return hit?.data?.trim() || null
}

/**
 * Multi-pass QR decoder designed for both cropped images and full high-DPI desktop screenshots.
 * Pass 1: full image (downscaled if huge); Pass 2: original resolution; Pass 3: overlapping 2x2 & 3x3 tiles.
 */
export function decodeQrFromCanvas(canvas: HTMLCanvasElement): string | null {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx || canvas.width < 16 || canvas.height < 16) return null

  const maxDim = Math.max(canvas.width, canvas.height)
  if (maxDim > 1400) {
    const scale = 1280 / maxDim
    const scaled = document.createElement('canvas')
    scaled.width = Math.max(16, Math.round(canvas.width * scale))
    scaled.height = Math.max(16, Math.round(canvas.height * scale))
    const sctx = scaled.getContext('2d', { willReadFrequently: true })
    if (sctx) {
      sctx.drawImage(canvas, 0, 0, scaled.width, scaled.height)
      const hit = tryRegion(sctx, 0, 0, scaled.width, scaled.height)
      if (hit) return hit
    }
  }

  const fullHit = tryRegion(ctx, 0, 0, canvas.width, canvas.height)
  if (fullHit) return fullHit

  // Overlapping grid search catches small QR codes placed in corners/dialogs on wide monitors.
  for (const grid of [2, 3]) {
    const stepX = canvas.width / grid
    const stepY = canvas.height / grid
    const overlapX = stepX * 0.25
    const overlapY = stepY * 0.25
    for (let row = 0; row < grid; row++) {
      for (let col = 0; col < grid; col++) {
        const hit = tryRegion(
          ctx,
          col * stepX - overlapX,
          row * stepY - overlapY,
          stepX + overlapX * 2,
          stepY + overlapY * 2,
        )
        if (hit) return hit
      }
    }
  }
  return null
}

export async function decodeQrFromImageBlob(blob: Blob): Promise<string | null> {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null

  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob)
    try {
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      ctx.drawImage(bitmap, 0, 0)
      return decodeQrFromCanvas(canvas)
    } finally {
      bitmap.close()
    }
  }

  const url = URL.createObjectURL(blob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('image_load_failed'))
      el.src = url
    })
    canvas.width = img.naturalWidth || img.width
    canvas.height = img.naturalHeight || img.height
    ctx.drawImage(img, 0, 0)
    return decodeQrFromCanvas(canvas)
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function captureAndDecodeScreenQr(): Promise<ScreenScanResult> {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    return { status: 'unsupported' }
  }

  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 2560 }, height: { ideal: 1440 } },
      audio: false,
    })
  } catch (error) {
    const name = error instanceof DOMException ? error.name : ''
    if (name === 'NotAllowedError' || name === 'AbortError') return { status: 'cancelled' }
    return { status: 'unsupported' }
  }

  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.srcObject = stream

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error('frame_timeout')), 5000)
      video.onloadeddata = () => {
        window.clearTimeout(timeout)
        resolve()
      }
      video.onerror = () => {
        window.clearTimeout(timeout)
        reject(new Error('video_error'))
      }
      void video.play().catch(() => {})
    })

    // Allow one paint frame so the capture surface has valid pixels.
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)))

    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth || 1280
    canvas.height = video.videoHeight || 720
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return { status: 'not_found' }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)

    const data = decodeQrFromCanvas(canvas)
    return data ? { status: 'decoded', data } : { status: 'not_found' }
  } catch {
    return { status: 'not_found' }
  } finally {
    for (const track of stream.getTracks()) track.stop()
    video.srcObject = null
  }
}
