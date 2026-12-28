# Большая Дипломатия

Браузерная многопользовательская дипломатическая симуляция с комнатами, делегациями и автономными участниками.

## Исходный код и ресурсы

Полный архив проекта (исходный код, игровые ресурсы, флаги, карты, тесты и конфигурации):

**[Скачать bolshaya-diplomatiya-source.zip](https://d2ol7oe51mr4n9.cloudfront.net/user_3JciHl5fo5g1NA5c2rAf7vWfHxU/1ba93cc9-a8ac-49ea-a083-9b5d6fc56794.zip)**

- Формат: ZIP, внутри TAR.GZ.
- SHA-256: `c8ad1d7d1f1b5994a3c4b3c28452c9b57252323a65da299cae86d8a2f7cab210`
- Архив собран из всех отслеживаемых Git-файлов исходного checkout.
- Секреты, локальные переменные окружения и `node_modules` не включаются.

## Структура

- `.github/workflows/` — CI и workflows для staging/production.
- `app/src/` — игровая логика, протокол, комнаты и Cloudflare Worker.
- `app/public/` — клиент, интерфейс, карты, флаги и изображения.
- `app/tests/` — unit- и integration-тесты.
- `app/scripts/` — сборка и проверки.

## Требования

- Bun (версия, совместимая с lock-файлом проекта).
- Аккаунт Cloudflare для развёртывания.

## Локальная разработка

```bash
cd app
bun install --frozen-lockfile
bun run dev
```

## Проверки

```bash
cd app
bun run check:logic
bun run typecheck
bun run test
bun run build
```

GitHub Actions запускает эти проверки автоматически при push и pull request в `main` и `staging`. Для `staging` дополнительно сохраняется build artifact на 7 дней.

## Развёртывание

Staging-проверки выполняются через GitHub Actions и отдельную тестовую площадку. Сборка CI сохраняется как artifact ветки `staging`; production deployment выполняется отдельно через Cloudflare/Higgsfield. Команды сборки и Cloudflare deployment описаны в `app/package.json` и `app/CLOUDFLARE_DEPLOY.md`.

Перед production-развёртыванием проверьте настройки Cloudflare, secrets и переменные окружения. Не добавляйте реальные ключи и токены в репозиторий.
