import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { Camera, ImageUp, Monitor, QrCode, Square } from 'lucide-react'
import { captureAndDecodeScreenQr, decodeQrFromCanvas, decodeQrFromImageBlob } from '../qr/decoder'
import { usePrism } from '../usePrism'
import { Button, Modal } from './ui'

export function QrScannerDialog({
  onDecoded,
  onClose,
  initialHint,
}: {
  onDecoded: (text: string) => boolean
  onClose: () => void
  initialHint?: string
}) {
  const { t } = usePrism()
  const fileRef = useRef<HTMLInputElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const rafRef = useRef<number | null>(null)

  const [scanning, setScanning] = useState(false)
  const [cameraActive, setCameraActive] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [message, setMessage] = useState<string | undefined>(initialHint)
  const [isError, setIsError] = useState(Boolean(initialHint))

  const stopCamera = useCallback(() => {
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

  const handleDecodedText = useCallback((raw: string) => {
    stopCamera()
    if (onDecoded(raw)) {
      onClose()
      return
    }
    setIsError(true)
    setMessage(t('qrNoValidNodes'))
  }, [onClose, onDecoded, stopCamera, t])

  const processBlob = useCallback(async (blob: Blob) => {
    setScanning(true)
    setIsError(false)
    setMessage(undefined)
    try {
      const data = await decodeQrFromImageBlob(blob)
      if (!data) {
        setIsError(true)
        setMessage(t('qrNotFound'))
        return
      }
      handleDecodedText(data)
    } catch {
      setIsError(true)
      setMessage(t('qrNotFound'))
    } finally {
      setScanning(false)
    }
  }, [handleDecodedText, t])

  useEffect(() => {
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
  }, [processBlob])

  async function scanScreen() {
    stopCamera()
    setScanning(true)
    setIsError(false)
    setMessage(undefined)
    const result = await captureAndDecodeScreenQr()
    setScanning(false)
    if (result.status === 'decoded') {
      handleDecodedText(result.data)
      return
    }
    if (result.status === 'cancelled') return
    setIsError(true)
    setMessage(t(result.status === 'unsupported' ? 'qrScreenUnsupported' : 'qrNotFound'))
  }

  async function startCamera() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      setIsError(true)
      setMessage(t('qrCameraUnsupported'))
      return
    }
    setIsError(false)
    setMessage(undefined)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      })
      streamRef.current = stream
      setCameraActive(true)
      window.requestAnimationFrame(() => {
        const video = videoRef.current
        if (!video) return
        video.srcObject = stream
        void video.play().catch(() => {})
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        let lastCheck = 0
        const loop = (time: number) => {
          if (!streamRef.current) return
          if (time - lastCheck > 220 && video.readyState >= 2 && video.videoWidth > 0 && ctx) {
            lastCheck = time
            canvas.width = video.videoWidth
            canvas.height = video.videoHeight
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
            const hit = decodeQrFromCanvas(canvas)
            if (hit) {
              handleDecodedText(hit)
              return
            }
          }
          rafRef.current = window.requestAnimationFrame(loop)
        }
        rafRef.current = window.requestAnimationFrame(loop)
      })
    } catch {
      setIsError(true)
      setMessage(t('qrCameraUnsupported'))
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
      <div className="qr-actions">
        <button type="button" className="qr-action-tile" disabled={scanning} onClick={() => void scanScreen()}>
          <Monitor size={20} strokeWidth={1.8} />
          <div>
            <strong>{t('scanScreenQr')}</strong>
            <span>Ctrl+S</span>
          </div>
        </button>
        <button type="button" className="qr-action-tile" disabled={scanning} onClick={() => fileRef.current?.click()}>
          <ImageUp size={20} strokeWidth={1.8} />
          <div>
            <strong>{t('scanImageQr')}</strong>
            <span>PNG / JPG / WebP</span>
          </div>
        </button>
        <button type="button" className="qr-action-tile" disabled={scanning}
          onClick={() => cameraActive ? stopCamera() : void startCamera()}>
          {cameraActive ? <Square size={18} strokeWidth={1.8} /> : <Camera size={20} strokeWidth={1.8} />}
          <div>
            <strong>{t(cameraActive ? 'stopCamera' : 'scanCameraQr')}</strong>
            <span>{t(cameraActive ? 'running' : 'cameraHint')}</span>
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
