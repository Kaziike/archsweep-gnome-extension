UUID := archsweep@archsweep.org
EXT_DIR := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)

.PHONY: compile-schemas install uninstall pack

compile-schemas:
	glib-compile-schemas --strict schemas

install: compile-schemas
	mkdir -p "$(EXT_DIR)/icons" "$(EXT_DIR)/schemas"
	install -Dm644 metadata.json "$(EXT_DIR)/metadata.json"
	install -Dm644 extension.js "$(EXT_DIR)/extension.js"
	install -Dm644 prefs.js "$(EXT_DIR)/prefs.js"
	install -Dm644 shellCompat.js "$(EXT_DIR)/shellCompat.js"
	install -Dm644 stylesheet.css "$(EXT_DIR)/stylesheet.css"
	install -Dm644 icons/archsweep-symbolic.svg "$(EXT_DIR)/icons/archsweep-symbolic.svg"
	install -Dm644 schemas/org.gnome.shell.extensions.archsweep.gschema.xml "$(EXT_DIR)/schemas/org.gnome.shell.extensions.archsweep.gschema.xml"
	install -Dm644 schemas/gschemas.compiled "$(EXT_DIR)/schemas/gschemas.compiled"
	@echo "==> Installed $(UUID) to $(EXT_DIR)"
	@echo "==> On Wayland, log out and back in, then run: gnome-extensions enable $(UUID)"

uninstall:
	-gnome-extensions disable $(UUID) 2>/dev/null || true
	rm -rf "$(EXT_DIR)"

pack: compile-schemas
	gnome-extensions pack --force \
		--extra-source=shellCompat.js \
		--extra-source=stylesheet.css \
		--extra-source=icons \
		--schema=schemas/org.gnome.shell.extensions.archsweep.gschema.xml \
		.
