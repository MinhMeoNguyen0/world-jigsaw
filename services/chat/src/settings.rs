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
        let url = url.strip_prefix("jdbc:").unwrap_or(url);
        let options: PgConnectOptions = url.parse()?;
        let options = options.username(user).password(password);
        let mut connection = PgConnection::connect_with(&options).await?;
        let settings = Self::read(&mut connection).await;
        let _ = connection.close().await;
        settings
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
