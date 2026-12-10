#!/bin/sh
set -eu
umask 077

release=c9e2fa539b30822edc2cef832aa4a5d2627bf087
source_sha=7ec3d2edf41c0307eba63bd3925dd19882f0492cba2cd23175dac5e6bf0f5061
dist_sha=63248f1ad5491bb496c6e9ac3f06e296501b1b638eaa675047c50570df4359b9
root=/opt/clevervet-photo
config=/etc/clevervet-photo
dropins=/etc/systemd/system/clevervet-photo.service.d
state=$config/owner-policy-c9e2fa5
dropin=$dropins/zz-owner-photo-policy.conf
node=$root/bin/node
unit=clevervet-photo.service
local_api=http://127.0.0.1:18787/api
public_api=https://vetbackend.space/api
next=releases/$release

fail() { printf '%s\n' "$*" >&2; exit 1; }

health() {
    for attempt in 1 2 3 4 5; do
        if [ "$(curl --noproxy '*' -fsS --max-time 3 "$1/health" 2>/dev/null)" = '{"status":"ok"}' ]; then
            return 0
        fi
        sleep 1
    done
    return 1
}

upload_status() {
    curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}' -X POST "$1/test/photo"
}

preflight_status() {
    curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code} %header{access-control-allow-origin}' -X OPTIONS \
        -H 'Origin: https://fork995.github.io' -H 'Access-Control-Request-Method: POST' \
        -H 'Access-Control-Request-Headers: authorization,x-clevervet-id-token,x-patient-id,x-request-id,content-type' \
        "$1/test/photo"
}

switch_to() {
    rm -f -- "$root/.owner-policy-next" &&
        ln -s -- "$1" "$root/.owner-policy-next" &&
        mv -Tf -- "$root/.owner-policy-next" "$root/current"
}

restart() {
    systemctl daemon-reload && systemctl restart "$unit" && health "$local_api" && health "$public_api"
}

previous_release() {
    printf '%s\n' "$1" | grep -Eq '^releases/[0-9a-f]{40}$' && [ -d "$root/$1" ] && [ "$1" != "$next" ]
}

dist_matches() (
    cd "$1" &&
        [ "$(find dist -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d ' ' -f 1)" = "$dist_sha" ]
)

restore() {
    previous=$(cat "$state/previous-release") &&
        previous_release "$previous" &&
        switch_to "$previous" &&
        rm -f -- "$dropin" &&
        restart &&
        [ "$(upload_status "$local_api")" = "$(cat "$state/previous-local-status")" ] &&
        [ "$(upload_status "$public_api")" = "$(cat "$state/previous-public-status")" ] || return 1
    archive=$(mktemp -d "$config/owner-policy-rollback.XXXXXXXX") &&
        mv -T -- "$state" "$archive" || return 1
    printf 'Previous release restored: %s\n' "$previous"
}

[ "$(id -u)" -eq 0 ] || fail "Run on Orange Pi as root"
[ -x "$node" ] && [ -L "$root/current" ] && [ -d "$config" ] || fail "Existing photo backend installation required"
exec 9>"$root/.owner-policy.lock"
flock -n 9 || fail "Another photo policy deployment is in progress"

case "${1:-}" in
    rollback)
        [ "$#" -eq 1 ] && [ -d "$state" ] || fail "No owner policy transaction to roll back"
        current=$(readlink "$root/current")
        [ "$current" = "$next" ] || [ "$current" = "$(cat "$state/previous-release")" ] || fail "Current release changed independently"
        restore || fail "Rollback verification failed; saved state remains at $state"
        exit 0
        ;;
    activate)
        [ "$#" -eq 3 ] || fail "Usage: $0 activate STAGED_PHOTO_BACKEND CLINIC_APPROVED_POLICY.json"
        ;;
    *) fail "Usage: $0 activate STAGED_PHOTO_BACKEND CLINIC_APPROVED_POLICY.json | rollback" ;;
esac

stage=$2
policy=$3
[ -f "$stage/dist/publicServer.js" ] && [ -d "$stage/node_modules/sharp" ] &&
    [ -f "$stage/package.json" ] && [ -f "$policy" ] || fail "Built release and approved policy required"
printf '%s  %s\n' "$source_sha" "$stage/../source.tar.gz" | sha256sum --check --status &&
    dist_matches "$stage" || fail "Staged release does not match c9e2fa5"
[ ! -e "$state" ] && [ ! -e "$dropin" ] && [ ! -L "$dropin" ] ||
    fail "Existing owner policy transaction or service override"
previous=$(readlink "$root/current")
previous_release "$previous" || fail "Unexpected current release"
[ "$(systemctl cat "$unit" | grep -E '^LoadCredential[[:space:]]*=')" = \
    "LoadCredential=photo-grants:$config/photo-grants.json" ] || fail "Existing credential configuration differs from staging"
health "$local_api" && health "$public_api" || fail "Existing backend health check failed"
local_status=$(upload_status "$local_api")
public_status=$(upload_status "$public_api")
case "$local_status:$public_status" in 401:401|401:404|404:404) ;; *) fail "Unexpected existing upload route status" ;; esac

target=$root/$next
if [ ! -e "$target" ]; then
    staging=$(mktemp -d "$root/releases/.owner-policy.XXXXXXXX")
    cp -R -- "$stage/dist" "$stage/node_modules" "$stage/package.json" "$staging/"
    chmod -R a+rX,go-w "$staging"
    dist_matches "$staging" || fail "Copied release failed verification"
    mv -T -- "$staging" "$target"
fi
dist_matches "$target" || fail "Installed release failed verification"

backup=$(mktemp -d "$config/.owner-policy.XXXXXXXX")
install -m 600 -- "$policy" "$backup/policy.json"
(
    cd "$target"
    runuser -u nobody -- "$node" --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { parsePhotoPolicy } from "./dist/publicServer.js";
      try {
        if (parsePhotoPolicy(readFileSync(0, "utf8")).length !== 1) throw Error();
      } catch {
        console.error("Exactly one valid employee and department rule is required");
        process.exitCode = 1;
      }
    ' < "$backup/policy.json"
)
printf '%s\n' "$previous" > "$backup/previous-release"
printf '%s\n' "$local_status" > "$backup/previous-local-status"
printf '%s\n' "$public_status" > "$backup/previous-public-status"
printf '%s\n' 'PHOTO_UPLOADS_ENABLED=true' > "$backup/enable.env"
cat > "$backup/service.conf" <<EOF
[Service]
LoadCredential=
LoadCredential=photo-policy:$state/policy.json
Environment=PHOTO_POLICY_FILE=%d/photo-policy
EnvironmentFile=$state/enable.env
EOF
install -d -m 755 "$dropins"
mv -T -- "$backup" "$state"

on_exit() {
    code=$?
    trap - EXIT HUP INT TERM
    if [ "$code" -ne 0 ]; then
        printf '%s\n' "Activation failed. Restoring previous release." >&2
        restore || printf 'Rollback verification failed; saved state remains at %s\n' "$state" >&2
    fi
    exit "$code"
}
trap on_exit EXIT
trap 'exit 1' HUP INT TERM

install -m 644 -- "$state/service.conf" "$dropin"
switch_to "$next"
restart
[ "$(upload_status "$local_api")" = 401 ] &&
    [ "$(preflight_status "$local_api")" = '204 https://fork995.github.io' ] ||
    fail "Local photo API check failed"
[ "$(upload_status "$public_api")" = 401 ] &&
    [ "$(preflight_status "$public_api")" = '204 https://fork995.github.io' ] ||
    fail "Public photo API check failed"
printf 'Owner photo policy active on release %s\n' "$release"
trap - EXIT HUP INT TERM
