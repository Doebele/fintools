#!/bin/bash
# Portfolio Tracker — Backup Script v2
set -euo pipefail

BACKUP_DIR="${BACKUP_PATH:-./backups}"
TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
DB_FILE="${DATABASE_PATH:-./data/portfolio.db}"
BACKUP_FILE="$BACKUP_DIR/portfolio_$TIMESTAMP.db"

mkdir -p "$BACKUP_DIR"

if [ ! -f "$DB_FILE" ]; then
  echo "❌ Database not found: $DB_FILE"
  exit 1
fi

echo "📦 Creating backup…"
# The newest changes live in portfolio.db-wal, so a plain copy of the main file
# can miss them. SQLite's online backup includes them.
CONTAINER="portfolio-backend-v3"
DATA_DIR=$(dirname "$DB_FILE")
if [ -z "${DATABASE_PATH:-}" ] && [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" = "true" ]; then
  docker exec "$CONTAINER" node -e \
    "require('better-sqlite3')('/app/data/portfolio.db').backup('/app/data/.backup.db').then(()=>process.exit(0),e=>{console.error(e.message);process.exit(1)})"
  mv "$DATA_DIR/.backup.db" "$BACKUP_FILE"
elif command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "$DB_FILE" ".backup '$BACKUP_FILE'"
elif [ -s "$DB_FILE-wal" ]; then
  echo "❌ Unsaved changes in $DB_FILE-wal: start the containers (make start) or install sqlite3, then retry."
  exit 1
else
  cp "$DB_FILE" "$BACKUP_FILE"
fi
gzip "$BACKUP_FILE"
echo "✓ Backup: $BACKUP_FILE.gz"

# Remove backups older than 30 days
find "$BACKUP_DIR" -name "portfolio_*.db.gz" -mtime +30 -delete
echo "✓ Old backups pruned (>30 days)"

SIZE=$(du -h "$BACKUP_FILE.gz" | cut -f1)
echo "📊 Size: $SIZE"
echo ""
echo "📁 All backups:"
ls -lh "$BACKUP_DIR"/*.gz 2>/dev/null | awk '{print $9, "("$5")"}'
