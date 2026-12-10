-- 029 — Performance: an index for the in-app inbox.
--
-- Only indexes the planner was shown to use and that serve a hot query (pg_stat_statements, EXPLAIN
-- ANALYZE in read-only transactions, 2026-12-10). Candidates that were checked and left out, with why,
-- are listed at the end.
--
-- Plain CREATE INDEX (not CONCURRENTLY): the runner wraps each migration in a transaction. The table is
-- small (about 1,800 rows), so the build holds its write lock for milliseconds.
--
-- Idempotent. No code change depends on it: the queries are the same with or without the index.

set local lock_timeout = '5s';

-- GET /me/notifications (src/lib/mobile/inbox.ts listInbox, about 3,400 calls in the stats window):
--   select … from app.notifications where user_email = $1 and title is not null
--     and ($2::bigint is null or id < $2::bigint) order by id desc limit $3
-- Today the planner walks the primary key backwards and drops everyone else's rows (272 dropped for the
-- first 51 of the busiest person, 1.2 ms), or reads all of a quiet person's rows and sorts them. The
-- existing (user_email, at desc) index can't give the id order. The table has no clean-up and grows by
-- about 400-500 rows a week, so both plans slow down as it grows. A matching (user_email, at desc) read
-- on the same data takes 0.14 ms with no rows dropped; this index gives the id order the same way, and
-- the cursor (id < $2) becomes part of the index condition. The predicate matches the query's
-- "title is not null" (rows without a title are push-only claims, never listed).
create index if not exists notifications_inbox_idx on app.notifications (user_email, id desc) where title is not null;

-- Checked and not added:
--  - app.hubspot_applications (lower(job_id)) for the WhatsApp group view (whatsapp-groups.ts): its
--    filter is "lower(job_id) = any(...) OR job_deal_id IN (subquery)"; the subquery arm can't use an
--    index, so the OR can't become a BitmapOr and the planner keeps the uid index (7 ms, 66 of 3,124
--    rows kept). Worth it only if that query is split into two arms (UNION).
--  - app.job_applications (lower(job_id)): no query filters on it any more (the views read HubSpot
--    applications); the remaining reads take the whole table.
--  - app.crp_requirements (lower(job_id)) for prep resumes / personal prep docs: 290 rows in 48 pages; a
--    sequential scan takes about 0.3 ms.
--  - Past-interview lookups by lower(uid) / phone on app.hubspot_applications and app.company_shares:
--    5 calls in the stats window.
--  - app.notifications unread count: already served by notifications_unread_idx (bitmap, 324 rows).
--  - placement.candidates / candidate_standing / assessment_scores lookups by phone, user id or
--    candidate id: already indexed (unique or partial indexes on those columns).
