-- Serialize each maintenance page with policy changes. PostgreSQL requires
-- UPDATE privileges for SELECT FOR SHARE. Grant only this narrowly scoped
-- read/lock instead of allowing runtime workers to modify organization policy.
CREATE FUNCTION sk_lock_retention_policy(tenant text) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT "retentionDays" FROM public."Organization"
    WHERE id = tenant AND id = NULLIF(current_setting('app.current_org_id', true), '')
    FOR SHARE
$$;
REVOKE ALL ON FUNCTION sk_lock_retention_policy(text) FROM PUBLIC;
