-- Existing rows belong to the PDF-only version and use the legacy PDF default.
ALTER TABLE files ADD COLUMN content_type TEXT;
