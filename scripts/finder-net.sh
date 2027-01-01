#!/bin/sh
# Checks the problem finder on a small network inside Docker: home, router,
# provider and internet, each cut for 6 and 10 seconds. Under about 5 the finder may say
# nothing, as it gives a full line 3 seconds to answer. In "silent", one public
# service that is also the first name server never answers. In "loss-" 3% of pings
# get lost at that place, and in "lag-" it adds 100 ms. In "loss-inside" that is the
# line, but the router also drops a fifth of the pings to itself. In "names-slow" the usual
# name service takes 100 ms longer than the public ones, in "names-dead" it stops answering,
# and in "names-blocked" the public ones never answer lookups. In "big-lost" the line takes only
# 1400 bytes and nobody says so, in "big-told" the router says so, as it should, in "big-one"
# one service ignores long pings, and in "big-fine" all get through. Takes about a minute.
# Needs Docker and Go; changes nothing outside its containers.
set -eu
cuts=${CUTS:-home unplugged line beyond dns one silent loss- loss-home loss-line loss-beyond loss-inside lag-home lag-line lag-beyond names-slow names-dead names-blocked big-lost big-told big-one big-fine}

if [ "${1:-}" != inside ]; then
  cd "$(dirname "$0")/../server"
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  chmod 755 "$dir" # the finder runs as another user in there
  arch=$(docker version --format '{{.Server.Arch}}')
  CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -o "$dir/finder" ./cmd/finder
  CGO_ENABLED=0 GOOS=linux GOARCH=$arch go test -c -o "$dir/finder.test" ./cmd/finder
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
if [ "$cut" = silent ]; then
  printf 'nameserver 8.8.8.8\nnameserver 9.9.9.9\n' >/etc/netns/home/resolv.conf
  at internet iptables -I INPUT -d 8.8.8.8 -j DROP
fi
case $cut in names-*)
  # The usual service is at the provider here, and the public ones all answer lookups.
  names="--address=/example.com/ --address=/www.google.com/192.0.2.1 --address=/www.wikipedia.org/192.0.2.1 --address=/www.apple.com/192.0.2.1"
  at internet pkill dnsmasq; sleep 0.5
  # shellcheck disable=SC2086
  at internet dnsmasq --no-resolv --no-hosts --bind-interfaces --listen-address=1.1.1.1,8.8.8.8,9.9.9.9 $names
  # shellcheck disable=SC2086
  at provider dnsmasq --no-resolv --no-hosts --bind-interfaces --listen-address=203.0.113.1 $names
  echo nameserver 203.0.113.1 >/etc/netns/home/resolv.conf ;;
esac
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

worse() { # place, and what tc's netem should do there
  case $1 in
    home) at home tc qdisc add dev to-router root netem $2 ;;
    line|inside) at router tc qdisc add dev to-provider root netem $2 ;;
    beyond) at provider tc qdisc add dev to-internet root netem $2 ;;
  esac
}
place=${cut#*-}
case $cut in
  loss-*)
    # An hour of pings in seconds is more than a router normally answers.
    at provider sysctl -qw net.ipv4.icmp_ratelimit=0
    worse "$place" "loss 3%"
    [ "$place" != inside ] || at router iptables -I INPUT -p icmp -m statistic --mode random --probability 0.2 -j DROP
    if $run env FINDER_NET="$place" /f/finder.test -test.run TestOnNetwork -test.v >/results.txt 2>&1; then echo "ok   $cut"
    else echo "BAD  $cut"; cat /results.txt; fi
    exit ;;
  lag-*)
    (sleep 20; worse "$place" "delay 100ms") &
    $run /f/finder lag >/results.txt 2>&1 || true
    case $place in home) want="between this computer and the router" ;; line) want="on the line to your provider" ;; beyond) want="provider's network or beyond" ;; esac
    if grep -q "Ping rose by \(9[5-9]\|10[0-9]\) ms.*$want" /results.txt; then echo "ok   $cut"
    else echo "BAD  $cut"; cat /results.txt; fi
    exit ;;
esac
case $cut in big-*)
  case $cut in big-lost|big-told)
    at router ip link set to-provider mtu 1400; at provider ip link set to-router mtu 1400 ;;
  esac
  [ "$cut" != big-lost ] || at router iptables -I OUTPUT -p icmp --icmp-type fragmentation-needed -j DROP
  [ "$cut" != big-one ] || at internet iptables -I INPUT -d 8.8.8.8 -p icmp -m length --length 1000: -j DROP
  lines=0; [ "$cut" != big-lost ] || lines=1
  verdict=ok
  # Twice, so that what the system learned the first time changes nothing. Then with the other kind
  # of socket, which Docker's own image has to use.
  for how in user user raw; do
    if [ $how = raw ]; then
      at home sysctl -qw net.ipv4.ping_group_range="1 0"
      run="at home setpriv --bounding-set=-all,+net_raw --inh-caps=-all"
    fi
    $run /f/finder check -no-router >/results.txt 2>&1 || verdict=BAD
    grep -q "3 of 3 services answer" /results.txt || verdict=BAD
    [ "$(grep -c "^Large packets  may get lost: 3 of 3 services" /results.txt)" = $lines ] || verdict=BAD
    [ "$(grep -c "^Large packets" /results.txt)" = $lines ] || verdict=BAD
    [ $verdict = ok ] || { echo "BAD  $cut, $how"; cat /results.txt; exit; }
  done
  echo "ok   $cut"
  exit ;;
esac
case $cut in
  names-slow)
    at provider tc qdisc add dev to-router root handle 1: prio
    at provider tc qdisc add dev to-router parent 1:3 netem delay 100ms
    at provider tc filter add dev to-router parent 1: protocol ip u32 match ip src 203.0.113.1/32 match ip sport 53 0xffff flowid 1:3 ;;
  names-blocked) at provider iptables -I FORWARD -p udp --dport 53 -j DROP; at provider iptables -I FORWARD -p tcp --dport 53 -j DROP ;;
esac
$run /f/finder run -dir /results >/results.txt 2>&1 &
sleep 26
case $cut in names-*)
  if [ "$cut" = names-dead ]; then
    at provider iptables -I INPUT -p udp --dport 53 -j DROP; sleep 35
    at provider iptables -D INPUT -p udp --dport 53 -j DROP; sleep 10
  fi
  pkill -TERM finder; wait || true
  $run /f/finder export -dir /results -o /results/out.json >/dev/null
  # Only one public service has had its turn by now.
  case $cut in
    names-slow) want='(.outages | length) == 0 and (.hours[-1].names.services | .[0][2] - .[1][2] >= 95 and .[0][2] <= 150 and .[1][1] == 0)' ;;
    names-dead) want='[.outages[] | [.fault, .elsewhere]] == [["dns", "yes"]]' ;;
    names-blocked) want='(.outages | length) == 0 and (.hours[-1].names.services | .[0][1] == 0 and .[1][:2] == [3, 3])' ;;
  esac
  if jq -e "$want" /results/out.json >/dev/null; then echo "ok   $cut"
  else echo "BAD  $cut"; cat /results.txt; jq -c . /results/out.json; fi
  exit ;;
esac
expected=
lengths="6 10"
[ "$cut" = dns ] && lengths=30 # lookups are only checked every 20 s
for length in $lengths; do
  from=$(date +%s%3N); change -I; sleep $length
  to=$(date +%s%3N); change -D; sleep 8
  expected="$expected $from $to"
done
pkill -TERM finder; wait || true
$run /f/finder export -dir /results -o /results/out.json >/dev/null

case $cut in unplugged) want=home ;; *) want=$cut ;; esac
if [ "$cut" = silent ]; then
  verdict=$(jq -r 'if (.outages | length) == 0 and ([.hours[].lost] | add) == 0 then "ok" else "BAD" end' /results/out.json)
elif [ "$cut" = one ]; then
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
