-- Order and print-job emails went to whatever address a Firebase token carried, verified or not, so
-- an account signed up with someone else's address had Spaceborn mail sent to that person. Mail now
-- goes only to addresses Firebase has verified. Existing rows start unverified and are refreshed from
-- the token on each account's next request.
alter table users add column email_verified boolean not null default false;
