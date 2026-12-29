#!/bin/sh
set -eu
umask 077
fail() {
  echo 'Incomplete Along installation. Stop and restore the matching database, object and key volumes; do not recreate individual volumes.' >&2
  exit 1
}
hex() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
key() { head -c 32 /dev/urandom | base64; }

# A missing volume must not silently turn an established installation into a fresh one.
if [ -f /admin/checksums ]; then
  sha256sum -c /admin/checksums >/dev/null || fail
  [ -s /database/cluster/PG_VERSION ] || fail
  exit 0
fi
for dir in /database /objects /admin /runtime /sandbox /s3 /proxy; do
  [ -z "$(ls -A "$dir")" ] || fail
done
hex > /admin/password
# Only Next's server gets the local-proxy capability, never the API's credential keys.
hex > /proxy/token
chown 1000:1000 /proxy/token
for name in app worker auth sandbox storage; do hex > "/runtime/$name"; done
key > /runtime/model
cat > /runtime/identity.json <<EOF
{"version":1,"lookup":{"id":"v1","key":"$(key)"},"rateLimit":{"id":"v1","key":"$(key)"},"challenge":{"active":"v1","keys":{"v1":"$(key)"}},"encryption":{"active":"v1","keys":{"v1":"$(key)"}}}
EOF
# Only the sandbox controller and storage service receive their respective keys.
cp /runtime/sandbox /sandbox/secret
cat > /s3/config.json <<EOF
{"identities":[{"name":"along","credentials":[{"accessKey":"along","secretKey":"$(cat /runtime/storage)"}],"actions":["Read:along","Write:along","List:along"]}]}
EOF
chown 1000:1000 /s3/config.json
hex > /objects/.along-installation
sha256sum /objects/.along-installation /admin/password /runtime/* /sandbox/secret /s3/config.json /proxy/token > /admin/checksums
