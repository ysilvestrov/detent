# Ізольована перевірка native config reader

Цей протокол фіксує історичну перевірку парсера. Чинна політика `local-config-v1` використовує локальний доказ під час встановлення. Передумова native-читача, описана в історичному висновку нижче, замінена [поправкою від 30 листопада](../../specs/2026-11/2026-11-30-local-config-setup-amendment.md).

Дата: 2026-11-25. Windows, Codex CLI 0.166.0. Результат — точний TOML планувальника прийнято й повернуто як effective configuration в ізольованому fixture.

Створено один власний порожній Git checkout та нові HOME, USERPROFILE і CODEX_HOME. Єдиний user config довіряв цьому checkout. У project `.codex/config.toml` записано результат `planCodexConfig` без редагування. Executable, entrypoint і registration вказували на три відсутні власні шляхи; вони лишилися відсутніми. Поле `approve` було неопераційним тестовим значенням без справжнього сервера чи активної registration.

Через `codex app-server --stdio` надіслано `initialize`, повідомлення `initialized`, `config/read` з точним cwd та `includeLayers=true`, потім `configRequirements/read`. Усі три RPC завершилися успішно. Запити thread/session/turn, command execution та MCP tools не надсилалися. Окрему команду `mcp get` не запускали. Спостерігали закриття саме цього дочірнього процесу.

І raw project layer, і effective `config` повернули точні значення:

- command та `[entrypoint, "mcp", "--registration", registration]`;
- лише порожні NODE_OPTIONS і NODE_PATH в env;
- `enabled_tools=["cross_review"]`, `tool_timeout_sec=930`;
- єдиний subordinate tool із `approval_mode="approve"`.

Project layer був активний, trust — `trusted` із власного user layer. Усі десять очікуваних leaf origins відповідали project layer. SHA-256 файлу не змінився. `requirements` був присутній і дорівнював null: це не перевірка справжнього managed deny. Наявність placeholder system layer не доводить наявності managed content.

Хеші з локального протоколу:

| Артефакт | SHA-256 |
| --- | --- |
| Helper | `2476a9e8ad0e4cc70b764b1edea45930d32021836e9ce4c82d295bba421b46ee` |
| Built planner | `991b749a4de29585736b320ccd735e7b14afdafd3ef1ab5b0d4321abe4ba7e7e` |
| TOML, 860 bytes | `9bcc2c1d2612c7b7f3111e4f3640c61298c25ff9692d015c9f54bbea106b05f4` |

Повні helper, JSON і fixture збережено в локальному workspace плану `native-config-resolver/`. Це свідчення сумісності native parser і формату відповіді, а не атестація сесії. Не збирали незалежний process-tree чи network trace. Безпечний config-only маршрут для реального checkout зі звичайним профілем та інтеграціями лишається передумовою реалізації. Захист Desktop, доступність його інструментів, install-згода й live review цією пробою не доведені.
