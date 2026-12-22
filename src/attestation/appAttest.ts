import { X509Certificate, createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";

/**
 * iPhone: Apple App Attest, checked here without a call to Apple. attestation = Apple vouches for a new key of our app
 * (moved here from draft #303, src/auth/deviceCheck.ts, so both jobs use one checker); assertion = a later signature with
 * that key. Whether the key is known, and whether its counter went up, is for the caller, who keeps the keys.
 */
type Refused = { ok: false; why: string };
export type AppAttestVerifier = {
  attestation(input: { token: string; keyId: string; binding: Buffer }): Promise<{ ok: true; publicKey: string } | Refused>;
  assertion(input: { token: string; publicKey: string; binding: Buffer }): Promise<{ ok: true; counter: number } | Refused>;
};

type Cbor = number | string | Buffer | boolean | null | Cbor[] | Map<Cbor, Cbor>;

/** A small CBOR reader (RFC 8949: the major types App Attest uses; no tags, no floats, no indefinite lengths). */
export function decodeCbor(data: Buffer): Cbor {
  let pos = 0;
  const need = (n: number) => {
    if (pos + n > data.length) throw new Error("cbor: short");
  };
  const length = (info: number): number => {
    if (info < 24) return info;
    const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : 0;
    if (size === 0) throw new Error("cbor: length");
    need(size);
    const v = data.readUIntBE(pos, size);
    pos += size;
    return v;
  };
  const item = (depth: number): Cbor => {
    if (depth > 16) throw new Error("cbor: deep");
    need(1);
    const head = data[pos++]!;
    const major = head >> 5;
    const info = head & 31;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      throw new Error("cbor: simple");
    }
    const n = length(info);
    switch (major) {
      case 0:
        return n;
      case 1:
        return -1 - n;
      case 2:
        need(n);
        return data.subarray(pos, (pos += n));
      case 3:
        need(n);
        return data.subarray(pos, (pos += n)).toString("utf8");
      case 4: {
        const out: Cbor[] = [];
        for (let k = 0; k < n; k++) out.push(item(depth + 1));
        return out;
      }
      case 5: {
        const out = new Map<Cbor, Cbor>();
        for (let k = 0; k < n; k++) {
          const key = item(depth + 1);
          out.set(key, item(depth + 1));
        }
        return out;
      }
      default:
        throw new Error("cbor: type");
    }
  };
  const value = item(0);
  if (pos !== data.length) throw new Error("cbor: trailing");
  return value;
}

const APP_ATTEST_OID = Buffer.from("06092a864886f763640802", "hex"); // OID 1.2.840.113635.100.8.2
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);
const sha256 = (...parts: Buffer[]) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

/** The 32-byte nonce in the leaf's App Attest extension (SEQUENCE { [1] { OCTET STRING nonce } }). */
function nonceOf(leaf: X509Certificate): Buffer | undefined {
  const raw = leaf.raw;
  const at = raw.indexOf(APP_ATTEST_OID);
  if (at < 0) return undefined;
  // After the OID: OCTET STRING (04 len) wrapping 30 24 a1 22 04 20 <32 bytes>.
  const tail = raw.subarray(at + APP_ATTEST_OID.length, at + APP_ATTEST_OID.length + 64);
  const marker = tail.indexOf(Buffer.from("a1220420", "hex"));
  if (marker < 0 || marker + 4 + 32 > tail.length) return undefined;
  return tail.subarray(marker + 4, marker + 36);
}

/** The leaf's EC public key as the uncompressed point (04 || X || Y), whose SHA-256 is the App Attest key id. */
function pointOf(leaf: X509Certificate): Buffer {
  const der = leaf.publicKey.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 65);
}

export function appAttestVerifier(options: { appIds: readonly string[]; rootPem: string; production: boolean; clock?: () => Date }): AppAttestVerifier {
  const root = new X509Certificate(options.rootPem);
  const rpHashes = options.appIds.map((id) => sha256(Buffer.from(id, "utf8")));
  const aaguids = [Buffer.from("appattest\0\0\0\0\0\0\0", "latin1"), ...(options.production ? [] : ["appattestdevelop", "appattestsandbox"].map((mark) => Buffer.from(mark, "latin1")))];
  return {
    async attestation({ token, keyId, binding }) {
      const kid = Buffer.from(keyId, "base64");
      if (kid.length !== 32) return { ok: false, why: "key_id" };
      let att: Cbor;
      try {
        att = decodeCbor(Buffer.from(token, "base64"));
      } catch {
        return { ok: false, why: "shape" };
      }
      if (!(att instanceof Map) || att.get("fmt") !== "apple-appattest") return { ok: false, why: "shape" };
      const stmt = att.get("attStmt");
      const authData = att.get("authData");
      const x5c = stmt instanceof Map ? stmt.get("x5c") : undefined;
      if (!Buffer.isBuffer(authData) || !Array.isArray(x5c) || x5c.length < 2 || !x5c.every(Buffer.isBuffer)) return { ok: false, why: "shape" };
      let leaf: X509Certificate;
      let middle: X509Certificate;
      try {
        leaf = new X509Certificate(x5c[0] as Buffer);
        middle = new X509Certificate(x5c[1] as Buffer);
      } catch {
        return { ok: false, why: "certificate" };
      }
      // 1. The chain: leaf ← intermediate ← the Apple root, each in its validity window.
      const now = (options.clock?.() ?? new Date()).getTime();
      const inTime = (c: X509Certificate) => Date.parse(c.validFrom) <= now && now <= Date.parse(c.validTo);
      if (!middle.ca || !leaf.checkIssued(middle) || !leaf.verify(middle.publicKey) || !middle.checkIssued(root) || !middle.verify(root.publicKey) || ![leaf, middle, root].every(inTime)) return { ok: false, why: "chain" };
      // App Attest keys are EC on P-256, nothing else.
      if (leaf.publicKey.asymmetricKeyType !== "ec" || leaf.publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") return { ok: false, why: "key_type" };
      // 2. The nonce: SHA-256(authData || clientDataHash), with clientDataHash = the binding.
      const nonce = nonceOf(leaf);
      if (nonce === undefined || !same(nonce, sha256(authData, binding))) return { ok: false, why: "nonce" };
      // 3. The key id is the hash of the leaf's public key.
      if (!same(sha256(pointOf(leaf)), kid)) return { ok: false, why: "key_id" };
      // 4. authData: rpIdHash (32) flags (1) counter (4) aaguid (16) credIdLen (2) credId.
      if (authData.length < 55) return { ok: false, why: "auth_data" };
      const rp = authData.subarray(0, 32);
      if (!rpHashes.some((h) => same(h, rp))) return { ok: false, why: "app_id" };
      if (authData.readUInt32BE(33) !== 0) return { ok: false, why: "counter" };
      const aaguid = authData.subarray(37, 53);
      if (!aaguids.some((a) => same(a, aaguid))) return { ok: false, why: "aaguid" };
      const idLen = authData.readUInt16BE(53);
      if (authData.length < 55 + idLen || !same(authData.subarray(55, 55 + idLen), kid)) return { ok: false, why: "credential" };
      return { ok: true, publicKey: leaf.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
    },
    async assertion({ token, publicKey, binding }) {
      let said: Cbor;
      try {
        said = decodeCbor(Buffer.from(token, "base64"));
      } catch {
        return { ok: false, why: "shape" };
      }
      const signature = said instanceof Map ? said.get("signature") : undefined;
      const authData = said instanceof Map ? said.get("authenticatorData") : undefined;
      if (!Buffer.isBuffer(signature) || !Buffer.isBuffer(authData) || authData.length < 37) return { ok: false, why: "shape" };
      // The phone signs SHA-256(authData || clientDataHash), with clientDataHash = the binding.
      const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
      if (!verify("sha256", sha256(authData, binding), key, signature)) return { ok: false, why: "signature" };
      if (!rpHashes.some((h) => same(h, authData.subarray(0, 32)))) return { ok: false, why: "app_id" };
      return { ok: true, counter: authData.readUInt32BE(33) };
    },
  };
}
