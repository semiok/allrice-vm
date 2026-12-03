\set ON_ERROR_STOP on
CREATE DATABASE allrice_ci_template TEMPLATE template0;
\connect allrice_ci_template
CREATE EXTENSION vector WITH SCHEMA public;
CREATE EXTENSION pg_trgm WITH SCHEMA public;
\connect postgres
CREATE DATABASE allrice_ci_1 TEMPLATE allrice_ci_template;
CREATE DATABASE allrice_ci_2 TEMPLATE allrice_ci_template;
