-- Expand, step 4 of 5: validate the CHECKs added NOT VALID by 0008. Its own transaction on purpose:
-- VALIDATE scans the table under SHARE UPDATE EXCLUSIVE, so v1 keeps reading and writing meanwhile.
-- (Inside 0008 the scan would have held ACCESS EXCLUSIVE for its whole duration.)
SET LOCAL statement_timeout = '30min';
ALTER TABLE subscriptions VALIDATE CONSTRAINT subscriptions_status_check;
ALTER TABLE subscriptions VALIDATE CONSTRAINT subscriptions_pause_check;
