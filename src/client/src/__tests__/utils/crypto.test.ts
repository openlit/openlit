import { decryptValue, encryptValue, isEncrypted } from "@/utils/crypto";

const ORIGINAL_ENV = process.env;

describe("vault crypto utilities", () => {
	beforeEach(() => {
		process.env = { ...ORIGINAL_ENV };
		process.env.OPENLIT_VAULT_ENCRYPTION_KEY = "test-vault-key";
		delete process.env.NEXTAUTH_SECRET;
		jest.restoreAllMocks();
	});

	afterAll(() => {
		process.env = ORIGINAL_ENV;
	});

	it("encrypts plaintext values with the encrypted prefix", () => {
		const encrypted = encryptValue("secret-value");

		expect(encrypted).toMatch(/^enc:v1:/);
		expect(encrypted).not.toContain("secret-value");
		expect(isEncrypted(encrypted)).toBe(true);
	});

	it("decrypts values encrypted with the same key", () => {
		const encrypted = encryptValue("secret-value");

		expect(decryptValue(encrypted)).toBe("secret-value");
	});

	it("returns empty values unchanged", () => {
		expect(encryptValue("")).toBe("");
		expect(decryptValue("")).toBe("");
	});

	it("re-encrypts input that already looks encrypted (ciphertext-copy defense)", () => {
		// A member could read another user's `enc:v1:` ciphertext (e.g. from the
		// vault table) and save it verbatim as their own secret. encryptValue must
		// NOT return it unchanged: it has to encrypt the input again so that
		// decrypting only ever yields back the ciphertext string, never the
		// original owner's plaintext.
		const copiedCiphertext = encryptValue("victim-plaintext");
		const stored = encryptValue(copiedCiphertext);

		expect(stored).not.toBe(copiedCiphertext);
		expect(stored).toMatch(/^enc:v1:/);
		expect(decryptValue(stored)).toBe(copiedCiphertext);
		expect(decryptValue(stored)).not.toBe("victim-plaintext");
	});

	it("falls back to NEXTAUTH_SECRET when no dedicated vault key is set", () => {
		delete process.env.OPENLIT_VAULT_ENCRYPTION_KEY;
		process.env.NEXTAUTH_SECRET = "nextauth-secret";

		const encrypted = encryptValue("fallback-secret");

		expect(decryptValue(encrypted)).toBe("fallback-secret");
	});

	it("throws when no encryption key is configured", () => {
		delete process.env.OPENLIT_VAULT_ENCRYPTION_KEY;
		delete process.env.NEXTAUTH_SECRET;

		expect(() => encryptValue("weakly-keyed-secret")).toThrow(
			"No encryption key configured. Set OPENLIT_VAULT_ENCRYPTION_KEY or NEXTAUTH_SECRET."
		);
	});

	it("returns raw values that are not encrypted", () => {
		expect(decryptValue("plain-value")).toBe("plain-value");
		expect(isEncrypted("plain-value")).toBe(false);
		expect(isEncrypted("")).toBe(false);
	});

	it("returns malformed encrypted values unchanged", () => {
		const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

		expect(decryptValue("enc:v1:malformed")).toBe("enc:v1:malformed");
		expect(errorSpy).toHaveBeenCalledWith("Invalid encrypted value format");
	});

	it("returns tampered encrypted values unchanged when decryption fails", () => {
		const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
		const encrypted = encryptValue("secret-value");
		const parts = encrypted.split(":");
		parts[3] = `${parts[3].startsWith("A") ? "B" : "A"}${parts[3].slice(1)}`;
		const tampered = parts.join(":");

		expect(decryptValue(tampered)).toBe(tampered);
		expect(errorSpy).toHaveBeenCalledWith(
			"Decryption failed, returning raw value:",
			expect.anything()
		);
	});
});
