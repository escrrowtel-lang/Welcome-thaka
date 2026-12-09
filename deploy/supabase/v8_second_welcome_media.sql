-- Supabase (schema welcome_thaka), migration version 8: optional second welcome media.
CREATE TABLE IF NOT EXISTS welcome_thaka.welcome_media_extra (
  destination_id    bigint PRIMARY KEY REFERENCES welcome_thaka.destinations(id),
  media_type        text NOT NULL,
  file_id           text NOT NULL,
  backup_chat_id    text,
  backup_message_id bigint,
  updated_at        bigint NOT NULL
);
