# Глава 18. Agent-Ready репозитории и агентное код-ревью

*Почему зрелость репозитория определяет потолок автономности агентов, как масштабировать AI code review и как остановить архитектурную эрозию.*

**Источники:** Stanford CS146S Fall 2025/2026 (Mihail Eric, Tomas Reimers / Graphite), Factory Docs (Agent Readiness), Cloudflare (`Orchestrating AI Code Review at Scale`), Greptile (`Beyond the Diff` & `Validation Bench`), SlopCodeBench (`scbench.ai`), Addy Osmani (`Agentic Code Review`).

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Какую проблему решает:** массовая генерация кода агентами переносит узкое место в **code review** (*Intent Debt*), а на длинной дистанции тихо разрушает архитектуру и раздувает функции («slop»).
> - **Главная идея:** потолок автономности задаёт не модель, а зрелость репозитория (**Agent Readiness**). Сначала ставьте детерминированные CI-гейты и лимиты сложности, затем — малошумное слоёное AI-ревью, и только потом подключайте человека.
> - **Что вы разберёте:** все 9 столпов готовности репо (Factory), мультиагентное ревью Cloudflare (7 специалистов + Coordinator), *Beyond the Diff* и инверсную маршрутизацию моделей (Greptile), метрики деградации `SlopCodeBench` и готовый CI-код.

---

## Зачем это бэкенд-инженеру

В классических исследованиях качества ПО, которые Томас Раймерс (CPO Graphite) цитирует в CS146S, **code review перехватывает 55–60% дефектов** против 25–45% у отдельных видов тестирования; плотность ошибок падает с **4,5 до 0,82 на 100 строк**, а классический кейс AT&T фиксировал +14% продуктивности и −90% дефектов. *(Оговорка: это исторические до-AI замеры на коде, написанном людьми; в курсе они служат базовым ориентиром важности ревью, а не точным прогнозом для PR от LLM 2026 года.)*

В эпоху coding-агентов экономика переворачивается. Эдди Османи формулирует сдвиг одной фразой: **«писать код стало дёшево, понимать его — нет»**. Возникает **Intent Debt** (долг намерения): код компилируется и проходит тесты, но у него нет человеческой истории рассуждений, которую ревьюер обычно считывает за секунды.

Если вручную вычитывать тысячи строк агентских PR в день, ревью неизбежно деградирует в формальное «LGTM» (*zero-review merges*). Бэкенд-ответ — **defense-in-depth** и **shift-left**:

1. **Сделать репозиторий Agent-Ready**, чтобы агенты получали мгновенный сигнал от типов, линтеров, границ модулей и локальных тестов ещё *до* открытия PR.
2. **Пропустить PR через малошумное слоёное AI-ревью**, которое бережёт внимание команды.
3. **Сфокусировать человека** на том, где его ROI максимален: бизнес-инварианты, границы доверия (`auth`, `billing`, миграции) и ответственность за прод.

> [!IMPORTANT]
> **Главное правило из CS146S:** *«Вы владеете кодом, который смержен и выкачен в прод — свалить ошибку на ИИ нельзя».* AI-ревью масштабирует внимание инженера, но не заменяет ownership.

---

## Что делает репозиторий Agent-Ready

Значительная часть «галлюцинаций» LLM вызвана не слабостью модели, а **неряшливой кодовой базой** (*messy repo*). Если в сервисе три паттерна доступа к Postgres, две одинаковые функции парсинга дат и тесты, требующие пяти контейнеров с секретами из Slack — агент начнёт угадывать и плодить четвёртый паттерн.

Отдельное преимущество для агентов дают **монорепозитории**: общий граф типов и контрактов (OpenAPI/Protobuf/JSON Schema), единый тулчейн и атомарные правки сразу в сервере, клиенте и интеграционных тестах.

### Модель Factory Agent Readiness: 9 столпов и 5 уровней зрелости

Фреймворк **Agent Readiness** от Factory.ai оценивает **инженерную готовность репозитория** по **9 столпам** и **5 уровням зрелости** (переход на следующий уровень требует прохождения **$\ge 80\%$** бинарных pass/fail критериев предыдущего):

- **Уровни:** `L1 Functional` → `L2 Documented` → `L3 Standardized` *(рабочий минимум для масштабирования агентов)* → `L4 Optimized` → `L5 Autonomous`.

### Чек-лист аудита (все 9 столпов Factory 1:1)

| # и столп Factory | Анти-паттерн (ломает агентов) | Agent-Ready стандарт (цель ≥ L3–L4) | Вес |
| :--- | :--- | :--- | :---: |
| **1. Style & Validation** | Споры о стиле в ревью и в промптах `AGENTS.md` | `ruff` / `golangci-lint` / `biome` + строгие типы (`mypy`/`tsc --strict`) + `pre-commit` / hooks | Высокий |
| **2. Build System** | «Запусти скрипт из README»; CI делает не то, что локально | Одна детерминированная команда (`make check` / `just verify`) совпадает с CI | Критично |
| **3. Testing** | Unit-тесты ходят в сеть или идут 8 мин; флаки 15% | Изолированные unit-тесты `< 10–15 с`, запуск одного теста по имени, zero network | Критично |
| **4. Documentation** | Пусто или устаревший `README` на 1 000 строк | Короткий `AGENTS.md` (40–100 строк) + актуальные ADR / OpenAPI | Средний |
| **5. Development Environment** | Нужен `.env.local` из лички коллеги | `.env.example`, `docker compose` / Testcontainers, идемпотентные сиды и моки | Средний |
| **6. Debugging & Observability / Code Quality** | `print()` вместо логов, циклические импорты, SQL из хендлеров | Структурированные логи, явные типы ошибок + архитектурные тесты (`import-linter`, `depguard`) | Высокий |
| **7. Security & Governance** | Нет `CODEOWNERS`, `main` без защиты, секреты рядом | Branch protection, `CODEOWNERS` на `auth`/`billing`/`infra`, secret scanning | Критично |
| **8. Task Discovery / Issue Tracking** | Задачи размазаны по чатам без критериев приёмки | Структурированные issues/спеки с явным `Out-of-Scope`, тегами и ссылками на код | Средний |
| **9. Product & Experimentation** | Нет feature flags и телеметрии влияния релиза | Feature flags, безопасный canary-раскат и базовые продуктовые/SLO-метрики | Низкий–средний |

> [!TIP]
> **Самый дешёвый тест на Agent-Readiness:** дайте свежему агенту с пустым контекстом задачу «добавь одно поле в API-ответ и проверь тестом». Каждое место, где он начал гадать команду, искать мок или спрашивать про окружение — дыра в инфраструктуре, которую выгоднее закрыть кодом в репо, чем очередной строкой в `AGENTS.md`.

---

## Агентное код-ревью: сильные стороны и слепые пятна

Опыт Graphite, Greptile и Cloudflare показывает чёткую границу возможностей AI-ревью:

| Категория проверки | Что AI-ревью делает **хорошо** | Что AI-ревью **систематически пропускает** |
| :--- | :--- | :--- |
| **Логика и edge cases** | Off-by-one, `None`/`null`-дереференсы, пустые коллекции, пропущенный `await` | Соответствие *продуктовому намерению*: код безупречен, но решает не ту задачу |
| **Конкурентность и ресурсы** | Утечки соединений/курсоров, очевидные гонки в goroutines / `asyncio`, check-then-act | Распределённые инварианты (ordering в Kafka, exactly-once между тремя сервисами) |
| **Безопасность** | Отсутствие `authz` в эндпоинте, SQL-инъекции, хардкод токенов | Логические **IDOR** (*Insecure Direct Object Reference* — доступ к чужим объектам подменой ID) в многошаговых флоу |
| **Контракты и совместимость** | Рассинхрон OpenAPI/Protobuf и кода, забытый `downgrade`, ломающее переименование | Неявные контракты с внешними потребителями вне репозитория |
| **Идиомы и архитектура** | Нарушение явных правил (`AGENTS.md` / Engineering Codex) | Негласная история решений («почему здесь нельзя кэш из-за GDPR-реплики») |

**Критерий качественного комментария:** вместо *«это не сработает»* хороший комментарий содержит (1) точную ссылку на файл и строку, (2) доказательство проблемы и (3) конкретный вариант исправления. Всё остальное — **false positive шум**, который быстро убивает доверие: инженеры перестают читать *все* комментарии бота, включая критичные.

---

## Архитектуры AI Code Review: от одиночного диффа к мультиагентным конвейерам

### 1. Почему ломается наивный single-pass review

Бот, который просто отправляет `git diff` в одну модель с промптом «найди все баги и замечания», страдает от трёх дефектов:

- **Размытое внимание:** одна модель пытается быть одновременно security-аудитором, DBA и стайлгайд-инспектором — и выдаёт поверхностные замечания вперемешку с мелочью.
- **Слепота вне диффа:** из патча не видно, что вызванный хелпер внутри цикла делает `N+1` запросов или что вызывающий код ждёт старый контракт.
- **Низкий SNR (signal-to-noise ratio):** из 18 комментариев 15 оказываются перефразированием очевидного.

> [!NOTE]
> **Не обязательно собирать свой оркестратор в первый день.** Для большинства команд 80% пользы на старте дают готовые GitHub Action / app-ревьюеры вроде **CodeRabbit**, **Greptile**, **Claude Code Review Action** или **GitHub Copilot Code Review**. Архитектуры Cloudflare и Greptile ниже полезны как ориентир, когда растут число репозиториев, требования к приватности или доля ложных срабатываний.

### 2. Мультиагентный паттерн Cloudflare (Coordinator + 7 Specialists)

В разборе **«Orchestrating AI Code Review at Scale»** (`blog.cloudflare.com/ai-code-review`, апрель 2026) Cloudflare описала CI-native систему на базе **OpenCode** (open-source терминального coding-агента), работающую на тысячах внутренних репозиториев:

- **Роутинг по уровню риска (`trivial` / `lite` / `full`):** для правок документации и опечаток 7 тяжёлых агентов не запускаются.
- **7 независимых специалистов:** Security, Performance, Code Quality, соответствие внутреннему **Engineering Codex** (свод инженерных правил и RFC), Documentation, Release Management и актуальность `AGENTS.md`.
- **Центральный Coordinator Agent:** собирает сырые отчёты, **дедуплицирует** пересечения, **отсеивает** мелочь и false positives и публикует **один структурированный комментарий** с вердиктом.

Главный принцип Cloudflare — **намеренная «тишина»**: лучше промолчать на 9 спорных мелочей, чем один раз потерять доверие инженеров.

```mermaid
flowchart TD
    PR["Pull Request / MR (diff + контекст репо)"] --> R{"Risk-Tier Router"}
    R -->|"trivial (docs / typo)"| SKIP["Fast-track: только CI-проверки (0 LLM)"]
    R -->|"lite (малый код-PR)"| L["3 специалиста: Security, Performance, Code Quality"]
    R -->|"full (high-risk / >300 LOC)"| F["Все 7 специалистов: + Engineering Codex/RFC, Documentation, Release Management, AGENTS.md Currency"]
    L --> C["Coordinator Agent (дедупликация, калибровка severity, отсев nits)"]
    F --> C
    C --> OUT["1 структурированный комментарий + вердикт (pass / request_changes / block)"]
```

### 3. Beyond the Diff и инверсная маршрутизация моделей (Greptile)

**Greptile** развивает выход за пределы диффа (*Beyond the Diff*). Вместо однократного чтения патча агент проходит цикл:

1. **Scope:** разбирает `git diff`, выделяет изменённые символы и контракты.
2. **Investigate:** итеративно ищет по графу кода, переходит к callers/callees (*multi-hop*), читает git-историю и выученные правила команды.
3. **Review:** публикует выводы только после накопления контекста зависимостей.

Два важных эмпирических наблюдения Greptile:

- **Инверсная маршрутизация моделей (Inverted Model Routing):** разные семейства моделей исследуют код по-разному (одни глубже — *depth-first*, другие шире — *breadth-first*). Если PR сгенерирован моделью A (например, Claude), Greptile направляет ревью в модель B (например, GPT), чтобы разорвать коррелированные слепые пятна.
- **Validation Bench вместо ощущений:** открытый бенчмарк Greptile *Validation Bench* (v0.1) содержит **>1 000 верифицированных багов** на сотнях реальных PR — правки промптов проверяются по реальным precision/recall, а не по двум удачным примерам.

### 4. Слоёное ревью по уровню риска (Addy Osmani)

Подход Эдди Османи связывает все слои в **Layered Supervision**, где внимание человека тратится пропорционально *blast radius*:

```mermaid
flowchart TD
    L1["Layer 1: Upstream Intent (Spec / Plan / Out-of-Scope)"] --> L2["Layer 2: Deterministic Gates (типы, линтер, тесты)"]
    L2 -->|"Fail"| FIX["Агент исправляет сам (0 минут человека)"]
    FIX --> L2
    L2 -->|"Green + evidence attached"| L3["Layer 3: AI-ревью (2 разных семейства моделей, inverted routing)"]
    L3 -->|"Critical / Required issues"| FIX
    L3 -->|"Чисто / только пояснения"| R{"Layer 4: Risk-Tiered Human Gate"}
    R -->|"Low: тесты, доки, мелкий рефактор"| AUTO["Быстрый skim / fast merge"]
    R -->|"Medium: бизнес-эндпоинт, ~100 LOC"| ONE["1 Senior review (архитектура и намерение)"]
    R -->|"High: auth, billing, миграции БД, crypto"| DEEP["Глубокое ревью + план отката (2 CODEOWNERS)"]
```

Ревьюер **не начинает** читать код, пока агент не приложил свежие доказательства (*evidence*): зелёные тесты, типы и короткий контракт. Оптимальный размер PR — около **100 LOC**.

---

## Деградация качества кода и SlopCodeBench

Даже если каждый отдельный PR проходит тесты, на горизонте месяцев кодовая база под массовой генерацией начинает **тихо деградировать**. Это количественно измерено в **SlopCodeBench** (`scbench.ai`), где агент *итеративно расширяет собственный код* через серию усложняющихся чекпоинтов — как в реальном сервисе.

### Метрики и ключевые цифры

Сначала определим **`CC(f)`** — **цикломатическую сложность Маккейба** (число линейно независимых путей/ветвлений внутри функции `f`: линейный код = 1, каждый `if`/`for`/`and`/`except` увеличивает значение; порог `CC > 10` классически помечает переусложнённую функцию).

Две оси деградации («slop») измеряются в диапазоне $[0, 1]$ (ниже — лучше):

- **Structural Erosion** — доля «массы сложности» в функциях с $CC > 10$:
  $$\text{mass}(f) = CC(f) \times \sqrt{\text{LOC}(f)}$$
  *(В оригинальной статье число строк обозначается `SLOC` — значимые строки без пустых и комментариев.)* Значение `0` означает отсутствие god-функций; `1` — вся сложность зажата в монстрах с $CC > 10$.
- **Verbosity** — доля строк, помеченных правилами **AST-Grep** (структурный поиск паттернов по синтаксическому дереву кода) как избыточный код или клоны, от общего числа `LOC`.

Результаты бенчмарка:

- **Structural erosion выросла в 77%** агентских траекторий.
- **Verbosity выросла в 75,5%** агентских траекторий.
- Код агентов оказался примерно в **2,3× более многословным** и в **2,0× более эродированным**, чем поддерживаемые людьми open-source Python-репозитории.
- **Предел промптинга:** инструкции «пиши чисто» и plan-first подход снижали *стартовый* уровень примерно **на треть**, но **не останавливали скорость дальнейшей деградации**!

*(Оговорка по выборке: цифры получены на итеративных Python-задачах SlopCodeBench с тестируемыми моделями 2025–2026 годов — воспринимайте их как сильное направленное свидетельство тренда, а не точную константу для Go, Rust или Java.)*

Почему так происходит? Агенту локально «дешевле» навесить новый `if/else`, скопировать хелпер и добавить «оборонительный» `try/except` поверх типизированного внутреннего контракта (*defensive bloat*), чем затевать рефакторинг.

### Механические противоядия в CI

- **Лимиты сложности и аргументов:** `C901` (McCabe $\le 10$) в `ruff`, `gocyclo` / `gocognit` в `golangci-lint`, `PLR0913`.
- **Клоны и мёртвый код:** `jscpd`, `vulture` / `deadcode`.
- **Архитектурные fitness functions:** `import-linter` (Python), `depguard` (Go), `ArchUnit` (JVM), `dependency-cruiser` (TS).
- **Запрет defensive bloat на ревью:** никаких «тихих» `except Exception: pass` и лишних fallback-веток на внутренние non-null типы.
- **Отдельные PR на рефакторинг:** не смешивайте упрощение модуля с фичами.

---

## Практический разбор: архитектура и код

### 1. Классификатор риска PR (1:1 с диаграммой Cloudflare)

Скрипт запускается в CI до первой LLM. Обратите внимание: ветка `trivial` (только доки) возвращает **`specialists=()`** (0 вызовов LLM, как на схеме), а ветка `full` запускает ровно **7 специалистов**:

```python
from __future__ import annotations

from dataclasses import dataclass

HIGH_RISK_PREFIXES = (
    "src/auth/",
    "src/billing/",
    "src/core/crypto",
    "alembic/versions/",
    "infra/prod/",
)
DOCS_ONLY_SUFFIXES = (".md", ".rst", ".txt")


@dataclass(frozen=True)
class ReviewPlan:
    tier: str                    # "trivial" | "lite" | "full"
    specialists: tuple[str, ...]
    human_approvals: int


def classify_pr(changed_files: list[str], total_loc: int) -> ReviewPlan:
    if changed_files and all(p.endswith(DOCS_ONLY_SUFFIXES) for p in changed_files):
        # Fast-track: только детерминированные CI-проверки, 0 вызовов LLM
        return ReviewPlan(tier="trivial", specialists=(), human_approvals=0)

    touches_high_risk = any(
        p.startswith(HIGH_RISK_PREFIXES) for p in changed_files
    )
    if touches_high_risk or total_loc > 300:
        return ReviewPlan(
            tier="full",
            specialists=(
                "security",
                "performance",
                "code_quality",
                "codex_compliance",
                "documentation",
                "release_management",
                "agents_md_currency",
            ),
            human_approvals=2 if touches_high_risk else 1,
        )

    return ReviewPlan(
        tier="lite",
        specialists=("security", "performance", "code_quality"),
        human_approvals=1,
    )
```

### 2. Контракт вывода Coordinator Agent (JSON)

Структурированный JSON позволяет CI надёжно блокировать мерж и скрывать мелочь ниже `required`:

```json
{
  "verdict": "request_changes",
  "tier": "full",
  "summary": "1 критичная проблема с идемпотентностью и 1 потенциальный N+1. 4 nit-замечания скрыты.",
  "findings": [
    {
      "id": "F-01",
      "severity": "critical",
      "source_specialists": ["security", "code_quality"],
      "file": "src/billing/service.py",
      "line": 142,
      "title": "Проверка Idempotency-Key выполнена вне транзакции списания",
      "evidence": "Два параллельных POST /charges с одинаковым ключом оба пройдут exists()-чек на строке 142 до вставки ledger_entries на строке 159.",
      "suggestion": "Перенести проверку на уникальный индекс (tenant_id, idempotency_key) внутри одной DB-транзакции и обрабатывать IntegrityError."
    },
    {
      "id": "F-02",
      "severity": "required",
      "source_specialists": ["performance"],
      "file": "src/billing/repository.py",
      "line": 88,
      "title": "N+1 загрузка позиций инвойса в цикле сериализации",
      "evidence": "На список из 200 инвойсов выполняется 201 SELECT вместо одного запроса с selectinload.",
      "suggestion": "Добавить .options(selectinload(Invoice.items)) в list_invoices()."
    }
  ],
  "suppressed_nits_count": 4
}
```

### 3. Архитектурные fitness functions и стоп-краны от «slop» в `pyproject.toml`

```toml
[tool.ruff.lint]
select = ["E", "F", "I", "B", "UP", "SIM", "C901", "PLR0913", "S"]
# C901: цикломатическая сложность (анти-god-function из SlopCodeBench)
# PLR0913: максимум аргументов функции
# S: базовый набор security-правил (эквивалент bandit)

[tool.ruff.lint.mccabe]
max-complexity = 10

[tool.ruff.lint.pylint]
max-args = 6

[tool.mypy]
strict = true
warn_unreachable = true
disallow_any_generics = true

# Архитектурные границы слоёв (пакет import-linter)
[tool.importlinter]
root_package = "src"

[[tool.importlinter.contracts]]
name = "Clean backend layering"
type = "layers"
layers = [
    "src.api",
    "src.services",
    "src.repositories",
    "src.models",
]
```

**Как включить `C901` на легаси-репо и не утонуть в сотнях ошибок** — линтите только файлы, изменённые в текущем PR:

```bash
files=$(git diff --name-only --diff-filter=ACMR origin/main -- '*.py'); [ -n "$files" ] && ruff check --select C901 $files
```

---

## Подводные камни, trade-offs и режимы отказа

### Сравнение архитектур AI Code Review

| Подход | Контекст | Шум (FP) | Стоимость / латентность | Лучше всего подходит для |
| :--- | :--- | :---: | :---: | :--- |
| **Single-pass diff review** | Только `git diff` | Высокий | Низкая (1 вызов) | Пет-проекты, черновой sanity-check |
| **Specialist Multi-Agent + Coordinator** (Cloudflare) | Дифф + Codex / `AGENTS.md` | **Низкий** | Средняя–высокая (параллельно) | Крупные компании с десятками–тысячами репо |
| **Beyond-the-Diff Agentic Review** (Greptile) | Граф кода, callers/callees, git history | Низкий–средний | Средняя (несколько tool calls) | Сложные бэкенд-сервисы с глубокой связностью |
| **Layered Risk-Based Supervision** (Osmani) | Все слои + инверсные модели + человек | **Минимальный** | Пропорциональна риску PR | Продакшн-системы с критичными путями (`auth`/`billing`) |

### Типичные режимы отказа

| Режим отказа | Как проявляется | Митигация |
| :--- | :--- | :--- |
| **Alert fatigue / игнор бота** | Инженеры жмут «resolve» не читая | Передать style-nits линтеру; координатор скрывает всё ниже `required` |
| **Same-model blind spots** | Ревьюер одобряет баг, который сам бы написал | **Инверсная маршрутизация:** PR от Claude проверяет GPT / другое семейство |
| **Rubber-stamping** | PR на 1 500 `LOC` мержатся с «LGTM» | Лимит PR (~100–250 `LOC`), stacked PRs, обязательное `evidence` |
| **Тихий архитектурный дрейф** | Тесты зелёные, но файлы раздуваются в 2× | `C901` (diff-lint для легаси), `import-linter`, отдельные refactoring PR |
| **Ложное чувство безопасности** | Сняли human-review с `auth/` и `billing/` | Жёсткий `CODEOWNERS` + branch protection; AI — *до* человека, не *вместо* |
| **Нет eval-набора для ревью** | Правка промпта по 1 PR ломает recall | Свой mini *Validation Bench* из 30–100 прошлых прод-багов |

> [!WARNING]
> **Не используйте AI-ревью, чтобы «разбирать» непроверенный код.** Если PR приходит без зелёных локальных тестов и типов, запуск семи LLM-специалистов — сжигание токенов на опечатки. Детерминированные проверки всегда идут *первыми*.

---

## Ключевые выводы (Cheat Sheet)

- **Потолок автономности задаёт репозиторий:** цельтесь минимум в **L3 (Standardized)** по всем 9 столпам Factory Agent Readiness.
- **Код-ревью — главное узкое место:** писать код дёшево, понимать — дорого (*Intent Debt*). Ответственность за смерженный код всегда на человеке.
- **Специалисты + координатор бьют монолитный промпт:** риск-роутинг + узкие агенты + дедупликация в Cloudflare резко поднимают SNR. Для старта хватит готового GitHub Action ревьюера.
- **Выходите за пределы диффа и меняйте семейство моделей:** multi-hop поиск callers/callees (Greptile) и *inverted model routing* закрывают слепые пятна.
- **Слоёное ревью по риску:** доки/опечатки — только CI, типовые PR (~100 `LOC`) — 1 инженер + evidence, `auth`/`billing`/`migrations` — 2 `CODEOWNERS` + план отката.
- **Промпты не лечат деградацию (`SlopCodeBench`):** на итеративных Python-задачах erosion выросла в **77%**, verbosity — в **75,5%** траекторий (2–2,3× хуже человеческого кода). Лечится только CI-гейтами (`C901`, `import-linter`, diff-lint) и отдельными refactoring PR.
- **Тестируйте сам ревью-пайплайн:** держите собственный мини-*Validation Bench* из прошлых прод-инцидентов.

---

## Первоисточники и что почитать дальше

- [Factory Docs — Agent Readiness (9 Pillars & 5 Maturity Levels)](https://docs.factory.ai/) *(и концептуальный обзор [factory.com](https://factory.com/))*
- [Cloudflare Blog — Orchestrating AI Code Review at Scale](https://blog.cloudflare.com/ai-code-review/)
- [Greptile Blog — Beyond the Diff & Validation Bench](https://www.greptile.com/blog)
- [SlopCodeBench — Benchmarking How Coding Agents Degrade Over Long-Horizon Iterative Tasks](https://scbench.ai/)
- [Addy Osmani — Agentic Code Review & `agent-skills`](https://github.com/addyosmani/agent-skills)
- [CS146S — The Modern Software Developer (лекции по AI IDE и AI Code Review / Graphite)](https://themodernsoftware.dev/)
