-- Closer-owned follow-up notes. Each row is an immutable entry so a closer can
-- see what was planned without overwriting earlier context. Access is only
-- through the service-role backend, which enforces the caller's user_id.

CREATE TABLE IF NOT EXISTS public.prospect_followup_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prospect_id uuid NOT NULL REFERENCES public.prospects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1200),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The browser never reads or writes this directly. The authenticated server
-- verifies closer ownership before using its service-role client.
ALTER TABLE public.prospect_followup_updates ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS prospect_followup_updates_owner_created_idx
  ON public.prospect_followup_updates (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS prospect_followup_updates_prospect_created_idx
  ON public.prospect_followup_updates (prospect_id, created_at DESC);

COMMENT ON TABLE public.prospect_followup_updates IS
  'Closer-authored follow-up timeline entries. Append-only so earlier next steps remain recoverable.';
