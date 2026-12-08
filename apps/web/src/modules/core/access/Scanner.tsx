import { useEffect, useRef, useState } from 'react'
import { BrowserMultiFormatReader, type IScannerControls } from '@zxing/browser'
import { BarcodeFormat, DecodeHintType } from '@zxing/library'

/** Câmera traseira: lê o código de barras da carteirinha física e o QR do app do sócio. Exige HTTPS. */
export function Scanner({ onResult, onClose }: { onResult: (text: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setError('O navegador só libera a câmera em endereço https://. Use o leitor USB ou digite o número.')
      return
    }
    const hints = new Map()
    // Carteirinha física do clube: Intercalado 2 de 5 (ITF) com 12 dígitos (medido nas carteirinhas reais em 07/12/2026).
    // Só ITF e QR: outros formatos e comprimentos curtos geravam leituras falsas.
    hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE, BarcodeFormat.ITF])
    hints.set(DecodeHintType.ALLOWED_LENGTHS, Int32Array.from([10, 12, 14]))
    hints.set(DecodeHintType.TRY_HARDER, true)
    const reader = new BrowserMultiFormatReader(hints, { delayBetweenScanAttempts: 120 })
    let controls: IScannerControls | undefined
    let done = false
    let last = ''
    reader.decodeFromConstraints({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } }, video.current!, (result, _error, current) => {
      controls = current
      if (!result || done) return
      const text = result.getText().trim()
      if (text.length < 3) return
      // código de barras só vale quando a mesma leitura se repete (evita leitura parcial/errada); o QR já tem verificação própria
      if (result.getBarcodeFormat() !== BarcodeFormat.QR_CODE && text !== last) { last = text; return }
      done = true
      navigator.vibrate?.(80)
      current.stop()
      onResult(text)
    }).then(current => { controls = current; if (done) current.stop() })
      .catch((e: Error) => setError(e.name === 'NotAllowedError' ? 'Permissão da câmera negada. Libere a câmera para este site nas configurações do navegador.' : `Não foi possível abrir a câmera (${e.message}).`))
    return () => { done = true; controls?.stop() }
  }, [onResult])
  return <div className="gate-scanner" role="dialog" aria-label="Ler carteirinha pela câmera"><div className="gate-scanner__box"><div className="gate-scanner__view"><video ref={video} playsInline muted /><div className="gate-scanner__line" /></div><p>Aponte para o código de barras da carteirinha ou para o QR no celular do sócio.</p>{error && <p className="gate-scanner__error" role="alert">{error}</p>}<button type="button" onClick={onClose}>Fechar</button></div></div>
}
