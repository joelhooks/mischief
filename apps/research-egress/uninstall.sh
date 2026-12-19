#!/bin/sh
set -eu

if [ "$(id -u)" != 0 ]; then
    printf '%s\n' 'Run as root from the reviewed, root-owned staging directory.' >&2
    exit 1
fi

systemctl stop mischief-research-egress.socket mischief-research-egress.service
systemctl disable mischief-research-egress.socket
rm -f -- /etc/systemd/system/mischief-research-egress.socket \
    /etc/systemd/system/mischief-research-egress.service \
    /usr/local/libexec/mischief/research-egress.py \
    /usr/local/libexec/mischief/check-credential.sh
systemctl daemon-reload

listeners=$(ss -H -ltn 'sport = :31890')
if [ -n "$listeners" ]; then
    printf '%s\n' 'TCP port 31890 still has a listener. Inspect ss -ltnp and resolve it before recording removal.' >&2
    exit 1
fi
printf '%s\n' 'No TCP listener on port 31890.'
