# CleverVet Mobile на Orange Pi

Публичный сервис использует существующую цепочку CleverVet и Object Storage из `a35f572`. Сервис запускается отдельным процессом и имеет собственный список разрешений. Рабочий frontend и локальная административная сессия сохраняются.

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

## Загрузка после проверки интеграции

Публичный сервис требует явное разрешение для пары сотрудник–пациент. Филиал и отделение берутся из этой записи. Адаптер читает пациента по пути этого филиала и отделения с access token сотрудника. До записи JPEG в S3 служба требует, чтобы ответ содержал карту с UUID и статусом `ACTIVE`. После S3 HEAD служба повторно читает карту. Выписка блокирует PUT. При изменении UUID карты или фотографии операция возвращает 409. В PUT передаётся свежий объект с заменённым полем `photo` и сильным `ETag` в `If-Match`, если он есть. После PUT выполняется контрольный GET. При потерянном ответе PUT автоматически не повторяется.

Доступ к филиалу, отделению или результат `GET` подтверждают видимость данных. Допуск к загрузке задаётся отдельной записью оператора. В изученных материалах CleverVet отдельная проверка права изменения поля `photo` до PUT не установлена. Если CleverVet откажет в PUT после успешного S3 HEAD, запись карточки не подтверждается.

Перед включением подтвердите допустимость интеграции и обработки данных у CleverVet и владельца клиники. Через SSH-туннель проверьте отказ запросам без токенов, неразрешённым пользователям и карточкам. Сквозную запись проверяйте на согласованной карточке. Храните разрешённые четвёрки subject/branch/department/patient в отдельном файле `root:root` с режимом 0600. Скопируйте структуру из `grants.example.json`, затем задайте systemd drop-in:

   ```ini
   [Service]
   LoadCredential=photo-grants:/etc/clevervet-photo/photo-grants.json
   Environment=PHOTO_GRANTS_FILE=%d/photo-grants
   ```

После запуска с `PHOTO_UPLOADS_ENABLED=true` и успешных проверок через туннель установите `photo.caddy.disabled` как `/etc/caddy/clevervet-routes/photo.caddy`, затем выполните `sudo -u caddy caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`.

Для допуска новых пациентов без ручного добавления UUID требуется подтверждённый CleverVet способ проверить действие изменения фото для текущего сотрудника и конкретной активной карты. При его отсутствии возможен другой источник явных допусков: доверенный процесс клиники подтверждает право загрузки у сотрудника и создаёт отдельную запись при поступлении с проверкой филиала и отделения. Такой процесс должен аутентифицировать источник, поддерживать отзыв разрешения и сохранять тот же вызов CleverVet от имени сотрудника. Для расширения доступа нужно проверить эти условия на согласованных сценариях.

| Поле | Контракт |
|---|---|
| URL и метод | `POST https://vetbackend.space/api/test/photo`, `OPTIONS` для браузера |
| `Authorization` | `Bearer <access token>` пользователя CleverVet |
| `X-CleverVet-ID-Token` | ID token того же пользователя из оригинальной сессии CleverVet с реквизитами Object Storage |
| `X-Patient-ID` | UUID разрешённой карточки |
| `X-Request-ID` | UUID операции. При повторе той же операции используйте тот же UUID и то же изображение |
| `Content-Type` | `image/jpeg`, тело содержит JPEG до 8 МиБ и 12 Мп |
| Успех | 200 и JSON `{"confirmed":true,"photo":"https://storage.yandexcloud.net/..."}` после контрольного GET |
| CORS | `https://fork995.github.io`, только POST и заявленные заголовки. HTTP-клиент без Origin также проходит проверку токенов |

API проверяет подписи, issuer, audience, срок действия и одинаковый subject токенов. Адаптер читает и обновляет карточку access token запрашивающего пользователя. JPEG декодируется и пересобирается в памяти без метаданных. Кэш результатов на 10 минут действует в пределах процесса. После перезапуска или неоднозначной ошибки сначала проверьте текущее фото в карточке. Объект S3 может остаться неподключённым после конфликта с записью карточки. Удаление такого объекта требует проверки ссылки в CleverVet и подтверждённого права удаления в Object Storage.

## Проверка с iPhone

Отключите Wi-Fi, откройте `https://vetbackend.space/api/health` в Safari и убедитесь, что появляется `{"status":"ok"}` без ошибки сертификата. Откройте `http://vetbackend.space/api/health` и проверьте переход на HTTPS. После отдельного согласования публикации загрузки используйте авторизованный тестовый клиент с origin `https://fork995.github.io`, загрузите согласованный JPEG и откройте карточку CleverVet повторно. Рабочая клиентская сборка использует локальный адрес; проверка health с iPhone не подтверждает работу клиентской загрузки.

## Административный доступ, обновление и откат

Для доступа к панели из доверенной сети выполните `ssh -N -L 8788:127.0.0.1:8788 orangepi` и откройте `http://localhost:8788/admin`. Старый LAN-шлюз 8443 обслуживает локальный сценарий и должен оставаться доступным только из LAN. Сверьте правила маршрутизатора и firewall с владельцем.

Перед обновлением запишите цель `readlink /opt/clevervet-photo/current` и сохраните конфигурацию. Разместите проверенную сборку под новым SHA и переключите ссылку через `current.next`, как при установке. Перезапустите `clevervet-photo`, проверьте локальный и публичный health. При ошибке переключите ссылку обратно на сохранённый `releases/<SHA>` тем же способом и перезапустите юнит. При отдельном изменении Caddy восстановите предыдущий Caddyfile и каталог маршрутов, проверьте конфигурацию, затем выполните reload. Для немедленного закрытия загрузки уберите файл `photo.caddy` из импортируемого каталога и перезагрузите конфигурацию Caddy, затем отключите запись в `public.env` и перезапустите backend.

После согласованной перезагрузки Orange Pi повторите проверки health, закрытых маршрутов и порта панели. Для чтения системных журналов используйте sudo и передавайте только безопасные статусы.
