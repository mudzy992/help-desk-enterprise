#!/usr/bin/env bash
# Reset testnog AD-a: briše samba-ad/samba-lam kontejnere i njihove volumene
# (samba-data, samba-etc, samba-export, lam-config) radi NOVE provizije domena.
# Koristi se kod promjene SAMBA_REALM (npr. stari TEST.* realm → SERVICEDESK.LOCAL)
# ili kad želite potpuno čist AD.
#
#   ./reset.sh          # ispisuje šta briše i traži potvrdu (upiši DA)
#   ./reset.sh --yes    # bez potvrde
#
# Nakon toga: redeploy (Coolify automatski na push; lokalno docker compose up -d --build),
# pa seed.sh.
set -euo pipefail

YES=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y) YES=1 ;;
    *) echo "Nepoznat argument: $arg (dozvoljeno: --yes)"; exit 2 ;;
  esac
done

echo "Tražim samba-ad/samba-lam kontejnere i volumene..."
mapfile -t CONTAINERS < <(docker ps -a --format '{{.Names}}' | grep -E '(^|[-_])(samba-ad|samba-lam)([-_][0-9]+)?$' || true)
mapfile -t VOLUMES < <(docker volume ls --format '{{.Name}}' | grep -E '(^|_)(samba-data|samba-etc|samba-export|lam-config)$' || true)

if [ "${#CONTAINERS[@]}" -eq 0 ] && [ "${#VOLUMES[@]}" -eq 0 ]; then
  echo "Ništa za obrisati — već je čisto."
  exit 0
fi

echo
echo "Kontejneri (bit će obrisani):"
if [ "${#CONTAINERS[@]}" -gt 0 ]; then printf '  %s\n' "${CONTAINERS[@]}"; else echo "  —"; fi
echo "Volumene (TRAJNI podaci testnog AD-a — brisanje poništava cijeli AD!):"
if [ "${#VOLUMES[@]}" -gt 0 ]; then printf '  %s\n' "${VOLUMES[@]}"; else echo "  —"; fi

if [ "$YES" -ne 1 ]; then
  echo
  read -r -p "Nastaviti s brisanjem? (upiši DA): " ANSWER
  [ "$ANSWER" = "DA" ] || { echo "Odustano."; exit 1; }
fi

echo
for c in "${CONTAINERS[@]}"; do
  docker rm -f "$c" >/dev/null && echo "Obrisan kontejner: $c"
done
for v in "${VOLUMES[@]}"; do
  docker volume rm "$v" >/dev/null && echo "Obrisan volumen: $v"
done

echo
echo "Gotovo. Sljedeći koraci:"
echo "  1. redeploy (Coolify automatski na push; lokalno: docker compose up -d --build)"
echo "  2. docker compose exec samba-ad seed.sh   (ili ./seed.sh)"
