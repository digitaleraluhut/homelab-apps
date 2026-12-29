# Platform smoke test (Job gitea-platform-smoke): a non-admin user ci-smoke gets a repository with
# the workflow smoke.yml; the runner must run it to success. Prints SMOKE OK or SMOKE FAILED.
set -eu
G() { gitea -c "$GITEA_APP_INI" "$@"; }
API=http://gitea.gitea.svc.cluster.local/api/v1
U=ci-smoke; R=platform-smoke
if ! G admin user list | awk 'NR>1 {print $2}' | grep -qx "$U"; then
  G admin user create --username "$U" --email "$U@localhost.invalid" --random-password --must-change-password=false >/dev/null
  echo "user $U created"
fi
TOKEN=$(G admin user generate-access-token --username "$U" --token-name "smoke-$(date +%s)" --scopes write:repository,write:user,write:package --raw)
A="Authorization: token $TOKEN"; J="Content-Type: application/json"
curl -fsS -o /dev/null -X PUT -H "$A" -H "$J" "$API/user/actions/secrets/REGISTRY_TOKEN" -d "{\"data\":\"$TOKEN\"}"
curl -sS -o /dev/null -X DELETE -H "$A" "$API/repos/$U/$R" || true
curl -fsS -o /dev/null -X POST -H "$A" -H "$J" "$API/user/repos" -d "{\"name\":\"$R\",\"private\":true,\"auto_init\":true}"
curl -fsS -o /dev/null -X POST -H "$A" -H "$J" "$API/repos/$U/$R/contents/.gitea/workflows/smoke.yml" \
  -d "{\"message\":\"smoke\",\"content\":\"$(base64 -w0 /smoke/smoke.yml)\"}"
echo "repository $U/$R with workflow pushed; waiting for the run"
for i in $(seq 1 90); do
  sleep 10
  runs=$(curl -fsS -H "$A" "$API/repos/$U/$R/actions/runs" || true)
  status=$(echo "$runs" | grep -o '"status":"[a-z_]*"' | head -1 | cut -d'"' -f4)
  concl=$(echo "$runs" | grep -o '"conclusion":"[a-z_]*"' | head -1 | cut -d'"' -f4)
  echo "t=$((i*10))s status=${status:-none} conclusion=${concl:-none}"
  if [ "${status:-}" = completed ]; then
    if [ "$concl" = success ]; then echo "SMOKE OK"; exit 0; fi
    echo "SMOKE FAILED ($concl)"; exit 1
  fi
done
echo "SMOKE FAILED (timeout)"; exit 1
