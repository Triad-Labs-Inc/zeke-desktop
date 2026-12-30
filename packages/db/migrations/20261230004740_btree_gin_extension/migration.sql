-- Lets a GIN index hold a uuid beside a text's words: the next migration puts
-- a message's workspace first in the index workspace search reads.
--
-- Its own migration, so a role that may not create the extension fails here,
-- before anything changed. It is a trusted extension: the database's owner may
-- create it without being a superuser.
--
-- The timeout lasts for this deploy's connection, so for the migrations after
-- this one too. They lock `messages`, and while one waits behind a long
-- transaction, everyone else's queries wait behind it: after 5 seconds the
-- deploy stops instead, and can be run again. It limits the wait for a lock,
-- not the time an index takes to build. A deploy that starts after this
-- migration was applied runs without it.
SET lock_timeout = '5s';
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS btree_gin;
