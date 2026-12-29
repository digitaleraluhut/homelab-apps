# Deploy access for Gitea projects (sourced by sync-all.sh and smoke.sh). For project <name> with
# repository <owner>/<repo>, namespace p-<name> holds ServiceAccount deployer and its token Secret
# deployer-token (apps/gitea/src/index.ts). sync_project writes into the repository the Actions
# secrets KUBE_SERVER, KUBE_NAMESPACE, KUBE_TOKEN, KUBE_CA, REGISTRY, REGISTRY_USER, REGISTRY_TOKEN
# (push, in-cluster) and PULL_REGISTRY (the name the nodes pull from), and into p-<name> the image
# pull Secret gitea-pull (read only). It runs as ServiceAccount gitea/project-sync, which has the
# deployer role in every p-<name>.
G() { gitea -c "$GITEA_APP_INI" "$@"; }
API=http://gitea.gitea.svc.cluster.local/api/v1
KAPI=https://kubernetes.default.svc
SA=/var/run/secrets/kubernetes.io/serviceaccount
BOT=homelab-deployer
REGISTRY_PUBLIC="gitea.$HOMELAB_DOMAIN"
REGISTRY_INTERNAL=gitea.gitea.svc.cluster.local

kube() { curl -fsS --cacert "$SA/ca.crt" -H "Authorization: Bearer $(cat "$SA/token")" "$@"; }
json_field() { sed -n "s/.*\"$1\": *\"\\([^\"]*\\)\".*/\\1/p" | head -1; }
token_for() { G admin user generate-access-token --username "$1" --token-name "$2-$(date +%s)-$$" --scopes "$3" --raw; }

ensure_bot() {
  if ! G admin user list | awk 'NR>1 {print $2}' | grep -qx "$BOT"; then
    G admin user create --username "$BOT" --email "$BOT@localhost.invalid" --admin --random-password --must-change-password=false >/dev/null
    echo "user $BOT created"
  fi
  BOT_TOKEN=$(token_for "$BOT" sync write:repository)
}

# sync_project <name> <owner/repo>
sync_project() {
  name=$1; repo=$2; owner=${repo%%/*}; ns="p-$name"
  ba="Authorization: token $BOT_TOKEN"
  if ! curl -fsS -o /dev/null -H "$ba" "$API/repos/$repo"; then
    echo "project $name: repository $repo not found in Gitea; create it, then deploy again"; return 1
  fi
  sec=$(kube "$KAPI/api/v1/namespaces/$ns/secrets/deployer-token") || { echo "project $name: no token in $ns"; return 1; }
  ktoken=$(echo "$sec" | json_field token | base64 -d); kca=$(echo "$sec" | json_field 'ca.crt')
  if [ -z "$ktoken" ] || [ -z "$kca" ]; then echo "project $name: token in $ns not issued yet"; return 1; fi
  push=$(token_for "$owner" "deploy-$name-push" write:package) || { echo "project $name: no package token for owner $owner (only users, not organizations)"; return 1; }
  pull=$(token_for "$owner" "deploy-$name-pull" read:package) || return 1
  put() { curl -fsS -o /dev/null -X PUT -H "$ba" -H "Content-Type: application/json" "$API/repos/$repo/actions/secrets/$1" -d "{\"data\":\"$2\"}"; }
  put KUBE_SERVER "$KAPI" && put KUBE_NAMESPACE "$ns" && put KUBE_TOKEN "$ktoken" && put KUBE_CA "$kca" &&
    put REGISTRY "$REGISTRY_INTERNAL" && put PULL_REGISTRY "$REGISTRY_PUBLIC" && put REGISTRY_USER "$owner" && put REGISTRY_TOKEN "$push" ||
    { echo "project $name: could not set the repository secrets"; return 1; }
  auth=$(printf '%s:%s' "$owner" "$pull" | base64 -w0)
  cfg=$(printf '{"auths":{"%s":{"auth":"%s"}}}' "$REGISTRY_PUBLIC" "$auth" | base64 -w0)
  kube -o /dev/null -X DELETE "$KAPI/api/v1/namespaces/$ns/secrets/gitea-pull" 2>/dev/null || true
  kube -o /dev/null -X POST -H "Content-Type: application/json" "$KAPI/api/v1/namespaces/$ns/secrets" -d \
    "{\"apiVersion\":\"v1\",\"kind\":\"Secret\",\"metadata\":{\"name\":\"gitea-pull\"},\"type\":\"kubernetes.io/dockerconfigjson\",\"data\":{\".dockerconfigjson\":\"$cfg\"}}" ||
    { echo "project $name: could not write Secret gitea-pull in $ns"; return 1; }
  echo "project $name: $repo deploys into $ns (images from $REGISTRY_PUBLIC/$owner, pull Secret gitea-pull)"
}
