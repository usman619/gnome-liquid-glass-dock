# Liquid Glass Dock

A floating, translucent "liquid glass" dock extension for GNOME Shell (Ubuntu) featuring macOS-style spring magnification, launch bounce, running indicators, and hover glow.

## Compatibility

- **GNOME Shell:** 45, 46, 47, 48, 49, 50

## Features

- **Liquid Glass Styling**
  - Customizable glass tint color (frosted white, smoked black, or any custom color)
  - Adjustable glass opacity (`0–100`) and corner radius (`10–80%` of icon size)
  - Background blur modes: **Off**, **Wallpaper** (rounded blur, experimental), and **Behind windows** (rectangular blur)
- **GPU-Accelerated Spring Magnification**
  - Smooth hover zoom (`1.00–2.50×`) with configurable wave spread (`30–160 px`) and animation speed (`25–300%`)
  - Driven by the compositor frame clock using GPU transforms (no per-frame relayouts)
  - Automatically skips animations when **Reduce animation** is enabled in system settings
- **Visibility & Window Management**
  - **Always visible**, **Smart hide** (hides when a window overlaps the dock), or **Always auto-hide** with configurable hide delay (`0–3000 ms`)
  - **Hide in fullscreen** support
  - **Reserve screen space** option so maximized windows stop above the dock when always visible
- **GNOME Overview Integration**
  - Optionally replaces GNOME's built-in Overview dash (`replace-overview-dash`), allowing you to drag apps from the app grid onto the dock to pin them
- **Dock Items & Interactions**
  - Optional **Show Applications** launcher button, **Show running apps** (for unpinned apps), and **Show Trash**
  - Hover app name tooltips, **Bounce on launch** animation, and running-app indicators (**Dot**, **Pill**, or **None**)
  - Drag pinned icons to reorder, or drag well above the dock to unpin

## Installation

Clone or download this repository, then run the included installer script:

```bash
chmod +x install.sh
./install.sh
```

If you are on Ubuntu and want to disable the built-in Ubuntu Dock automatically to avoid having two docks:

```bash
./install.sh --disable-ubuntu-dock
```

### Post-Install Steps

1. **Log out and log back in** (required on Wayland for newly installed extensions to be detected).
2. Enable the extension:
   ```bash
   gnome-extensions enable liquid-glass-dock@local
   ```
3. If you did not pass `--disable-ubuntu-dock`, disable Ubuntu's built-in dock:
   ```bash
   gnome-extensions disable ubuntu-dock@ubuntu.com
   ```

## Configuration

Open the extension preferences window from the terminal or via the GNOME Extensions app:

```bash
gnome-extensions prefs liquid-glass-dock@local
```

Preferences are organized into three tabs:

- **Behaviour** — Dock visibility mode, fullscreen/strut behavior, hide delay, Overview dash replacement, launcher/Trash toggles, tooltips, launch bounce, drag-to-unpin, and running indicator style.
- **Appearance** — Glass tint color, glass opacity, corner radius, background blur mode, icon size (`32–96 px`), icon spacing (`0–30 px`), and bottom margin (`0–80 px`).
- **Animation** — Hover magnification factor, wave spread, and animation speed.

## Uninstalling

Disable the extension and remove its directory from your local GNOME Shell extensions folder:

```bash
gnome-extensions disable liquid-glass-dock@local
rm -rf ~/.local/share/gnome-shell/extensions/liquid-glass-dock@local
```

If you previously disabled Ubuntu Dock, you can re-enable it with:

```bash
gnome-extensions enable ubuntu-dock@ubuntu.com
```

## Project Structure

```text
liquid-glass-dock@local/
├── dock.js                 # Core dock actor, magnification physics, DND, and window tracking
├── extension.js            # GNOME Shell Extension entry point (enable/disable)
├── prefs.js                # GTK4 / Libadwaita preferences window
├── stylesheet.css          # Dock and tooltip styling
├── metadata.json           # Extension UUID, supported GNOME Shell versions, and schema ID
├── install.sh              # User-local installation and schema compilation script
└── schemas/
    └── org.gnome.shell.extensions.liquid-glass-dock.gschema.xml
```
