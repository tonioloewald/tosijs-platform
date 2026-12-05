/**
 * What scripts/deploy-rooms-host.ts runs on the preview box, as root, over
 * ssh. It lives apart from the deploy so it is tested
 * (rooms-host-remote.test.ts) rather than trusted.
 *
 * The box is shared with other projects, so nothing passes through a fixed
 * name in /tmp (0.4.0 review S5). The deploy used `/tmp/tosijs-rooms-host.upload`,
 * `/tmp/tosijs-rooms.caddy.prev` and `/tmp/tosijs-rooms.validate`: another
 * account on the box could create one of those first, and then own the file
 * root later moved into /opt and ran. Now:
 *
 *   1. `MAKE_STAGE` makes a private folder (mode 700, owned by the ssh user)
 *      with an unpredictable name; the executable is uploaded into it;
 *   2. `STAGE_CHECK`, the script's first lines, refuses a folder that is not
 *      shaped like one, not a private folder of this user, or holds an upload
 *      whose sha256 is not the one the deploy built;
 *   3. the executable is installed with `install -o root -g root -m 755`, so it
 *      never keeps the uploader's ownership, and swapped in with a rename;
 *   4. the folder, with the Caddy backup and the validation log, is removed
 *      on exit.
 */

/** mktemp's template: 10 random characters. STAGE_CHECK matches the same shape. */
export const MAKE_STAGE = 'umask 077 && mktemp -d /tmp/tosijs-rooms.XXXXXXXXXX'
export const STAGE_PATTERN = /^\/tmp\/tosijs-rooms\.[A-Za-z0-9]{10}$/
export const STAGED_BINARY = 'tosijs-rooms-host'

/**
 * The first lines of the remote script, run as `bash -s <stage> <sha256>`.
 * The cleanup trap is set only once the folder is known to be ours, so a
 * folder someone else planted is never removed by root.
 */
export const STAGE_CHECK = `STAGE="$1"
SHA="$2"
case "$STAGE" in
  /tmp/tosijs-rooms.??????????) ;;
  *) echo "not a staging folder: $STAGE" >&2; exit 1 ;;
esac
if [ -L "$STAGE" ] || [ ! -d "$STAGE" ] || [ ! -O "$STAGE" ] || [ -z "$(find "$STAGE" -maxdepth 0 -perm 700)" ]; then
  echo "$STAGE is not a private folder of this user" >&2
  exit 1
fi
trap 'rm -rf "$STAGE"' EXIT
case "$SHA" in
  *[!0-9a-f]*) echo "not a sha256: $SHA" >&2; exit 1 ;;
esac
if [ \${#SHA} -ne 64 ] || [ -L "$STAGE/${STAGED_BINARY}" ] || [ ! -f "$STAGE/${STAGED_BINARY}" ] ||
  [ "$(sha256sum "$STAGE/${STAGED_BINARY}" | cut -d' ' -f1)" != "$SHA" ]; then
  echo "the upload is not the executable that was built (sha256)" >&2
  exit 1
fi
`

export interface RemoteOptions {
  unit: string
  fragment: string
  port: number
  /** What /health must contain for the new executable to stay. */
  healthMark: string
  commit: string
}

export function remoteScript({ unit, fragment, port, healthMark, commit }: RemoteOptions): string {
  return `set -eu
${STAGE_CHECK}
id tosijs-rooms >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin tosijs-rooms
install -d -m 755 -o root -g root /opt/tosijs-rooms
install -d -m 700 -o tosijs-rooms -g tosijs-rooms /var/lib/tosijs-rooms
[ -f /opt/tosijs-rooms/tosijs-rooms-host ] && cp -p /opt/tosijs-rooms/tosijs-rooms-host /opt/tosijs-rooms/tosijs-rooms-host.prev
install -o root -g root -m 755 "$STAGE/${STAGED_BINARY}" /opt/tosijs-rooms/tosijs-rooms-host.new
mv -f /opt/tosijs-rooms/tosijs-rooms-host.new /opt/tosijs-rooms/tosijs-rooms-host
cat > /etc/systemd/system/tosijs-rooms.service <<'UNIT'
${unit}UNIT
systemctl daemon-reload
systemctl enable --quiet tosijs-rooms
systemctl restart tosijs-rooms
ok=
for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS http://127.0.0.1:${port}/health 2>/dev/null | grep -qF '${healthMark}'; then ok=1; break; fi
  sleep 1
done
if [ -z "$ok" ]; then
  echo "the new host did not answer /health as commit ${commit}" >&2
  journalctl -u tosijs-rooms -n 20 --no-pager >&2 || true
  if [ -f /opt/tosijs-rooms/tosijs-rooms-host.prev ]; then
    mv /opt/tosijs-rooms/tosijs-rooms-host.prev /opt/tosijs-rooms/tosijs-rooms-host
    systemctl restart tosijs-rooms
    echo "rolled back to the previous executable" >&2
  fi
  exit 1
fi
FRAG=/srv/preview/_sites/tosijs-rooms.caddy
if [ -f "$FRAG" ]; then cp -p "$FRAG" "$STAGE/caddy.prev"; fi
cat > "$FRAG" <<'CADDY'
${fragment}CADDY
if ! (set -a; . /etc/caddy/preview.env 2>/dev/null; set +a; caddy validate --config /etc/caddy/Caddyfile >"$STAGE/validate" 2>&1); then
  tail -4 "$STAGE/validate" >&2
  if [ -f "$STAGE/caddy.prev" ]; then cp -p "$STAGE/caddy.prev" "$FRAG"; else rm -f "$FRAG"; fi
  echo "Caddy config invalid with the fragment: removed it, NOT reloading" >&2
  exit 1
fi
systemctl reload caddy
echo "deployed: $(systemctl is-active tosijs-rooms)"
`
}
