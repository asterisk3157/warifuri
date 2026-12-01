// The ledger's tables, as SQL for node:sqlite.
// The meta table holds schema_version, so later versions can migrate an existing file.
// Add a new entry to MIGRATIONS for each change; never edit an entry that has shipped.

export const SCHEMA_VERSION = 26;

const ENUM_STATE = "('ready','running','waiting','deferred','done','discarded')";
const ENUM_MODE = "('ai_worker','human_with_ai','human')";
const ENUM_LOAD = "('heavy','normal','light')";

// review (goals, tasks): a JSON array of problems found when the row was imported from a
// snapshot that broke the rules, or NULL. Cleared by the next write that passes the rules.

// MIGRATIONS[n] takes the database from version n to version n + 1.
export const MIGRATIONS = [
  `
  CREATE TABLE IF NOT EXISTS goals (
    id              TEXT PRIMARY KEY,
    title           TEXT NOT NULL,
    outcome         TEXT,
    due             TEXT,
    due_provisional INTEGER NOT NULL DEFAULT 0 CHECK (due_provisional IN (0, 1)),
    state           TEXT NOT NULL CHECK (state IN ${ENUM_STATE}),
    mode            TEXT NOT NULL CHECK (mode IN ${ENUM_MODE}),
    human_led       INTEGER NOT NULL DEFAULT 0 CHECK (human_led IN (0, 1)),
    profile         TEXT,
    waiting_on      TEXT,
    waiting_for     TEXT,
    result          TEXT,
    reason          TEXT,
    defer_until     TEXT,
    review          TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    closed_at       TEXT
  );

  CREATE TABLE IF NOT EXISTS places (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    profile    TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- One directory per place and device. The device need not have a row in devices: a place
  -- may be registered (or imported) before that device gets its key.
  CREATE TABLE IF NOT EXISTS place_paths (
    place_id TEXT NOT NULL REFERENCES places(id),
    device   TEXT NOT NULL,
    path     TEXT NOT NULL,
    PRIMARY KEY (place_id, device)
  );
  CREATE INDEX IF NOT EXISTS place_paths_device ON place_paths(device);

  CREATE TABLE IF NOT EXISTS tasks (
    id              TEXT PRIMARY KEY,
    title           TEXT NOT NULL,
    body            TEXT,
    done_when       TEXT,
    goal_id         TEXT REFERENCES goals(id),
    state           TEXT NOT NULL CHECK (state IN ${ENUM_STATE}),
    mode            TEXT NOT NULL CHECK (mode IN ${ENUM_MODE}),
    load            TEXT CHECK (load IS NULL OR load IN ${ENUM_LOAD}),
    estimate_min    INTEGER CHECK (estimate_min IS NULL OR estimate_min >= 0),
    due             TEXT,
    due_provisional INTEGER NOT NULL DEFAULT 0 CHECK (due_provisional IN (0, 1)),
    place_id        TEXT REFERENCES places(id),
    waiting_on      TEXT,
    waiting_for     TEXT,
    result          TEXT,
    reason          TEXT,
    defer_until     TEXT,
    next            TEXT,
    delegated       INTEGER NOT NULL DEFAULT 0 CHECK (delegated IN (0, 1)),
    review          TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    closed_at       TEXT
  );
  CREATE INDEX IF NOT EXISTS tasks_goal ON tasks(goal_id);
  CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state);

  CREATE TABLE IF NOT EXISTS blocks (
    before_id  TEXT NOT NULL REFERENCES tasks(id),
    after_id   TEXT NOT NULL REFERENCES tasks(id),
    created_at TEXT NOT NULL,
    PRIMARY KEY (before_id, after_id),
    CHECK (before_id <> after_id)
  );
  CREATE INDEX IF NOT EXISTS blocks_after ON blocks(after_id);

  CREATE TABLE IF NOT EXISTS habits (
    id           TEXT PRIMARY KEY,
    title        TEXT NOT NULL,
    rule         TEXT NOT NULL,
    duration_min INTEGER NOT NULL CHECK (duration_min > 0),
    goal_id      TEXT REFERENCES goals(id),
    active       INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS autonomy (
    kind             TEXT PRIMARY KEY,
    level            TEXT NOT NULL CHECK (level IN ('ask','act_then_tell')),
    approvals_in_row INTEGER NOT NULL DEFAULT 0 CHECK (approvals_in_row >= 0),
    revokes          INTEGER NOT NULL DEFAULT 0 CHECK (revokes >= 0),
    updated_at       TEXT NOT NULL
  );

  -- One row per device (a machine that uses the ledger, whatever harness runs on it).
  -- key_hash is the sha256 of its machine key, or NULL while it has none; revoked_at is set
  -- when its key is revoked, and cleared when a new key is issued.
  CREATE TABLE IF NOT EXISTS devices (
    name       TEXT PRIMARY KEY,
    key_hash   TEXT UNIQUE,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  );

  -- OAuth (warifuri is its own authorization server; GitHub only checks who the person is).
  -- No secret is stored in plain: ids that work as credentials (the pending id kept in the
  -- browser's cookie, the GitHub state, the consent form's CSRF token, codes and tokens) are
  -- kept as sha256 hashes. Clients are public (PKCE, no client secret); metadata is the
  -- registration as JSON.
  CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id  TEXT PRIMARY KEY,
    metadata   TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  -- An authorization request waiting for the GitHub login and the consent page (10 minutes).
  CREATE TABLE IF NOT EXISTS oauth_pending (
    id_hash           TEXT PRIMARY KEY,
    client_id         TEXT NOT NULL REFERENCES oauth_clients(client_id),
    redirect_uri      TEXT NOT NULL,
    code_challenge    TEXT NOT NULL,
    scopes            TEXT NOT NULL,
    state             TEXT,
    github_state_hash TEXT,
    github_login      TEXT,
    csrf_hash         TEXT,
    created_at        TEXT NOT NULL,
    expires_at        TEXT NOT NULL
  );

  -- Single-use authorization codes (10 minutes). family names the tokens issued from the code,
  -- so that a second use of the code can revoke them.
  CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash      TEXT PRIMARY KEY,
    client_id      TEXT NOT NULL REFERENCES oauth_clients(client_id),
    redirect_uri   TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    device         TEXT NOT NULL REFERENCES devices(name),
    scopes         TEXT NOT NULL,
    family         TEXT,
    created_at     TEXT NOT NULL,
    expires_at     TEXT NOT NULL,
    used_at        TEXT
  );

  -- Access and refresh tokens. A family is one grant: the tokens from one code and every
  -- refresh after it.
  CREATE TABLE IF NOT EXISTS oauth_tokens (
    hash       TEXT PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('access','refresh')),
    client_id  TEXT NOT NULL REFERENCES oauth_clients(client_id),
    device     TEXT NOT NULL REFERENCES devices(name),
    family     TEXT NOT NULL,
    scopes     TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens(family);
  CREATE INDEX IF NOT EXISTS oauth_tokens_client ON oauth_tokens(client_id);

  -- 着手: which task a device is working on, in which place, since when. A task is held in
  -- one place at most, and a device holds at most one task per place (NULL: no place).
  CREATE TABLE IF NOT EXISTS holds (
    task_id  TEXT PRIMARY KEY REFERENCES tasks(id),
    device   TEXT NOT NULL REFERENCES devices(name),
    place_id TEXT REFERENCES places(id),
    since    TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS holds_device_place ON holds(device, ifnull(place_id, ''));

  CREATE TABLE IF NOT EXISTS records (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT NOT NULL,
    actor     TEXT NOT NULL CHECK (length(actor) > 0),
    device    TEXT,
    entity    TEXT NOT NULL CHECK (entity IN ('goal','task','habit','place','block','autonomy','import','device','oauth')),
    entity_id TEXT NOT NULL,
    action    TEXT NOT NULL,
    changes   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS records_entity ON records(entity_id);

  -- Records are append-only.
  CREATE TRIGGER IF NOT EXISTS records_no_update BEFORE UPDATE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS records_no_delete BEFORE DELETE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  `,
  `
  -- Small values the server keeps for itself, one per key. github_id: the numeric GitHub id
  -- of the person allowed to log in, pinned at the first login that matched the login name.
  CREATE TABLE IF NOT EXISTS settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  -- Records may also name 'knowledge': a note written to a profile's knowledge or inbox. The
  -- CHECK cannot be changed in place, so the table is rebuilt with its rows and ids; its
  -- triggers move with the old table and are dropped with it, then made again.
  ALTER TABLE records RENAME TO records_v2;
  CREATE TABLE records (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT NOT NULL,
    actor     TEXT NOT NULL CHECK (length(actor) > 0),
    device    TEXT,
    entity    TEXT NOT NULL CHECK (entity IN ('goal','task','habit','place','block','autonomy','import','device','oauth','knowledge')),
    entity_id TEXT NOT NULL,
    action    TEXT NOT NULL,
    changes   TEXT NOT NULL
  );
  INSERT INTO records (id, at, actor, device, entity, entity_id, action, changes)
    SELECT id, at, actor, device, entity, entity_id, action, changes FROM records_v2;
  DROP TABLE records_v2;
  CREATE INDEX IF NOT EXISTS records_entity ON records(entity_id);
  CREATE TRIGGER IF NOT EXISTS records_no_update BEFORE UPDATE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS records_no_delete BEFORE DELETE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  `,
  `
  -- 予定: time given to a task, a habit, or a fixed appointment (原則3: the task is the
  -- source, the booking may be moved or removed). Times are UTC ISO strings ending in Z, so
  -- they compare as text. A booking of a task or habit names it; a fixed one has only a title.
  CREATE TABLE IF NOT EXISTS bookings (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('task','habit','fixed')),
    task_id    TEXT REFERENCES tasks(id),
    habit_id   TEXT REFERENCES habits(id),
    starts_at  TEXT NOT NULL,
    ends_at    TEXT NOT NULL,
    note       TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (ends_at > starts_at)
  );
  CREATE INDEX IF NOT EXISTS bookings_starts ON bookings(starts_at);
  CREATE INDEX IF NOT EXISTS bookings_task ON bookings(task_id);

  -- When the device last called the server with its key or a login token (kept at most once
  -- a minute, so it is not written on every call).
  ALTER TABLE devices ADD COLUMN last_seen_at TEXT;

  -- Records may also name 'booking'. The table is rebuilt as in version 3.
  ALTER TABLE records RENAME TO records_v3;
  CREATE TABLE records (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT NOT NULL,
    actor     TEXT NOT NULL CHECK (length(actor) > 0),
    device    TEXT,
    entity    TEXT NOT NULL CHECK (entity IN ('goal','task','habit','place','block','autonomy','import','device','oauth','knowledge','booking')),
    entity_id TEXT NOT NULL,
    action    TEXT NOT NULL,
    changes   TEXT NOT NULL
  );
  INSERT INTO records (id, at, actor, device, entity, entity_id, action, changes)
    SELECT id, at, actor, device, entity, entity_id, action, changes FROM records_v3;
  DROP TABLE records_v3;
  CREATE INDEX IF NOT EXISTS records_entity ON records(entity_id);
  CREATE TRIGGER IF NOT EXISTS records_no_update BEFORE UPDATE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS records_no_delete BEFORE DELETE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  `,
  `
  -- Records may also name 'settings': a change of the person's settings kept in the settings
  -- table (such as the profile the Web screens show). The table is rebuilt as in version 3.
  ALTER TABLE records RENAME TO records_v4;
  CREATE TABLE records (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT NOT NULL,
    actor     TEXT NOT NULL CHECK (length(actor) > 0),
    device    TEXT,
    entity    TEXT NOT NULL CHECK (entity IN ('goal','task','habit','place','block','autonomy','import','device','oauth','knowledge','booking','settings')),
    entity_id TEXT NOT NULL,
    action    TEXT NOT NULL,
    changes   TEXT NOT NULL
  );
  INSERT INTO records (id, at, actor, device, entity, entity_id, action, changes)
    SELECT id, at, actor, device, entity, entity_id, action, changes FROM records_v4;
  DROP TABLE records_v4;
  CREATE INDEX IF NOT EXISTS records_entity ON records(entity_id);
  CREATE TRIGGER IF NOT EXISTS records_no_update BEFORE UPDATE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS records_no_delete BEFORE DELETE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  `,
  `
  -- Where a booking came from or was copied to: source names the outside calendar (such as
  -- google-calendar), external_id the event there. A pair names one booking, so importing the
  -- same event again finds it; external_id is never set without source (rules.mjs).
  ALTER TABLE bookings ADD COLUMN source TEXT;
  ALTER TABLE bookings ADD COLUMN external_id TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS bookings_external ON bookings(source, external_id) WHERE external_id IS NOT NULL;
  `,
  `
  -- 報告: what the secretary wrote for the person to read (the nightly check, the morning
  -- summary, the inbox tidy-up). Reports are only added, never changed; device is the writer's.
  CREATE TABLE IF NOT EXISTS reports (
    id         TEXT PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('nightly','morning','inbox')),
    title      TEXT NOT NULL,
    body       TEXT NOT NULL,
    device     TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS reports_created ON reports(created_at);

  -- Records may also name 'report'. The table is rebuilt as in version 3.
  ALTER TABLE records RENAME TO records_v6;
  CREATE TABLE records (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT NOT NULL,
    actor     TEXT NOT NULL CHECK (length(actor) > 0),
    device    TEXT,
    entity    TEXT NOT NULL CHECK (entity IN ('goal','task','habit','place','block','autonomy','import','device','oauth','knowledge','booking','settings','report')),
    entity_id TEXT NOT NULL,
    action    TEXT NOT NULL,
    changes   TEXT NOT NULL
  );
  INSERT INTO records (id, at, actor, device, entity, entity_id, action, changes)
    SELECT id, at, actor, device, entity, entity_id, action, changes FROM records_v6;
  DROP TABLE records_v6;
  CREATE INDEX IF NOT EXISTS records_entity ON records(entity_id);
  CREATE TRIGGER IF NOT EXISTS records_no_update BEFORE UPDATE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS records_no_delete BEFORE DELETE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  `,
  `
  -- 会話: a thread holds messages between the person and the secretary (one thread of kind
  -- 'secretary' for now). The Web screen, and later other ways in, show the same rows.
  -- runner says how a turn is answered: 'resume' runs claude -p --resume <session_id> for each
  -- turn; 'resident' (a long-running session, not built yet) would keep the same messages and
  -- session_id. seen_until: the last message given to the session, so the next turn knows
  -- what came after it.
  CREATE TABLE IF NOT EXISTS threads (
    id         TEXT PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('secretary')),
    title      TEXT NOT NULL,
    runner     TEXT NOT NULL DEFAULT 'resume' CHECK (runner IN ('resume','resident')),
    session_id TEXT,
    seen_until TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS threads_kind ON threads(kind);

  -- A message: from the person (user), the secretary, or warifuri itself (system). A proposal
  -- is a secretary's message with kind 'proposal': the autonomy kind it falls under, a title,
  -- the goal or task it is about, and its state (open, then approved, changed or refused, with
  -- the person's words in answer). done_at is set when the secretary has carried it out.
  CREATE TABLE IF NOT EXISTS messages (
    id            TEXT PRIMARY KEY,
    thread_id     TEXT NOT NULL REFERENCES threads(id),
    role          TEXT NOT NULL CHECK (role IN ('user','secretary','system')),
    kind          TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text','proposal')),
    body          TEXT NOT NULL,
    title         TEXT,
    autonomy_kind TEXT,
    about         TEXT,
    state         TEXT CHECK (state IS NULL OR state IN ('open','approved','changed','refused')),
    answer        TEXT,
    answered_at   TEXT,
    done_at       TEXT,
    done_note     TEXT,
    actor         TEXT NOT NULL,
    device        TEXT,
    created_at    TEXT NOT NULL,
    CHECK ((kind = 'proposal') = (state IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, created_at);
  CREATE INDEX IF NOT EXISTS messages_state ON messages(state) WHERE state IS NOT NULL;

  -- Records may also name 'thread' and 'message'. The table is rebuilt as in version 3.
  ALTER TABLE records RENAME TO records_v7;
  CREATE TABLE records (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT NOT NULL,
    actor     TEXT NOT NULL CHECK (length(actor) > 0),
    device    TEXT,
    entity    TEXT NOT NULL CHECK (entity IN ('goal','task','habit','place','block','autonomy','import','device','oauth','knowledge','booking','settings','report','thread','message')),
    entity_id TEXT NOT NULL,
    action    TEXT NOT NULL,
    changes   TEXT NOT NULL
  );
  INSERT INTO records (id, at, actor, device, entity, entity_id, action, changes)
    SELECT id, at, actor, device, entity, entity_id, action, changes FROM records_v7;
  DROP TABLE records_v7;
  CREATE INDEX IF NOT EXISTS records_entity ON records(entity_id);
  CREATE TRIGGER IF NOT EXISTS records_no_update BEFORE UPDATE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS records_no_delete BEFORE DELETE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  `,
  `
  -- スレッド、質問、添付. A thread is the secretary's conversation ('secretary', one) or a
  -- thread started from one of its messages ('sub', one per message: parent_id). read_until is
  -- the last message the person has seen in it (for 未読 N件); pending_options the reply
  -- buttons the secretary asked for in the turn going on, moved onto its reply when it is stored.
  -- A message gains kinds: 'ask' (the secretary's questions, with state open, later or
  -- answered), 'answer' (the person's answer to one), 'trigger' (warifuri's 朝の時間です into
  -- the conversation) and 'digest' (what was said in a thread, for the main session). data
  -- holds what each kind needs as JSON (questions and answers, steps, reply buttons, files).
  -- The two tables are rebuilt, messages first, so that the reference between them follows.
  DROP INDEX IF EXISTS threads_kind;
  DROP INDEX IF EXISTS messages_thread;
  DROP INDEX IF EXISTS messages_state;
  ALTER TABLE messages RENAME TO messages_v8;
  ALTER TABLE threads RENAME TO threads_v8;
  CREATE TABLE threads (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL CHECK (kind IN ('secretary','sub')),
    title           TEXT NOT NULL,
    runner          TEXT NOT NULL DEFAULT 'resume' CHECK (runner IN ('resume','resident')),
    session_id      TEXT,
    seen_until      TEXT,
    parent_id       TEXT UNIQUE REFERENCES messages(id),
    read_until      TEXT,
    pending_options TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    CHECK ((kind = 'sub') = (parent_id IS NOT NULL))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS threads_kind ON threads(kind) WHERE kind = 'secretary';
  CREATE TABLE messages (
    id            TEXT PRIMARY KEY,
    thread_id     TEXT NOT NULL REFERENCES threads(id),
    role          TEXT NOT NULL CHECK (role IN ('user','secretary','system')),
    kind          TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text','proposal','ask','answer','trigger','digest')),
    body          TEXT NOT NULL,
    title         TEXT,
    autonomy_kind TEXT,
    about         TEXT,
    state         TEXT CHECK (state IS NULL OR state IN ('open','approved','changed','refused','later','answered')),
    answer        TEXT,
    answered_at   TEXT,
    done_at       TEXT,
    done_note     TEXT,
    data          TEXT,
    actor         TEXT NOT NULL,
    device        TEXT,
    created_at    TEXT NOT NULL,
    CHECK ((kind IN ('proposal','ask')) = (state IS NOT NULL))
  );
  INSERT INTO threads (id, kind, title, runner, session_id, seen_until, created_at, updated_at)
    SELECT id, kind, title, runner, session_id, seen_until, created_at, updated_at FROM threads_v8;
  INSERT INTO messages (id, thread_id, role, kind, body, title, autonomy_kind, about, state, answer, answered_at, done_at, done_note, actor, device, created_at)
    SELECT id, thread_id, role, kind, body, title, autonomy_kind, about, state, answer, answered_at, done_at, done_note, actor, device, created_at FROM messages_v8 ORDER BY rowid;
  DROP TABLE messages_v8;
  DROP TABLE threads_v8;
  CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, created_at);
  CREATE INDEX IF NOT EXISTS messages_state ON messages(state) WHERE state IS NOT NULL;

  -- A file the person sent with a message: kept under the data directory (secretary/uploads,
  -- owner-only), named by its id; here its name, type, size and hash, and the message it went
  -- with (NULL until the message is sent).
  CREATE TABLE IF NOT EXISTS attachments (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL,
    size       INTEGER NOT NULL CHECK (size >= 0),
    sha256     TEXT NOT NULL,
    message_id TEXT REFERENCES messages(id),
    device     TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS attachments_message ON attachments(message_id);

  -- Records may also name 'attachment'. The table is rebuilt as in version 3.
  ALTER TABLE records RENAME TO records_v8;
  CREATE TABLE records (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT NOT NULL,
    actor     TEXT NOT NULL CHECK (length(actor) > 0),
    device    TEXT,
    entity    TEXT NOT NULL CHECK (entity IN ('goal','task','habit','place','block','autonomy','import','device','oauth','knowledge','booking','settings','report','thread','message','attachment')),
    entity_id TEXT NOT NULL,
    action    TEXT NOT NULL,
    changes   TEXT NOT NULL
  );
  INSERT INTO records (id, at, actor, device, entity, entity_id, action, changes)
    SELECT id, at, actor, device, entity, entity_id, action, changes FROM records_v8;
  DROP TABLE records_v8;
  CREATE INDEX IF NOT EXISTS records_entity ON records(entity_id);
  CREATE TRIGGER IF NOT EXISTS records_no_update BEFORE UPDATE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS records_no_delete BEFORE DELETE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  `,

  // 9 -> 10: a booking may say where it is and who made it (an outside event's location and
  // organizer, such as an email address).
  `
  ALTER TABLE bookings ADD COLUMN location TEXT;
  ALTER TABLE bookings ADD COLUMN organizer TEXT;
  `,

  // 10 -> 11: the calendar the secretary asked to show under the reply it is writing (from,
  // to and the bookings to outline, as JSON), moved onto its reply like pending_options.
  `
  ALTER TABLE threads ADD COLUMN pending_calendar TEXT;
  `,

  // 11 -> 12: 人 (people.mjs). One row per person with the fields every profile they are in
  // sees; the profiles they are in; per profile, free items and facts learned (a fact with no
  // person yet has person_id NULL); and links to goals, tasks and bookings. Everything about a
  // person goes with the person (ON DELETE CASCADE), so forgetting them deletes it all.
  // Records may also name 'person' (the table is rebuilt as in version 3); they keep which
  // fields changed, never the values.
  `
  CREATE TABLE IF NOT EXISTS people (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL CHECK (length(name) > 0),
    aliases     TEXT NOT NULL DEFAULT '[]',
    email       TEXT,
    phone       TEXT,
    affiliation TEXT,
    role        TEXT,
    birthday    TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS people_email ON people(email) WHERE email IS NOT NULL;

  CREATE TABLE IF NOT EXISTS person_profiles (
    person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    profile   TEXT NOT NULL,
    PRIMARY KEY (person_id, profile)
  );
  CREATE INDEX IF NOT EXISTS person_profiles_profile ON person_profiles(profile);

  CREATE TABLE IF NOT EXISTS person_items (
    person_id  TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    profile    TEXT NOT NULL,
    label      TEXT NOT NULL,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (person_id, profile, label)
  );

  CREATE TABLE IF NOT EXISTS person_memos (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id  TEXT REFERENCES people(id) ON DELETE CASCADE,
    profile    TEXT NOT NULL,
    text       TEXT NOT NULL,
    kind       TEXT NOT NULL DEFAULT 'その他' CHECK (kind IN ('やりとり','接し方','その他')),
    mark       TEXT CHECK (mark IS NULL OR mark IN ('本人の言葉','未確認')),
    source     TEXT,
    learned_on TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS person_memos_person ON person_memos(person_id);
  CREATE INDEX IF NOT EXISTS person_memos_profile ON person_memos(profile);

  CREATE TABLE IF NOT EXISTS person_links (
    person_id  TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('goal','task','booking')),
    target_id  TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (person_id, kind, target_id)
  );
  CREATE INDEX IF NOT EXISTS person_links_target ON person_links(target_id);

  ALTER TABLE records RENAME TO records_v11;
  CREATE TABLE records (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT NOT NULL,
    actor     TEXT NOT NULL CHECK (length(actor) > 0),
    device    TEXT,
    entity    TEXT NOT NULL CHECK (entity IN ('goal','task','habit','place','block','autonomy','import','device','oauth','knowledge','booking','settings','report','thread','message','attachment','person')),
    entity_id TEXT NOT NULL,
    action    TEXT NOT NULL,
    changes   TEXT NOT NULL
  );
  INSERT INTO records (id, at, actor, device, entity, entity_id, action, changes)
    SELECT id, at, actor, device, entity, entity_id, action, changes FROM records_v11;
  DROP TABLE records_v11;
  CREATE INDEX IF NOT EXISTS records_entity ON records(entity_id);
  CREATE TRIGGER IF NOT EXISTS records_no_update BEFORE UPDATE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS records_no_delete BEFORE DELETE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  `,

  // 12 -> 13: where a task can be done (only_at: 'home' for only at home, NULL for anywhere),
  // and the order the person gave (priority: 1 first, NULL for none said).
  `
  ALTER TABLE tasks ADD COLUMN only_at TEXT CHECK (only_at IS NULL OR only_at IN ('home'));
  ALTER TABLE tasks ADD COLUMN priority INTEGER CHECK (priority IS NULL OR priority >= 1);
  `,

  // 13 -> 14: エージェントの欄. A thread may be of kind 'agent': the one place where agents'
  // requests (ask_secretary) and the secretary's replies to them are kept, apart from the
  // conversation with the person. The kind is in a CHECK, so threads is rebuilt; messages and
  // attachments point at it, so they are rebuilt with it, as in version 8.
  `
  PRAGMA defer_foreign_keys = ON;
  DROP INDEX IF EXISTS threads_kind;
  DROP INDEX IF EXISTS messages_thread;
  DROP INDEX IF EXISTS messages_state;
  DROP INDEX IF EXISTS attachments_message;
  ALTER TABLE attachments RENAME TO attachments_v13;
  ALTER TABLE messages RENAME TO messages_v13;
  ALTER TABLE threads RENAME TO threads_v13;
  CREATE TABLE threads (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL CHECK (kind IN ('secretary','sub','agent')),
    title           TEXT NOT NULL,
    runner          TEXT NOT NULL DEFAULT 'resume' CHECK (runner IN ('resume','resident')),
    session_id      TEXT,
    seen_until      TEXT,
    parent_id       TEXT UNIQUE REFERENCES messages(id),
    read_until      TEXT,
    pending_options TEXT,
    pending_calendar TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    CHECK ((kind = 'sub') = (parent_id IS NOT NULL))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS threads_kind ON threads(kind) WHERE kind IN ('secretary','agent');
  CREATE TABLE messages (
    id            TEXT PRIMARY KEY,
    thread_id     TEXT NOT NULL REFERENCES threads(id),
    role          TEXT NOT NULL CHECK (role IN ('user','secretary','system')),
    kind          TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text','proposal','ask','answer','trigger','digest')),
    body          TEXT NOT NULL,
    title         TEXT,
    autonomy_kind TEXT,
    about         TEXT,
    state         TEXT CHECK (state IS NULL OR state IN ('open','approved','changed','refused','later','answered')),
    answer        TEXT,
    answered_at   TEXT,
    done_at       TEXT,
    done_note     TEXT,
    data          TEXT,
    actor         TEXT NOT NULL,
    device        TEXT,
    created_at    TEXT NOT NULL,
    CHECK ((kind IN ('proposal','ask')) = (state IS NOT NULL))
  );
  CREATE TABLE attachments (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL,
    size       INTEGER NOT NULL CHECK (size >= 0),
    sha256     TEXT NOT NULL,
    message_id TEXT REFERENCES messages(id),
    device     TEXT,
    created_at TEXT NOT NULL
  );
  INSERT INTO threads (id, kind, title, runner, session_id, seen_until, parent_id, read_until, pending_options, pending_calendar, created_at, updated_at)
    SELECT id, kind, title, runner, session_id, seen_until, parent_id, read_until, pending_options, pending_calendar, created_at, updated_at FROM threads_v13;
  INSERT INTO messages (id, thread_id, role, kind, body, title, autonomy_kind, about, state, answer, answered_at, done_at, done_note, data, actor, device, created_at)
    SELECT id, thread_id, role, kind, body, title, autonomy_kind, about, state, answer, answered_at, done_at, done_note, data, actor, device, created_at FROM messages_v13 ORDER BY rowid;
  INSERT INTO attachments (id, name, type, size, sha256, message_id, device, created_at)
    SELECT id, name, type, size, sha256, message_id, device, created_at FROM attachments_v13 ORDER BY rowid;
  DROP TABLE attachments_v13;
  DROP TABLE messages_v13;
  DROP TABLE threads_v13;
  CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, created_at);
  CREATE INDEX IF NOT EXISTS messages_state ON messages(state) WHERE state IS NOT NULL;
  CREATE INDEX IF NOT EXISTS attachments_message ON attachments(message_id);
  `,
  // 14 → 15: the copies of GitHub's pull requests and issues (github.mjs), one row each, as
  // the webhook last told them. key is owner/repo#number in lower case. GitHub stays the
  // original: the rows are replaced as events come and are not written to the records.
  `
  CREATE TABLE github_items (
    key         TEXT PRIMARY KEY,
    owner       TEXT NOT NULL,
    repo        TEXT NOT NULL,
    number      INTEGER NOT NULL CHECK (number > 0),
    kind        TEXT NOT NULL CHECK (kind IN ('pr','issue')),
    title       TEXT NOT NULL,
    state       TEXT NOT NULL CHECK (state IN ('open','closed','merged')),
    draft       INTEGER NOT NULL DEFAULT 0 CHECK (draft IN (0, 1)),
    url         TEXT NOT NULL,
    branch      TEXT,
    author      TEXT,
    assignees   TEXT NOT NULL DEFAULT '[]',
    reviewers   TEXT NOT NULL DEFAULT '[]',
    updated_at  TEXT NOT NULL,
    closed_at   TEXT,
    received_at TEXT NOT NULL
  );
  CREATE INDEX github_items_updated ON github_items(updated_at);
  `,
  // 15 → 16: 人 hold a mark of certainty on their columns, as memos do. people.unverified is a
  // JSON array of the fixed fields (aliases, email, phone, affiliation, role, birthday) whose
  // value is a guess (未確認) and not yet checked with the person; person_items.unverified is 1
  // for a free column that is. Rows from before are all checked values (as they were shown).
  `
  ALTER TABLE people ADD COLUMN unverified TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE person_items ADD COLUMN unverified INTEGER NOT NULL DEFAULT 0 CHECK (unverified IN (0, 1));
  `,
  // 16 → 17: 移動. A booking may be of kind 'travel': the time on the way between two places,
  // put in by warifuri (the secretary) before and after a booking somewhere else, and moved by
  // it as the plan changes. The kind is in a CHECK, so bookings is rebuilt with its rows; no
  // table points at it.
  `
  DROP INDEX IF EXISTS bookings_starts;
  DROP INDEX IF EXISTS bookings_task;
  DROP INDEX IF EXISTS bookings_external;
  ALTER TABLE bookings RENAME TO bookings_v16;
  CREATE TABLE bookings (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('task','habit','fixed','travel')),
    task_id     TEXT REFERENCES tasks(id),
    habit_id    TEXT REFERENCES habits(id),
    starts_at   TEXT NOT NULL,
    ends_at     TEXT NOT NULL,
    note        TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    source      TEXT,
    external_id TEXT,
    location    TEXT,
    organizer   TEXT,
    CHECK (ends_at > starts_at)
  );
  INSERT INTO bookings (id, title, kind, task_id, habit_id, starts_at, ends_at, note, created_at, updated_at, source, external_id, location, organizer)
    SELECT id, title, kind, task_id, habit_id, starts_at, ends_at, note, created_at, updated_at, source, external_id, location, organizer FROM bookings_v16;
  DROP TABLE bookings_v16;
  CREATE INDEX bookings_starts ON bookings(starts_at);
  CREATE INDEX bookings_task ON bookings(task_id);
  CREATE UNIQUE INDEX bookings_external ON bookings(source, external_id) WHERE external_id IS NOT NULL;
  `,
  // 17 → 18: a question of the secretary (ask) may be withdrawn ('withdrawn'): its answer
  // came another way (the person told an agent, the task was closed), so it is no longer
  // asked. The state is in a CHECK, so messages is rebuilt; threads and attachments point at
  // it, so they are rebuilt with it, as in version 14.
  `
  PRAGMA defer_foreign_keys = ON;
  DROP INDEX IF EXISTS threads_kind;
  DROP INDEX IF EXISTS messages_thread;
  DROP INDEX IF EXISTS messages_state;
  DROP INDEX IF EXISTS attachments_message;
  ALTER TABLE attachments RENAME TO attachments_v17;
  ALTER TABLE messages RENAME TO messages_v17;
  ALTER TABLE threads RENAME TO threads_v17;
  CREATE TABLE threads (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL CHECK (kind IN ('secretary','sub','agent')),
    title           TEXT NOT NULL,
    runner          TEXT NOT NULL DEFAULT 'resume' CHECK (runner IN ('resume','resident')),
    session_id      TEXT,
    seen_until      TEXT,
    parent_id       TEXT UNIQUE REFERENCES messages(id),
    read_until      TEXT,
    pending_options TEXT,
    pending_calendar TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    CHECK ((kind = 'sub') = (parent_id IS NOT NULL))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS threads_kind ON threads(kind) WHERE kind IN ('secretary','agent');
  CREATE TABLE messages (
    id            TEXT PRIMARY KEY,
    thread_id     TEXT NOT NULL REFERENCES threads(id),
    role          TEXT NOT NULL CHECK (role IN ('user','secretary','system')),
    kind          TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text','proposal','ask','answer','trigger','digest')),
    body          TEXT NOT NULL,
    title         TEXT,
    autonomy_kind TEXT,
    about         TEXT,
    state         TEXT CHECK (state IS NULL OR state IN ('open','approved','changed','refused','later','answered','withdrawn')),
    answer        TEXT,
    answered_at   TEXT,
    done_at       TEXT,
    done_note     TEXT,
    data          TEXT,
    actor         TEXT NOT NULL,
    device        TEXT,
    created_at    TEXT NOT NULL,
    CHECK ((kind IN ('proposal','ask')) = (state IS NOT NULL))
  );
  CREATE TABLE attachments (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL,
    size       INTEGER NOT NULL CHECK (size >= 0),
    sha256     TEXT NOT NULL,
    message_id TEXT REFERENCES messages(id),
    device     TEXT,
    created_at TEXT NOT NULL
  );
  INSERT INTO threads (id, kind, title, runner, session_id, seen_until, parent_id, read_until, pending_options, pending_calendar, created_at, updated_at)
    SELECT id, kind, title, runner, session_id, seen_until, parent_id, read_until, pending_options, pending_calendar, created_at, updated_at FROM threads_v17;
  INSERT INTO messages (id, thread_id, role, kind, body, title, autonomy_kind, about, state, answer, answered_at, done_at, done_note, data, actor, device, created_at)
    SELECT id, thread_id, role, kind, body, title, autonomy_kind, about, state, answer, answered_at, done_at, done_note, data, actor, device, created_at FROM messages_v17 ORDER BY rowid;
  INSERT INTO attachments (id, name, type, size, sha256, message_id, device, created_at)
    SELECT id, name, type, size, sha256, message_id, device, created_at FROM attachments_v17 ORDER BY rowid;
  DROP TABLE attachments_v17;
  DROP TABLE messages_v17;
  DROP TABLE threads_v17;
  CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, created_at);
  CREATE INDEX IF NOT EXISTS messages_state ON messages(state) WHERE state IS NOT NULL;
  CREATE INDEX IF NOT EXISTS attachments_message ON attachments(message_id);
  `,
  `
  -- What a guest device (an AI outside, such as one in someone else's cloud) may see and write:
  -- JSON { profiles, hide, write } (src/ledger/scope.mjs), or NULL for an agent or the secretary.
  ALTER TABLE devices ADD COLUMN scope TEXT;
  `,
  // 19 → 20: 下調べ (prep). What an AI (an agent, or a guest such as one in another cloud) found
  // out ahead of the person, written back to a task: a summary, the artifacts ({ label, url } as
  // JSON) and what is still unknown (JSON array of lines), and what it would do next. Only
  // added; the task's own row is not changed. Each one is also in the records, as the task's
  // 'prep', so it stays there if a snapshot drops the task.
  `
  CREATE TABLE preps (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id    TEXT NOT NULL REFERENCES tasks(id),
    actor      TEXT NOT NULL CHECK (length(actor) > 0),
    device     TEXT,
    summary    TEXT NOT NULL CHECK (length(summary) > 0),
    artifacts  TEXT NOT NULL DEFAULT '[]',
    unknowns   TEXT NOT NULL DEFAULT '[]',
    next       TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX preps_task ON preps(task_id, created_at);
  `,
  // 20 → 21: 下調べ を頼む印と、下調べへの評価. tasks.prep_wanted_at: when someone asked for a
  // 下調べ of the task (NULL: not asked). preps.rating: what the person made of it (useful,
  // duplicate: it was already known, off: not what was wanted), with a line why (rating_note),
  // who and when. NULL: not rated.
  `
  ALTER TABLE tasks ADD COLUMN prep_wanted_at TEXT;
  ALTER TABLE preps ADD COLUMN rating TEXT CHECK (rating IS NULL OR rating IN ('useful','duplicate','off'));
  ALTER TABLE preps ADD COLUMN rating_note TEXT;
  ALTER TABLE preps ADD COLUMN rated_by TEXT;
  ALTER TABLE preps ADD COLUMN rated_at TEXT;
  `,
  // 21 → 22: 外の AI が持つタスク. tasks.cloud_ok: 1 when the task can be done in an AI's own
  // cloud, with nothing on the person's devices (クラウドでできる; 0 by default). holds.expires_at:
  // when a hold ends by itself (a guest's hold, which has no place); NULL: it does not.
  `
  ALTER TABLE tasks ADD COLUMN cloud_ok INTEGER NOT NULL DEFAULT 0 CHECK (cloud_ok IN (0, 1));
  ALTER TABLE holds ADD COLUMN expires_at TEXT;
  `,
  // 22 → 23: 確認待ち (checks). What an AI finished and the person has yet to look at: a task an
  // AI outside closed, a pull request, a change put on a server, a draft of a mail, a task made
  // from something that came from outside. The person says OK or sends it back (戻す).
  // tasks.unverified: 1 while a task made from text that came from outside (a mail, a page) has
  // not been seen by the person (外から・未確認, 原則19); nobody starts it until then.
  // Records may also name 'check' (the table is rebuilt as in version 3).
  `
  ALTER TABLE tasks ADD COLUMN unverified INTEGER NOT NULL DEFAULT 0 CHECK (unverified IN (0, 1));
  CREATE TABLE checks (
    id          TEXT PRIMARY KEY,
    kind        TEXT NOT NULL CHECK (kind IN ('closed','pr','deploy','draft','outside','other')),
    title       TEXT NOT NULL CHECK (length(title) > 0),
    body        TEXT,
    url         TEXT,
    task_id     TEXT REFERENCES tasks(id),
    profile     TEXT,
    device      TEXT,
    actor       TEXT NOT NULL,
    state       TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','ok','returned')),
    note        TEXT,
    decided_at  TEXT,
    decided_by  TEXT,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX checks_state ON checks(state, created_at);
  CREATE INDEX checks_task ON checks(task_id);

  ALTER TABLE records RENAME TO records_v22;
  CREATE TABLE records (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT NOT NULL,
    actor     TEXT NOT NULL CHECK (length(actor) > 0),
    device    TEXT,
    entity    TEXT NOT NULL CHECK (entity IN ('goal','task','habit','place','block','autonomy','import','device','oauth','knowledge','booking','settings','report','thread','message','attachment','person','check')),
    entity_id TEXT NOT NULL,
    action    TEXT NOT NULL,
    changes   TEXT NOT NULL
  );
  INSERT INTO records (id, at, actor, device, entity, entity_id, action, changes)
    SELECT id, at, actor, device, entity, entity_id, action, changes FROM records_v22;
  DROP TABLE records_v22;
  CREATE INDEX IF NOT EXISTS records_entity ON records(entity_id);
  CREATE TRIGGER IF NOT EXISTS records_no_update BEFORE UPDATE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS records_no_delete BEFORE DELETE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  `,
  // 23 → 24: 元の会話への質問 (原則26). sessions: the conversations an agent started on a
  // device (its session-start hook). task_sessions: the conversation that started a task, as
  // the device's stop hook read it from the conversation's own record of start. origin_asks: a
  // question an AI outside put to a task's conversation, and what came of it; the device that
  // holds the conversation answers it. checks may be of kind origin (an answer, or a question
  // that could not be answered, for the person to see). Records may also name 'origin'. The
  // text of a question and an answer is kept on its row only, never in records, so it can be
  // let go of when its time is up.
  `
  CREATE TABLE sessions (
    device      TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    cwd         TEXT,
    source      TEXT,
    started_at  TEXT NOT NULL,
    PRIMARY KEY (device, session_id)
  );
  CREATE TABLE task_sessions (
    task_id     TEXT NOT NULL REFERENCES tasks(id),
    device      TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    cwd         TEXT,
    bound_at    TEXT NOT NULL,
    PRIMARY KEY (task_id, device, session_id)
  );
  CREATE INDEX task_sessions_task ON task_sessions(task_id, bound_at);
  CREATE TABLE origin_asks (
    id           TEXT PRIMARY KEY,
    task_id      TEXT NOT NULL REFERENCES tasks(id),
    device       TEXT NOT NULL,
    session_id   TEXT NOT NULL,
    asker        TEXT NOT NULL,
    actor        TEXT NOT NULL,
    question     TEXT,
    answer       TEXT,
    flags        TEXT,
    state        TEXT NOT NULL CHECK (state IN ('queued','running','answered','ok','returned','refused','failed')),
    reason       TEXT,
    usage        TEXT,
    check_id     TEXT,
    created_at   TEXT NOT NULL,
    claimed_at   TEXT,
    answered_at  TEXT,
    decided_at   TEXT,
    decided_by   TEXT,
    purged_at    TEXT
  );
  CREATE INDEX origin_asks_state ON origin_asks(state, device, created_at);
  CREATE INDEX origin_asks_task ON origin_asks(task_id, created_at);
  CREATE INDEX origin_asks_asker ON origin_asks(asker, created_at);

  ALTER TABLE checks RENAME TO checks_v23;
  CREATE TABLE checks (
    id          TEXT PRIMARY KEY,
    kind        TEXT NOT NULL CHECK (kind IN ('closed','pr','deploy','draft','outside','origin','other')),
    title       TEXT NOT NULL CHECK (length(title) > 0),
    body        TEXT,
    url         TEXT,
    task_id     TEXT REFERENCES tasks(id),
    profile     TEXT,
    device      TEXT,
    actor       TEXT NOT NULL,
    state       TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','ok','returned')),
    note        TEXT,
    decided_at  TEXT,
    decided_by  TEXT,
    created_at  TEXT NOT NULL
  );
  INSERT INTO checks SELECT * FROM checks_v23;
  DROP TABLE checks_v23;
  CREATE INDEX checks_state ON checks(state, created_at);
  CREATE INDEX checks_task ON checks(task_id);

  ALTER TABLE records RENAME TO records_v23;
  CREATE TABLE records (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        TEXT NOT NULL,
    actor     TEXT NOT NULL CHECK (length(actor) > 0),
    device    TEXT,
    entity    TEXT NOT NULL CHECK (entity IN ('goal','task','habit','place','block','autonomy','import','device','oauth','knowledge','booking','settings','report','thread','message','attachment','person','check','origin')),
    entity_id TEXT NOT NULL,
    action    TEXT NOT NULL,
    changes   TEXT NOT NULL
  );
  INSERT INTO records (id, at, actor, device, entity, entity_id, action, changes)
    SELECT id, at, actor, device, entity, entity_id, action, changes FROM records_v23;
  DROP TABLE records_v23;
  CREATE INDEX IF NOT EXISTS records_entity ON records(entity_id);
  CREATE TRIGGER IF NOT EXISTS records_no_update BEFORE UPDATE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS records_no_delete BEFORE DELETE ON records
    BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;
  `,
  // 24 → 25: 手元での確認. checks.unsuited: why a task an AI outside closed was not work for it
  // (context_local, needs_person, local_tools, other), when the person said so (the check is
  // then returned). check_deliveries: which conversation on which device was told of an open
  // check (the session-start hook), so the same conversation is not told again, and being told
  // is kept apart from the person's answer.
  `
  ALTER TABLE checks ADD COLUMN unsuited TEXT CHECK (unsuited IS NULL OR unsuited IN ('context_local','needs_person','local_tools','other'));
  CREATE TABLE check_deliveries (
    check_id     TEXT NOT NULL REFERENCES checks(id),
    device       TEXT NOT NULL,
    session_id   TEXT NOT NULL,
    delivered_at TEXT NOT NULL,
    PRIMARY KEY (check_id, device, session_id)
  );
  `,
  // 25 → 26: 引き継ぎ書. origin_asks.kind: a question an AI outside wrote ('question') or the
  // ledger's own request for a handoff before an AI outside starts a task ('handoff');
  // task_version: what the task said when the handoff was asked for, so a handoff is used only
  // while the task still says that. tasks.no_handoff: the person's side said the task needs no
  // handoff (no conversation to ask). checks.assumed: what an AI outside decided by itself, as
  // it said when it closed the task (a JSON list).
  `
  ALTER TABLE origin_asks ADD COLUMN kind TEXT NOT NULL DEFAULT 'question' CHECK (kind IN ('question','handoff'));
  ALTER TABLE origin_asks ADD COLUMN task_version TEXT;
  ALTER TABLE tasks ADD COLUMN no_handoff INTEGER NOT NULL DEFAULT 0 CHECK (no_handoff IN (0,1));
  ALTER TABLE checks ADD COLUMN assumed TEXT;
  `,
];

// Brings the database up to SCHEMA_VERSION. Refuses a file written by a newer version.
export function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  let version = row ? Number(row.value) : 0;
  if (version > SCHEMA_VERSION) {
    throw new Error(`ledger schema_version ${version} is newer than this warifuri (${SCHEMA_VERSION})`);
  }
  while (version < SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[version]);
      version += 1;
      db.prepare(
        "INSERT INTO meta (key, value) VALUES ('schema_version', ?) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(String(version));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return version;
}
