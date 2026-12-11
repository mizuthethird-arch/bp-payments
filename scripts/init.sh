#!/bin/sh
# Turns this template into a service. Usage: sh scripts/init.sh bp-catalog [folder]
set -eu

name="${1:?Usage: sh scripts/init.sh <service-name> [folder]}"
dir="${2:-.}"
db_name=$(printf '%s' "$name" | tr '-' '_')
contract=${name#bp-}

sed -i "s|\"name\": \"@barpraza/service-template\"|\"name\": \"@barpraza/$name\"|" "$dir/package.json"
sed -i "s|^SERVICE_NAME=.*|SERVICE_NAME=$name|; s|^DB_NAME=.*|DB_NAME=$db_name|; s|^DB_USER=.*|DB_USER=$db_name|" "$dir/.env.example"
printf 'node_modules/@barpraza/contracts/openapi/%s.yaml\n' "$contract" > "$dir/openapi.link"
