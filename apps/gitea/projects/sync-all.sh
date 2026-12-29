# Job gitea-project-sync: deploy access for every project in /projects/projects.txt ("<name> <owner/repo>").
set -u
. /projects/sync.sh
ensure_bot
failed=0
while read -r name repo; do
  [ -n "$name" ] || continue
  sync_project "$name" "$repo" || failed=1
done < /projects/projects.txt
exit $failed
