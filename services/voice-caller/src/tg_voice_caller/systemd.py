"""Isolated `systemd --user` service template and installer for `tgsync-caller.service` (`#58`)."""

from __future__ import annotations

import os
import subprocess
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

CALLER_SERVICE_NAME: str = "tgsync-caller.service"
ALERT_ON_FAILURE_UNIT: str = "tgsync-alert@%n.service"
_DEFAULT_SERVICE_ROOT: Path = Path(__file__).resolve().parents[2]

ExecCallable = Callable[..., subprocess.CompletedProcess[str]]


@dataclass(frozen=True)
class ServiceInstallResult:
    """Result of writing and optionally enabling `tgsync-caller.service`."""

    unit_path: Path
    service_root: Path
    exec_path: Path
    systemctl_active: bool
    systemctl_error: str


@dataclass(frozen=True)
class ServiceUninstallResult:
    """Result of stopping and removing `tgsync-caller.service`."""

    unit_path: Path
    removed: bool


@dataclass(frozen=True)
class ServiceStatus:
    """Current installation and runtime state of `tgsync-caller.service`."""

    installed: bool
    active: bool
    state: str
    unit_path: Path


def get_systemd_unit_path(home_dir: Path | str | None = None) -> Path:
    """Return `~/.config/systemd/user/tgsync-caller.service`."""
    base = Path(home_dir).expanduser() if home_dir is not None else Path.home()
    return base / ".config" / "systemd" / "user" / CALLER_SERVICE_NAME


def resolve_tg_remind_executable(service_root: Path | None = None) -> Path:
    """Resolve the isolated `.venv/bin/tg-remind` executable path."""
    root = (service_root or _DEFAULT_SERVICE_ROOT).resolve()
    venv_bin = root / ".venv" / "bin" / "tg-remind"
    if venv_bin.exists():
        return venv_bin
    sibling_bin = Path(sys.executable).resolve().parent / "tg-remind"
    if sibling_bin.exists():
        return sibling_bin
    return venv_bin


def build_systemctl_env(env: Mapping[str, str] | None = None) -> dict[str, str]:
    """Ensure `XDG_RUNTIME_DIR` is populated for headless `systemctl --user` invocations."""
    merged = dict(os.environ if env is None else env)
    if merged.get("XDG_RUNTIME_DIR"):
        return merged
    if hasattr(os, "getuid"):
        candidate = Path(f"/run/user/{os.getuid()}")
        if (candidate / "bus").exists():
            merged["XDG_RUNTIME_DIR"] = str(candidate)
    return merged


def generate_systemd_unit(
    *,
    service_root: Path | str | None = None,
    exec_path: Path | str | None = None,
    env_file: Path | str | None = None,
    restart_sec: int = 5,
) -> str:
    """Render the isolated `tgsync-caller.service` unit file with `Restart=on-failure`."""
    root = Path(service_root or _DEFAULT_SERVICE_ROOT).expanduser().resolve()
    executable = (
        Path(exec_path).expanduser().resolve()
        if exec_path is not None
        else resolve_tg_remind_executable(root)
    )
    resolved_env_file = (
        Path(env_file).expanduser().resolve() if env_file is not None else (root / ".env")
    )
    venv_bin_dir = executable.parent
    exec_cmd = f"{executable} --env-file {resolved_env_file} daemon"

    lines = [
        "[Unit]",
        "Description=TgSync Voice Reminder Caller Sidecar (Isolated Python MTProto P2P VoIP)",
        "After=network-online.target",
        "Wants=network-online.target",
        f"OnFailure={ALERT_ON_FAILURE_UNIT}",
        "",
        "[Service]",
        "Type=simple",
        f"WorkingDirectory={root}",
        f'Environment="PATH={venv_bin_dir}:/usr/local/bin:/usr/bin:/bin"',
        'Environment="PYTHONUNBUFFERED=1"',
        f"ExecStart={exec_cmd}",
        "Restart=on-failure",
        f"RestartSec={restart_sec}",
        "TimeoutStopSec=20",
        "StandardOutput=journal",
        "StandardError=journal",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
    ]
    return "\n".join(lines)


def _default_exec(
    cmd: Sequence[str],
    *,
    env: Mapping[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        list(cmd),
        check=True,
        text=True,
        capture_output=True,
        env=dict(env) if env is not None else None,
    )


def install_systemd_service(
    *,
    service_root: Path | str | None = None,
    exec_path: Path | str | None = None,
    env_file: Path | str | None = None,
    home_dir: Path | str | None = None,
    enable_now: bool = True,
    platform_name: str | None = None,
    exec_impl: ExecCallable = _default_exec,
) -> ServiceInstallResult:
    """Write `~/.config/systemd/user/tgsync-caller.service` and optionally enable/start it."""
    current_platform = platform_name or sys.platform
    if not current_platform.startswith("linux"):
        raise RuntimeError(
            f"systemd --user service installation is supported on Linux "
            f"(current platform: {current_platform})"
        )

    root = Path(service_root or _DEFAULT_SERVICE_ROOT).expanduser().resolve()
    executable = (
        Path(exec_path).expanduser().resolve()
        if exec_path is not None
        else resolve_tg_remind_executable(root)
    )
    unit_path = get_systemd_unit_path(home_dir)
    unit_path.parent.mkdir(parents=True, exist_ok=True)
    content = generate_systemd_unit(
        service_root=root,
        exec_path=executable,
        env_file=env_file,
    )
    unit_path.write_text(content, encoding="utf-8")
    try:
        os.chmod(unit_path, 0o644)
    except OSError:
        pass

    systemctl_active = False
    systemctl_error = ""
    if enable_now:
        sys_env = build_systemctl_env()
        try:
            exec_impl(["systemctl", "--user", "daemon-reload"], env=sys_env)
            exec_impl(
                ["systemctl", "--user", "enable", "--now", CALLER_SERVICE_NAME],
                env=sys_env,
            )
            systemctl_active = True
        except Exception as exc:
            stderr = getattr(exc, "stderr", "")
            systemctl_error = (str(stderr).strip() or str(exc)).strip()

    return ServiceInstallResult(
        unit_path=unit_path,
        service_root=root,
        exec_path=executable,
        systemctl_active=systemctl_active,
        systemctl_error=systemctl_error,
    )


def uninstall_systemd_service(
    *,
    home_dir: Path | str | None = None,
    platform_name: str | None = None,
    exec_impl: ExecCallable = _default_exec,
) -> ServiceUninstallResult:
    """Disable, stop, and remove `~/.config/systemd/user/tgsync-caller.service`."""
    current_platform = platform_name or sys.platform
    unit_path = get_systemd_unit_path(home_dir)
    sys_env = build_systemctl_env()

    if current_platform.startswith("linux"):
        try:
            exec_impl(
                ["systemctl", "--user", "disable", "--now", CALLER_SERVICE_NAME],
                env=sys_env,
            )
        except Exception:
            pass

    removed = False
    if unit_path.exists():
        unit_path.unlink()
        removed = True

    if current_platform.startswith("linux"):
        try:
            exec_impl(["systemctl", "--user", "daemon-reload"], env=sys_env)
        except Exception:
            pass

    return ServiceUninstallResult(unit_path=unit_path, removed=removed)


def inspect_systemd_service(
    *,
    home_dir: Path | str | None = None,
    platform_name: str | None = None,
    exec_impl: ExecCallable = _default_exec,
) -> ServiceStatus:
    """Return whether `tgsync-caller.service` is installed and active."""
    current_platform = platform_name or sys.platform
    unit_path = get_systemd_unit_path(home_dir)
    installed = unit_path.is_file()
    if not installed or not current_platform.startswith("linux"):
        return ServiceStatus(
            installed=installed,
            active=False,
            state="installed" if installed else "not_installed",
            unit_path=unit_path,
        )

    try:
        proc = exec_impl(
            ["systemctl", "--user", "is-active", CALLER_SERVICE_NAME],
            env=build_systemctl_env(),
        )
        state = proc.stdout.strip() or "unknown"
        return ServiceStatus(
            installed=True,
            active=state == "active",
            state=state,
            unit_path=unit_path,
        )
    except Exception as exc:
        stdout = str(getattr(exc, "stdout", "") or "").strip()
        return ServiceStatus(
            installed=True,
            active=False,
            state=stdout or "inactive",
            unit_path=unit_path,
        )
