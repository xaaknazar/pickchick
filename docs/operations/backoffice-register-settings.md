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

Сделано (ветка `agent/reg-cloud`): миграция `db/cloud/migrations/092_cloud_backoffice_register_settings.sql`,
модуль `packages/backoffice-core/src/register-settings.ts`, транспорт
`services/api/src/register-settings-controller.ts`, инструмент владельца
`infra/staging/register-settings-owner.mjs`, права `infra/staging/register-settings-grants.mjs`.

### Таблицы 092

- `bo_register_settings` — неизменяемые версии точки (триггер `commerce_immutable`): id, branch_id,
  organization_id, version (растёт, уникальна на точке), schema_version=1, payload (весь
  `RegisterSettingsSchema`; CHECK: settings_id/branch_id/version/schema_version совпадают с
  колонками, ровно 8 типов оплат, 1-50 причин, до 50 типов внесений), checksum (SHA-256
  канонического JSON, как у плана станций), actor_id, created_at.
- `bo_register_settings_deliveries` — выдача версии точке (первая и последняя, счётчик; только
  вперёд). Выдача не означает применение.
- `bo_register_settings_receipts` — квитанция точки, одна на версию (applied / rejected + причина
  `^[A-Z][A-Z_]{0,63}$`), неизменяемая.
- `bo_register_settings_edge_state` — что точка сообщила при последнем pull (активная версия).
  Только наблюдение; новая версия выделяется выше активной версии точки (точка из бэкапа).
- `cloud_pos_refunds.reason_code` (073): старый CHECK со списком шести кодов найден по
  определению (CHECK этой таблицы только на reason_code со встроенными кодами, ровно один) и
  заменён на `cloud_pos_refunds_reason_code_mask_check` (`^[a-z][a-z0-9_]{1,47}$`). Приём продаж
  (`pos-order-sync` sales-model) принимает ту же маску.

### Чтение для кабинета

`GET /v1/admin/backoffice/branches/{branchId}/ops/nomenclature?register=settings` (через кабинет —
`operations/branches/{branchId}/ops/nomenclature?register=settings`; другие ключи запроса —
`INVALID_REQUEST`). Читает любая роль (без finance.read). Раздел кабинета (чтение, команда,
`capabilities.register_settings`) есть при `BACKOFFICE_CALCULATOR_ENABLED=true` (семейство
представления номенклатуры, как склады мест приготовления) или
`BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED=true`; при обоих выключенных ответ прежний
(чтение — как у номенклатуры, команда — неизвестная, ключа нет). Без 092 или без прав чтения —
`409 NOT_READY`.

```json
{
  "version": 3,                     // null, пока версий нет
  "settings_id": "uuid",            // null вместе с version
  "published_at": "2026-12-04T…Z",  // null вместе с version
  "starter": false,                 // true: версий нет, payload = стартовый набор
  "payload": {
    "payment_types":   [{ "code", "name", "enabled", "fiscal_policy", "sort" }],   // всегда 8
    "removal_reasons": [{ "code", "name", "writeoff", "active", "sort" }],
    "cash_types":      [{ "code", "name", "direction", "account", "active", "sort" }]
  },
  "delivery": {
    "state": "none | published | delivered | applied | rejected",
    "reason": null,                 // код отказа точки при rejected
    "delivered_at": null,           // первая выдача новейшей версии точке
    "recorded_at": null,            // время квитанции по новейшей версии
    "applied_version": null         // новейшая версия, которую точка применила
  },
  "delivery_enabled": false,        // BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED
  "can_edit": true                  // право register.settings и права записи 092
}
```

`state` относится к новейшей версии: `none` — версий нет; `published` — версия есть, точка её ещё
не забирала (в том числе пока выключен флаг доставки); `delivered` — выдана, квитанции нет;
`applied` / `rejected` — ответ точки. `applied_version` остаётся прежним, если новую версию точка
отклонила.

Стартовый набор: 8 способов оплаты выключены (Наличные, Kaspi терминал, Kaspi вручную — чек
`manual_webkassa`; ChocoFood, Яндекс Еда, Glovo, Питание персонала, Маркетинг — `not_required`);
6 встроенных причин (Гость передумал, Неверный заказ, Качество блюда, Агрегатор отменил, Ошибка
кассира, Другое) «со списанием» и активны; типы внесений `deposit` Внесение (in), `imprest`
Подотчёт (out), `collection` Инкассация (out), `supplier_advance` Аванс поставщику (out), статья
`null`. Порядок `sort` = 0, 10, 20, …

### Команда `register_settings_publish`

`POST /v1/admin/backoffice/branches/{branchId}/commands` тем же конвертом:

```json
{ "request_id": "uuid", "reason": "3-500 символов",
  "command": { "type": "register_settings_publish",
               "payment_types": [...], "removal_reasons": [...], "cash_types": [...] } }
```

- Право `register.settings` (управляющий; в `permissions[]` при `BACKOFFICE_ROLES_ENABLED`, пока у
  роли API есть права записи 092). Команда есть при тех же флагах, что и раздел; без 092 или
  прав `write` — `409 NOT_READY`.
- Сервер заполняет `schema_version`, `settings_id`, `branch_id`, `version`, `published_at`,
  `checksum`; проверяет набор контрактом; сортирует списки по `sort`, затем `code`.
- Ответ: `{ "version": 1, "settings_id": "uuid", "changed": true }`. Тот же набор, что в новейшей
  версии (если точка её не отклонила и не потеряла) — `changed: false`, версия не создаётся.
- Отказы (`400 INVALID_REQUEST`, `error.code` и `error.path`):
  `REGISTER_SETTINGS_INVALID` (путь первого неверного поля, например `payment_types.2.name`, или
  список при повторе кода / не 8 способах), `REGISTER_REASON_BUILTIN_MISSING`
  (`removal_reasons`), `REGISTER_NO_ACTIVE_REASON` (`removal_reasons`); без права —
  `403 FORBIDDEN` (`ROLE_FORBIDDEN` у назначенной роли).
- Журнал: действие `register_settings_publish`, «до» — `{version, payment_types, removal_reasons,
cash_types}` прежней версии или `null`, «после» — ответ команды, сущность — settings_id.
- `GET branches/{id}` — `capabilities.register_settings: true` при флаге раздела, пока 092
  читается ролью API.

### Транспорт точки

`POST /internal/v1/edge/register-settings/pull` (`RegisterSettingsPullRequestSchema`
`{active: {settings_id, version} | null}` → `{delivery: {settings, checksum} | null}`) и
`POST /internal/v1/edge/register-settings/receipt` (`RegisterSettingsReceiptSchema` →
`{settings_id, recorded: true}`). Заголовки устройства как у планов станций (`Authorization:
Bearer <token>`, `X-Device-Id`), только через туннель; публичный шлюз их не ведёт. 404, пока не
включены `BACKOFFICE_ENABLED` и `BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED`; с включённым
флагом API не поднимается без 092 и прав `write`. Pull выдаёт только новейшую версию без
квитанции; квитанция сверяет версию и контрольную сумму, повтор — тот же ответ, другой вердикт — 409.

### Ночной акт

`realization.ts` (и авто-акт `dish_removal` в `store-sales-acts.ts`): заказ, отменённый после
начала готовки, списывается, только если хотя бы одна его причина void/возврата отмечена «со
списанием» в новейшей версии, которую точка ПРИМЕНИЛА. Без применённой версии, без строки
причины (заказ приложения, void без строки) или с причиной, которой нет в версии, — списывается,
как раньше. Отмена до начала готовки не списывается никогда.

### Выпуск

1. Владелец: `node infra/staging/register-settings-owner.mjs inspect-092`, затем `deploy-092`
   (ledger побайтно, 073 применена, до 092 нет других ожидающих кроме 078/083; права после
   деплоя — `off`).
2. `node infra/staging/register-settings-owner.mjs grants on` (кабинет читает, ночной акт видит
   версии) или сразу `grants write` (публикация и транспорт).
3. Выкатить API с этой веткой (флаг доставки выключен). При включённом калькуляторе в кабинете
   появляется раздел; версии ждут точку в состоянии `published`.
4. После сервера точки 031 и кассы: `BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED=true` (нужны
   права `write`; переменную нужно добавить в `environment` сервиса api установленного compose,
   как флаги калькулятора), опубликовать версию, проверить квитанцию (`delivery.state =
applied`).
5. Откат: флаг `false` (маршруты 404), `grants off`; таблицы 092 остаются, CHECK 073 остаётся
   расширенным.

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
- Нефискальный чек заказа, слип отмены или возврата и X/Z-отчёт печатают способы оплаты теми же
  названиями, что на экране (из версии; без версии - встроенные). Фискальный чек печатается так,
  как его оформила Webkassa.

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

- действующая точка на схеме 030: охраняемый шаг `register-settings-upgrade-db.mjs` (030 -> 031) и
  оператор `update-runtime-head-031.ps1`, порядок - ниже. `update-runtime-head-030.ps1` эту сборку
  не поставит (ждёт ровно схему 030).

## Действующая точка: 030 -> 031

Все команды на сервере точки, в PowerShell администратора (x64 Windows PowerShell 5.1), из папки
`infra\windows` распакованного набора точного коммита кандидата: операторы читают рядом с собой
закреплённые по SHA-256 помощники и журнал. Архив рантайма собирает
`scripts/build-windows-edge-runtime.py`; в нём есть `infra/windows/register-settings-upgrade-db.mjs`,
`register-settings-grants.mjs`, `menu-sync-worker-grants.mjs` и `native-edge-backup-ledger.json`.
Пароли, identity и токены в чат не попадают; файлы окружения не открывать и не печатать.

Предусловие: рантайм схемы 030, поставленный `update-runtime-head-030.ps1` (каталог
`EdgeTools\runtime-head-030-<7 знаков>` с `completed.json`) или чистой установкой точки на схеме
030 (`install-point-server.ps1` и `install-point-services.ps1`: каталог
`EdgeTools\point-install-<7 знаков>` с `completed.json` (`schema` 30), `services.json` и
`original-0.xml`; [point-server-install.md](point-server-install.md), «Раскладка»). Для коммита
`-PredecessorCommit` должна быть ровно одна из этих записей. Служба `PickChickMenuSyncWorker` с
ролью `pickchick_menu_sync` и планами станций (024). В файле окружения воркера меню
`EDGE_REGISTER_SETTINGS_SYNC_MODE` нет (значит `auto`) или ровно `EDGE_REGISTER_SETTINGS_SYNC_MODE=auto`;
ни оператор, ни инструмент окружение не меняют. Облако: 092 и права уже стоят, флаг доставки
`BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED` выключен (транспорт отвечает 404).

1. **Копия первой.** Инструмент копий этого выпуска (он знает 001-031):
   `.\install-edge-backup.ps1 -Mode Install -BranchId <uuid точки> -Destination '<место копий>' -AllowSameDisk`.
   Дождаться свежей проверенной копии `schema030` (`-Mode Inspect`: `health.state = ok`,
   `health.schema = schema030`).
2. Отключить задачу копий на время окна и остановить: `PickChickPosSync`,
   `PickChickFulfillmentWorker`, `PickChickMenuSyncWorker`, `PickChickDeviceAccessWorker`,
   `PickChickKitchenLink`, `PickChickKitchenLAN`, `PickChickEdge`, затем `PickChickSyncTunnel`.
   `PickChickPostgres` и `PickChickFulfillmentTunnel` продолжают работать. Кассы и кухня с этого
   момента не работают: окно - вне часов работы точки.
3. **Схема 031 и права.** Тем же `node.exe`, что у службы сервера точки, с файлом окружения
   владельца базы. `<toolsRoot>` - папка с `package.json` модуля `pg` (на тестовой кассе
   `C:\ProgramData\PickChick\EdgeTools\edge-0186902`), `<appRoot>` - распакованный рантайм кандидата:

   ```powershell
   & '<node.exe службы>' --env-file='<owner.env>' '<appRoot>\infra\windows\register-settings-upgrade-db.mjs' inspect '<toolsRoot>' '<appRoot>' <uuid точки>
   & '<node.exe службы>' --env-file='<owner.env>' '<appRoot>\infra\windows\register-settings-upgrade-db.mjs' apply '<toolsRoot>' '<appRoot>' <uuid точки>
   ```

   `inspect` ничего не меняет: `"migrations":30,"applied":false,"alreadyInstalled":false,
"settingsVersions":0`. `apply` - одна транзакция: точные байты 031 (SHA-256 `966e7fb5…`) и
   строка журнала, права воркера `registerSettingsWorkerGrants` для `pickchick_menu_sync`
   (справочники, `pos_payment_methods` SELECT и UPDATE (enabled, fiscal_policy),
   `pos_sales_setting_changes` SELECT, INSERT) и SELECT роли `pickchick_edge_runtime` на
   `register_settings_active` и `register_settings_snapshots`. Инструмент доказывает, что строки
   всех таблиц не изменились, что права на остальные отношения остались прежними, что новые таблицы
   видят только воркер и runtime, и что у воркера ровно проверенный набор
   (`assertMenuSyncPrivileges` с `registerSettings`). Ответ `"migrations":31,"applied":true`.
   Повтор на 031 с ровно этими правами - проверка без изменений (`"alreadyInstalled":true`).
   Отказы ничего не меняют: «Edge services must be stopped» (остановить шаг 2 полностью, задачу
   копий тоже), «Expected unchanged schema030 and only reviewed migration031» (на точке не та
   схема - не продолжать), «Expected the reviewed migration031 and its ledger» (не тот архив),
   «Register settings rights already present before 031» или «Register settings rights differ;
   inspect» (чужие права - разбираться, не продолжать).

4. Повторный `install-edge-backup.ps1 -Mode Install …` с теми же параметрами: копия и
   `health.schema = schema031`. Затем снова отключить задачу до конца окна.
5. **Рантайм.** Оператор, сначала без `-Apply` (`VERIFIED: …`), затем с `-Apply` (`READY: …`):

   ```powershell
   .\update-runtime-head-031.ps1 -SourceCommit <sha кандидата> -RuntimeArchive <архив> `
     -RuntimeSha256 <sha256 архива> -CiProof <CI кандидата> -BranchId <uuid точки> `
     -PredecessorCommit <sha установленного рантайма 030> -AllowSameDiskBackup
   ```

   Он проверяет: архив (ровно 31 миграция подряд, 001-030 по байтам равны установленным, журнал
   равен первым 31 строкам закреплённого `native-edge-backup-ledger.json`: 030 - `fa68919a…`,
   031 - `966e7fb5…`), CI точного коммита, запись предшественника схемы 030 (`head-030` или чистая установка), базу ровно
   001-031, кластер и точку, XML пяти служб (каждый - ровно результат `head-030` из его
   `original-<i>.xml`; после чистой установки - привязка к её рантайму, XML службы Edge равен её
   `original-0.xml`), `EDGE_REGISTER_SETTINGS_SYNC_MODE` воркера меню (нет или `auto` в его
   файле окружения, нет в XML службы и в окружении машины), остановленные службы, свежую копию
   `schema031`, закрепления помощников. Сам запускает `PickChickEdge`, `PickChickKitchenLink` (если служба есть; чистая установка её не ставит),
   три воркера и последним `PickChickPosSync`; состояние - `EdgeTools\runtime-head-031-<7 знаков>`.

6. Запустить `PickChickKitchenLAN` и `PickChickSyncTunnel`, включить задачу копий.
7. Проверка: `http://127.0.0.1:<порт edge>/health/ready` готов; `GET pos/config` с кассы
   заканчивается `"register_settings":null`, касса выглядит как раньше; в журнале воркера меню
   `register_settings_sync` с `unavailable` раз в минуту (облако отвечает 404, флаг выключен) -
   не `grants_missing` и не `schema_missing`; кухня и табло работают.

Синхронизация начинается сама: когда в облаке включат флаг доставки и опубликуют версию, воркер в
`auto` заберёт её на следующем шаге.

| Что                      | Как                                                                                                                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Шаг 3 отказал            | ничего не изменено: запустить службы шага 2, включить задачу копий                                                                                                                                                                                      |
| Шаг 5 отказал до запуска | привязки XML прежние, службы остановлены. База уже 031, прежний рантайм новые таблицы не читает и на 031 работает: запустить службы шага 2, включить копии. Повторить шаг 5 с исправленным кандидатом (каталог `runtime-head-031-<7 знаков>` сохранить) |
| Рантайм после запуска    | прежние бинарники автоматически не возвращаются, разбираться вперёд. Аварийно: остановить службы шага 2, вернуть XML из `EdgeTools\runtime-head-031-<7 знаков>\original-<i>.xml`, запустить                                                             |
| Остановить синхронизацию | облако: флаг доставки `false` (404, воркер в `auto` простаивает). На точке - `EDGE_REGISTER_SETTINGS_SYNC_MODE=off` в файле воркера меню и перезапуск службы (следующий оператор такой файл не примет, пока не вернут `auto`)                           |
| База                     | 031 только добавляет таблицы, права и расширяет CHECK. Возврат к 030 - восстановление копии `schema030` шага 1 по [edge-backup.md](../../infra/windows/edge-backup.md); все изменения после копии теряются                                              |

## Порядок выпуска

1. Облако: 092, права, API и кабинет. Флаг доставки выключен.
2. Сервер точки и касса: проверка на тестовом моноблоке через RC, затем точка.
3. Включить флаг доставки, опубликовать первую версию из бэк-офиса, проверить квитанцию.

## Кабинет: раздел «Справочники кассы»

- Пункт меню «Справочники кассы» стоит сразу после «Касса» (без «Касса» - после «Заказы»), только
  пока `GET branches/:id` сообщает `capabilities.register_settings`. Ссылка `#register`.
- Чтение: `GET .../ops/nomenclature?register=settings` (другой ключ рядом не пропускают ни кабинет,
  ни прокси оператора `apps/backoffice/server.mjs`). Ответ: `version`, `settings_id`,
  `published_at`, `starter`, `payload` (`payment_types`, `removal_reasons`, `cash_types`),
  `delivery` (`state` none/published/delivered/applied/rejected, `reason`, `delivered_at`,
  `recorded_at`, `applied_version`), `can_edit`.
- Три вкладки: «Типы оплат» (включён, название на кассе, фискальный чек нужен/не нужен, порядок),
  «Причины удаления» (название, «Со списанием», «Показывать на кассе», порядок, своя причина) и
  «Внесения и изъятия» (название, внесение/изъятие, статья ДДС, действует, порядок, свой тип).
  Встроенные шесть причин только переименовываются и скрываются. Свою причину или тип можно
  удалить, пока их нет в отправленной версии, потом - только скрыть.
- Код новой строки делается из названия транслитерацией (`Пролил гость` -> `prolil_gost`,
  `^[a-z][a-z0-9_]{1,47}$`, при совпадении `_2`, `_3`), после отправки не меняется.
- Одна кнопка «Сохранить и отправить на кассу» - команда `register_settings_publish` со всем
  набором, порядок как `sort` 0, 1, 2…; право `register.settings`. Кнопка недоступна без
  изменений (стартовый набор можно отправить как есть), при ошибках проверки и без `can_edit`
  (тогда раздел только для просмотра). Проверки в кабинете повторяют контракт: названия 1-60
  знаков, статья ДДС до 100, хотя бы одна показанная причина, уникальные коды, не больше 50
  строк; одинаковые названия в одном списке тоже не пропускаются. Если не включена ни одна
  оплата - только предупреждение.
- Строка состояния: «Ещё не отправлялось на кассу: ниже стартовый набор, как в iiko.», «Версия N:
  отправлена - ждём сервер точки», «получена точкой в ЧЧ:ММ», «применена на кассе в ЧЧ:ММ»,
  «точка отклонила: …» (NO_ENABLED_PAYMENT, VERSION_NOT_NEWER, SCHEMA_UNSUPPORTED, INVALID_SETTINGS
  словами). Состояние перечитывается раз в 30 секунд, пока раздел открыт, и по «Обновить».
- Код: `apps/backoffice/src/register-settings-model.ts`, `register-settings.ts`; проверки
  `tests/backoffice/register-settings-ui.test.mjs`, `register-settings-browser.test.mjs`
  (Chromium 1440 и 390 px, скриншоты в `.local/backoffice-register-settings/`).
