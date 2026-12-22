-- 0025_connector_consent: the consent screen names every power 0018 to 0024 added, so a
-- connection approved on the older wording must be approved again.

-- Equals CONSENT_VERSION in src/features/mcp/pages.tsx. Raise both whenever the wording of
-- the consent screen changes.
CREATE OR REPLACE FUNCTION public.mcp_consent_version()
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT 4 $$;
