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
-- The columns are TEXT because the sender chooses the message id: a VARCHAR would refuse the whole message when the id
-- does not fit. The indexes take the first 191 characters, which also fits the 767 bytes per column of older row formats.
--
-- The columns are VIRTUAL: only the indexes take disk space. There is one statement for the columns and one for the
-- indexes, so that MySQL does not block writes to `Message` while the indexes build. Each statement is applied as a whole
-- or not at all. If the second one fails, drop the two columns before running the migration again.

-- AlterTable
ALTER TABLE `Message`
  ADD COLUMN `keyIdIndexed` TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(`key`, _utf8mb4'$.id'))) VIRTUAL,
  ADD COLUMN `keyRemoteJidIndexed` TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(`key`, _utf8mb4'$.remoteJid'))) VIRTUAL;

-- CreateIndex
ALTER TABLE `Message`
  ADD INDEX `Message_instanceId_keyId_idx` (`instanceId`, `keyIdIndexed`(191)),
  ADD INDEX `Message_instanceId_remoteJid_idx` (`instanceId`, `keyRemoteJidIndexed`(191), `messageTimestamp`);
