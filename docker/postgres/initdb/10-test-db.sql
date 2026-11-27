-- Runs once, on the first start of an empty data volume.
-- Roles and passwords are not created here: `npm run db:app-role` provisions them in every environment.
CREATE DATABASE zenith_test;
