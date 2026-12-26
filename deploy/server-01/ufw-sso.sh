#!/usr/bin/env bash
# M-1101: allow ctrl-termix (10.10.10.40), ctrl-ops/Komodo (10.10.10.10) and
# ctrl-vault (10.10.10.20) to reach Pocket ID on server-01 via the portal
# (100.108.233.103:443).
# Apply on cachyos-server-01 as root.
set -euo pipefail
ufw allow in on incusbr0 from 10.10.10.40 to 100.108.233.103 port 443 proto tcp comment 'termix -> pocket-id via portal (M-1101)'
ufw allow in on incusbr0 from 10.10.10.10 to 100.108.233.103 port 443 proto tcp comment 'komodo -> pocket-id via portal (M-1101)'
ufw allow in on incusbr0 from 10.10.10.20 to 100.108.233.103 port 443 proto tcp comment 'ctrl-vault -> pocket-id via portal (M-1101)'
