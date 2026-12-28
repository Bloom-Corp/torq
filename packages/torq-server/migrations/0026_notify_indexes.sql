-- Two indexes for reads that grew with every row of the app (docs/designs/notifications.md, section 1). Only a Docker
-- server writes to these tables, so on Cloudflare the indexes are empty.
--
-- An audience is resolved, and installs are listed, in install-id order one page at a time.
CREATE INDEX notify_installs_app ON notify_installs (app_id, install_id);
-- The message log is listed newest first, one page at a time.
CREATE INDEX notify_messages_log ON notify_messages (app_id, created_at, id);
