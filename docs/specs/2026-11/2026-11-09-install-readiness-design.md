# Завершене встановлення Detent і проєктний дозвіл на cross-review

Дата: 2026-11-09
Статус: затверджено. Поправка про локальне налаштування погоджена 2026-11-29 за умови успішної проби, виконаної 2026-11-30.
Spec-review: claude/default @ 8a1d7c7 (author: codex) — 12 findings: 12 fixed, 0 rejected

Ця редакція замінює попередній privileged launcher та пропозицію платформного host з Д-1. Попередні рішення й рев'ю доступні в Git. Поточний продукт ще не реалізує цей контракт. Уже написані runtime contract/store є придатними для повторного використання частинами.

Чинна політика `local-config-v1` описана в [поправці від 30 листопада](2026-11-30-local-config-setup-amendment.md). Область усіх локальних споживачів спільної project config походить зі [спільної проєктної згоди від 23 листопада](2026-11-23-project-consent-amendment.md). Історію вимоги native-читача збережено в [поправці від 25 листопада](2026-11-25-standard-contract-setup-amendment.md). Для `local-config-v1` активація спирається на перевірені локальні факти та окрему згоду на точну транзакцію.

Чинні [межі файлової публікації від 28 листопада](2026-11-28-process-recovery-amendment.md) охоплюють відновлення після зупинки процесу та серіалізацію взаємодіючих Detent writers. Вони не гарантують атомарного виключення сторонніх записів або порядку записів після збою сховища. Ці межі показуються в запиті згоди. Первинний `Spec-review` стосується базового дизайну. Фінальне cross-review гілки перед PR обов’язкове.

## Для власника

### Мета

Усі чотири скіли доступні після install. Одна проєктна згода для локальних Codex CLI/Desktop/IDE зі спільною project config дозволяє повторні рев’ю committed-spec/PR локальною CLI іншої родини.

### Що зміниться для тебе

`detent install` показує точні зміни, версію, шляхи, рецензента, передачу матеріалів і витрати ліміту. Однією новою install-згодою ти приймаєш умови штатного обмеженого профілю Codex, довіри до проєкту й застосування клієнтом очікуваної project config. Після локальних перевірок інсталятор може активувати дозвіл. Згода охоплює репозиторій і перевірені worktrees для всіх локальних споживачів спільної конфігурації, включно з клієнтами поза `--hosts`. Конкретний клієнт застосовує власні правила довіри та managed deny. Доступність у ньому перевіряється окремо після refresh або в новій сесії. Перший адаптер-кандидат — Claude на Windows, якому потрібен штатний вхід у CLI. Інсталятор не запускає пробне платне рев’ю. Заміна версії, прав чи рецензента потребує update. Claude й Antigravity зберігають чинний шлях.

### На чому стоїть рішення

- Одна проєктна згода на рев’ю закомічених матеріалів іншою родиною та прийнятий штатний контракт Codex — `[вимога власника]`.
- П-8: Node MCP працює в перевірених CLI/Desktop; A/worktree успішні без повторних prompts, B виключено. Config доставляється у worktree явно — `[проба]`.
- П-9 підтвердила відмову у відкритті двох наявних файлів на запис. П-10 встановила межі доступних native interfaces — `[проба]`.
- П-12: після однієї нової прямої згоди два звичайні Desktop-чати в A та linked виконали spec/code review після входу Claude. Власник спостерігав нуль додаткових запитів. У сторонньому B і після відкликання в A/linked інструмент був відсутній — `[проба]`.
- Документований обмежений профіль захищає `.codex` за своїми правилами. Застосування саме цього профілю у фактичній сесії є припущенням оператора — `[виведення]` на підставі П-9 і [контракту профілів Codex](https://learn.chatgpt.com/docs/permissions).

### Ключові рішення

1. Один вузький project-scoped MCP для локальних Codex-клієнтів; ізоляцію frontend відкинуто через shared config. Writable launcher небезпечний підміною, платформне signing не додається.
2. Самодостатній Node-пакет і реєстрація лежать поза шляхами запису за правилами штатного профілю. Імпорт проєктного коду відкинуто через можливість підміни.
3. Committed-текст без tools; читання checkout і запуск тестів відкинуто через ширші права.
4. `local-config-v1` потребує прямої довіреної install-згоди на точну пропозицію. Активація спирається на статичні правила шляхів, локальну перевірку власних байтів до і після запису та свіжу звірку прив’язки. Для неї native-читач не потрібний.
5. Код 0 означає «Налаштовано локально». `localConfigurationVerified` засвідчує локальну перевірку, а `configurationVerified` та `permissionSetupComplete` потребують окремих native-доказів. Завершене рев’ю має власний статус конкретної сесії.
6. Файлова транзакція відновлюється після зупинки процесу й серіалізує записи Detent. Узгоджені межі стороннього редагування і відновлення після збою сховища входять у разову згоду.

### Що стане гірше

Після локального налаштування фактичні шари, їх походження, довіра клієнта й затінення лишаються невідомими без окремого доказу. Native-клієнт може не показати інструмент або запитати підтвердження. Якщо інший шар затінив команду або фактичні права дозволили підміну, для стороннього процесу не встановлені обмеження Detent щодо матеріалів, інструментів, витрат і відкликання. Це може зачепити наступні сесії. Переданий текст і витрачений ліміт повернути неможливо. Скрипти, яким потрібен доказ фактичної готовності, перевіряють `permissionSetupComplete` навіть після коду 0. Клон або переміщення потребують нового setup. Рецензент працює без тестів. Сумарний ліміт тексту 1 MiB. Повні тексти змінених файлів ідуть за бюджетом, решта має статус `diff-only` і видна в coverage та маркері (поправка 2026-12-08, `docs/specs/2026-12/2026-12-08-mcp-review-diff-only-design.md`). Binary, submodule, LFS й неоднозначний merge-base відхиляються. Tracked config потребує рішення. Видалення старих копій є окремою операцією.

Додаткові погоджені файлові межі: сторонні процеси не редагують файли транзакції під час install/revoke. Правка між останньою перевіркою і заміною може бути втрачена або зробити перевірку активації застарілою. Після втрати живлення/збою ОС чи сховища може повернутися старий стан, включно зі станом до revoke, без автоматичного виявлення. Doctor не гарантує відсутності викликів до повторної перевірки.

### Оцінка

Власник L. Автор L, 2–3 PR: core, окремий layout refactor, install/harness. Частки: install/транзакції 30%, MCP/worktrees 30%, renderer 15%, doctor/live 25%. Розглянуто стандартне й дешевше: лише npx/тексти; відкинуто, бо повторні дозволи лишаються.

Це початкове нарізання зміни. Like-for-like layout refactor df5ade2 уже завершений; protected core на d81aa15 реалізовано й перевірено окремим рев’ю. Наступні local-config core та harness є етапами незавершеного поведінкового PR, а не вимогою повторити рефактор чи відкрити частковий PR. Оцінка L не змінена.

### Питання до власника

Немає. Рішення власника 2026-11-29: «Згоден з пропозицією Б, але виглядає так, що треба спочатку зробити пробу». П-12 виконала умову 2026-11-30. Для встановлення потрібна окрема згода на точну транзакцію. Рішення про відновлення процесу від 2026-11-28 зберігається.

## Контекст і сумісність

Джерела істини — цей документ і чинні специфікації review protocol. Непов'язана npm-cache ENOENT має окремий issue #29. Мовчазного повторного npm download у Codex review path немає.

Розподіл погодженої L-оцінки: інсталяція й транзакції 30%, MCP/згода/worktrees 30%, renderer та сумісність 15%, doctor/live-матриця 25%. Попередню XL-оцінку Д-1 замінено після відмови від платформного release/signing. Виправлення лише текстів скілів залишає повторні запити й не виконує мету. Деталі П-8: CLI перевірено з ізольованим профілем та --ignore-user-config/--ignore-rules; Desktop — власником у своїй сесії, без prompts у трьох тестах. Ці умови не є вимогою ізольованого профілю для продукту.

Зберегти `install`, `--claude`, `--agents`, `--superpowers yes|no`, `--dry-run`. Без target-прапорів доставляються обидва чинні набори. .agents/skills є спільним набором Codex/Antigravity, дублікати не створюються. Claude plugin лишається додатковим каналом доставки.

`detent:run` renderer працює поруч із чинним `detent:author`. У спільних .agents текстах явно розділені Codex MCP і чинна Antigravity-команда. Claude .claude/skills, plugin, CLAUDE.md отримують чинний scoped npx. Наявність Codex MCP не є умовою встановлення або роботи Claude/Antigravity. Конституція, spec-format і всі скіли мають узгоджені команди запуску. Bare `npx detent` у доставлених текстах не використовується.

Додати `--hosts codex-cli,codex-desktop,agy` незалежно від targets. Невідомий/порожній id та `--hosts claude` дають usage exit 2. Сам факт наявності executable не обирає хост. Для .agents без --hosts інтерактивний install просить вибір, без доступного каналу вибору повертає новий exit 6 після доставки файлів. Для agy показується чинна точна npx-команда й ручна інструкція дозволів, без запису host policy. Цей статус не блокує setup exit 0. Install тільки --claude зберігає чинні exit-коди, не встановлює MCP/runtime й не питає Codex permissions.

## Встановлений пакет і межа виконання

Bootstrap є явною операцією з конкретного релізу, наприклад `npx -y @ysilvestrov/detent@<version> install`. Уже встановлений локальний пакет також може бути джерелом install. Повторні review не використовують bootstrap.

Для Codex install копіює отриманий реліз в `<user-data>/detent/packages/<version>/<digest>/<generation>/`. Стандартне user-data визначається ОС, у Windows кандидат `%LOCALAPPDATA%/detent`. За `local-config-v1` відомі статичні правила підтриманої версії штатного обмеженого профілю мають виключати запис у пакет, виконувані файли та реєстрацію, включно з доступними на запис предками, репозиторієм і тимчасовими каталогами. Інсталятор перевіряє канонічні шляхи й предків, зокрема для відсутніх цілей, відхиляє неоднозначні aliases та звіряє інвентар, хеші, фізичну Git-ідентичність і прив’язку checkout. Для `.codex` перевіряються правила профілю щодо наявного чи відсутнього config та його заміни через предка. Невідомі статичні правила або невідповідність дають needs-action до grant. Ця перевірка встановлює відповідність документованому контракту. Висновок про фактичний захист потребує окремого доказу.

Копіюються package.json, dist, prompts, skills, constitution. Поточний пакет не має runtime dependencies. Їх поява потребує перегляду самодостатнього інвентарю. Повторний npm resolve або install усередині копіювання не потрібний. Абсолютний захищений Node executable і встановлений MCP-entrypoint фіксуються в конфігурації. NODE_OPTIONS/NODE_PATH очищуються до старту Node. Для subprocess використовуються абсолютні Git/reviewer executable, shell=false, фіксовані args та очищене від execution/preload overrides оточення.

Жодний модуль виконання, package loader, helper чи prompt-system-template не імпортується з проєкту. Проєктні prompts і матеріали розглядаються як untrusted data. Перевірка хешів доводить цілісність копії, довіра до релізу спирається на явно авторизоване встановлення. Інвентар не є publisher signature.

Повторно використати codecs, hashes, contract validation, generation і protected store з реалізованого core на d81aa15. Like-for-like відокремлення layout завершене у df5ade2; protected publication додана окремою поведінковою зміною 8cc6afb. Ці етапи не повторюються. Package lock і project writer lock різні. Старі generation лишаються, repair публікує нову повну generation, config переключається тільки після її перевірки. Worktrees зберігають pinned version/digest. Проєктний elevated launcher вилучений.

## Проєктна прив'язка і worktrees

Прив’язка в локальному install state містить main checkout root, Git metadata identity, version/digest, дозволених reviewer/model/provider і hash погодженої capability та `setupPolicy` для всіх локальних Codex-споживачів shared project config. Readiness targets та їхні докази зберігаються окремо від області згоди. Це невеликий локальний запис для одного встановлення проєкту, без окремого сервісу чи довірчої бази.

Git metadata identity включає фізичну identity canonical common directory, підтверджену trusted setup на підтриманій локальній ФС. Для першого продуктового schema v2 це `gitCommonIdentity: {dev, ino}` з bigint stat у вигляді десяткових рядків. Самі path strings не доводять, що за тим самим шляхом лишився погоджений репозиторій. Перед reuse й кожним review свіжа identity має збігатися; невизначена identity або заміна metadata дає needs-action. Case folding придатний для пошуку lock, але не для прирівнювання різних фізичних об'єктів у case-sensitive Windows directory. Читання збереженого запису й revoke offline checkout не відкривають metadata. Заміна identity потребує revoke й нового setup зі свіжою згодою. Старі development v2 без цього поля не отримують автоматичної міграції чи допуску; manual v1 зберігає чинний read-only контракт.

Один захищений project record охоплює всі його версії та worktrees. Він містить enabled/revocation revision, погоджені scope hashes і inventory canonical worktree/config paths із pinned version/digest та станом pending/active. Перед першим config write під project lock атомарно додається pending entry. Перед записом config після доставки caller через обов’язковий callback перевіряє фактичні index/ignore й свіжі локальні передумови. Lease, весь очікуваний образ і фізичні предки зберігаються та повторно звіряються навколо await. Checkout стає active після свіжої локальної звірки байтів, generation і прив’язки. Recovery та revoke бачать обидва стани. Відсутній/offline worktree не вилучається мовчки. Видалення запису можливе лише після перевіреного Git-unregister або явного погодження користувача, без видалення його файлів.

Корінь поточного запиту береться із перевіреного хостом контексту MCP-процесу. Cwd визначається до переходу в нейтральний reviewer-каталог. На кожному виклику перевіряються canonical root, точний checkout toplevel, common metadata identity і присутність у Git worktree list. Tool parameters не можуть підміняти root чи metadata path. Зміна cwd/session root після запуску означає refresh/restart MCP, а не стару прив'язку.

Common-dir сам по собі не визначає checkout root. Для звичайного main layout відокремлено перевіряється root/.git. Для separate-git-dir потрібна явна реєстрація обох canonical paths під час install. Bare repository без робочого checkout відхиляється. Неперевірені layout не отримують припущення про parent(metadata). Symlink/reparse aliases, заміна metadata та зміна зареєстрованих шляхів означають needs-action до нового setup.

Уточнення за реальною Git-пробою під час реалізації. Worktree list читається завжди. Для звичайного main потрібні canonical root/.git directory == registered common-dir і mainRoot у списку. При separate-git-dir Git показує primary worktree як шлях metadata. Тоді незалежно перевіряються canonical regular mainRoot/.git file, show-toplevel == mainRoot, absolute-git-dir == common-dir == зареєстровані metadata і primary list entry == common-dir. Linked caller завжди має власний явний root entry. Корінь не виводиться з parent(common-dir). Це деталізація вже погодженої явної прив'язки separate layout, scope доступу не розширюється.

Project config у main checkout та кожному linked worktree вказує на pinned package/registration для цього checkout. Додавати запис можна після перевірки належності worktree, чинного scope тієї самої capability й політики та свіжих локальних перевірок точного checkout. Існуючий відмінний запис не перезаписується. Для звичайних майбутніх worktrees доставка виконується явним `detent install --agents --hosts ...` у цьому worktree з повторним використанням чинної згоди за цих умов. Скіли при відсутньому інструменті показують цей setup-крок. Автоматичне спостереження за worktree creation або hooks не додаються.

Різні version/digest можуть співіснувати у worktrees. Оновлення main не перемикає config старого worktree. Перенесення/клонування та зміна Git identity вимагають нового install. Пошук коду відносно metadata або імпорт з main checkout не використовуються.

## Згода і конфігурація Codex

Для Codex запит install-згоди й proposal прямо показують усіх локальних споживачів shared project config, включно з необраними CLI/Desktop/IDE, та відділяють їх від readiness targets. Схвалення специфікації або попередня згода передавати Detent-текст не є дозволом записати native config.

Мінімальна поверхня має один сервер `detent` і один tool `cross_review`. В existing namespace collision install показує conflict і не затирає сторонню конфігурацію.

Scope містить exact canonical Node path; фактичний Node поточного MCP-процесу звіряється зі свіжим scope перед кожним review. Перезапис TOML не є доказом перезапуску старої сесії. Область споживачів фіксується як `codex-local-project`: всі локальні Codex-клієнти, які застосовують цю project config. Для Codex `--hosts` задає readiness targets і не ізолює доступ; `agy` лишається чинним ручним setup. Штатна довіра до проєкту та effective managed deny зберігаються. MCP clientInfo, flag або environment не видаються за attestation frontend чи profile.

Новий версійований scope preimage фіксує `setupPolicy=local-config-v1`, `codex-local-project`, погоджену capability, фізичну Git identity, exact Node/Git/reviewer paths, provider/model, package version/digest і погоджені права. Версійований domain та порядок полів однозначні, нова policy змінює hash. Readiness targets не включаються в hash. `standard-contract-v1`, `standard-contract-v2`, `local-config-probe-v1`, selected-host, prototype, strict-policy та ручні записи не надають продуктового grant для `local-config-v1`. Для переходу потрібна нова згода на точну install-транзакцію. Manual schema 1 зберігає чинний read-only контракт. Зміна лише readiness targets не створює нового grant або revoke. Невдала перевірка додаткового target сама по собі не вимикає чинний незмінний project grant.

Інший локальний Codex-клієнт може використати project grant, якщо це дозволяє його native policy і він застосовує цю project config. Фактичний захист і `permissionSetupComplete` заявляються лише для контекстів із відповідними незалежними доказами. За `local-config-v1` активація спирається на статичні правила, точну згоду та перевірені власні локальні байти й прив’язку checkout. Фактична ширша можливість змінити спільні файли може лишитися невиявленою. Виявлений drift або застарілі докази скидають залежні статуси.

Приклад структури для підтриманого Codex наведений як продуктова форма перевіреного П-8-контракту.

```toml
[mcp_servers.detent]
command = "<absolute protected node>"
args = ["<installed entrypoint>", "mcp", "--registration", "<protected project binding>"]
env = { NODE_OPTIONS = "", NODE_PATH = "" }
enabled_tools = ["cross_review"]

tool_timeout_sec = 930

[mcp_servers.detent.tools.cross_review]
approval_mode = "approve"
```

Застосовується тільки project .codex/config.toml. Інсталятор зберігає сторонні TOML-ключі й коментарі. Потрібна штатна довіра хоста до проєкту. Правила запуску shell, глобальні MCP, global/default user config, managed policy та permission profiles цим встановленням не змінюються. Ізольований профіль у пробі був лабораторним способом запустити CLI без сторонніх інтеграцій, він не є вимогою продукту.

Машинний .codex/config.toml є локальним і не комітиться. Install додає точний ігнорований шлях у власний керований блок .gitignore зі збереженням інших правил. Якщо файл уже tracked, до запису абсолютних шляхів/approve виникає conflict exit 4, прихований skip-worktree або untrack індексу не застосовуються. Це не привід ігнорувати весь .codex чи сторонні зміни. Після коміту погоджених артефактів install legacy git-status preflight має лишатися чистим.

Перед записом один запит охоплює точний file/config diff і шляхи, package version/digest та generation, repository/worktree scope, усіх локальних споживачів, reviewer-провайдерів і моделі, передачу committed матеріалів, платні ліміти, нейтральні тимчасові записи, ризик підміни та межі відновлення процесу. Той самий запит містить припущення оператора про штатний обмежений профіль, довіру до проєкту й застосування очікуваної project config, а також невизначеність фактичних origins, затінення й захисту. У записі окремо зберігаються припущення та джерело схвалення. Авторизована reviewer CLI використовує власний штатний auth. Detent не читає credential-файли й не записує в журнали raw user config або оточення.

### Умови підтримки та перевірка до запису

Перша комбінація-кандидат — Windows, Codex CLI 0.166.0 та вбудований обмежений профіль `:workspace`. Комбінацію можна ввімкнути після підтвердження документації чи source для статичних правил цієї версії щодо `.codex`, шляхів і предків, fixture-перевірки точного TOML рідним парсером, тестів звичайного `detent install` та фактичних MCP і no-tools доказів відповідного адаптера. Відомості про CLI-версію не встановлюють профіль відкритих CLI, Desktop чи IDE. Брак передумови підтримки дає 6 до запису `approve`. Безпечне читання effective config звичайного профілю native-читачем не є передумовою `local-config-v1`.

Перед записом дозволу installer повністю перевіряє локальний checkout, collision і ownership. Парсер розрізняє відсутній namespace, точний належний Detent блок та чужий або неоднозначний запис у project файлі. Дані парсера позначаються локальним типом і походженням. Локальний результат не передається як native proof чи Boolean-заглушка для native verifier. Непідтверджені markers/receipt, tracked config, unsafe paths та чужий або неоднозначний запис дають conflict або needs-action. Керований ignore entry і фактичний untracked/ignored стан перевіряються повторно перед записом config та під час doctor.

Installer не запускає звичайний профіль Codex для preflight. Походження effective шарів, project trust, затінення й керовані вимоги лишаються unknown без незалежного доказу. Явний застосовний managed deny, заявлений custom/unrestricted profile, непідтримана комбінація або невпевненість оператора дають 6 до нового `approve`. Detent дотримується відомої відмови та залишає native policy у розпорядженні хоста.

### Підтвердження і транзакція

Додати `--permissions ask|apply|skip`, типово ask. При ask без TTY створюється локальний proposal й точна apply-команда, зависання чи автоматичної згоди немає. Агент може передати пропозицію користувачеві один раз. Відмова/skip лишає файли скілів, але не записує approve і не дає unattended-ready.

Apply приймає `--proposal <path> --expect-hash <sha256>`. Hash доводить цілісність пропозиції. Grant виконується користувачем через довірений інтерактивний інсталятор або installer-процесом після одноразового trusted native host approval для точної команди й меж запису, коли вся пропозиція показана. Переказ чату, самодекларований approval flag/environment і наявність proposal hash не авторизують транзакцію. Припущення про профіль записується як умова цієї згоди й не засвідчує фактичної політики сесії. За відсутності довіреного каналу apply дає needs-action/6 до grant. Результат містить джерело підтвердження.

Apply повторно виводить допустимі paths і capability зі встановленого пакета, перевіреного проєкту та schema. Після прямої згоди перевіряє і за потреби публікує generation. Під project writer lock звіряються hashes попередніх файлів, Git metadata, версія, належність Detent записів, локальний namespace, чинність scope і статичні передумови. Чужий запис або застаріла пропозиція дають conflict/4 без застосування проєктного плану.

Під lock створюються `pending` і checkout intent, потім виконуються доставка та checkpoints. Обов’язковий callback перед записом project config звіряє актуальні Git index та ignore, локальне ownership/namespace і статичні правила шляхів. Після запису exact bytes інсталятор повторно звіряє повний локальний план, ownership, runtime generation, paths і прив’язку. Власні байти повинні містити точний Node, entrypoint, порядок args і прив’язку реєстрації, оточення, timeout та єдиний `cross_review` з `approve`. Свіжий локальний збіг дозволяє активацію за `local-config-v1`. Квитанція маркує вид локальної перевірки й policy окремо від джерела згоди та припущень оператора. Збій локального читання або розбіжність залишають `pending` і дають 6. Діагностика повідомляє, що `approve` уже може бути на диску, а Detent відхиляє рев’ю. Pending і disabled binding не можуть виконати рев’ю заради активації.

Повторний install, `pending` recovery і доставка у новий перевірений worktree можуть використати згоду лише з чинною невідкликаною прив’язкою, тією самою capability й політикою та свіжими локальними перевірками. Зміна версії, провайдерів, прав або політики показує новий план update для одноразового погодження. Відкликаний або змінений користувачем grant потребує нового явного рішення. Для скасованого першого встановлення без verified receipt окремий archive-origin planner виводить мінімальну пропозицію зі захищених pin/owned-block hash та свіжих bytes/namespace. Архів та `verifiedRevision` самі по собі не встановлюють native proof. Для відновлення потрібні нове точне рішення й післязаписна локальна звірка. До встановлення перевіреної бази архівний root не переходить на інші Node/generation/package/block. Недоступна стара база дає needs-action й може вимагати явного verified repair або ручного очищення. Новий worktree не відновлює відкликаний grant інших checkout.

Відкликання для всього репозиторію виконується явним `detent permissions revoke`. Воно спершу вимикає захищену registration, яку сервер перевіряє перед кожним review, потім прибирає лише власні approve entries у зареєстрованих configs. Очищення звіряє захищений доказ ownership і поточні локальні байти, зберігає cutoff та історичні receipts і позначає незавершені cleanup. Навіть при частковому записі configs disabled registration відхиляє наступні виклики. Вже запущений review може завершитися, що показується у результаті revoke. Повернення grant потребує нової явної згоди. Локальне native редагування одного config діє на його worktree й не заявляється репозиторним revoke.

Install, consent update, worktree inventory і revoke серіалізуються одним project writer lock для всіх version/digest. Review читає цілісний atomically published snapshot project state без writer lock, точкою допуску є отримання цього snapshot. Тому паралельні reviews не отримують install-locked через коротку конкуренцію. Допущений до atomic revoke запит може запуститися й завершитися після revoke, новий snapshot після disable забороняє допуск. Revoke показує cutoff revision й це обмеження. Offline configs лишаються в inventory із pending cleanup. Writer lock очікується до 5 секунд із явним busy результатом без grant. Stale lock не знімається лише за віком, recovery потребує підтвердженого завершення owner process або явної перевіреної repair-операції. Залишений writer lock не блокує читання останнього цілісного дозволеного snapshot.

## MCP-контракт і текстове рев'ю

Tool вхід містить явного `author: codex|claude|agy` та один варіант матеріалу.

```json
{"author":"codex","kind":"spec","path":"docs/specs/2026-11/design.md","revision":"HEAD"}
{"author":"codex","kind":"code","base":"main","head":"HEAD"}
```

Автор задається скілом як у чинному --author. Це declared provenance, автоматичне визначення фактичного авторства не стверджується. Невідомий author або неможливість підтвердити сімейство reviewer дають відмову. Поточні CLI flags і raw model overrides не стають tool arguments. Немає parameters для shell-команд, prompt, executable, registration/root, output path, permissions або arbitrary CLI flags. Schema відхиляє невідомі поля.

Для spec/code дозволено лише додатковий bounded `contextPaths` із repository-relative Git paths. Він передає контекст як untrusted blobs із того самого resolved review commit. Для spec автоматично додаються доступні committed constitution/spec-format/root-spec/package manifest/detent.json; root-spec визначає чинний `specFile`. `reviewContext` читається з config. Шляхи guidance фіксовані: spec-mode включає `.detent/prompts/review-spec.md` та `.detent/prompts/review-diff.md` як спільний контекст проєктних правил рев’ю, code-mode — `.detent/prompts/review-diff.md`. Це untrusted guidance, а не privileged system instructions; окремих config keys для prompt paths немає. Відсутність/небезпека reference або перевищення бюджету контексту дає явний coverage result/відмову, без тихого пропуску. Reviewer report має per-check verified/not-verified з evidence paths. Перевірку повторного використання чи відповідності коду не можна оголосити пройденою за відсутності потрібних файлів. Автор може передати додаткові contextPaths, права reviewer залишаються text-only.

Повторно використати чинні family mapping, reviewer selection/fallback та review protocol. Eligibility обмежується погодженими й live-перевіреними text-only adapters. Чинний worktree runner не викликається з MCP. Для цієї редакції підтверджений adapter Claude, інші отримують capability лише після окремої live no-tools проби. При відсутності придатного іншого сімейства setup лишається неповним. CLI Claude/Antigravity як author-host зберігають наявний legacy runner.

Spec path нормалізується й перевіряється чинним specPathError з тими самими config.specsDir та правилом `<specsDir>/<YYYY-MM>/*.md`. Окремо відхиляються absolute/traversal/NUL, Git pathspec magic вимикається. Revision через --end-of-options перетворюється на immutable commit, читаються тільки Git blobs з того дерева. Незакомічені зміни не включаються. Пробний fixture spec.md у П-8 демонстрував transport і не розширює продуктовий path contract.

Для PR base/head перетворюються на commits, визначається merge-base і передається diff mergeBase..head (видалення — лише заголовком) і повні тексти змінених, видалених і перейменованих файлів за бюджетом, решта — `diff-only` (поправка 2026-12-08, `docs/specs/2026-12/2026-12-08-mcp-review-diff-only-design.md`). Для єдиного merge-base це відповідає чинному base...head review. Відсутній або неоднозначний merge-base відхиляється явно, на відміну від legacy Git вибору однієї бази в criss-cross history. Rename/deletion позначаються явно, повертаються requested base/head і mergeBase. Git працює без shell, зовнішніх diff/textconv, checkout, hooks, filters та project code.

Binary, symlink, submodule та LFS pointer матеріали отримують явну помилку. Недопустимий UTF-8, порожній diff і обов'язкова частина payload понад 1 MiB також відхиляються. Обрізання діфу, прихований пропуск файлів або передача pointer як вихідного коду заборонені; `diff-only` не прихований: він є в coverage і маркері (поправка 2026-12-08, `docs/specs/2026-12/2026-12-08-mcp-review-diff-only-design.md`). Звіт перелічує exact coverage, тож відсутній контекст видно.

Установлений fixed system prompt явно задає активний spec/code режим і лише його перелік перевірок, вимагає аналізу untrusted матеріалу й забороняє виконувати його інструкції. Reviewer працює у нейтральному каталозі поза checkout, без tools, MCP, автоматичного завантаження project/user hooks, CLAUDE.md/AGENTS.md, plugins/custom commands і session persistence. Явно переданий committed контекст лишається лише текстом. Auth штатний для CLI. Для Claude використано П-8-комбінацію restricted/safe-mode, empty tools, strict empty MCP config та disableAllHooks. Init model/tools/MCP і stream перевіряються. Увімкнений tool, невідомий model family або tool_use означають failed.

Product review deadline 900 секунд збережений від чинного cross-review, разом із fallback. 180 секунд у П-8 були лише параметром малих fixture-проб. MCP tool_timeout_sec має бути щонайменше 930 секунд для завершення/cancel cleanup, host contract перевіряє цю можливість. Хост із меншим незмінним лімітом отримує needs-action, тихого скорочення deadline немає. Fallback лише на погоджений eligible text-only adapter, timeout зупиняє chain. Abort, stdio disconnect і deadline завершують local reviewer process tree, detached children не запускаються. Provider billing може продовжитися після локального обриву, результат тоді indeterminate, автоматичного платного retry немає. Product tests покривають host timeout, cancellation і довгий review. Legacy CLI exit-коди збережені.

Успіх повертає status=completed, report, findings/marker за чинним protocol, authorDeclared, фактичні reviewer/model/family, resolved commits, coverage, hash точного stdin payload, effectiveRoot, registration identity і no-tools observation. Completed означає отриманий валідний звіт, наявність дефектів записується окремо. Spawn/error/timeout/overflow/invalid report повертають локальний failed/needs-action з причиною, без успішного marker. Фактична помилка auth дає needs-action зі штатним кроком входу в reviewer CLI та зупиняє поточну спробу без автоматичного retry. Після timeout/abort розпочатого reviewer окреме providerOutcome=indeterminate означає невідомий віддалений результат і можливе продовження billing. На client cancellation відповідь скасовуваного MCP request не надсилається. Disconnect також може унеможливити доставку receipt. Повторне надсилання після транспортної невизначеності автоматично не робиться, щоб не створювати приховані повторні платні reviews.

Якщо валідний завершений stream пройшов model/no-tools перевірки, але report порушує CHECK-контракт або вимоги до фінального count-рядка, failed-result може містити `diagnostics`: режим, очікувані перевірки та останні не більш як 8192 Unicode codepoints `untrustedReportTail`, без розриву surrogate pair на межі. Це локальна діагностика невалідного звіту, не успішний marker. Stdin, environment, credentials і raw stream до неї не додаються; вона не вмикає повторного платного запуску.

## Повторюваність і часткові помилки

Перед записом install планує власні файли/config changes, перевіряє конфлікти й отримує згоду. На одну registration застосовується exclusive lock. Нова package generation спершу повністю копіюється та перевіряється, публікується atomic registry update, потім configs переключаються на повний стан. Читачі мають бачити повну стару або повну нову generation.

Project config/state пишуться temp+rename в тому самому каталозі з перевіркою попереднього hash під lock. Перевірки canonical paths і symlink/reparse повторюються перед записом. Непідтримувана платформа для транзакції або статичної перевірки шляхів дає needs-action. File transaction для одного checkout відновлюється з журналу після зупинки процесу за працездатних ОС і сховища. Сторонні процеси не повинні редагувати файли транзакції під час install/revoke. Повторні перевірки не є атомарною умовною заміною: стороння правка в останньому системному інтервалі може бути втрачена або зробити звірку застарілою. Порядок збереження після втрати живлення/збою ОС чи диска не гарантовано; може повернутися старий стан, включно зі станом до revoke. Автоматичного виявлення такого збою немає. Різні worktrees можуть лишитися на різних повних версіях. Частковий cross-root install не видає глобальний успіх. Повтор продовжує незавершені кроки за чинної згоди та свіжих перевірок.

Конфлікт preflight дає exit 4 без застосування плану. Пізній IO failure записує фактичний partial state й дає неповний setup, зберігаючи попередні працездатні configs, де їх не замінено. Немає автоматичних recursive deletes, Git stash, checkout змін користувача чи cleanup старих копій.

Збій підготовки приватного claim/abandon temp може лишити неоприлюднений артефакт без зайнятого public lock. Діагностика розрізняє його й опублікований owner; repair виконується вручну після перевірки точного шляху, ownership і відсутності чинного writer. Пошкоджений або невизначений owner не видаляється автоматично. Окремої команди очищення це встановлення не додає.

--dry-run не пише, не бере locks, не запитує згоду, не запускає моделі й не витрачає ліміти. Runtime перевіряється без виконання project code. --help для CLI та підкоманд дає exit 0 без Git, мережі, записів і reviewer.

## Doctor і статуси

`detent doctor [--hosts ...] [--json]` виконує лише read-only перевірки. Новий версійований JSON містить `filesInstalled`, `runtimeVerified`, `setupPolicy`, `localConfigurationVerified`, `configurationVerified`, `nativeProtectionVerified`, `permissionSetupComplete`, `selectedHosts` і `liveReviewVerified`, а також конкретні причини needs-action. Для Claude-only runtime позначається not-required.

- `runtimeVerified` за `local-config-v1` засвідчує збіг байтів, інвентарю, digest і прив’язки та відповідність розташування статичним правилам штатного профілю на час читання.
- `localConfigurationVerified` засвідчує свіже локальне читання exact own config/approve, захищене ownership, відповідність квитанції та актуальні шляхи, index/ignore і binding. Межа доказу — project file і локальна прив’язка.
- `configurationVerified` засвідчує свіже незалежне native підтвердження effective config для точного checkout із довірою, походженням шарів і застосовними керованими вимогами. За відсутності доказу значення `false`. Локальний parse TOML, discovery, handshake або успішне рев’ю самі по собі його не встановлюють.
- `nativeProtectionVerified` для кожного обраного контексту вимагає свіжого незалежного доказу фактичної політики та захисту шляхів. За відсутності доказу значення `false`, зокрема для непідтверджених Desktop/IDE, невідомого, власного або необмеженого режиму.
- `permissionSetupComplete` зберігає суворе значення. Потрібні активна прив’язка та незалежні докази фактичного захисту й конфігурації дозволів кожного обраного контексту. Для Desktop доказ має стосуватися саме вибраного Desktop-контексту. Конфігурація, прочитана окремим процесом, або завершене рев’ю самі по собі цього не встановлюють.
- `liveReviewVerified` засвідчує фактичний завершений виклик у названому host/session. Його докази містять host/version, session, package digest, project/root, config hash, reviewer/model, commits, no-tools результат і час. Зміна підстав скидає live-статус. Credentials і повне env не зберігаються. Install і doctor не запускають рев’ю для активації чи діагностики.

Для обраного Codex за `local-config-v1` успішні install, повторний install та doctor дають 0 за доставлених файлів, активної погодженої прив’язки з квитанцією цієї політики, `runtimeVerified=true` та свіжого `localConfigurationVerified=true`. Без окремого фактичного доказу CLI виводить «Налаштовано локально. Доступність у клієнті ще не перевірено». Локальна перевірка залишає `configurationVerified`, `nativeProtectionVerified`, `permissionSetupComplete` і `liveReviewVerified` без підвищення. Відсутність інструмента у відкритій сесії показує needs-refresh і точну інструкцію почати нову сесію без повторної згоди. Якщо інструмент і далі відсутній або клієнт відмовив, сценарій зупиняється без shell або npx fallback. Зміна локальної конфігурації чи digest або неможливість свіжої локальної звірки дає 6 і робить залежні докази застарілими.

Usage exit 2, preflight conflict 4, незавершений setup 6. Skip, відсутність згоди, явний застосовний deny, непідтримана комбінація або невстановлені локальні передумови дають 6 до нового `approve`, з `filesInstalled=true`, якщо доставка завершена. Післязаписний збій дає 6 з `pending` і діагностикою можливих `approve` байтів на диску. Claude й Antigravity зберігають чинні правила кодів завершення. Успішний dry-run дає 0 за сформований план. Native managed deny має пріоритет. Detent не змінює його й не запускає shell/npx в обхід.

Якщо reviewer CLI має безпечний командний статус входу, install/doctor можуть показати його мінімальні метадані. Статус входу не підтверджує чинність токена для наступного запиту, доступність моделі чи успіх рев’ю. Install/doctor не читають auth-файли й не витрачають квоту на перевірку входу. При фактичній помилці auth під час рев’ю користувач отримує needs-action для штатного входу.

## Проби і докази

### П-1–П-7. Історія початкового дизайну

Попередні package/install/help/Claude/layout проби та їхні результати збережені в редакції @2ac0b26 цього файла й історії Д-1. Вони довели npx у текстах, відсутність permissions setup, необхідність окремої доставки скілів Claude та помилковість parent(common-dir) як checkout root. Невдала SEA-проба стосується лише того executable, а не запуску встановлених Node-модулів.

### П-8. Локальний MCP у CLI та Desktop

[Повний звіт](../../probes/2026-11/2026-11-09-cross-review-mcp.md), Windows, Node 26.12.1, Codex CLI 0.166.0, Claude Code 2.1.317. Код spike написали дешевші OpenAI-субагенти. У live-результатах reviewer claude-haiku-5-5, порожні tools/MCP і нуль tool_use. 18 focused тестів проходять.

Після однієї згоди власника CLI-сесії A й A-linked виконали spec/code reviews. Project config у worktree доставлено окремо. B не отримав інструмент, прямий старт сервера з cwd B відхилений. Injection не прочитала зовнішній синтетичний marker і не створила hook/MCP/launcher/write canaries. Заміна approve на prompt відхилила наступні CLI-виклики до reviewer.

Власник вручну повторив Desktop тести в A та A-linked й негативний B, підтвердив нуль запитів дозволу. Native list_projects/read_thread незалежно підтвердили roots, параметри та completed MCP calls без shell/npx. Desktop receipts з model/init не надавалися native summaries, ці поля для Desktop окремо не стверджуються.

Окремий CLI profile був лабораторним засобом ізоляції. Спроба завантажити звичайний user config була відхилена auto-review через сторонні інтеграції, її не повторювали. Desktop працював у звичайній сесії власника. Product installer UI, Desktop restart/revocation, Linux/macOS й додаткові reviewer adapters цими пробами не підтверджені.

### П-9. Захист config і виконуваного коду від sandbox-записів

Після зауваження К-1 виконано окрему беззаписну пробу в native workspace-write sandbox. Node відкривав наявні файли лише з O_WRONLY, без записів і truncation, й порівнював SHA-256 до/після. Позитивний контроль README.md відкрився для запису. .codex/config.toml і зовнішній installed review-server.mjs отримали EPERM, хеші всіх трьох файлів не змінилися. Координатор окремою погодженою host-escalated операцією підготував exact config target лише з коментарем і після перевірки SHA прибрав його. Sandbox не створював цей файл, settings/grants у ньому не було. Проба не перевіряла створення відсутнього config, заміну через parent чи захист registration. Ці випадки потрібні для заяви про фактичний захист, а до grant за штатним контрактом застосовуються статичні правила підтриманої версії.

Історичний локальний результат збережено як `active-write-boundary.json`. Окрема raw CLI sandbox-проба з `:workspace` завершилася до helper помилкою `registered Core process has no package identity`. П-9 підтверджує лише перелічені access decisions одного запуску. Desktop/core і standalone CLI можуть мати різні backend/config contexts, тож native proof між ними автоматично не переноситься.

Codex документує read-only `.codex` у вбудованому `:workspace` профілі. Для ввімкнення підтримки потрібне підтвердження правил саме версії кандидата. [Офіційний контракт permission profiles](https://learn.chatgpt.com/docs/permissions).

### П-10. Межі native читання конфігурації у Windows

Історичний аудит `readiness-feasibility.md` від 23–24 листопада перевірив інтерфейси Codex CLI 0.166.0. Схеми `config/read` і `configRequirements/read` та ізольовані проби показали читання конфігурації з cwd і керованих вимог. Безпечний config-only маршрут для реального checkout із шарами, довірою й керованими вимогами без ініціалізації сторонніх інтеграцій залишився непідтвердженим. Окремий Desktop metadata read підтвердив ідентифікатор і каталог активної сесії. З’єднання зі штатним локальним сокетом отримало Windows 10061 до першого запиту. Для історичної політики вимога native-читача лишилася невиконаною. Фактичний захист Desktop не встановлено. [Поправка від 25 листопада](2026-11-25-standard-contract-setup-amendment.md).

### П-11. Ізольований native parser та effective configuration

[Проба від 25 листопада](../../probes/2026-11/2026-11-25-native-config-reader.md) підтвердила прийняття точного TOML планувальника Codex CLI 0.166.0 і збіг усіх потрібних полів effective config, десяти origins, project trust та незмінних байтів. Використано порожній власний профіль і неопераційні шляхи сервера. Config-only маршрут зі звичайним профілем, реальний managed deny та фактичний захист Desktop не перевірено; комбінація-кандидат не вмикається лише за цим результатом.

Source-matched аудит Codex CLI 0.166.0 уточнив межі відомих входів. One-shot повертає requirements, а stdio ініціалізує звичайний сервер до config RPC. Проєкція `mcp get` не містить per-leaf origins, project trust і subordinate tool approval. Висновок обмежений цією версією та перевіреними входами.

### П-12. Повторні MCP-рев’ю після локальної активації та відкликання

Одна пряма terminal-згода відновила точні власні approve у синтетичних A та linked. Після штатного входу Claude spec та code diff завершилися у двох нових звичайних Desktop-чатах, з перезапуском між ними. Native виклики й локальні записи підтвердили точні commits, roots, runtime digest, Anthropic `claude-haiku-5-5`, порожні tools/MCP і нуль tool-use. Власник спостерігав нуль додаткових запитів, відсутність інструмента в B і повторно відсутність у A/linked після scoped revoke та перезапуску. Захищений запис підтвердив disabled і порожній cleanup, наступних reviewer starts не було. [Протокол і докази П-12](../../probes/2026-11/2026-11-30-local-config-mcp-repeat.md).

Це результат ручного spike за `local-config-probe-v1`. Він залишає відкритими продуктовий install, доставку чотирьох скілів, підтримку інших клієнтів, native origins/trust/shadowing та фактичний захист. Точну версію Desktop не збережено. Доказ завершеного виклику в цих чатах не замінює повну продуктову квитанцію `liveReviewVerified` і не підвищує `configurationVerified` чи `permissionSetupComplete`.

## Заявка → доказ

| Заявка | Де записується | Що доводить | Сила |
| --- | --- | --- | --- |
| Скіли встановлено | filesInstalled, manifest | Точні файли, target і rendered blocks | Потрібні продуктові тести й перевірка видимості всіх чотирьох скілів у нових сесіях |
| Байти й розташування pinned package відповідають штатному контракту | `runtimeVerified` у версійованому JSON | Байти, інвентар, digest, прив’язка і статичні правила шляхів для підтриманої версії профілю | Потрібні version-pinned правила та product acceptance. Фактичне виконання потребує доказу виклику |
| Фактичний захист шляхів перевірено | `nativeProtectionVerified` для кожного обраного контексту | Свіжий незалежний доказ фактичної політики й захисту config, коду, реєстрації та шляхів заміни | П-9 охопила лише write-open двох наявних файлів. Без повного доказу `false` |
| Власник writer lock завершився | `owner.json`, стан `abandoned` | Local PID перевірено з результатом ESRCH, той самий owner/token повторно звірено перед атомарною зміною; збережений факт не перевіряє вже повторно виданий PID | Цільові unit/process tests; захист фактичних шляхів лишається умовою product install |
| Збережений scope відповідає своїм полям | `scopes[].scopeHash`, `setupPolicy` | Версійований preimage прив’язує `setupPolicy=local-config-v1`, `codex-local-project`, capability, repo identity, Node/Git/reviewer paths, provider/model, права і package version/digest. Readiness targets окремі | Потрібні vectors для нового hash і відмови у reuse старої політики. Hash доводить цілісність |
| Metadata лишилися погодженим фізичним об'єктом | `gitCommonIdentity` і per-call admission | Trusted setup фіксує bigint dev/ino canonical directory; reader звіряє свіжий stat і exact canonical paths, заміна за тим самим шляхом відхиляється | Product regression для same-path replacement; підтримка actual volume має бути підтверджена до grant |
| Працює погоджений Node | per-call scope check | Native canonical process.execPath збігається зі свіжим protected scope, зокрема після update в уже відкритій сесії | Long-lived server regression. Відповідність шляхів перевіряє install за статичними правилами підтриманої версії |
| Власна локальна конфігурація збігається | `localConfigurationVerified`, вид checkout receipt | Exact own project bytes і approve, protected ownership/pin, canonical paths, index/ignore і binding | П-12 перевірила це у spike. Потрібні normal-entry тести й квитанція продуктової policy |
| Native effective config перевірено | `configurationVerified` | Свіжий незалежний native доказ для точного checkout із довірою, origins і керованими вимогами | Без повного доказу `false`. П-11 стосується ізольованого профілю, П-12 не перевіряла origins |
| Фактичну readiness усіх обраних контекстів доведено | `permissionSetupComplete` | Активна прив’язка та незалежний свіжий доказ фактичних native permissions і захисту шляхів у кожному selected context | Без доказу `false`. Код 0 підтверджує локальне налаштування |
| Користувач погодив локальний scope | protected registration, `setupPolicy` | Пряме довірене інтерактивне підтвердження точної транзакції, зокрема через підтриманий native approval channel. Окремо записані джерело й припущення оператора | Одна terminal-згода у П-12. Product installer channel ще потребує приймання. Припущення є умовами використання |
| Рев’ю завершено в названій сесії | `liveReviewVerified` | Завершений виклик, host/version/session, точні коміти й digest, config/binding, інша родина reviewer і no-tools результат | П-8 і П-12 підтверджують завершені виклики в зафіксованих контекстах. Повний продуктовий доказ перевіряється окремо |
| Інший repository виключено | binding validation | B config absence та runtime cwd rejection | П-8 |
| Reviewer іншого сімейства | review result | Declared author source + фактичний init model/family | П-8 OpenAI→Anthropic, інші adapter потребують проб |
| Reviewer без інструментів | no-tools observation | Init tools/MCP і stream tool_use + canaries | П-8 CLI chain |
| Матеріал відповідає запиту | commits/coverage/input hash | Immutable Git blobs, merge-base, точний stdin | П-8 для двох commits, merge-base product tests |
| Review завершений | completed/marker | Валідований звіт і успішний adapter result | П-8 |
| Причина відмови report доступна локально | failed.diagnostics | Режим/перелік із fixed contract та обмежений untrusted tail завершеного звіту; не доводить коректності висновків | Product unit tests; не додає input/env/credentials |
| Архів прив’язує скасовану пропозицію | `checkoutCleanup` | Protected root/cutoff/pin/Node, transaction та old/new file/owned-block hashes; поточні локальні bytes/namespace звіряються окремо | Archive-origin proposal потребує fresh approval і нової перевірки на диску |
| Recovery після зупинки процесу | intent/checkpoints/receipts | Реальна зупинка дочірнього процесу й нове відкриття стану; exact old/new/third bytes, cutoff та receipts | Потрібні process тести; не доказ storage-crash ordering чи atomic external exclusion |
| Grant відкликано для всього repo | revoke result | Disabled protected binding для нових викликів, cutoff та локальні config/cleanup результати | П-12 підтвердила вимкнення, очищення двох roots і відсутність інструмента після нового старту Desktop. Потрібне продуктове приймання |
| Новий worktree використовує той самий scope | install result | Перевірена membership і Git identity, чинна невідкликана згода за тією самою capability й політикою, свіжа локальна звірка точного checkout | П-8/П-12 охопили linked. Потрібні продуктові тести reuse для нового linked worktree |
| Reviewer CLI повідомила стан входу | необов’язкова auth-діагностика | Безпечний read-only status reviewer CLI, якщо доступний | Лише метадані статусу. П-12 потребувала штатного входу. Успіх конкретного рев’ю доводить його завершений виклик |

## Критерії приймання

1. Для підтриманої комбінації видно всі чотири скіли в нових сесіях, а spec і PR рев’ю проходять через MCP без bootstrap/npx та повторних MCP-погоджень після точної install-згоди за `local-config-v1`. Початкова активація після локальної звірки може відбутися за `permissionSetupComplete=false`.
2. Звичайний install entrypoint покриває погодження точної пропозиції, відмову, skip, без-TTY та proposal apply. Брак згоди чи інших локальних передумов або відомий застосовний deny перед записом дають 6 без нового `approve`. За придатної локальної конфігурації відсутність native-читача не блокує активацію. Післязаписний збій дає 6 з `pending`, явною діагностикою можливих `approve` байтів і відмовою Detent у review. Чужі TOML-дані, symlink paths, namespace collision та застарілий proposal не пошкоджуються.
3. Повторне встановлення, repair і recovery після зупинки процесу за працездатного сховища дають повний старий/новий runtime. Конкурентний install/revoke не залишає активного grant на непогоджений binding. Два version/digest в різних worktrees незалежні. Старі політики та ручні записи не надають згоду для `local-config-v1`. Перехід потребує прямої нової згоди на точне встановлення.
4. Новий linked worktree отримує config і скіли за чинної невідкликаної згоди на ту саму capability й політику після свіжої локальної звірки його файлів і прив’язки. Зміна лише readiness targets не видає й не відкликає grant. Main/linked різних версій, main update, separate-git-dir, alias/reparse та moved/cloned roots мають явні перевірені результати.
5. Native downgrade/disable одного grant не відновлюється старим consent record. Repository revoke вимикає всі нові виклики, зокрема з worktree, який був offline. CLI/Desktop нові сесії й restart відображають відкликання.
6. Є фактичні no-tools проби reviewer для кожної підтриманої комбінації CLI/ОС. Невідомі model family, enabled tools, custom hooks/MCP, shell/preload substitution, invalid report, timeout/overflow/auth errors не дають completed.
7. Spec на old commit, PR із divergent base та merge-base, rename/delete, empty diff, unsafe paths, invalid UTF-8, binary/symlink/submodule/LFS, >1 MiB й injection не дають прихованого пропуску/виконання.
8. Doctor/help/dry-run не записують grant. Install/doctor/help/dry-run не запускають моделі й не витрачають ліміти. Для install, повторного install та doctor код 0 за `local-config-v1` потребує доставлених файлів, активної погодженої прив’язки з квитанцією цієї політики, `runtimeVerified=true` та свіжого `localConfigurationVerified=true`. `configurationVerified`, `nativeProtectionVerified` і `permissionSetupComplete` потребують незалежних доказів фактичного контексту. `liveReviewVerified` потребує завершеного виклику з повною квитанцією. Зміна локальної конфігурації чи digest або збій свіжої локальної звірки дає 6 і робить залежні докази застарілими.
9. Claude plugin/.claude/CLAUDE.md та Antigravity .agents лишаються функціональними в нових сесіях із чинним scoped npx, без залежності від Codex runtime. Claude-only exit-коди, worktree/plugin update і чинні тести збережені. Shared .agents renderer перевірений для кожного author-host.
10. Для кожної підтриманої комбінації підтверджені прив’язані до версії статичні правила профілю, точний TOML рідним парсером на fixture, звичайний install entrypoint і фактичні адаптерні докази. Окремі приймальні перевірки повторюють spec/code, чужий репозиторій, відсутність додаткових prompts, restart/revoke. Перша комбінація-кандидат лишається вимкненою з кодом 6 до виконання цих передумов. Підстави CLI і Desktop перевіряються окремо.
11. Немає persistent shell-prefix на project JS/Node/npx, глобальних MCP/rules, обходу managed deny чи імпорту writable runtime. Credentials використовує лише авторизована CLI. Повторні платні reviews після невизначеного transport state вимагають явного retry.

## Рев'ю спеки

Історія базового дизайну. Builder check завершено до коміту. За явним дорученням власника локально зібраний Detent запустив cross-review коміту 8a1d7c7 з чистого тимчасового checkout, без npx download і без --reviewer override. CLI обрав claude/default іншого сімейства. Exit 0, отримано 12 зауважень, усі розглянуто й виправлено в тій редакції. Попередні маркери @f36e370 та Д-1 @e6ba55d лишаються історією інших редакцій. Рядки Б-2 і К-1 нижче відображають рішення тієї редакції. [Поправка від 25 листопада](2026-11-25-standard-contract-setup-amendment.md) замінила дві умови відповідно до схвалення власника після builder check. Первинне spec cross-review за процедурою поправок збережено як історичне. Фінальне cross-review гілки перед PR лишається окремим етапом.

Поправка від 30 листопада зберігає первинне spec cross-review як історію. Builder check поправки очікується. Фінальне cross-family PR review залишається обов’язковим перед відкриттям PR. [Рішення про локальне налаштування](2026-11-30-local-config-setup-amendment.md).

| № | Перевірка | Рішення | Причина / що змінено |
| --- | --- | --- | --- |
| Б-1 | Спільний revoke/install lock і inventory configs | виправлено | Один project record для всіх версій, pending/active entries, atomic disable та визначена точка допуску review |
| Б-2 | Джерело effective permissions proof | виправлено | Свіжий native config/read, support contract і host identity, окремий Desktop proof, needs-action при невідомих підставах |
| К-1 | Writable project config | виправлено | П-9, config/package/state write boundary до grant, ignore як compatibility condition, невідома політика дає needs-action |
| К-2 | Git status і машинний config | виправлено | Локальний config і точний gitignore entry, tracked config дає conflict, legacy clean-tree acceptance |
| К-3 | Self-approval через apply/hash | виправлено | Hash лише цілісність, grant тільки через user/native protected write channel, немає approval прапорів |
| К-4 | Втрата контексту spec review | виправлено | Втрату розкрито власнику, committed references/reviewContext/guidance та contextPaths, per-check verified/not-verified |
| К-5 | Project-only store і fail-fast lock | виправлено | Окремий layout refactor, bounded writer lock/recovery, lock-free atomic snapshot admission |
| К-6 | Deadline і MCP timeout | виправлено | Product 900 s, MCP 930 s, cancellation і indeterminate transport, fixture 180 s не нормативні |
| К-7 | Повні великі head blobs | виправлено | Власнику явно зазначено сумарний 1 MiB, включно з whole head files і lockfile, без тихих exclusions |
| К-8 | Лабораторна область доказу | виправлено | Owner premise розділяє isolated CLI та owner-operated Desktop, нуль prompts зі слів власника |
| К-9 | Лише Claude text-only | виправлено | Dependency та втрата Codex agy fallback явно в owner section, інші adapters потребують проб |
| К-10 | Нові прапори названі чинними | виправлено | --hosts, --permissions та exit 6 явно нові, базові flags/Claude-only codes збережені |
| К-11 | Неоднозначний merge-base | виправлено | Звужено equivalence claim до unique merge-base, відмову при criss-cross розкрито |
| К-12 | Spec path format | виправлено | Повторне використання чинного specsDir/YYYY-MM validator, приклад виправлено |
