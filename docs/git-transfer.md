# Перенос Community Board и всех сопутствующих изменений

Ветка `feature/community-board` содержит доску вместе с изменениями кланов, рынка и ботов. Для запуска из исходников используй Node.js 22.23.0.

## Получить ветку на другом компьютере

Для новой копии выполни в PowerShell

```powershell
git clone --branch feature/community-board https://github.com/powerata/L2Solo.git
Set-Location L2Solo
```

Для существующей копии проверь `git status --short` и `git remote -v`. Сначала сохрани местные правки. Если `origin` указывает на `powerata/L2Solo`, выполни из корня проекта

```powershell
git fetch origin
git switch feature/community-board
git pull --ff-only origin feature/community-board
```

Если `origin` указывает на другой репозиторий, проще клонировать ветку в отдельную папку по первому примеру.

## Проверить и запустить

Сравни результат `git rev-parse HEAD` на обоих компьютерах. В одной версии хеши совпадают.

```powershell
npm ci
node tests/test_community_board.js
node tests/test_community_commands.js
npm start
```

Открой [лаунчер](http://127.0.0.1:8090) и нажми **Start**. В игре открой Community Board и проверь переходы к рынку и командам.

## Перенести сохранённый мир

Git игнорирует `tmp/` и `config/local.ini`. Для продолжения игры в прежнем мире до первого запуска останови серверы на обоих компьютерах. Проверь путь `[Database]` → `path` в настройках каждого компьютера. По умолчанию это `tmp/nodel2.sqlite`.

Сохрани резервную копию существующей базы назначения вместе с файлами `-wal` и `-shm`, если они есть, в отдельной папке. Перенеси исходную базу вместе с её сопутствующими файлами в пустую папку по настроенному пути. Перенеси нужные настройки из `config/local.ini` отдельно.

## Отправить следующие изменения

На исходном компьютере проверь через `git status -sb`, что активна ветка `feature/community-board` и все перечисленные файлы нужны для переноса.

```powershell
git add -A
git diff --cached --stat
git commit -m "Update Community Board and related systems"
git push -u origin feature/community-board
```

На втором компьютере повтори шаги для существующей копии. Если Git сообщает о расхождении веток, проверь локальные коммиты через `git log --oneline origin/feature/community-board..HEAD` перед объединением.
