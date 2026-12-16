-- @basaltkit/audit-prisma 2.4 — chaining: 'deferred' (RFC 0006), PostgreSQL.
--
-- Run it in a migration AFTER the one that creates the `AuditStaged` and
-- `AuditStagedQuarantine` models (`audit_staged`, `audit_staged_quarantine`),
-- as the database OWNER, with search_path on the schema of `audit_entries`.
-- Idempotent (CREATE OR REPLACE / DROP … IF EXISTS).
--
-- What it guarantees:
--   * a staged entry leaves `audit_staged` only through `audit_seal` (which
--     copies it, unchanged, into the chain in the same transaction) or through
--     the owner's quarantine — never by a plain DELETE, UPDATE or TRUNCATE;
--   * `audit_seal` accepts only a batch linked to the current chain head,
--     contiguous, naming existing staged rows of the chain in staging order;
--   * the staging sequence has CACHE 1, so staging order follows real time.
--
-- Then, for the application's role (not the owner):
--   GRANT INSERT, SELECT ON audit_staged TO <app>;
--   GRANT USAGE ON SEQUENCE audit_staged_pos_seq TO <app>;
--   GRANT EXECUTE ON FUNCTION audit_seal(text, jsonb) TO <app>;
--   REVOKE UPDATE, DELETE, TRUNCATE ON audit_staged FROM <app>;
--   REVOKE ALL ON audit_staged_quarantine FROM <app>;

-- The functions below run as the owner (SECURITY DEFINER): pin their search
-- path to this schema, with pg_temp last so a temporary table cannot shadow
-- `audit_entries` or `audit_staged`.
SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident(pg_catalog.current_schema()) || ', pg_temp', true);

ALTER SEQUENCE audit_staged_pos_seq CACHE 1;

CREATE OR REPLACE FUNCTION audit_staged_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_TABLE_NAME = 'audit_staged' AND TG_OP = 'DELETE'
     AND pg_catalog.current_setting('basalt.audit_sealing', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '%: % refused — a staged audit entry leaves only by being sealed (audit_seal) or quarantined by the owner',
    TG_TABLE_NAME, TG_OP USING ERRCODE = '42501';
END $$;

DROP TRIGGER IF EXISTS audit_staged_guard ON audit_staged;
CREATE TRIGGER audit_staged_guard BEFORE UPDATE OR DELETE ON audit_staged
  FOR EACH ROW EXECUTE FUNCTION audit_staged_guard();
DROP TRIGGER IF EXISTS audit_staged_no_truncate ON audit_staged;
CREATE TRIGGER audit_staged_no_truncate BEFORE TRUNCATE ON audit_staged
  FOR EACH STATEMENT EXECUTE FUNCTION audit_staged_guard();

-- The quarantine record only grows.
DROP TRIGGER IF EXISTS audit_staged_quarantine_guard ON audit_staged_quarantine;
CREATE TRIGGER audit_staged_quarantine_guard BEFORE UPDATE OR DELETE ON audit_staged_quarantine
  FOR EACH ROW EXECUTE FUNCTION audit_staged_guard();
DROP TRIGGER IF EXISTS audit_staged_quarantine_no_truncate ON audit_staged_quarantine;
CREATE TRIGGER audit_staged_quarantine_no_truncate BEFORE TRUNCATE ON audit_staged_quarantine
  FOR EACH STATEMENT EXECUTE FUNCTION audit_staged_guard();

-- One sealing batch: p_batch = [{ "id", "seq", "prevHash", "hash", "nonce" }, …],
-- computed by the sealer (which holds the integrity key) for the oldest staged
-- rows of p_chain it read. The content is copied from `audit_staged`, never
-- taken from the caller.
CREATE OR REPLACE FUNCTION audit_seal(p_chain text, p_batch jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE
  n integer := pg_catalog.jsonb_array_length(p_batch);
  head_seq integer;
  head_hash text;
  prev text;
  link jsonb;
  ids text[];
  staged_ids text[];
  moved integer;
BEGIN
  IF n = 0 THEN RETURN 0; END IF;
  -- The same lock as the sealer's try-lock and as inline writers (reentrant).
  PERFORM pg_catalog.pg_advisory_xact_lock(1096114543, pg_catalog.hashtext(p_chain));
  SELECT "seq", "hash" INTO head_seq, head_hash FROM audit_entries
   WHERE "chain" = p_chain AND "seq" IS NOT NULL ORDER BY "seq" DESC LIMIT 1;
  prev := COALESCE(head_hash, pg_catalog.repeat('0', 64));
  FOR i IN 0 .. n - 1 LOOP
    link := p_batch -> i;
    IF (link ->> 'id') IS NULL OR (link ->> 'hash') IS NULL
       OR (link ->> 'seq')::integer IS DISTINCT FROM COALESCE(head_seq, 0) + 1 + i
       OR (link ->> 'prevHash') IS DISTINCT FROM prev THEN
      RAISE EXCEPTION 'audit_seal: the batch is not linked to the head of chain % (seq %)', p_chain, COALESCE(head_seq, 0)
        USING ERRCODE = '40001';
    END IF;
    prev := link ->> 'hash';
  END LOOP;
  SELECT pg_catalog.array_agg(x ->> 'id' ORDER BY o) INTO ids
    FROM pg_catalog.jsonb_array_elements(p_batch) WITH ORDINALITY AS t(x, o);
  SELECT pg_catalog.array_agg("id" ORDER BY "pos") INTO staged_ids
    FROM audit_staged WHERE "chain" = p_chain AND "id" = ANY (ids);
  IF staged_ids IS DISTINCT FROM ids THEN
    RAISE EXCEPTION 'audit_seal: the batch is not staged entries of chain % in staging order', p_chain
      USING ERRCODE = '40001';
  END IF;
  INSERT INTO audit_entries ("id", "source", "event", "payload", "actorId", "tenantId", "requestId", "at", "ip", "userAgent",
                             "subjectType", "subjectId", "chain", "seq", "prevHash", "hash", "nonce")
  SELECT s."id", s."source", s."event", s."payload", s."actorId", s."tenantId", s."requestId", s."at", s."ip", s."userAgent",
         s."subjectType", s."subjectId", s."chain", (x ->> 'seq')::integer, x ->> 'prevHash', x ->> 'hash', x ->> 'nonce'
    FROM pg_catalog.jsonb_array_elements(p_batch) AS t(x)
    JOIN audit_staged s ON s."id" = x ->> 'id';
  GET DIAGNOSTICS moved = ROW_COUNT;
  IF moved <> n THEN
    RAISE EXCEPTION 'audit_seal: % of % entries moved', moved, n USING ERRCODE = '40001';
  END IF;
  PERFORM pg_catalog.set_config('basalt.audit_sealing', 'on', true);
  DELETE FROM audit_staged WHERE "id" = ANY (ids);
  PERFORM pg_catalog.set_config('basalt.audit_sealing', 'off', true);
  RETURN n;
END $$;

REVOKE ALL ON FUNCTION audit_seal(text, jsonb) FROM PUBLIC;
