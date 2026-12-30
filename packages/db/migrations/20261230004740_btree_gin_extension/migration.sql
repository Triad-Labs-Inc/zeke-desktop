-- Lets a GIN index hold a uuid beside a text's words: the next migration puts
-- a message's workspace first in the index workspace search reads.
--
-- Its own migration, so a role that may not create the extension fails here,
-- before anything changed. It is a trusted extension: the database's owner may
-- create it without being a superuser.
CREATE EXTENSION IF NOT EXISTS btree_gin;
