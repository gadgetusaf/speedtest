#!/bin/sh
# Checks the problem finder on a small network inside Docker: home, router,
# provider and internet, each cut for 3 and 10 seconds. Takes about a minute.
# Needs Docker and Go; changes nothing outside its containers.
set -eu
cuts="home unplugged line beyond dns one"

if [ "${1:-}" != inside ]; then
  cd "$(dirname "$0")/../server"
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  arch=$(docker version --format '{{.Server.Arch}}')
  CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -o "$dir/finder" ./cmd/finder
  cp ../scripts/finder-net.sh "$dir/"
  printf 'FROM alpine:3.23\nRUN apk add --no-cache iproute2 iptables dnsmasq coreutils jq setpriv\n' | docker build -q -t finder-net - >/dev/null
  for c in $cuts; do
    docker run --rm --privileged --network none -v "$dir:/f:ro" finder-net sh /f/finder-net.sh inside "$c" >"$dir/$c.txt" 2>&1 &
  done
  wait
  bad=0
  for c in $cuts; do
    cat "$dir/$c.txt"
    grep -q "^ok   $c" "$dir/$c.txt" || bad=1
  done
  exit $bad
fi

cut=$2
at() { ip netns exec "$@"; }
for n in home router provider internet; do
  ip netns add $n
  at $n ip link set lo up
  at $n sysctl -qw net.ipv4.ip_forward=1
done
join() { # name address name address
  ip link add "to-$3" netns "$1" type veth peer name "to-$1" netns "$3"
  at "$1" ip addr add "$2" dev "to-$3"; at "$1" ip link set "to-$3" up
  at "$3" ip addr add "$4" dev "to-$1"; at "$3" ip link set "to-$1" up
}
join home 192.168.1.2/24 router 192.168.1.1/24
join router 203.0.113.2/24 provider 203.0.113.1/24
join provider 198.51.100.1/24 internet 198.51.100.2/24
at home ip route add default via 192.168.1.1
at router ip route add default via 203.0.113.1
at provider ip route add default via 198.51.100.2
at provider ip route add 192.168.1.0/24 via 203.0.113.2
at internet ip route add default via 198.51.100.1
for a in 1.1.1.1 8.8.8.8 9.9.9.9; do at internet ip addr add $a/32 dev lo; done
at internet dnsmasq --no-resolv --no-hosts --bind-interfaces --listen-address=9.9.9.9 --address=/example.com/
mkdir -p /etc/netns/home /results
echo nameserver 9.9.9.9 >/etc/netns/home/resolv.conf
at home sysctl -qw net.ipv4.ping_group_range="0 2147483647"
chown 1000 /results

drop() { at "$1" iptables "$2" "$3" -j DROP; }
change() { # -I cuts, -D restores
  case $cut in
    home) drop router "$1" INPUT; drop router "$1" FORWARD ;;
    unplugged)
      if [ "$1" = -I ]; then at home ip link set to-router down
      else at home ip link set to-router up; at home ip route add default via 192.168.1.1; fi ;;
    line) drop router "$1" FORWARD ;;
    beyond) drop provider "$1" FORWARD ;;
    dns) at internet iptables "$1" INPUT -p udp --dport 53 -j DROP; at internet iptables "$1" INPUT -p tcp --dport 53 -j DROP ;;
    one) at internet iptables "$1" INPUT -d 8.8.8.8 -j DROP ;;
  esac
}

# As an ordinary user without any special rights.
run="at home setpriv --reuid 1000 --regid 1000 --clear-groups --bounding-set=-all --inh-caps=-all"
$run /f/finder run -dir /results >/results.txt 2>&1 &
sleep 26
expected=
lengths="3 10"
[ "$cut" = dns ] && lengths=30 # lookups are only checked every 20 s
for length in $lengths; do
  from=$(date +%s%3N); change -I; sleep $length
  to=$(date +%s%3N); change -D; sleep 8
  expected="$expected $from $to"
done
pkill -TERM finder; wait || true
$run /f/finder export -dir /results -o /results/out.json >/dev/null

case $cut in unplugged) want=home ;; *) want=$cut ;; esac
if [ "$cut" = one ]; then
  verdict=$(jq -r '.outages | if length == 0 then "ok" else "BAD" end' /results/out.json)
else
  limit=3000; [ "$cut" = dns ] && limit=13000
  # shellcheck disable=SC2086
  verdict=$(jq -r --arg want "$want" --argjson limit $limit '
    def abs: if . < 0 then -. else . end;
    $ARGS.positional as $t | .outages as $o
    | if ($o | length) == ($t | length) / 2 and all(range($o | length); . as $i | $o[$i].fault == $want
        and (($o[$i].start - ($t[2*$i]|tonumber)) | abs) <= $limit and (($o[$i].end - ($t[2*$i+1]|tonumber)) | abs) <= $limit
        and (($o[$i].end - $o[$i].start - (($t[2*$i+1]|tonumber) - ($t[2*$i]|tonumber))) | abs) <= $limit) then "ok" else "BAD" end' /results/out.json --args $expected)
fi
printf '%-4s %-10s' "$verdict" "$cut"
# shellcheck disable=SC2086
jq -c '[.outages[] | [.fault, (.end - .start) / 1000]]' /results/out.json
[ "$verdict" = ok ] || { cat /results.txt; echo "cuts:$expected"; jq -c . /results/out.json; }
