let jsQrPromise: Promise<typeof import('jsqr')['default']> | undefined
const loadJsQr = () => (jsQrPromise ??= import('jsqr').then((m) => m.default))

export type ScreenScanResult =
  | { status: 'decoded'; data: string }
  | { status: 'not_found' }
  | { status: 'cancelled' }
  | { status: 'unsupported' }

const maxSide = 1280
type QrSource = HTMLCanvasElement | HTMLImageElement | ImageBitmap

function bounded<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(new Error('qr_timeout')), ms)
  const timedOut = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('qr_timeout')), { once: true })
  })
  return Promise.race([timedOut, work(controller.signal)]).finally(() => window.clearTimeout(timeout))
}

async function decode(source: QrSource, width: number, height: number, signal: AbortSignal, tiled = true): Promise<string | null> {
  if (signal.aborted) throw new Error('qr_timeout')
  const { BarcodeDetector } = globalThis as typeof globalThis & {
    BarcodeDetector?: new (options: { formats: string[] }) => {
      detect(source: QrSource): Promise<Array<{ rawValue: string }>>
    }
  }
  if (BarcodeDetector) {
    const hits = await bounded(600, async () => new BarcodeDetector({ formats: ['qr_code'] }).detect(source)).catch(() => [])
    const hit = hits.find(({ rawValue }) => rawValue.trim())?.rawValue.trim()
    if (hit) return hit
  }

  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx || width < 16 || height < 16) return null

  const jsQR = await loadJsQr()
  if (signal.aborted) throw new Error('qr_timeout')
  const scan = (x: number, y: number, w: number, h: number) => {
    const scale = Math.min(1, maxSide / Math.max(w, h))
    canvas.width = Math.max(1, Math.round(w * scale))
    canvas.height = Math.max(1, Math.round(h * scale))
    if (canvas.width < 32 || canvas.height < 32) return null
    ctx.drawImage(source, x, y, w, h, 0, 0, canvas.width, canvas.height)
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const hit = jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' })
    return hit?.data?.trim() || null
  }

  for (const grid of tiled ? [1, 2, 3] : [1]) {
    const stepX = width / grid
    const stepY = height / grid
    const overlap = grid === 1 ? 0 : 0.25
    for (let row = 0; row < grid; row++) {
      for (let col = 0; col < grid; col++) {
        await new Promise((resolve) => window.setTimeout(resolve, 0))
        if (signal.aborted) throw new Error('qr_timeout')
        const x = Math.max(0, (col - overlap) * stepX)
        const y = Math.max(0, (row - overlap) * stepY)
        const right = Math.min(width, (col + 1 + overlap) * stepX)
        const bottom = Math.min(height, (row + 1 + overlap) * stepY)
        const hit = scan(x, y, right - x, bottom - y)
        if (hit) return hit
      }
    }
  }
  return null
}

export function decodeQrFromCanvas(canvas: HTMLCanvasElement, tiled = true): Promise<string | null> {
  return bounded(8000, (signal) => decode(canvas, canvas.width, canvas.height, signal, tiled))
}

export function decodeQrFromDataUrl(dataUrl: string): Promise<string | null> {
  if (!dataUrl.startsWith('data:image/png;base64,')) return Promise.resolve(null)
  return bounded(8000, async (signal) => {
    const img = new Image()
    img.src = dataUrl
    await img.decode()
    return decode(img, img.naturalWidth, img.naturalHeight, signal)
  })
}

function readImage(blob: Blob, signal: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) throw new Error('qr_timeout')
    const reader = new FileReader()
    const img = new Image()
    const fail = () => {
      signal.removeEventListener('abort', abort)
      reject(new Error('image_load_failed'))
    }
    const abort = () => {
      if (reader.readyState === FileReader.LOADING) reader.abort()
      img.removeAttribute('src')
      fail()
    }
    reader.onerror = img.onerror = fail
    reader.onload = () => { img.src = String(reader.result) }
    img.onload = () => {
      signal.removeEventListener('abort', abort)
      resolve(img)
    }
    signal.addEventListener('abort', abort, { once: true })
    reader.readAsDataURL(blob)
  })
}

export function decodeQrFromImageBlob(blob: Blob): Promise<string | null> {
  return bounded(8000, async (signal) => {
    const bitmap = typeof createImageBitmap === 'function'
      ? await bounded(1200, async (bitmapSignal) => {
        const image = await createImageBitmap(blob)
        if (bitmapSignal.aborted) {
          image.close()
          throw new Error('qr_timeout')
        }
        return image
      }).catch(() => undefined)
      : undefined

    if (bitmap) {
      try { return await decode(bitmap, bitmap.width, bitmap.height, signal) }
      finally { bitmap.close() }
    }

    const img = await readImage(blob, signal)
    return decode(img, img.naturalWidth, img.naturalHeight, signal)
  })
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
  try {
    video.muted = true
    video.playsInline = true
    video.srcObject = stream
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
    await new Promise<void>((resolve, reject) => {
      const frame = window.requestAnimationFrame(() => { window.clearTimeout(timeout); resolve() })
      const timeout = window.setTimeout(() => {
        window.cancelAnimationFrame(frame)
        reject(new Error('frame_timeout'))
      }, 1500)
    })

    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth || 1280
    canvas.height = video.videoHeight || 720
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return { status: 'not_found' }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)

    const data = await decodeQrFromCanvas(canvas)
    return data ? { status: 'decoded', data } : { status: 'not_found' }
  } catch {
    return { status: 'not_found' }
  } finally {
    for (const track of stream.getTracks()) track.stop()
    video.srcObject = null
  }
}
