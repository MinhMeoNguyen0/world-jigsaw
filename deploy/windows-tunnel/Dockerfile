FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2
RUN apk add --no-cache nftables=1.1.5-r2 setpriv=2.41.6-r1 ca-certificates=20261020-r0 \
    libcrypto3=3.5.9-r1 libssl3=3.5.9-r1 zlib=1.4-r0
COPY cloudflared /usr/local/bin/cloudflared
COPY egress.nft /etc/wj-egress.nft
COPY --chmod=0555 entrypoint /usr/local/bin/start-connector
ENTRYPOINT ["/usr/local/bin/start-connector"]
