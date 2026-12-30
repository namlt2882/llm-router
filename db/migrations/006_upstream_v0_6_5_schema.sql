-- +goose Up
-- Mirror the schema additions the router gained upstream that the fork's
-- baseline lacked: per-key note/usage limits/expiry on apiKeys, the encrypted
-- thinking-block replay cache, and the (apiKey, timestamp) usage lookup index.
-- Every column stays text to match the Postgres mirror's type contract.
ALTER TABLE apiKeys ADD COLUMN IF NOT EXISTS note text;
ALTER TABLE apiKeys ADD COLUMN IF NOT EXISTS limitType text;
ALTER TABLE apiKeys ADD COLUMN IF NOT EXISTS limitValue text;
ALTER TABLE apiKeys ADD COLUMN IF NOT EXISTS limitReset text;
ALTER TABLE apiKeys ADD COLUMN IF NOT EXISTS expiresAt text;
CREATE TABLE IF NOT EXISTS thinkingCache (
  key text PRIMARY KEY,
  kind text NOT NULL,
  expiresAt text NOT NULL,
  sizeBytes text NOT NULL,
  payload text NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thinking_expiry ON thinkingCache(expiresAt, sizeBytes);
CREATE INDEX IF NOT EXISTS idx_uh_key_ts ON usageHistory(apiKey, timestamp);
-- +goose Down
DROP INDEX IF EXISTS idx_uh_key_ts;
DROP INDEX IF EXISTS idx_thinking_expiry;
DROP TABLE IF EXISTS thinkingCache;
ALTER TABLE apiKeys DROP COLUMN IF EXISTS expiresAt;
ALTER TABLE apiKeys DROP COLUMN IF EXISTS limitReset;
ALTER TABLE apiKeys DROP COLUMN IF EXISTS limitValue;
ALTER TABLE apiKeys DROP COLUMN IF EXISTS limitType;
ALTER TABLE apiKeys DROP COLUMN IF EXISTS note;
