ALTER TABLE files ADD COLUMN public_code TEXT;
CREATE UNIQUE INDEX files_public_code ON files(public_code);
