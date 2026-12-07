set -eu
apk add --no-cache bash ca-certificates curl git python3 py3-pip make g++ util-linux tini
addgroup -g 10001 -S app
adduser -S -D -u 10001 -G app -h /home/app app
