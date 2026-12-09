-- Supabase (schema welcome_thaka), migration version 7: name of the Share button.
ALTER TABLE welcome_thaka.destinations ADD COLUMN IF NOT EXISTS share_label TEXT;
