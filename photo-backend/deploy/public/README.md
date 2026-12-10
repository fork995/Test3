# CleverVet Mobile на Orange Pi

Публичный сервис использует существующую цепочку CleverVet и Object Storage из `a35f572` и проверки активной карты из `1b3e536`. Политика допуска задаётся в серверной конфигурации публичного backend.

## Установка health

Понадобятся Node.js 22 или выше, npm, Caddy и системный доступ sudo. Команды предполагают чистую установку Caddy. Если сервер уже обслуживает 80/443 или имеет `/etc/caddy/Caddyfile`, сначала согласуйте добавление виртуального хоста к существующей конфигурации.

1. Проверьте WAN-адрес маршрутизатора и правила проброса. Для `vetbackend.space` внешний IPv4 должен совпадать с DNS. Разрешите входящие TCP 80/443 на Orange Pi, проверьте отсутствие пробросов 22, 8787, 8788 и 8443. На Orange Pi проверьте `sudo nft list ruleset` и `sudo ss -lntp`. Сохраните действующие правила и службы.
2. Соберите релиз от непривилегированного пользователя в каталоге `photo-backend`.

   ```sh
   npm ci --no-audit --no-fund
   npm test
   npm prune --omit=dev --no-audit --no-fund
   ```

3. Сохраните предыдущую сборку, конфигурацию и unit, если они уже установлены. На сервере с занятым 8787 выполните следующую установку на 18787. Для чистого сервера можно указать 8787.

   ```sh
   release=$(git rev-parse HEAD)
   backend_port=18787
   node_bin=$(command -v node)
   sudo install -d -m 755 /opt/clevervet-photo/bin "/opt/clevervet-photo/releases/$release" /etc/clevervet-photo
   sudo install -m 755 "$node_bin" /opt/clevervet-photo/bin/node
   sudo install -m 644 package.json "/opt/clevervet-photo/releases/$release/"
   sudo cp -R dist node_modules "/opt/clevervet-photo/releases/$release/"
   sudo ln -sfn "releases/$release" /opt/clevervet-photo/current.next
   sudo mv -Tf /opt/clevervet-photo/current.next /opt/clevervet-photo/current
   printf 'PHOTO_BACKEND_PORT=%s\nPHOTO_UPLOADS_ENABLED=false\n' "$backend_port" | sudo tee /etc/clevervet-photo/public.env >/dev/null
   sudo chmod 600 /etc/clevervet-photo/public.env
   sudo install -m 644 deploy/public/clevervet-photo.service /etc/systemd/system/clevervet-photo.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now clevervet-photo
   curl -fsS "http://127.0.0.1:$backend_port/api/health"
   ```

4. Установите Caddy штатным менеджером пакетов и поставьте проверенный Caddyfile. На новой машине можно временно замаскировать юнит перед установкой, чтобы пакет самостоятельно не запустил сайт с конфигурацией по умолчанию.

   ```sh
   sudo systemctl mask caddy.service
   sudo apt-get install -y caddy
   sudo install -d -m 755 /etc/caddy/clevervet-routes
   sed "s/127\.0\.0\.1:8787/127.0.0.1:$backend_port/" deploy/public/Caddyfile | sudo tee /etc/caddy/Caddyfile >/dev/null
   sudo -u caddy caddy validate --config /etc/caddy/Caddyfile
   sudo systemctl unmask caddy.service
   sudo systemctl enable --now caddy
   ```

5. Проверьте из внешней сети. Caddy получает и продлевает сертификат через ACME. Каталог данных Caddy должен сохраняться между обновлениями и перезапусками.

   ```sh
   curl -fsSI http://vetbackend.space/api/health
   curl -fsS https://vetbackend.space/api/health
   curl -sS -o /dev/null -w '%{http_code}\n' https://vetbackend.space/admin
   curl -sS -o /dev/null -w '%{http_code}\n' https://vetbackend.space/api/test/photo
   openssl s_client -connect vetbackend.space:443 -servername vetbackend.space -verify_hostname vetbackend.space -verify_return_error </dev/null
   ```

   Ожидаются 308 на HTTP, `{"status":"ok"}` на HTTPS и 404 для двух закрытых путей. Проверьте `systemctl is-enabled caddy clevervet-photo`, `sudo journalctl -u caddy -u clevervet-photo --since today --no-pager`, `journalctl --disk-usage`, `df -h /` и `systemctl show clevervet-photo -p MemoryCurrent -p MemoryMax`. Юнит ограничивает память и частоту записей в журнал. Caddy не ведёт журнал запросов. Политику хранения journald проверяйте отдельно с владельцем, поскольку она включает журналы других служб.

## Хранение сессий Test3

Используется один зашифрованный файл `sessions.aead` в каталоге `StateDirectory` systemd и рабочий кэш в памяти backend. Формат включает случайный 96-битный nonce, 128-битный тег и шифротекст AES-256-GCM. Записи содержат пару токенов, `sub` и отдельные сроки. Реквизиты S3 извлекаются из ID token при использовании. Ключ из 32 случайных байт загружается через `LoadCredential` из файла `/etc/clevervet-photo/photo-session-key` с правами `0600`. Зашифрованный файл записывается атомарной заменой с синхронизацией данных на диск. Один экземпляр службы владеет каталогом состояния.

Сессия привязана к конкретному проверенному Bearer-токену. Пара с обновлёнными сроками замещает старую, повтор той же пары сохраняет прежний срок хранения. Доступ прекращается через 24 часа после регистрации или обновления и раньше при истечении любого подтверждённого срока. Просроченные записи удаляются при запуске, при обращении и ежеминутно во время работы. При отсутствии `expiration` в подписанном S3 claim сервер ограничивает использование сроком ID token, а отказ в просроченных реквизитах определяет S3. Сервер использует обычную проверку JWT и выполняет запросы CleverVet с текущим токеном. Публичный документ Auth0 объявляет grant `refresh_token` для издателя. Его доступность для конкретного клиента и API CleverVet не подтверждена. Backend обновляет сессию при получении новой пары от Test3 и не сохраняет refresh token. Повреждение хранилища или несовпадение ключа блокирует операции с серверными сессиями с кодом `SESSION_STORAGE_UNAVAILABLE`.

Методы `/api/auth/session` используют заголовок `Authorization: Bearer <access token>`, пустое тело и тот же origin, что и API загрузки.

| Метод | Запрос и результат |
|---|---|
| POST | Передаёт ID token в `X-CleverVet-ID-Token`. Проверяет оба JWT, допуск сотрудника и реквизиты S3. Возвращает 200 и метаданные сессии. |
| GET | Возвращает 200 с метаданными действующей сессии либо 401 `SESSION_REQUIRED` для нового токена или отсутствующей сессии. |
| DELETE | Удаляет сессию, соответствующую Bearer-токену. Возвращает 204, включая повторное удаление. |
| OPTIONS | Возвращает CORS preflight для origin Test3 и трёх методов. |

Успешный POST или GET возвращает `active`, `createdAt`, `updatedAt`, `expiresAt`, `accessExpiresAt`, `idExpiresAt`, `storageExpiresAt` и `usableUntil`. Времена указаны в миллисекундах Unix, а `storageExpiresAt` может быть `null`. Для `POST /api/test/photo` заголовок ID token можно опустить при наличии серверной сессии. Старый клиент с двумя заголовками по-прежнему проходит ту же проверку JWT и разрешений.

### Развёртывание хранения сессий

1. Соберите backend на ARM64 с Node.js 22, выполните `npm test` и установите сборку в новый каталог релиза. Запишите прежнюю цель `current` и сохраните копии конфигурации службы и Caddy. До публикации Test3 проверьте восстановление сессии и загрузку с синтетическими данными.
2. Сохраните текущий набор разрешений. На установке с `PHOTO_GRANTS_FILE` используйте действующий файл допусков. Режим `PHOTO_POLICY_FILE` включается отдельным изменением после утверждения клиникой. Одновременная настройка обоих файлов останавливает запуск.
3. Сгенерируйте бинарный ключ только на сервере с правами root под `umask 077` командой `openssl rand -out /etc/clevervet-photo/photo-session-key 32`. При обновлении используйте существующий ключ. Установите `photo-sessions.conf` как drop-in службы. После переключения `current` выполните `systemctl daemon-reload` и перезапустите `clevervet-photo`.
4. После проверки loopback API установите `auth-session.caddy.disabled` в импортируемый каталог как отдельный `auth-session.caddy`. Проверьте конфигурацию через `caddy validate`, перезагрузите Caddy и проверьте публичные health, CORS и отказ запроса без токенов. Существующий маршрут загрузки используется как прежде.
5. Для отката снимите новые drop-in и маршрут, восстановите прежнюю ссылку `current` и перезапустите службы после проверки Caddy. Ключ и файл сессий оставьте в их закрытых каталогах для повторного запуска совместимой версии. Если требуется восстановление резервной копии, храните зашифрованный файл отдельно от ключа и с правами доступа исходных файлов.

На Orange Pi резервная точка перед включением `20d1639` хранится в `/etc/clevervet-photo/pre-server-sessions.dlkWsgiH`. Она содержит прежнюю ссылку `releases/591144d83a145038c941b9f5d3361aa8cdad55c8` и копии настроек служб. При откате удаляются только новые `zz-photo-sessions.conf` и `auth-session.caddy`. Исходная ревизия опубликованного Test3 сохранена в `cdeaa3c`. Для возврата frontend используйте ветку `test3` и штатный workflow публикации, восстановив затронутые файлы обратным коммитом. Клиент с сохранённой серверной сессией может снова потребовать пару токенов при возврате на backend без сессий.

## Политика загрузки

Каждая строка политики связывает OIDC `subject` сотрудника с парой UUID `branchId` и `departmentId` из CleverVet. Для нескольких отделений сотрудника укажите отдельную строку для каждой пары. Добавление и отзыв допуска выполняются заменой файла и перезапуском backend. После поступления пациента его UUID определяется по штатному списку пациентов разрешённого отделения в CleverVet.

До загрузки JPEG в S3 backend проверяет оба токена, наличие сотрудника в политике, наличие UUID пациента в списке разрешённого отделения и детальный ответ о пациенте с тем же UUID и картой в статусе `ACTIVE`. После S3 HEAD backend повторно проверяет принадлежность к тому же отделению, UUID пациента, статус и UUID карты и неизменность фотографии. В PUT передаётся свежий объект с заменённым полем `photo` и сильным `ETag` в `If-Match`, если он есть. При отсутствии сильного `ETag` остаётся интервал между последней проверкой и записью, в котором возможны параллельные изменения.

Чтение подтверждает принадлежность и состояние карточки. Право записи проверяет CleverVet при PUT с access token сотрудника. Object Storage использует реквизиты из его ID token. Ответ CleverVet 401, 403 или 404 на PUT возвращается клиенту как 403 `PATIENT_DENIED`, конфликт 409 или 412 — как 409 `PATIENT_CHANGED`. Успех требует контрольного GET с ожидаемой ссылкой. При неоднозначном ответе PUT автоматически не повторяется.

### Подготовка и включение на действующем сервере

1. Соберите релиз и запустите `npm test` на целевой платформе. До утверждения политики можно проверить его отдельным процессом с `PHOTO_UPLOADS_ENABLED=false` на свободном loopback-порту. Ожидаются 200 на `GET /api/health` и 404 на `POST /api/test/photo`. Сохраните цель `readlink /opt/clevervet-photo/current` и копии действующих `public.env` и systemd drop-in для отката.
2. Получите утверждённые администрацией клиники `subject` сотрудников и точные пары филиал–отделение для каждого. Подготовьте JSON по `policy.example.json`. Из каталога собранного `photo-backend` проверьте файл, используя Node.js от непривилегированного пользователя. Команда не выводит содержимое политики.

   ```sh
   node --input-type=module -e 'import { readFileSync } from "node:fs"; import { parsePhotoPolicy } from "./dist/publicServer.js"; try { parsePhotoPolicy(readFileSync(process.argv[1], "utf8")); } catch { console.error("Invalid photo policy"); process.exitCode = 1; }' /path/to/approved-policy.json
   ```

3. Поместите проверенный файл в `/etc/clevervet-photo/photo-policy.json` с владельцем `root:root` и режимом `0600`. Создайте `/etc/systemd/system/clevervet-photo.service.d/photo-policy.conf` для загрузки файла в сервис с `DynamicUser=yes`.

   ```ini
   [Service]
   LoadCredential=photo-policy:/etc/clevervet-photo/photo-policy.json
   Environment=PHOTO_POLICY_FILE=%d/photo-policy
   ```

4. Разместите собранный релиз и переключите ссылку `current` по процедуре обновления ниже. Установите `PHOTO_UPLOADS_ENABLED=true` в `public.env`, сохраните текущий порт, выполните `sudo systemctl daemon-reload` и перезапустите `clevervet-photo`. Сервис при включённой загрузке читает `PHOTO_POLICY_FILE` и прерывает запуск, если файл отсутствует или некорректен. На действующем сервере используйте существующий маршрут загрузки Caddy.
5. Проверьте локальный и публичный health, CORS и отказ без токенов. На согласованной тестовой карточке проверьте сценарии с разрешённым сотрудником, недопущенным сотрудником или отделением и сотрудником с доступом на чтение без права записи в CleverVet.

Для изменения списка атомарно замените файл политики и перезапустите юнит. Для отката восстановите предыдущую сборку, `public.env` и сохранённые drop-in, уберите новый `photo-policy.conf` и выполните `daemon-reload` и перезапуск. Для закрытия загрузки через backend установите `PHOTO_UPLOADS_ENABLED=false` и перезапустите юнит.

### Миграция на Orange Pi для владельца и ОРИТ

Релиз `c9e2fa5` со скриптами в подкаталоге `deploy/public` подготовлен в `/home/admin/clevervet-photo-c9e2fa5.G8yPR68W/photo-backend`. Генератор запускается пользователем `admin` во время активной сессии владельца в серверном Chromium. Он проверяет обе подписи JWT, срок действия, аудитории и совпадение `sub`, затем читает штатный список филиалов и отделений CleverVet. Результат содержит только одну строку политики и доступен владельцу файла. Если совпадений ОРИТ несколько, повторите команду с UUID нужного филиала как вторым аргументом.

```sh
stage=/home/admin/clevervet-photo-c9e2fa5.G8yPR68W/photo-backend
node=/opt/clevervet-photo/bin/node
"$node" "$stage/deploy/public/prepare-owner-policy.mjs" "$HOME/clevervet-owner-orit.json"
```

После утверждения клиникой конкретной строки политики запустите активацию с правами администратора Orange Pi. Скрипт сверяет контрольные суммы подготовленного релиза, проверяет наличие ровно одной строки и устанавливает временно переопределяющий конфигурацию systemd drop-in. Исходные настройки доступа остаются для отката. После перезапуска скрипт проверяет health, CORS и отказ без токенов локально и через публичный API. Сбой запуска или проверки возвращает предыдущий релиз и его конфигурацию.

```sh
sudo sh "$stage/deploy/public/deploy-owner-policy.sh" activate "$stage" "$HOME/clevervet-owner-orit.json"
sudo sh "$stage/deploy/public/deploy-owner-policy.sh" rollback
```

Вторая команда выполняет отдельный откат по необходимости. На согласованной тестовой карточке после включения проверьте загрузку под учётной записью владельца и контрольное чтение фотографии в CleverVet.

| Поле | Контракт |
|---|---|
| URL и метод | `POST https://vetbackend.space/api/test/photo`, `OPTIONS` для браузера |
| `Authorization` | `Bearer <access token>` пользователя CleverVet |
| `X-CleverVet-ID-Token` | ID token того же пользователя из оригинальной сессии CleverVet с реквизитами Object Storage |
| `X-Patient-ID` | UUID пациента CleverVet |
| `X-Request-ID` | UUID операции. При повторе той же операции используйте тот же UUID и то же изображение |
| `Content-Type` | `image/jpeg`, тело содержит JPEG до 8 МиБ и 12 Мп |
| Успех | 200 и JSON `{"confirmed":true,"photo":"https://storage.yandexcloud.net/..."}` после контрольного GET |
| CORS | `https://fork995.github.io`, только POST и заявленные заголовки. HTTP-клиент без Origin также проходит проверку токенов |

API проверяет подписи, issuer, audience, срок действия и одинаковый subject токенов. JPEG декодируется и пересобирается в памяти без метаданных. Кэш результатов на 10 минут действует в пределах процесса. После перезапуска или неоднозначной ошибки сначала проверьте текущее фото в карточке. Объект S3 может остаться неподключённым после отказа CleverVet или прерванной повторной проверки. Удаление такого объекта требует проверки ссылки в CleverVet и подтверждённого права удаления в Object Storage.

## Проверка с iPhone

Отключите Wi-Fi, откройте `https://vetbackend.space/api/health` в Safari и убедитесь, что появляется `{"status":"ok"}` без ошибки сертификата. Откройте `http://vetbackend.space/api/health` и проверьте переход на HTTPS. После отдельного согласования публикации загрузки используйте авторизованный тестовый клиент с origin `https://fork995.github.io`, загрузите согласованный JPEG и откройте карточку CleverVet повторно. Рабочая клиентская сборка использует локальный адрес; проверка health с iPhone не подтверждает работу клиентской загрузки.

## Административный доступ, обновление и откат

Для доступа к панели из доверенной сети выполните `ssh -N -L 8788:127.0.0.1:8788 orangepi` и откройте `http://localhost:8788/admin`. Старый LAN-шлюз 8443 обслуживает локальный сценарий и должен оставаться доступным только из LAN. Сверьте правила маршрутизатора и firewall с владельцем.

Перед обновлением запишите цель `readlink /opt/clevervet-photo/current` и сохраните конфигурацию. Разместите проверенную сборку под новым SHA и переключите ссылку через `current.next`, как при установке. Перезапустите `clevervet-photo`, проверьте локальный и публичный health. При ошибке переключите ссылку обратно на сохранённый `releases/<SHA>` тем же способом и перезапустите юнит. При отдельном изменении Caddy восстановите предыдущий Caddyfile и каталог маршрутов, проверьте конфигурацию, затем выполните reload. Для немедленного закрытия загрузки уберите файл `photo.caddy` из импортируемого каталога и перезагрузите конфигурацию Caddy, затем отключите запись в `public.env` и перезапустите backend.

После согласованной перезагрузки Orange Pi повторите проверки health, закрытых маршрутов и порта панели. Для чтения системных журналов используйте sudo и передавайте только безопасные статусы.
