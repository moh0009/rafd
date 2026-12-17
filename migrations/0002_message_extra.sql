-- Structured data for non-file message types (location, venue, contact, poll, dice), stored as JSON.
ALTER TABLE messages ADD COLUMN extra TEXT;
