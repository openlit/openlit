import { OPENLIT_VAULT_TABLE_NAME } from "@/lib/platform/vault/table-details";
import { dataCollector } from "@/lib/platform/common";
import { encryptValue, isEncrypted } from "@/utils/crypto";
import { getDBConfigByIdInternal, getDBConfigByUser } from "@/lib/db-config";
import asaw from "@/utils/asaw";
import prisma from "@/lib/prisma";
import { consoleLog } from "@/utils/log";

const MIGRATION_ID = "encrypt-vault-values";

function escapeClickHouseString(value: string) {
	return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export default async function EncryptVaultValuesMigration(
	databaseConfigId?: string
) {
	let err, dbConfig;
	if (databaseConfigId) {
		[err, dbConfig] = await asaw(getDBConfigByIdInternal({ id: databaseConfigId }));
	} else {
		[err, dbConfig] = await asaw(getDBConfigByUser(true));
	}

	if (err || !dbConfig?.id) return { migrationExist: false, queriesRun: false };

	const [, migrationExist] = await asaw(
		prisma.clickhouseMigrations.findFirst({
			where: {
				AND: {
					databaseConfigId: dbConfig.id as string,
					clickhouseMigrationId: MIGRATION_ID,
				},
			},
		})
	);

	if (migrationExist?.id) {
		return { migrationExist: true, queriesRun: false };
	}

	try {
		const { data, err: readErr } = await dataCollector(
			{
				query: `SELECT id, value FROM ${OPENLIT_VAULT_TABLE_NAME}`,
			},
			"query",
			dbConfig.id
		);

		if (readErr) {
			consoleLog(
				`Vault encryption migration: could not read the vault table: ${readErr}`
			);
			return { migrationExist: false, queriesRun: false, err: readErr };
		}

		if (!data || !Array.isArray(data)) {
			const unexpectedRead =
				"Vault encryption migration: unexpected vault read result";
			consoleLog(unexpectedRead);
			return { migrationExist: false, queriesRun: false, err: unexpectedRead };
		}

		const plaintextSecrets = (data as any[]).filter(
			(secret) => secret.value && !isEncrypted(secret.value)
		);

		if (plaintextSecrets.length === 0) {
			consoleLog("Vault encryption migration: all values already encrypted");
			await markMigrationComplete(dbConfig.id);
			return { migrationExist: false, queriesRun: true };
		}

		let failedCount = 0;

		for (const secret of plaintextSecrets) {
			const encrypted = escapeClickHouseString(encryptValue(secret.value));
			const secretId = escapeClickHouseString(secret.id);
			const plaintext = escapeClickHouseString(secret.value);
			// Only replace the value this migration read: a secret edited since
			// then already holds a newer (encrypted) value that must be kept.
			const updateQuery = `
				ALTER TABLE ${OPENLIT_VAULT_TABLE_NAME}
				UPDATE value = '${encrypted}'
				WHERE id = '${secretId}' AND value = '${plaintext}'
			`;

			const { err: updateErr } = await dataCollector(
				{ query: updateQuery },
				"exec",
				dbConfig.id
			);

			if (updateErr) {
				failedCount += 1;
				consoleLog(
					`Vault encryption migration: failed to encrypt secret ${secret.id}: ${updateErr}`
				);
			}
		}

		if (failedCount > 0) {
			const pendingErr = `Vault encryption migration: ${failedCount} of ${plaintextSecrets.length} secrets still hold plaintext, leaving the migration pending`;
			consoleLog(pendingErr);
			return { migrationExist: false, queriesRun: false, err: pendingErr };
		}

		consoleLog(
			`Vault encryption migration: encrypted ${plaintextSecrets.length} secrets`
		);

		await markMigrationComplete(dbConfig.id);

		return { migrationExist: false, queriesRun: true };
	} catch (migrationError) {
		consoleLog(`Vault encryption migration error: ${migrationError}`);
		return { migrationExist: false, queriesRun: false, err: migrationError };
	}
}

async function markMigrationComplete(databaseConfigId: string) {
	await asaw(
		prisma.clickhouseMigrations.create({
			data: {
				databaseConfigId,
				clickhouseMigrationId: MIGRATION_ID,
			},
		})
	);
}
