#!/usr/bin/env bash
# Резервная копия базы. Запуск: DATABASE_URL=... scripts/backup.sh [каталог]
# Нужен pg_dump не старше версии сервера Supabase. Хранит копии за KEEP_DAYS дней (по умолчанию 14).
set -euo pipefail
umask 077   # в копии персональные данные
: "${DATABASE_URL:?не задан DATABASE_URL}"
dir="${1:-backups}"; mkdir -p "$dir"
file="$dir/nova-$(date -u +%Y%m%d-%H%M%S).dump"
trap 'rm -f "$file.part"' EXIT
pg_dump "$DATABASE_URL" --format=custom --schema=public --no-owner --no-privileges --file="$file.part"
pg_restore --list "$file.part" >/dev/null   # файл читается
mv "$file.part" "$file"
find "$dir" -maxdepth 1 -name 'nova-*.dump' -mtime "+${KEEP_DAYS:-14}" -delete
echo "Готово: $file"
