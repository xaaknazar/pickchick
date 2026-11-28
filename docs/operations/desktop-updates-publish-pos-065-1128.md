# Касса 0.6.5 — каталог обновлений 28.11.2026

## Статус

DEPLOYED: `kitchen-0.4.12-pos-0.6.5` (касса `idle`, кухня 0.4.12 перенесена побайтно).

Владелец 28.11 в 20:59 UTC: «да, публикуй кассу 0.6.5»; в 21:18 UTC: «разрешаю удалить пустой
.market-release.lock и выпустить кассу 0.6.5». Выпуск выполнил Claude через Remote Control на
MacBook владельца (gh, SSH `pickchick-ops` с проверкой host key). Пакет оператора тот же, что
для 0.6.0–0.6.4: `/opt/pickchick-staging/incoming/desktop-updates-4df05b79-1117/package`
(`source_sha` 4df05b79, SHA-256 четырёх файлов совпали с манифестом).

Не менялись и не перезапускались: API, шлюз, compose-файлы, env и базы. Все 16 контейнеров
после выпуска совпали со снимком «до» по ID и образу. Моноблоки не трогались.

## Что в кассе 0.6.5

Касса 0.6.4 плюс экран покупателя на втором экране моноблока (PR #451, слит как
`45e4ee854cbeca9ab77803319bc93f4be3b347a3`): казахский текст крупно, русский под ним, шрифты с
казахскими буквами. Между `45e4ee85` и `8fe352a5` `apps/pos` и `apps/pos-desktop` не менялись.

## Остаточная блокировка

inspect показал `deployment_lock_present: true`: пустой файл
`/opt/pickchick-staging/.market-release.lock` (28.11 15:39:11 UTC), оставленный flock в
`maintenance/backoffice-enable-20261128/cf.sh`. Процесс его не держал (fuser/lsof пусты).
Тред бэк-офиса подтвердил, что работа закончена; владелец разрешил удаление. Файл удалён в
21:18:58 UTC, после чего inspect: блокировки нет.

## Доказательство

- [Windows POS package 46165464794](https://github.com/xaaknazar/pickchick/actions/runs/46165464794):
  push на `codex/cutover-1119`, `head_sha` `45e4ee85`, success всех трёх задач.
- `apps/pos-desktop/package.json` на `45e4ee85`: `0.6.5`.
- Журнал сборки, шаг «Lay out the update feed of this build»: версия 0.6.5, `apply idle`,
  172377434 байт, SHA-256 `443afa0949737a04e914209155d52bba1815e037a492f1452bcd53e8d239e995`.
- Артефакт `15271795958` (`pickchick-pos-update-feed-45e4ee85…`): 172402820 байт, SHA-256
  `2631082209942168b608eefbf3b0e10f85a77381f2164b985c34a85f5be12db5` (совпал с digest GitHub);
  сервер скачал его сам по одноразовой ссылке (токен на сервер не передавался); распакован в
  `/opt/pickchick-staging/incoming/desktop-pos-065-1128/feed/pos`.
- Копия прежнего выпуска:
  `/opt/pickchick-staging/backups/desktop-feed-kitchen-0.4.12-pos-0.6.4-before-pos-065-1128.tar.gz`,
  293212502 байт, SHA-256 `71a72cb508fb925bf30904a1974eb5504c9e261a594bfce98285e7b64f5e9cba`.
- До выпуска: inspect `kitchen-0.4.12-pos-0.6.4`, остатков нет; API
  `releases/0889ca56…`, публичный выпуск `b9127817…`, шлюз `59bbd574…6d5c`.
- Publish без `--apply`: exit 0, `inspected`, `validated=true`.
- Apply в tmux `desktop-pos-065-1128` 28.11 21:20:30–21:20:36 UTC, exit 0, stderr пуст:
  `deployed`, этап `verify`, `previous_feed_release=kitchen-0.4.12-pos-0.6.4`; журнал
  `/opt/pickchick-staging/desktop-updates/deployments/publish-kitchen-0.4.12-pos-0.6.5-2f4637ed09c4434f9758fe336c0095c2.json`.
- Снаружи (с MacBook, 21:21 UTC): `pos/latest.json` HTTP/2 200 `no-store`, 0.6.5, тот же SHA-256;
  установщик HEAD 200, 172377434 байт, скачан целиком, SHA-256 совпал; `kitchen/latest.json`
  без изменений (0.4.12, `5f9a83ab…5b20`); установщик 0.6.4, корень и `pos/latest.yml` — 404.

## Отзыв

`withdraw --package /opt/pickchick-staging/incoming/desktop-updates-4df05b79-1117/package
--expected-source-sha 4df05b795226408ad1c81d5801425f3c2b9814d4 --to kitchen-0.4.12-pos-0.6.4
--expected-current kitchen-0.4.12-pos-0.6.5`. Сначала без изменений, затем с `--apply` в tmux.
Установленные версии не откатываются.

## Что дальше

Тестовая касса ставит 0.6.5 сама: при запуске, в первые 10 минут или в 03:00–05:59, если никто
не вошёл. Двухэкранный моноблок получает 0.6.5 при установке.
