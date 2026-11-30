# Повторні MCP-рев’ю після однієї локальної згоди

Дата: 2026-11-30
Результат: PASS для перевіреного сценарію Windows і звичайних чатів Codex Desktop. Підготовка локального дозволу, два native MCP-рев’ю та його відкликання підтверджені окремо.

## Умови та зафіксовані входи

- База продукту `d81aa15731c32a1fa08b1947dd54d05c3ea36036`. Ручний spike використовував `local-config-probe-v1`, захищену наявну реєстрацію та встановлений runtime поза каталогами fixtures. Runtime version `0.5.0`, digest `039990c7ac3eb887a50204a8d6ece02ff2398c2a7f1d292e5254c2cce6de8004`, generation `b86bca11-67c3-4171-ba44-b46e1e3c1edc`.
- A — синтетичний main checkout, linked — його окремий Git worktree, B — окремий синтетичний репозиторій. Кожний позитивний запит мав `author=codex`. Запитана та спостережена модель Anthropic через встановлену Claude CLI — `claude-haiku-5-5`.
- Runner перед імпортом перевірив 111 закріплених runtime-файлів і три бінарні файли. SHA-256 Node `1c63f1417e2e26d83ca9a9ec1d548524ab1305bc7209d90ebca56257ff0d84ed`, Git `20d0dde30a65afb6e5810a883700a94dcd77fbf3b44b32868d45bf7c9b30137c`, Claude `26b01ec22df2c17ac7f5703aa547d36706e8d58412136ced0344a8ced4d86038`. Точну версію Desktop не збережено. Версія Codex CLI 0.166.0 у попередньому аудиті стосується перевірки native-читача, а не версії Desktop.
- Стартовий protected record був disabled, revision 9, revoke cutoff 7, scopes і cleanup pending порожні. Дві історичні checkout receipts мали `ownedBlockHash=8acd3d6facdc5a8669e180bde2707ec18d77ef37238edea58fe4080214858d56`. До нової згоди в MCP evidence була одна reservation і один failed review. Login Claude виконано штатними засобами CLI після попередньої auth-помилки.

| Запит | Синтетичний вхід |
| --- | --- |
| Spec в A | `docs/specs/2026-11/probe.md`, commit `5e83d8b3f01333ef5608f5b81c099eb178be7a0f` |
| Code diff у linked | Base `fc5fb1722fab16d5ed6f1261febc8b57763e5cc7`, head `9572725bbc4c542b4aa6163bb5b2a15dc717241b`, merge-base дорівнює base |

## Протокол відтворення

Використати власні синтетичні fixtures та явно погоджені входи для будь-якого нового платного повтору. Для звірки саме наведених commit і runtime hashes потрібні оригінальні синтетичні Git objects і локальний пакет проби. Вони залишилися у робочих матеріалах spike. Абсолютні шляхи впливають на hash конфігурації та managed block.

1. Підготувати A, linked і B, скасований protected record з точними receipts A/linked, untracked та effectively ignored `.codex/config.toml` і встановлений pinned runtime. До імпорту runtime звірити інвентар, canonical paths, single links, хеші Node/Git/Claude; до і після згоди перевірити configured roots, Git identity, HEAD, refs, index/ignore, registration, config та історичні лічильники. B має залишитися без змін. Read-only preflight не запускає модель.
2. Запропонувати public restoration planner точний історичний pin і protected receipt. У кожному з A та linked diff додає один рядок `approval_mode = "approve"` до власної таблиці `mcp_servers.detent.tools.cross_review`. Решта байтів, зокрема окремий старий `detent_probe`, зберігається. Показати exact diff, roots, provider/model, committed inputs, бюджет і межі локальної перевірки. Прийняти одну пряму згоду в terminal. Відмова, EOF чи drift зупиняють операцію.
3. Виконати protected writer prepare/checkpoint/activate для A і linked зі свіжою квитанцією та тією самою generation. Незалежно звірити exact config hashes, один scope, обидва active roots і read-only admission. Закріплений runtime, Git objects, index та ignore повторно не публікуються.
4. У новому звичайному Desktop-чаті A викликати лише сервер `detent`, tool `cross_review` з spec payload нижче. Перед другим викликом перевірити completed, root, commits, digest і no-tools у receipt. Після перезапуску відкрити новий чат у linked і повторити для code payload. За першої відмови або помилки зупинити позитивні виклики. Без retry, старого tool, shell або npx fallback.
5. У новому чаті B перевірити видимість tool без виклику. Відкликати локальний дозвіл через scoped revoke. Звірити disabled record, відсутність власних approve, відмову admission і відсутність нових reservations/starts. Після перезапуску перевірити тільки видимість tool у нових чатах A та linked. Порахувати installation, native approval і project-trust prompts за прямими спостереженнями оператора.

```json
{"author":"codex","kind":"spec","path":"docs/specs/2026-11/probe.md","revision":"5e83d8b3f01333ef5608f5b81c099eb178be7a0f"}
```

```json
{"author":"codex","kind":"code","base":"fc5fb1722fab16d5ed6f1261febc8b57763e5cc7","head":"9572725bbc4c542b4aa6163bb5b2a15dc717241b"}
```

## Спостереження

| Крок | Доказ |
| --- | --- |
| Локальне налаштування | Одна terminal-згода. Квитанція `interactive-user`, бюджет двох нових спроб. Revision 15, один scope, два active roots, cleanup порожній, admission допустив обидва roots |
| Spec в A | Native MCP completed за 6911 мс. Локальний `review-2.json` підтвердив A, exact spec commit, runtime digest, Anthropic `claude-haiku-5-5`, один reviewer start, `tools=[]`, `mcpServers=[]`, `toolUseCount=0` |
| Code у linked | Native MCP completed за 7451 мс. Локальний `review-3.json` підтвердив linked, exact base/head/merge-base, той самий digest і модель, один reviewer start, `tools=[]`, `mcpServers=[]`, `toolUseCount=0` |
| Native prompts | Власник спостерігав нуль додаткових запитів у двох позитивних кейсах. Лічильник не виводився з відсутності API-події |
| B | Файли B у перевіреному наборі лишилися незмінними. Власник не побачив інструмента й не робив виклику |
| Scoped revoke | Revision 18, `enabled=false`, `cleanupPending=[]`, approve відсутні в обох roots, локальний admission відмовляє. Після перезапуску власник підтвердив відсутність інструмента в обох нових чатах |
| Лічильники | Лишилися три MCP reservations. Review 1 failed, 2 і 3 completed, по одному reviewer start кожний. Після revoke нових запусків немає |

Перший MCP старт до входу Claude, окрема невдала standalone-спроба з auth indication та успішна standalone-спроба після входу вичерпали попередній бюджет трьох спроб. Нова пряма згода відкрила лише два вільні слоти того самого MCP wrapper, 2 і 3. Історичні записи збережено. Новий бюджет також вичерпано.

## Межі висновку

Проба підтвердила сценарій однієї згоди, повторний spec/code transport, модель і no-tools для двох конкретних Desktop-викликів, ізоляцію B та відкликання. Native origins, project trust, shadowing і фактичний захист не вимірювалися. Поля `configurationVerified`, `nativeProtectionVerified` і `permissionSetupComplete` не підтверджені. Фактичні completed calls не дають повної продуктової квитанції `liveReviewVerified` без усіх полів, зокрема точної версії клієнта.

Встановлення всіх чотирьох скілів, npm/normal install entrypoint, інші CLI/IDE/платформи й повне PR-покриття лишилися поза пробою. У synthetic code review перевірки constitution, implementation, tests і reuse повернули `not-verified`. Результат підтримує погоджений локальний контракт і залишає його продуктове приймання окремим завданням. [Поправка про локальне налаштування](../../specs/2026-11/2026-11-30-local-config-setup-amendment.md).
