ALTER TABLE projects ADD COLUMN directory text;
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN instructions text NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE projects SET directory = path;
