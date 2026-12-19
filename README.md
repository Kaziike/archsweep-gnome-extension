# ArchSweep GNOME Shell Extension

A native GNOME Shell Top Bar extension for **[ArchSweep](https://github.com/Kaziike/archsweep)** — an Arch Linux junk cleaner, RAM/Swap/ZRAM monitor, and system optimizer.

Supports **GNOME Shell 45–51** (ESM), follows your native GNOME **Dark / Light Mode**, **High Contrast**, and **Accent Color** (`-st-accent-color`), and includes a pure **GTK4 / Libadwaita** preferences window.

> **Important:** This extension is a lightweight Top Bar frontend and requires the [`archsweep`](https://github.com/Kaziike/archsweep) CLI binary to be installed. It invokes `archsweep <subcommand> --json` asynchronously via `Gio.Subprocess` so GNOME Shell never blocks. The desktop GUI does **not** need to be open.

---

## Features

- **Top Bar Indicator:** Displays optional symbolic icon, live RAM `%`, Swap/ZRAM `%`, and a subtle warning dot when RAM or reclaimable junk crosses your configured threshold.
- **Compact Multi-View Popover** with left navigation rail (`Home`, `Health`, `Storage`, `Apps`):
  - **Home:** System boost hero card with vertical pill meters (`Memory usage` & `Temporary files`), one-click **Boost** button, and quick 2×2 tiles (`Health check`, `Process`, `Deep cleanup`, `Startup`).
  - **Storage:** Root filesystem (`/`) usage bar, **Deep cleanup**, **Build artifacts** scanner/cleaner (Rust `target/`, C/C++ `build/`, `CMakeFiles`, `node_modules`, `__pycache__`, Unity `Library/`), and **Large files** (`>= 50 MiB`) with safe move-to-Trash.
  - **Apps:** Top RAM **Processes** (`SIGTERM` with critical system process lock), **Startup apps** toggles (`~/.config/autostart`), **Heavy apps** ranking (Pacman, Flatpak, user app dirs), and **Orphaned packages** preview.
  - **Health:** Live RAM/Swap/ZRAM bars, **Drop RAM cache**, **Safe Swap Flush**, failed `systemd` units, broken symlinks in `$HOME`, and **Audit log** history.
- **Native Preferences (`prefs.js`):** Configure Top Bar position (`left` / `center` / `right`), visible items, refresh interval, and warning thresholds.

---

## Requirements

- GNOME Shell `45`, `46`, `47`, `48`, `49`, `50`, or `51`
- `glib2` (`glib-compile-schemas` when installing from source)
- [`archsweep`](https://github.com/Kaziike/archsweep) installed in `PATH`, `~/.local/bin/archsweep`, `/usr/local/bin/archsweep`, or `/usr/bin/archsweep`
- Optional: ArchSweep Polkit helper (`sudo make install-helper` in the `archsweep` repo) for root-privileged actions (Pacman cache, journal vacuum, core dumps, RAM cache drop, safe swap flush)

---

## Installation

### From source

```bash
git clone https://github.com/Kaziike/archsweep-gnome-extension.git
cd archsweep-gnome-extension
make install
```

On **Wayland**, log out and log back in so GNOME Shell discovers the newly installed extension, then enable it:

```bash
gnome-extensions enable archsweep@archsweep.org
```

*(You can also enable and configure it in the **Extensions** or **Extension Manager** app.)*

### Uninstall

```bash
make uninstall
```

---

## Packaging

To build an installable extension bundle (`.shell-extension.zip`):

```bash
make pack
```

---

## License

Copyright (C) 2026 Kaziike

This program is free software: you can redistribute it and/or modify it under the terms of the **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)**. See the [LICENSE](LICENSE) file for the full text.
