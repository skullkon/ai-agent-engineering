# Глава 16. Кодинг-агенты под капотом: ACI, harness и системные промпты

*Как устроены SWE-agent, OpenHands, mini-SWE-agent и Claude Code изнутри, почему обвязка решает судьбу бенчмарков не меньше весов модели и когда CLI-агент выигрывает у AI IDE.*

**Источники:** CS329Z Lecture 18 (*LMs that Code*, John Yang), CS146S Fall 2026 (*Dissecting Claude Code Harness*, 9/24/26), CS146S Fall 2025 W3b (*IDE ❤️ Agents*, Silas Alberti, Cognition), CS146S Fall 2025 W4a & W4b (*How to be an Agent Manager*, Boris Cherny, creator of Claude Code), CS146S Fall 2026 W6 (*Agent Cost-Optimization*).

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Какую проблему решает:** почему одна и та же LLM в одном инструменте ломается на элементарных правках и жжёт бюджет, а в другом уверенно чинит сервисы и проходит тесты.
> - **Главная идея:** coding-агент — это простой `ReAct`-цикл плюс инженерная обвязка (**harness** / **ACI**). Плохой редактор, шумный поиск и сломанный префикс-кэш съедают десятки процентов точности и кратно увеличивают счёт за API.
> - **Что вы разберёте:** эволюцию от `SWE-agent` и `OpenHands` к `mini-SWE-agent` и `Claude Code`, анатомию реального API-запроса (`Cached Prefix` vs `Dynamic Tail`), математику prefix caching и выбор между AI IDE, CLI и облачными агентами.

---

## Почему одна и та же модель работает по-разному в разных harness

Снаружи современный coding-агент выглядит как магия: вы пишете фразу в терминале — он читает репозиторий на сотни файлов, правит три сервиса, прогоняет тесты и открывает PR.

Внутри нет никакой магии: это **`ReAct`-цикл на 100–200 строк** плюс инженерная обвязка — **harness** (в академической литературе также *Agent-Computer Interface, ACI* или *scaffold*).

Для бэкенд-инженера harness — это тот же **runtime/middleware слой**, что query planner в СУБД или оркестратор воркеров поверх очереди задач. Даже самая сильная модель будет тормозить и ошибаться, если:

- кормить её раздутыми JSON-схемами инструментов (`tool schemas`);
- терять важный контекст при переполнении буфера (`compaction`);
- возвращать невнятные коды ошибок вместо диагностического вывода (`stderr`, номер строки, сообщение линтера).

Ниже мы разберём три ключевые архитектуры агентов, заглянем в перехваченный HTTP-трейс реальной сессии Claude Code и посчитаем, какую долю успеха даёт модель, а какую — грамотный дизайн обвязки.

> [!NOTE]
> **Определения терминов главы**
>
> | Термин | Значение |
> | :--- | :--- |
> | `ReAct` (*Reason + Act*) | Цикл агента: рассуждение → вызов инструмента → чтение результата → повтор до завершения |
> | `MCP` (*Model Context Protocol*) | Открытый JSON-RPC стандарт подключения внешних инструментов и источников данных |
> | `CodeAct` | Подход, где действием агента служит исполняемый код (shell/Python), а не десятки узких JSON-вызовов |
> | `RLVR` (*RL with Verifiable Rewards*) | Дообучение модели с проверяемой наградой (например, проход тестов в песочнице) |
> | `HITL` (*Human-in-the-Loop*) | Участие человека в критичных точках принятия решений |
> | `SWE-bench` (`full` / `Lite` / `Verified`) | Разные подмножества GitHub-задач (`2 294` / `300` / `500` проверенных человеком); цифры 2024–2026 годов на разных подмножествах сравнивать напрямую некорректно |

---

## Эволюция harness: SWE-agent, OpenHands, mini-SWE-agent и Claude Code

В лекции CS329Z *LMs that Code* Джон Янг показывает, что термины **ACI**, **scaffold** и **harness** описывают одно и то же: интерфейс, переводящий текстовые действия LLM в команды ОС и форматирующий ответ среды обратно в токены.

### SWE-agent: проектирование интерфейса специально под LLM

Ранние попытки дать модели голый `bash` плохо работали на реальных репозиториях (`SWE-bench`): модель делала `cat` на файл в 1000+ строк и забивала контекст, пыталась править код хрупким `sed -i` и тонула в сотнях совпадений `grep`.

**SWE-agent** (Yang et al., NeurIPS 2024, `arXiv:2405.15793`) спроектировал **Agent-Computer Interface (ACI)** по аналогии с UX в IDE для людей:

- **Оконный просмотрщик (`open` / `scroll`):** окно на 100 строк с явными номерами строк и индикатором позиции.
- **Поиск с суммаризацией (`search_dir`):** при сотнях совпадений выводит статистику по файлам и просит уточнить запрос вместо сброса 3 000 строк в контекст.
- **Редактор с авто-линтером (`edit`):** перед сохранением проверяет синтаксис; при `IndentationError` **откатывает правку** и показывает фрагмент *до/после*.
- **Гигиена истории:** схлопывание старых наблюдений, очистка невалидных вызовов формата и явное сообщение, если команда вернула пустой `stdout`.

На полном **SWE-bench** (с GPT-4 Turbo) переход от RAG (1.31%) к SWE-agent дал **12.47%**. На **SWE-bench Lite** (300 задач) — рывок с 2.67% (RAG) и 11.00% (shell-only) до **18.00%**.

### OpenHands: событийная архитектура (Event Stream)

**OpenHands** (ранее OpenDevin, Wang et al., 2024, `arXiv:2407.16741`) подошёл к задаче как архитектор распределённых систем. Вместо склеенного списка строк чата ядром стал **append-only Event Stream** — хронологический лог типизированных событий (`Action` и `Observation`).

```mermaid
flowchart TD
    U["Пользователь / UI / CI"] --> ES["Event Stream (append-only log)"]
    A["Agent Controller (LLM loop)"] <-->|"Actions / Observations"| ES
    ES -->|"Actions (CmdRun / IPython)"| RT["Sandboxed Runtime (Linux Docker)"]
    RT -->|"Observations (stdout / stderr / exit_code)"| ES
    ES <-->|"AgentDelegateAction / Result"| SUB["Sub-agent (изолированный контекст)"]
    ES --> OBS["Аудит, метрики стоимости, replay"]
```

Такой дизайн (позже формализованный в OpenHands V1 / Software Agent SDK на Pydantic-моделях) даёт бэкенду три сильных свойства:

- **Детерминированный replay и отладка:** любую сессию можно сериализовать, переиграть и проинспектировать по шагам.
- **Нативная мультиагентность:** делегирование идёт через ту же шину (`AgentDelegateAction` → результат обратно в `Event Stream`).
- **Единый источник правды:** одно и то же событие рендерится и в UI, и в `to_llm_message()`, и в журнал стоимости.

### mini-SWE-agent и обратный маятник к простоте

В 2025 году те же авторы SWE-agent выпустили **mini-SWE-agent** (Lieret et al., 2025) — всего **~100 строк Python** (+100 на env/model/script). В нём **вообще нет tool-calling API и кастомных редакторов**: только линейная история сообщений и обычный `bash` через `subprocess`.

Это следствие **коэволюции моделей и harness**. То, что в 2024 году требовало костылей в интерфейсе для GPT-4 Turbo, frontier-модели 2025–2026 годов уже усвоили на этапе post-training / `RLVR`. В результате минималистичный `mini-SWE-agent` уверенно перешагивает **>74% на SWE-bench Verified** и стартует в разы быстрее тяжёлых фреймворков.

А **live-SWE-agent** (Xia et al., 2025) пошёл ещё дальше: разрешил модели синтезировать временные Python-утилиты «на лету» прямо во время решения задачи.

### Claude Code: минималистичный локальный CLI-harness

Подход **Claude Code** (Борис Черны, CS146S W4a/W4b и живой разбор трейса в CS146S 9/24/26) объединяет прагматизм `mini-SWE-agent` с расширяемостью продакшн-инструмента:

- **Terminal-native:** не привязан к IDE, живёт там же, где `git`, `docker`, `kubectl` и `jq`, и легко встраивается в CI через pipe-режим (`claude -p`).
- **Компактное ядро примитивов:** около 40 встроенных инструментов (база — чтение/правка файлов, поиск и `bash`), в отличие от ранних MCP-серверов вроде GitHub со 110+ узкими тулами.
- **Декларативное управление:** `CLAUDE.md` / `AGENTS.md`, **hooks** (детерминированные скрипты на события `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `PreCompact`), **skills** и **subagents**.

| Система | Архитектурное ядро | Интерфейс инструментов | Изоляция | Главная сила |
| :--- | :--- | :--- | :--- | :--- |
| **SWE-agent** (2024) | `ReAct`-цикл + кастомный ACI | Специализированные команды (`open`, `edit` + lint, `search_dir`) | Docker | Показал важность UX под LLM на ранних моделях |
| **OpenHands** (2024–25) | Append-only Event Stream | `CodeAct` (`CmdRun`, `IPython`, delegate) | Docker / remote sandbox | Replay, типизация событий, multi-agent шина |
| **mini-SWE-agent** (2025) | ~100 строк Python, линейный чат | Только `bash` (`subprocess`) | Docker / Podman / bubblewrap | Максимальная простота, скорость и переносимость |
| **Claude Code** (2025–26) | Локальный CLI loop + hooks/subagents | ~40 нативных тулов (`read`/`edit`/`bash`/`grep`) + MCP + Skills | Permissions + sandbox + worktrees | Композиция с Unix CLI, локальная и headless-работа |

---

## Анатомия реального API-запроса: статический префикс и динамический хвост

На лекции CS146S (24 сентября 2026) Михаэль Эрик провёл «Wireshark-анализ» запросов Claude Code через локальный прокси. Под минималистичным CLI на каждый ваш вопрос уходит структурированный JSON-запрос, чётко разделённый на **статический префикс** и **динамический хвост**:

```mermaid
flowchart TD
    subgraph CACHE["Cached Prefix (статичный, попадает в KV / Prompt Cache)"]
        S["system: промпт harness (~50-80 строк) + политика безопасности"]
        T["tools: схемы ~40 нативных тулов + подключённые MCP-серверы"]
        M1["user (injected): CLAUDE.md / AGENTS.md + метаданные skills"]
        S --> T --> M1
    end
    subgraph TAIL["Dynamic Tail (меняется на каждом ходе)"]
        M2["history: диалог + tool_use / tool_result (до compaction)"]
        U["user (live): текущий запрос разработчика"]
        M2 --> U
    end
    CACHE --> TAIL
```

### Раздувание промпта и MCP (Prompt & Tool Bloat)

- **Системный промпт становится короче.** Раньше он занимал **~200–250 строк** с подробными инструкциями по `git` и декомпозиции задач. В свежем трейсе он сжался до **~50–80 строк** (и продолжает урезаться примерно на 8% за итерацию): всё больше процедур переехало в веса модели при post-training, а лишние правила лишь *переограничивают* поведение.
- **Схемы инструментов — это скрытый промпт.** Имя функции, docstring, типы и JSON Schema каждого из ~40 встроенных тулов **и каждого подключённого MCP-сервера** (`mcp__*`) отправляются в контекст **на каждом ходе**. Один «толстый» MCP вроде раннего GitHub-сервера (110+ инструментов) съедает десятки тысяч токенов ещё до вашего первого сообщения.

> [!TIP]
> **Проверьте свой MCP-блоат завтра за 5 секунд:** запустите `/context` в новой сессии Claude Code *до* первого запроса — вы сразу увидите, сколько тысяч токенов съедают схемы подключённых MCP-серверов и инструкции проекта.

### Постепенное раскрытие и режимы работы (Progressive Disclosure & Modes)

- **Progressive Disclosure через Skills (`SKILL.md`).** Вместо того чтобы заливать все описания сразу (как MCP), skill в начале сессии держит в контексте только короткие метаданные — имя и триггер. Полный текст инструкции подтягивается лишь тогда, когда задача реально этого требует (подробнее — в главе 17).
- **Режимы работы — это инъекция промпта.** `Plan Mode` не является отдельной моделью: специальный tool переключает состояние harness, и тот инжектит текстовую процедуру (исследование → проектирование → ревью → запись файла плана → выход).

### Гигиена контекста (Compaction, «dumb zone» и Subagents)

- **Compaction и «dumb zone».** Даже при окне 200K–1M токенов качество рассуждений деградирует задолго до жёсткого лимита. Harness следит за заполнением и запускает `compaction` — отдельным промптом сворачивает старую траекторию (например, **500K → 150K токенов**), возвращая модель из «тупой зоны».
- **Subagents как изоляция контекста.** Чтобы прошерстить 40 файлов без засорения основного окна, агент запускает subagent с **чистым контекстом**. Весь шум чтения файлов сгорает внутри воркера, а родителю возвращается сухое резюме на ~500 токенов.

### Дисциплина Prefix Caching (математика цены из CS146S W6)

Статические `system` и `tools` ставят строго **в начало** запроса, а timestamp, статус `git` и динамическую память — **в конец** (в `Dynamic Tail`), чтобы работал **prompt caching**.

В учебном rate card курса CS146S W6 чтение из кэша стоит **в 10–20 раз дешевле** обычного `input` (для medium-модели: `$0.10` против `$2.00` за 1M токенов — **20×**; для small: `$0.01` против `$0.10` — **10×**). Запись в кэш стоит `1.25×` от `input`.

Посчитаем цену **одного только префикса** для сессии из $K = 25$ шагов с неизменным префиксом $P = 30\,000$ токенов (`system` + `tools` + `CLAUDE.md`) и базовой ставкой `input` = $c_{\text{in}}$ (за 1M токенов):

| Сценарий | Формула стоимости префикса | Итог в единицах $c_{\text{in}}$ | Пример для medium-модели (`$2.00 / 1M`) |
| :--- | :--- | :---: | :---: |
| **Без кэша** (или `datetime.now()` в строке 2 промпта) | $25 \times 0.030 \times c_{\text{in}}$ | `0.750` | **\$1.50** |
| **С целым prefix cache** (1 запись + 24 чтения по $0.05 \cdot c_{\text{in}}$) | $(1.25 + 24 \times 0.05) \times 0.030 \cdot c_{\text{in}}$ | `0.0735` | **\$0.15** (**>10× дешевле**) |

В реальной сессии с растущим хвостом истории разница по полному счёту часто достигает **4–8×**. Любая динамическая строка (UUID, время с секундами, плавающий порядок ключей JSON в списке MCP-тулов) в начале запроса — прямой налог на каждый следующий ход агента.

---

## Базовый набор инструментов: почему `edit` бьёт перезапись файла, а `bash` универсален

Набор инструментов зрелого coding-агента сводится к пяти примитивам: **`read`**, **`write`**, **`edit` (search-replace / patch)**, **`grep` / `glob`** и **`bash`**.

### Почему exact search-replace лучше `write_file` всего файла

Представьте сервис на 800 строк (~7 000 токенов), где нужно поправить одно условие на 3 строках:

| Критерий | Перезапись всего файла (`write`) | Точечный `edit` (search-replace / diff) |
| :--- | :--- | :--- |
| **Output-токены** (обычно в ~5× дороже input) | ~7 000 токенов | ~80–120 токенов (**в ~60× дешевле и быстрее**) |
| **Риск тихой регрессии** | Модель может «забыть» метод или вставить `// ... rest of code` | Невозможно затронуть строки вне `old_string` |
| **Валидация ошибки** | Ошибку видно только по тестам или диффу | Детерминированный отказ, если `old_string` не уникален |
| **Читаемость в audit / `HITL`** | Огромный diff | Хирургическая правка на 5 строк |

В `edit`-инструменте важно требовать **уникальное совпадение `old_string`** (ровно 1 вхождение) либо явный флаг `replace_all=True`. Если найдено 0 или >1 совпадений — возвращайте чёткую ошибку («найдено 3 совпадения на строках 42, 118, 305 — добавь контекст»).

### Почему `bash` — универсальный композиционный интерфейс

Даже при наличии MCP ядром остаётся `bash`, потому что Unix CLI — это **композиционный язык с 50-летней историей в обучающей выборке LLM**. Вместо 15 узких MCP-обёрток (`get_git_log`, `git_blame`, `parse_json_log`, `run_single_test`) агент склеивает конвейер за один round-trip:

```bash
rg -n "WebhookDispatcher" app/services/ | head -n 30
```

или:

```bash
jq -r 'select(.status >= 500) | .tenant_id' incident/logs.jsonl | sort | uniq -c | sort -rn | head -n 10
```

Меньше round-trip шагов означает меньше повторных прогонов контекста через LLM и компактнее блок `tools` в префиксе.

---

## Цена обвязки (HarnessTax): абляция SWE-agent на SWE-bench Lite

Насколько результат зависит от модели, а насколько — от **harness**? В индустрии эту разницу называют **HarnessTax**: дельта точности и стоимости между одной и той же моделью в «голой» и в настроенной обвязке.

Строгие эмпирические данные даёт **Table 3 из статьи SWE-agent** — абляции на **SWE-bench Lite** при *одной и той же* модели (базовый SWE-agent = **18.0%**):

| Компонент обвязки | Вариант | % Resolved | Дельта к базе | Почему так происходит |
| :--- | :--- | :---: | :---: | :--- |
| **Редактор (Editor)** | `edit` с линтером | **18.0%** | — | Мгновенная петля исправления синтаксиса |
| | `edit` без линтера | 15.0% | **↓ 3.0 п.п.** | Слепые правки поверх сломанного AST |
| | Без `edit` (только `bash`) | 10.3% | **↓ 7.7 п.п.** | `sed`/экранирование кавычек сжигает траекторию |
| **Поиск (Search)** | Суммаризированный | **18.0%** | — | Карта совпадений без мусора |
| | Постраничный (iterative) | 12.0% | **↓ 6.0 п.п.** | Застревание в цикле `next`/`next`/`next` |
| | Без спец-поиска | 15.7% | **↓ 2.3 п.п.** | Сырой `grep` переполняет контекст |
| **Просмотрщик (Viewer)** | Окно 100 строк | **18.0%** | — | Оптимум сигнал / шум |
| | Окно 30 строк | 14.3% | **↓ 3.7 п.п.** | Теряются сигнатура и импорты |
| | Весь файл целиком | 12.7% | **↓ 5.3 п.п.** | Перегрузка контекста, потеря фокуса |
| **Контекст (Context)** | Последние 5 наблюдений | **18.0%** | — | Чистое рабочее окно |
| | Вся история | 15.0% | **↓ 3.0 п.п.** | Старый шум отвлекает внимание |
| | Без few-shot демо | 16.3% | **↓ 1.7 п.п.** | Хуже форматирование и дисциплина шагов |

Только неудачный размер окна и режим поиска роняли точность одной модели с 18.0% до 12.0% — это **−33% относительной потери качества** без замены единого веса.

При этом действует и обратный закон: **не переинженируйте harness под слабости сегодняшней модели**. Как формулирует Борис Черны: *«Стройте под модель, которая выйдет через шесть месяцев»*. Жёсткие правила «ВСЕГДА ДЕЛАЙ X» и многостраничные `CLAUDE.md` быстро превращаются в отрицательный HarnessTax. Правильное разделение труда:

- **То, что модель взвешивает** (архитектура проекта, команды тестов) → компактный `CLAUDE.md` / `AGENTS.md` (до ~150–200 строк).
- **То, что harness гарантирует** (запрет опасных команд, авто-форматирование, тесты перед завершением, права доступа) → детерминированные **hooks** и **permission rules**.

---

## Выбор режима по циклу обратной связи: AI IDE, CLI и cloud async

В гостевых лекциях CS146S (Silas Alberti, Cognition; Boris Cherny, Anthropic) инструменты раскладываются по оси **синхронность × среда**:

- **Local Sync (AI IDE — Cursor, Windsurf, автокомплит):** цикл **5–90 секунд**, 1-на-1, фокус внимания в потоке. Идеально для тонкой доводки алгоритма, чтения незнакомой архитектуры, дебаггера и UI.
- **Опасная середина («Semi-Async», 3–5 минут):** неустойчивый режим — слишком долго, чтобы оставаться в потоке, но слишком быстро, чтобы переключиться на другую задачу.
- **CLI-first / Local Parallel (Claude Code + `git worktree`):** композируется с терминалом, скриптами и CI, работает интерактивно и headless (`claude -p`). Позволяет вести 2–5 параллельных веток в разных `worktree`.
- **Cloud Async (Devin, фоновые PR-агенты):** цикл **от 10 минут до нескольких часов**, 1-ко-многим. Оправдано для задач с чёткой спецификацией и воспроизводимым Docker-тестом (миграции, однотипные баги из Sentry, регрессионные тесты).

> [!TIP]
> **Практическая формула Senior-бэкендера:**
> **Explore & Plan (sync)** → делегируй реализацию + тесты в **CLI/async** (в изолированном `git worktree` или контейнере) → вернись на **Review & Edge-cases (sync)** с готовым PR и зелёным CI.

---

## Реализация: checked edit, минимальный bash-цикл и hooks

### 1. Хирургический `edit`-инструмент с проверкой синтаксиса

Компактная реализация `str_replace`-редактора с защитой от path traversal, проверкой уникальности якоря и автоматическим Python AST-линтером (для Go/TS аналогично вызываются `gofmt`/`tsc --noEmit`):

```python
from __future__ import annotations

import ast
from pathlib import Path


def edit_file_checked(
    workspace_root: Path,
    rel_path: str,
    old_string: str,
    new_string: str,
    *,
    replace_all: bool = False,
) -> str:
    """Точечная замена с проверкой границ workspace, уникальности и AST-синтаксиса."""
    target = (workspace_root / rel_path).resolve()
    root = workspace_root.resolve()
    if root not in target.parents and target != root:
        return "ERROR: path traversal outside workspace is forbidden."
    if not target.is_file():
        return f"ERROR: file not found: {rel_path}"

    original = target.read_text(encoding="utf-8")
    count = original.count(old_string)

    if count == 0:
        return (
            f"ERROR: old_string not found in {rel_path}. "
            "Read the file window again and verify exact whitespace/indentation."
        )
    if count > 1 and not replace_all:
        return (
            f"ERROR: old_string matched {count} times in {rel_path}. "
            "Include 2-3 surrounding lines to make the match unique, or pass replace_all=True."
        )

    updated = (
        original.replace(old_string, new_string)
        if replace_all
        else original.replace(old_string, new_string, 1)
    )

    # Авто-проверка синтаксиса (как linter gate в SWE-agent) до записи на диск
    if target.suffix == ".py":
        try:
            ast.parse(updated, filename=rel_path)
        except SyntaxError as exc:
            return (
                f"ERROR: edit NOT applied — SyntaxError at line {exc.lineno}: {exc.msg}. "
                f"Offending text: {(exc.text or '').strip()!r}. Fix your patch and retry."
            )

    target.write_text(updated, encoding="utf-8")
    return f"OK: updated {rel_path} ({count if replace_all else 1} replacement(s)). Syntax check passed."
```

### 2. Минимальный цикл агента в духе `mini-SWE-agent`

Ядро автономного bash-агента укладывается в ~45 строк. Обрезка вывода с сохранением **головы и хвоста** обязательна: traceback почти всегда находится в конце.

> [!CAUTION]
> **Изоляция обязательна.** В примере ниже используется `subprocess.run(..., shell=True)` для простоты демонстрации. **Никогда не запускайте такой цикл на голом ноутбуке разработчика** с доступом к SSH-ключам, `.env` или продакшн-кластерам. Оборачивайте исполнение команд в жёстко изолированный контейнер/microVM (Docker, Podman, Firecracker, `bubblewrap`) с ограниченным network egress и read-only монтированием секретов.

```python
import re
import subprocess
from typing import Callable

BASH_BLOCK = re.compile(r"```bash\s*(.*?)\s*```", re.DOTALL)
MAX_OUTPUT_CHARS = 8_000


def run_mini_agent(
    task: str,
    call_llm: Callable[[list[dict[str, str]]], str],
    cwd: str,
    max_steps: int = 25,
) -> str:
    messages = [
        {
            "role": "system",
            "content": (
                "You are a concise software engineering agent. "
                "Respond with one ```bash ... ``` block per step. "
                "Run tests before finishing. To stop, run: echo COMPLETE_TASK_AND_SUBMIT"
            ),
        },
        {"role": "user", "content": task},
    ]

    for step in range(1, max_steps + 1):
        reply = call_llm(messages)
        messages.append({"role": "assistant", "content": reply})

        match = BASH_BLOCK.search(reply)
        if not match:
            messages.append({"role": "user", "content": "Format error: provide exactly one ```bash block."})
            continue

        cmd = match.group(1).strip()
        if "COMPLETE_TASK_AND_SUBMIT" in cmd:
            return f"Submitted at step {step}."

        # Только внутри изолированной песочницы (Docker / bubblewrap / microVM)!
        proc = subprocess.run(cmd, shell=True, cwd=cwd, capture_output=True, text=True, timeout=60)
        raw = f"[exit_code={proc.returncode}]\n{proc.stdout}{proc.stderr}".strip()
        if not raw:
            raw = f"[exit_code={proc.returncode}] (no output)"
        if len(raw) > MAX_OUTPUT_CHARS:
            raw = raw[:3000] + "\n... [output truncated] ...\n" + raw[-4500:]

        messages.append({"role": "user", "content": raw})

    return "ERROR: max_steps exceeded without submission."
```

### 3. Детерминированные права и хуки в `.claude/settings.json`

Вместо того чтобы умолять агента заглавными буквами в `CLAUDE.md` не трогать секреты и запускать линтер, выносим правила в harness. Хук получает JSON-payload через **`stdin`** (единый контракт для `PreToolUse` и `PostToolUse`, см. также главу 17):

```json
{
  "permissions": {
    "allow": [
      "Bash(pytest *)",
      "Bash(go test *)",
      "Bash(git diff *)",
      "Bash(git status)"
    ],
    "deny": [
      "Read(.env*)",
      "Read(**/*credentials*)",
      "Bash(rm -rf *)",
      "Bash(git push --force *)"
    ]
  },
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write",
        "hooks": [
          {
            "type": "command",
            "command": "f=$(jq -r '.tool_input.file_path // empty'); [ -n \"$f\" ] && ruff check --fix \"$f\" 2>/dev/null || true"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "pytest -q --tb=short"
          }
        ]
      }
    ]
  }
}
```

Пример композиции с Unix CLI в headless-режиме (по мотивам слайдов Бориса Черны, CS146S W4b):

```bash
get-prod-logs --since 1h | claude -p "Correlate 5xx spikes with recent commits" \
  --allowedTools "Bash(git log:*)" "Bash(git show:*)" \
  --output-format json | jq -r '.result'
```

---

## Антипаттерны дизайна harness и способы исправления

| Антипаттерн в дизайне harness | Последствие | Как исправить |
| :--- | :--- | :--- |
| **Подключение всех MCP-серверов сразу** | Раздувание `tools`-префикса на десятки тысяч токенов, просадка качества и цены | Оставлять только нужные MCP; процедуры выносить в `SKILL.md` (progressive disclosure) |
| **Динамические поля в начале системного промпта** | Инвалидация prefix cache, рост счёта за `input` в 5–10× | Вынести timestamp и статус `git` в конец `user`-сообщения |
| **Вывод логов без лимита / обрезка только хвоста** | Потеря контекста или traceback в конце вывода сборки | Head+tail truncation (3K + 4.5K символов) с явной пометкой `[truncated]` |
| **Раздутый `CLAUDE.md` с CAPS-запретами** | Overconstraining, лишние токены на каждом шаге | Держать <150–200 строк фактов; жёсткие запреты — в `settings.json` и hooks |
| **Один длинный тред на 5 разных задач** | Попадание в *dumb zone* и деградация от нерелевантных файлов | `/clear` между задачами, разведка в subagents, ручная compaction на границе этапа |

> [!WARNING]
> **Не прячьте `stderr` и `exit_code`.** Частая ошибка самодельных harness — возвращать пустую строку при тихой ошибке команды. В SWE-agent явное уведомление о пустом выводе и точном коде возврата устраняет класс зацикливаний, когда агент считает сломанный патч успешным.

> [!IMPORTANT]
> **Главный рычаг качества — не длинный промпт, а дешёвый и надёжный oracle** (`pytest`, `go test`, typecheck, контрактные тесты). Агент со средним промптом и отличным тест-сьютом почти всегда побеждает агента с гениальным промптом без тестов.

---

## Шпаргалка проектирования harness: симптом → причина → настройка

| Симптом | Причина в обвязке | Настройка / порог |
| :--- | :--- | :--- |
| Счёт за `input` вырос в 5–10× без роста задач | Динамические поля (`timestamp`, `git status`) ломают prefix cache | Держите `system`, `tools`, `CLAUDE.md` статичными в префиксе; динамику — в хвост |
| Тысячи токенов заняты до первого сообщения | Схемы всех MCP-серверов грузятся на каждом ходе | Проверьте через `/context`; процедуры перенесите в `SKILL.md` (progressive disclosure) |
| Агент зацикливается после пустого вывода или правки | Скрыты `exit_code`/`stderr` или сломан синтаксис | Возвращайте `[exit_code=N]` и `(no output)`; в `edit` добавьте проверку AST / линтера |
| В длинной сессии теряется traceback | Обрезан хвост или выведен весь файл целиком | Head+tail truncation (`3K + 4.5K` символов); окно чтения ~100 строк |
| Повторные правки ломают соседние методы | Перезапись файла через `write` вместо `str_replace` | Используйте `edit` с обязательной уникальностью якоря `old_string` |
| Нарушаются запреты из `CLAUDE.md` | Раздут промпт (overconstraining) | Оставьте `<150–200` строк фактов; запреты перенесите в `settings.json` и hooks |

**Граница оптимизации:** не переинженивайте harness под слабости текущего поколения моделей — держите жёсткими только безопасность, линт-проверку и тесты, а процедурный текст периодически сокращайте.

---

## Первоисточники и что почитать дальше

- [SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering (Yang et al., NeurIPS 2024, arXiv:2405.15793)](https://arxiv.org/abs/2405.15793)
- [OpenHands: An Open Platform for AI Software Developers as Generalist Agents (Wang et al., 2024, arXiv:2407.16741)](https://arxiv.org/abs/2407.16741)
- [mini-SWE-agent — The 100-line AI Agent (SWE-agent / Princeton & Stanford)](https://github.com/SWE-agent/mini-swe-agent)
- [Claude Code Documentation — Best Practices & Headless Mode](https://code.claude.com/docs/en/headless)
- [Stanford CS329Z: Engineering AI Agents (Lecture 18: LMs that Code, John Yang)](https://cs329z.stanford.edu/)
- [Stanford CS146S: The Modern Software Developer (W3b Cognition, W4a/W4b Boris Cherny, Fall 2026 Harness Deep Dive)](https://themodernsoftware.dev/)
