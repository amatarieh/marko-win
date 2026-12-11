// Minimal Web Push with VAPID for the alerts service. It uses Node built-ins
// only: ECDH P-256, HKDF-SHA256, AES-128-GCM and an ES256 JWT.

import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

function b64url(value) {
  return Buffer.from(value).toString("base64url");
}

function fromB64url(value) {
  return Buffer.from(String(value || ""), "base64url");
}

function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

function hkdfExpand(prk, info, length) {
  let previous = Buffer.alloc(0);
  let output = Buffer.alloc(0);
  for (let counter = 1; output.length < length; counter += 1) {
    previous = hmac(prk, Buffer.concat([previous, info, Buffer.from([counter])]));
    output = Buffer.concat([output, previous]);
  }
  return output.subarray(0, length);
}

function rawPublicKey(publicKey) {
  const jwk = publicKey.export({ format: "jwk" });
  return Buffer.concat([Buffer.from([4]), fromB64url(jwk.x), fromB64url(jwk.y)]);
}

export function loadVapid(file) {
  if (existsSync(file)) {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data.privateKey && data.publicKey) return data;
  }
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const data = {
    publicKey: b64url(rawPublicKey(pair.publicKey)),
    privateKey: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  return data;
}

function vapidAuthorization(endpoint, keys, now = Date.now()) {
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = b64url(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 60 * 60,
    sub: "https://alerts.marko.win/",
  }));
  const unsigned = `${header}.${payload}`;
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: createPrivateKey(keys.privateKey),
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${unsigned}.${b64url(signature)}, k=${keys.publicKey}`;
}

export function encryptPayload(subscription, payload) {
  const uaPublic = fromB64url(subscription.keys && subscription.keys.p256dh);
  const auth = fromB64url(subscription.keys && subscription.keys.auth);
  if (uaPublic.length !== 65 || auth.length !== 16) throw new Error("bad subscription keys");
  const ephemeral = createECDH("prime256v1");
  ephemeral.generateKeys();
  const asPublic = ephemeral.getPublicKey();
  const shared = ephemeral.computeSecret(uaPublic);
  const prk = hmac(auth, shared);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hkdfExpand(prk, keyInfo, 32);
  const salt = randomBytes(16);
  const prk2 = hmac(salt, ikm);
  const cek = hkdfExpand(prk2, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdfExpand(prk2, Buffer.from("Content-Encoding: nonce\0"), 12);
  const plaintext = Buffer.concat([Buffer.from(JSON.stringify(payload)), Buffer.from([2])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(16 + 4 + 1 + 65);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = 65;
  asPublic.copy(header, 21);
  return Buffer.concat([header, ciphertext]);
}

export async function sendPush(subscription, payload, keys, { timeoutMs = 10000 } = {}) {
  if (!subscription || !subscription.endpoint) throw new Error("missing endpoint");
  const endpoint = new URL(subscription.endpoint);
  if (endpoint.protocol !== "https:") throw new Error("push endpoint must use https");
  const body = encryptPayload(subscription, payload);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: vapidAuthorization(endpoint.href, keys),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: "normal",
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 404 || response.status === 410) return { removed: true, status: response.status };
  if (!response.ok) throw new Error(`push answered ${response.status}`);
  return { removed: false, status: response.status };
}

export async function sendPushAll(subscriptions, payload, keys, options = {}) {
  let delivered = 0;
  let removed = 0;
  const failures = [];
  for (const subscription of subscriptions) {
    try {
      const result = await sendPush(subscription, payload, keys, options);
      if (result.removed) removed += 1;
      else delivered += 1;
    } catch {
      failures.push(1);
    }
  }
  return { delivered, removed, failures: failures.length };
}
