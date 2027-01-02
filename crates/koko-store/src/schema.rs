use anyhow::{Context, Result};
use rusqlite::Connection;

const MIGRATIONS: &[&str] = &[
    // v1
    "
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

    CREATE TABLE tokens (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        scopes TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        is_git INTEGER NOT NULL,
        worktrees_default INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );

    CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        provider_kind TEXT NOT NULL,
        provider_instance TEXT NOT NULL,
        model TEXT,
        permission_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        worktree_path TEXT,
        worktree_branch TEXT,
        cwd TEXT NOT NULL,
        provider_session_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX threads_project ON threads(project_id, updated_at);

    CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL
    );
    CREATE INDEX events_thread ON events(thread_id, seq);

    CREATE TABLE approvals (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        decision TEXT,
        created_at TEXT NOT NULL
    );
    CREATE INDEX approvals_pending ON approvals(resolved, thread_id);

    CREATE TABLE turn_usage (
        turn_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        provider_kind TEXT NOT NULL,
        model TEXT,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        cost_usd REAL,
        duration_ms INTEGER NOT NULL,
        at TEXT NOT NULL
    );

    CREATE TABLE device_push_tokens (
        token TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        created_at TEXT NOT NULL
    );
    ",
    // v2: git checkpoints per turn
    "
    CREATE TABLE checkpoints (
        turn_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        before_commit TEXT NOT NULL,
        after_commit TEXT,
        created_at TEXT NOT NULL
    );
    CREATE INDEX checkpoints_thread ON checkpoints(thread_id, created_at);
    ",
    // v3: provider anchors for conversation rewind
    "
    ALTER TABLE checkpoints ADD COLUMN provider_turn_id TEXT;
    ALTER TABLE checkpoints ADD COLUMN provider_turn_end TEXT;
    ",
    // v4: uploaded assets
    "
    CREATE TABLE assets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL
    );
    ",
    // v5: per-thread reasoning effort
    "
    ALTER TABLE threads ADD COLUMN effort TEXT;
    ",
    // v6: durable follow-ups, including consumed/canceled receipts for retry deduplication.
    "
    CREATE TABLE queued_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        payload TEXT NOT NULL,
        seq INTEGER NOT NULL,
        pending INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX queue_pending ON queued_messages(pending, seq);
    ",
    // v7: synchronized user notes and durable steering receipts.
    "
    CREATE TABLE thread_notes (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        revision INTEGER NOT NULL
    );
    CREATE TABLE steered_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        payload TEXT NOT NULL
    );
    ",
    // v8: page native Artifact calls without hydrating the conversation.
    "
    CREATE INDEX artifact_calls ON events(thread_id, seq DESC)
      WHERE kind = 'tool_call_started' AND json_extract(payload, '$.call.name') = 'Artifact';
    CREATE INDEX tool_completion_lookup ON events(thread_id, json_extract(payload, '$.tool_call_id'))
      WHERE kind = 'tool_call_completed';
    ",
    // v9: daemon-owned collaboration through the lasting-context phase.
    "
    CREATE TABLE collaboration_groups (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        coordinator_thread_id TEXT NOT NULL REFERENCES threads(id),
        status TEXT NOT NULL,
        payload TEXT NOT NULL
    );
    CREATE INDEX collaboration_groups_project ON collaboration_groups(project_id, status);

    CREATE TABLE collaboration_members (
        group_id TEXT NOT NULL REFERENCES collaboration_groups(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        active INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY(group_id, thread_id)
    );
    CREATE UNIQUE INDEX collaboration_one_active_group_per_thread ON collaboration_members(thread_id) WHERE active = 1;

    CREATE TABLE collaboration_assignments (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL REFERENCES collaboration_groups(id) ON DELETE CASCADE,
        owner_thread_id TEXT REFERENCES threads(id),
        status TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL
    );
    CREATE INDEX collaboration_assignments_group ON collaboration_assignments(group_id, status);
    CREATE UNIQUE INDEX collaboration_one_mutating_assignment_per_worker
      ON collaboration_assignments(owner_thread_id)
      WHERE owner_thread_id IS NOT NULL AND kind IN ('edit', 'integration') AND status IN ('pending', 'working', 'waiting', 'blocked');

    CREATE TABLE collaboration_messages (
        id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL UNIQUE,
        group_id TEXT NOT NULL REFERENCES collaboration_groups(id) ON DELETE CASCADE,
        assignment_id TEXT REFERENCES collaboration_assignments(id),
        from_thread_id TEXT REFERENCES threads(id),
        to_thread_id TEXT NOT NULL REFERENCES threads(id),
        state TEXT NOT NULL,
        delivery_message_id TEXT UNIQUE,
        payload TEXT NOT NULL
    );
    CREATE INDEX collaboration_messages_recipient ON collaboration_messages(to_thread_id, state);
    CREATE INDEX collaboration_messages_group ON collaboration_messages(group_id, id);

    CREATE TABLE collaboration_context_revisions (
        entry_id TEXT NOT NULL,
        group_id TEXT NOT NULL REFERENCES collaboration_groups(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        revision INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY(entry_id, revision),
        UNIQUE(group_id, key, revision)
    );
    CREATE INDEX collaboration_context_latest ON collaboration_context_revisions(group_id, key, revision DESC);

    CREATE TABLE collaboration_operations (
        operation_id TEXT PRIMARY KEY,
        actor TEXT NOT NULL,
        operation_kind TEXT NOT NULL,
        request TEXT NOT NULL,
        state TEXT NOT NULL,
        response TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    ",
    // v10: chat-first thread relationships and one persistent coordinator per project.
    "
    ALTER TABLE threads ADD COLUMN parent_thread_id TEXT REFERENCES threads(id);
    ALTER TABLE threads ADD COLUMN coordinator_project_id TEXT REFERENCES projects(id);
    ALTER TABLE threads ADD COLUMN collaboration_group_id TEXT;
    CREATE UNIQUE INDEX threads_one_project_coordinator ON threads(coordinator_project_id)
      WHERE coordinator_project_id IS NOT NULL;
    CREATE TABLE project_coordinators (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE,
        group_id TEXT NOT NULL UNIQUE REFERENCES collaboration_groups(id) ON DELETE CASCADE
    );
    ",
    // v11: reserve deterministic coordinator identities before filesystem or thread side effects.
    "
    CREATE TABLE project_coordinator_reservations (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL UNIQUE,
        request TEXT NOT NULL,
        thread_id TEXT NOT NULL UNIQUE,
        group_id TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
    );
    ",
    // v12: retry-safe client sends resolve a message id without scanning long-lived history.
    "
    CREATE UNIQUE INDEX events_turn_started_message_id
      ON events(json_extract(payload, '$.message_id'))
      WHERE kind = 'turn_started';
    ",
    // v13: notes across global, project and thread scopes. No foreign keys: a note
    // outlives its project or thread (it moves to Recently deleted instead). Thread
    // notes from the old per-thread notepad are copied over; `thread_notes` stays
    // behind untouched.
    "
    CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project_id TEXT,
        thread_id TEXT UNIQUE,
        title TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        origin TEXT
    );
    CREATE INDEX notes_deleted ON notes(deleted_at);
    CREATE INDEX notes_project ON notes(project_id);
    INSERT INTO notes(id, scope, project_id, thread_id, title, body, pinned, revision, created_at, updated_at)
    SELECT
        lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
            || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
        'thread', t.project_id, n.thread_id, t.title, n.text, 0, n.revision,
        COALESCE((SELECT MIN(at) FROM events WHERE thread_id = n.thread_id AND kind = 'thread_notes_updated'), t.created_at),
        COALESCE((SELECT MAX(at) FROM events WHERE thread_id = n.thread_id AND kind = 'thread_notes_updated'), t.updated_at)
    FROM thread_notes n JOIN threads t ON t.id = n.thread_id
    WHERE trim(n.text) != '';
    ",
    // v14: user tasks. No foreign key to projects or notes: a task outlives its
    // project (it is soft deleted with it) and a note link is only a reference.
    // `task_counters` hands out each key number once, so a key is never reused even
    // after its task is purged. Projects get a `task_prefix`; existing projects are
    // backfilled by the store when it opens (the derivation lives in Rust).
    "
    ALTER TABLE projects ADD COLUMN task_prefix TEXT;
    CREATE UNIQUE INDEX projects_task_prefix ON projects(task_prefix) WHERE task_prefix IS NOT NULL;
    CREATE TABLE task_counters (
        prefix TEXT PRIMARY KEY,
        next INTEGER NOT NULL
    );
    CREATE TABLE task_items (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        project_id TEXT,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        rank REAL NOT NULL,
        source_note_id TEXT,
        pending_followup TEXT,
        revision INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        status_changed_at TEXT NOT NULL,
        deleted_at TEXT
    );
    CREATE INDEX task_items_status ON task_items(status, rank);
    CREATE INDEX task_items_project ON task_items(project_id);
    CREATE INDEX task_items_deleted ON task_items(deleted_at);
    CREATE TABLE task_runs (
        task_id TEXT NOT NULL REFERENCES task_items(id) ON DELETE CASCADE,
        number INTEGER NOT NULL,
        thread_id TEXT NOT NULL UNIQUE,
        provider_kind TEXT NOT NULL,
        provider_instance TEXT NOT NULL,
        model TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        state TEXT NOT NULL,
        activity TEXT,
        diff_added INTEGER,
        diff_removed INTEGER,
        diff_files INTEGER,
        notes TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (task_id, number)
    );
    CREATE TABLE task_item_notes (
        task_id TEXT NOT NULL REFERENCES task_items(id) ON DELETE CASCADE,
        note_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY (task_id, note_id)
    );
    ",
    // v15: notes and tasks an agent created through its native tools remember the
    // thread that made them. Items the user creates leave it empty. No foreign key:
    // the item outlives the thread.
    "
    ALTER TABLE notes ADD COLUMN created_by_thread_id TEXT;
    ALTER TABLE task_items ADD COLUMN created_by_thread_id TEXT;
    ",
    // v16: a combined run is one thread that several tasks each record a run for,
    // so a thread id no longer identifies one run. SQLite cannot drop a UNIQUE
    // constraint, so the table is rebuilt (in one transaction) with a plain index.
    "
    BEGIN;
    CREATE TABLE task_runs_v16 (
        task_id TEXT NOT NULL REFERENCES task_items(id) ON DELETE CASCADE,
        number INTEGER NOT NULL,
        thread_id TEXT NOT NULL,
        provider_kind TEXT NOT NULL,
        provider_instance TEXT NOT NULL,
        model TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        state TEXT NOT NULL,
        activity TEXT,
        diff_added INTEGER,
        diff_removed INTEGER,
        diff_files INTEGER,
        notes TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (task_id, number)
    );
    INSERT INTO task_runs_v16(task_id, number, thread_id, provider_kind, provider_instance, model, started_at, ended_at, state,
                              activity, diff_added, diff_removed, diff_files, notes)
    SELECT task_id, number, thread_id, provider_kind, provider_instance, model, started_at, ended_at, state,
           activity, diff_added, diff_removed, diff_files, notes
    FROM task_runs ORDER BY rowid;
    DROP TABLE task_runs;
    ALTER TABLE task_runs_v16 RENAME TO task_runs;
    CREATE INDEX task_runs_thread ON task_runs(thread_id);
    COMMIT;
    ",
    // v17: read-only child threads that mirror provider-native subagents. The
    // JSON `subagent` column marks them and carries their lifecycle; one
    // runtime task of one session maps to exactly one child thread.
    "
    ALTER TABLE threads ADD COLUMN subagent TEXT;
    CREATE UNIQUE INDEX threads_subagent_task
      ON threads(json_extract(subagent, '$.root_thread_id'), json_extract(subagent, '$.task_id'))
      WHERE subagent IS NOT NULL;
    CREATE INDEX threads_parent ON threads(parent_thread_id) WHERE parent_thread_id IS NOT NULL;
    ",
    // v18: Orchestrator V2. Threads another thread delegated work to carry a JSON
    // `delegation` (one delegation per operation and per task id), and messages
    // between threads get their own table so held ones survive restarts.
    "
    ALTER TABLE threads ADD COLUMN delegation TEXT;
    CREATE UNIQUE INDEX threads_delegation_operation
      ON threads(json_extract(delegation, '$.operation_id'))
      WHERE delegation IS NOT NULL;
    CREATE UNIQUE INDEX threads_delegation_task
      ON threads(json_extract(delegation, '$.task_id'))
      WHERE delegation IS NOT NULL;
    CREATE TABLE thread_messages(
        id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL UNIQUE,
        from_thread_id TEXT,
        to_thread_id TEXT NOT NULL,
        purpose TEXT NOT NULL,
        reply_to TEXT,
        body TEXT NOT NULL,
        delivery TEXT NOT NULL,
        state TEXT NOT NULL,
        held_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE INDEX thread_messages_to ON thread_messages(to_thread_id, state);
    CREATE INDEX thread_messages_from ON thread_messages(from_thread_id);
    CREATE INDEX thread_messages_reply ON thread_messages(reply_to);
    ",
    // v19: durable inline visual source, independent of a thread's workspace.
    "CREATE TABLE html_visuals (
       id TEXT PRIMARY KEY,
       thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
       title TEXT NOT NULL,
       height INTEGER NOT NULL,
       html TEXT NOT NULL
     ); CREATE INDEX html_visuals_thread ON html_visuals(thread_id);",
    // v20: bounded, indexed identity lookup for preview-result persistence.
    "CREATE INDEX tool_start_identity ON events(thread_id, json_extract(payload, '$.call.id'), seq)
      WHERE kind = 'tool_call_started';",
    // v21: durable native child inbox, bound to the admitted process.
    "CREATE TABLE subagent_messages(id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, session_instance_id TEXT NOT NULL,
      task_id TEXT NOT NULL, status TEXT NOT NULL, record TEXT NOT NULL);
      CREATE INDEX subagent_messages_child ON subagent_messages(thread_id);
      CREATE INDEX subagent_messages_pending ON subagent_messages(session_instance_id, task_id, status);",
    // v22: historical answer overlays must not scan large unrelated event logs.
    "CREATE INDEX assistant_recovery_identity ON events(thread_id, json_extract(payload, '$.message_id'), seq)
      WHERE kind = 'assistant_message_blocks_recovered';",
    // v23: lifecycle settlement queries only pending messages, independently of UI history.
    "CREATE INDEX subagent_messages_pending_child ON subagent_messages(thread_id) WHERE status = 'pending';
      CREATE INDEX subagent_messages_pending_owner ON subagent_messages(session_instance_id) WHERE status = 'pending';
      CREATE INDEX subagent_messages_pending_status ON subagent_messages(status) WHERE status = 'pending';",
    // v24: the Coordinator becomes an ordinary lead thread on Orchestrator V2. Project
    // notes gain a role (the user's brief, the Coordinator's setup note), projects get
    // a switch to share the brief with every thread, and the collaboration system is
    // removed. Each project's latest `project.brief` becomes its pinned brief note and
    // its `project.setup` the setup note; the old Coordinator's overview and setup log
    // become ordinary memory notes credited to it;
    // old coordinators and their workers are archived (start fresh); old
    // collaboration events are deleted because they can no longer be decoded. The operation
    // receipts of the agents' note and task tools survive as `tool_operations`.
    "
    BEGIN;
    ALTER TABLE notes ADD COLUMN project_role TEXT;
    CREATE UNIQUE INDEX notes_project_role ON notes(project_id, project_role) WHERE project_role IS NOT NULL;
    ALTER TABLE projects ADD COLUMN brief_in_all_threads INTEGER NOT NULL DEFAULT 0;
    INSERT INTO notes(id, scope, project_id, title, body, pinned, revision, created_at, updated_at, project_role)
    SELECT
        lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
            || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
        'project', pc.project_id, 'Project brief', e.body, 1, 1, e.at, e.at, 'brief'
    FROM project_coordinators pc
    JOIN (
        SELECT group_id,
               json_extract(payload, '$.body') AS body,
               COALESCE(json_extract(payload, '$.updated_at'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) AS at,
               ROW_NUMBER() OVER (PARTITION BY group_id ORDER BY revision DESC) AS rn
        FROM collaboration_context_revisions
        WHERE key = 'project.brief'
    ) e ON e.group_id = pc.group_id AND e.rn = 1
    WHERE trim(COALESCE(e.body, '')) != '';
    INSERT INTO notes(id, scope, project_id, title, body, pinned, revision, created_at, updated_at, project_role, created_by_thread_id)
    SELECT
        lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
            || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
        'project', pc.project_id,
        CASE e.key WHEN 'project.setup' THEN 'How to build, run and test' WHEN 'project-overview' THEN 'Project overview' ELSE 'Coordinator setup log' END,
        e.body, e.key = 'project.setup', 1, e.at, e.at,
        CASE e.key WHEN 'project.setup' THEN 'setup' END,
        pc.thread_id
    FROM project_coordinators pc
    JOIN (
        SELECT group_id, key,
               json_extract(payload, '$.body') AS body,
               COALESCE(json_extract(payload, '$.updated_at'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) AS at,
               ROW_NUMBER() OVER (PARTITION BY group_id, key ORDER BY revision DESC) AS rn
        FROM collaboration_context_revisions
        WHERE key IN ('project.setup', 'project-overview', 'coordinator-setup')
    ) e ON e.group_id = pc.group_id AND e.rn = 1
    WHERE trim(COALESCE(e.body, '')) != '';
    UPDATE queued_messages SET pending = 0
      WHERE thread_id IN (SELECT id FROM threads WHERE coordinator_project_id IS NOT NULL OR collaboration_group_id IS NOT NULL);
    UPDATE threads SET status = 'archived', coordinator_project_id = NULL
      WHERE coordinator_project_id IS NOT NULL OR collaboration_group_id IS NOT NULL;
    DELETE FROM events WHERE kind IN ('project_coordinator_deleted', 'collaboration_group_updated', 'collaboration_member_updated',
      'collaboration_assignment_updated', 'collaboration_message_updated', 'collaboration_context_updated');
    DELETE FROM collaboration_operations WHERE substr(operation_kind, 1, 5) != 'koko_';
    ALTER TABLE collaboration_operations RENAME TO tool_operations;
    DROP TABLE collaboration_context_revisions;
    DROP TABLE collaboration_messages;
    DROP TABLE collaboration_assignments;
    DROP TABLE collaboration_members;
    DROP TABLE project_coordinator_reservations;
    DROP TABLE project_coordinators;
    DROP TABLE collaboration_groups;
    ALTER TABLE threads DROP COLUMN collaboration_group_id;
    COMMIT;
    ",
    // v25: a project's Coordinator settings overrides (JSON of `CoordinatorOverrides`).
    "ALTER TABLE projects ADD COLUMN coordinator TEXT;",
    // v26: the thread-list activity projection reads sparse lifecycle metadata,
    // not every message/tool payload in each conversation. Include root-session
    // bindings: they suppress providers that reported their root as a child.
    "CREATE INDEX events_runtime_tasks ON events(thread_id, seq)
      WHERE kind IN ('runtime_task_started', 'runtime_task_updated', 'runtime_task_completed', 'provider_session_bound');",
    // v27: spaces. Every project except free chat belongs to one; the migration
    // puts existing projects in "Personal".
    "
    BEGIN;
    CREATE TABLE spaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        -- JSON of `SpaceLogo`.
        logo TEXT NOT NULL,
        position INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    INSERT INTO spaces(id, name, color, logo, position, created_at, updated_at)
    SELECT lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
           substr(lower(hex(randomblob(2))), 2) || '-' ||
           substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
           lower(hex(randomblob(6))),
           'Personal', 'green', '{\"kind\":\"initials\"}', 0,
           strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now');
    ALTER TABLE projects ADD COLUMN space_id TEXT REFERENCES spaces(id);
    UPDATE projects SET space_id = (SELECT id FROM spaces LIMIT 1)
      WHERE id != '00000000-0000-0000-0000-000000000001';
    CREATE INDEX projects_space ON projects(space_id);
    COMMIT;
    ",
    // A thread note follows its thread's title until someone renames the note itself.
    "ALTER TABLE notes ADD COLUMN title_edited INTEGER NOT NULL DEFAULT 0;",
    // The default space cannot be deleted. v27 seeded "Personal" first, so the
    // oldest space is the seeded one while it exists (even renamed) and the
    // oldest survivor once it is gone. The partial index keeps it to one.
    "
    BEGIN;
    ALTER TABLE spaces ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
    UPDATE spaces SET is_default = 1
      WHERE id = (SELECT id FROM spaces ORDER BY created_at, position, id LIMIT 1);
    CREATE UNIQUE INDEX spaces_one_default ON spaces(is_default) WHERE is_default = 1;
    COMMIT;
    ",
    // v30: group projects. A project of kind 'group' is a parent folder whose members
    // are git repositories inside it, stored as '/'-separated paths relative to
    // projects.path ('.' is the folder itself). Position 0 is the primary member.
    "
    BEGIN;
    ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'single';
    ALTER TABLE projects ADD COLUMN instructions_offer_dismissed INTEGER NOT NULL DEFAULT 0;
    -- JSON array of top-level entry names copied into new worktree containers.
    ALTER TABLE projects ADD COLUMN worktree_copy TEXT;
    CREATE TABLE project_members (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        position INTEGER NOT NULL,
        -- `MemberStatus` from the last probe, cached like projects.is_git.
        status TEXT NOT NULL DEFAULT 'ok',
        added_at TEXT NOT NULL,
        PRIMARY KEY (project_id, path)
    );
    CREATE INDEX project_members_order ON project_members(project_id, position);
    -- JSON of Vec<ThreadMember>; NULL for single-repo threads.
    ALTER TABLE threads ADD COLUMN members TEXT;
    -- JSON of Vec<RepoCheckpoint>; NULL for single-repo threads.
    ALTER TABLE checkpoints ADD COLUMN repos TEXT;
    ALTER TABLE checkpoints ADD COLUMN incomplete INTEGER NOT NULL DEFAULT 0;
    COMMIT;
    ",
    // v31: notes as history. A note may hold one kind of memory (preference, decision,
    // convention, gotcha). Uncategorized notes written before this migration are
    // "undated": `meta.notes_history_since` is when it ran.
    "
    BEGIN;
    ALTER TABLE notes ADD COLUMN category TEXT
      CHECK (category IS NULL OR category IN ('preference', 'decision', 'convention', 'gotcha'));
    INSERT INTO meta(key, value) VALUES ('notes_history_since', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      ON CONFLICT(key) DO NOTHING;
    COMMIT;
    ",
    // v32: the machine network. Membership operations are an append-only signed set; `network_machines`
    // caches peer descriptors and presence (rebuilt from the operations and live presence).
    // `projects.repo_identity` is JSON `ProjectRepoIdentity`; `tokens.device_id` ties a device
    // token to the client device so revoking the device revokes it on every machine.
    "
    BEGIN;
    CREATE TABLE network_ops (
      id TEXT PRIMARY KEY,
      body BLOB NOT NULL,
      signer TEXT NOT NULL,
      signature BLOB NOT NULL,
      kind TEXT NOT NULL,
      lamport INTEGER NOT NULL,
      received_at TEXT NOT NULL
    );
    CREATE INDEX network_ops_order ON network_ops(lamport, received_at, id);
    CREATE TABLE network_machines (
      machine_id TEXT PRIMARY KEY,
      descriptor TEXT NOT NULL,
      presence TEXT,
      last_seen_at TEXT
    );
    ALTER TABLE projects ADD COLUMN repo_identity TEXT;
    ALTER TABLE tokens ADD COLUMN device_id TEXT;
    ALTER TABLE tokens ADD COLUMN issued_via TEXT;
    CREATE INDEX tokens_device ON tokens(device_id);
    COMMIT;
    ",
    // Secret store (S3, design §9.3, §4.4 "v35 (M5)"; numbered here in merge order). `secrets` holds
    // named values encrypted with XChaCha20-Poly1305 under the machine's data key: `ciphertext` is
    // the AEAD output, `nonce` the 24-byte nonce, `key_version` the data key that sealed it, and
    // `source` is `local` or `pushed:<machine_id>`. The store only keeps bytes; the daemon encrypts.
    "
    BEGIN;
    CREATE TABLE secrets (
      name TEXT PRIMARY KEY,
      ciphertext BLOB NOT NULL,
      nonce BLOB NOT NULL,
      key_version INTEGER NOT NULL,
      source TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    COMMIT;
    ",
    // Remote delegation and the outbox (R1, design §4.4 "v33 (M2)"; numbered here in merge order).
    // `outbox` is the visible queue of work for machines that are offline; a delivery repeats under
    // its `operation_id`, which the target deduplicates. `threads.origin` records which machine
    // started a thread (JSON `Origin`, written once); `threads.inbound` is the column for inbound
    // audit threads. `remote_children` is the delegating machine's row for a child that runs
    // elsewhere, written before anything is sent.
    "
    BEGIN;
    CREATE TABLE outbox (
      id TEXT PRIMARY KEY,
      operation_id TEXT NOT NULL UNIQUE,
      target TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      origin TEXT,
      state TEXT NOT NULL CHECK (state IN ('queued','sending','delivered','failed','expired','cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      last_error TEXT,
      result TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX outbox_due ON outbox(state, next_attempt_at);
    ALTER TABLE threads ADD COLUMN origin TEXT;
    ALTER TABLE threads ADD COLUMN inbound TEXT;
    CREATE TABLE remote_children (
      task_id TEXT PRIMARY KEY,
      operation_id TEXT NOT NULL UNIQUE,
      parent_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      target TEXT NOT NULL,
      remote_thread_id TEXT,
      status TEXT NOT NULL,
      stop_requested INTEGER NOT NULL DEFAULT 0,
      last_seq INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL DEFAULT '',
      provider TEXT,
      model TEXT,
      info TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX remote_children_parent ON remote_children(parent_thread_id);
    CREATE INDEX remote_children_active ON remote_children(status) WHERE status IN ('pending','running');
    COMMIT;
    ",
    // Login broker loans (S4, design §9.4; numbered here in merge order). One row per loan, on both ends:
    // the broker's `lender` rows say whom to push a rotated token to; a borrower's `borrower` rows say which
    // broker it must release from and re-borrow from when the register moves. **No token is ever stored**:
    // the broker re-reads its credential, a borrower borrows again after a restart.
    "
    BEGIN;
    CREATE TABLE broker_loans (
      loan_id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('lender','borrower')),
      peer TEXT NOT NULL,
      provider TEXT NOT NULL,
      account TEXT NOT NULL,
      local_instance TEXT,
      generation INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT,
      last_pushed_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      released_at TEXT
    );
    CREATE INDEX broker_loans_open ON broker_loans(role, provider) WHERE released_at IS NULL;
    COMMIT;
    ",
    // Continue on another machine (F2, design §7.2, §4.4 "v34 (M3)"; numbered here in merge order).
    // `threads.moved` is JSON `MoveInfo`: the lease while the thread departs and, once the target
    // confirmed, the link to the thread that continues the work. Only the move code writes it
    // (`thread_set_moved`); a thread upsert never touches it.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN moved TEXT;
    CREATE INDEX threads_moving ON threads(id) WHERE moved IS NOT NULL;
    COMMIT;
    ",
    // Client token ancestry (machine network review). `tokens.issued_lineage` is a JSON array of every
    // machine a network-minted token's authority passed through before `issued_via`, so removing any of
    // them revokes it, however many hops or self-grants later it was minted.
    "
    BEGIN;
    ALTER TABLE tokens ADD COLUMN issued_lineage TEXT;
    COMMIT;
    ",
    // Spaces replicas are scoped to a network, never written to network_ops.
    "
    CREATE TABLE network_space_fields (
      id TEXT PRIMARY KEY,
      network_id TEXT NOT NULL,
      envelope TEXT NOT NULL
    );
    CREATE INDEX network_space_fields_network ON network_space_fields(network_id);
    CREATE TABLE network_space_logos (
      hash TEXT PRIMARY KEY,
      bytes BLOB NOT NULL
    );
    ",
    // `remote_children.completed_at_from_target`: the end time in `info` is the target's own (the child was followed
    // to its end), not this machine's. Clients compare it with the target's copy of the thread only then.
    "
    ALTER TABLE remote_children ADD COLUMN completed_at_from_target INTEGER NOT NULL DEFAULT 0;
    ",
    // List cursors (`threads.list since_seq`). `threads.change_seq` is the event sequence after which a row or its
    // activity last changed: an appended event stamps its own seq; any other write (a row edit without an event, a
    // move record, an approval, a remote child) stamps the head plus one, so a list that read the head before the
    // write returns the row on its next `since_seq`. Triggers stamp every write path, including future ones.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN change_seq INTEGER NOT NULL DEFAULT 0;
    UPDATE threads SET change_seq = last_seq;
    CREATE INDEX threads_change ON threads(change_seq);
    CREATE TRIGGER threads_change_insert AFTER INSERT ON threads
    BEGIN
      UPDATE threads SET change_seq = MAX(NEW.last_seq, (SELECT COALESCE(MAX(seq), 0) FROM events) + 1) WHERE id = NEW.id;
    END;
    CREATE TRIGGER threads_change_update AFTER UPDATE ON threads WHEN NEW.change_seq IS OLD.change_seq
    BEGIN
      UPDATE threads SET change_seq = CASE WHEN NEW.last_seq > OLD.last_seq THEN NEW.last_seq
        ELSE (SELECT COALESCE(MAX(seq), 0) FROM events) + 1 END WHERE id = NEW.id;
    END;
    CREATE TRIGGER approvals_change_insert AFTER INSERT ON approvals
    BEGIN
      UPDATE threads SET change_seq = (SELECT COALESCE(MAX(seq), 0) FROM events) + 1 WHERE id = NEW.thread_id;
    END;
    CREATE TRIGGER approvals_change_update AFTER UPDATE ON approvals
    BEGIN
      UPDATE threads SET change_seq = (SELECT COALESCE(MAX(seq), 0) FROM events) + 1 WHERE id = NEW.thread_id;
    END;
    CREATE TRIGGER remote_children_change_insert AFTER INSERT ON remote_children
    BEGIN
      UPDATE threads SET change_seq = (SELECT COALESCE(MAX(seq), 0) FROM events) + 1 WHERE id = NEW.parent_thread_id;
    END;
    CREATE TRIGGER remote_children_change_update AFTER UPDATE ON remote_children
    BEGIN
      UPDATE threads SET change_seq = (SELECT COALESCE(MAX(seq), 0) FROM events) + 1 WHERE id = NEW.parent_thread_id;
    END;
    COMMIT;
    ",
    // Media moved out of the event log (#298): `media` lists the files in
    // `assets/<hash>`, `media_refs` says which events use them (a file nothing
    // refers to is swept), and `event_output_stubs` marks tool results large
    // enough that history pages leave them out, so a page read never loads them.
    "
    BEGIN;
    CREATE TABLE media (
        hash TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE media_refs (
        seq INTEGER NOT NULL REFERENCES events(seq) ON DELETE CASCADE,
        hash TEXT NOT NULL,
        PRIMARY KEY (seq, hash)
    ) WITHOUT ROWID;
    CREATE INDEX media_refs_hash ON media_refs(hash);
    CREATE TABLE event_output_stubs (
        seq INTEGER PRIMARY KEY REFERENCES events(seq) ON DELETE CASCADE,
        tool_call_id TEXT NOT NULL,
        is_error INTEGER NOT NULL,
        output_bytes INTEGER NOT NULL
    );
    COMMIT;
    ",
    // Older threads. `older_at` is set while a thread sits in its project's Older group (no turn for the
    // `older_after` setting's time), `older_reset_at` restarts that clock without a turn ("Move out of Older",
    // unarchive), and `keep_out_of_older` is the per-thread opt-out. Only the Older code writes them; a thread
    // upsert never touches them.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN older_at TEXT;
    ALTER TABLE threads ADD COLUMN older_reset_at TEXT;
    ALTER TABLE threads ADD COLUMN keep_out_of_older INTEGER NOT NULL DEFAULT 0;
    COMMIT;
    ",
    // Schedules (#297). `config` is what a person set (a `ScheduleDraft` as JSON); the columns are what the
    // scheduler reads and writes. A run is claimed by moving `next_run_at` on in the same transaction that
    // inserts it, and `(schedule_id, due_at)` is unique, so a due time runs once even across a restart.
    "
    BEGIN;
    CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        config TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        next_run_at TEXT,
        thread_id TEXT,
        thread_machine_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE TABLE schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        due_at TEXT,
        message_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        started_at TEXT NOT NULL,
        run TEXT NOT NULL
    );
    CREATE UNIQUE INDEX schedule_runs_due ON schedule_runs(schedule_id, due_at);
    CREATE INDEX schedule_runs_recent ON schedule_runs(schedule_id, started_at);
    COMMIT;
    ",
    // MCP Apps' `ui/update-model-context` (T3 Code's `059_McpAppModelContext`): each app's latest note per thread, kept
    // across restarts and sent with the thread's provider turns. `delivered_digest` is the sha256 of the text the
    // provider session `delivered_session` last received in a completed turn, so an unchanged note is not sent twice.
    "
    BEGIN;
    CREATE TABLE mcp_app_model_context (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        tool_call_id TEXT NOT NULL,
        server TEXT NOT NULL,
        tool TEXT NOT NULL,
        text TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        delivered_digest TEXT,
        delivered_session TEXT,
        PRIMARY KEY (thread_id, tool_call_id)
    );
    COMMIT;
    ",
    // Role-based scopes, token expiry, and machine/project attenuation (K-02).
    "
    BEGIN;
    ALTER TABLE tokens ADD COLUMN role TEXT;
    ALTER TABLE tokens ADD COLUMN expires_at TEXT;
    ALTER TABLE tokens ADD COLUMN allowed_machines TEXT;
    ALTER TABLE tokens ADD COLUMN allowed_projects TEXT;
    COMMIT;
    ",
    // Worktree dependency seeding opt-out: NULL (and 1) seed new worktrees
    // with installed dependencies whose lockfiles match; 0 never seeds.
    "
    BEGIN;
    ALTER TABLE projects ADD COLUMN worktree_seed INTEGER;
    COMMIT;
    ",
    // A schedule paused because its kept thread moved to another machine: why it paused, and the thread it
    // became there (`MovedThreadTarget` as JSON), so the pause and its way out survive restarts.
    "
    BEGIN;
    ALTER TABLE schedules ADD COLUMN paused_reason TEXT;
    ALTER TABLE schedules ADD COLUMN moved_thread TEXT;
    COMMIT;
    ",
    // Searchable terminal command history (#113): this machine's commands only. The table is
    // never read by sync or export paths; `display_command` is the masked form shown in lists
    // when `secret_like` is set, and retention is pruned to a fixed cap on insert.
    "
    BEGIN;
    CREATE TABLE terminal_command_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        terminal_id TEXT NOT NULL,
        thread_id TEXT,
        project_id TEXT,
        project_name TEXT,
        cwd TEXT NOT NULL,
        command TEXT NOT NULL,
        display_command TEXT NOT NULL,
        secret_like INTEGER NOT NULL DEFAULT 0,
        exit_code INTEGER,
        started_at TEXT NOT NULL,
        finished_at TEXT
    );
    CREATE INDEX terminal_command_history_project ON terminal_command_history(project_id, id);
    COMMIT;
    ",
    // Shared schedules (#300): a schedule read from the repository's `.koko/schedules.json`. `repo` is its
    // `ScheduleRepoSource` as JSON and `repo_key` its key there (one row per key and project). `runnable` is 0 while a
    // shared schedule is not approved for its current content, or retired: claiming a run checks it, so nothing the
    // repository carries runs without that approval, whatever else reads the row.
    "
    BEGIN;
    ALTER TABLE schedules ADD COLUMN repo TEXT;
    ALTER TABLE schedules ADD COLUMN repo_key TEXT;
    ALTER TABLE schedules ADD COLUMN runnable INTEGER NOT NULL DEFAULT 1;
    CREATE UNIQUE INDEX schedules_repo_key ON schedules(project_id, repo_key) WHERE repo_key IS NOT NULL;
    COMMIT;
    ",
    // Fork lineage (#277): a thread forked from another thread on this
    // machine records its source thread and turn, how the provider
    // conversation carried over, and where it runs (`ForkLineage` as JSON).
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN forked_from TEXT;
    COMMIT;
    ",
    // Checkpoints key by (thread, turn) (#277): a fork copies its source's
    // kept turns under the same turn ids, so one turn id can hold a
    // checkpoint in two threads.
    "
    BEGIN;
    CREATE TABLE checkpoints_v2 (
        turn_id TEXT NOT NULL,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        before_commit TEXT NOT NULL,
        after_commit TEXT,
        created_at TEXT NOT NULL,
        provider_turn_id TEXT,
        provider_turn_end TEXT,
        repos TEXT,
        incomplete INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (thread_id, turn_id)
    );
    INSERT INTO checkpoints_v2(turn_id, thread_id, before_commit, after_commit, created_at, provider_turn_id, provider_turn_end, repos, incomplete)
    SELECT turn_id, thread_id, before_commit, after_commit, created_at, provider_turn_id, provider_turn_end, repos, incomplete
    FROM checkpoints ORDER BY rowid;
    DROP TABLE checkpoints;
    ALTER TABLE checkpoints_v2 RENAME TO checkpoints;
    CREATE INDEX checkpoints_thread ON checkpoints(thread_id, created_at);
    COMMIT;
    ",
    // Send receipts key by (thread, message) (#277): a fork's copied log
    // carries the source's turn_started message ids, so the retry-safe
    // receipt index can no longer be global.
    "
    BEGIN;
    DROP INDEX events_turn_started_message_id;
    CREATE UNIQUE INDEX events_turn_started_message_id
      ON events(thread_id, json_extract(payload, '$.message_id'))
      WHERE kind = 'turn_started';
    COMMIT;
    ",
    // Pinned messages (#282): one row per pinned transcript message, current
    // state beside the `message_pin_updated` events that maintain it. The
    // preview snapshot keeps a pin readable when its history page is not
    // loaded, and after its turn is rewound away.
    "
    BEGIN;
    CREATE TABLE thread_message_pins (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        preview TEXT NOT NULL,
        pinned_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, message_id)
    );
    CREATE INDEX thread_message_pins_thread ON thread_message_pins(thread_id, seq);
    COMMIT;
    ",
    // The diff layout chosen in one thread ('unified' or 'split'); NULL follows the client's
    // default. Only `threads.update` writes it; a thread upsert never touches it.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN diff_layout TEXT;
    COMMIT;
    ",
    // A thread started from a quoted selection (#290) records its source
    // (`QuotedFrom` as JSON) so the quote stays traceable across restarts.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN quoted_from TEXT;
    COMMIT;
    ",
    // Whether the person set the thread's title by hand (#416): an agent
    // renaming its own thread must not silently replace such a title. Only
    // the title writers change it; a thread upsert never touches it.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN title_set_by_hand INTEGER NOT NULL DEFAULT 0;
    COMMIT;
    ",
    // The person's tags for organizing the sidebar (#307), as a JSON list.
    // Only `threads.update` (and a fork or move copying them) writes it; a
    // thread upsert never touches it.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN tags TEXT;
    COMMIT;
    ",
    // The branch a local thread's checkout was on when it last ran (#199), so
    // the composer can warn before a send resumes it on a different branch.
    // NULL for worktree and group threads and threads that have not run since.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN branch TEXT;
    COMMIT;
    ",
    // The interaction mode chosen for one thread (#111): 'plan' or 'debug';
    // NULL is the default behavior. Only `threads.update` writes it; a thread
    // upsert never touches it.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN interaction_mode TEXT;
    COMMIT;
    ",
    // The MCP gateway's tool calls (#201): one row per call, written before the call is sent and
    // finished after it, so a restart can tell which calls it interrupted. No arguments or results.
    "
    BEGIN;
    CREATE TABLE mcp_gateway_operations (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        server TEXT NOT NULL,
        tool TEXT NOT NULL,
        state TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        problem TEXT,
        UNIQUE(session_id, call_id)
    );
    CREATE INDEX mcp_gateway_operations_started ON mcp_gateway_operations(started_at);
    COMMIT;
    ",
    // Snooze (#47): a deadline or an indefinite flag on the thread itself, plus when
    // the last timed snooze woke it. Only `threads.update` and the wake paths write
    // them; a thread upsert never touches them.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN snoozed_until TEXT;
    ALTER TABLE threads ADD COLUMN snoozed_indefinitely INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE threads ADD COLUMN snooze_woke_at TEXT;
    COMMIT;
    ",
    // The model-comparison group a thread belongs to (#42): siblings started
    // from one prompt on several models share the id. NULL for ordinary threads.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN comparison_group_id TEXT;
    COMMIT;
    ",
    // Manual settling (#1): 1 while `older_at` was set by the person settling
    // the thread, so the auto-settle sweep keeps it settled whatever the
    // inactivity setting says. A new turn, reopening, unarchiving and the
    // "Never auto-settle" exemption clear it with `older_at`.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN settled_manually INTEGER NOT NULL DEFAULT 0;
    COMMIT;
    ",
    // Agent-proposed schedules (#106): `proposal` is the `ScheduleProposal` as JSON; such a schedule's `runnable` is 0
    // until a person approves its current content. `seen_at` is when a person last opened the schedule, so failed runs
    // after it count as unseen. A thread whose proposal a person discarded is remembered, so its agent asks no more.
    "
    BEGIN;
    ALTER TABLE schedules ADD COLUMN proposal TEXT;
    ALTER TABLE schedules ADD COLUMN seen_at TEXT;
    CREATE TABLE schedule_proposal_declines (
        thread_id TEXT PRIMARY KEY,
        declined_at TEXT NOT NULL
    );
    COMMIT;
    ",
    // The thread a finished child was archived with (#457): set only by the
    // archive cascade, cleared by restoring or archiving the child on its
    // own, so restoring a parent returns exactly the set that went with it.
    // A thread upsert never touches it.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN archived_with TEXT;
    COMMIT;
    ",
    // A thread's first page reads its provider usage, async questions and
    // provider commands at the snapshot (`ThreadSideState`). Without these
    // the three reads walked every event of the thread, about 37 ms on a
    // 40k-event thread for every new head of a live one. The kind lists
    // must stay identical to the queries' lists for SQLite to use them.
    "
    BEGIN;
    CREATE INDEX events_provider_usage ON events(thread_id, seq)
      WHERE kind IN ('provider_usage_updated', 'session_transitioned', 'context_rotated');
    CREATE INDEX events_async_questions ON events(thread_id, seq)
      WHERE kind IN ('async_questions_requested', 'async_questions_answered');
    CREATE INDEX events_provider_commands ON events(thread_id, seq)
      WHERE kind = 'provider_commands_updated';
    COMMIT;
    ",
    // Additional folders anywhere on the machine (#997). The main folder stays `projects.path`.
    // A removed folder keeps its row with `removed_at` set (a tombstone), so thread history can
    // still name it and a re-added path gets a fresh id. `roots_revision` guards concurrent editors;
    // only `project_roots_apply` writes it, so a `projects.update` never touches the folder list.
    "
    BEGIN;
    ALTER TABLE projects ADD COLUMN roots_revision INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE project_roots (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        alias TEXT NOT NULL,
        path TEXT NOT NULL,
        is_git INTEGER NOT NULL DEFAULT 0,
        git_top_level TEXT,
        -- `RootAccess`: read_only or read_write.
        access TEXT NOT NULL DEFAULT 'read_only',
        position INTEGER NOT NULL,
        -- `MemberStatus` from the last probe: ok or missing.
        status TEXT NOT NULL DEFAULT 'ok',
        added_at TEXT NOT NULL,
        removed_at TEXT
    );
    CREATE INDEX project_roots_order ON project_roots(project_id, position) WHERE removed_at IS NULL;
    COMMIT;
    ",
    // A thread's additional folders (#997): JSON of Vec<ThreadRoot>, written once when the thread
    // starts and never changed by an upsert, so a project edit can't widen an old chat.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN roots TEXT;
    COMMIT;
    ",
    // The mutating-request ledger: one row per client-minted command id, so
    // a resent request replays its outcome instead of running twice. Only a
    // request fingerprint is kept, never the params. Eviction nulls the
    // outcome and keeps the row as a tombstone.
    "
    BEGIN;
    CREATE TABLE command_ledger (
        principal TEXT NOT NULL,
        command_id TEXT NOT NULL,
        method TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        subject TEXT,
        create_style INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        outcome TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT,
        PRIMARY KEY (principal, command_id)
    );
    CREATE INDEX command_ledger_subject ON command_ledger(subject) WHERE subject IS NOT NULL;
    CREATE INDEX command_ledger_finished ON command_ledger(state, finished_at);
    COMMIT;
    ",
    // The last finished turn's attention policy (#990): 'silent' for a quiet
    // scheduled check or an idle compaction, 'notify' for an ordinary
    // completion, NULL for none. Only the turn lifecycle writes it; an
    // upsert never touches it. Backfilled from each thread's latest turn
    // event so a silent turn that finished before this column existed does
    // not resurface as needing attention after the upgrade.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN last_turn_attention TEXT;
    UPDATE threads SET last_turn_attention = CASE
      WHEN EXISTS (
        SELECT 1 FROM events e
        WHERE e.thread_id = threads.id AND e.kind = 'turn_completed'
          AND (COALESCE(json_extract(e.payload, '$.quiet'), 0) = 1
               OR EXISTS (SELECT 1 FROM events i WHERE i.thread_id = threads.id
                          AND i.turn_id = e.turn_id AND i.kind = 'idle_compaction_started'))
          AND e.seq = (SELECT MAX(seq) FROM events
                       WHERE thread_id = threads.id
                         AND kind IN ('turn_started', 'turn_completed', 'turn_failed'))
      ) THEN 'silent'
      WHEN EXISTS (
        SELECT 1 FROM events e
        WHERE e.thread_id = threads.id AND e.kind = 'turn_completed'
          AND COALESCE(json_extract(e.payload, '$.stop_reason'), '') = 'completed'
          AND e.seq = (SELECT MAX(seq) FROM events
                       WHERE thread_id = threads.id
                         AND kind IN ('turn_started', 'turn_completed', 'turn_failed'))
      ) THEN 'notify'
      ELSE NULL END;
    COMMIT;
    ",
    // A turn record keeps the split between the main agent loop and the work
    // around it (subagents, compaction, side requests), the reasoning part of
    // output, and whether the figures are partial because the turn ended
    // early or was refused. The other counts are subsets of the totals.
    "
    BEGIN;
    ALTER TABLE turn_usage ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE turn_usage ADD COLUMN other_input_tokens INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE turn_usage ADD COLUMN other_output_tokens INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE turn_usage ADD COLUMN other_cache_read_tokens INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE turn_usage ADD COLUMN other_cache_write_tokens INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE turn_usage ADD COLUMN partial INTEGER NOT NULL DEFAULT 0;
    COMMIT;
    ",
    // A thread's persistent goal (#114): one row per thread, current state
    // beside the `thread_goal_updated` events that maintain it. The daemon
    // reads it at every turn dispatch, so it survives compaction, harness
    // switches and restarts without entering the message history.
    "
    BEGIN;
    CREATE TABLE thread_goals (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL
    );
    COMMIT;
    ",
    // Durable quarantine records for provider events the pump could not
    // persist (#149): bounded cause summary plus the original byte count,
    // truncated flag and full-cause hash, pruned per thread on insert.
    "
    BEGIN;
    CREATE TABLE provider_event_quarantine (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        event_identity TEXT NOT NULL,
        event_count INTEGER NOT NULL,
        cause_summary TEXT NOT NULL,
        cause_bytes INTEGER NOT NULL,
        cause_truncated INTEGER NOT NULL,
        cause_hash TEXT NOT NULL,
        quarantined_at TEXT NOT NULL
    );
    CREATE INDEX provider_event_quarantine_thread ON provider_event_quarantine(thread_id, id);
    COMMIT;
    ",
    // The one-hour part of a turn's cache writes, kept apart because it
    // prices above short-term writes. A subset of cache_write_tokens;
    // rows recorded before the split read as zero and total as before.
    "
    BEGIN;
    ALTER TABLE turn_usage ADD COLUMN cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0;
    COMMIT;
    ",
    // Secret-like command history (#113) recorded before masked-only storage
    // kept the raw text in `command` beside the masked display form. Scrub it
    // in place so no secret-looking text stays in the store or reaches a
    // history list; the masked row itself, with its exit status, survives.
    "
    BEGIN;
    UPDATE terminal_command_history SET command = display_command
      WHERE secret_like != 0 AND command != display_command;
    COMMIT;
    ",
    // A thread whose stored events this build cannot decode keeps a named
    // problem marker beside its status, so clients can say why it cannot
    // be read instead of showing a generic failure. Only startup recovery
    // writes it; a thread upsert never touches it.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN problem TEXT;
    COMMIT;
    ",
    // Borrowed draft attachments (#1877): a client restoring an attachment
    // from a sent prompt pins its upload here, so the asset sweep keeps the
    // file while the draft holds it even if the original thread goes away.
    // Pins expire, so a draft nobody returns to cannot leak the file forever.
    "
    BEGIN;
    CREATE TABLE asset_pins (
        asset_id TEXT PRIMARY KEY,
        expires_at TEXT NOT NULL
    );
    COMMIT;
    ",
    // Finished one-time schedule cleanup (#1523): the persisted removal date,
    // set only when the schedule first becomes eligible so an upgrade backlog
    // gets the full visible grace period. Edits, runs and pauses clear it.
    "
    BEGIN;
    ALTER TABLE schedules ADD COLUMN cleanup_after TEXT;
    COMMIT;
    ",
    // Whether a turn ran at the agent's fast speed tier (#1442). Rows recorded
    // before it read as standard, which is what they were priced at.
    "
    BEGIN;
    ALTER TABLE turn_usage ADD COLUMN fast INTEGER NOT NULL DEFAULT 0;
    COMMIT;
    ",
    // The latest turn's recap for the attention list (#178), as JSON. Written
    // only by its own setter, never by a thread upsert.
    "
    BEGIN;
    ALTER TABLE threads ADD COLUMN recap TEXT;
    COMMIT;
    ",
    // History search and message paging skip streaming deltas and tool events.
    "CREATE INDEX events_history_messages ON events(thread_id, seq)
       WHERE kind IN ('turn_started','assistant_message_completed');",
    // A dirty row stays searchable directly until its postings commit. Only the
    // background indexer writes the virtual table, including during compaction.
    "CREATE VIRTUAL TABLE history_fts USING fts5(
       body, tokenize='trigram case_sensitive 1', content='', contentless_delete=1, detail=none
     );
     CREATE TABLE history_pending(seq INTEGER PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0);
     INSERT INTO history_pending(seq) SELECT seq FROM events INDEXED BY events_history_messages
       WHERE kind IN ('turn_started','assistant_message_completed');
     CREATE TRIGGER history_insert AFTER INSERT ON events
       WHEN NEW.kind IN ('turn_started','assistant_message_completed')
       BEGIN INSERT INTO history_pending(seq) VALUES(NEW.seq)
         ON CONFLICT(seq) DO UPDATE SET revision=revision+1; END;
     CREATE TRIGGER history_update AFTER UPDATE OF payload,kind ON events
       WHEN OLD.kind IN ('turn_started','assistant_message_completed') OR NEW.kind IN ('turn_started','assistant_message_completed')
       BEGIN INSERT INTO history_pending(seq) VALUES(NEW.seq)
         ON CONFLICT(seq) DO UPDATE SET revision=revision+1; END;
     CREATE TRIGGER history_delete AFTER DELETE ON events
       WHEN OLD.kind IN ('turn_started','assistant_message_completed')
       BEGIN INSERT INTO history_pending(seq) VALUES(OLD.seq)
         ON CONFLICT(seq) DO UPDATE SET revision=revision+1; END;",
    // Pending async questions drop ones recorded after a rewind for a
    // removed turn (#556), so their side-state read also sees turn starts
    // and rewinds. The kind list must stay identical to the query's list
    // for SQLite to use the partial index.
    "
    BEGIN;
    DROP INDEX events_async_questions;
    CREATE INDEX events_async_questions ON events(thread_id, seq)
      WHERE kind IN ('async_questions_requested', 'async_questions_answered', 'turn_started', 'workspace_reverted');
    COMMIT;
    ",
];

pub fn migrate(conn: &Connection) -> Result<()> {
    migrate_to(conn, MIGRATIONS.len())
}

/// Apply migrations up to `target` (a schema version). Tests use it to build an older database.
pub(crate) fn migrate_to(conn: &Connection, target: usize) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    // A newer Koko migrated this store. Running older code against it could misread or corrupt rows
    // (a stale deb or an old AppImage next to a newer install shares `~/.koko`), so refuse to open it.
    if version > MIGRATIONS.len() as i64 {
        anyhow::bail!(
            "this data folder was upgraded by a newer Koko (schema {version}, this build knows {}). Update Koko, or open the folder with the newer version",
            MIGRATIONS.len()
        );
    }
    if version < 0 {
        anyhow::bail!(
            "this data folder has a damaged schema version ({version}). Restore it from a backup, or open it with the Koko version that wrote it"
        );
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().take(target).skip(version as usize) {
        apply(conn, (i + 1) as i64, sql)?;
        tracing::info!(version = i + 1, "applied store migration");
    }
    Ok(())
}

/// Apply one migration and its `user_version` bump in a single transaction
/// (issue #305). A migration that fails, or a process that dies inside one,
/// leaves the store exactly at the previous version: the next start retries
/// the same migration whole instead of running it again over half-applied
/// statements, which is how an update turned into a restart loop. Some
/// migrations carry their own `BEGIN;` and `COMMIT;`; those are unwrapped so
/// the version bump commits with the migration, never after it.
fn apply(conn: &Connection, version: i64, sql: &str) -> Result<()> {
    let trimmed = sql.trim();
    let body = trimmed.strip_prefix("BEGIN;").unwrap_or(trimmed).trim_end();
    let body = body.strip_suffix("COMMIT;").unwrap_or(body);
    let run = || -> Result<()> {
        // Immediate, so a competing start waits instead of migrating the
        // same store at the same time; the version is re-read inside, so the
        // start that waited finds the migration already applied and skips it.
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let current: i64 = match conn.query_row("PRAGMA user_version", [], |row| row.get(0)) {
            Ok(current) => current,
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(error.into());
            }
        };
        if current >= version {
            conn.execute_batch("ROLLBACK")?;
            return Ok(());
        }
        let applied =
            conn.execute_batch(body).and_then(|()| conn.pragma_update(None, "user_version", version)).map_err(anyhow::Error::from);
        match applied {
            Ok(()) => conn.execute_batch("COMMIT").map_err(anyhow::Error::from),
            Err(error) => {
                // The rollback is best effort: the migration error is the one
                // the caller needs, and a failed rollback leaves the
                // connection unusable either way.
                let _ = conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    };
    run().with_context(|| format!("store migration {version} did not apply; the data folder is unchanged at schema {}", version - 1))
}

#[cfg(test)]
pub(crate) fn migration_count() -> usize {
    MIGRATIONS.len()
}

/// How many migrations come before the first one containing `needle`, so a test can stop just
/// short of it however many migrations land after it.
#[cfg(test)]
pub(crate) fn migrations_before(needle: &str) -> Option<usize> {
    MIGRATIONS.iter().position(|sql| sql.contains(needle))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user_version(conn: &Connection) -> i64 {
        conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap()
    }

    #[test]
    fn a_failed_migration_leaves_no_partial_statements_and_retries_whole() {
        let conn = Connection::open_in_memory().unwrap();
        // The second statement fails after the first one ran: without one
        // transaction the table would stay and every retry would fail on it.
        let broken = "CREATE TABLE kept (id INTEGER); INSERT INTO missing VALUES (1);";
        let error = apply(&conn, 1, broken).unwrap_err();
        assert!(format!("{error:#}").contains("store migration 1 did not apply"), "{error:#}");
        assert_eq!(user_version(&conn), 0, "the version bump rolled back with the migration");
        let tables: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE name = 'kept'", [], |row| row.get(0)).unwrap();
        assert_eq!(tables, 0, "no partial statement survives");
        // The retry is the same migration whole, and it lands.
        apply(&conn, 1, "CREATE TABLE kept (id INTEGER);").unwrap();
        assert_eq!(user_version(&conn), 1);
    }

    #[test]
    fn a_migration_with_its_own_transaction_commits_with_its_version() {
        let conn = Connection::open_in_memory().unwrap();
        apply(&conn, 1, "\n    BEGIN;\n    CREATE TABLE kept (id INTEGER);\n    COMMIT;\n    ").unwrap();
        assert_eq!(user_version(&conn), 1);
        // A failing wrapped migration rolls back the same way.
        assert!(apply(&conn, 2, "BEGIN; CREATE TABLE gone (id INTEGER); INSERT INTO missing VALUES (1); COMMIT;").is_err());
        assert_eq!(user_version(&conn), 1);
        let tables: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE name = 'gone'", [], |row| row.get(0)).unwrap();
        assert_eq!(tables, 0);
    }

    #[test]
    fn a_migration_a_competing_start_already_applied_is_skipped() {
        let conn = Connection::open_in_memory().unwrap();
        apply(&conn, 1, "CREATE TABLE kept (id INTEGER);").unwrap();
        // The same version again would fail on the existing table; the
        // re-read inside the transaction skips it instead.
        apply(&conn, 1, "CREATE TABLE kept (id INTEGER);").unwrap();
        assert_eq!(user_version(&conn), 1);
    }

    #[test]
    fn every_migration_applies_in_order_and_a_second_run_is_a_no_op() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        assert_eq!(user_version(&conn), MIGRATIONS.len() as i64);
        migrate(&conn).unwrap();
        assert_eq!(user_version(&conn), MIGRATIONS.len() as i64);
    }
}
