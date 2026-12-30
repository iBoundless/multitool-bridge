# multitool-bridge

Модели MultiTool (DeepSeek, GigaChat) в обычном списке моделей OpenCode. Для личного использования.

OpenCode хранит историю, выполняет инструменты и проверяет права. Запросы к моделям делает само
приложение MultiTool: оно работает на сервере в отдельном профиле, а плагин внутри него принимает
запросы через Unix-сокет, доступный только владельцу. Устройство: [docs/design.md](docs/design.md).

> Неофициальный проект, не связан с MultiTool и OpenCode. Код MultiTool в репозиторий не входит.
> Токен установки и пароль сервера MultiTool не читаются. Условий использования MultiTool для таких
> подключений найти не удалось: ограничения с его стороны возможны, решайте сами.

**English:** an unofficial OpenCode provider for the models of the MultiTool desktop app. A plugin inside
MultiTool listens on a private Unix socket, while OpenCode keeps the history, tools and permissions.

## Требования

- Linux x86_64 с systemd, `xvfb` и `xauth`.
- MultiTool из deb-пакета в `/opt/MultiTool`. Проверено на 1.0.20261229.
- Сервер OpenCode 2.5.1 или новее.
- Node.js 24 для тестов.
- Около 700 МБ памяти.

## Установка

    git clone https://github.com/iBoundless/multitool-bridge.git
    cd multitool-bridge
    npm test
    ./deploy/install.sh

Затем сделать копию `~/.config/opencode/opencode.json` и добавить в `plugins` полный путь к папке:

    { "plugins": ["/полный/путь/multitool-bridge"] }

Модели появятся в списке под именем MultiTool. Чтобы служба работала без входа пользователя в систему:
`loginctl enable-linger`.

## Управление

    systemctl --user status multitool-bridge
    systemctl --user restart multitool-bridge
    journalctl --user -u multitool-bridge

Отключение: убрать путь из `plugins` и выполнить `systemctl --user disable --now multitool-bridge`.

- Профиль: `~/.local/share/multitool-bridge/home`. Конфиг в нем перезаписывается из `deploy/multitool.json`.
- Сокет: `$XDG_RUNTIME_DIR/multitool-bridge/bridge.sock`.

## Проверка

    npm test                # без сети
    node test/live.ts       # на живых моделях, расходует лимиты MultiTool

После обновления MultiTool перезапустить службу и выполнить обе проверки: плагин зависит от его внутреннего API.

## Ограничения

- MultiTool добавляет свой системный промпт, инструкции OpenCode идут после него.
- GigaChat-4 Reasoning и MoA отдают ответ целиком, а не потоком. MultiTool переписывает их итоговый
  текст и может потерять требования к формату.
- GigaChat 3.5 не сообщает расход, размер контекста оценивается приблизительно.
- Список моделей и поддержка картинок меняются на стороне MultiTool, обновление раз в 3 минуты.
- Уровни рассуждения не выбираются.
- При запуске MultiTool подключается к `remote.multitool.works`. Настройки для отключения не найдено,
  телефоны и партнеры к профилю не привязаны, инструменты в нем запрещены.

## Лицензия

MIT
