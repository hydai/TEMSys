// Only the local experiment uses this framing. JSON permits trailing spaces,
// so neither the signed fields nor the application schema need to change.
export const requestLimit = 20_000_000
export const responseLimit = 40_000_000
const step = 4096

export function paddedLength(length: number, limit: number) {
  if (length > limit) throw Error('超過實驗容量')
  return Math.min(limit, Math.max(1, Math.ceil(length / step)) * step)
}

export function padJson(bytes: Uint8Array, limit: number) {
  const out = new Uint8Array(paddedLength(bytes.length, limit))
  out.set(bytes)
  out.fill(0x20, bytes.length)
  return out
}

// The service serializes compact JSON. Strip only the outer ASCII spaces.
// The launcher never retries a misconfigured endpoint without padding.
export function unpadResponse(bytes: Buffer) {
  let end = bytes.length
  while (end && bytes[end - 1] === 0x20) end--
  if (!end || bytes.length !== paddedLength(end, responseLimit)) throw Error('轉送回應長度不符')
  return bytes.subarray(0, end)
}
