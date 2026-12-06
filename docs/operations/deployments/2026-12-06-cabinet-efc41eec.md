# Кабинет efc41eec: вход приглашённых пользователей (06.12.2026)

Коммит `efc41eeca939587c0b8e80fb9454514f4ad81b5f` = `d34bd779` + исправление проверки сессии в
`infra/backoffice-login/update.py` (и его тест, документация). Обновлён только контейнер кабинета
`pickchick-staff-login`: он получил `BACKOFFICE_USERS_ENABLED=true` и ключ сервиса пользователей
облака `BACKOFFICE_USERS_SERVICE_KEY`. С ними логины, которых нет в частном файле аккаунтов, кабинет
проверяет через справочник пользователей API (облако 100). Так входят приглашённые сотрудники.

Прежний выпуск: [6fa1bac0](https://github.com/xaaknazar/pickchick/blob/codex/cloud-6fa1bac0-1206/docs/operations/deployments/2026-12-06-cloud-6fa1bac0.md)
(100–102, API уже с флагом и ключом). Время UTC.

Владелец в треде 06.12 в 12:40:27 написал «да, обнови кабинет», после неудачной попытки в 13:14:36
«да, обнови кабинет снова». Решение координирующей сессии в 13:17: кандидат `efc41eec`, а не
`47282de9`. В `47282de9` есть интерфейс кабинета, которому нужен более новый API, а выпуск API не
согласован. Выполнил Claude через Remote Control на MacBook Pro владельца (SSH `pickchick-ops`,
`BatchMode`). Секреты, токены и значения окружения не выводились (только имена и true/false).
Материалы на сервере: `/opt/pickchick-staging/rehearsal/cabinet-efc41eec-1206` (`steps.log`).

API, база, миграции, шлюз, фид, воркеры, 078, точка и моноблоки не менялись. Никого не приглашали,
роли и настройки не меняли, частный файл аккаунтов кабинета только читался.

## Первая попытка из d34bd779 (12:41, откатилась сама)

`update.py --apply` из `d34bd779` остановился с `Session guard failed`: проверка требовала ответ
сессии без поля `invites`, а с ключом кабинет отвечает `invites:true`. `update.py` сам вернул прежний
контейнер (6fa1bac0, образ `sha256:02df5d62…196a`, healthy, без флага и ключа). Неполная папка выпуска
`backoffice-login/d34bd779…` осталась на сервере, её не трогали. Исправление проверки -
коммит `efc41eec`.

## CI

Foundation CI [47654076118](https://github.com/xaaknazar/pickchick/actions/runs/47654076118)
(`efc41eec`):

- попытка 1: задание «Foundation static checks and transaction invariants» отменено по
  `timeout-minutes: 90` в 14:47. Раннер был примерно вдвое медленнее (шаг PostgreSQL 67 мин вместо
  ~30), все шаги до отмены прошли. Из-за отмены упало сводное «Require every foundation suite»;
- попытка 2 (`gh run rerun --failed`): **success**, 11 из 11 заданий. `ci-proof.json` собран из этой
  попытки.

Запуск [47654162499](https://github.com/xaaknazar/pickchick/actions/runs/47654162499) на том же
коммите (от пуша этой ветки) упал на нестабильном мобильном тесте
`tests/mobile/browser_slide_to_pay.py` в задании «Foundation server account and Kaspi fixtures»;
в 47654076118 это задание прошло. Для выпуска не использовался.

Запасной кандидат `9e3fe8ec` (= `efc41eec` + только `timeout-minutes` 90 → 150 в `ci.yml`, ветка
`codex/cloud-9e3fe8ec-1206`) был собран на сервере
(`backoffice-login-incoming/9e3fe8ec…`, артефакт отличается только `portal-manifest.json`) и не
использовался: попытка 2 прошла раньше.

## Что сделано

| Время    | Шаг                                                                                | Результат                                                                                                                                                                                                |
| -------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 13:19    | Ветка `codex/cloud-efc41eec-1206` ровно на `efc41eec`; `prepare.py --sha efc41eec` | `portal.tar.gz` SHA-256 `6b5d03f3…496616e`, 223 файла; от `d34bd779` отличаются только `update.py` и его тест                                                                                            |
| 13:19    | Файл `secrets/backoffice-users-service-key`                                        | обычный файл, 600, владелец как у `backoffice-ceo.json`, 64 hex, совпадает с ключом API                                                                                                                  |
| 16:07:35 | `update.py` (проверка), ожидаемый кабинет 6fa1bac0                                 | `validated: true`                                                                                                                                                                                        |
| 16:07:35 | `update.py --apply`                                                                | exit 0, `healthy`, `assets_verified`, `private_backup_restore: passed`, `cloud_users_login: true`, `api_database_credentials_ingress_unchanged`, `existing_services_preserved`, соседей без изменений 16 |

Ключ передан через временный `--env-file`, удалённый сразу после создания контейнера.

## Окружение

- Кабинет `pickchick-staff-login`: `efc41eec`, образ
  `sha256:3bd808776c17dd8e9d8fded2f95c9dc177d36c0ddc090c7d586a179722de58ea`, healthy, рестартов 0,
  сети `deploy_default` и `pickchick-staging_ingress`.
- Окружение кабинета: `BACKOFFICE_API_PORT`, `BACKOFFICE_STAFF_FILE`, `BACKOFFICE_USERS_ENABLED=true`,
  `BACKOFFICE_USERS_SERVICE_KEY` (есть, совпадает с файлом ключа), `NODE_VERSION`, `PATH`, `YARN_VERSION`.
- API `6fa1bac0` и шлюз без изменений, healthy.

## Проверки (16:08)

- `https://pickchick.kz/backoffice/` 200; `/backoffice/auth/session`:
  `{"enabled":true,"authenticated":false,"invites":true}`.
- Анонимный API через шлюз и локально: 401.
- Вход несуществующего логина `synthetic-nobody` со случайным паролем через кабинет: 401
  `UNAUTHORIZED` из справочника API (не 500 и не «справочник недоступен»).
- Токен CEO: карточка точки 200 с `admin_users`; `admin/users` 200, пользователей 2, аккаунтов
  кабинета 0.
- Модули `admin-users.js`, `event-journal.js`, `branch-settings.js`: 200.
- Временных env-файлов в `/tmp` и `backoffice-login`: 0. Замок выпуска свободен, замков кабинета 0.

## Что ещё не работает

- Приглашений пока нет (аккаунтов кабинета 0): вход приглашённых проверен только отказом
  несуществующего логина. Первое приглашение делает владелец в разделе «Администрирование».
- Интерфейс кабинета из `47282de9` (нужен более новый API) не выпущен.

## Новая базовая линия

Кабинет `efc41eec` (образ `3bd80877…de58ea`) с входом приглашённых; API `6fa1bac0`.

## Откат

Контейнер `pickchick-staff-login-backup-efc41eeca939` - кабинет 6fa1bac0 (образ `02df5d62…196a`)
без флага и ключа: остановить текущий `pickchick-staff-login`, переименовать, запустить резервный под
именем `pickchick-staff-login`. База и API откатывать не нужно. Предыдущий резерв
`pickchick-staff-login-backup-6fa1bac0132f` (563e0cae) остаётся.
