import json
import subprocess
from threading import Event
from unittest.mock import Mock

import pytest

from backend.src.bridge.controllers.version_controller import VersionController
from backend.src.core.git_manager import GitManager
from backend.src.core.version_cache import VersionCache


OLD = "1" * 40
NEW = "2" * 40


def result(output="", error=""):
    return {"success": not error, "output": output, "error": error}


@pytest.fixture
def manager(tmp_path, monkeypatch):
    monkeypatch.setattr(GitManager, "_find_git_executable", lambda self: "git")
    repo = tmp_path / "core"
    repo.mkdir()
    manager = GitManager(str(repo))
    manager._version_cache = VersionCache(tmp_path / "cache")
    return manager


@pytest.mark.parametrize("reason", [
    "Git 命令执行超时（30 秒）",
    "fatal: pack has 271 unresolved deltas\nfatal: fetch-pack: invalid index-pack output",
])
def test_force_refresh_reports_fetch_failure_and_keeps_cached_branch(manager, reason):
    cache = manager._get_version_cache()
    old_row = {"id": OLD[:7], "fullHash": OLD, "type": "dev"}
    cache.set_commit_details(str(manager.repo_path), "main", [old_row], OLD)
    before = cache.get_cached_commits(str(manager.repo_path), "main")
    manager._run_git_command = Mock(return_value=result(error=reason))

    response = manager.get_versions("dev", branch="main", force_refresh=True)

    assert response["error_type"] == "fetch_failed"
    assert reason in response["error"]
    assert response["versions"] == [old_row]
    assert response["fromCache"] is True
    assert cache.get_cached_commits(str(manager.repo_path), "main") == before
    manager._run_git_command.assert_called_once_with(["fetch", "origin", "--prune", "--no-tags"])


def test_success_returns_current_branch_snapshot_after_history_rewrite(manager):
    cache = manager._get_version_cache()
    cache.set_commit_details(str(manager.repo_path), "main", [{"fullHash": OLD}], OLD)
    cache.set_commit_details(str(manager.repo_path), "other", [{"fullHash": OLD}], OLD)
    manager._run_git_command = Mock(side_effect=[
        result(),
        result(NEW),
        result(f"{NEW}|{NEW[:7]}|2026-12-09 00:00:00 +0000|Fixture|Current commit"),
    ])

    response = manager.get_versions("dev", branch="main", force_refresh=True)

    assert response["branch"] == "main"
    assert [row["fullHash"] for row in response["versions"]] == [NEW]
    assert cache.get_cached_commits(str(manager.repo_path), "main")[1] == NEW
    assert [row["fullHash"] for row in cache.get_cached_commits(str(manager.repo_path), "main")[0]] == [NEW]
    assert cache.get_cached_commits(str(manager.repo_path), "other")[1] == OLD


def test_background_fetch_failure_is_sent_to_frontend(manager):
    manager._run_git_command = Mock(return_value=result(error="fatal: early EOF"))
    controller = VersionController()
    window = Mock()
    controller._window = window
    notified = Event()

    def on_update(version_type, page, details):
        controller._notify_version_updated(version_type, page, details)
        notified.set()

    manager.set_background_update_callback("test", on_update)
    manager._trigger_background_dev_update(manager._get_version_cache(), 1, 20, "main")

    assert notified.wait(5)
    script = window.evaluate_js.call_args.args[0]
    payload = json.loads(script.split("detail: ", 1)[1].rsplit(" }));", 1)[0])
    assert payload["versionType"] == "dev"
    assert payload["errorType"] == "fetch_failed"
    assert "fatal: early EOF" in payload["error"]


def test_mirror_timeout_falls_back_to_configured_direct_route(manager, monkeypatch):
    monkeypatch.setattr(manager, "_get_proxy_config", lambda: {})
    monkeypatch.setattr(manager, "_get_git_mirror_priority_list", lambda: ["mirror.example", None])
    run = Mock(side_effect=[
        subprocess.TimeoutExpired("git", 30),
        subprocess.CompletedProcess("git", 0, stdout="fetched", stderr=""),
    ])
    monkeypatch.setattr("backend.src.core.git_manager.platform.system", lambda: "Windows")
    monkeypatch.setattr(subprocess, "run", run)

    response = manager._run_git_command(["fetch", "origin", "--prune"])

    assert response == result("fetched")
    assert run.call_count == 2


def test_detached_checkout_uses_remote_default_branch(manager):
    manager._run_git_command = Mock(side_effect=[
        result(error="not a symbolic ref"),
        result(error="not a symbolic ref"),
        result(),
        result(f"ref: refs/heads/main\tHEAD\n{NEW}\tHEAD"),
        result(NEW),
        result(f"{NEW}|{NEW[:7]}|2026-12-09 00:00:00 +0000|Fixture|Current commit"),
    ])

    response = manager.get_versions("dev", branch="HEAD", force_refresh=True)

    assert response["branch"] == "main"
    assert response["versions"][0]["fullHash"] == NEW
    manager._run_git_command.assert_any_call(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"])


def test_commit_read_error_does_not_replace_cached_rows(manager):
    cache = manager._get_version_cache()
    row = {"id": OLD[:7], "type": "dev", "fullHash": OLD}
    cache.set_commit_details(str(manager.repo_path), "main", [row], OLD)
    manager._run_git_command = Mock(side_effect=[
        result(),
        result(NEW),
        result(error=f"fatal: bad object {NEW}"),
    ])

    response = manager.get_versions("dev", branch="main", force_refresh=True)

    assert response["error_type"] == "fetch_failed"
    assert f"fatal: bad object {NEW}" in response["error"]
    assert response["versions"] == [row]
    assert cache.get_cached_commits(str(manager.repo_path), "main") == ([row], OLD)

def test_old_environment_background_events_are_ignored(manager, tmp_path):
    controller = VersionController()
    controller._notify_version_updated = Mock()
    replacement = GitManager(str(tmp_path / "next-core"))
    controller._git_manager = manager
    controller._register_background_update_callback(manager)
    controller._git_manager = replacement
    controller._register_background_update_callback(replacement)

    data = {"error_type": "fetch_failed", "error": "fatal: early EOF"}
    manager._background_update_callbacks["version_list_updated"]("dev", 1, data)
    replacement._background_update_callbacks["version_list_updated"]("dev", 1, data)

    controller._notify_version_updated.assert_called_once_with(
        "dev", 1, {**data, "repo_path": str(replacement.repo_path)}
    )


def test_stable_switch_and_failed_dependency_check_use_stable_rollback(manager):
    controller = VersionController()
    controller._init_managers = Mock()
    manager.get_current_commit = Mock(return_value=OLD)
    manager.switch_version = Mock(return_value={"success": True})
    manager.rollback_to_commit = Mock(return_value={"success": True})
    controller._git_manager = manager
    controller._dependency_manager = Mock()
    controller._dependency_manager.check_dependency_changes.side_effect = OSError("dependency check failed")

    response = controller.switch_version(NEW, "stable")

    assert response["success"] is False
    manager.switch_version.assert_called_once_with(NEW, force=False, version_type="stable")
    manager.rollback_to_commit.assert_called_once_with(OLD, version_type="stable")
