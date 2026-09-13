-- Databases a fresh clone needs, created on first initialisation of the data volume.
--
-- The image creates only POSTGRES_DB. Without this, `npm run test:integration` on a new
-- machine fails with `database "acalys_test" does not exist` -- a message that reads like a
-- broken test rather than a missing setup step, because the default TEST_DATABASE_URL names a
-- database nothing had created. CI never hit it: its postgres service sets POSTGRES_DB to
-- acalys_test directly, so local and CI disagreed about what exists.
--
-- Runs ONLY when the volume is empty, so it never touches an existing developer's data.

-- The integration suite's default target. It recreates the public schema on every run, so it
-- must never be the same database as anything a person cares about.
CREATE DATABASE acalys_test;

-- The local development database referenced by .env.example, so `npm run dev` has somewhere to
-- migrate into without a manual CREATE DATABASE first.
CREATE DATABASE acalys_local;
