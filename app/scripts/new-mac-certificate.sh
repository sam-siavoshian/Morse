#!/bin/sh
# Makes Morse's own Mac signing certificate: a self-signed code signing
# certificate and its private key, as a .p12 with a random password.
#
#   sh app/scripts/new-mac-certificate.sh <folder> [name] [days]
#
# Writes <folder>/morse-mac-signing.p12 and <folder>/morse-mac-signing.password
# (both readable only by you). They become the repository secrets
# MORSE_MAC_SIGN_P12 (the .p12, base64) and MORSE_MAC_SIGN_PASSWORD; see
# docs/dev/releasing.md. Keep both somewhere safe: every Morse signed with this
# certificate only accepts updates signed with it too.
set -eu

out=${1:?usage: new-mac-certificate.sh <folder> [name] [days]}
name=${2:-Morse Code Signing}
days=${3:-7300}

case $name in *[!A-Za-z0-9\ ._-]*) echo "the name may only have letters, digits, spaces, dots, dashes and underscores" >&2; exit 1 ;; esac
case $days in ''|*[!0-9]*) echo "days must be a number" >&2; exit 1 ;; esac

p12="$out/morse-mac-signing.p12"
pass_file="$out/morse-mac-signing.password"
if [ -e "$p12" ] || [ -e "$pass_file" ]; then
  echo "$p12 or $pass_file is already there; not replacing it" >&2
  exit 1
fi

umask 077
mkdir -p "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat >"$work/cert.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $name
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
subjectKeyIdentifier = hash
EOF

openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days "$days" \
  -keyout "$work/key.pem" -out "$work/cert.pem" -config "$work/cert.cnf" 2>/dev/null

password=$(openssl rand -hex 24)
# SHA-1 / 3DES: the .p12 format macOS's `security import` reads on every
# version. The password protects it at rest; the secret store does the rest.
printf '%s' "$password" | openssl pkcs12 -export -name "$name" \
  -inkey "$work/key.pem" -in "$work/cert.pem" \
  -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 \
  -passout stdin -out "$p12"
printf '%s' "$password" >"$pass_file"

echo "made $p12"
echo "     $pass_file"
openssl x509 -in "$work/cert.pem" -noout -subject -enddate -fingerprint -sha1
