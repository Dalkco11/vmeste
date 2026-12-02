#!/usr/bin/env bash
# Удаляет «Вместе» для Linux. Профиль окна (вход, комнаты) сохраняется, если не передать --purge.
set -euo pipefail
DESKTOP_DIR="$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")"
rm -f "$HOME/.local/bin/vmeste" "$HOME/.local/share/applications/vmeste.desktop" "$DESKTOP_DIR/vmeste.desktop"
rm -f "$HOME"/.local/share/applications/*-vmeste.20tps.bond__-Default.desktop
rm -f "$HOME"/.local/share/icons/hicolor/*/apps/vmeste.png
update-desktop-database -q "$HOME/.local/share/applications" 2>/dev/null || true
command -v kbuildsycoca6 >/dev/null && kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
if [ "${1:-}" = "--purge" ]; then rm -rf "$HOME/.local/share/vmeste/browser"; fi
echo "«Вместе» удалено"
