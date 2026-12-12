#!/bin/sh
# origz installer (current Bun app): delegates to bun/install.sh so the
# root and bun installers can never install two different products.
set -eu
exec sh -c 'curl -fsSL https://raw.githubusercontent.com/kagabebutsu-lab/origz/main/bun/install.sh | sh'
