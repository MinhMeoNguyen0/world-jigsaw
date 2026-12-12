//! Room settings from the chat service's own database. No message is ever stored there.

use sqlx::Connection;
use sqlx::postgres::{PgConnectOptions, PgConnection};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatSettings {
    pub max_graphemes: usize,
    pub unicode_version: String,
}

impl ChatSettings {
    pub fn new(max_graphemes: usize, unicode_version: &str) -> Self {
        Self {
            max_graphemes,
            unicode_version: unicode_version.to_owned(),
        }
    }

    /// `CHAT_DATABASE_URL` (a `jdbc:postgresql://` or `postgres://` URL), `CHAT_DATABASE_USER`
    /// and `CHAT_DATABASE_PASSWORD`, with the same defaults as before.
    pub async fn from_env(env: &dyn Fn(&str) -> Option<String>) -> anyhow::Result<Self> {
        let url = env("CHAT_DATABASE_URL")
            .unwrap_or_else(|| "postgres://localhost:5433/worldjigsaw_chat".to_owned());
        let user = env("CHAT_DATABASE_USER").unwrap_or_else(|| "worldjigsaw_chat".to_owned());
        let password =
            env("CHAT_DATABASE_PASSWORD").unwrap_or_else(|| "worldjigsaw_chat".to_owned());
        Self::load(&url, &user, &password).await
    }

    pub async fn load(url: &str, user: &str, password: &str) -> anyhow::Result<Self> {
        let options = Self::connect_options(url, user, password)?;
        let mut connection = PgConnection::connect_with(&options).await?;
        let settings = Self::read(&mut connection).await;
        let _ = connection.close().await;
        settings
    }

    /// Credentials in the URL (userinfo or `user`/`password` parameters) take precedence over
    /// `user` and `password`, as with PgJDBC.
    fn connect_options(url: &str, user: &str, password: &str) -> anyhow::Result<PgConnectOptions> {
        let url = url.strip_prefix("jdbc:").unwrap_or(url);
        let parsed = url::Url::parse(url)?;
        let in_query = |name: &str| parsed.query_pairs().any(|(key, _)| key == name);
        let mut options: PgConnectOptions = url.parse()?;
        if parsed.username().is_empty() && !in_query("user") {
            options = options.username(user);
        }
        if parsed.password().is_none() && !in_query("password") {
            options = options.password(password);
        }
        Ok(options)
    }

    async fn read(connection: &mut PgConnection) -> anyhow::Result<Self> {
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS chat_settings (id INTEGER PRIMARY KEY CHECK (id = 1), \
             max_graphemes INTEGER NOT NULL CHECK (max_graphemes = 40), \
             unicode_version VARCHAR(10) NOT NULL CHECK (unicode_version = '15.1'))",
        )
        .execute(&mut *connection)
        .await?;
        let insert = sqlx::query(
            "INSERT INTO chat_settings (id, max_graphemes, unicode_version) SELECT 1, 40, '15.1' \
             WHERE NOT EXISTS (SELECT 1 FROM chat_settings WHERE id = 1)",
        )
        .execute(&mut *connection)
        .await;
        if let Err(error) = insert {
            // Another instance seeded the row first.
            let unique = error
                .as_database_error()
                .and_then(|e| e.code())
                .is_some_and(|code| code == "23505");
            if !unique {
                return Err(error.into());
            }
        }
        let row: Option<(i32, String)> =
            sqlx::query_as("SELECT max_graphemes, unicode_version FROM chat_settings WHERE id = 1")
                .fetch_optional(&mut *connection)
                .await?;
        let (max_graphemes, unicode_version) =
            row.ok_or_else(|| anyhow::anyhow!("Missing chat settings"))?;
        Ok(Self {
            max_graphemes: usize::try_from(max_graphemes)?,
            unicode_version,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_database() -> String {
        std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL")
    }

    #[tokio::test]
    #[ignore = "needs TEST_DATABASE_URL"]
    async fn loads_room_settings_from_separate_database_without_message_storage() {
        let url = test_database();
        let options: PgConnectOptions = url.parse().unwrap();
        let mut db = PgConnection::connect_with(&options).await.unwrap();
        sqlx::query("DROP TABLE IF EXISTS chat_settings")
            .execute(&mut db)
            .await
            .unwrap();
        let user = options.get_username().to_owned();
        let password = url::password(&url);
        let expected = ChatSettings::new(40, "15.1");
        assert_eq!(
            ChatSettings::load(&url, &user, &password).await.unwrap(),
            expected
        );
        assert_eq!(
            ChatSettings::load(&url, &user, &password).await.unwrap(),
            expected
        );
        let jdbc = format!("jdbc:{url}");
        assert_eq!(
            ChatSettings::load(&jdbc, &user, &password).await.unwrap(),
            expected
        );
        let (count,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM chat_settings")
            .fetch_one(&mut db)
            .await
            .unwrap();
        assert_eq!(count, 1);
        assert!(
            sqlx::query("UPDATE chat_settings SET max_graphemes = 41")
                .execute(&mut db)
                .await
                .is_err()
        );
        let tables: Vec<(String,)> = sqlx::query_as(
            "SELECT table_name::text FROM information_schema.tables \
             WHERE table_schema = current_schema() AND table_name LIKE 'chat%'",
        )
        .fetch_all(&mut db)
        .await
        .unwrap();
        assert_eq!(tables, vec![("chat_settings".to_owned(),)]);
    }

    #[tokio::test]
    async fn unavailable_database_prevents_settings_loading() {
        assert!(
            ChatSettings::load("jdbc:postgresql://127.0.0.1:1/missing", "chat", "chat")
                .await
                .is_err()
        );
    }

    /// Accepts one connection as a Postgres server asking for a cleartext password and returns
    /// the `user` from the startup message and the password the client sent.
    async fn capture_credentials(url: &str, user: &str, password: &str) -> (String, String) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let startup = loop {
                let length = socket.read_u32().await.unwrap() as usize;
                let mut body = vec![0; length - 4];
                socket.read_exact(&mut body).await.unwrap();
                if body[..4] == 80877103u32.to_be_bytes() {
                    socket.write_all(b"N").await.unwrap();
                } else {
                    break body;
                }
            };
            let fields: Vec<&[u8]> = startup[4..].split(|&b| b == 0).collect();
            let user = fields
                .chunks(2)
                .find(|pair| pair[0] == b"user")
                .map(|pair| String::from_utf8(pair[1].to_vec()).unwrap())
                .unwrap();
            socket
                .write_all(&[b'R', 0, 0, 0, 8, 0, 0, 0, 3])
                .await
                .unwrap();
            assert_eq!(socket.read_u8().await.unwrap(), b'p');
            let length = socket.read_u32().await.unwrap() as usize;
            let mut body = vec![0; length - 4];
            socket.read_exact(&mut body).await.unwrap();
            body.pop();
            (user, String::from_utf8(body).unwrap())
        });
        let url = url.replace("PORT", &port.to_string());
        assert!(ChatSettings::load(&url, user, password).await.is_err());
        server.await.unwrap()
    }

    #[tokio::test]
    async fn credentials_in_the_url_take_precedence_over_configured_ones() {
        let cases = [
            (
                "postgres://alice:secret@127.0.0.1:PORT/chat",
                ("alice", "secret"),
            ),
            (
                "jdbc:postgresql://127.0.0.1:PORT/chat?user=alice&password=secret",
                ("alice", "secret"),
            ),
            (
                "postgres://alice@127.0.0.1:PORT/chat",
                ("alice", "env-password"),
            ),
            (
                "postgres://127.0.0.1:PORT/chat?password=secret",
                ("env-user", "secret"),
            ),
            (
                "postgres://127.0.0.1:PORT/chat",
                ("env-user", "env-password"),
            ),
        ];
        for (url, (user, password)) in cases {
            assert_eq!(
                capture_credentials(url, "env-user", "env-password").await,
                (user.to_owned(), password.to_owned()),
                "{url}"
            );
        }
    }

    mod url {
        /// The password embedded in a `postgres://user:password@host/db` test URL.
        pub fn password(url: &str) -> String {
            url.split_once("://")
                .and_then(|(_, rest)| rest.split_once('@'))
                .and_then(|(credentials, _)| credentials.split_once(':'))
                .map(|(_, password)| password.to_owned())
                .unwrap_or_default()
        }
    }
}
