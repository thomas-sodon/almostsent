// Encryption for stored keys and addresses, signed cookies and random ids, on Web Crypto.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(new ArrayBuffer(b.length));
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

function fromB64(s: string): Uint8Array<ArrayBuffer> {
  return fromB64url(s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
}

export function randomId(bytes = 16): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function aesKey(keyB64: string): Promise<CryptoKey> {
  const raw = fromB64(keyB64);
  if (raw.length !== 32) throw new Error("TOKEN_KEY must be 32 bytes, base64-encoded");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encrypt(keyB64: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(keyB64), enc.encode(plaintext));
  return `${b64url(iv)}.${b64url(new Uint8Array(ct))}`;
}

export async function decrypt(keyB64: string, sealed: string): Promise<string> {
  const [iv, ct] = sealed.split(".");
  if (!iv || !ct) throw new Error("bad ciphertext");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64url(iv) },
    await aesKey(keyB64),
    fromB64url(ct),
  );
  return dec.decode(pt);
}

async function hmacKey(secretB64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", fromB64(secretB64), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

/** value.expiry.signature, for cookies. */
export async function sign(secretB64: string, value: string, ttlSeconds: number, nowMs: number): Promise<string> {
  const body = `${b64url(enc.encode(value))}.${Math.floor(nowMs / 1000) + ttlSeconds}`;
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secretB64), enc.encode(body));
  return `${body}.${b64url(new Uint8Array(sig))}`;
}

export async function unsign(secretB64: string, token: string | undefined, nowMs: number): Promise<string | null> {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [value, expiry, sig] = parts as [string, string, string];
  let ok = false;
  try {
    ok = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secretB64),
      fromB64url(sig),
      enc.encode(`${value}.${expiry}`),
    );
  } catch {
    return null;
  }
  if (!ok || Number(expiry) * 1000 < nowMs) return null;
  return dec.decode(fromB64url(value));
}
