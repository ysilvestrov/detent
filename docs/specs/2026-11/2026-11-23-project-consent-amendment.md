# Межа однієї проєктної згоди в локальних клієнтах Codex

Дата: 2026-11-23
Статус: затверджено 2026-11-23

Поправка до `docs/specs/2026-11/2026-11-09-install-readiness-design.md`. Схвалено власником 2026-11-23; відповідні положення внесено до базової специфікації. Ця поправка не надає дозволу змінити native config або запустити платне рев’ю.

## Для власника

### Мета

Одна проєктна згода охоплює повторні рев’ю з локальних клієнтів Codex, що читають спільну project config. Перевірка готовності конкретного клієнта є окремою перевіркою.

### Що зміниться для тебе

Навіть якщо обрати лише CLI для перевірки готовності, Desktop чи IDE також отримають право запустити погоджене текстове рев’ю в зареєстрованому checkout і витратити ліміт. Це не обходить штатну довіру до проєкту або managed deny й не гарантує доступності інструмента. `--hosts` не обмежуватиме це право. Режим full-access не матиме гарантії захисту від підміни спільних файлів; його зміни можуть вплинути й на наступні обмежені сесії. Repository revoke заборонятиме нові допуски для всіх зареєстрованих worktrees.

### На чому стоїть рішення

- Одна згода на проєкт і рев’ю іншою родиною — `[вимога власника]` чинної специфікації.
- CLI, Desktop та IDE мають спільну MCP config; список обраних перевірок не є ізоляцією клієнтів — `[виведення]` з [офіційної документації](https://learn.chatgpt.com/docs/extend/mcp).
- Захист доведений лише в конкретному обмеженому контексті; full-access не надає такої гарантії — `[проба]` П-9 та обмеження чинної специфікації. Ізольований default CLI backend не захистив п’ять canaries.

### Ключові рішення

1. Дозвіл прив’язаний до repo, перевірених worktrees, пакета, Node і reviewer; frontend не є межею авторизації. Ізоляцію CLI від Desktop/IDE відкинуто для цієї поправки: спільний TOML її не доводить.
2. Readiness і захист від підміни заявляються лише для фактично перевіреного обмеженого host/profile. Невідомий контекст не отримує зелений статус. Не вводиться вимога захистити файли від користувача чи іншого процесу з повними правами.
3. Ширший scope потребує нової install-згоди. Старий narrower scope не мігрується в нього автоматично. TTY, hash, flag, env і MCP clientInfo не є доказом згоди.

### Що стане гірше

Інший локальний Codex-клієнт зможе ініціювати передачу погодженого тексту та оплату без окремого погодження саме цього frontend. Неперевірений режим не матиме сертифіката готовності чи захисту. Поправка сама по собі не усуває відсутність native proof Desktop.

### Оцінка

Залишається в межах чинної L-оцінки. Альтернатива — зберегти поточну вимогу ізоляції клієнтів і повертати needs-action, доки немає перевіреного механізму такого обмеження.

### Питання до власника

Власник погодив проєктний scope для всіх локальних Codex-клієнтів 2026-11-23. Це рішення про специфікацію, не native install grant.

## Зміна технічного контракту після схвалення

Поправка замінює такі положення базової специфікації; решта контракту зберігається:

| Положення | Зміна |
| --- | --- |
| «Для власника»: мета, наслідки й ключове рішення про область дозволу | Права всіх локальних Codex-споживачів shared project config та обмежені claims для перевірених contexts, як вище |
| «Встановлений пакет і межа виконання»: writable roots обраного хоста | Boundary перевіряється для кожного обраного restricted context; full-access поза гарантією |
| «Проєктна прив’язка і worktrees»: host selection у binding | Readiness targets відділені від ширшої області consent |
| «Згода і конфігурація Codex»: native enforcement набору hosts, показ scope і захист native paths | Новий project-wide scope без frontend attestation; exact diff, native trust і managed deny збережені |
| «Doctor і статуси»: configured/effective proof та таблиця «Дозвіл налаштовано» | Окремі докази кожного обраного context, з after-write перевіркою до activation |

Область згоди — всі локальні Codex-клієнти, що застосовують цю project config у перевіреному checkout. Install і proposal прямо показують це перед згодою. Для Codex `--hosts` вибирає цілі readiness, а не суб’єктів дозволу; `agy` і надалі вибирає чинний ручний setup і не отримує нової політики. Вибір лише CLI не приховує grant від Desktop/IDE й не заявляє їх перевіреними. Штатна довіра до проєкту та effective managed deny залишаються обов’язковими для кожного споживача.

Новий версійований scope hash явно включає `codex-local-project` як область споживачів, фізичну Git identity, exact canonical Node/Git/reviewer paths, model, version/digest та чинну текстову capability. Readiness targets і їхні докази зберігаються окремо; зміна лише цього набору не є розширенням дозволу. Зміна пакета, прав чи reviewer/provider, як і раніше, потребує свіжої згоди. Старий selected-host hash не є згодою на нову область.

До grant потрібні довірений install channel і докази захисту config, виконуваного коду, registration та їхніх предків/aliases у контекстах, для яких installer заявить готовність. Для кожного обраного host/profile потрібні свіжа effective policy, managed precedence, native config identity і належне покриття boundary. Proof іншого CLI-процесу не є Desktop proof. За відсутності доказу для обраного хоста install повертає needs-action/6 до grant.

Сервер не видає MCP clientInfo чи довільний parameter за frontend/profile attestation. Авторизований локальний клієнт може викликати review, навіть коли readiness саме цього frontend не перевірена. У такому контексті немає заяви про tamper protection. Оператор не повинен покладатися на нього як на перевірене обмежене середовище. Гарантія restricted context передбачає, що спільні config/code/state зберігають цілісність між сесіями. Виявлений drift або неможливість підтвердити підстави скидає статус; перевірка не гарантує виявлення чи відновлення після підміни процесом із повними правами. Сервер продовжує перевіряти active registration, фізичну Git identity, фактичний Node, package pin і committed-only матеріали на кожному допуску.

Чинні provider scope, no-tools reviewer, payload limits, exact checkout binding, заборона shell fallback у Codex, pending/disabled denial і cutoff revoke не послаблюються. Після авторизованого запису й до activation потрібна нова перевірка фактичної effective config: exact command, args, installed entrypoint, binding та tool/approve, поки registration ще pending. Невідповідність або невідома policy залишає setup незавершеним з exit 6; review не допускається. Completed review не купується для отримання власного дозволу. Live evidence встановлюється лише після справжнього завершеного виклику в названій сесії.

Погодження цієї специфікації не є install-згодою, permission grant або доказом готовності. Поточні native проби не довели повного pre-grant маршруту ні для CLI, ні для Desktop. Чотири foundation tasks можна виконати без цього рішення; залежну інтеграцію та будь-які grants за ширшим scope — лише після схвалення та окремого виконання умов install.

## Заявка → доказ

| Заявка | Де записана | Доказ | Межа |
| --- | --- | --- | --- |
| Погоджено спільний проєктний scope | protected consent record | Довірений install channel, точний scope/diff, новий hash tag | Документ або попередня згода на передачу Detent-тексту не заміняють grant |
| Host/profile готовий | readiness evidence | Свіжі native policy/config/boundary для exact root, package, scope і profile | Не поширюється на інший client/profile чи змінені підстави |
| Сесія виконала review | live evidence | Фактичний completed tool call, сімейство reviewer, commits, no-tools і результат | Не випливає з config listing або mocks |

## Приймання

1. Інший локальний Codex-клієнт може використати project grant; це показано в consent UI, а readiness неперевіреного клієнта не стає verified.
2. Зміна лише readiness targets не створює нову згоду; старий narrower consent не підвищується автоматично. Нові package/provider/rights потребують update.
3. Repo B, інший metadata object за тим самим path, старий Node, pending і disabled registration не допускаються, як у чинному контракті.
4. Unknown/full-access context не отримує unsupported tamper-protection claim. Зміна фактичних підстав скидає readiness/live evidence.
5. Actual native proof і install approval тестуються окремо. Якщо маршруту немає, результат 6, без approve, activation чи оплаченого bootstrap review.

## Рев’ю спеки

Builder check виконано окремим OpenAI-оглядачем; уточнення про affected clauses, after-write verification та межу цілісності враховано. Повторне cross-family review цієї поправки не виконувалося: правило для amendments після схвалення зберігає первинне рев’ю базової специфікації. Зміни реалізації перед PR пройдуть окремий cross-review за чинним процесом. Власник схвалив поправку 2026-11-23. Фактичний install channel та native proof ще потребують перевірки; чинна згода на передачу Detent-тексту не заміняє native grant.
