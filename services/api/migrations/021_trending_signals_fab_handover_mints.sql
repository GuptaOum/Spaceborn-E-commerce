-- Trending's "at least three signals" rule summed the weighted score, so one purchase (weight 5) put
-- a product on the shelf for a whole area on its own. Count the events themselves next to the score.
-- Existing buckets start at zero signals; they age out of the one-hour window anyway.
alter table trending_buckets add column signals integer not null default 0 check (signals >= 0);

-- Print jobs get the same cap as catalogue orders on how many delivery codes one job can ever have.
alter table fab_jobs add column handover_otp_mints integer not null default 0;
update fab_jobs set handover_otp_mints = 1 where handover_otp is not null;
