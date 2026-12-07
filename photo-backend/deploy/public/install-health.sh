#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ] || [ "$#" -ne 3 ]; then
    echo "Usage: sudo sh deploy/public/install-health.sh /path/to/node RELEASE_SHA BACKEND_PORT" >&2
    exit 1
fi

node_bin=$1
release=$2
backend_port=$3
case "$backend_port" in
    8787|18787) ;;
    *) exit 1 ;;
esac
if ! printf '%s\n' "$release" | grep -Eq '^[0-9a-f]{40}$'; then
    echo "A full Git commit SHA is required" >&2
    exit 1
fi
if [ ! -x "$node_bin" ] || [ ! -f dist/publicServer.js ] || [ ! -d node_modules/sharp ]; then
    echo "Node and a built photo-backend release are required" >&2
    exit 1
fi
if [ -e /etc/caddy/Caddyfile ] || [ -e /etc/systemd/system/caddy.service ] ||
   [ -e /etc/systemd/system/clevervet-photo.service ] || [ -e /opt/clevervet-photo ]; then
    echo "An existing installation requires the update procedure" >&2
    exit 1
fi
if [ -n "$(ss -H -ltn "sport = :80 or sport = :443 or sport = :$backend_port")" ]; then
    echo "The HTTP, HTTPS or backend port is already in use" >&2
    exit 1
fi

root=/opt/clevervet-photo
target=$root/releases/$release
install -d -m 755 "$root/bin" "$target" /etc/clevervet-photo
install -m 755 "$node_bin" "$root/bin/node"
install -m 644 package.json "$target/"
cp -R dist node_modules "$target/"
ln -s "releases/$release" "$root/current"
umask 077
printf 'PHOTO_BACKEND_PORT=%s\nPHOTO_UPLOADS_ENABLED=false\n' "$backend_port" > /etc/clevervet-photo/public.env
umask 022
install -m 644 deploy/public/clevervet-photo.service /etc/systemd/system/clevervet-photo.service
systemctl daemon-reload
systemctl enable --now clevervet-photo
for attempt in 1 2 3 4 5; do
    if curl -fsS "http://127.0.0.1:$backend_port/api/health"; then break; fi
    sleep 1
done
curl -fsS "http://127.0.0.1:$backend_port/api/health" >/dev/null

systemctl mask caddy.service
apt-get install -y caddy
install -d -m 755 /etc/caddy/clevervet-routes
sed "s/127\.0\.0\.1:8787/127.0.0.1:$backend_port/" deploy/public/Caddyfile > /etc/caddy/Caddyfile
runuser -u caddy -- caddy validate --config /etc/caddy/Caddyfile
systemctl unmask caddy.service
systemctl enable --now caddy
systemctl is-active clevervet-photo caddy
