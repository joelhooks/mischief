#!/bin/sh
set -eu

if [ "$(id -u)" != 0 ]; then
    printf '%s\n' 'Run as root from the reviewed, root-owned staging directory.' >&2
    exit 1
fi

cd -- "$(dirname -- "$0")"
sha256sum --check --strict units.sha256

credential=/etc/credstore.encrypted/MISCHIEF_BRAVE_KEY
if [ -L "$credential" ] || [ ! -f "$credential" ] ||
    [ "$(stat -c '%u:%a' -- "$credential")" != 0:600 ]; then
    printf '%s\n' "No root-owned 0600 sealed credential at $credential. Ask Lockjaw to seal and place it, then retry install.sh." >&2
    exit 1
fi

install -d -o root -g root -m 0755 /usr/local/libexec/mischief
install -o root -g root -m 0644 proxy.py /usr/local/libexec/mischief/research-egress.py
install -o root -g root -m 0755 check-credential.sh /usr/local/libexec/mischief/check-credential.sh
install -o root -g root -m 0644 mischief-research-egress.socket mischief-research-egress.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now mischief-research-egress.socket
systemctl show -p IPAddressDeny,IPAddressAllow,RestrictAddressFamilies,Listen \
    mischief-research-egress.socket mischief-research-egress.service
