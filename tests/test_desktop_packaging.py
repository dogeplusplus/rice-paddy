"""Tests for portable macOS desktop app bundling, self-update detection, and default project dirs."""

from __future__ import annotations

import os
from pathlib import Path

from rice_paddy import dashboard as dash_mod
from rice_paddy import desktop as desktop_mod
from rice_paddy.desktop import install_linux_desktop_entry, install_macos_app, update_desktop_app
from rice_paddy.registry import default_projects_dir


def test_standalone_macos_app_bundle_is_portable_and_free_of_personal_paths(tmp_path: Path) -> None:
    res = install_macos_app(tmp_path, standalone=True)
    assert res["ok"] is True
    assert res["standalone"] is True

    app_bundle = Path(res["app_path"])
    assert app_bundle.name == "Rice Paddy.app"
    launcher = app_bundle / "Contents" / "MacOS" / "RicePaddy"
    plist = app_bundle / "Contents" / "Info.plist"
    embedded = app_bundle / "Contents" / "Resources" / "app"

    assert launcher.is_file()
    assert os.access(launcher, os.X_OK)
    assert plist.is_file()
    assert (embedded / "pyproject.toml").is_file()
    assert (embedded / "src" / "rice_paddy" / "cli.py").is_file()
    assert (embedded / "src" / "rice_paddy" / "static" / "paddy_topologies.js").is_file()
    assert (embedded / "src" / "rice_paddy" / "builtin_skills" / "root-cause-discipline" / "SKILL.md").is_file()

    launcher_text = launcher.read_text(encoding="utf-8")
    assert "/Users/" not in launcher_text
    assert "UV_PROJECT_ENVIRONMENT" in launcher_text
    assert "PYTHONDONTWRITEBYTECODE=1" in launcher_text
    assert "--frozen" in launcher_text
    assert '/usr/bin/arch -arm64 "$UV_BIN" --version' in launcher_text
    assert 'Contents/Resources/app' in launcher_text or '../Resources/app' in launcher_text
    assert "astral.sh/uv/install.sh" in launcher_text


def test_self_update_reports_packaged_mode_and_skips_uv_sync(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(dash_mod, "APP_SOURCE_DIR", tmp_path)
    called_sync = False

    def _fail_if_called(*_a, **_kw):
        nonlocal called_sync
        called_sync = True
        raise AssertionError("uv sync must not run for packaged installs")

    monkeypatch.setattr(desktop_mod.subprocess, "run", _fail_if_called)
    res = update_desktop_app()
    assert res["ok"] is True
    assert res["updated"] is False
    assert res["packaged"] is True
    assert called_sync is False


def test_default_projects_dir_falls_back_across_common_dev_folders(tmp_path: Path, monkeypatch) -> None:
    fake_home = tmp_path / "home"
    (fake_home / "Projects").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))

    reg_file = tmp_path / "registry.json"
    assert default_projects_dir(reg_file) == fake_home / "Projects"


def test_install_linux_desktop_entry_creates_valid_xdg_files_with_spaces(tmp_path: Path) -> None:
    data_home = tmp_path / "my share"
    bin_dir = tmp_path / "my bin"
    res = install_linux_desktop_entry(data_home=data_home, bin_dir=bin_dir)
    assert res["ok"] is True

    desktop_file = Path(res["desktop_file"])
    launcher = Path(res["launcher_path"])
    icon = Path(res["icon_path"])

    assert desktop_file.is_file()
    assert launcher.is_file() and os.access(launcher, os.X_OK)
    assert icon.is_file() and icon.stat().st_size > 0

    entry = desktop_file.read_text(encoding="utf-8")
    assert "[Desktop Entry]" in entry
    assert "Name=Rice Paddy" in entry
    assert f'Exec="{launcher}"' in entry
    assert f"Icon={icon}" in entry
    assert "/Users/" not in launcher.read_text(encoding="utf-8")
