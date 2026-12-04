# Видео на главном экране приложения из бэк-офиса

Запрос владельца 15.11.2026: видео над меню приложения (заставка) должно меняться из
бэк-офиса, без выпуска приложения. До этого видео было встроено в сборку
(`design/prototype/assets/mockup/hero.mp4`, 9,7 МБ).

## Как работает

- Бэк-офис, «Промо и баннеры», панель «Видео на главном экране приложения» (видна только при
  `capabilities.app_splash`). Управляющий выбирает MP4 до 25 МБ; браузер считает SHA-256 и
  отправляет файл частями по 256 КиБ (портал pickchick.kz принимает не больше 300 КБ за запрос).
  После всех частей сервер собирает видео, сверяет хеш и сигнатуру MP4 (`ftyp`).
- «Показывать» выбирает видео для всей организации, «Вернуть встроенное видео» возвращает
  встроенное. История выбора - `app_splash_settings` (только добавление, с причиной).
- `GET /v1/content/branches/:id` отдаёт `splash: {video, sha256, bytes}` или `null`.
- Приложение (версии после сборки 37) играет `API_URL + video` с кешированием на устройстве;
  пока видео не скачалось, без сети или при ошибке - встроенное видео.
- `GET /v1/media/app/<sha256>.mp4` - публичная выдача с HTTP Range (iOS иначе не играет MP4
  по сети), кеш на год, ETag = хеш.

## Компоненты

| Где                                            | Что                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `db/cloud/migrations/078_cloud_app_splash.sql` | `app_splash_videos`, `app_splash_uploads`, `app_splash_upload_parts`, `app_splash_settings` |
| `infra/staging/app-splash-grants.mjs`          | права API-роли на 078 при `BACKOFFICE_ENABLED` и `BACKOFFICE_APP_SPLASH_ENABLED`            |
| `infra/staging/app-splash-owner.mjs`           | доустановка пропущенной 078 поверх 079-091+ (`inspect-078`/`deploy-078`/`grants`)           |
| `packages/backoffice-core/src/splash.ts`       | загрузка частями, сборка, выбор, выдача с Range                                             |
| `services/api/src/app-splash-controller.ts`    | маршруты бэк-офиса и `/v1/media/app/*`                                                      |
| `apps/backoffice/server.mjs`                   | портал пропускает части (octet-stream, до 256 КиБ) и JSON-маршруты                          |
| `apps/backoffice/src/operations.ts`            | панель в «Промо и баннерах»                                                                 |
| `apps/mobile/src/components/Brand.tsx`         | видео из `splash` с откатом на встроенное                                                   |

## Установка (безопасная доустановка пропущенной 078)

Поскольку миграции 079-091+ уже применены на облачной базе без 078, обычный последовательный
`migrate()` отказывается применять 078. Для закрытия пробела без влияния на работающие сервисы
используется `infra/staging/app-splash-owner.mjs` (одна транзакция `SERIALIZABLE` под
`pickchick_owner`, после свежего бэкапа `backups/cloud-<время>.dump.age`):

1. Проверка без записи (откат в конце транзакции):
   `node infra/staging/app-splash-owner.mjs inspect-078`
2. Применение 078 с записью контрольной суммы в `schema_migrations` и немедленным отзывом прав
   `pickchick_app` на новые таблицы (функция остаётся выключенной):
   `node infra/staging/app-splash-owner.mjs deploy-078`
3. Включение функции (только когда это нужно владельцу):
   `node infra/staging/app-splash-owner.mjs grants on`, выпуск API с
   `BACKOFFICE_APP_SPLASH_ENABLED=true` и обновление шлюза `api.pickchick.kz`
   (`GET/HEAD ^/v1/media/app/[a-f0-9]{64}\.mp4$` с `Range` и кэшем на год).
4. Проверка: загрузить ролик в бэк-офисе, «Показывать»,
   `curl -H 'Range: bytes=0-15' https://<api>/v1/media/app/<sha>.mp4` -> 206 и `ftyp`.

Откат: `node infra/staging/app-splash-owner.mjs grants off` и `BACKOFFICE_APP_SPLASH_ENABLED=false`
(либо «Вернуть встроенное видео» в бэк-офисе); таблицы остаются.

## Проверки

- `packages/backoffice-core/tests/splash.test.mjs`: части, повтор части, конфликт, сборка,
  неверный хеш, не MP4, права аналитика, выбор, content, Range (`0-1`, `-10`, `100-`, 416),
  флаг выключен, `app_splash_settings` только добавление.
- `tests/unit/app-splash-grants.test.mjs`, `tests/unit/app-splash-owner.test.mjs`,
  `tests/integration/app-splash-owner.test.mjs` (живой PostgreSQL: 001..091 без 078 ->
  `inspect-078` -> `deploy-078` -> штатный `migrate()` без ошибок -> `grants on/off`),
  `tests/mobile/backoffice-content.test.mjs`.
- Ручной прогон через портал (`createBackofficeServer`) в Chromium: загрузка `hero.mp4`
  (9,7 МБ, 38 частей), «Показывать», content и `Range: bytes=0-15` -> 206 `video/mp4`.
