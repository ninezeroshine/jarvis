#!/usr/bin/env bash
# Готовит сервер связи для Jarvis: телефон приходит на порт 443 этого сервера, а отсюда по ssh — на твой компьютер.
# Содержимого сервер не видит: оно зашифровано до самого компьютера.
#
#   bash jarvis-server.sh            поставить; повторный запуск меняет ключ компьютера и чинит настройки
#   bash jarvis-server.sh --remove   убрать всё, что поставлено
#
# Что появится: пользователь jarvis-tun без пароля и без команд (ему можно только открыть порт 14780 на самом сервере),
# его настройки sshd отдельным файлом и служба jarvis-panel на порту 443. Чужое не меняется: порт занят — скрипт
# останавливается, шаг не удался — возвращает как было.
set -Eeuo pipefail
umask 022
export LC_ALL=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

KEY='@KEY@'
WHO=jarvis-tun
PORT=14780
KEYS=/etc/ssh/jarvis-tun.keys
CONF=/etc/ssh/sshd_config.d/90-jarvis-tun.conf
MAIN=/etc/ssh/sshd_config
INCLUDE="Include $CONF"
SOCKET=/etc/systemd/system/jarvis-panel.socket
SERVICE=/etc/systemd/system/jarvis-panel.service
# Что поставил этот скрипт: по этой папке он узнаёт своё
STATE=/var/lib/jarvis-tun

say() { printf '%s\n' "$*"; }
die() {
  printf '\nОстановлено: %s\n' "$*" >&2
  exit 1
}

# ---------- Общее ----------

find_sshd() { SSHD=$(command -v sshd) || die "на сервере нет sshd (пакет openssh-server)"; }
reload_ssh() {
  local unit
  # Ubuntu держит sshd за ssh.socket: служба ещё не запущена — настройки она прочтёт сама при первом входе
  for unit in ssh.service sshd.service; do
    if systemctl is-active --quiet "$unit"; then
      systemctl reload "$unit"
      return
    fi
  done
}
# Настройки sshd, как они подействуют на пользователя $1
rules_for() { "$SSHD" -T -C "user=$1,host=localhost,addr=127.0.0.1" | sort; }
# Оборвать живую связь прежнего ключа
kick() {
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    pkill -KILL -u "$WHO" 2>/dev/null || return 0
    sleep 0.3
  done
}
drop_include() {
  local rest
  grep -qxF "$INCLUDE" "$MAIN" 2>/dev/null || return 0
  rest=$(mktemp)
  grep -vxF "$INCLUDE" "$MAIN" >"$rest" || true
  cat "$rest" >"$MAIN"
  rm -f "$rest"
}
close_wall() {
  if [ -e "$STATE/ufw" ]; then ufw delete allow 443/tcp >/dev/null || true; fi
  if [ -e "$STATE/firewalld" ]; then
    firewall-cmd -q --permanent --remove-service=https || true
    firewall-cmd -q --remove-service=https || true
  fi
}
# Всё, что ставит скрипт: сначала порт 443, потом служба, потом вход
wipe() {
  systemctl disable --now jarvis-panel.socket >/dev/null 2>&1 || true
  systemctl stop jarvis-panel.service >/dev/null 2>&1 || true
  rm -f "$SOCKET" "$SERVICE"
  systemctl daemon-reload || true
  close_wall
  rm -f "$CONF" "$KEYS"
  drop_include
  if "$SSHD" -t; then reload_ssh || true; fi
  if id "$WHO" >/dev/null 2>&1; then
    kick
    userdel "$WHO" || true
  fi
  rm -rf /var/lib/jarvis-tun
}

[ "$(id -u)" = 0 ] || die "нужны права root. Запусти так: sudo bash jarvis-server.sh"
[ -d /run/systemd/system ] || die "на сервере нет systemd, а порт 443 держит он. Ничего не изменено"

if [ "${1:-}" = --remove ]; then
  if [ ! -e "$STATE/installed" ]; then
    say "Убирать нечего: этот скрипт здесь ничего не ставил."
    exit 0
  fi
  find_sshd
  mkdir -p /run/sshd
  wipe
  say "Убрано: порт 443 свободен, пользователя $WHO и его настроек больше нет."
  exit 0
fi
[ $# = 0 ] || die "неизвестный параметр $1. Есть только --remove"

# ---------- Можно ли ставить. До конца этих проверок на сервере ничего не меняется ----------

[[ $KEY =~ ^ssh-ed25519\ [A-Za-z0-9+/]+=*$ ]] || die "в команде нет ключа твоего компьютера: скопируй её в Jarvis заново и вставь целиком"
find_sshd
command -v ss >/dev/null || die "на сервере нет команды ss (пакет iproute2). Ничего не изменено"
PROXY=
for f in /usr/lib/systemd/systemd-socket-proxyd /lib/systemd/systemd-socket-proxyd; do
  if [ -x "$f" ]; then
    PROXY=$f
    break
  fi
done
[ -n "$PROXY" ] || die "на сервере нет systemd-socket-proxyd: обнови систему или возьми сервер с Ubuntu 22.04 и новее. Ничего не изменено"

FRESH=1
if [ -e "$STATE/installed" ]; then FRESH=0; fi

if ! systemctl is-active --quiet jarvis-panel.socket; then
  busy=$(ss -Hltnp 'sport = :443')
  if [ -n "$busy" ]; then
    name=$(sed -n 's/.*users:(("\([^"]*\)".*/\1/p' <<<"$busy" | sort -u | paste -sd, -)
    die "порт 443 уже занят${name:+ программой $name}. Ничего не изменено.
Телефон приходит именно на этот порт, поэтому нужен сервер, где он свободен.
Знаешь, как настроить свою программу, — пусть она передаёт соединения с именем панели, не расшифровывая их, на 127.0.0.1:$PORT."
  fi
fi
if [ $FRESH = 1 ]; then
  if id "$WHO" >/dev/null 2>&1 || [ -e "$KEYS" ] || [ -e "$CONF" ] || [ -e "$SOCKET" ] || [ -e "$SERVICE" ]; then
    die "пользователь $WHO или его настройки здесь уже есть, и поставил их не этот скрипт. Ничего не изменено"
  fi
  if [ -n "$(ss -Hltn "sport = :$PORT")" ]; then die "порт $PORT на сервере занят другой программой. Ничего не изменено"; fi
fi

# ---------- Установка. Любой сбой возвращает как было ----------

mkdir -p /run/sshd
"$SSHD" -t || die "настройки sshd с ошибкой ещё до установки: сначала почини их. Ничего не изменено"
# По ключу сервера твой компьютер узнаёт именно его
host_key=
while read -r f; do
  if [[ -r $f.pub && $(cat "$f.pub") == ssh-ed25519\ * ]]; then
    host_key=$(cut -d' ' -f1,2 "$f.pub")
    break
  fi
done < <("$SSHD" -T | sed -n 's/^hostkey //p')
[ -n "$host_key" ] || die "у сервера нет ключа ssh-ed25519. Создай его командой ssh-keygen -A и запусти скрипт ещё раз. Ничего не изменено"
BEFORE=$(rules_for root)
COPY=$(mktemp -d)
FILES=("$KEYS" "$CONF" "$MAIN" "$SOCKET" "$SERVICE")
for f in "${FILES[@]}"; do
  if [ -e "$f" ]; then cp -p "$f" "$COPY/$(basename "$f")"; fi
done

undo() {
  local code=$? f
  trap - EXIT
  # Второе Ctrl+C или обрыв связи не должны прервать сам возврат
  trap '' INT TERM HUP PIPE
  if [ $code = 0 ]; then
    rm -rf "$COPY"
    return
  fi
  set +e
  say "Возвращаю как было…" >&2
  if [ $FRESH = 1 ]; then
    wipe
  else
    for f in "${FILES[@]}"; do
      if [ -e "$COPY/$(basename "$f")" ]; then cp -p "$COPY/$(basename "$f")" "$f"; else rm -f "$f"; fi
    done
    systemctl daemon-reload
    systemctl start jarvis-panel.socket
    "$SSHD" -t && reload_ssh
  fi
  rm -rf "$COPY"
  say "Не вышло. Прежние настройки сервера на месте." >&2
  exit $code
}
# Без своего кода выхода bash уходит по сигналу с кодом прошлой команды, и undo принял бы обрыв за удачу
trap 'exit 130' INT TERM HUP PIPE
trap undo EXIT

mkdir -p "$STATE"
chmod 700 "$STATE"
touch "$STATE/installed"

if ! id "$WHO" >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --home-dir /nonexistent --shell "$(command -v nologin || echo /usr/sbin/nologin)" "$WHO"
  # «!» вместо пароля sshd без PAM считает закрытой учётной записью. «*» — входа по паролю тоже нет
  usermod -p '*' "$WHO"
fi

line="restrict,port-forwarding,permitlisten=\"127.0.0.1:$PORT\" $KEY jarvis"
if [ "$(cat "$KEYS" 2>/dev/null || true)" != "$line" ]; then
  printf '%s\n' "$line" >"$KEYS"
  if [ $FRESH = 0 ]; then kick; fi
fi
chmod 644 "$KEYS"

mkdir -p "$(dirname "$CONF")"
cat >"$CONF" <<E
# Поставил jarvis-server.sh. Действует только на пользователя $WHO
Match User $WHO
    AllowUsers $WHO
    AllowGroups $WHO
    PubkeyAuthentication yes
    AuthorizedKeysFile $KEYS
    AuthenticationMethods publickey
    AllowTcpForwarding remote
    PermitListen 127.0.0.1:$PORT
    PermitOpen none
    GatewayPorts no
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PermitTTY no
    PermitUserRC no
    MaxSessions 0
    ClientAliveInterval 15
    ClientAliveCountMax 2
E
"$SSHD" -t || die "sshd не принял настройки"
# Какая настройка для пользователя туннеля не подействовала
missing() {
  local rule rules
  rules=$(rules_for "$WHO")
  for rule in "allowusers $WHO" "allowgroups $WHO" "pubkeyauthentication yes" "allowtcpforwarding remote" "permitlisten 127.0.0.1:$PORT" "permitopen none" "gatewayports no" "allowstreamlocalforwarding no" "permittunnel no" "permittty no" "maxsessions 0" "authenticationmethods publickey" "authorizedkeysfile $KEYS"; do
    grep -qxiF "$rule" <<<"$rules" || { say "$rule"; return; }
  done
}
if [ -n "$(missing)" ]; then
  # Папку sshd_config.d этот сервер не читает, или раньше стоит чужое правило: свой файл подключается первой строкой
  drop_include
  main=$(cat "$MAIN")
  printf '%s\n%s\n' "$INCLUDE" "$main" >"$MAIN"
  "$SSHD" -t || die "sshd не принял настройки: на сервере слишком старый OpenSSH"
  rule=$(missing)
  [ -z "$rule" ] || die "настройка «$rule» для $WHO на этом сервере не действует"
fi
# Списки DenyUsers и DenyGroups сильнее разрешений: вход был бы закрыт, а скрипт отчитался бы об удаче
while read -r rule who; do
  # shellcheck disable=SC2053 # справа шаблон sshd: «*» и «?»
  if [[ $WHO == ${who%@\*} ]]; then die "настройка sshd «$rule $who» закрывает вход пользователю $WHO. Сними её для него и запусти скрипт ещё раз"; fi
done < <(rules_for "$WHO" | grep -E '^deny(users|groups) ' || true)
[ "$(rules_for root)" = "$BEFORE" ] || die "настройки задели бы вход других пользователей"

cat >"$SOCKET" <<E
[Unit]
Description=Jarvis: phone entrance, port 443

[Socket]
ListenStream=443
KeepAlive=yes
KeepAliveTimeSec=60

[Install]
WantedBy=sockets.target
E
cat >"$SERVICE" <<E
[Unit]
Description=Jarvis: port 443 to the home computer
Requires=jarvis-panel.socket
After=jarvis-panel.socket

[Service]
ExecStart=$PROXY --connections-max=256 127.0.0.1:$PORT
DynamicUser=yes
LimitNOFILE=4096
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectHome=yes
ProtectSystem=strict
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
E
systemctl daemon-reload
if ! cmp -s "$SOCKET" "$COPY/jarvis-panel.socket" || ! cmp -s "$SERVICE" "$COPY/jarvis-panel.service"; then
  systemctl stop jarvis-panel.socket jarvis-panel.service 2>/dev/null || true
fi
systemctl enable --now jarvis-panel.socket 2>/dev/null || die "порт 443 не открылся. Подробности: journalctl -u jarvis-panel.socket"

if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
  if ! ufw show added | grep -qE '^ufw allow 443(/tcp)?( |$)'; then
    ufw allow 443/tcp >/dev/null
    touch "$STATE/ufw"
  fi
elif command -v firewall-cmd >/dev/null && firewall-cmd -q --state 2>/dev/null; then
  if ! firewall-cmd -q --query-service=https && ! firewall-cmd -q --query-port=443/tcp; then
    firewall-cmd -q --permanent --add-service=https
    firewall-cmd -q --add-service=https
    touch "$STATE/firewalld"
  fi
fi

reload_ssh || die "sshd не перечитал настройки"

# ---------- Строка для панели ----------

ssh_port=$("$SSHD" -T | sed -n 's/^port //p' | head -n1)
address=$(cut -s -d' ' -f3 <<<"${SSH_CONNECTION:-}")
case $address in '' | *:*) address=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1) ;; esac
: "${address:=127.0.0.1}"
port_part=
if [ "$ssh_port" != 22 ]; then port_part=":$ssh_port"; fi

say ""
say "Готово. Скопируй эту строку целиком и вставь в Jarvis:"
say ""
say "$WHO@$address$port_part $PORT $host_key"
say ""
case $address in
  10.* | 127.* | 169.254.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | 100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*)
    say "Адрес $address — внутренний: замени его в строке на тот, по которому ты заходишь на этот сервер."
    ;;
esac
say "Если у хостинга свой сетевой экран, открой в нём порт 443 (TCP)."
say "Убрать всё: bash jarvis-server.sh --remove"
