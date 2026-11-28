# Сервер сигнализации RANDOMBUILD

Служба работает на российской ВМ Yandex Cloud. Она нужна только для поиска комнаты и обмена SDP/ICE сообщениями при установлении WebRTC. Статистика и команды передаются между браузерами по DataChannel; сервер не хранит состояние комнаты.

Сервер использует только встроенные модули Node.js — дополнительных npm-зависимостей нет.

## Локальный запуск

В терминале:

```powershell
node server.js
```

По умолчанию служба слушает `0.0.0.0:3100`, а для разработки допускает `http://localhost:5173` и `http://127.0.0.1:5173`. Запусти фронтенд отдельно из корневой папки командой `npm run dev`.

## Развёртывание в Yandex Cloud

Полная инструкция находится в корневом файле `README_RUSSIA_RU.md`. Примеры конфигураций:
- `.env.example` — переменные среды;
- `turnserver.conf.example` — Coturn;
- `nginx/acme-only.conf.template` — временный HTTP-конфиг для выпуска сертификата;
- `nginx/randombuild.conf.template` — итоговый HTTPS/WSS reverse proxy;
- `randombuild-signal.service` — systemd unit.

После настройки проверь `https://PUBLIC_IPV4/health`. В ответе должно быть `status: ok` и `turnConfigured: true`.
