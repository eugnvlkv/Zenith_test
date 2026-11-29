-- Runs once, on the first start of an empty data volume.
-- No roles or passwords here: migration 0002 creates the runtime role, `yarn db:app-role` sets its password.
CREATE DATABASE zenith_test;
