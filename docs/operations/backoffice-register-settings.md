# Справочники кассы (этап 4 «Касса и зал»)

Решение владельца 04.12: первым шагом этапа «Касса и зал» делаем справочники кассы, которые
администратор меняет в бэк-офисе и которые сами приходят на кассу, как в iiko.

Контракт: `packages/contracts/src/register-settings.ts`. Доставка повторяет план станций
(cloud 070, edge 024): облако хранит неизменяемые версии, сервер точки забирает новую версию,
применяет или отклоняет её и отвечает квитанцией. Публикация в облаке никогда не выдаётся за
применённую на точке.

## Что входит в версию

- **Типы оплат**: восемь способов раздела 00 (наличные, Kaspi терминал, Kaspi вручную, ChocoFood,
  Яндекс, Glovo, питание персонала, маркетинг). Для каждого: включён, название на кассе, нужен ли
  фискальный чек (`manual_webkassa` / `not_required`), порядок. Новые виды оплат (Wolt, FreedomSR,
  «без выручки») будут отдельным изменением контракта.
- **Причины удаления и возврата**: шесть встроенных (их можно переименовать и скрыть, но не удалить)
  и свои. У каждой признак «со списанием»: возврат с такой причиной по заказу, который кухня уже
  начала, попадает в ночной акт списания на счёт 5.07 «Удаление блюд со списанием». «Без
  списания» не списывается. Отмена до начала готовки (void) не списывается никогда.
- **Внесения и изъятия**: свои типы с направлением (внесение / изъятие) и статьёй ДДС (текст).
  Начальные типы как в iiko: Внесение (in), Подотчёт (out), Инкассация (out), Аванс поставщику
  (out).

## Облако (cloud 092)

- Таблицы по образцу 070: `bo_register_settings` (неизменяемые версии: id, branch_id,
  organization_id, version, schema_version, payload, checksum, actor, created_at),
  `bo_register_settings_deliveries`, `bo_register_settings_receipts`.
- Чтение `ops/register-settings`: текущая версия (или стартовый набор, если версий нет) и
  состояние доставки: опубликовано → получено точкой → применено / отклонено с причиной.
- Команда `register_settings_publish` с полным набором (payment_types, removal_reasons,
  cash_types): проверка по контракту, такой же набор как последняя версия = ничего не меняется,
  иначе новая версия. Право `register.settings` (управляющий). Запись в аудит.
- Транспорт для точки: `POST internal/v1/edge/register-settings/pull` и `/receipt`, только
  через туннель устройства; 404, пока не включены `BACKOFFICE_ENABLED` и
  `BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED`.
- `cloud_pos_refunds.reason_code` (073) принимает коды по маске `^[a-z][a-z0-9_]{1,47}$`.
- Ночной акт (`store-sales-acts.ts`): авто-акт `dish_removal` берёт только возвраты, чья причина
  в последней применённой точкой версии отмечена «со списанием». Пока версий нет, все причины
  считаются «со списанием» (как сейчас).
- Инструмент владельца `infra/staging/register-settings-owner.mjs`: `inspect-092`, `deploy-092`,
  `grants write`.

## Сервер точки (edge 031) и касса

Миграция `db/edge/migrations/031_edge_register_settings.sql` (аддитивная):

- `register_settings_snapshots` (каждая применённая версия как пришла, неизменяемая, контрольная
  сумма SHA-256 канонического JSON), `register_settings_active` (одна строка на точку, заменяется
  только более новой версией, удалить нельзя), `register_settings_receipts` (одна квитанция на
  версию: `applied` или `rejected` с причиной `SCHEMA_UNSUPPORTED`, `INVALID_SETTINGS`,
  `VERSION_NOT_NEWER`, `NO_ENABLED_PAYMENT`; `reported_at` ставится один раз).
- `pos_refunds.reason_code`: вместо шести встроенных кодов - маска `^[a-z][a-z0-9_]{1,47}$`.
- `local_cash_movements.type_code` (необязательный, та же маска). Внесения без типа остаются
  `NULL`.

Применение (`packages/menu-sync/src/register-settings.ts`, `syncRegisterSettingsOnce`), как план
станций 024:

- Воркер `pickchick_menu_sync` берёт версию через `POST internal/v1/edge/register-settings/pull`
  и отвечает `POST internal/v1/edge/register-settings/receipt`. 404 облака = `unavailable`
  (флаг доставки выключен), повтор через минуту.
- Одна транзакция: проверка схемы и контракта, версия новее активной, затем для каждого способа
  оплаты, у которого меняется `enabled` или `fiscal_policy`, строка аудита
  `pos_sales_setting_changes` (actor `operator`, `staff_id` пустой, причина «Бэк-офис: справочники
  кассы vN»; этого требует guard 026), затем `pos_payment_methods`. Снимок, активная версия и
  квитанция пишутся в той же транзакции. Отклонённая версия пишет только квитанцию и ничего не
  меняет. Если режим продаж `pos_sale`, а версия не оставляет ни одного включённого способа,
  версия отклоняется `NO_ENABLED_PAYMENT`.
- Повторная доставка той же версии отвечает сохранённой квитанцией; квитанция, которую облако не
  приняло, отправляется снова на следующем шаге.

Переключатель воркера: `EDGE_REGISTER_SETTINGS_SYNC_MODE`.

- Windows-служба (`infra/windows/native-menu-sync-worker.mjs`): `auto` (по умолчанию), `off`,
  `apply`. В `auto` шаг идёт после плана станций и до прав 031 отвечает `grants_missing` /
  `schema_missing`, в облако не ходит. Нужен `EDGE_MENU_SYNC_MODE` не `off`.
- Локальный воркер `scripts/menu-worker.mjs`: `off` (по умолчанию) или `apply`.
- Журнал: события `register_settings_sync` (`applied`, `rejected`, `reported`, `idle`,
  `unavailable`, `grants_missing`, `schema_missing`) и `register_settings_sync_failed` (только
  код ошибки, без токенов).

Права (без `GRANT` в SQL, как 024):

- Воркер: `registerSettingsWorkerGrants` в `infra/windows/menu-sync-worker-grants.mjs` -
  `register_settings_snapshots` SELECT, INSERT; `register_settings_active` SELECT, INSERT,
  UPDATE (settings_id, version, activated_at); `register_settings_receipts` SELECT, INSERT, UPDATE
  (reported_at); `pos_payment_methods` SELECT, UPDATE (enabled, fiscal_policy);
  `pos_sales_setting_changes` SELECT, INSERT. `assertMenuSyncPrivileges({ registerSettings })`
  сверяет ровно этот набор.
- Runtime сервера точки: SELECT на `register_settings_active` и `register_settings_snapshots`
  (`infra/windows/register-settings-grants.mjs`, применяет `edge-runtime-grants.mjs`, когда 031
  есть в журнале миграций). Без права или таблиц runtime работает как до 031: `register_settings`
  = `null`, встроенные причины.

API кассы (`packages/local-orders`):

- `GET pos/config` - последний ключ `register_settings` (`PosRegisterSettingsSchema`: названия
  всех восьми способов, порядок, активные причины, активные типы внесений) или `null`, пока версии
  нет.
- Отмена и возврат: `reason_code` должен быть активной причиной применённой версии (без версии -
  шесть встроенных). Иначе 409 `REASON_UNKNOWN` «Эта причина больше не действует - выберите
  другую».
- `POST cash-shifts/{id}/movements` принимает необязательный `type_code`: активный тип того же
  направления, иначе 409 `CASH_TYPE_UNKNOWN`. В ответе у такого движения `type_code` и
  `type_name`. Без `type_code` всё как раньше.

Касса (`apps/pos`, журнал `apps/pos-desktop/journal.mjs`):

- Плитки оплаты: порядок и названия из версии (заглавными, как сейчас), «Смешанная» стоит после
  последнего способа, который она смешивает. Названия также в смешанной оплате, на экране
  «Оплачено» и в карточке заказа.
- Отмена и возврат: список причин из версии; в истории возвратов - название причины (скрытая
  или старая причина показывается встроенным названием или кодом). Ответ `REASON_UNKNOWN`
  закрывает команду и перечитывает `pos/config`.
- Внесение/изъятие: кнопки - активные типы этого направления и поле «Комментарий
  (необязательно)»; без типов этого направления - прежние кнопки (Размен, Пополнение, Инкассация,
  Выдача размена) без `type_code`. Ответ `CASH_TYPE_UNKNOWN` закрывает команду и перечитывает
  `pos/config`. В журнале смены типовое движение показывается названием типа.
- Неисправный `register_settings` касса считает отсутствующим (работает как сейчас) и не
  отказывается от конфигурации.
- Печатные чеки и пречеки пока используют встроенные названия способов оплаты.

Как проверить на точке (после установки 031 и прав):

1. `SELECT name FROM edge_schema_migrations ORDER BY name DESC LIMIT 1` (или журнал установщика)
   показывает 031; `pickchick_menu_sync` проходит `assertMenuSyncPrivileges` с
   `registerSettings: true`.
2. До первой публикации: `GET pos/config` заканчивается `"register_settings":null`, касса
   выглядит как раньше; в журнале воркера `register_settings_sync ... unavailable` (флаг
   выключен).
3. После публикации из бэк-офиса: строка в `register_settings_receipts` (`applied`,
   `reported_at` заполнен), `register_settings_active.version` = N, в
   `pos_sales_setting_changes` по строке на каждый изменённый способ с причиной «Бэк-офис:
   справочники кассы vN», `pos_payment_methods` совпадает с версией. В облаке - «применено».
4. На кассе: плитки в порядке и с названиями из бэк-офиса; в отмене - причины версии; внесение с
   типом - строка `local_cash_movements` с `type_code`; отмена со своей причиной -
   `pos_refunds.reason_code` с её кодом.
5. Скрыть причину в бэк-офисе, опубликовать: касса, открытая на старом списке, получает «Эта
   причина больше не действует» и показывает новый список.

Касса: изменения в `apps/pos` и `apps/pos-desktop/journal.mjs` требуют новой сборки POS (поднять
версию POS desktop при выпуске; в этой ветке версия не менялась). Старая сборка кассы с
`register_settings` работает (лишний ключ не мешает), но показывает встроенные названия и
причины; если в версии скрыта встроенная причина, старая касса получит `REASON_UNKNOWN`
(неизвестный ей код ошибки, общий текст отказа). Поэтому новую сборку кассы ставить до первой
публикации версии со скрытыми причинами.

Windows (в этой ветке):

- резервная копия знает схему 031: строка 031 в `native-edge-backup-ledger.json`, `schema031` в
  `edge-backup-lib.mjs` и `backup-native-service.mjs`; закрепления заново сцеплены в
  `install-edge-backup.ps1` и операторах `update-runtime-*.ps1` (как при 028-030);
- `cashier-report-function-grants.mjs` принимает проверенный 031 (только триггерные функции, план
  как у 028);
- чистая установка точки (`point-server-install-db.mjs`, `install-point-server.ps1`) ставит схему
  031 с правами воркера и runtime на справочники;
- `register-settings-grants.mjs` входит в пакет runtime и закреплён в
  `update-runtime-stage2-1024.ps1` рядом с `menu-sync-worker-grants.mjs`.

Не сделано (отдельный шаг выпуска на действующую точку): охраняемый шаг `upgrade-db` 030 -> 031
(миграция по точным байтам, `registerSettingsWorkerGrants` для существующей роли
`pickchick_menu_sync`, право чтения runtime) и оператор `update-runtime-head-031.ps1`.
`update-runtime-head-030.ps1` эту сборку не поставит (ждёт ровно схему 030).

## Порядок выпуска

1. Облако: 092, права, API и кабинет. Флаг доставки выключен.
2. Сервер точки и касса: проверка на тестовом моноблоке через RC, затем точка.
3. Включить флаг доставки, опубликовать первую версию из бэк-офиса, проверить квитанцию.
