import { execFileSync } from "node:child_process";
import { createHash, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** An iPhone made up here: a test CA (openssl, never Apple's), a key Apple's stand-in vouches for, and later signatures. */

/** A small CBOR writer for the test attestation (maps with text keys, byte strings, arrays). */
export function cbor(value: unknown): Buffer {
  const head = (major: number, n: number) => (n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : n < 65536 ? Buffer.from([(major << 5) | 25, n >> 8, n & 255]) : Buffer.concat([Buffer.from([(major << 5) | 26]), Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255])]));
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === "string") return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  const entries = Object.entries(value as Record<string, unknown>);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}
export const sha = (...parts: Buffer[]) => parts.reduce((h, p) => h.update(p), createHash("sha256")).digest();

let dir: string;
export let rootPem: string;
export let otherRootPem: string;
export const APP_ID = "TEAMID1234.com.movera.driver";

function ossl(args: string[]) {
  execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
}

/** Call in beforeAll. */
export function makeCertificates(): void {
  dir = mkdtempSync(join(tmpdir(), "attest-"));
  const ca = (name: string) => {
    ossl(["ecparam", "-name", "secp384r1", "-genkey", "-noout", "-out", `${name}.key`]);
    ossl(["req", "-x509", "-new", "-key", `${name}.key`, "-subj", `/CN=${name}`, "-days", "5", "-out", `${name}.pem`, "-addext", "basicConstraints=critical,CA:true", "-addext", "keyUsage=critical,keyCertSign"]);
  };
  ca("root");
  ca("other");
  ossl(["ecparam", "-name", "secp384r1", "-genkey", "-noout", "-out", "mid.key"]);
  ossl(["req", "-new", "-key", "mid.key", "-subj", "/CN=mid", "-out", "mid.csr"]);
  writeFileSync(join(dir, "mid.ext"), "basicConstraints=critical,CA:true\nkeyUsage=critical,keyCertSign\n");
  ossl(["x509", "-req", "-in", "mid.csr", "-CA", "root.pem", "-CAkey", "root.key", "-CAcreateserial", "-days", "4", "-extfile", "mid.ext", "-out", "mid.pem"]);
  ossl(["x509", "-in", "mid.pem", "-outform", "DER", "-out", "mid.der"]);
  // The same key, signed by the root too, but not allowed to sign others.
  writeFileSync(join(dir, "notca.ext"), "basicConstraints=critical,CA:false\n");
  ossl(["x509", "-req", "-in", "mid.csr", "-CA", "root.pem", "-CAkey", "root.key", "-CAcreateserial", "-days", "4", "-extfile", "notca.ext", "-out", "notca.pem"]);
  ossl(["x509", "-in", "notca.pem", "-outform", "DER", "-out", "notca.der"]);
  rootPem = readFileSync(join(dir, "root.pem"), "utf8");
  otherRootPem = readFileSync(join(dir, "other.pem"), "utf8");
}
export const dropCertificates = () => rmSync(dir, { recursive: true, force: true });

/** A whole attestation for `binding`; `bend` changes one part to test each rule. */
export function attestation(binding: Buffer, bend: { appId?: string; counter?: number; aaguid?: string; credId?: Buffer; curve?: string; middle?: "mid" | "notca" } = {}, name = "leaf", oldKey?: string) {
  const middle = bend.middle ?? "mid";
  // authData holds the key id (the hash of the leaf's key), so the key comes first, then the leaf with the nonce.
  if (oldKey !== undefined) writeFileSync(join(dir, `${name}.key`), oldKey);
  else ossl(["ecparam", "-name", bend.curve ?? "prime256v1", "-genkey", "-noout", "-out", `${name}.key`]);
  ossl(["ec", "-in", `${name}.key`, "-pubout", "-outform", "DER", "-out", `${name}.pub`]);
  const pub = readFileSync(join(dir, `${name}.pub`));
  const keyId = sha(pub.subarray(pub.length - 65));
  const cred = bend.credId ?? keyId;
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(bend.counter ?? 0);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(cred.length);
  const authData = Buffer.concat([sha(Buffer.from(bend.appId ?? APP_ID)), Buffer.from([0x40]), counter, Buffer.from(bend.aaguid ?? "appattest\0\0\0\0\0\0\0", "latin1"), len, cred, Buffer.from([0xa0])]);
  const nonce = sha(authData, binding);
  ossl(["req", "-new", "-key", `${name}.key`, "-subj", `/CN=${name}`, "-out", `${name}.csr`]);
  writeFileSync(join(dir, `${name}.ext`), `1.2.840.113635.100.8.2=DER:3024a1220420${nonce.toString("hex")}\n`);
  ossl(["x509", "-req", "-in", `${name}.csr`, "-CA", `${middle}.pem`, "-CAkey", "mid.key", "-CAcreateserial", "-days", "3", "-extfile", `${name}.ext`, "-out", `${name}.pem`]);
  ossl(["x509", "-in", `${name}.pem`, "-outform", "DER", "-out", `${name}.der`]);
  const token = cbor({ fmt: "apple-appattest", attStmt: { x5c: [readFileSync(join(dir, `${name}.der`)), readFileSync(join(dir, `${middle}.der`))], receipt: Buffer.from("r") }, authData }).toString("base64");
  return { token, keyId: keyId.toString("base64"), privateKey: readFileSync(join(dir, `${name}.key`), "utf8") };
}

/** A later signature of a phone with the key it made. */
export function assertion(binding: Buffer, privateKey: string, counter: number, appId = APP_ID): string {
  const n = Buffer.alloc(4);
  n.writeUInt32BE(counter);
  const authenticatorData = Buffer.concat([sha(Buffer.from(appId)), Buffer.from([0x40]), n]);
  return cbor({ signature: sign("sha256", sha(authenticatorData, binding), privateKey), authenticatorData }).toString("base64");
}
