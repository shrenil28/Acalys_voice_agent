-- Child identifiers copied from shared published state are stable inside a user's draft, but
-- they are not globally unique across every user's draft. Two editors branching from the same
-- published Assistant/Tool must be able to inherit the same child id without colliding.
-- Scope draft-child primary keys by draft identity while preserving per-draft ordering.

ALTER TABLE tool_draft_http_headers
  DROP CONSTRAINT tool_draft_http_headers_pkey;

ALTER TABLE tool_draft_http_headers
  ADD CONSTRAINT tool_draft_http_headers_pkey PRIMARY KEY (draft_id, id);

ALTER TABLE assistant_draft_inline_tools
  DROP CONSTRAINT assistant_draft_inline_tools_pkey;

ALTER TABLE assistant_draft_inline_tools
  ADD CONSTRAINT assistant_draft_inline_tools_pkey PRIMARY KEY (draft_id, id);
