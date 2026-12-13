"""An older HoloCore must be able to open the database again after a rollback."""
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

from holocore.memories import SCHEMA_VERSION, MemoryStore, downgrade_database, schema_for_release


def _populated(tmp_path):
    database = tmp_path / "animus.db"
    store = MemoryStore(database)
    store.create_world("w")
    store.create_sector("w", "general")
    store.ingest("Deploys run on Fly.io", world="w", sector="general", source_ref="a")
    store.store_vectors("toy", {store.search("Fly", world="w")[0].id: [1.0, 0.0]})
    store.close()
    return database


def _tables(database):
    with sqlite3.connect(database) as db:
        return {row[0] for row in db.execute("SELECT name FROM sqlite_master")}


def test_preview_changes_nothing(tmp_path):
    database = _populated(tmp_path)
    report = downgrade_database(database, 4)
    assert report["changed"] is False and len(report["removes"]) == 2
    assert "shards_fts" in _tables(database)


def test_downgrade_keeps_records_and_backs_up(tmp_path):
    database = _populated(tmp_path)
    report = downgrade_database(database, 4, apply=True)
    assert report["changed"] and Path(report["backup"]).is_file()
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT version FROM schema_info").fetchone()[0] == 4
        assert db.execute("SELECT count(*) FROM shards").fetchone()[0] == 1
        assert [r[0] for r in db.execute("SELECT version FROM schema_migrations ORDER BY version")][-1] == 4
        assert db.execute("PRAGMA quick_check").fetchone()[0] == "ok"
    assert not {"shards_fts", "shard_index", "shard_vectors"} & _tables(database)


def test_newer_release_reindexes_after_a_downgrade(tmp_path):
    database = _populated(tmp_path)
    downgrade_database(database, 4, apply=True)
    store = MemoryStore(database)
    assert store.migration_report["applied"][-1]["version"] == SCHEMA_VERSION
    assert [hit.content for hit in store.search("deploys", world="w")] == ["Deploys run on Fly.io"]
    store.close()


def test_already_compatible_is_a_no_op(tmp_path):
    database = _populated(tmp_path)
    assert downgrade_database(database, SCHEMA_VERSION, apply=True)["changed"] is False


def test_refuses_to_remove_user_record_migrations(tmp_path):
    with pytest.raises(ValueError, match="cannot downgrade"):
        downgrade_database(_populated(tmp_path), 3, apply=True)


@pytest.mark.parametrize("release, schema", [("1.0.1", 4), ("1.1.0", 4), ("v1.1.3", 4), ("1.2.0", 6), ("1.2.0-rc.1", 6), ("2.0.0", 6)])
def test_release_to_schema_mapping(release, schema):
    assert schema_for_release(release) == schema


def test_newer_database_error_explains_the_fix(tmp_path):
    database = tmp_path / "animus.db"
    MemoryStore(database).close()
    with sqlite3.connect(database) as db:
        db.execute("UPDATE schema_info SET version=?", (SCHEMA_VERSION + 1,))
    with pytest.raises(RuntimeError, match="memory-downgrade --for-version"):
        MemoryStore(database)


def test_cli_downgrade_does_not_migrate_back_up(tmp_path, isolated_holocore_home):
    project = tmp_path / "project"
    project.mkdir()
    from holocore.config import Config
    database = Config.load(root=project).memory_path
    database.parent.mkdir(parents=True, exist_ok=True)
    store = MemoryStore(database)
    store.close()
    result = subprocess.run([sys.executable, "-m", "holocore", "--json", "--root", str(project),
                             "memory-downgrade", "--for-version", "1.1.0", "--apply"],
                            capture_output=True, text=True, timeout=120,
                            env={**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")})
    assert result.returncode == 0, result.stderr
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT version FROM schema_info").fetchone()[0] == 4
