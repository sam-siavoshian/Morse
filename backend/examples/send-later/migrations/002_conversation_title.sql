-- A second migration, to show the pattern: never edit an applied file, add one.
ALTER TABLE messages ADD COLUMN conversation_title TEXT;
