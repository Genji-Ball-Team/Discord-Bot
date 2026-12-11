-- The final list's messages not posted yet (a JSON array of their text), while it goes out. Set after
-- the first message is posted, so a run that stops halfway carries on where it stopped next minute
-- instead of posting the whole list again. NULL once the list is out (and for older rows).
ALTER TABLE tournaments ADD COLUMN list_pending TEXT;
