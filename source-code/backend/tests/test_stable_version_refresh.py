import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.src.core.git_manager import GitManager
from backend.src.core.version_cache import VersionCache


@pytest.fixture
def repositories(tmp_path, monkeypatch):
    git = shutil.which("git")
    if not git:
        pytest.skip("requires Git")

    def run(repo, *args):
        result = subprocess.run(
            [git, "-C", str(repo), *args],
            text=True, capture_output=True, check=True,
        )
        return result.stdout.strip()

    publisher = tmp_path / "publisher"
    origin = tmp_path / "origin"
    client = tmp_path / "client"
    for path in (publisher, origin, client):
        path.mkdir()
    run(origin, "init", "--bare")
    run(publisher, "init", "-b", "main")
    run(publisher, "config", "user.name", "Release publisher")
    run(publisher, "config", "user.email", "publisher@example.invalid")
    run(publisher, "remote", "add", "origin", str(origin))

    def publish(tag, *, annotated=False):
        (publisher / "core.txt").write_text(tag, encoding="utf-8")
        run(publisher, "add", "core.txt")
        run(publisher, "commit", "-m", tag)
        if annotated:
            run(publisher, "tag", "-a", tag, "-m", tag)
        else:
            run(publisher, "tag", tag)
        run(publisher, "push", "origin", f"refs/tags/{tag}")
        return run(publisher, "rev-parse", "HEAD")

    (publisher / ".gitignore").write_text("scratch.txt\n", encoding="utf-8")
    run(publisher, "add", ".gitignore")
    original = publish("v0.42.5")
    run(client, "init")
    run(client, "remote", "add", "origin", str(origin))
    run(client, "fetch", "--depth=1", "--no-tags", "origin", "refs/tags/v0.42.5:refs/tags/v0.42.5")
    run(client, "checkout", "-b", "installed", "v0.42.5")

    monkeypatch.setattr(GitManager, "_find_git_executable", lambda self: git)
    manager = GitManager(str(client))
    manager._version_cache = VersionCache(tmp_path / "versions")
    monkeypatch.setattr(manager, "_get_git_mirror_priority_list", lambda: [None])
    monkeypatch.setattr(manager, "_get_proxy_config", lambda: {})
    monkeypatch.setattr(
        manager, "_get_release_notes_service",
        lambda: SimpleNamespace(get_release_notes=lambda tags: {}),
    )
    return SimpleNamespace(
        origin=origin, publisher=publisher, client=client,
        publish=publish, git=run, original=original, manager=manager,
    )


def stable_tags(result):
    return [version["tag"] for version in result["versions"]]


def test_refresh_discovers_unfetched_stable_tags_and_replaces_snapshot(repositories):
    repo = repositories
    annotated = repo.publish("v0.47.0", annotated=True)
    repo.publish("v0.48.0-rc.1")
    repo.git(
        repo.client,
        "fetch", "--no-tags", "--depth=1", "origin",
        "refs/tags/v0.48.0-rc.1:refs/tags/v0.48.0-rc.1",
    )

    initial = repo.manager.get_versions(force_refresh=True)
    assert stable_tags(initial) == ["v0.47.0", "v0.42.5"]
    assert initial["versions"][0]["fullHash"] == annotated
    assert repo.git(repo.client, "tag", "--list", "v0.47.0") == ""

    repo.publish("v0.47.5")
    assert stable_tags(repo.manager.get_versions(force_refresh=True)) == ["v0.47.5", "v0.47.0", "v0.42.5"]
    repo.git(repo.origin, "update-ref", "-d", "refs/tags/v0.47.5")
    updated = repo.manager.get_versions(force_refresh=True)
    assert stable_tags(updated) == ["v0.47.0", "v0.42.5"]
    assert stable_tags(repo.manager.get_versions()) == stable_tags(updated)
    assert repo.git(repo.client, "rev-parse", "HEAD") == repo.original

    cache_file = next(repo.manager._version_cache.cache_dir.glob("*_stable.json"))
    saved_cache = cache_file.read_bytes()
    repo.origin.rename(repo.origin.with_name("offline"))
    offline = repo.manager.get_versions(force_refresh=True)
    assert offline["error_type"] == "fetch_failed"
    assert offline["fromCache"]
    assert stable_tags(offline) == stable_tags(updated)
    assert cache_file.read_bytes() == saved_cache


def test_switch_remote_only_tag_without_cache_and_rollback(repositories):
    repo = repositories
    target = repo.publish("v0.47.0", annotated=True)
    repo.publish("v0.47.5")
    local_file = repo.client / "notes.txt"
    local_file.write_text("my notes", encoding="utf-8")
    displayed = repo.manager.get_versions(force_refresh=True)["versions"][1]
    assert displayed["fullHash"] == target
    assert repo.git(repo.client, "tag", "--list", "v0.47.0") == ""
    assert repo.manager.clear_version_cache("stable")

    result = repo.manager.switch_version(displayed["fullHash"], version_type="stable")

    assert result["success"], result
    assert repo.git(repo.client, "rev-parse", "HEAD") == target
    assert repo.git(repo.client, "branch", "--show-current") == "installed"
    assert (repo.client / "core.txt").read_text(encoding="utf-8") == "v0.47.0"
    assert local_file.read_text(encoding="utf-8") == "my notes"
    assert repo.git(repo.client, "rev-parse", "refs/tags/v0.47.0^{commit}") == target
    assert repo.git(repo.client, "tag", "--list", "v0.47.5") == ""

    rolled_back = repo.manager.rollback_to_commit(repo.original, version_type="stable")

    assert rolled_back["success"], rolled_back
    assert repo.git(repo.client, "rev-parse", "HEAD") == repo.original
    assert repo.git(repo.client, "branch", "--show-current") == "installed"
    assert (repo.client / "core.txt").read_text(encoding="utf-8") == "v0.42.5"
    assert local_file.read_text(encoding="utf-8") == "my notes"


def test_non_force_switch_keeps_staged_edits_and_ignored_conflicts(repositories):
    repo = repositories
    (repo.publisher / "scratch.txt").write_text("release file", encoding="utf-8")
    repo.git(repo.publisher, "add", "-f", "scratch.txt")
    target = repo.publish("v0.47.0")

    core_file = repo.client / "core.txt"
    core_file.write_text("my edit", encoding="utf-8")
    repo.git(repo.client, "add", "core.txt")
    dirty = repo.manager.switch_version(target, version_type="stable")
    assert not dirty["success"]
    assert dirty["requires_force"]
    assert repo.git(repo.client, "rev-parse", "HEAD") == repo.original
    assert repo.git(repo.client, "diff", "--cached", "--name-only") == "core.txt"
    assert core_file.read_text(encoding="utf-8") == "my edit"

    repo.git(repo.client, "restore", "--source=HEAD", "--staged", "--worktree", "core.txt")
    ignored = repo.client / "scratch.txt"
    ignored.write_text("my scratch file", encoding="utf-8")
    blocked = repo.manager.switch_version(target, version_type="stable")
    assert not blocked["success"]
    assert repo.git(repo.client, "rev-parse", "HEAD") == repo.original
    assert core_file.read_text(encoding="utf-8") == "v0.42.5"
    assert ignored.read_text(encoding="utf-8") == "my scratch file"


def test_changed_remote_tag_cannot_switch_to_different_commit(repositories):
    repo = repositories
    selected = repo.publish("v0.47.0")
    replacement = repo.publish("v0.47.1")
    repo.manager.get_versions(force_refresh=True)
    repo.git(repo.origin, "update-ref", "refs/tags/v0.47.0", replacement)

    result = repo.manager.switch_version(selected, version_type="stable")

    assert not result["success"]
    assert "不一致" in result["message"]
    assert repo.git(repo.client, "rev-parse", "HEAD") == repo.original
    assert (repo.client / "core.txt").read_text(encoding="utf-8") == "v0.42.5"
