# Локальне налаштування проєктного дозволу Codex

Дата: 2026-11-30
Статус: затверджено. Власник погодив варіант Б 2026-11-29 за умови успішної проби. Умову виконано 2026-11-30.

Ця поправка визначає чинну політику `local-config-v1` у [базовій специфікації](2026-11-09-install-readiness-design.md). Проба використовувала окрему політику `local-config-probe-v1`. Продуктовий installer ще має реалізувати й пройти приймання нового контракту.

## Для власника

Мета — доставити всі чотири скіли та підтримати повторні рев’ю закомічених spec і PR через встановлену CLI іншої родини після однієї точної проєктної згоди. Вона охоплює всіх локальних споживачів спільної project config. `--hosts` визначає цілі перевірки. Оцінки власника й автора лишаються L.

**А. Зберегти обов’язкове native читання.** Без підтриманого config-only входу звичайного профілю інсталятор не записав би новий approve і повертав би 6. Для перевіреного Codex CLI 0.166.0 one-shot повертає requirements, stdio ініціалізує звичайний сервер до config RPC, а `mcp get` не показує походження значень, project trust або дозвіл конкретного tool — `[проба]`. Висновок стосується перевірених версії та входів. [П-10 і П-11](2026-11-09-install-readiness-design.md#проби-і-докази).

**Б. Локальне налаштування.** Після прямої згоди на точний diff інсталятор перевіряє власні project-файли, статичні правила шляхів, встановлений runtime і прив’язку Git, потім активує дозвіл. Доступність у конкретному клієнті перевіряється окремо після refresh або в новій сесії. 2026-11-29 власник відповів «Згоден з пропозицією Б, але виглядає так, що треба спочатку зробити пробу». Після однієї прямої згоди П-12 підтвердила два завершені рев’ю у звичайних Desktop-чатах A і linked, нуль додаткових запитів за спостереженням власника, ізоляцію B та scoped revoke — `[проба]`. [Звіт П-12](../../probes/2026-11/2026-11-30-local-config-mcp-repeat.md).

Після коду 0 клієнт може не показати інструмент або запитати підтвердження. Якщо інший шар затінив команду чи ширші фактичні права дозволили підміну, для стороннього процесу не встановлені обмеження Detent щодо матеріалів, tools, витрат і відкликання. Передані матеріали й витрачений ліміт неповоротні. Оператор приймає припущення штатного обмеженого профілю, довіри до проєкту й застосування очікуваної project config. Власник зберігає погоджені межі стороннього редагування і відновлення після збою сховища. [Поправка про файлову публікацію](2026-11-28-process-recovery-amendment.md).

Окреме погодження точної install-транзакції потрібне для запису дозволу. Поправка зберігає область раніше наданих окремих дозволів на CLI-рев’ю. Обидва бюджети П-12 вичерпані. Цим рішенням не надано нових модельних запусків.

## Точний контракт

1. **Політика і scope.** Версійований preimage з `setupPolicy=local-config-v1` зберігає `codex-local-project`, exact project/Git identity, Node/Git/reviewer/provider/model, package version/digest і права. Нова policy дає новий hash. Старі standard-contract-v1/v2, selected-host, strict, prototype, manual і local-config-probe-v1 записи не авторизують нову policy. Перехід потребує прямої нової install-згоди. Manual schema 1 зберігає чинний read-only контракт.
2. **Передумови й згода.** Зберігаються source/package inventories, canonical physical paths та ancestors, runtime generation, actual Node, Git membership, version-pinned статичні правила профілю, репозиторні, тимчасові та writable exclusions, заборона імпорту project code і proof no-tools для reviewer adapter. Proposal показує exact own diff, scope споживачів, destinations, runtime pins, reviewer/model, передачу committed text, квоту, native-невизначеність і recovery межі. TTY, flags, env, чат і hash самі по собі не авторизують транзакцію.
3. **Доказ локальної конфігурації.** Парсер, exact bytes, pinned paths, index/ignore і protected ownership дають доказ про проєктний файл. Тип і походження цього доказу явно локальні. Чужий namespace, неоднозначність, tracked config, непідтверджені markers/receipt і unsafe paths дають conflict або needs-action. Installer не ініціалізує звичайний профіль Codex для preflight. Походження effective шарів, project trust, shadowing і керовані вимоги лишаються невідомими, якщо немає незалежного доказу. Явний застосовний managed deny має пріоритет. Хост зберігає контроль над native policy.
4. **Транзакція.** Після прямої згоди шлях проходить через package verify/publish, project lock, pending+intent, доставку та checkpoints. Callback перед записом config звіряє Git index, effective ignore, локальне ownership/namespace та статичні правила шляхів. Запис exact bytes супроводжується свіжою локальною перевіркою всього плану і прив’язки перед activation. У receipt окремо позначені policy, вид доказу, джерело згоди та припущення оператора. Збій після запису залишає pending/6 з поясненням, що approve може бути на диску.
5. **Поновлення й відкликання.** Повторний install, recovery і новий перевірений linked worktree використовують чинний невідкликаний scope лише за тією самою capability й policy та після свіжої локальної звірки. Повернення зміненого чи відкликаного approve потребує нової точної згоди. Protected ownership, cutoff, старі receipts і bounded cancellation proof зберігаються. Scoped revoke спершу вимикає registration і далі очищує точні власні локальні approve. Підстави очищення — protected ownership та поточні bytes.
6. **Статуси.** Версійований JSON додає `localConfigurationVerified`. Install, повторний install і doctor дають 0 за доставлених файлів, підтверджених runtime, binding і локальних config/approve, активного scope та квитанції `local-config-v1`. Без незалежного native доказу `configurationVerified` і `nativeProtectionVerified` залишаються false. `permissionSetupComplete` потребує незалежного доказу кожного обраного контексту. `liveReviewVerified` засвідчує завершений виклик із повною квитанцією конкретного host/version/session. Повідомлення до окремої фактичної перевірки: «Налаштовано локально. Доступність у клієнті ще не перевірено».
7. **Рев’ю й приймання.** Зберігаються committed-only input, fixed shell=false, family/model/no-tools перевірки, штатний auth і сумісність Claude/Antigravity без нових shell grants. Install/doctor не купують пробного рев’ю. Необов’язкові безпечні auth-метадані CLI не гарантують чинності токена чи доступності моделі. Фактична auth-помилка дає needs-action зі штатним кроком входу й без автоматичного retry. Відсутність або відмова tool у новій сесії зупиняє сценарій без shell/npx fallback. Продуктове приймання охоплює всі чотири скіли, звичайний install, spec/code, linked/B, відсутність додаткових запитів, restart/revoke і окремі докази для заявлених клієнтів.

## Заявка → доказ

| Заявка | Де записується | Що доводить |
| --- | --- | --- |
| Власна локальна конфігурація збігається | `localConfigurationVerified`, вид checkout receipt | Exact project bytes, ownership/pin, canonical paths, index/ignore і binding |
| Native effective config перевірено | `configurationVerified` | Незалежний підтриманий доказ effective layers, origins, trust і requirements для точного checkout |
| Фактичну готовність доведено | `nativeProtectionVerified`, `permissionSetupComplete` | Свіжий незалежний доказ фактичних permissions і захисту кожного обраного контексту |
| Рев’ю реально завершено | `liveReviewVerified` за host/version/session | Completed result, commits/digest/binding, фактичні reviewer/model і no-tools |
| Точну локальну транзакцію погоджено | scope/policy/hash, receipt | Пряма згода, джерело й припущення оператора |
| CLI повідомила стан входу | необов’язкова auth-діагностика | Мінімальні метадані статусу входу, якщо доступні через безпечний командний інтерфейс |

## Рев’ю поправки

Незалежний builder check Codex пройдено 2026-11-30. Питань для власника немає. Зауваження до legacy journal gate, локальної provenance квитанцій і застарілих handoff закриті в [core-плані](../../plans/2026-11/2026-11-30-local-config-integration-core.md); вони не змінюють погоджених меж. Первинне spec cross-review збережено в базовій специфікації за процедурою поправок. Фінальне cross-family review гілки перед PR обов’язкове.
