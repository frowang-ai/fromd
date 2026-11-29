use super::*;
use tempfile::tempdir;

#[test]
fn checkpoint_reports_busy_and_allows_retry_after_reader_releases() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(dir.path(), 100_000).unwrap();
    store.conn.busy_timeout(std::time::Duration::from_millis(5)).unwrap();
    let id = store.create("before", "draft").unwrap().active_id.unwrap();
    store.checkpoint().unwrap();
    let reader = Connection::open(dir.path().join("drafts.sqlite")).unwrap();
    reader.execute_batch("BEGIN; SELECT * FROM documents;").unwrap();
    store.update(&id, "after", 1).unwrap();
    assert!(store.checkpoint().is_err());
    reader.execute_batch("ROLLBACK;").unwrap();
    store.checkpoint().unwrap();
    assert_eq!(store.read_stored(&id).unwrap().markdown, "after");
}
#[test]
fn update_checkpoint_reopen_retains_all_drafts_shelves_and_resource_ownership() {
    let dir = tempdir().unwrap();
    let png = include_bytes!("../../../tests/fixtures/synthetic-resource.png");
    let (id, shelved, image, attachment, view);
    {
        let mut store = Store::open(dir.path(), 100_000).unwrap();
        id = store.create("未命名草稿", "").unwrap().active_id.unwrap();
        let resources = store.import_resources(&id, &[ResourceInput { name: "sample.png".into(), size: png.len(), image: true }], png).unwrap();
        image = resources[0].reference.clone();
        attachment = store.import_resources(&id, &[ResourceInput { name: "data.txt".into(), size: 7, image: false }], b"payload").unwrap()[0].reference.clone();
        store.update(&id, &format!("最新正文 ![]({image}) [附件]({attachment})"), 1).unwrap();
        view = serde_json::json!({"mode":"source","scrollTop":321});
        store.set_view(&id, view.clone()).unwrap();
        shelved = store.create("收起页面正文", "收起标题").unwrap().active_id.unwrap();
        store.shelve(&shelved).unwrap();
        store.checkpoint().unwrap();
    }
    let mut reopened = Store::open(dir.path(), 100_000).unwrap();
    let snapshot = reopened.snapshot().unwrap();
    assert_eq!(snapshot.documents.len(), 2);
    let draft = reopened.read(&id).unwrap();
    assert!(draft.metadata.path.is_none());
    assert_eq!(draft.metadata.view_state, view);
    assert!(draft.markdown.contains("最新正文"));
    assert!(snapshot.documents.iter().find(|d| d.id == shelved).unwrap().shelved);
    assert_eq!(reopened.read(&shelved).unwrap().markdown, "收起页面正文");
    assert_eq!(reopened.resource_image(&id, &image).unwrap().0, png);
    assert_eq!(fs::read(reopened.managed_attachment(&id, &attachment).unwrap().unwrap()).unwrap(), b"payload");
}
#[test]
fn nullable_active_and_schema3_round_trip() {
    let dir = tempdir().unwrap();
    let id;
    {
        let mut store = Store::open(dir.path(), 100_000).unwrap();
        assert!(store.snapshot().unwrap().active_id.is_none());
        id = store.create("正文", "独立名称").unwrap().active_id.unwrap();
        store.shelve(&id).unwrap();
        assert!(store.snapshot().unwrap().active_id.is_none());
    }
    let store = Store::open(dir.path(), 100_000).unwrap();
    let snap = store.snapshot().unwrap();
    assert!(snap.active_id.is_none());
    assert!(snap.documents[0].shelved);
    assert_eq!(store.read_stored(&id).unwrap().markdown, "正文");
    assert_eq!(snap.documents[0].title, "独立名称");
}
#[test]
fn capacity_failure_rolls_back_create_update_name_and_view() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(dir.path(), 700).unwrap();
    let id = store.create("abc", "name").unwrap().active_id.unwrap();
    let before = store.read_stored(&id).unwrap();
    assert!(store.create(&"x".repeat(900), "oversize").is_err());
    assert_eq!(store.snapshot().unwrap().documents.len(), 1);
    assert!(store.update(&id, &"x".repeat(900), 1).is_err());
    assert_eq!(store.read_stored(&id).unwrap().markdown, "abc");
    assert!(store.rename(&id, &"x".repeat(800)).is_err());
    assert_eq!(store.read_stored(&id).unwrap().title, before.title);
    let view =
        serde_json::json!({"mode":"source","scrollTop":10,"sourceSelection":{"start":0,"end":0}});
    store.set_view(&id, view).unwrap();
    store.max_bytes = 1;
    assert!(store
        .set_view(&id, serde_json::json!({"mode":"source","scrollTop":999}))
        .is_err());
    assert_eq!(store.read_stored(&id).unwrap().view_state["scrollTop"], 10);
}
#[test]
fn undo_failure_keeps_record_and_never_activates_a_shelved_page() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(dir.path(), 100_000).unwrap();
    let old = store.create("keep", "A").unwrap().active_id.unwrap();
    store.shelve(&old).unwrap();
    store.remove(&old, "discard").unwrap();
    store.conn.execute_batch("CREATE TRIGGER fail_insert BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT,'forced failure'); END;").unwrap();
    assert!(store.undo_remove().is_err());
    assert!(store.last_removed.is_some());
    store
        .conn
        .execute_batch("DROP TRIGGER fail_insert")
        .unwrap();
    let restored = store.undo_remove().unwrap();
    assert_ne!(restored.documents[0].id, old);
    assert!(restored.documents[0].shelved);
    assert!(restored.active_id.is_none());
    assert!(store.update(&old, "late write", 99).is_err());
}
#[test]
fn revision_conflicts_and_unchanged_retry_are_distinguished() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(dir.path(), 100_000).unwrap();
    let id = store.create("", "draft").unwrap().active_id.unwrap();
    let updated = store.update(&id, "最新输入", 1).unwrap();
    let retried = store.update(&id, "最新输入", 1).unwrap();
    assert_eq!(updated.id, id);
    assert_eq!(updated.revision, 1);
    assert!(updated.dirty && updated.body_in_db && !updated.conflict);
    assert_eq!(serde_json::to_value(&updated).unwrap(), serde_json::to_value(&retried).unwrap());
    assert!(store.update(&id, "stale", 0).is_err());
    assert!(store.update(&id, "same-version overwrite", 1).is_err());
    assert_eq!(store.read_stored(&id).unwrap().markdown, "最新输入");
}
#[test]
fn schema3_fixture_keeps_id_hash_title_order_and_old_view_fields() {
    let dir = tempdir().unwrap();
    let conn = Connection::open(dir.path().join("drafts.sqlite")).unwrap();
    conn.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT); INSERT INTO settings VALUES('version','3'),('activeId','old-id'); CREATE TABLE documents(id TEXT PRIMARY KEY,title TEXT NOT NULL,path TEXT,markdown TEXT NOT NULL,savedHash TEXT NOT NULL,contentHash TEXT NOT NULL,baseline TEXT,bom INTEGER NOT NULL,eol TEXT NOT NULL,revision INTEGER NOT NULL,conflict INTEGER NOT NULL,viewState TEXT NOT NULL,position INTEGER NOT NULL,size INTEGER NOT NULL DEFAULT 0,shelved INTEGER NOT NULL DEFAULT 0);").unwrap();
    conn.execute("INSERT INTO documents VALUES('old-id','同名稿',NULL,'# 原标题',?1,?2,NULL,0,?3,8,0,?4,3,0,0)",params![digest(""),digest("# 原标题"),"\r\n",r#"{"mode":"rendered","scrollTop":321,"selection":{"anchor":12,"head":12},"sourceSelection":{"start":2,"end":2}}"#]).unwrap();
    drop(conn);
    let store = Store::open(dir.path(), 100_000).unwrap();
    let doc = store.read_stored("old-id").unwrap();
    assert_eq!(doc.title, "同名稿");
    assert_eq!(doc.revision, 8);
    assert_eq!(doc.position, 3);
    assert_eq!(doc.view_state["scrollTop"], 321);
    assert_eq!(
        store.snapshot().unwrap().active_id.as_deref(),
        Some("old-id")
    );
}
#[test]
fn removing_a_file_page_preserves_original_and_utf8_bom_crlf() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("original.md");
    fs::write(&file, b"\xef\xbb\xbf# first\r\nline\r\n").unwrap();
    let mut store = Store::open(&dir.path().join("profile"), 100_000).unwrap();
    let id = store.open_file(&file).unwrap().active_id.unwrap();
    assert!(store.rename(&id, "forbidden").is_err());
    store.update(&id, "# 改写\n行\n", 1).unwrap();
    store.save_file(&id, None).unwrap();
    let bytes = fs::read(&file).unwrap();
    assert!(bytes.starts_with(&[239, 187, 191]));
    assert!(String::from_utf8(bytes).unwrap().contains("\r\n"));
    store.remove(&id, "saved").unwrap();
    assert!(file.exists());
    assert_eq!(store.snapshot().unwrap().documents.len(), 0);
}
#[test]
fn external_change_blocks_overwrite_and_undo_recovers_duplicate_path_as_draft() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("file.md");
    fs::write(&file, "disk").unwrap();
    let mut store = Store::open(&dir.path().join("profile"), 100_000).unwrap();
    let id = store.open_file(&file).unwrap().active_id.unwrap();
    store.update(&id, "local", 1).unwrap();
    fs::write(&file, "external").unwrap();
    assert!(store.save_file(&id, None).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "external");
    store.remove(&id, "discard").unwrap();
    store.open_file(&file).unwrap();
    let snap = store.undo_remove().unwrap();
    assert_eq!(snap.documents.len(), 2);
    let recovered = snap.documents.iter().find(|d| d.path.is_none()).unwrap();
    assert_ne!(recovered.id, id);
    assert!(recovered.title.contains("恢复"));
}

#[test]
fn auto_sync_checks_path_revision_and_disk_bytes_before_replacing_markdown() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(&dir.path().join("profile"), MAX_SESSION_BYTES).unwrap();
    let file = dir.path().join("note.MARKDOWN");
    fs::write(&file, b"\xef\xbb\xbforiginal\r\n").unwrap();
    let id = store.open_file(&file).unwrap().active_id.unwrap();
    let path = store.snapshot().unwrap().documents[0].path.clone().unwrap();
    store.update(&id, "edited\n", 1).unwrap();
    assert!(store.sync_file(&id, &path, 0).is_err());
    assert!(store.sync_file(&id, "other.md", 1).is_err());
    assert_eq!(fs::read(&file).unwrap(), b"\xef\xbb\xbforiginal\r\n");
    assert!(!store.sync_file(&id, &path, 1).unwrap().documents[0].dirty);
    assert_eq!(fs::read(&file).unwrap(), b"\xef\xbb\xbfedited\r\n");

    store.update(&id, "second local version", 2).unwrap();
    fs::write(&file, "external change").unwrap();
    let snapshot = store.sync_file(&id, &path, 2).unwrap();
    assert!(snapshot.documents[0].dirty && snapshot.documents[0].conflict);
    assert_eq!(fs::read_to_string(&file).unwrap(), "external change");
    assert_eq!(store.read(&id).unwrap().markdown, "second local version");
    let txt = dir.path().join("notes.txt");
    fs::write(&txt, "original").unwrap();
    let id = store.open_file(&txt).unwrap().active_id.unwrap();
    let path = store.read_stored(&id).unwrap().path.unwrap();
    store.update(&id, "local only", 1).unwrap();
    store.sync_file(&id, &path, 1).unwrap();
    assert_eq!(fs::read_to_string(txt).unwrap(), "original");
}

#[test]
fn auto_sync_claims_a_completed_write_after_a_failed_sqlite_commit() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(&dir.path().join("profile"), MAX_SESSION_BYTES).unwrap();
    let file = dir.path().join("note.md");
    fs::write(&file, "first").unwrap();
    let id = store.open_file(&file).unwrap().active_id.unwrap();
    let path = store.read_stored(&id).unwrap().path.unwrap();
    store.update(&id, "already written", 1).unwrap();
    store.conn.execute_batch("PRAGMA foreign_keys=ON;
        CREATE TABLE parent(id INTEGER PRIMARY KEY);
        CREATE TABLE deferred_guard(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fail_sync_commit AFTER UPDATE OF savedHash ON documents BEGIN
            INSERT INTO deferred_guard VALUES(42);
        END;").unwrap();
    assert!(store.sync_file(&id, &path, 1).unwrap_err().to_string().contains("关联提交失败"));
    assert_eq!(fs::read_to_string(&file).unwrap(), "already written");
    assert!(store.read_stored(&id).unwrap().dirty());
    store.conn.execute_batch("DROP TRIGGER fail_sync_commit;").unwrap();
    let snapshot = store.sync_file(&id, &path, 1).unwrap();
    assert!(!snapshot.documents[0].dirty && !snapshot.documents[0].conflict);
    assert_eq!(snapshot.documents[0].revision, 1);
}

#[test]
fn large_clean_file_uses_disk_for_body_search_and_undo_but_keeps_dirty_recovery() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(&dir.path().join("profile"), RESIDENT_BODY_BYTES as i64 + 8192).unwrap();
    let file = dir.path().join("large.md");
    let body = format!("{}\n唯一正文命中", "中".repeat(RESIDENT_BODY_BYTES / 3));
    fs::write(&file, &body).unwrap();
    let id = store.open_file(&file).unwrap().active_id.unwrap();
    let row = store.read_stored(&id).unwrap();
    assert!(!row.body_in_db && row.markdown.is_empty());
    assert!(serde_json::to_value(store.snapshot().unwrap()).unwrap()["documents"][0].get("preview").is_none());
    assert_eq!(store.read(&id).unwrap().markdown, body);
    let plan = store.prepare_search("唯一正文").unwrap();
    let location = plan.finish().pop().unwrap().location.unwrap();
    assert_eq!(location.line, 2);
    let plan = store.prepare_search("唯一正文").unwrap();
    fs::remove_file(&file).unwrap();
    assert!(plan.finish().is_empty());
    assert!(store.read(&id).unwrap_err().to_string().contains("原文件不可用"));
    assert!(store.snapshot().unwrap().documents[0].conflict);
    store.remove(&id, "discard").unwrap();
    fs::write(&file, &body).unwrap();
    let reopened = store.open_file(&file).unwrap().active_id.unwrap();
    assert_eq!(store.undo_remove().unwrap().active_id.as_deref(), Some(reopened.as_str()));
    assert_eq!(store.snapshot().unwrap().documents.len(), 1);
    let local = body + "本地编辑";
    store.update(&reopened, &local, 1).unwrap();
    fs::remove_file(&file).unwrap();
    let path = store.read_stored(&reopened).unwrap().path.unwrap();
    let snapshot = store.sync_file(&reopened, &path, 1).unwrap();
    assert!(snapshot.documents[0].body_in_db && snapshot.documents[0].conflict);
    assert_eq!(store.read(&reopened).unwrap().markdown, local);
}

#[test]
fn markdown_capacity_includes_bom_and_crlf_when_writing() {
    let dir = tempdir().unwrap();
    let profile = dir.path().join("profile");
    let mut store = Store::open(&profile, MAX_SESSION_BYTES).unwrap();
    let file = dir.path().join("limit.md");
    fs::write(&file, b"\xef\xbb\xbfstart\r\n").unwrap();
    let id = store.open_file(&file).unwrap().active_id.unwrap();
    let path = store.read_stored(&id).unwrap().path.unwrap();
    let mut body = "a".repeat(MAX_DOCUMENT_BYTES - 6);
    body.push_str("\nx");
    store.update(&id, &body, 1).unwrap();
    let snapshot = store.sync_file(&id, &path, 1).unwrap();
    assert_eq!(fs::metadata(&file).unwrap().len(), MAX_DOCUMENT_BYTES as u64);
    assert!(!snapshot.documents[0].body_in_db);
    assert_eq!(store.conn.pragma_query_value(None, "auto_vacuum", |r| r.get::<_, i64>(0)).unwrap(), 1);
    check_compacted_database(&profile, store);
    let mut store = Store::open(&profile, MAX_SESSION_BYTES).unwrap();
    body.push('x');
    store.update(&id, &body, 2).unwrap();
    assert!(store.sync_file(&id, &path, 2).unwrap_err().to_string().contains("64 MiB"));
    assert_eq!(fs::metadata(&file).unwrap().len(), MAX_DOCUMENT_BYTES as u64);
    assert!(store.read_stored(&id).unwrap().dirty());
}

fn check_compacted_database(profile: &Path, store: Store) {
    let database = profile.join("drafts.sqlite");
    let wal = profile.join("drafts.sqlite-wal");
    let sizes = || (
        fs::metadata(&database).unwrap().len(),
        fs::metadata(&wal).map(|info| info.len()).unwrap_or(0),
    );
    let before = sizes();
    store.checkpoint().unwrap();
    let checkpointed = sizes();
    drop(store);
    let closed = sizes();
    println!("SQLite main/WAL bytes before checkpoint {before:?}; after checkpoint {checkpointed:?}; after close {closed:?}");
    assert!(checkpointed.0 < 1024 * 1024 && checkpointed.1 == 0);
    assert!(closed.0 < 1024 * 1024 && closed.1 == 0);
}

#[test]
fn legacy_database_reclaims_large_freelist_at_checkpoint_and_keeps_drafts() {
    let dir = tempdir().unwrap();
    let profile = dir.path().join("profile");
    fs::create_dir(&profile).unwrap();
    let legacy = Connection::open(profile.join("drafts.sqlite")).unwrap();
    legacy.execute_batch("PRAGMA auto_vacuum=NONE; CREATE TABLE old_fixture(value TEXT);").unwrap();
    drop(legacy);

    let mut store = Store::open(&profile, MAX_SESSION_BYTES).unwrap();
    let draft = store.create("keep this recovery body", "draft").unwrap().active_id.unwrap();
    let note = dir.path().join("large.md");
    fs::write(&note, "original").unwrap();
    let id = store.open_file(&note).unwrap().active_id.unwrap();
    let path = store.read_stored(&id).unwrap().path.unwrap();
    let edited = "a".repeat(36 * 1024 * 1024);
    store.update(&id, &edited, 1).unwrap();
    store.sync_file(&id, &path, 1).unwrap();
    assert!(!store.read_stored(&id).unwrap().body_in_db);
    assert!(fs::metadata(profile.join("drafts.sqlite")).unwrap().len() >= edited.len() as u64);
    check_compacted_database(&profile, store);
    let mut reopened = Store::open(&profile, MAX_SESSION_BYTES).unwrap();
    assert_eq!(reopened.read(&draft).unwrap().markdown, "keep this recovery body");
    assert_eq!(reopened.read(&id).unwrap().markdown, edited);
}

#[cfg(unix)]
#[test]
fn auto_sync_keeps_original_unix_mode_and_never_recreates_a_deleted_target() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().unwrap();
    let mut store = Store::open(&dir.path().join("profile"), MAX_SESSION_BYTES).unwrap();
    let note = dir.path().join("note.md");
    fs::write(&note, "original").unwrap();
    fs::set_permissions(&note, fs::Permissions::from_mode(0o644)).unwrap();
    let id = store.open_file(&note).unwrap().active_id.unwrap();
    let path = store.read_stored(&id).unwrap().path.unwrap();
    store.update(&id, "updated", 1).unwrap();
    store.sync_file(&id, &path, 1).unwrap();
    assert_eq!(fs::metadata(&note).unwrap().permissions().mode() & 0o777, 0o644);
    store.update(&id, "recover this edit", 2).unwrap();
    fs::remove_file(&note).unwrap();
    let synced = store.sync_file(&id, &path, 2).unwrap();
    assert!(synced.documents[0].conflict && synced.documents[0].dirty);
    assert!(!note.exists());
    assert_eq!(store.read(&id).unwrap().markdown, "recover this edit");
}
#[test]
fn layout_failure_does_not_change_selection_or_shelving() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(dir.path(), 100_000).unwrap();
    let id = store.create("", "A").unwrap().active_id.unwrap();
    store.conn.execute_batch("CREATE TRIGGER fail_layout BEFORE UPDATE OF shelved ON documents BEGIN SELECT RAISE(ABORT,'forced failure'); END;").unwrap();
    assert!(store.shelve(&id).is_err());
    let snap = store.snapshot().unwrap();
    assert!(!snap.documents[0].shelved);
    assert_eq!(snap.active_id.as_deref(), Some(id.as_str()));
}

#[test]
fn search_all_drafts_shelves_unicode_and_reopen_without_disk_or_layout_changes() {
    let dir = tempdir().unwrap();
    let a;
    {
        let mut store = Store::open(dir.path(), 100_000).unwrap();
        a = store
            .create("第一行\n😀中文AbC内容", "草稿")
            .unwrap()
            .active_id
            .unwrap();
        let b = store
            .create("收起正文", "中文名称")
            .unwrap()
            .active_id
            .unwrap();
        store.shelve(&b).unwrap();
        let before = store.snapshot().unwrap();
        let hits = store.search("中文").unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].id, a);
        let loc = hits[0].location.as_ref().unwrap();
        assert_eq!((loc.line, loc.column, loc.length), (2, 1, 2));
        assert!(hits[1].shelved);
        assert!(hits[1].location.is_none());
        assert_eq!(store.search("abc").unwrap().len(), 1);
        assert!(store.search("%_' OR 1=1").unwrap().is_empty());
        assert!(store.search(&"a".repeat(257)).is_err());
        assert_eq!(
            store.snapshot().unwrap().layout_revision,
            before.layout_revision
        );
        assert_eq!(store.snapshot().unwrap().active_id, before.active_id);
    }
    let store = Store::open(dir.path(), 100_000).unwrap();
    assert_eq!(store.search("AbC").unwrap()[0].id, a);
}
#[test]
fn search_caps_pages_and_does_not_read_associated_disk_files() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(dir.path(), 1_000_000).unwrap();
    for _ in 0..103 {
        store.create("needle", "title").unwrap();
    }
    assert_eq!(store.search("needle").unwrap().len(), 100);
    let id = store.snapshot().unwrap().documents[0].id.clone();
    store
        .conn
        .execute(
            "UPDATE documents SET path=?1 WHERE id=?2",
            params![dir.path().join("missing.md").to_string_lossy(), id],
        )
        .unwrap();
    assert_eq!(store.search("needle").unwrap().len(), 100);
}

#[test]
fn visible_reorder_keeps_shelf_slots_active_and_persists_on_reopen() {
    let dir = tempdir().unwrap();
    let expected;
    let active;
    {
        let mut store = Store::open(dir.path(), 100_000).unwrap();
        let a = store.create("A", "A").unwrap().active_id.unwrap();
        let x = store.create("X", "X").unwrap().active_id.unwrap();
        let b = store.create("B", "B").unwrap().active_id.unwrap();
        let c = store.create("C", "C").unwrap().active_id.unwrap();
        store.shelve(&x).unwrap();
        store.activate(&b).unwrap();
        active = b.clone();
        let revision = store.snapshot().unwrap().layout_revision;
        let before = store.snapshot().unwrap();
        assert!(store
            .reorder_visible(&[c.clone(), a.clone(), a.clone()], revision)
            .is_err());
        assert_eq!(store.snapshot().unwrap().layout_revision, revision);
        let snap = store
            .reorder_visible(&[c.clone(), a.clone(), b.clone()], revision)
            .unwrap();
        expected = vec![c, x, a, b];
        assert_eq!(
            snap.documents
                .iter()
                .map(|d| d.id.clone())
                .collect::<Vec<_>>(),
            expected
        );
        assert!(snap.documents[1].shelved);
        assert_eq!(snap.active_id, before.active_id);
        assert!(store
            .reorder_visible(
                &[
                    expected[2].clone(),
                    expected[3].clone(),
                    expected[0].clone()
                ],
                revision
            )
            .is_err());
        assert_eq!(
            store.snapshot().unwrap().layout_revision,
            snap.layout_revision
        );
    }
    let store = Store::open(dir.path(), 100_000).unwrap();
    let snap = store.snapshot().unwrap();
    assert_eq!(
        snap.documents
            .iter()
            .map(|d| d.id.clone())
            .collect::<Vec<_>>(),
        expected
    );
    assert_eq!(snap.active_id, Some(active));
}
#[test]
fn failed_reorder_transaction_rolls_back_every_position_and_layout_revision() {
    let dir = tempdir().unwrap();
    let mut store = Store::open(dir.path(), 100_000).unwrap();
    let a = store.create("A", "A").unwrap().active_id.unwrap();
    let b = store.create("B", "B").unwrap().active_id.unwrap();
    let before = store.snapshot().unwrap();
    store.conn.execute_batch("CREATE TRIGGER fail_reorder BEFORE UPDATE OF position ON documents WHEN OLD.title='B' BEGIN SELECT RAISE(ABORT,'forced failure'); END;").unwrap();
    assert!(store
        .reorder_visible(&[b, a], before.layout_revision)
        .is_err());
    assert_eq!(
        serde_json::to_value(store.snapshot().unwrap()).unwrap(),
        serde_json::to_value(before).unwrap()
    );
}
#[test]
fn windows_path_key_normalizes_verbatim_drive_and_unc_prefixes() {
    assert_eq!(
        windows_path_key(r"\\?\C:\Users\Fro\Notes\Doc.md"),
        windows_path_key(r"c:/users/fro/notes/doc.md")
    );
    assert_eq!(
        windows_path_key(r"\\?\UNC\Server\Share\Doc.md"),
        windows_path_key(r"\\server\share\doc.md")
    );
    assert_ne!(
        windows_path_key(r"\\?\Volume{1234}\Doc.md"),
        windows_path_key(r"C:\Doc.md")
    );
    let dir = tempdir().unwrap();
    let file = fs::canonicalize(dir.path()).unwrap().join("plain-bound.md");
    fs::write(&file, "# Plain\n").unwrap();
    let text = file.to_string_lossy();
    let plain = PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text));
    check_bound_path(&plain).unwrap();
}
