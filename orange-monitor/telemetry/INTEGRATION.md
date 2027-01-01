# Мониторинг HTTP-фронтенда и backend CleverVet — пакет для локального Codex

**Подготовлено/проверено на синтетических данных. Orange Pi, DNS, production и GitHub-ветки не менялись.**
База backend: `fork995/Test3`, ветка `feature/backend-client-sessions-2027-01-01`, ровно
`3efa29505e825a3b38083fb828939d1bbe33383b` (ветка сверена). Если рабочая версия другая — сверить diff,
не накатывать патч вслепую. Данные оригинального CleverVet, прямые запросы, карточки, токены не собираются.

## Артефакты

- `backend-monitor.patch`: **изолированный код instrumentation + 5 дополнительных тестов**.
  Не меняет публичные API/права, проверку JWT, хранение сессий или подачу запросов к оригиналу.
  Меняется возвращаемое внутреннее значение метода удаления сессии, чтобы отличить реальный выход от повторного DELETE.
- `Caddy-monitor.example`: пример фрагмента конфигурации для существующего Caddy, **не Caddyfile на замену**.
- `test-caddy-monitor.py`: воспроизводит синтетический тест локального Caddy (не подключается к Orange).
- `test-results.txt`: полный отчёт сборки и тестов backend.
- `caddy-test-results.txt`: результат stock Caddy v2.11.8.

## Контракт журналов (совпадает с сервисом админки)

| Источник | Путь | Размер/ротация |
|---|---|---|
| Caddy | `/var/log/clevervet-monitor/caddy/access.json` | 2 MiB + 15 файлов максимум, 14 дней по возможности; без gzip |
| backend | `/var/log/clevervet-monitor/backend/events.jsonl` | 2 MiB + 15 файлов максимум; в 00:00 UTC при следующей записи; удаление старых сегментов каждые 60 мин |

Ротация backend: `events.jsonl.1` — новейший архив, `.15` — старейший. До 32 MiB на поток при пустом новом каталоге и единственном писателе.
Caddy штатно именует ротированные файлы `access-<timestamp>[-size|-time].json` (зависит от версии).
`roll_keep_for` применяется Caddy при ротации, не является точным TTL отдельных строк; `roll_interval 24h` при следующей записи.
Админка читает только указанные текущие/ротированные файлы, не весь `/var/log`. После ротации не следует выдавать неполный период за нулевое число запросов.
Логи начинают собираться с момента включения, история до него неизвестна. При большом потоке старые сегменты могут уйти раньше 14 дней.
Backend лог — best effort, не уголовно значимый аудит: очередь 256 KiB (сброс раз в секунду), при перегрузке/ошибке диска запись теряется, максимум одно общее предупреждение на минуту. Клинический сервис не ждёт и не блокируется журналом. При закрытии процесса — попытка дренировать очередь, при kill/poweroff хвост может потеряться. Никаких новых ограничений HTTP/IP.

Строка backend (все timestamps в миллисекундах Unix):

```json
{"v":1,"at":1798800000000,"kind":"session_checked","route":"session","status":200,"reason":null,"account":"00112233445566778899aabbccddeeff","client":"ffeeddccbbaa99887766554433221100","ip":"192.0.2.7","legacy":false,"createdAt":1798799900000,"updatedAt":1798799900000,"expiresAt":1798801000000}
```

- Фиксированные виды: session_registered, session_checked, session_deleted (только реальное удаление), photo_uploaded (только фактическое подтверждение, не дубль с тем же request ID), request_denied (4xx), request_error (5xx).
- route: session, photo, other; неизвестный маршрут не содержит URL. reason только закрытый перечень кодов либо OTHER_DENIAL, REQUEST_FAILED, UPSTREAM_ERROR, null.
- account/client = разные домены HMAC-SHA256, 32 hex-символа. Стабильны при повторном входе с того же UUID и сохранении секретного ключа; одинаковый пользователь на двух профилях даёт один account и два client. При legacy без UUID — одна метка на account, **не устройство**. У неавторизованных отказов оба null.
- IP валидируется как одиночный IP из локального Caddy, иначе null. IP не идентифицирует человека.
- expiresAt = фактический usableUntil (самый ранний срок токенов/хранилища/24 часа), не предполагаемый TTL. Определять только *наблюдавшиеся* сессии, а не физически открытые экраны. Старые уже сохранённые сессии не читаются из `sessions.aead`, до следующей штатной регистрации/проверки/загрузки фото они неизвестны.
- photo_uploaded не может "воскресить" уже удалённую сессию. При прямой legacy-загрузке без серверной сессии сроки null, не считать её активной серверной сессией.
- Для общего числа запросов/HTTP-байтов использовать только Caddy. Backend причины — отдельное уточнение, не суммировать два источника как две заявки. `bytes_read` и `size` — HTTP body counts Caddy, не весь TCP/TLS/WAN.

Ключ HMAC генерировать заново специально для мониторинга, держать отдельно от ключа шифрования сессий и пароля админки. Не выводить/не передавать его, не читать сырые токены, UUID, subject, пациентские данные, request/response body, исключения или raw URLs. Не показывать ни одну из этих сущностей в интерфейсе. При ротации HMAC-ключа новые псевдонимы не совпадут со старыми; это новая эпоха статистики.

## Предполагаемый безопасный порядок развёртывания (для Codex; не исполнено)

1. Проверить реальные активные версии/пути/порты: `git rev-parse HEAD`, существующая конфигурация Caddy, `caddy version`, service unit/Drop-ins; отдельные release paths для фото backend. Не изменять рабочий роутинг, DNS, SSH, VPN, Xbox, firewall, upstream timeout. Проверить, что `install.vetbackend.space` действительно не занят другим сервисом и предназначен для админки.
2. Создать **узкие группы** чтения и записи. Ни backend, ни админка не должны становиться root, wheel/sudo, adm, systemd-journal; админке не выдавать никаких других логов. Пример команд выполняется только после уточнения фактического пользователя Caddy и наличия `setfacl/getfacl`:

   ```sh
   # Здесь caddy — проверенный пользователь действующей службы.
   getent group clevervet-monitor-read >/dev/null || sudo groupadd --system clevervet-monitor-read
   getent group clevervet-monitor-write >/dev/null || sudo groupadd --system clevervet-monitor-write
   sudo install -d -o root -g root -m 0711 /var/log/clevervet-monitor
   sudo install -d -o root -g clevervet-monitor-write -m 2770 /var/log/clevervet-monitor/backend
   sudo setfacl -m g:clevervet-monitor-read:r-x,m::rwx /var/log/clevervet-monitor/backend
   sudo setfacl -d -m u::rwx,g::rwx,g:clevervet-monitor-read:r--,m::rwx,o::--- /var/log/clevervet-monitor/backend
   sudo install -d -o caddy -g clevervet-monitor-read -m 2750 /var/log/clevervet-monitor/caddy
   sudo getfacl /var/log/clevervet-monitor/backend /var/log/clevervet-monitor/caddy
   ```

   Не давать админке membership в write-группе. Setgid+ACL дают writer-группе запись после изменения UID DynamicUser; read-группе только read/traverse. Caddy файл 0640, Caddy owner и наследуемая read-группа. Проверить права реальных *ротированных* файлов. Если ACL не поддерживаются/не наследуются, остановиться и согласовать альтернативу; не выставлять world-readable и не давать доступ к private StateDirectory.

3. Создать **новый** 32-байтовый ключ на Orange, например:
   ```sh
   sudo sh -c 'umask 077; set -C; openssl rand 32 > /etc/clevervet-photo/photo-monitor-key'
   sudo test -f /etc/clevervet-photo/photo-monitor-key
   sudo stat -c '%a %s %U:%G' /etc/clevervet-photo/photo-monitor-key
   ```
   Не перезаписывать существующий ключ. Проверить 0600, 32 байта, root:root, не выводить содержимое. Не изменять действующий photo-session-key. Сохранить уже действующие unit/drop-in/Caddy/текущую цель release symlink.
4. На отдельной исходной копии применить `git apply --check backend-monitor.patch`, затем `git apply backend-monitor.patch`. Сборка `npm ci`, `npm test` (не трогать lockfile). Если тесты падают — остановиться, не публиковать. Встроить подготовленный release так же, как доработки текущего backend. Дополнительный systemd drop-in (не менять имеющиеся ProtectSystem, UMask, NoNewPrivileges, DynamicUser):

   ```ini
   [Service]
   SupplementaryGroups=clevervet-monitor-write
   ReadWritePaths=/var/log/clevervet-monitor/backend
   LoadCredential=photo-monitor-key:/etc/clevervet-photo/photo-monitor-key
   Environment=PHOTO_MONITOR_FILE=/var/log/clevervet-monitor/backend/events.jsonl
   ```

   Админка отдельно, только `SupplementaryGroups=clevervet-monitor-read`; корневая FS read-only, никаких ACL/permissions для `sessions.aead`, /etc/clevervet-photo и ключей. Выполнить локальный health и синтетические API проверки, сверить `401`, CORS разрешённых origin и отсутствие access регрессий. Проверить вывод в лог против синтетического маркера и возможность прочесть файлы только соответствующими идентичностями.
5. Интегрировать фрагмент Caddy в копию **существующего** Caddyfile. В блоке reverse_proxy именно нашего backend добавить overwrite `header_up X-CleverVet-Monitor-IP {http.request.remote.host}`. Никаких новых trusted_proxies/chains. Import access snippet **только один раз**, на двух перечисленных hostname; не помещать его в install/общий catch-all. Route labels optional; если `log_append` недоступен, убрать только labels и честно отображать unknown. Если установленный Caddy не знает `roll_interval`, не обновлять весь Caddy лишь ради него: на его версии проверять размерную ротацию/TTL и отдельно согласовать обслуживание низконагруженных логов. Не отключать обязательные фильтры.
6. Caddy `adapt` и `validate` на точной текущей версии; запустить **локальный синтетический** `python3 test-caddy-monitor.py "$(command -v caddy)"` (тестовый HTTP, не меняет production Caddy). Обязательные проверки: две формы hostname app/backend отражаются в одном безопасном access файле, запрос install не появляется, заголовок IP не подменяется внешним клиентом, URL/query/Authorization/custom token/headers/response headers/response body не попадают в журнал, unknown paths получают только категорию unknown. Реальные patient identifiers/tokens для проверки запрещены. На рабочем host проверить права текущего и первого ротированного файла при малом синтетическом потоке; не запускать нагрузочное тестирование общего internet-канала без отдельного поручения.
7. Только после локального тестирования и **отдельного согласования изменения** опубликовать админку. Существующий backend должен остаться функционален по старому адресу, никакого проксирования запросов оригинального CleverVet и нового наблюдения их сетевых данных.

**Rollback:** убрать только мониторинговый Caddy import/labels и header overwrite из копии текущего конфига, валидировать, reload; вернуть прежнюю ссылку backend release и удалить мониторинговый drop-in с daemon-reload/restart (не трогать сессии, существующий шифровальный ключ, нормы доступа и DNS). Остановить админку; безопасные логи и ключ хранить закрытыми до решения владельца о сроке хранения. Никакого уничтожения файлов автоматически в процессе отката.

## Проверено
- 56/56 backend tests (51 существующий + 5 новых); синтетические JWT/профили/фото/метки, no-op DELETE, идемпотентность, redaction, доверенный IP, I/O failure, queue, rotation, stale eviction и symlink. npm test выполнялся с копией ранее загруженных точных зависимостей: SHA256 package-lock совпал; свежий npm ci в облаке не прошёл из-за недоступного домашнего npm cache, на Orange повторить npm ci.
- Stock Caddy v2.11.8 (официальный архив linux/amd64, SHA512 проверен): локальная валидация + реальное loopback HTTP; Caddy оба точных hostname, 3 access записи, install не логируется; в журнале нет тестового маркера в URL, headers/cookies или ответе, IP overwrite и фиксированные labels работают.
- Не проверены реальный текущий Caddy на Armbian, ACL и file rotation под DynamicUser, собственно production и 2 физических iPhone. Реальный трафик не трогали. Ни одного запроса к оригинальному CleverVet или S3 не отправляли.
