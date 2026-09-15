-- Function Tool parity P3: retries for durable async executions.
--
-- An async execution now retries by its Tool's `retryPolicy` within its 300 second budget (owner
-- decision, 15 September 2026): one dispatch plus at most ten retries. Only a request that provably
-- never reached the server, or a 429/5xx not listed as non-retryable, is retried; an execution whose
-- outcome is unknown -- timed out after sending, or `executor_lost` -- is never re-sent.
--
-- 0092 allowed exactly one attempt. The check is widened in place; every existing row (0 or 1)
-- still satisfies it.
ALTER TABLE tool_executions DROP CONSTRAINT tool_executions_attempts_chk;
ALTER TABLE tool_executions ADD CONSTRAINT tool_executions_attempts_chk CHECK (attempts BETWEEN 0 AND 11);
