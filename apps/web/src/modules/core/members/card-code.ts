// Mesmo formato da API (apps/api/src/modules/core/access/card-code.ts): 00620602 -> 006206.02
export function formatCardCode(digits: string | null | undefined): string {
  if (!digits) return ''
  return digits.length === 8 ? `${digits.slice(0, 6)}.${digits.slice(6)}` : digits
}
