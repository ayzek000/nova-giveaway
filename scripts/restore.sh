#!/usr/bin/env bash
# Восстановление в НОВУЮ пустую базу: TARGET_URL=... scripts/restore.sh файл.dump
set -euo pipefail
: "${TARGET_URL:?не задан TARGET_URL}"
file="${1:?укажите файл копии}"
if [ "$(psql "$TARGET_URL" -Atc "select count(*) from pg_tables where schemaname='public'")" != 0 ]; then
  echo "В целевой базе уже есть таблицы. Восстановление рассчитано только на пустую базу." >&2; exit 1
fi
# схема public в базе уже есть, поэтому её создание пропускаем
list="$(mktemp)"; trap 'rm -f "$list"' EXIT
pg_restore --list "$file" | grep -vE ' (SCHEMA|COMMENT|ACL) - (SCHEMA )?public ' > "$list"
pg_restore --dbname="$TARGET_URL" --no-owner --no-privileges --single-transaction --exit-on-error --use-list="$list" "$file"
echo "Восстановлено. Закройте доступ публичному API: psql \"\$TARGET_URL\" -f scripts/lockdown.sql"
