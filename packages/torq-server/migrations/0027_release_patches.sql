-- Patch updates (docs/designs/patch-updates.md). It touches other tables than 0026_notify_indexes.sql, so either may be
-- applied first.
--
-- A release's patches as JSON text, or null. The launch query returns one entry of it.
ALTER TABLE releases ADD COLUMN patches TEXT;
-- `torq patches off`: while 1, a new release of that platform stores no patches.
ALTER TABLE project_settings ADD COLUMN patches_off_ios INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project_settings ADD COLUMN patches_off_android INTEGER NOT NULL DEFAULT 0;
