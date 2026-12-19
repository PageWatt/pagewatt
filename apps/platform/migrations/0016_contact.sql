-- Private requests sent through pagewatt.com/contact/ (src/contact.ts). state: open | answered | closed.
CREATE TABLE contact (id TEXT PRIMARY KEY, topic TEXT NOT NULL, email TEXT NOT NULL, message TEXT NOT NULL, state TEXT NOT NULL,
  reply TEXT, created INTEGER NOT NULL, closed INTEGER);
CREATE INDEX contact_created ON contact (created);
