import {
	createHash,
	randomBytes,
	createCipheriv,
	createDecipheriv,
	type CipherGCMTypes,
} from "crypto";

const ALGORITHM: CipherGCMTypes = "aes-256-gcm";
const IV_LENGTH = 16;
const ENCRYPTED_PREFIX = "enc:v1:";

function getEncryptionKey(): Uint8Array {
	const secret =
		process.env.OPENLIT_VAULT_ENCRYPTION_KEY ||
		process.env.NEXTAUTH_SECRET;

	if (!secret) {
		throw new Error(
			"No encryption key configured. Set OPENLIT_VAULT_ENCRYPTION_KEY or NEXTAUTH_SECRET."
		);
	}

	const buf = createHash("sha256").update(secret).digest();
	return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function toUint8Array(buf: Buffer): Uint8Array {
	return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function encryptValue(plaintext: string): string {
	if (!plaintext) return plaintext;
	// NOTE: do not short-circuit when `plaintext` already looks encrypted
	// (starts with ENCRYPTED_PREFIX). The prefix is attacker-controllable: a
	// member could read another user's `enc:v1:` ciphertext (e.g. from the
	// vault table) and store it verbatim as their own secret, after which
	// `/api/vault/get-secrets` would decrypt it back to the victim's plaintext.
	// Always encrypting the input means a copied ciphertext is re-encrypted and
	// only ever decrypts back to the ciphertext string, never the original
	// secret. Callers that must stay idempotent (e.g. the vault backfill
	// migration) guard with `isEncrypted()` before calling this.
	const key = getEncryptionKey();
	const ivBuf = randomBytes(IV_LENGTH);
	const cipher = createCipheriv(ALGORITHM, key, toUint8Array(ivBuf));

	let encrypted = cipher.update(plaintext, "utf8", "base64");
	encrypted += cipher.final("base64");

	const authTag = cipher.getAuthTag();

	return `${ENCRYPTED_PREFIX}${ivBuf.toString("base64")}:${authTag.toString("base64")}:${encrypted}`;
}

export function decryptValue(
	encryptedValue: string,
	{ logErrors = true }: { logErrors?: boolean } = {}
): string {
	if (!encryptedValue) return encryptedValue;
	if (!encryptedValue.startsWith(ENCRYPTED_PREFIX)) return encryptedValue;

	try {
		const withoutPrefix = encryptedValue.slice(ENCRYPTED_PREFIX.length);
		const parts = withoutPrefix.split(":");

		if (parts.length !== 3) {
			if (logErrors) console.error("Invalid encrypted value format");
			return encryptedValue;
		}

		const [ivBase64, authTagBase64, ciphertextBase64] = parts;
		const decipher = createDecipheriv(
			ALGORITHM,
			getEncryptionKey(),
			toUint8Array(Buffer.from(ivBase64, "base64"))
		);
		decipher.setAuthTag(toUint8Array(Buffer.from(authTagBase64, "base64")));

		let decrypted = decipher.update(ciphertextBase64, "base64", "utf8");
		decrypted += decipher.final("utf8");

		return decrypted;
	} catch (error) {
		if (logErrors) console.error("Decryption failed, returning raw value:", error);
		return encryptedValue;
	}
}

export function isEncrypted(value: string): boolean {
	return !!value && value.startsWith(ENCRYPTED_PREFIX);
}
