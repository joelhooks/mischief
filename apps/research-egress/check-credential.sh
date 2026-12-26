#!/bin/sh
set -eu

if [ "$#" -eq 1 ] && [ "${#1}" -eq 12 ]; then
    case "$1" in
        *[!0-9a-f]*) ;;
        *)
            if result=$(systemd-run --quiet --wait --pipe --collect --service-type=oneshot \
                -p DynamicUser=yes -p NoNewPrivileges=yes -p ProtectSystem=strict \
                -p ProtectHome=yes -p PrivateNetwork=yes -p LimitCORE=1 \
                -p LoadCredentialEncrypted=MISCHIEF_BRAVE_KEY:/etc/credstore.encrypted/MISCHIEF_BRAVE_KEY \
                /usr/bin/python3 -I -B /usr/local/libexec/mischief/research-egress.py check-credential "$1" 2>/dev/null) &&
                [ "$result" = 'sha12 match true' ]; then
                printf '%s\n' 'sha12 match true'
                exit 0
            fi
            ;;
    esac
fi
printf '%s\n' 'sha12 match false'
exit 1
