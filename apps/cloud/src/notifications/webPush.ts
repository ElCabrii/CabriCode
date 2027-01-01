// oxlint-disable effecttsgo/node-builtin-import -- RFC 8291 needs ECDH, HKDF and AES-GCM on raw bytes.
import * as NodeCrypto from "node:crypto";

import { SignJWT } from "jose";

/** What a push service takes at least, minus what encrypting adds. */
const MAX_PLAINTEXT_BYTES = 3_993;

export interface WebPushKeys {
  readonly p256dh: string;
  readonly auth: string;
}

const hkdf = (secret: Buffer, salt: Buffer, info: Buffer, length: number) =>
  Buffer.from(NodeCrypto.hkdfSync("sha256", secret, salt, info, length));

/**
 * RFC 8291 in one `aes128gcm` record. Throws when the browser's key is no point of the curve. Only
 * the test vector gives `salt` and `privateKey`: each message needs new ones.
 */
export const encryptWebPush = (
  plaintext: Buffer,
  keys: WebPushKeys,
  salt: Buffer = NodeCrypto.randomBytes(16),
  privateKey?: Buffer,
): Buffer => {
  if (plaintext.length > MAX_PLAINTEXT_BYTES) throw new Error("The message is too long to push");
  const receiver = Buffer.from(keys.p256dh, "base64url");
  const sender = NodeCrypto.createECDH("prime256v1");
  if (privateKey) sender.setPrivateKey(privateKey);
  else sender.generateKeys();
  const senderPublic = sender.getPublicKey();
  const secret = hkdf(
    sender.computeSecret(receiver),
    Buffer.from(keys.auth, "base64url"),
    Buffer.concat([Buffer.from("WebPush: info\0"), receiver, senderPublic]),
    32,
  );
  const key = hkdf(secret, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(secret, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = NodeCrypto.createCipheriv("aes-128-gcm", key, nonce);
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4_096);
  return Buffer.concat([
    salt,
    recordSize,
    Buffer.from([senderPublic.length]),
    senderPublic,
    cipher.update(plaintext),
    // Ends the last record.
    cipher.update(Buffer.from([2])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
};

export const generateVapidKeys = () => {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const { x, y } = publicKey.export({ format: "jwk" });
  return {
    publicKey: Buffer.concat([
      Buffer.from([4]),
      Buffer.from(x!, "base64url"),
      Buffer.from(y!, "base64url"),
    ]).toString("base64url"),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
};

/** RFC 8292. Tells the push service who sends, and is of use at that service alone. */
export const signVapid = async (input: {
  readonly endpoint: string;
  readonly contact: string;
  readonly publicKey: string;
  readonly privateKeyPem: string;
  readonly nowSeconds: number;
}) => {
  const token = await new SignJWT({
    aud: new URL(input.endpoint).origin,
    exp: input.nowSeconds + 12 * 60 * 60,
    sub: input.contact,
  })
    .setProtectedHeader({ alg: "ES256", typ: "JWT" })
    .sign(NodeCrypto.createPrivateKey(input.privateKeyPem));
  return `vapid t=${token}, k=${input.publicKey}`;
};
