-- Synthetic fixture: a later migration that does not touch the audit log.
-- migrate:up
CREATE TABLE app.robots (id uuid PRIMARY KEY);
