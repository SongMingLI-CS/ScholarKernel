-- One set-based ACL lookup per room batch, from one PostgreSQL snapshot.
-- Return only supplied identities with write access, no content or roster.
CREATE FUNCTION sk_document_editors(doc text, actors text[])
RETURNS TABLE ("userId" text, version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT actor.id, d.version
  FROM public."Document" d
  JOIN public."Conversation" c ON c.id = d."conversationId"
  LEFT JOIN public."Organization" team
    ON team.id = d."organizationId" AND team."personalUserId" IS NULL
  CROSS JOIN (SELECT DISTINCT id FROM unnest(actors) a(id) WHERE id <> '') actor
  LEFT JOIN public."DocumentEditor" e
    ON e."documentId" = d.id AND e."userId" = actor.id
  LEFT JOIN public."OrganizationMember" m
    ON m."organizationId" = team.id AND m."userId" = actor.id
  WHERE d.id = doc AND (
    c."userId" = actor.id OR e."userId" IS NOT NULL OR m.role IN ('owner', 'admin', 'researcher')
  )
$$;
REVOKE ALL ON FUNCTION sk_document_editors(text, text[]) FROM PUBLIC;

-- The RLS predicates and all transactional writes use exactly the same rules.
CREATE OR REPLACE FUNCTION sk_can_edit_document(doc text, actor text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT FROM public.sk_document_editors(doc, ARRAY[actor]))
$$;

-- Hints arrive after commit, not on rollback. No titles, raw IDs, content or
-- grants are sent. An invalidation can only trigger a fresh authorized read.
CREATE FUNCTION sk_collab_hint() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  target text;
  scope text;
BEGIN
  IF TG_TABLE_NAME = 'DocumentEditor' THEN
    scope := 'd'; target := OLD."documentId";
  ELSIF TG_TABLE_NAME = 'Document' THEN
    scope := 'd'; target := OLD.id;
  ELSIF TG_TABLE_NAME IN ('OrganizationMember', 'Conversation') THEN
    scope := 'u'; target := OLD."userId";
  END IF;
  IF target IS NULL THEN
    PERFORM pg_notify('sk_collab_change', 'all');
  ELSE
    PERFORM pg_notify('sk_collab_change', scope || ':' || encode(sha256(convert_to(target, 'UTF8')), 'hex'));
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION sk_collab_hint() FROM PUBLIC;
CREATE TRIGGER collab_editor AFTER DELETE OR UPDATE ON "DocumentEditor"
  FOR EACH ROW EXECUTE FUNCTION sk_collab_hint();
CREATE TRIGGER collab_member AFTER DELETE OR UPDATE ON "OrganizationMember"
  FOR EACH ROW EXECUTE FUNCTION sk_collab_hint();
CREATE TRIGGER collab_document AFTER DELETE OR UPDATE OF version, "conversationId", "organizationId" ON "Document"
  FOR EACH ROW EXECUTE FUNCTION sk_collab_hint();
CREATE TRIGGER collab_conversation AFTER UPDATE OF "userId" ON "Conversation"
  FOR EACH ROW EXECUTE FUNCTION sk_collab_hint();
CREATE TRIGGER collab_team AFTER UPDATE OF "personalUserId" ON "Organization"
  FOR EACH ROW EXECUTE FUNCTION sk_collab_hint();
