#!/usr/bin/env bash
# Reset testnog AD-a: briše samba-ad/samba-lam kontejnere i njihove volumene
# (samba-data, samba-etc, samba-export, lam-config) radi NOVE provizije domena.
# Koristi se kod promjene SAMBA_REALM (npr. stari TEST.* realm → SERVICEDESK.LOCAL)
# ili kad želite potpuno čist AD.
#
#   ./reset.sh          # ispisuje šta briše i traži potvrdu (upiši DA)
#   ./reset.sh --yes    # bez potvrde
#
# Kontejneri se traže preko volumena koje montiraju (Coolify imenuje kontejnere
# po svojoj šemi — imena se ne mogu pouzdano pogađati), pa i po imenu kao
# rezerva. Redoslijed: prvo kontejneri, zatim volumeni (volumen „u upotrebi"
# se ne može obrisati dok ga kontejner drži).
#
# Nakon toga: redeploy (Coolify dugme Redeploy; lokalno docker compose up -d --build),
# pa seed.sh.
set -euo pipefail

YES=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y) YES=1 ;;
    *) echo "Nepoznat argument: $arg (dozvoljeno: --yes)"; exit 2 ;;
  esac
done

echo "Tražim samba-ad/samba-lam volumene i kontejnere..."
mapfile -t VOLUMES < <(docker volume ls --format '{{.Names}}' | grep -E '(^|_)(samba-data|samba-etc|samba-export|lam-config)$' || true)

# Kontejneri: (1) svi koji montiraju ciljne volumene, (2) po imenu kao rezerva.
mapfile -t CONTAINERS < <(
  {
    for v in ${VOLUMES[@]+"${VOLUMES[@]}"}; do
      docker ps -a --filter "volume=${v}" --format '{{.ID}}'
    done
    docker ps -a --format '{{.ID}} {{.Names}}' \
      | grep -E '(^|[-_])(samba-ad|samba-lam)([-_][0-9]+)?$' \
      | cut -d' ' -f1
  } | sort -u
)

if [ "${#CONTAINERS[@]}" -eq 0 ] && [ "${#VOLUMES[@]}" -eq 0 ]; then
  echo "Ništa za obrisati — već je čisto."
  exit 0
fi

echo
echo "Kontejneri (bit će obrisani):"
if [ "${#CONTAINERS[@]}" -gt 0 ]; then
  for id in "${CONTAINERS[@]}"; do
    docker inspect --format '  {{.Name}}  [{{printf "%.12s" .Id}}]' "$id" 2>/dev/null || echo "  $id"
  done
else
  echo "  —"
fi
echo "Volumene (TRAJNI podaci testnog AD-a — brisanje poništava cijeli AD!):"
if [ "${#VOLUMES[@]}" -gt 0 ]; then printf '  %s\n' "${VOLUMES[@]}"; else echo "  —"; fi

if [ "$YES" -ne 1 ]; then
  echo
  read -r -p "Nastaviti s brisanjem? (upiši DA): " ANSWER
  [ "$ANSWER" = "DA" ] || { echo "Odustano."; exit 1; }
fi

echo
for id in ${CONTAINERS[@]+"${CONTAINERS[@]}"}; do
  docker rm -f "$id" >/dev/null && echo "Obrisan kontejner: $id"
done
FAILED=0
for v in ${VOLUMES[@]+"${VOLUMES[@]}"}; do
  if docker volume rm "$v" >/dev/null 2>&1; then
    echo "Obrisan volumen: $v"
  else
    echo "GREŠKA: volumen $v je i dalje u upotrebi (neki kontejner ga još montira)." >&2
    FAILED=1
  fi
done

echo
if [ "$FAILED" -ne 0 ]; then
  echo "Nisu svi volumeni obrisani — javi izlaz 'docker ps -a' i poruke iznad." >&2
  exit 1
fi
echo "Gotovo. Sljedeći koraci:"
echo "  1. redeploy u Coolifyju (dugme Redeploy; lokalno: docker compose up -d --build)"
echo "  2. docker compose exec samba-ad seed.sh   (ili ./seed.sh)"
