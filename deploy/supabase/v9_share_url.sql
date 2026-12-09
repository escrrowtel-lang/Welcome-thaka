-- Supabase (schema welcome_thaka), migration version 9: own link for the third button (Share by default).
ALTER TABLE welcome_thaka.destinations ADD COLUMN IF NOT EXISTS share_url TEXT;
