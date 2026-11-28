#!/bin/sh
# A fresh issuer for each chain drill keeps an intermediate from an earlier run out of the test.
set -eu
umask 077
cd "$1"
mkdir peer
printf '%s\n' '[req]' 'distinguished_name=dn' '[dn]' >req.cnf
openssl req -config req.cnf -new -newkey rsa:2048 -nodes -x509 -days 2 -subj '/CN=Drill TLS Root' \
  -keyout root.key -out root.pem -addext 'basicConstraints=critical,CA:TRUE,pathlen:1' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign'
openssl req -config req.cnf -new -newkey rsa:2048 -nodes -subj '/CN=Drill TLS Intermediate' \
  -keyout issuer.key -out issuer.csr
printf '%s\n' 'basicConstraints=critical,CA:TRUE,pathlen:0' 'keyUsage=critical,keyCertSign,cRLSign' > issuer.ext
openssl x509 -req -in issuer.csr -CA root.pem -CAkey root.key -days 2 -out peer/issuer.pem -extfile issuer.ext
openssl req -config req.cnf -new -newkey rsa:2048 -nodes -subj '/CN=mock-llm' -keyout peer/leaf.key -out leaf.csr
printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'extendedKeyUsage=serverAuth' 'subjectAltName=DNS:mock-llm' \
  'authorityInfoAccess=caIssuers;URI:http://mock-llm:8081/models' > leaf.ext
openssl x509 -req -in leaf.csr -CA peer/issuer.pem -CAkey issuer.key -days 2 -out peer/leaf.pem -extfile leaf.ext
openssl x509 -in peer/issuer.pem -outform DER -out peer/issuer.der
chmod 644 root.pem
rm root.key issuer.key
