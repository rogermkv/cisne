// Carteirinha física do clube: número impresso no formato 006206.02 (matrícula . sequência na família).
// Guardamos só os dígitos, para que o que o leitor de código de barras digitar e o que a secretaria
// digitar com ou sem ponto caiam no mesmo valor.
export function normalizeCardCode(value: unknown): string | null {
  const digits = String(value ?? '').replace(/\D/g, '')
  return digits.length >= 3 && digits.length <= 20 ? digits : null
}

// Código de barras (ITF): só dígitos, 6 a 20.
export function normalizeCardBarcode(value: unknown): string | null {
  const digits = String(value ?? '').replace(/\D/g, '')
  return digits.length >= 6 && digits.length <= 20 ? digits : null
}

export function formatCardCode(digits: string | null | undefined): string {
  if (!digits) return ''
  return digits.length === 8 ? `${digits.slice(0, 6)}.${digits.slice(6)}` : digits
}
