# RANDOMBUILD — переход на российскую инфраструктуру

## Что изменено в приложении

- Удалена зависимость от PeerJS Cloud.
- Удалены Google STUN/TURN и любые обращения к `stun.l.google.com`.
- WebRTC теперь использует собственный WebSocket-сигнализатор и TURN-сервер Coturn.
- Статистика, состав комнаты и команды по-прежнему передаются между браузерами по WebRTC DataChannel. Сервер сигнализации не хранит статистику и не управляет слотами.
- Удалён внешний Google Fonts `@import`. Шрифты теперь локальные системные fallback-шрифты; внешняя загрузка шрифтов не нужна.
- Локальный Hunt API на `127.0.0.1:3001` не менялся.
- Внешний сайт предлагается перенести с `pages.dev` на Yandex Object Storage в регионе РФ.

## Важное ограничение

Код подготовлен для такой инфраструктуры, но саму ВМ, статический IP, бакет и публикацию нельзя создать из этого архива: нужны доступ к аккаунту Yandex Cloud и оплата облачных ресурсов. До завершения шагов ниже публичные комнаты не заработают. Не публикуй сборку с пустым `signalingUrl`.

Размещение в `ru-central1` убирает обязательную зависимость от Cloudflare и зарубежных публичных STUN/TURN. Это не даёт математической гарантии доступности у каждого российского оператора: ограничения и фильтрация могут отличаться у провайдеров. Финальный критерий — тест из реальных российских сетей без VPN.

## Схема

1. Сайт — Yandex Object Storage static website в регионе `ru-central1`.
2. Сигнализация — небольшой Node.js WebSocket-сервис на ВМ Yandex Cloud.
3. STUN/TURN — Coturn на той же ВМ.
4. TLS — Nginx на ВМ, сертификат Let's Encrypt на статический IPv4. Сертификаты для IP-адресов доступны, но короткоживущие (6 дней), поэтому обновление должно быть автоматизировано.
5. После установления WebRTC-комнаты данные идут напрямую между браузерами; TURN ретранслирует трафик только если прямой маршрут не проходит.

## Шаг 1. Создай ресурсы в Yandex Cloud

В консоли Yandex Cloud:

1. Выбери регион `ru-central1`.
2. Создай сеть и подсеть.
3. Создай Ubuntu 24.04 LTS VM (для сигнализации и Coturn достаточно небольшой конфигурации для начала).
4. Назначь ВМ **статический публичный IPv4**. Запиши:
   - `PUBLIC_IPV4` — публичный адрес;
   - `PRIVATE_IPV4` — внутренний адрес сетевого интерфейса ВМ.
5. Создай бакет Object Storage с уникальным именем **без точек**, например `randombuild-<уникальный-суффикс>`. Включи статический сайт, укажи `index.html` как главную страницу и включи публичное чтение объектов.

Для бакета без точек Yandex Object Storage предоставляет HTTPS-адрес формата:

`https://<имя-бакета>.website.yandexcloud.net`

Документация: https://yandex.cloud/ru/docs/storage/operations/hosting/certificate

## Шаг 2. Открой входящие порты ВМ

В Security Group Yandex VPC и в UFW на ВМ разреши:

| Протокол | Порты | Назначение |
|---|---:|---|
| TCP | 22 | SSH; лучше ограничить своим IP |
| TCP | 80 | ACME-проверка сертификата |
| TCP | 443 | HTTPS / WebSocket сигнализация |
| UDP и TCP | 3478 | STUN / TURN |
| TCP | 5349 | TURN over TLS |
| UDP | 49160–49200 | TURN relay-порты |

Исходящий трафик оставь разрешённым. Группы безопасности Yandex VPC отдельно фильтруют входящие и исходящие соединения; проверь оба направления, если используешь собственные правила.

## Шаг 3. Установи серверные пакеты

Подключись по SSH и выполни:

```bash
sudo apt update
sudo apt install -y nodejs npm nginx coturn ufw snapd
```

Проверь Node.js:

```bash
node --version
npm --version
```

Node.js 18 или новее подходит для сервиса сигнализации.

Скопируй каталог `SignalServer` из архива на ВМ, например в `/opt/randombuild-signal`:

```bash
sudo mkdir -p /opt/randombuild-signal
```

Загрузи его содержимое по SFTP/SCP, затем:

```bash
sudo useradd --system --home /opt/randombuild-signal --shell /usr/sbin/nologin randombuild || true
sudo chown -R randombuild:randombuild /opt/randombuild-signal
cd /opt/randombuild-signal
sudo -u randombuild node --check /opt/randombuild-signal/server.js
```

Сервис написан на встроенных модулях Node.js и не скачивает npm-пакеты при запуске. Поэтому на ВМ нет зависимости от доступности `registry.npmjs.org`.

## Шаг 4. Получи TLS-сертификат для публичного IP

Для `wss://PUBLIC_IPV4/ws` нужен сертификат, в SAN которого находится именно этот IPv4.

Let's Encrypt поддерживает сертификаты для IP-адресов. Они короткоживущие — 6 дней. Для команды с `--ip-address` нужен Certbot версии 5.4 или новее.

Установи актуальный Certbot через Snap (важна версия 5.4 или новее):

```bash
sudo snap install core
sudo snap refresh core
sudo snap install --classic certbot
sudo ln -sf /snap/bin/certbot /usr/local/bin/certbot
certbot --version
```

Проверь, что команда показала версию 5.4 или новее. Если Snap недоступен, выбери другой официальный способ установки актуального Certbot; не продолжай со старой версией.

Установи временный HTTP-конфиг для проверки ACME:

```bash
sudo mkdir -p /var/www/letsencrypt/.well-known/acme-challenge
sudo sed 's/PUBLIC_IPV4/ТВОЙ_ПУБЛИЧНЫЙ_IP/g' /opt/randombuild-signal/nginx/acme-only.conf.template | sudo tee /etc/nginx/sites-available/randombuild
sudo ln -sf /etc/nginx/sites-available/randombuild /etc/nginx/sites-enabled/randombuild
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
```

Затем получи сертификат:

```bash
sudo certbot certonly \
  --webroot \
  --webroot-path /var/www/letsencrypt \
  --preferred-profile shortlived \
  --ip-address PUBLIC_IPV4 \
  --agree-tos \
  --email YOUR_EMAIL \
  --non-interactive
```

Замени `PUBLIC_IPV4` и `YOUR_EMAIL` реальными значениями. После успешного выпуска установи итоговый конфиг, заменив `PUBLIC_IPV4` на реальный IP:

```bash
sudo sed 's/PUBLIC_IPV4/ТВОЙ_ПУБЛИЧНЫЙ_IP/g' /opt/randombuild-signal/nginx/randombuild.conf.template | sudo tee /etc/nginx/sites-available/randombuild
```

Coturn обычно работает от отдельного системного пользователя `turnserver`, которому закрыт прямой доступ к приватному ключу Certbot. Поэтому скопируй сертификат в отдельный каталог с правами для группы `turnserver`:

```bash
sudo install -d -o root -g turnserver -m 750 /etc/turnserver/tls
sudo install -o root -g turnserver -m 640 /etc/letsencrypt/live/PUBLIC_IPV4/fullchain.pem /etc/turnserver/tls/fullchain.pem
sudo install -o root -g turnserver -m 640 /etc/letsencrypt/live/PUBLIC_IPV4/privkey.pem /etc/turnserver/tls/privkey.pem
```

В `SignalServer/turnserver.conf.example` уже указаны эти пути. Если в твоей версии пакета системный пользователь или группа называются иначе, проверь их через `systemctl cat coturn` и замени `turnserver` на фактическую группу службы.

Проверь и перезагрузи Nginx:

```bash
sudo nginx -t
sudo systemctl reload nginx
```

Добавь deploy-hook для автоматического применения каждого обновлённого сертификата:

```bash
sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-randombuild.sh >/dev/null <<'EOF'
#!/bin/sh
set -eu
install -d -o root -g turnserver -m 750 /etc/turnserver/tls
install -o root -g turnserver -m 640 "$RENEWED_LINEAGE/fullchain.pem" /etc/turnserver/tls/fullchain.pem
install -o root -g turnserver -m 640 "$RENEWED_LINEAGE/privkey.pem" /etc/turnserver/tls/privkey.pem
systemctl reload nginx
systemctl restart coturn
EOF
sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/reload-randombuild.sh
```

Убедись, что автоматическое обновление Certbot включено, и проверь его командой `sudo certbot renew --dry-run`. Из-за шестидневного срока действия IP-сертификата пропуск обновления приведёт к ошибке TLS у всех клиентов.

## Шаг 5. Настрой TURN и сигнализацию

Сгенерируй один секрет:

```bash
openssl rand -hex 32
```

Сохрани результат. Он должен быть одинаковым в двух местах:
- `TURN_SECRET` в `/etc/randombuild-signal.env`;
- `static-auth-secret` в `/etc/turnserver.conf`.

Создай `/etc/randombuild-signal.env` по образцу `SignalServer/.env.example`. Впиши публичный IP, секрет и точный HTTPS origin бакета. Не добавляй в `ALLOWED_ORIGINS` `*`.

Пример:

```ini
NODE_ENV=production
SIGNAL_HOST=127.0.0.1
SIGNAL_PORT=3100
SIGNAL_PATH=/ws
SIGNAL_BEHIND_TLS_PROXY=true
TURN_PUBLIC_HOST=PUBLIC_IPV4
TURN_PORT=3478
TURN_TLS_PORT=5349
TURN_RELAY_MIN=49160
TURN_RELAY_MAX=49200
TURN_SECRET=YOUR_64_HEX_SECRET
TURN_REALM=randombuild
ALLOWED_ORIGINS=https://YOUR_BUCKET.website.yandexcloud.net
```

Права на файл:

```bash
sudo chmod 600 /etc/randombuild-signal.env
sudo chown root:root /etc/randombuild-signal.env
```

Включи запуск Coturn в `/etc/default/coturn` (если файл содержит `TURNSERVER_ENABLED=0`, поменяй на `TURNSERVER_ENABLED=1`). Настрой `/etc/turnserver.conf` на основе `SignalServer/turnserver.conf.example`, заменив:
- `PUBLIC_IPV4` — публичным адресом ВМ;
- `PRIVATE_IPV4` — внутренним IPv4 ВМ;
- `TURN_SECRET` — тем же секретом из env-файла.

Убедись, что сертификат и ключ читаются Coturn. Затем включи сервис:

```bash
sudo systemctl enable --now coturn
sudo systemctl restart coturn
```

Установи unit-файл:

```bash
sudo cp /opt/randombuild-signal/randombuild-signal.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now randombuild-signal
```

Включи UFW (перед этим обязательно разреши SSH):

```bash
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 3478/tcp
sudo ufw allow 3478/udp
sudo ufw allow 5349/tcp
sudo ufw allow 49160:49200/udp
sudo ufw enable
```

Проверь состояние:

```bash
sudo systemctl status randombuild-signal
sudo systemctl status coturn
sudo systemctl status nginx
curl https://PUBLIC_IPV4/health
```

В ответе `/health` должно быть `"status":"ok"` и `"turnConfigured":true`.

## Шаг 6. Пропиши адрес сервера в приложении и собери сайт

Открой `public/randombuild-config.js` и укажи публичный IP сигнализации:

```js
window.RANDOMBUILD_CONFIG = {
  signalingUrl: "wss://PUBLIC_IPV4/ws",
};
```

Затем на своём ПК в корневой папке проекта выполни:

```powershell
npm run build
```

В архиве сохранены установленные зависимости из исходного Windows-проекта, а неиспользуемый пакет PeerJS удалён. Поэтому для обычной сборки `npm install` не требуется. Если ты удалил `node_modules` или распаковал только исходники, восстанови зависимости командой `npm install`, затем повтори `npm run build`.

Если сборка выполнена успешно, в `dist` появится готовый статический сайт.

## Шаг 7. Опубликуй сайт в Yandex Object Storage

Установи AWS CLI (он совместим с S3 API), создай статический ключ доступа к Object Storage и задай переменные окружения:

```powershell
$env:AWS_ACCESS_KEY_ID="YOUR_ACCESS_KEY"
$env:AWS_SECRET_ACCESS_KEY="YOUR_SECRET_KEY"
```

Загрузи содержимое `dist`:

```powershell
aws s3 sync .\dist s3://YOUR_BUCKET `
  --endpoint-url https://storage.yandexcloud.net `
  --region ru-central1 `
  --delete
```

Открой `https://YOUR_BUCKET.website.yandexcloud.net`. Старый адрес `randombuild.pages.dev` не используй как основной: он остаётся на Cloudflare.

## Шаг 8. Проверка без VPN

Проверяй именно без VPN, минимум из двух разных сетей в России:

1. Сайт открывается по HTTPS.
2. `https://PUBLIC_IPV4/health` возвращает `status: ok`.
3. В браузере при создании комнаты сигнализация регистрирует код.
4. Второй игрок подключается по коду.
5. Счётчики и изменения ника синхронизируются.
6. Игрок выходит — слот освобождается.
7. Проверь соединение при включённом и выключенном VPN.
8. Для диагностики в DevTools → Console/Network проверь WebSocket `/ws` и WebRTC `connectionState`.

Если WebSocket работает, а WebRTC нет, проблема обычно в доступности TURN или открытых relay-портах. В журнале Coturn это видно по запросам Allocate/Relay.

## Локальная разработка

Для разработки на своём ПК можно отдельно запустить сигнализацию локально:

```powershell
cd SignalServer
npm run dev
```

Сервер сигнализации не требует npm-зависимостей; Node.js запускает его напрямую.

В другом терминале — приложение:

```powershell
npm run dev
```

Vite на `localhost` автоматически использует `ws://localhost:3100/ws`. Это нужно только для разработки; игрокам в публичной версии не нужно запускать сервер на своих компьютерах.

## Что остаётся отдельным

`Server/server.js` и локальный API Hunt Showdown на `127.0.0.1:3001` не менялись. Он нужен только на компьютере игрока, если используется локальная интеграция с логом игры. Сервер комнат на `3002` не используется.
