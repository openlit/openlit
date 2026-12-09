import crypto, { type KeyObject } from "crypto";

/**
 * Test-only certificate credentials, generated at runtime so no private key is
 * checked in. Builds a minimal self-signed X.509 v3 certificate in DER.
 */

function length(size: number): Buffer {
	if (size < 0x80) return Buffer.from([size]);
	const bytes: number[] = [];
	for (let rest = size; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
	return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...content: Buffer[]): Buffer {
	const body = Buffer.concat(content);
	return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const sequence = (...content: Buffer[]) => tlv(0x30, ...content);
const hex = (value: string) => Buffer.from(value.replace(/ /g, ""), "hex");

// sha256WithRSAEncryption (with NULL parameters) and ecdsa-with-SHA256.
const RSA_SHA256 = sequence(hex("06 09 2a 86 48 86 f7 0d 01 01 0b"), hex("05 00"));
const ECDSA_SHA256 = sequence(hex("06 08 2a 86 48 ce 3d 04 03 02"));

function utcTime(date: Date): Buffer {
	const text = date.toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z";
	return tlv(0x17, Buffer.from(text, "ascii"));
}

function commonName(name: string): Buffer {
	return sequence(tlv(0x31, sequence(hex("06 03 55 04 03"), tlv(0x0c, Buffer.from(name, "utf8")))));
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function selfSignedCertificate(
	privateKey: KeyObject,
	options: { notAfterDays?: number; notBeforeDays?: number; name?: string } = {}
): string {
	const now = Date.now();
	const algorithm = privateKey.asymmetricKeyType === "ec" ? ECDSA_SHA256 : RSA_SHA256;
	const name = commonName(options.name ?? "openlit-test");
	const spki = crypto.createPublicKey(privateKey).export({ type: "spki", format: "der" });
	const tbs = sequence(
		tlv(0xa0, tlv(0x02, Buffer.from([2]))),
		tlv(0x02, Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(8)])),
		algorithm,
		name,
		sequence(
			utcTime(new Date(now + (options.notBeforeDays ?? -1) * DAY_MS)),
			utcTime(new Date(now + (options.notAfterDays ?? 365) * DAY_MS))
		),
		name,
		spki
	);
	const signature = crypto.sign("sha256", tbs, privateKey);
	const der = sequence(tbs, algorithm, tlv(0x03, Buffer.from([0]), signature));
	const body = der.toString("base64").match(/.{1,64}/g)!.join("\n");
	return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
}

function rsaKey() {
	return crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
}

const rsa = rsaKey();
const other = rsaKey();
const ec = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;

const fixtures = {
	privateKeyObject: rsa,
	certificate: selfSignedCertificate(rsa),
	/** PKCS#8 */
	privateKey: rsa.export({ type: "pkcs8", format: "pem" }).toString(),
	/** PKCS#1, which does not match `certificate`. */
	otherPrivateKey: other.export({ type: "pkcs1", format: "pem" }).toString(),
	ecCertificate: selfSignedCertificate(ec),
	ecPrivateKey: ec.export({ type: "pkcs8", format: "pem" }).toString(),
};

export default fixtures;
