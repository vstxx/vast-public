#![forbid(unsafe_code)]

use rusqlite::{Connection, ErrorCode, OpenFlags, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::{
    collections::{BTreeMap, HashSet},
    error::Error,
    fs::OpenOptions,
    io::{self, BufRead, BufWriter, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

const MAX_PROFILE: usize = 8 * 1024 * 1024;
const MAX_REQUEST: u64 = 24 * 1024 * 1024;
const MAX_RECORDS: usize = 10_000;
const FORMAT: i64 = 1;
const APPLICATION_ID: i64 = 0x5641_5354;
const COLLECTIONS: &[&str] = &[
    "workspaces",
    "tabGroups",
    "tabs",
    "recentlyClosedTabs",
    "bookmarks",
    "bookmarkFolders",
    "history",
    "downloads",
    "notes",
    "readingList",
    "quickLinks",
    "siteMemory",
    "todos",
    "macros",
    "macroLogs",
    "sessionSnapshots",
];

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn invalid(message: impl Into<String>) -> Box<dyn Error> {
    io::Error::new(io::ErrorKind::InvalidData, message.into()).into()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Action {
    Read,
    Commit,
    Snapshot,
    Checkpoint,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request<'a> {
    action: Action,
    revision: Option<i64>,
    token: Option<String>,
    #[serde(borrow)]
    change: Option<Change<'a>>,
    path: Option<PathBuf>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change<'a> {
    #[serde(borrow)]
    fields: BTreeMap<String, &'a RawValue>,
    remove_fields: Vec<String>,
    #[serde(borrow)]
    collections: BTreeMap<String, Collection<'a>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Collection<'a> {
    #[serde(borrow)]
    put: Vec<(String, &'a RawValue)>,
    remove: Vec<String>,
    order: Option<Vec<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    revision: i64,
    token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    #[serde(flatten)]
    status: Status,
    data: Option<Box<RawValue>>,
}

struct Profile {
    connection: Connection,
}

impl Profile {
    fn open(path: &Path) -> Result<Self> {
        let connection = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        connection.busy_timeout(Duration::from_secs(2))?;
        connection.pragma_update(None, "trusted_schema", "OFF")?;
        let application_id: i64 =
            connection.pragma_query_value(None, "application_id", |row| row.get(0))?;
        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if application_id == 0 && version == 0 {
            let tables: i64 =
                connection.query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get(0))?;
            if tables != 0 {
                return Err(invalid("File is not a Vast profile database."));
            }
        } else if application_id != APPLICATION_ID || version != FORMAT {
            return Err(invalid("Unsupported Vast profile database format."));
        }
        let mode: String = connection.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
        if mode != "wal" {
            return Err(invalid(
                "The profile directory does not support SQLite WAL.",
            ));
        }
        connection.execute_batch(
            "PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY;",
        )?;
        if version == 0 {
            connection.execute_batch(
                "BEGIN IMMEDIATE;
                 CREATE TABLE profile_meta (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL,
                     token TEXT NOT NULL, bytes INTEGER NOT NULL) STRICT;
                 INSERT INTO profile_meta VALUES (1, 0, '', 0);
                 CREATE TABLE profile_fields (name TEXT PRIMARY KEY, json TEXT NOT NULL, bytes INTEGER NOT NULL)
                     WITHOUT ROWID, STRICT;
                 CREATE TABLE profile_order (name TEXT PRIMARY KEY, keys TEXT NOT NULL, bytes INTEGER NOT NULL)
                     WITHOUT ROWID, STRICT;
                 CREATE TABLE profile_records (collection TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL,
                     bytes INTEGER NOT NULL, PRIMARY KEY(collection,id)) WITHOUT ROWID, STRICT;",
            )?;
            for table in ["profile_fields", "profile_records", "profile_order"] {
                connection.execute_batch(&format!(
                    "CREATE TRIGGER {table}_insert AFTER INSERT ON {table} BEGIN
                       UPDATE profile_meta SET bytes = bytes + NEW.bytes WHERE id=1; END;
                     CREATE TRIGGER {table}_update AFTER UPDATE ON {table} BEGIN
                       UPDATE profile_meta SET bytes = bytes + NEW.bytes - OLD.bytes WHERE id=1; END;
                     CREATE TRIGGER {table}_delete AFTER DELETE ON {table} BEGIN
                       UPDATE profile_meta SET bytes = bytes - OLD.bytes WHERE id=1; END;"
                ))?;
            }
            connection.pragma_update(None, "application_id", APPLICATION_ID)?;
            connection.pragma_update(None, "user_version", FORMAT)?;
            connection.execute_batch("COMMIT;")?;
        }
        Ok(Self { connection })
    }

    fn read(&self) -> Result<Snapshot> {
        // One consistent read even if a second helper is open during recovery.
        let transaction = self.connection.unchecked_transaction()?;
        let status = status(&transaction)?;
        let data = if status.revision == 0 {
            None
        } else {
            Some(RawValue::from_string(read_profile(&transaction)?)?)
        };
        transaction.commit()?;
        Ok(Snapshot { status, data })
    }

    fn commit(&mut self, revision: i64, token: String, change: Change<'_>) -> Result<Status> {
        if token.is_empty() || token.len() > 64 || !(0..9_007_199_254_740_991).contains(&revision) {
            return Err(invalid("Invalid profile transaction token."));
        }
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = status(&tx)?;
        if current.revision == revision + 1 && current.token == token {
            return Ok(current);
        }
        if current.revision != revision {
            return Err(invalid(
                "Profile revision changed. Reload the current profile before saving.",
            ));
        }
        if change.fields.len() + change.remove_fields.len() > 256
            || change.collections.len() > COLLECTIONS.len()
        {
            return Err(invalid("Too many changed profile fields."));
        }
        {
            let mut put = tx.prepare_cached(
                "INSERT INTO profile_fields(name,json,bytes) VALUES(?1,?2,?3)
                 ON CONFLICT(name) DO UPDATE SET json=excluded.json, bytes=excluded.bytes",
            )?;
            let mut remove = tx.prepare_cached("DELETE FROM profile_fields WHERE name=?1")?;
            for (name, value) in change.fields {
                validate_field(&name)?;
                let bytes = serde_json::to_string(&name)?.len() + 2 + value.get().len();
                put.execute(params![name, value.get(), bytes as i64])?;
            }
            for name in change.remove_fields {
                validate_field(&name)?;
                remove.execute([name])?;
            }
        }
        for (name, collection) in change.collections {
            if !COLLECTIONS.contains(&name.as_str()) {
                return Err(invalid("Unknown profile collection."));
            }
            apply_collection(&tx, &name, collection)?;
        }
        let bytes: i64 = tx.query_row("SELECT bytes FROM profile_meta WHERE id=1", [], |row| {
            row.get(0)
        })?;
        // The counters count a comma per item. The root has at least one field.
        if !(0..=(MAX_PROFILE as i64 - 2)).contains(&bytes) {
            return Err(invalid("Vast profile is too large to save safely."));
        }
        if revision == 0 {
            let has_header: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM profile_fields WHERE name='schemaVersion')",
                [],
                |row| row.get(0),
            )?;
            if !has_header {
                return Err(invalid(
                    "The first profile transaction requires a profile snapshot.",
                ));
            }
        }
        let next = revision + 1;
        tx.execute(
            "UPDATE profile_meta SET revision=?1, token=?2 WHERE id=1",
            params![next, token],
        )?;
        tx.commit()?;
        Ok(Status {
            revision: next,
            token,
        })
    }

    fn checkpoint(&self) -> Result<()> {
        let busy: i64 =
            self.connection
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
        if busy != 0 {
            return Err(invalid("Could not finish the profile WAL checkpoint."));
        }
        Ok(())
    }
}

fn status(connection: &Connection) -> Result<Status> {
    Ok(connection.query_row(
        "SELECT revision,token FROM profile_meta WHERE id=1",
        [],
        |row| {
            Ok(Status {
                revision: row.get(0)?,
                token: row.get(1)?,
            })
        },
    )?)
}

fn validate_field(name: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > 256
        || name.chars().any(char::is_control)
        || name == "__proto__"
        || COLLECTIONS.contains(&name)
    {
        return Err(invalid("Invalid profile field."));
    }
    Ok(())
}

fn apply_collection(connection: &Connection, name: &str, change: Collection<'_>) -> Result<()> {
    if change.put.len() > MAX_RECORDS || change.remove.len() > MAX_RECORDS {
        return Err(invalid("Too many changed profile records."));
    }
    let Some(keys) = change.order else {
        if !change.remove.is_empty() {
            return Err(invalid(
                "Removing profile records requires an updated order.",
            ));
        }
        let mut update = connection.prepare_cached(
            "UPDATE profile_records SET json=?3,bytes=?4 WHERE collection=?1 AND id=?2",
        )?;
        for (key, value) in change.put {
            if update.execute(params![
                name,
                key,
                value.get(),
                (value.get().len() + 1) as i64
            ])? != 1
            {
                return Err(invalid("Adding profile records requires an updated order."));
            }
        }
        return Ok(());
    };
    let mut remove =
        connection.prepare_cached("DELETE FROM profile_records WHERE collection=?1 AND id=?2")?;
    for key in change.remove {
        remove.execute(params![name, key])?;
    }
    let mut put = connection.prepare_cached(
        "INSERT INTO profile_records(collection,id,json,bytes) VALUES(?1,?2,?3,?4)
         ON CONFLICT(collection,id) DO UPDATE SET json=excluded.json, bytes=excluded.bytes",
    )?;
    for (key, value) in change.put {
        if key.is_empty() || key.len() > 16 * 1024 {
            return Err(invalid("Invalid profile record key."));
        }
        put.execute(params![
            name,
            key,
            value.get(),
            (value.get().len() + 1) as i64
        ])?;
    }
    let count: i64 = connection.query_row(
        "SELECT count(*) FROM profile_records WHERE collection=?1",
        [name],
        |row| row.get(0),
    )?;
    if count > MAX_RECORDS as i64
        || keys.len() != count as usize
        || keys.iter().collect::<HashSet<_>>().len() != keys.len()
    {
        return Err(invalid(
            "Profile collection order does not match its records.",
        ));
    }
    // Drive the join by order keys so each entry can use the primary key lookup.
    // An unrestricted join may scan the JSON list again for every record.
    let keys = serde_json::to_string(&keys)?;
    let matched: i64 = connection.query_row(
        "SELECT count(*) FROM json_each(?1) AS j CROSS JOIN profile_records AS r
         ON r.collection=?2 AND r.id=j.value",
        params![keys, name],
        |row| row.get(0),
    )?;
    if matched != count {
        return Err(invalid("Profile collection contains missing records."));
    }
    let bytes = serde_json::to_string(name)?.len() + 4 - usize::from(count != 0);
    connection.execute(
        "INSERT INTO profile_order(name,keys,bytes) VALUES(?1,?2,?3) ON CONFLICT(name)
         DO UPDATE SET keys=excluded.keys, bytes=excluded.bytes WHERE keys!=excluded.keys",
        params![name, keys, bytes as i64],
    )?;
    Ok(())
}

fn read_profile(connection: &Connection) -> Result<String> {
    let bytes: i64 =
        connection.query_row("SELECT bytes FROM profile_meta WHERE id=1", [], |row| {
            row.get(0)
        })?;
    if !(0..=(MAX_PROFILE as i64 - 2)).contains(&bytes) {
        return Err(invalid("Vast profile is too large to read safely."));
    }
    let mut result = String::with_capacity(bytes as usize + 2);
    result.push('{');
    let mut fields =
        connection.prepare_cached("SELECT name,json FROM profile_fields ORDER BY name")?;
    let mut field_rows = fields.query([])?;
    while let Some(row) = field_rows.next()? {
        let name: String = row.get(0)?;
        let json = row.get_ref(1)?.as_str()?;
        result.push_str(&serde_json::to_string(&name)?);
        result.push(':');
        result.push_str(json);
        result.push(',');
    }
    let mut orders =
        connection.prepare_cached("SELECT name,keys FROM profile_order ORDER BY name")?;
    let mut ordering = orders.query([])?;
    let mut records = connection.prepare_cached(
        "SELECT r.json FROM json_each(?1) AS j CROSS JOIN profile_records AS r
         ON r.collection=?2 AND r.id=j.value ORDER BY j.key",
    )?;
    while let Some(row) = ordering.next()? {
        let name: String = row.get(0)?;
        let keys: String = row.get(1)?;
        result.push_str(&serde_json::to_string(&name)?);
        result.push_str(":[");
        let mut rows = records.query(params![keys, name])?;
        let start = result.len();
        while let Some(record) = rows.next()? {
            result.push_str(record.get_ref(0)?.as_str()?);
            result.push(',');
        }
        if result.len() > start {
            result.pop();
        }
        result.push_str("],");
        if result.len() > MAX_PROFILE {
            return Err(invalid("Vast profile is too large to read safely."));
        }
    }
    if result.ends_with(',') {
        result.pop();
    }
    result.push('}');
    Ok(result)
}

fn reply(output: &mut impl Write, response: impl Serialize) -> Result<()> {
    serde_json::to_writer(&mut *output, &response)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}

fn report_error(output: &mut impl Write, error: &(dyn Error + 'static)) -> Result<()> {
    let code = match error
        .downcast_ref::<rusqlite::Error>()
        .and_then(rusqlite::Error::sqlite_error_code)
    {
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => "corrupt",
        _ => "storage",
    };
    reply(
        output,
        serde_json::json!({ "error": error.to_string(), "code": code }),
    )
}

fn serve(profile: &mut Profile, input: &mut impl BufRead, output: &mut impl Write) -> Result<()> {
    let mut line = Vec::new();
    loop {
        line.clear();
        // Drop the one-time migration buffer before waiting for ordinary saves.
        if line.capacity() > 512 * 1024 {
            line.shrink_to(64 * 1024);
        }
        if (&mut *input)
            .take(MAX_REQUEST + 1)
            .read_until(b'\n', &mut line)?
            == 0
        {
            return Ok(());
        }
        if line.len() as u64 > MAX_REQUEST || !line.ends_with(b"\n") {
            return Err(invalid(
                "Profile request is larger than the protocol limit.",
            ));
        }
        let request = match serde_json::from_slice::<Request<'_>>(&line) {
            Ok(request) => request,
            Err(error) => {
                report_error(output, &error)?;
                continue;
            }
        };
        match request.action {
            Action::Read => respond(output, profile.read())?,
            Action::Commit => {
                let result = match (request.revision, request.token, request.change) {
                    (Some(revision), Some(token), Some(change)) => {
                        profile.commit(revision, token, change)
                    }
                    _ => Err(invalid("Missing profile commit fields.")),
                };
                respond(output, result)?;
            }
            Action::Snapshot => {
                let snapshot = (|| -> Result<usize> {
                    let path = request
                        .path
                        .ok_or_else(|| invalid("Missing profile snapshot path."))?;
                    let data = profile
                        .read()?
                        .data
                        .ok_or_else(|| invalid("Profile has not yet been initialized."))?;
                    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
                    file.write_all(data.get().as_bytes())?;
                    file.write_all(b"\n")?;
                    file.sync_all()?;
                    Ok(data.get().len() + 1)
                })();
                respond(output, snapshot)?;
            }
            Action::Checkpoint => respond(output, profile.checkpoint())?,
        }
    }
}

fn respond<T: Serialize>(output: &mut impl Write, result: Result<T>) -> Result<()> {
    match result {
        Ok(value) => reply(output, value),
        Err(error) => report_error(output, error.as_ref()),
    }
}

fn main() -> std::process::ExitCode {
    let mut args = std::env::args_os().skip(1);
    let Some(argument) = args.next() else {
        return std::process::ExitCode::FAILURE;
    };
    if argument == "--protocol-version" {
        println!("1");
        return std::process::ExitCode::SUCCESS;
    }
    let path = PathBuf::from(argument);
    let mut output = BufWriter::new(io::stdout().lock());
    let result = Profile::open(&path)
        .and_then(|mut profile| serve(&mut profile, &mut io::stdin().lock(), &mut output));
    match result {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            let _ = report_error(&mut output, error.as_ref());
            std::process::ExitCode::FAILURE
        }
    }
}
