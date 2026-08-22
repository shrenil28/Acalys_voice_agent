-- PostgreSQL requires an ALTER TYPE ... ADD VALUE to commit before later statements can safely
-- use the new enum value. Keep this migration intentionally isolated because the migration runner
-- wraps each file in its own transaction.
ALTER TYPE call_type ADD VALUE IF NOT EXISTS 'inboundPhoneCall';
