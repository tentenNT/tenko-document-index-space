ALTER TABLE documents ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE documents SET content_hash = '926640ad43d16b53050c423415aa7f7ed59903625c48d188a1b86b62609afde4' WHERE path LIKE '%てんこ-青空背景・全身.png' OR path LIKE '%tenko-blue-sky.png';
--> statement-breakpoint
UPDATE documents SET content_hash = 'e2ff491c244d86ba9181506631086e521ab408b91e6a01cb6da29a0975e0e03f' WHERE path LIKE '%てんこ-青空背景・プロフィール用.png' OR path LIKE '%tenko-blue-sky-profile.png';
