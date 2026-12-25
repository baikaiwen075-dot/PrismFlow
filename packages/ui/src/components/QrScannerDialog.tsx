import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { Camera, ImageUp, Monitor, QrCode, Square } from 'lucide-react'
import { decodeQrFromCanvas, decodeQrFromImageBlob, type ScreenScanResult } from '../qr/decoder'
import { usePrism } from '../usePrism'
import { Button, Modal } from './ui'

export function QrScannerDialog({
  onDecoded,
  onClose,
  initialHint,
  captureScreenQr,
}: {
  onDecoded: (text: string) => Promise<boolean> | boolean
  onClose: () => void
  initialHint?: string
  captureScreenQr: () => Promise<ScreenScanResult>
}) {
  const { platform, t } = usePrism()
  const isAndroid = platform === 'android'
  const fileRef = useRef<HTMLInputElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const rafRef = useRef<number | null>(null)
  const cameraAttempt = useRef(0)
  const busyRef = useRef(false)

  const [scanning, setScanning] = useState(false)
  const [cameraPending, setCameraPending] = useState(false)
  const [cameraActive, setCameraActive] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [message, setMessage] = useState<string | undefined>(initialHint)
  const [isError, setIsError] = useState(Boolean(initialHint))

  const stopCamera = useCallback(() => {
    cameraAttempt.current++
    setCameraPending(false)
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop()
      streamRef.current = null
    }
    if (videoRef.current) videoRef.current.srcObject = null
    setCameraActive(false)
  }, [])

  useEffect(() => () => stopCamera(), [stopCamera])

  const handleDecodedText = useCallback(async (raw: string) => {
    stopCamera()
    if (await onDecoded(raw)) {
      onClose()
      return
    }
    setIsError(true)
    setMessage(t('qrNoValidNodes'))
  }, [onClose, onDecoded, stopCamera, t])

  const imageNotFound = t(isAndroid ? 'qrImageNotFound' : 'qrNotFound')
  const processBlob = useCallback(async (blob: Blob) => {
    if (busyRef.current) return
    busyRef.current = true
    stopCamera()
    setScanning(true)
    setIsError(false)
    setMessage(undefined)
    try {
      const data = await decodeQrFromImageBlob(blob)
      if (!data) {
        setIsError(true)
        setMessage(imageNotFound)
        return
      }
      await handleDecodedText(data)
    } catch {
      setIsError(true)
      setMessage(imageNotFound)
    } finally {
      busyRef.current = false
      setScanning(false)
    }
  }, [handleDecodedText, imageNotFound, stopCamera])

  useEffect(() => {
    if (isAndroid) return
    const onPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items
      if (!items) return
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file) {
            event.preventDefault()
            void processBlob(file)
            return
          }
        }
      }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [isAndroid, processBlob])

  async function scanScreen() {
    if (busyRef.current) return
    busyRef.current = true
    stopCamera()
    setScanning(true)
    setIsError(false)
    setMessage(undefined)
    try {
      const result = await captureScreenQr()
      if (result.status === 'decoded') {
        await handleDecodedText(result.data)
        return
      }
      if (result.status === 'cancelled') return
      setIsError(true)
      setMessage(t(result.status === 'unsupported' ? 'qrScreenUnsupported' : 'qrNotFound'))
    } catch {
      setIsError(true)
      setMessage(t('qrNotFound'))
    } finally {
      busyRef.current = false
      setScanning(false)
    }
  }

  async function startCamera() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      setIsError(true)
      setMessage(t('qrCameraUnsupported'))
      return
    }
    setIsError(false)
    setMessage(undefined)
    const attempt = ++cameraAttempt.current
    setCameraPending(true)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
        audio: false,
      })
      if (attempt !== cameraAttempt.current) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      streamRef.current = stream
      setCameraActive(true)
      const attachCamera = () => {
        if (streamRef.current !== stream) return
        const video = videoRef.current
        if (!video) {
          rafRef.current = window.requestAnimationFrame(attachCamera)
          return
        }
        video.srcObject = stream
        void video.play().catch(() => {})
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        let lastCheck = 0
        const loop = async (time: number) => {
          if (streamRef.current !== stream) return
          if (time - lastCheck > 220 && video.readyState >= 2 && video.videoWidth > 0 && ctx) {
            lastCheck = time
            canvas.width = video.videoWidth
            canvas.height = video.videoHeight
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
            const hit = await decodeQrFromCanvas(canvas, false).catch(() => null)
            if (streamRef.current !== stream) return
            if (hit) {
              await handleDecodedText(hit)
              return
            }
          }
          rafRef.current = window.requestAnimationFrame(loop)
        }
        rafRef.current = window.requestAnimationFrame(loop)
      }
      rafRef.current = window.requestAnimationFrame(attachCamera)
    } catch {
      if (attempt !== cameraAttempt.current) return
      setIsError(true)
      setMessage(t('qrCameraUnsupported'))
    } finally {
      if (attempt === cameraAttempt.current) setCameraPending(false)
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    const file = event.dataTransfer.files?.[0]
    if (file && file.type.startsWith('image/')) void processBlob(file)
  }

  return <Modal title={t('scanQr')} onClose={() => { stopCamera(); onClose() }}>
    <div className="qr-scanner">
      <div className={'qr-actions' + (isAndroid ? ' qr-actions-android' : '')}>
        {!isAndroid && <button type="button" className="qr-action-tile" disabled={scanning} onClick={() => void scanScreen()}>
          <Monitor size={20} strokeWidth={1.8} />
          <div>
            <strong>{t('scanScreenQr')}</strong>
            <span>Ctrl+S</span>
          </div>
        </button>}
        <button type="button" className="qr-action-tile" disabled={scanning} onClick={() => fileRef.current?.click()}>
          <ImageUp size={20} strokeWidth={1.8} />
          <div>
            <strong>{t('scanImageQr')}</strong>
            {!isAndroid && <span>PNG / JPG / WebP</span>}
          </div>
        </button>
        <button type="button" className="qr-action-tile" disabled={scanning || cameraPending}
          onClick={() => cameraActive ? stopCamera() : void startCamera()}>
          {cameraActive ? <Square size={18} strokeWidth={1.8} /> : <Camera size={20} strokeWidth={1.8} />}
          <div>
            <strong>{t(cameraActive ? 'stopCamera' : 'scanCameraQr')}</strong>
            {!isAndroid && <span>{t(cameraActive ? 'running' : 'cameraHint')}</span>}
          </div>
        </button>
      </div>

      <input
        ref={fileRef}
        type="file"
        hidden
        accept="image/*"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void processBlob(file)
        }}
      />

      {cameraActive ? (
        <div className="qr-camera-frame">
          <video ref={videoRef} muted playsInline autoPlay />
        </div>
      ) : isAndroid ? (
        scanning && <p role="status" className="muted">{t('qrScanning')}</p>
      ) : (
        <div
          className={'qr-dropzone' + (dragging ? ' dragging' : '')}
          onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          onClick={() => fileRef.current?.click()}
        >
          <QrCode size={28} strokeWidth={1.6} />
          <strong>{scanning ? t('qrScanning') : t('qrDropTitle')}</strong>
          <span>{t('qrDropHint')}</span>
        </div>
      )}

      {message && <p className={isError ? 'danger-text' : 'muted'} role={isError ? 'alert' : 'status'}>{message}</p>}

      <div className="form-actions">
        <Button onClick={() => { stopCamera(); onClose() }}>{t('close')}</Button>
      </div>
    </div>
  </Modal>
}
