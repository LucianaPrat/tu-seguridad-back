#!/bin/bash
set -euo pipefail
source "$(dirname "$0")/common.sh"

# The agent copies the bundle as root; hand it to the user the app runs as.
sudo chown -R ec2-user:ec2-user "$APP_DIR"
cd "$APP_DIR"

mv file.env .env
chmod 600 .env
# Keys only, never values: this log ends up in CodeDeploy.
cut -d= -f1 .env

# Prisma reads DATABASE_URL from .env in the project root.
# Not npx: the bundle may not keep node_modules/.bin symlinks intact.
node node_modules/prisma/build/index.js migrate deploy

# MediaMTX runs outside the bundle (hand-installed, own process) and hot-reloads
# its config file on change: copying is enough, no restart. Only on a real
# change, because a reload drops the paths the API registered (live views and
# playbacks re-register on the next request: viewers see a few-second cut).
# Missing install = nothing to update; the previous file is kept as .prev.
MEDIAMTX_CONF=/home/ec2-user/apps/mediamtx/mediamtx.yml
if [ -f "$MEDIAMTX_CONF" ] && ! cmp -s deploy/mediamtx.yml "$MEDIAMTX_CONF"; then
  cp "$MEDIAMTX_CONF" "$MEDIAMTX_CONF.prev"
  cp deploy/mediamtx.yml "$MEDIAMTX_CONF"
  echo "mediamtx.yml updated (previous kept as mediamtx.yml.prev)"
fi
