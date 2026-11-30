// Apple Root CA - G3
// Source: https://www.apple.com/certificateauthority/AppleRootCA-G3.cer
// SHA-256: 63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179
// CN=Apple Root CA - G3, OU=Apple Certification Authority, O=Apple Inc., C=US
// Valid 2014-04-30 18:19:06Z through 2039-04-30 18:19:06Z. Public key secp384r1.
// Production verification trusts only this embedded root. Callers cannot supply another.

const APPLE_ROOT_CA_G3_BASE64 =
  "MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM6BgD56KyKA==";

export const APPLE_ROOT_CA_G3_SHA256 = "63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179";
export const APPLE_ROOT_CA_G3_DER = decodeBase64(APPLE_ROOT_CA_G3_BASE64);
export const APPLE_INTERMEDIATE_OID = "1.2.840.113635.100.6.2.1";
export const APPLE_LEAF_OID = "1.2.840.113635.100.6.11.1";
export const APPLE_JWS_MAX_CHARS = 64 * 1024;
export const APPLE_CERT_MAX_DER_BYTES = 8 * 1024;

const HASH_BY_OID: Record<string, EcdsaHash> = {
  "1.2.840.10045.4.3.2": "SHA-256",
  "1.2.840.10045.4.3.3": "SHA-384",
  "1.2.840.10045.4.3.4": "SHA-512",
};

const CURVE_BY_OID: Record<string, NamedCurve> = {
  "1.2.840.10045.3.1.7": "P-256",
  "1.3.132.0.34": "P-384",
  "1.3.132.0.35": "P-521",
};

type EcdsaHash = "SHA-256" | "SHA-384" | "SHA-512";
type NamedCurve = "P-256" | "P-384" | "P-521";

export type ParsedCertificate = {
  raw: Uint8Array;
  tbs: Uint8Array;
  spki: Uint8Array;
  curve: NamedCurve;
  signature: Uint8Array;
  hash: EcdsaHash;
  notBefore: number;
  notAfter: number;
  extensionOids: string[];
};

export type AppleVerifyOptions = {
  rootDer: Uint8Array;
  now: number;
  bundleId?: string;
  environments?: string[];
  requireIdentity?: boolean;
};

export class AppleVerifyError extends Error {
  constructor(readonly code: "apple_signature_invalid" | "apple_bundle_mismatch" | "apple_environment_mismatch") {
    super(code);
    this.name = "AppleVerifyError";
  }
}

type DerNode = { tag: number; start: number; valueStart: number; end: number };

export async function verifyAppleSignedPayload(
  jws: string,
  options: AppleVerifyOptions,
): Promise<{ payload: Record<string, unknown> }> {
  if (jws.length === 0 || jws.length > APPLE_JWS_MAX_CHARS) {
    throw new AppleVerifyError("apple_signature_invalid");
  }
  const parts = jws.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new AppleVerifyError("apple_signature_invalid");
  }
  let header: Record<string, unknown>;
  let payloadBytes: Uint8Array;
  try {
    const parsed = JSON.parse(utf8(decodeBase64Url(parts[0]))) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("header");
    header = parsed as Record<string, unknown>;
    payloadBytes = decodeBase64Url(parts[1]);
  } catch {
    throw new AppleVerifyError("apple_signature_invalid");
  }
  if (header.alg !== "ES256") throw new AppleVerifyError("apple_signature_invalid");
  const x5c = header.x5c;
  if (!Array.isArray(x5c) || x5c.length < 2 || x5c.length > 3 || x5c.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new AppleVerifyError("apple_signature_invalid");
  }
  let certs: ParsedCertificate[];
  try {
    const ders = x5c.map((item) => decodeBase64(item));
    if (ders.some((der) => der.byteLength < 1 || der.byteLength > APPLE_CERT_MAX_DER_BYTES)) {
      throw new AppleVerifyError("apple_signature_invalid");
    }
    certs = ders.map((der) => parseCertificate(der));
    await verifyChain(certs, options.rootDer, options.now);
  } catch (error) {
    if (error instanceof AppleVerifyError) throw error;
    throw new AppleVerifyError("apple_signature_invalid");
  }
  const leaf = certs[0];
  if (leaf.curve !== "P-256") throw new AppleVerifyError("apple_signature_invalid");
  let signature: Uint8Array;
  try {
    signature = decodeBase64Url(parts[2]);
  } catch {
    throw new AppleVerifyError("apple_signature_invalid");
  }
  if (signature.length !== 64) throw new AppleVerifyError("apple_signature_invalid");
  const signed = await verifyRaw(leaf.spki, "P-256", "SHA-256", signature, utf8Bytes(`${parts[0]}.${parts[1]}`));
  if (!signed) throw new AppleVerifyError("apple_signature_invalid");
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(utf8(payloadBytes)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("payload");
    payload = parsed as Record<string, unknown>;
  } catch {
    throw new AppleVerifyError("apple_signature_invalid");
  }
  checkIdentity(payload, options);
  return { payload };
}

export function parseCertificate(raw: Uint8Array): ParsedCertificate {
  const bytes = copyBytes(raw);
  const certificate = readDer(bytes, 0);
  if (certificate.tag !== 0x30 || certificate.end !== bytes.length) throw new Error("certificate");
  const top = children(bytes, certificate);
  if (top.length < 3) throw new Error("certificate fields");
  const tbsNode = top[0];
  const algorithmNode = top[1];
  const signatureNode = top[2];
  if (tbsNode.tag !== 0x30 || algorithmNode.tag !== 0x30 || signatureNode.tag !== 0x03) throw new Error("certificate shape");
  const tbsKids = children(bytes, tbsNode);
  let index = 0;
  if (tbsKids[0]?.tag === 0xa0) index += 1;
  index += 3; // serial, signature algorithm, issuer
  const validity = tbsKids[index++];
  index += 1; // subject
  const spkiNode = tbsKids[index];
  if (!validity || validity.tag !== 0x30 || !spkiNode || spkiNode.tag !== 0x30) throw new Error("tbs");
  const times = children(bytes, validity);
  if (times.length !== 2) throw new Error("validity");
  const spkiKids = children(bytes, spkiNode);
  const algorithm = spkiKids[0];
  if (!algorithm || algorithm.tag !== 0x30) throw new Error("spki");
  const algorithmKids = children(bytes, algorithm);
  const curveOidNode = algorithmKids[1];
  if (!curveOidNode || curveOidNode.tag !== 0x06) throw new Error("curve");
  const curve = CURVE_BY_OID[decodeOid(bytes, curveOidNode)];
  if (!curve) throw new Error("curve");
  const hash = HASH_BY_OID[oidOfAlgorithm(bytes, algorithmNode)];
  if (!hash) throw new Error("signature algorithm");
  return {
    raw: bytes,
    tbs: bytes.subarray(tbsNode.start, tbsNode.end),
    spki: copyBytes(bytes.subarray(spkiNode.start, spkiNode.end)),
    curve,
    signature: bitStringBytes(bytes, signatureNode),
    hash,
    notBefore: parseTime(bytes, times[0]),
    notAfter: parseTime(bytes, times[1]),
    extensionOids: extensionOids(bytes, tbsKids),
  };
}

export async function certificateSignedBy(subject: ParsedCertificate, issuer: ParsedCertificate): Promise<boolean> {
  const raw = derEcdsaToRaw(subject.signature, curveSize(issuer.curve));
  return verifyRaw(issuer.spki, issuer.curve, subject.hash, raw, subject.tbs);
}

async function verifyChain(certs: ParsedCertificate[], rootDer: Uint8Array, now: number): Promise<void> {
  const root = parseCertificate(rootDer);
  let chain = certs;
  if (bytesEqual(chain[chain.length - 1].raw, root.raw)) chain = chain.slice(0, -1);
  if (chain.length < 2) throw new AppleVerifyError("apple_signature_invalid");
  for (const cert of certs) checkValidity(cert, now);
  checkValidity(root, now);
  for (let i = 0; i < chain.length - 1; i += 1) {
    if (!(await certificateSignedBy(chain[i], chain[i + 1]))) throw new AppleVerifyError("apple_signature_invalid");
  }
  if (!(await certificateSignedBy(chain[chain.length - 1], root))) throw new AppleVerifyError("apple_signature_invalid");
  if (!chain[0].extensionOids.includes(APPLE_LEAF_OID)) throw new AppleVerifyError("apple_signature_invalid");
  for (const intermediate of chain.slice(1)) {
    if (!intermediate.extensionOids.includes(APPLE_INTERMEDIATE_OID)) throw new AppleVerifyError("apple_signature_invalid");
  }
}

function checkValidity(cert: ParsedCertificate, now: number): void {
  if (now < cert.notBefore || now > cert.notAfter) throw new AppleVerifyError("apple_signature_invalid");
}

function checkIdentity(payload: Record<string, unknown>, options: AppleVerifyOptions): void {
  const bundles = nestedStrings(payload, "bundleId");
  const environments = nestedStrings(payload, "environment");
  const requireIdentity = options.requireIdentity !== false;
  if (options.bundleId !== undefined) {
    if (bundles.length === 0) {
      if (requireIdentity) throw new AppleVerifyError("apple_bundle_mismatch");
    } else if (bundles.some((value) => value !== options.bundleId)) {
      throw new AppleVerifyError("apple_bundle_mismatch");
    }
  }
  if (options.environments) {
    const allowed = new Set(options.environments);
    if (environments.length === 0) {
      if (requireIdentity) throw new AppleVerifyError("apple_environment_mismatch");
    } else if (environments.some((value) => !allowed.has(value))) {
      throw new AppleVerifyError("apple_environment_mismatch");
    }
  }
}

function nestedStrings(payload: Record<string, unknown>, key: string): string[] {
  const found: string[] = [];
  if (typeof payload[key] === "string") found.push(payload[key]);
  const data = payload.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const value = (data as Record<string, unknown>)[key];
    if (typeof value === "string") found.push(value);
  }
  return found;
}

async function verifyRaw(
  spki: Uint8Array,
  curve: NamedCurve,
  hash: EcdsaHash,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "spki",
    copyBytes(spki),
    { name: "ECDSA", namedCurve: curve },
    false,
    ["verify"],
  );
  return crypto.subtle.verify({ name: "ECDSA", hash }, key, copyBytes(signature), copyBytes(data));
}

function readDer(bytes: Uint8Array, offset: number): DerNode {
  if (offset + 2 > bytes.length) throw new Error("truncated");
  const tag = bytes[offset];
  let length = bytes[offset + 1];
  let header = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 3 || offset + 2 + count > bytes.length) throw new Error("length");
    length = 0;
    for (let i = 0; i < count; i += 1) length = (length << 8) | bytes[offset + 2 + i];
    header = 2 + count;
  }
  const valueStart = offset + header;
  const end = valueStart + length;
  if (end > bytes.length) throw new Error("truncated");
  return { tag, start: offset, valueStart, end };
}

function children(bytes: Uint8Array, node: DerNode): DerNode[] {
  const nodes: DerNode[] = [];
  let offset = node.valueStart;
  while (offset < node.end) {
    const child = readDer(bytes, offset);
    nodes.push(child);
    offset = child.end;
  }
  if (offset !== node.end) throw new Error("children");
  return nodes;
}

function decodeOid(bytes: Uint8Array, node: DerNode): string {
  const value = bytes.subarray(node.valueStart, node.end);
  if (node.tag !== 0x06 || value.length === 0) throw new Error("oid");
  const parts = [Math.floor(value[0] / 40), value[0] % 40];
  let number = 0;
  for (let i = 1; i < value.length; i += 1) {
    number = (number << 7) | (value[i] & 0x7f);
    if ((value[i] & 0x80) === 0) {
      parts.push(number);
      number = 0;
    }
  }
  if (value[value.length - 1] & 0x80) throw new Error("oid");
  return parts.join(".");
}

function oidOfAlgorithm(bytes: Uint8Array, algorithm: DerNode): string {
  const kids = children(bytes, algorithm);
  if (!kids[0] || kids[0].tag !== 0x06) throw new Error("algorithm oid");
  return decodeOid(bytes, kids[0]);
}

function extensionOids(bytes: Uint8Array, tbsKids: DerNode[]): string[] {
  const wrapper = tbsKids.find((node) => node.tag === 0xa3);
  if (!wrapper) return [];
  const sequence = readDer(bytes, wrapper.valueStart);
  if (sequence.tag !== 0x30 || sequence.end !== wrapper.end) throw new Error("extensions");
  return children(bytes, sequence).map((extension) => {
    const kids = children(bytes, extension);
    const oid = kids.find((node) => node.tag === 0x06);
    if (!oid) throw new Error("extension oid");
    return decodeOid(bytes, oid);
  });
}

function parseTime(bytes: Uint8Array, node: DerNode): number {
  const text = utf8(bytes.subarray(node.valueStart, node.end)).replace(/\..*$/, "").replace(/Z$/, "");
  let year: number;
  let rest: string;
  if (node.tag === 0x17) {
    const yy = Number(text.slice(0, 2));
    year = yy >= 50 ? 1900 + yy : 2000 + yy;
    rest = text.slice(2);
  } else if (node.tag === 0x18) {
    year = Number(text.slice(0, 4));
    rest = text.slice(4);
  } else {
    throw new Error("time");
  }
  if (!Number.isInteger(year) || rest.length < 10) throw new Error("time");
  const month = Number(rest.slice(0, 2));
  const day = Number(rest.slice(2, 4));
  const hour = Number(rest.slice(4, 6));
  const minute = Number(rest.slice(6, 8));
  const second = Number(rest.slice(8, 10));
  return Math.floor(Date.UTC(year, month - 1, day, hour, minute, second) / 1000);
}

function bitStringBytes(bytes: Uint8Array, node: DerNode): Uint8Array {
  if (node.valueStart >= node.end || bytes[node.valueStart] !== 0) throw new Error("bit string");
  return bytes.subarray(node.valueStart + 1, node.end);
}

function derEcdsaToRaw(signature: Uint8Array, size: number): Uint8Array {
  const sequence = readDer(signature, 0);
  if (sequence.tag !== 0x30 || sequence.end !== signature.length) throw new Error("ecdsa");
  const integers = children(signature, sequence);
  if (integers.length !== 2 || integers.some((node) => node.tag !== 0x02)) throw new Error("ecdsa");
  const raw = new Uint8Array(size * 2);
  raw.set(fixedInteger(signature.subarray(integers[0].valueStart, integers[0].end), size), 0);
  raw.set(fixedInteger(signature.subarray(integers[1].valueStart, integers[1].end), size), size);
  return raw;
}

function fixedInteger(bytes: Uint8Array, size: number): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  const value = bytes.subarray(start);
  if (value.length > size) throw new Error("integer");
  const out = new Uint8Array(size);
  out.set(value, size - value.length);
  return out;
}

function curveSize(curve: NamedCurve): number {
  if (curve === "P-256") return 32;
  if (curve === "P-384") return 48;
  return 66;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new ArrayBuffer(bytes.byteLength);
  const view = new Uint8Array(copy);
  view.set(bytes);
  return view;
}

function utf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function utf8Bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function decodeBase64(input: string): Uint8Array {
  const cleaned = input.replace(/\s/g, "");
  const padded = cleaned + "=".repeat((4 - (cleaned.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function decodeBase64Url(input: string): Uint8Array {
  return decodeBase64(input.replace(/-/g, "+").replace(/_/g, "/"));
}
