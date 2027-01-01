# Локальный стенд CleverVet

База проекта — ветка `fork995/Test3:test3` на `54d0a0eea02f608e4e997f1c22129bf4c4cfbd47`. Локальная ветка — `clevervet-stand`. Данные вымышлены. Приглашения и состояние SQLite для приёмки создаются отдельно от репозитория.

## Запуск

Собрать из корня репозитория:

```powershell
Push-Location app
npm ci
npm run build:stand
Pop-Location
```

Создать пустой каталог для состояния, выпустить одну партию и запустить раздачу стенда. Пример рассчитан на Windows.

```powershell
New-Item -ItemType Directory -Force .stand-local | Out-Null
$standDb = Join-Path (Resolve-Path .stand-local).Path 'stand.sqlite'
$standOrigin = 'http://127.0.0.1:8086'
python -B stand/invite-service/server.py --db $standDb --origin $standOrigin rotate --count 3 --hours 24
python -B stand/invite-service/server.py --db $standDb --origin $standOrigin serve --port 8086 --dist app/dist-stand
```

`rotate` отзывает предыдущее поколение. Участники текущего поколения работают с общей базой. Клиент передаёт оба компонента сессии, а сервер проверяет поколение и права в той же транзакции, где выполняются изменения. Учебный стационар открыт для записи, «Наблюдение» — для чтения. Фотографии находятся в SQLite и выдаются по авторизованному запросу.

## Команды проверки

```powershell
Push-Location stand/invite-service
python -B -m unittest -v test_service
node --test test_web.cjs
python -B smoke_browser.py --engine chromium
python -B smoke_browser.py --engine webkit
python -B smoke_stand.py --network ../network-smoke.json --captures ../screens
Pop-Location
```

Браузерные проверки требуют Python Playwright с установленными Chromium и WebKit. Скрипт `smoke_stand.py` создаёт временную SQLite, запускает Python-процесс на свободном loopback-порту и останавливает его после теста. В журнал записываются только пути, методы, статусы и количества ответов.

Исходный профиль проверялся в той же копии. Для Node 26 и Windows в этой среде запускались:

```powershell
Push-Location app
$env:TZ = 'UTC'
$env:NODE_OPTIONS = '--no-experimental-webstorage'
npm test -- --configLoader runner --maxWorkers=4
npm run check
npx --no-install vite build --configLoader runner --outDir dist-baseline
node ../tools/check-production.mjs dist-baseline
Pop-Location
```

## План размещения и отката

1. Скопировать сборку стенда и Python-сервис в новый каталог релиза Orange Pi. Завести отдельного непривилегированного пользователя и каталог состояния с правами `0700`. Зафиксировать базовый SHA, контрольные суммы артефактов и исходный статус действующих сервисов.
2. После согласования развернуть выделенный WSGI-юнит на новом loopback-порту. Указать абсолютные `STAND_DIST`, `STAND_DB` и HTTPS-origin. Выполнить локальную проверку с временной БД. Настроить ограничение времени запроса и частоты погашения приглашений, а также запрет кэширования и журналирования секретов на HTTPS-прокси.
3. Отдельно согласовать hostname, маршрут HTTPS и доступ владельца. SHA и выпуск ссылок проверять на синтетической базе. Первичную проверку физического iPhone провести до выдачи партии.
4. Для отката отозвать поколение, остановить новый юнит и отключить только его маршрут. Снять резервную копию SQLite через SQLite Backup API или после остановки. Рабочие процессы и маршруты остаются активными.

Администрирование локальное через CLI. Защищённая веб-админка с паролем и TOTP предусмотрена отдельным этапом. Подключение к разрешённому клиническому API требует отдельного решения по авторизации и правам.
