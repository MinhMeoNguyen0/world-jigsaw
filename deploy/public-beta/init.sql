-- Runs only during initialization of this beta's empty Postgres volume.
\getenv game_pw WJ_GAME_PASSWORD
\getenv ddl_pw WJ_MIGRATION_PASSWORD
\getenv chat_pw WJ_CHAT_PASSWORD
CREATE ROLE wj_game LOGIN PASSWORD :'game_pw';
CREATE ROLE wj_migrate LOGIN PASSWORD :'ddl_pw';
CREATE ROLE wj_chat LOGIN PASSWORD :'chat_pw';
CREATE DATABASE wj_game;
CREATE DATABASE wj_chat;
REVOKE ALL ON DATABASE postgres, template1, wj_game, wj_chat FROM PUBLIC;
GRANT CONNECT ON DATABASE wj_game TO wj_game, wj_migrate;
GRANT CONNECT ON DATABASE wj_chat TO wj_chat;

\connect wj_game
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO wj_migrate;
GRANT USAGE ON SCHEMA public TO wj_game;

\connect wj_chat
REVOKE ALL ON SCHEMA public FROM PUBLIC;
-- The relay initializes chat_settings on startup.
GRANT USAGE, CREATE ON SCHEMA public TO wj_chat;
