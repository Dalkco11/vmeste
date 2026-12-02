#!/usr/bin/env bash
# «Вместе» для Linux: отдельное окно-приложение на движке Chrome/Chromium.
# Интерфейс грузится с сервера, поэтому обновляется сам. Повторный запуск безопасен.
set -euo pipefail

APP_URL="${VMESTE_URL:-https://vmeste.20tps.bond}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ICON_SRC="$HERE/../../resources/icon-1024.png"

BIN_DIR="$HOME/.local/bin"
APPS_DIR="$HOME/.local/share/applications"
ICONS_DIR="$HOME/.local/share/icons/hicolor"
DESKTOP_DIR="$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")"

BROWSER=""
for b in google-chrome-stable google-chrome chromium chromium-browser brave brave-browser microsoft-edge-stable; do
  if command -v "$b" >/dev/null 2>&1; then BROWSER="$(command -v "$b")"; break; fi
done
if [ -z "$BROWSER" ]; then
  echo "Нужен Chrome или Chromium (например: paru -S --needed chromium)" >&2
  exit 1
fi

# Окно --app на Wayland получает app_id «<префикс>-<хост>__-Default» (флаг --class игнорируется);
# по нему KDE/GNOME находят наш ярлык и показывают иконку «Вместе» на панели задач.
HOST="${APP_URL#*://}"; HOST="${HOST%%/*}"
case "$(basename "$BROWSER")" in
  brave*) PREFIX=brave ;;
  microsoft-edge*) PREFIX=msedge ;;
  *) PREFIX=chrome ;;
esac
WM_CLASS="$PREFIX-${HOST}__-Default"

echo "==> запуск: $BIN_DIR/vmeste (браузер: $BROWSER)"
mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/vmeste" <<EOF
#!/usr/bin/env bash
# Открывает «Вместе» в отдельном окне. Принимает vmeste://r/<код> и ссылки на комнаты.
URL="$APP_URL/?app=desktop"
case "\${1:-}" in
  vmeste://r/*)
    code="\${1#vmeste://r/}"; code="\${code%%[/?#]*}"; code="\${code,,}"
    [[ "\$code" =~ ^[a-hjkmnp-z2-9]{6}\$ ]] && URL="$APP_URL/r/\$code?app=desktop" ;;
  $APP_URL/*) URL="\$1" ;;
esac
exec "$BROWSER" \\
  --user-data-dir="\$HOME/.local/share/vmeste/browser" \\
  --app="\$URL" \\
  --ozone-platform-hint=auto \\
  --window-size=1400,880 \\
  --autoplay-policy=no-user-gesture-required \\
  --no-first-run --no-default-browser-check \\
  >/dev/null 2>&1
EOF
chmod 755 "$BIN_DIR/vmeste"

echo "==> иконки"
for s in 512 256 128 64 48 32; do
  mkdir -p "$ICONS_DIR/${s}x${s}/apps"
  ffmpeg -loglevel error -y -i "$ICON_SRC" -vf "scale=${s}:${s}:flags=lanczos" "$ICONS_DIR/${s}x${s}/apps/vmeste.png"
done
gtk-update-icon-cache -q -t "$ICONS_DIR" 2>/dev/null || true

echo "==> ярлык в меню и на рабочем столе"
mkdir -p "$APPS_DIR"
DESKTOP_FILE="$APPS_DIR/vmeste.desktop"
cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Version=1.5
Name=Вместе
GenericName=Совместный просмотр
Comment=Смотрим видео вместе и переписываемся
Exec=$BIN_DIR/vmeste %u
Icon=vmeste
Terminal=false
Categories=AudioVideo;Video;Player;
Keywords=video;watch;together;вместе;кино;фильм;
MimeType=x-scheme-handler/vmeste;
StartupNotify=true
StartupWMClass=$WM_CLASS
EOF
chmod 644 "$DESKTOP_FILE"
# скрытый двойник с именем = app_id окна: KWin ищет иконку окна именно по нему
sed -e 's/^MimeType=.*//' -e '/^Keywords=/a NoDisplay=true' "$DESKTOP_FILE" > "$APPS_DIR/$WM_CLASS.desktop"
chmod 644 "$APPS_DIR/$WM_CLASS.desktop"
if [ -d "$DESKTOP_DIR" ]; then
  install -m 755 "$DESKTOP_FILE" "$DESKTOP_DIR/vmeste.desktop"
  # GNOME/Nautilus просит «доверять» ярлыку; KDE достаточно бита исполнения
  gio set "$DESKTOP_DIR/vmeste.desktop" metadata::trusted true 2>/dev/null || true
fi

update-desktop-database -q "$APPS_DIR" 2>/dev/null || true
xdg-mime default vmeste.desktop x-scheme-handler/vmeste 2>/dev/null || true
command -v kbuildsycoca6 >/dev/null && kbuildsycoca6 --noincremental >/dev/null 2>&1 || true

echo "==> готово: «Вместе» есть в меню приложений и на рабочем столе"
