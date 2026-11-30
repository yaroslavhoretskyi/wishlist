const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const encoder = new TextEncoder();
const stepSeconds = 30;

export function encodeBase32(bytes) {
  let remaining = 0;
  let bits = 0;
  let encoded = "";

  for (const byte of bytes) {
    remaining = (remaining << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      encoded += alphabet[(remaining >>> bits) & 31];
    }
  }
  if (bits > 0) encoded += alphabet[(remaining << (5 - bits)) & 31];
  return encoded;
}

async function codeForStep(key, step) {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(step));
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, counter));
  const offset = digest[digest.length - 1] & 15;
  const value = new DataView(digest.buffer).getUint32(offset) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, "0");
}

export async function matchTotpStep(secret, code, now) {
  const current = Math.floor(now / stepSeconds);
  const steps = [current, current - 1, current + 1].filter((step) => step >= 0);
  const key = await crypto.subtle.importKey(
    "raw", secret, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]
  );
  const candidate = encoder.encode(code);
  const codes = await Promise.all(steps.map((step) => codeForStep(key, step)));
  const match = codes.findIndex((expected) => crypto.subtle.timingSafeEqual(encoder.encode(expected), candidate));
  return match >= 0 ? steps[match] : null;
}
