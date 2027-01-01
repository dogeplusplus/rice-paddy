"""Native macOS desktop app launcher, `.app` bundle installer, and updater.

Runs Rice Paddy inside a lightweight native macOS WKWebView (`pywebview`) backed
by the local multi-repo dashboard server, with a generated `.icns` icon and an
easy-to-update `.app` bundle that executes directly from the live checkout.
"""

from __future__ import annotations

import json
import math
import os
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import webbrowser
import zlib
from pathlib import Path
from typing import Any

from .dashboard import APP_SOURCE_DIR, _run_app_self_update, make_dashboard_server
from .notifier import set_desktop_notification_handler


def _find_available_port(preferred: int = 8765) -> int:
    for candidate in (preferred, 0):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", candidate))
                return int(s.getsockname()[1])
            except OSError:
                continue
    return 0


def _hydrate_macos_shell_path() -> None:
    """Merge the user's real macOS login/interactive shell PATH into os.environ['PATH'].

    macOS GUI `.app` bundles launch with a stripped PATH (`/usr/bin:/bin:...`)
    that omits nvm/fnm/volta/bun/cargo/homebrew/agy/opencode directories from
    `~/.zprofile` and `~/.zshrc`. Hydrating once at startup guarantees that
    verification commands (`npm`, `node`, `bun`, `cargo`, `pytest`) and CLI
    harnesses always resolve identically to the user's terminal.
    """
    if sys.platform != "darwin":
        return
    shell = os.environ.get("SHELL") or "/bin/zsh"
    try:
        res = subprocess.run(
            [shell, "-lic", 'printf "%s" "$PATH"'],
            capture_output=True,
            text=True,
            timeout=6,
            check=False,
        )
        shell_path = (res.stdout or "").strip()
    except Exception:
        shell_path = ""

    parts: list[str] = []
    # Keep direct arm64 git ahead of /usr/bin/git xcrun shim
    for p in ("/opt/homebrew/bin", "/Library/Developer/CommandLineTools/usr/bin"):
        if os.path.isdir(p):
            parts.append(p)
    for raw in (shell_path, os.environ.get("PATH", "")):
        for seg in raw.split(":"):
            seg = seg.strip()
            if seg and seg not in parts:
                parts.append(seg)
    if parts:
        os.environ["PATH"] = ":".join(parts)


def _silence_macos_webview_beeps() -> None:
    """Prevent macOS AppKit NSBeep() on unhandled WKWebView keyDown/cancelOperation/noop events."""
    if sys.platform != "darwin":
        return
    try:
        import objc  # type: ignore[import-not-found]
        from webview.platforms import cocoa as _cocoa  # type: ignore[import-not-found]

        def noResponderFor_(self, _event_selector) -> None:  # noqa: N802
            return None

        def cancelOperation_(self, _sender) -> None:  # noqa: N802
            return None

        def noop_(self, _sender) -> None:  # noqa: N802
            return None

        for cls in (_cocoa.BrowserView.WindowHost, _cocoa.BrowserView.WebKitHost):
            objc.classAddMethods(cls, [noResponderFor_, cancelOperation_, noop_])
    except Exception:
        pass


_NOTIF_DELEGATE_REF: Any = None
_KEY_MONITOR_REF: Any = None


def _install_macos_cmd_shortcuts(window: Any, on_quit: Any) -> None:
    """Guarantee Cmd+Q (Quit), Cmd+W (Close), and Cmd+R (Reload) work even when WKWebView has focus."""
    global _KEY_MONITOR_REF
    if sys.platform != "darwin":
        return
    try:
        import AppKit  # type: ignore[import-not-found]

        cmd_mask = AppKit.NSEventModifierFlagCommand
        mod_mask = AppKit.NSEventModifierFlagDeviceIndependentFlagsMask

        def _handler(event):
            try:
                flags = int(event.modifierFlags()) & int(mod_mask)
                if flags == int(cmd_mask):
                    key = str(event.charactersIgnoringModifiers() or "").lower()
                    if key == "q":
                        on_quit()
                        return None
                    if key == "w":
                        ns_win = AppKit.NSApp.keyWindow()
                        if ns_win is not None:
                            ns_win.performClose_(None)
                        else:
                            on_quit()
                        return None
                    if key == "r":
                        window.evaluate_js("window.location.reload()")
                        return None
            except Exception:
                pass
            return event

        _KEY_MONITOR_REF = AppKit.NSEvent.addLocalMonitorForEventsMatchingMask_handler_(
            AppKit.NSEventMaskKeyDown, _handler
        )
    except Exception:
        pass


def _install_macos_notification_center(window: Any) -> None:
    """Deliver native macOS Notification Center alerts owned by Rice Paddy (never Script Editor).

    Clicking a notification activates Rice Paddy and deep-links straight to the
    exact task / PR / question that triggered it.
    """
    global _NOTIF_DELEGATE_REF
    if sys.platform != "darwin":
        return
    try:
        import AppKit  # type: ignore[import-not-found]
        import Foundation  # type: ignore[import-not-found]
        import objc  # type: ignore[import-not-found]
        from PyObjCTools import AppHelper  # type: ignore[import-not-found]

        main_bundle = Foundation.NSBundle.mainBundle()
        if not main_bundle.bundleIdentifier():
            def bundleIdentifier(self):  # noqa: N802
                if self is main_bundle or self == main_bundle:
                    return "dev.ricepaddy.app"
                return self.objectForInfoDictionaryKey_("CFBundleIdentifier")

            objc.classAddMethods(Foundation.NSBundle, [bundleIdentifier])

        center = Foundation.NSUserNotificationCenter.defaultUserNotificationCenter()
        if center is None:
            return

        class _RicePaddyNotificationDelegate(AppKit.NSObject):
            def userNotificationCenter_shouldPresentNotification_(self, _center, _notification):  # noqa: N802
                return True

            def userNotificationCenter_didActivateNotification_(self, _center, notification):  # noqa: N802
                try:
                    raw_info = notification.userInfo() or {}
                    info = {str(k): str(v) for k, v in dict(raw_info).items()}
                except Exception:
                    info = {}
                try:
                    AppKit.NSApp.activateIgnoringOtherApps_(True)
                    ns_win = AppKit.NSApp.keyWindow() or (
                        AppKit.NSApp.windows()[0] if AppKit.NSApp.windows() else None
                    )
                    if ns_win is not None:
                        if ns_win.isMiniaturized():
                            ns_win.deminiaturize_(None)
                        ns_win.makeKeyAndOrderFront_(None)
                except Exception:
                    pass
                try:
                    js = f"window.__ricePaddyHandleNotification?.({json.dumps(info)});"
                    window.evaluate_js(js)
                except Exception:
                    pass

        delegate = _RicePaddyNotificationDelegate.alloc().init()
        _NOTIF_DELEGATE_REF = delegate  # Prevent GC of ObjC delegate
        center.setDelegate_(delegate)

        def _deliver(urgency: Any, title: str, body: str, meta: dict[str, str]) -> bool:
            def _post_on_main() -> None:
                try:
                    notif = Foundation.NSUserNotification.alloc().init()
                    notif.setTitle_(str(title)[:140])
                    notif.setInformativeText_(str(body)[:240])
                    notif.setHasActionButton_(True)
                    notif.setActionButtonTitle_("Review" if meta.get("category") == "review" else "Open")
                    notif.setUserInfo_({str(k): str(v) for k, v in (meta or {}).items() if v})
                    center.deliverNotification_(notif)
                except Exception:
                    pass

            AppHelper.callAfter(_post_on_main)
            return True

        set_desktop_notification_handler(_deliver)
    except Exception:
        pass


def _launch_linux_browser_fallback(url: str, server: Any) -> int:
    """Open Rice Paddy in an app-style Chromium window or default browser on Linux when pywebview is unavailable."""
    opened = False
    for browser in ("chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "brave-browser"):
        bin_path = shutil.which(browser)
        if bin_path:
            try:
                subprocess.Popen(
                    [bin_path, f"--app={url}"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
                opened = True
                break
            except OSError:
                continue
    if not opened:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    print(f"Rice Paddy desktop server running at {url} (press Ctrl+C to stop)", flush=True)
    stop_event = threading.Event()
    prev_handlers: dict[int, Any] = {}
    if threading.current_thread() is threading.main_thread():
        def _handle_term(_signum: int, _frame: Any) -> None:
            stop_event.set()

        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                prev_handlers[sig] = signal.getsignal(sig)
                signal.signal(sig, _handle_term)
            except (ValueError, OSError):
                pass
    try:
        while not stop_event.wait(timeout=0.5):
            pass
    except KeyboardInterrupt:
        pass
    finally:
        for sig, prev in prev_handlers.items():
            try:
                signal.signal(sig, prev)
            except (ValueError, OSError):
                pass
        try:
            if hasattr(server, "daemon_pool"):
                server.daemon_pool.stop_all()  # type: ignore[attr-defined]
        except Exception:
            pass
        try:
            server.shutdown()
            server.server_close()
        except Exception:
            pass
    return 0


def launch_desktop_app(
    repo_path: Path | None = None,
    *,
    preferred_port: int = 8765,
) -> int:
    """Launch the native macOS/Linux desktop window (falls back cleanly to browser app mode on Linux)."""
    _hydrate_macos_shell_path()
    webview: Any = None
    try:
        import webview as _webview  # type: ignore[import-not-found]

        webview = _webview
    except ImportError:
        if not sys.platform.startswith("linux"):
            print(
                "Error: pywebview is not installed. Run:\n"
                f"  uv run --project {APP_SOURCE_DIR} --extra desktop rice-paddy app",
                file=sys.stderr,
            )
            return 1
    _silence_macos_webview_beeps()

    port = _find_available_port(preferred_port)
    server = make_dashboard_server(
        repo_path,
        host="127.0.0.1",
        port=port,
        desktop_mode=True,
    )
    actual_port = int(server.server_address[1])
    srv_thread = threading.Thread(
        target=server.serve_forever,
        name="rice-paddy-http",
        daemon=True,
    )
    srv_thread.start()

    url = f"http://127.0.0.1:{actual_port}/"
    if webview is None:
        return _launch_linux_browser_fallback(url, server)
    window = webview.create_window(
        "Rice Paddy",
        url=url,
        width=1440,
        height=920,
        min_size=(1024, 680),
        background_color="#DCE8E2",
    )

    closed_once = threading.Event()

    def _on_closed() -> None:
        if closed_once.is_set():
            return
        closed_once.set()
        try:
            set_desktop_notification_handler(None)
        except Exception:
            pass
        try:
            if hasattr(server, "daemon_pool"):
                server.daemon_pool.stop_all()  # type: ignore[attr-defined]
        except Exception:
            pass
        try:
            threading.Thread(target=server.shutdown, daemon=True).start()
            server.server_close()
        except Exception:
            pass

    def _quit_app() -> None:
        _on_closed()
        try:
            import AppKit  # type: ignore[import-not-found]

            AppKit.NSApp.terminate_(None)
        except Exception:
            pass
        # Guarantee immediate process exit even if WKWebView holds an IPC wait
        threading.Timer(0.25, lambda: os._exit(0)).start()

    window.events.closed += _on_closed
    _install_macos_cmd_shortcuts(window, _quit_app)
    _install_macos_notification_center(window)
    try:
        webview.start(debug=False)
    finally:
        _on_closed()
    return 0


def _write_png_rgba(path: Path, width: int, height: int, rgba: bytearray) -> None:
    """Write an uncompressed-filter RGBA PNG using only Python stdlib."""
    def _chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", crc)

    raw_rows = bytearray()
    stride = width * 4
    for y in range(height):
        raw_rows.append(0)
        raw_rows.extend(rgba[y * stride : (y + 1) * stride])

    ihdr = struct.pack("!IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), level=6)
    png = b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")
    path.write_bytes(png)


def _render_rice_paddy_icon_png(path: Path, size: int = 512) -> None:
    """Render a crisp Qinglü Shanshui Rice Paddy macOS squircle app icon."""
    buf = bytearray(size * size * 4)
    half = size * 0.5
    rad = size * 0.44
    corner = size * 0.11

    for y in range(size):
        ny = y / size
        for x in range(size):
            nx = x / size
            # Rounded-square macOS icon mask
            dx = max(0.0, abs(x - half) - (rad - corner))
            dy = max(0.0, abs(y - half) - (rad - corner))
            dist = math.hypot(dx, dy) - corner
            if dist > 1.0:
                continue
            alpha = int(255 * max(0.0, min(1.0, 1.0 - dist)))

            # Soft misty celadon sky gradient
            r = int(218 - ny * 26)
            g = int(235 - ny * 22)
            b = int(229 - ny * 24)

            # Warm golden sun disc in upper right
            sun_d = math.hypot((nx - 0.72), (ny - 0.27))
            if sun_d < 0.105:
                t = max(0.0, min(1.0, (0.105 - sun_d) / 0.012))
                r = int(r * (1 - t) + 244 * t)
                g = int(g * (1 - t) + 206 * t)
                b = int(b * (1 - t) + 122 * t)

            # Distant Guilin karst mountain silhouette
            mtn_y = 0.48 - 0.14 * math.exp(-((nx - 0.30) / 0.16) ** 2) - 0.10 * math.exp(-((nx - 0.62) / 0.19) ** 2)
            if ny > mtn_y:
                r, g, b = 112, 148, 146

            # 4 sweeping Qinglü jade rice terraces stepping down
            t1 = 0.57 + 0.055 * math.sin(nx * 5.2 + 0.4)
            t2 = 0.67 + 0.050 * math.sin(nx * 4.8 + 1.5)
            t3 = 0.77 + 0.045 * math.sin(nx * 4.4 + 2.6)
            t4 = 0.86 + 0.035 * math.sin(nx * 4.0 + 3.4)
            if ny > t1:
                r, g, b = 86, 145, 118
            if ny > t2:
                r, g, b = 64, 128, 99
            if ny > t3:
                r, g, b = 47, 108, 84
            if ny > t4:
                r, g, b = 34, 84, 67

            # Crisp golden rice-bund highlight lines along terrace ridges
            for ty in (t1, t2, t3, t4):
                if abs(ny - ty) < 0.0085:
                    r, g, b = 224, 194, 118

            idx = (y * size + x) * 4
            buf[idx] = r
            buf[idx + 1] = g
            buf[idx + 2] = b
            buf[idx + 3] = alpha

    _write_png_rgba(path, size, size, buf)


def _apply_macos_squircle_mask(src_png: Path, dst_png: Path, size: int = 1024) -> bool:
    """Mask a square artwork PNG into an Apple-HIG macOS Dock squircle with subtle top rim."""
    try:
        from AppKit import (  # type: ignore[import-not-found]
            NSBezierPath,
            NSBitmapImageRep,
            NSColor,
            NSCompositingOperationSourceOver,
            NSGraphicsContext,
            NSImage,
            NSMakeRect,
            NSPNGFileType,
            NSShadow,
        )
        from Foundation import NSMakeSize  # type: ignore[import-not-found]

        img = NSImage.alloc().initWithContentsOfFile_(str(src_png))
        if img is None:
            return False

        rep = NSBitmapImageRep.alloc().initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel_(
            None, size, size, 8, 4, True, False, "NSCalibratedRGBColorSpace", 0, 0
        )
        ctx = NSGraphicsContext.graphicsContextWithBitmapImageRep_(rep)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.setCurrentContext_(ctx)

        # Standard macOS Big Sur+ / Sequoia / Tahoe app icon canvas: ~10% transparent margin + ~22.5% corner radius
        pad = size * 0.095
        tile = size - pad * 2.0
        radius = tile * 0.225
        tile_rect = NSMakeRect(pad, pad, tile, tile)
        squircle = NSBezierPath.bezierPathWithRoundedRect_xRadius_yRadius_(tile_rect, radius, radius)

        # Subtle grounded macOS Dock drop shadow
        NSGraphicsContext.saveGraphicsState()
        sh = NSShadow.alloc().init()
        sh.setShadowOffset_(NSMakeSize(0, -size * 0.014))
        sh.setShadowBlurRadius_(size * 0.028)
        sh.setShadowColor_(NSColor.colorWithCalibratedRed_green_blue_alpha_(0.0, 0.0, 0.0, 0.36))
        sh.set()
        NSColor.colorWithCalibratedRed_green_blue_alpha_(0.06, 0.12, 0.10, 1.0).setFill()
        squircle.fill()
        NSGraphicsContext.restoreGraphicsState()

        # Clip & draw full-bleed studio logo inside squircle
        NSGraphicsContext.saveGraphicsState()
        squircle.addClip()
        img.drawInRect_fromRect_operation_fraction_(
            tile_rect, NSMakeRect(0, 0, img.size().width, img.size().height), NSCompositingOperationSourceOver, 1.0
        )
        # Subtle luminous 1px inner glass bevel rim
        NSColor.colorWithCalibratedRed_green_blue_alpha_(1.0, 0.98, 0.90, 0.18).setStroke()
        squircle.setLineWidth_(max(1.5, size * 0.004))
        squircle.stroke()
        NSGraphicsContext.restoreGraphicsState()

        NSGraphicsContext.restoreGraphicsState()
        png_data = rep.representationUsingType_properties_(NSPNGFileType, None)
        if png_data is None:
            return False
        png_data.writeToFile_atomically_(str(dst_png), True)
        return dst_png.is_file()
    except Exception:
        return False


def _generate_app_icns(dest_icns: Path) -> bool:
    if not (shutil.which("sips") and shutil.which("iconutil")):
        return False
    master_logo = Path(__file__).resolve().parent / "static" / "app-icon.png"
    with tempfile.TemporaryDirectory(prefix="rice-paddy-icon-") as tmp:
        tmp_dir = Path(tmp)
        base_png = tmp_dir / "base.png"
        masked_ok = master_logo.is_file() and _apply_macos_squircle_mask(master_logo, base_png, 1024)
        if not masked_ok:
            if master_logo.is_file():
                shutil.copy2(master_logo, base_png)
            else:
                _render_rice_paddy_icon_png(base_png, 512)
        iconset = tmp_dir / "AppIcon.iconset"
        iconset.mkdir()
        specs = [
            ("icon_16x16.png", 16),
            ("icon_16x16@2x.png", 32),
            ("icon_32x32.png", 32),
            ("icon_32x32@2x.png", 64),
            ("icon_128x128.png", 128),
            ("icon_128x128@2x.png", 256),
            ("icon_256x256.png", 256),
            ("icon_256x256@2x.png", 512),
            ("icon_512x512.png", 512),
            ("icon_512x512@2x.png", 1024),
        ]
        for fname, px in specs:
            subprocess.run(
                ["sips", "-z", str(px), str(px), str(base_png), "--out", str(iconset / fname)],
                capture_output=True,
                check=False,
            )
        res = subprocess.run(
            ["iconutil", "-c", "icns", str(iconset), "-o", str(dest_icns)],
            capture_output=True,
            check=False,
        )
        return res.returncode == 0 and dest_icns.is_file()


def _read_package_version() -> str:
    try:
        import importlib.metadata

        return importlib.metadata.version("rice-paddy")
    except Exception:
        pass
    pyproject = APP_SOURCE_DIR / "pyproject.toml"
    if pyproject.is_file():
        for line in pyproject.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.strip().startswith("version"):
                parts = line.split("=", 1)
                if len(parts) == 2:
                    return parts[1].strip().strip('"').strip("'")
    return "0.1.0"


def _copy_standalone_app_payload(dest_app_dir: Path) -> None:
    """Copy the self-contained Rice Paddy Python package into `Contents/Resources/app`."""
    if dest_app_dir.exists():
        shutil.rmtree(dest_app_dir)
    dest_app_dir.mkdir(parents=True, exist_ok=True)
    for fname in ("pyproject.toml", "uv.lock", "README.md"):
        src = APP_SOURCE_DIR / fname
        if src.is_file():
            shutil.copy2(src, dest_app_dir / fname)
    src_pkg = APP_SOURCE_DIR / "src" / "rice_paddy"
    dst_pkg = dest_app_dir / "src" / "rice_paddy"
    shutil.copytree(
        src_pkg,
        dst_pkg,
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo", ".DS_Store"),
    )


def _portable_launcher_script(*, standalone: bool, source_dir: Path) -> str:
    if standalone:
        app_dir_line = 'APP_DIR="$(cd "$(dirname "$0")/../Resources/app" && pwd)"'
        venv_lines = (
            'export UV_PROJECT_ENVIRONMENT="$HOME/Library/Application Support/RicePaddy/venv"\n'
            'export PYTHONDONTWRITEBYTECODE=1\n'
            'mkdir -p "$HOME/Library/Application Support/RicePaddy"\n'
        )
        run_flags = '--frozen --project "$APP_DIR" --extra desktop --no-dev'
    else:
        app_dir_line = f'APP_DIR="{source_dir}"'
        venv_lines = ""
        run_flags = '--project "$APP_DIR" --extra desktop'

    return f"""#!/bin/zsh
# Hydrate user's full login+interactive PATH (nvm, bun, cargo, homebrew, claude, codex, pi, opencode, agy)
LOGIN_PATH="$(/bin/zsh -lic 'printf "%s" "$PATH"' 2>/dev/null || true)"
if [ -n "$LOGIN_PATH" ]; then
  export PATH="/opt/homebrew/bin:/Library/Developer/CommandLineTools/usr/bin:$HOME/.local/bin:$LOGIN_PATH:$PATH"
else
  export PATH="/opt/homebrew/bin:/Library/Developer/CommandLineTools/usr/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
fi

mkdir -p "$HOME/.rice-paddy"
LOG_FILE="$HOME/.rice-paddy/desktop.log"
{app_dir_line}
{venv_lines}
find_uv() {{
  if command -v uv >/dev/null 2>&1; then
    command -v uv
    return 0
  fi
  for cand in "$HOME/.local/bin/uv" "/opt/homebrew/bin/uv" "/usr/local/bin/uv" "$HOME/.cargo/bin/uv"; do
    if [ -x "$cand" ]; then
      printf "%s" "$cand"
      return 0
    fi
  done
  return 1
}}

UV_BIN="$(find_uv || true)"
if [ -z "$UV_BIN" ]; then
  CHOICE="$(/usr/bin/osascript -e 'button returned of (display dialog "Rice Paddy needs uv (Python runtime manager) for a quick one-time setup.\\n\\nInstall uv automatically into ~/.local/bin now?" with title "Rice Paddy Setup" buttons {{"Cancel", "Install uv"}} default button "Install uv")' 2>/dev/null || true)"
  if [ "$CHOICE" != "Install uv" ]; then
    exit 0
  fi
  /usr/bin/osascript -e 'display notification "Installing uv and preparing Rice Paddy desktop runtime..." with title "Rice Paddy"' 2>/dev/null || true
  if /usr/bin/curl -LsSf https://astral.sh/uv/install.sh | /bin/sh >> "$LOG_FILE" 2>&1; then
    UV_BIN="$(find_uv || true)"
  fi
fi

if [ -z "$UV_BIN" ]; then
  /usr/bin/osascript -e 'display alert "Rice Paddy could not find uv" message "Install uv in Terminal with:\\n\\ncurl -LsSf https://astral.sh/uv/install.sh | sh\\n\\nThen reopen Rice Paddy." as warning' 2>/dev/null || true
  exit 1
fi

run_app() {{
  # Force native arm64 binpref when uv supports arm64 so universal child binaries (/usr/bin/git) never inherit x86_64
  if /usr/bin/arch -arm64 "$UV_BIN" --version >/dev/null 2>&1; then
    /usr/bin/arch -arm64 "$UV_BIN" run {run_flags} python -m rice_paddy.cli app >> "$LOG_FILE" 2>&1
  else
    "$UV_BIN" run {run_flags} python -m rice_paddy.cli app >> "$LOG_FILE" 2>&1
  fi
}}

run_app
EXIT_CODE=$?
if [ "$EXIT_CODE" -ne 0 ]; then
  /usr/bin/osascript -e 'display alert "Rice Paddy failed to start" message "Check ~/.rice-paddy/desktop.log for details." as critical' 2>/dev/null || true
fi
exit "$EXIT_CODE"
"""


def install_macos_app(
    target_dir: Path | None = None,
    *,
    standalone: bool = False,
    version: str | None = None,
) -> dict[str, Any]:
    """Create or refresh `Rice Paddy.app` in `/Applications` (or a custom directory).

    When `standalone=True`, embeds the complete `rice-paddy` source package inside
    `Contents/Resources/app/` with a portable launcher suitable for `.dmg` distribution.
    """
    if target_dir is not None:
        apps_dir = target_dir.expanduser().resolve()
    else:
        sys_apps = Path("/Applications")
        apps_dir = sys_apps if (sys_apps.is_dir() and os.access(sys_apps, os.W_OK)) else (Path.home() / "Applications")
    apps_dir.mkdir(parents=True, exist_ok=True)

    app_bundle = apps_dir / "Rice Paddy.app"
    contents = app_bundle / "Contents"
    macos_dir = contents / "MacOS"
    res_dir = contents / "Resources"
    macos_dir.mkdir(parents=True, exist_ok=True)
    res_dir.mkdir(parents=True, exist_ok=True)

    if standalone:
        _copy_standalone_app_payload(res_dir / "app")

    launcher = macos_dir / "RicePaddy"
    launcher_script = _portable_launcher_script(standalone=standalone, source_dir=APP_SOURCE_DIR)
    launcher.write_text(launcher_script, encoding="utf-8")
    launcher.chmod(launcher.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    icns_path = res_dir / "AppIcon.icns"
    icon_ok = _generate_app_icns(icns_path)
    resolved_version = (version or _read_package_version()).strip()

    info_plist = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>RicePaddy</string>
  <key>CFBundleIdentifier</key>
  <string>dev.ricepaddy.app</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Rice Paddy</string>
  <key>CFBundleDisplayName</key>
  <string>Rice Paddy</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>{resolved_version}</string>
  <key>CFBundleVersion</key>
  <string>{resolved_version}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSArchitecturePriority</key>
  <array>
    <string>arm64</string>
    <string>x86_64</string>
  </array>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
"""
    (contents / "Info.plist").write_text(info_plist, encoding="utf-8")

    signed = False
    if standalone and sys.platform == "darwin" and shutil.which("codesign"):
        sign_res = subprocess.run(
            ["codesign", "--force", "--deep", "--sign", "-", str(app_bundle)],
            capture_output=True,
            text=True,
            check=False,
        )
        signed = sign_res.returncode == 0

    # Touch bundle mtime so macOS Finder/Spotlight immediately picks up the fresh icon
    try:
        os.utime(app_bundle, None)
    except OSError:
        pass

    return {
        "ok": True,
        "app_path": str(app_bundle),
        "source_dir": str(res_dir / "app") if standalone else str(APP_SOURCE_DIR),
        "standalone": standalone,
        "version": resolved_version,
        "icon_generated": icon_ok,
        "codesigned": signed,
    }


def build_macos_dmg(
    output_dir: Path | None = None,
    *,
    version: str | None = None,
) -> dict[str, Any]:
    """Build a portable drag-to-Applications macOS `.dmg` installer."""
    if sys.platform != "darwin" or not shutil.which("hdiutil"):
        return {"ok": False, "error": "macOS `hdiutil` is required to build a .dmg image."}

    ver = (version or _read_package_version()).strip()
    out_dir = (output_dir or (APP_SOURCE_DIR / "dist")).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    dmg_path = out_dir / f"Rice-Paddy-{ver}-macOS.dmg"

    with tempfile.TemporaryDirectory(prefix="rice-paddy-dmg-") as tmp:
        stage = Path(tmp) / "stage"
        stage.mkdir(parents=True, exist_ok=True)

        app_res = install_macos_app(stage, standalone=True, version=ver)
        if not app_res.get("ok"):
            return app_res

        apps_link = stage / "Applications"
        if not apps_link.exists():
            os.symlink("/Applications", apps_link)

        readme_txt = (
            "Rice Paddy — Autonomous Software Factory\n"
            "========================================\n\n"
            "1. Drag Rice Paddy.app into the Applications folder.\n"
            "2. Open Rice Paddy from Applications.\n"
            "   If macOS warns that the app is from an unidentified developer,\n"
            "   right-click Rice Paddy.app -> Open -> Open (one time only).\n"
            "3. On first launch, Rice Paddy verifies uv (Python runtime manager)\n"
            "   and prepares an isolated environment under:\n"
            "   ~/Library/Application Support/RicePaddy/venv\n"
            "4. Install at least one local coding agent CLI (claude, codex, pi,\n"
            "   opencode, or agy), then click + Add Repo to get started.\n"
        )
        (stage / "INSTALL.txt").write_text(readme_txt, encoding="utf-8")

        if dmg_path.exists():
            dmg_path.unlink()

        create_res = subprocess.run(
            [
                "hdiutil",
                "create",
                "-volname",
                "Rice Paddy",
                "-srcfolder",
                str(stage),
                "-ov",
                "-format",
                "UDZO",
                "-imagekey",
                "zlib-level=9",
                str(dmg_path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if create_res.returncode != 0 or not dmg_path.is_file():
            return {
                "ok": False,
                "error": (create_res.stderr or create_res.stdout or "hdiutil create failed").strip(),
            }

        verify_res = subprocess.run(
            ["hdiutil", "verify", str(dmg_path)],
            capture_output=True,
            text=True,
            check=False,
        )
        if verify_res.returncode != 0:
            return {
                "ok": False,
                "error": (verify_res.stderr or verify_res.stdout or "hdiutil verify failed").strip(),
            }

    return {
        "ok": True,
        "dmg_path": str(dmg_path),
        "size_bytes": dmg_path.stat().st_size,
        "version": ver,
        "codesigned": bool(app_res.get("codesigned")),
    }


def _quote_xdg_exec_arg(arg: str) -> str:
    """Quote and escape an executable path per freedesktop.org Desktop Entry Exec spec."""
    escaped = (
        arg.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("`", "\\`")
        .replace("$", "\\$")
        .replace("%", "%%")
    )
    return f'"{escaped}"'


def install_linux_desktop_entry(
    data_home: Path | None = None,
    bin_dir: Path | None = None,
) -> dict[str, Any]:
    """Install a standard XDG `.desktop` application entry and icon for Linux desktops."""
    xdg_data = (
        data_home.expanduser().resolve()
        if data_home is not None
        else Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share")).expanduser().resolve()
    )
    local_bin = (
        bin_dir.expanduser().resolve()
        if bin_dir is not None
        else (Path.home() / ".local" / "bin").resolve()
    )
    apps_dir = xdg_data / "applications"
    icons_dir = xdg_data / "icons" / "hicolor" / "256x256" / "apps"
    apps_dir.mkdir(parents=True, exist_ok=True)
    icons_dir.mkdir(parents=True, exist_ok=True)
    local_bin.mkdir(parents=True, exist_ok=True)

    icon_dest = icons_dir / "rice-paddy.png"
    brand_icon = Path(__file__).resolve().parent / "static" / "app-icon.png"
    if brand_icon.is_file():
        shutil.copy2(brand_icon, icon_dest)
    else:
        _render_rice_paddy_icon_png(icon_dest, size=256)

    launcher = local_bin / "rice-paddy-desktop"
    launcher_script = """#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
mkdir -p "$HOME/.rice-paddy"
if command -v rice-paddy >/dev/null 2>&1; then
  exec rice-paddy app >> "$HOME/.rice-paddy/desktop.log" 2>&1
fi
exec uv tool run --from "git+https://github.com/dogeplusplus/rice-paddy.git" rice-paddy app >> "$HOME/.rice-paddy/desktop.log" 2>&1
"""
    launcher.write_text(launcher_script, encoding="utf-8")
    launcher.chmod(launcher.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    desktop_file = apps_dir / "rice-paddy.desktop"
    desktop_content = (
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Version=1.0\n"
        "Name=Rice Paddy\n"
        "GenericName=Autonomous Software Factory\n"
        "Comment=Local autonomous coding agent orchestrator with 3D rice paddy diorama\n"
        f"Exec={_quote_xdg_exec_arg(str(launcher))}\n"
        f"Icon={icon_dest}\n"
        "Terminal=false\n"
        "Categories=Development;IDE;\n"
        "StartupWMClass=Rice Paddy\n"
    )
    desktop_file.write_text(desktop_content, encoding="utf-8")
    desktop_file.chmod(desktop_file.stat().st_mode | stat.S_IXUSR)

    if sys.platform.startswith("linux") and shutil.which("update-desktop-database"):
        subprocess.run(
            ["update-desktop-database", str(apps_dir)],
            capture_output=True,
            check=False,
        )

    return {
        "ok": True,
        "desktop_file": str(desktop_file),
        "launcher_path": str(launcher),
        "icon_path": str(icon_dest),
    }


def update_desktop_app() -> dict[str, Any]:
    """Update the Rice Paddy source repo and sync desktop dependencies."""
    res = _run_app_self_update()
    if not res.get("ok") or res.get("packaged"):
        return res
    uv_bin = shutil.which("uv")
    if uv_bin:
        sync = subprocess.run(
            [uv_bin, "sync", "--extra", "desktop"],
            cwd=APP_SOURCE_DIR,
            capture_output=True,
            text=True,
            check=False,
            timeout=120,
        )
        res["deps_synced"] = sync.returncode == 0
    return res
