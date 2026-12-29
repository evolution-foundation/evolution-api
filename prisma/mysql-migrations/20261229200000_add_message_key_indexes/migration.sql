-- Index the message key on MySQL, as 20261028200000, 20261116233000 and 20261201190000 do on PostgreSQL (issue #2753).
--
-- The raw queries filter by JSON_UNQUOTE(JSON_EXTRACT(`key`, '$.id')) and '$.remoteJid', which made every receipt and
-- every chat marked as read go through all messages of the instance. MySQL uses the index of a generated column for a
-- query that repeats its expression, so the queries stay as they are. Two details have to match for that:
--   * the charset of the path literal, hence _utf8mb4: without it the literal takes the charset of the session that runs
--     the migration, and the index is silently ignored when the API connects with another one;
--   * the collation of JSON strings, utf8mb4_bin: with the collation of the table the lookup by id would become
--     case-insensitive.
--
-- The columns are VIRTUAL: only the indexes take disk space. Columns and indexes are added in separate statements so
-- that MySQL does not block writes to `Message` while the indexes build.

-- AlterTable
ALTER TABLE `Message` ADD COLUMN `keyIdIndexed` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(`key`, _utf8mb4'$.id'))) VIRTUAL;

-- AlterTable
ALTER TABLE `Message` ADD COLUMN `keyRemoteJidIndexed` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(`key`, _utf8mb4'$.remoteJid'))) VIRTUAL;

-- CreateIndex
CREATE INDEX `Message_instanceId_keyId_idx` ON `Message`(`instanceId`, `keyIdIndexed`);

-- CreateIndex
CREATE INDEX `Message_instanceId_remoteJid_idx` ON `Message`(`instanceId`, `keyRemoteJidIndexed`, `messageTimestamp`);
