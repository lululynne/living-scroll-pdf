import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { APPLE_INTERMEDIATE_OID, APPLE_LEAF_OID } from "../src/apple.ts";

function derLength(length) {
  if (length < 128) return Buffer.from([length]);
  const bytes = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, value) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function encodeOid(dotted) {
  const parts = dotted.split(".").map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f];
    let value = part >> 7;
    while (value > 0) {
      chunk.push((value & 0x7f) | 0x80);
      value >>= 7;
    }
    bytes.push(...chunk.reverse());
  }
  return tlv(0x06, Buffer.from(bytes));
}

const ecdsaSha256 = encodeOid("1.2.840.10045.4.3.2");

function utcTime(date) {
  const year = String(date.getUTCFullYear()).slice(-2);
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  const second = String(date.getUTCSeconds()).padStart(2, "0");
  return tlv(0x17, Buffer.from(`${year}${month}${day}${hour}${minute}${second}Z`));
}

function directoryName(commonName) {
  const rdn = tlv(0x31, tlv(0x30, Buffer.concat([
    encodeOid("2.5.4.3"),
    tlv(0x0c, Buffer.from(commonName)),
  ])));
  return tlv(0x30, rdn);
}

function extension(dotted, value) {
  return tlv(0x30, Buffer.concat([
    encodeOid(dotted),
    tlv(0x04, value),
  ]));
}

function extensions(oids) {
  return tlv(0xa3, tlv(0x30, Buffer.concat(oids.map((dotted) => extension(dotted, Buffer.alloc(0))))));
}

function serialNumber() {
  const raw = randomBytes(8);
  raw[0] &= 0x7f;
  if (raw[0] === 0) raw[0] = 1;
  return tlv(0x02, raw);
}

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { privateKey, spki: publicKey.export({ type: "spki", format: "der" }) };
}

function certificate({ commonName, issuerName, spki, issuerKey, notBefore, notAfter, extensionOids }) {
  const tbs = tlv(0x30, Buffer.concat([
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))),
    serialNumber(),
    tlv(0x30, ecdsaSha256),
    directoryName(issuerName),
    tlv(0x30, Buffer.concat([utcTime(notBefore), utcTime(notAfter)])),
    directoryName(commonName),
    spki,
    extensionOids.length ? extensions(extensionOids) : Buffer.alloc(0),
  ]));
  const signature = createSign("SHA256").update(tbs).sign(issuerKey);
  return tlv(0x30, Buffer.concat([
    tbs,
    tlv(0x30, ecdsaSha256),
    tlv(0x03, Buffer.concat([Buffer.from([0x00]), signature])),
  ]));
}

export function makeChain(options = {}) {
  const root = keyPair();
  const intermediate = keyPair();
  const leaf = options.leaf ?? keyPair();
  const stranger = keyPair();
  const notBefore = options.notBefore ?? new Date("2020-01-01T00:00:00Z");
  const notAfter = options.notAfter ?? new Date("2036-01-01T00:00:00Z");
  const rootCert = certificate({
    commonName: "Test Apple Root",
    issuerName: "Test Apple Root",
    spki: root.spki,
    issuerKey: root.privateKey,
    notBefore,
    notAfter,
    extensionOids: [],
  });
  const intermediateCert = certificate({
    commonName: "Test Apple Intermediate",
    issuerName: "Test Apple Root",
    spki: intermediate.spki,
    issuerKey: options.breakIntermediate ? stranger.privateKey : root.privateKey,
    notBefore,
    notAfter: options.intermediateNotAfter ?? notAfter,
    extensionOids: options.omitIntermediateOid ? [] : [APPLE_INTERMEDIATE_OID],
  });
  const leafCert = certificate({
    commonName: "Test Apple Leaf",
    issuerName: "Test Apple Intermediate",
    spki: leaf.spki,
    issuerKey: options.breakLeaf ? stranger.privateKey : intermediate.privateKey,
    notBefore: options.leafNotBefore ?? notBefore,
    notAfter: options.leafNotAfter ?? notAfter,
    extensionOids: options.omitLeafOid ? [] : [APPLE_LEAF_OID],
  });
  return {
    rootDer: rootCert,
    leafKey: leaf.privateKey,
    leafCert,
    intermediateCert,
    rootCert,
  };
}

export function signJws(payload, chain, options = {}) {
  const x5c = options.x5c ?? [
    chain.leafCert.toString("base64"),
    chain.intermediateCert.toString("base64"),
  ];
  if (options.includeRoot) x5c.push(chain.rootCert.toString("base64"));
  const header = { alg: options.alg ?? "ES256", x5c };
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const input = `${encodedHeader}.${encodedPayload}`;
  const signature = createSign("SHA256").update(input).sign({
    key: options.signingKey ?? chain.leafKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${input}.${signature.toString("base64url")}`;
}

export function tamperJws(jws) {
  const [header, payload, signature] = jws.split(".");
  const json = JSON.parse(Buffer.from(payload, "base64url").toString());
  json.bundleId = "tampered.bundle";
  return `${header}.${Buffer.from(JSON.stringify(json)).toString("base64url")}.${signature}`;
}
