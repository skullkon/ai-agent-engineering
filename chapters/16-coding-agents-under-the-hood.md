# Глава 16. Кодинг-агенты под капотом: ACI, harness и системные промпты

*Как устроены SWE-agent, OpenHands, mini-SWE-agent и Claude Code изнутри, почему обвязка решает судьбу бенчмарков не меньше весов модели и когда CLI-агент выигрывает у AI IDE.*

**Источники:** CS329Z Lecture 18 (*LMs that Code*, John Yang), CS146S Fall 2026 (*Dissecting Claude Code Harness*, 9/24/26), CS146S Fall 2025 W3b (*IDE ❤️ Agents*, Silas Alberti, Cognition), CS146S Fall 2025 W4a & W4b (*How to be an Agent Manager*, Boris Cherny, creator of Claude Code), CS146S Fall 2026 W6 (*Agent Cost-Optimization*).

---

## Зачем это бэкенд-инженеру

Снаружи современный coding-агент выглядит как магия: вы пишете фразу в терминале — он читает репозиторий на сотни файлов, правит три сервиса, прогоняет тесты и открывает PR. Внутри нет никакой магии: это **ReAct-цикл на 100–200 строк** плюс инженерная обвязка — **harness** (в академической литературе также *Agent-Computer Interface, ACI* или *scaffold*).

Для бэкенд-инженера harness — это тот же **runtime/middleware слой**, что query planner в СУБД или оркестратор воркеров поверх очереди задач. Самый мощный движок хранения (модель) будет тормозить и ломаться, если кормить его неоптимальным форматом запросов (`tool schemas`), терять индексы при переполнении буфера (`compaction`) или возвращать невнятные коды ошибок вместо диагностического контекста (`stderr` + строка + линтер).

В этой главе мы разберём анатомию трёх эпохальных архитектур coding-агентов, заглянем в перехваченный HTTP-трейс реальной сессии Claude Code (как в лекции CS146S) и посчитаем, какую долю успеха даёт модель, а какую — грамотный дизайн инструментов.

---

## 1. Эволюция архитектур: SWE-agent, OpenHands, mini-SWE-agent и Claude Code

В лекции CS329Z *LMs that Code* Джон Янг показывает, что термины **ACI**, **scaffold** и **harness** описывают одно и то же: интерфейс, переводящий дискретные текстовые действия LLM в команды операционной системы и форматирующий ответ среды обратно в токены.

### SWE-agent: проектирование интерфейса специально под LLM

Ранние попытки дать модели голый `bash` (InterCode) плохо работали на реальных репозиториях (SWE-bench): модель вызывала `cat` на файл в 1000+ строк и забивала контекст, пыталась править код через хрупкий `sed -i` без проверки синтаксиса и тонула в сотнях совпадений `grep`.

**SWE-agent** (Yang et al., NeurIPS 2024, `arXiv:2405.15793`) предложил спроектировать **Agent-Computer Interface (ACI)** по аналогии с тем, как для людей проектируют UX в IDE:

- **Оконный просмотрщик файлов (`open` / `scroll`)** на 100 строк с явными номерами строк и индикатором позиции.
- **Поиск с суммаризацией (`search_dir`)** — если совпадений слишком много, выводит агрегированную статистику по файлам и просит уточнить запрос, вместо сброса 3000 строк в контекст.
- **Редактор с авто-линтером (`edit`)** — перед сохранением прогоняет проверку синтаксиса. При ошибке (`IndentationError`) **откатывает правку** и показывает модели фрагмент *до/после*, чтобы она сразу исправила свой шаг.
- **Управление историей** — схлопывание старых наблюдений, удаление невалидных вызовов формата и явное сообщение, если команда вернула пустой `stdout`.

На полном **SWE-bench** (с GPT-4 Turbo) переход от RAG (1.31%) к SWE-agent дал **12.47%**; на **SWE-bench Lite** (300 задач) — рывок с 2.67% (RAG) и 11.00% (shell-only) до **18.00%**.

### OpenHands: событийная архитектура (Event Stream)

**OpenHands** (ранее OpenDevin, Wang et al., 2024, `arXiv:2407.16741`) подошёл к задаче как системный архитектор распределённых систем. Вместо склеенного списка строк чата ядром платформы стал **append-only Event Stream** — хронологический лог типизированных событий (`Action` и `Observation`).

```mermaid
flowchart LR
    U["Пользователь / UI / CI"] --> ES["Event Stream (append-only log)"]
    A["Agent Controller (LLM loop)"] <-->|"Actions / Observations"| ES
    ES --> RT["Sandboxed Runtime (Linux Docker)"]
    RT -->|"CmdRunAction / IPythonRunCellAction"| ES
    ES --> SUB["Sub-agent (AgentDelegateAction)"]
    ES --> OBS["Аудит, метрики стоимости, replay"]
```

Такой дизайн (позже формализованный в OpenHands V1 / Software Agent SDK на базе Pydantic-моделей) даёт бэкенду три огромных плюса:
1. **Детерминированный replay и отладка** — сессию можно сериализовать, переиграть и проинспектировать на каждом шаге.
2. **Делегирование через шину** — мультиагентность реализуется нативно через `AgentDelegateAction` и контроллер.
3. **Разделение памяти и формата API** — одно и то же событие рендерится и в UI, и в `to_llm_message()`, и в журнал расходов.

### mini-SWE-agent и обратный маятник к простоте

В 2025 году те же авторы SWE-agent выпустили **mini-SWE-agent** (Lieret et al., 2025) — всего **~100 строк Python** (+100 на env/model/script), **вообще без tool-calling API и кастомных редакторов**: только линейная история сообщений и обычный `bash` через `subprocess`.

Парадокс? Нет — **коэволюция моделей и harness** (CS329Z Lecture 18, сл. 73). То, что в 2024 году требовало костылей в интерфейсе для GPT-4 Turbo, современные frontier-модели уже усвоили на этапе post-training / RLVR. В результате минималистичный `mini-SWE-agent` уверенно перешагивает **>74% на SWE-bench Verified** и стартует в разы быстрее тяжёлых фреймворков. А **live-SWE-agent** (Xia et al., 2025) пошёл ещё дальше: разрешил модели синтезировать временные Python-утилиты «на лету» прямо во время решения задачи.

### Claude Code: минималистичный локальный CLI-harness

Подход **Claude Code** (Борис Черны, CS146S W4a/W4b и живой разбор трейса в CS146S 9/24/26) объединяет прагматизм `mini-SWE-agent` с расширяемостью продакшен-инструмента:

- **Terminal-native:** не привязан к конкретной IDE, живёт там же, где `git`, `docker`, `kubectl`, `jq`, и легко встраивается в CI через pipe-режим (`claude -p`).
- **Небольшой набор мощных примитивов** (около 40 встроенных инструментов в современных сборках, ядро — работа с файлами, поиск и `bash`, в отличие от ранних MCP-серверов вроде GitHub со 110+ узкими тулами).
- **Декларативные механизмы управления:** `CLAUDE.md` / `AGENTS.md`, **hooks** (детерминированные скрипты на события `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `PreCompact`), **commands/skills** (многошаговые процедуры) и **subagents** (изолированные контексты для делегирования).

| Система | Архитектурное ядро | Интерфейс инструментов | Изоляция | Главная сила |
| :--- | :--- | :--- | :--- | :--- |
| **SWE-agent** (2024) | ReAct-цикл + кастомный ACI | Специализированные команды (`open`, `edit` + lint, `search_dir`) | Docker | Показал важность UX под LLM на ранних моделях |
| **OpenHands** (2024–25) | Append-only Event Stream | CodeAct (`CmdRun`, `IPython`, delegate) | Docker / remote sandbox | Replay, типизация событий, multi-agent шина |
| **mini-SWE-agent** (2025) | ~100 строк Python, линейный чат | Только `bash` (`subprocess`) | Docker / Podman / bubblewrap | Максимальная простота, скорость и переносимость |
| **Claude Code** (2025–26) | Локальный CLI loop + hooks/subagents | ~40 нативных тулов (`read`/`edit`/`bash`/`grep`) + MCP + Skills | Permissions + sandbox + worktrees | Композиция с Unix CLI, локальная и headless-работа |

---

## 2. Вскрываем трейс: анатомия системного промпта и запроса

На лекции CS146S (24 сентября 2026) Михаэль Эрик провёл «Wireshark-анализ» запросов Claude Code через локальный прокси. Под красивым CLI-интерфейсом на каждый ваш вопрос уходит огромный JSON-запрос.

```mermaid
flowchart TD
    subgraph REQ["Тело одного API-запроса к LLM (Prefix Cache Zone → Live Turn)"]
        S["system: статический промпт harness (~50-80 строк) + политика памяти/безопасности"]
        T["tools: схемы ~40 нативных тулов + все загруженные MCP-серверы"]
        M1["user (harness-injected): CLAUDE.md / AGENTS.md + system reminders + metadata skills"]
        M2["history: диалог + tool_use / tool_result (до compaction)"]
        U["user (live): текущий запрос разработчика"]
    end
    S --> T --> M1 --> M2 --> U
```

Ключевые наблюдения из реального перехвата трейса:

1. **Системный промпт становится короче.** Раньше он занимал **~200–250 строк** с подробными инструкциями, как пользоваться `git` и разбивать задачи. В свежей версии из трейса он сжался до **~50–80 строк** (и дополнительно продолжал урезаться примерно на 8% за итерацию): всё больше процедур переехало в веса модели при post-training, а лишние инструкции начали только *переограничивать* (overconstrain) поведение.
2. **Описания инструментов — это скрытый промпт.** Имя функции, docstring, типы и JSON Schema каждого из ~40 встроенных тулов **и каждого подключённого MCP-сервера** (`mcp__*`) отправляются в контекст **в каждом запросе**. Подключение «толстого» MCP вроде раннего GitHub-сервера (110+ инструментов) мгновенно съедает десятки тысяч токенов ещё до вашего первого слова.
3. **Progressive Disclosure через Skills (`SKILL.md`).** Именно из-за раздувания контекста MCP появились **skills**. В отличие от MCP, который сразу вливает все схемы, skill в начале сессии держит в контексте лишь короткие метаданные (название и триггер). Полное тело инструкции (`SKILL.md`) подтягивается только тогда, когда задача реально этого требует.
4. **Режимы работы — это инъекция промпта.** `Plan Mode` не является отдельной моделью: специальный tool переключает состояние harness, и тот инжектит текстовую процедуру (фаза исследования → проектирование → ревью → запись файла плана → выход).
5. **Compaction и «dumb zone».** Даже при окне 200K–1M токенов качество деградирует задолго до жёсткого лимита. Harness отслеживает заполнение и запускает `compaction` (автоматически или вручную) — отдельным промптом сворачивает старую траекторию (например, **500K → 150K токенов**), чтобы вернуть модель из «тупой зоны» (*dumb zone*).
6. **Subagents как изоляция контекста.** Когда основному агенту нужно прошерстить 40 файлов, он вызывает subagent с **чистым контекстным окном**. Весь «шум» чтения файлов сгорает внутри воркера, а родителю возвращается только сухой итог на 500 токенов.

### Дисциплина Prefix Caching (математика цены из CS146S W6)

Зачем статический `system` и `tools` ставят строго **в начало** запроса, а timestamp, текущий статус git или динамическую память — **в конец** (или в `user`-сообщения)? Из-за **prompt caching**.

В учебном rate card курса CS146S W6 (*Agent Cost-Optimization*) чтение из кеша стоит **в 10–20 раз дешевле**, чем обычный `input` (для medium-модели условно `$0.10` против `$2.00` за 1M токенов — **20×**, для small — `$0.01` против `$0.10` — **10×**), при цене записи в кеш `1.25×` от `input`.

Посчитаем back-of-the-envelope для сессии из $K = 25$ шагов с неизменным префиксом $P = 30{,}000$ токенов (`system` + `tools` + `CLAUDE.md`) и базовой ставкой `input` = $c_{\text{in}}$ (за 1M токенов):

- **Без кеширования (или если вы вставили `datetime.now()` в строку 2 системного промпта):**
  $$C_{\text{no-cache}} = 25 \times 0.030 \times c_{\text{in}} = 0.750 \cdot c_{\text{in}}$$
- **С целым префикс-кешем (1 запись + 24 чтения по $0.05 \cdot c_{\text{in}}$):**
  $$C_{\text{cached}} = (1.25 + 24 \times 0.05) \times 0.030 \cdot c_{\text{in}} = 2.45 \times 0.030 \cdot c_{\text{in}} = 0.0735 \cdot c_{\text{in}}$$

**Экономия на одном только префиксе — больше 10×!** В реальном прогоне с растущим хвостом истории разница по полному счёту часто достигает 4–8×. Поэтому любая динамическая строка (случайный UUID, время с секундами, плавающий порядок ключей в JSON-списке MCP-тулов) в начале запроса — это прямой налог на каждый последующий ход агента.

---

## 3. Core Toolset: почему `edit` бьёт перезапись файла, а `bash` универсален

Набор инструментов зрелого coding-агента сводится к пяти примитивам: **`read`**, **`write`**, **`edit` (search-replace / patch)**, **`grep` / `glob`** и **`bash`**.

### Почему exact search-replace лучше `write_file` всего файла

Представьте сервис на 800 строк (~7,000 токенов), в котором нужно исправить одно условие на 3 строках:

| Критерий | Перезапись всего файла (`write`) | Точечный `edit` (search-replace / diff) |
| :--- | :--- | :--- |
| **Output-токены** (обычно в 5× дороже input!) | ~7,000 токенов | ~80–120 токенов (**в ~60× дешевле и быстрее**) |
| **Риск тихой регрессии** | Модель может «забыть» комментарий, метод или вставить `// ... rest of code` | Невозможно затронуть строки вне `old_string` |
| **Валидация ошибки** | Ошибку видно только по тестам/диффу | Детерминированный отказ, если `old_string` не уникален или не найден |
| **Читаемость в audit/HITL** | Огромный diff | Хирургическая правка на 5 строк |

В `edit`-инструменте важно требовать **уникальное совпадение `old_string`** (ровно 1 вхождение в файле) либо явный флаг `replace_all=True`. Если найдено 0 или >1 совпадений — инструмент возвращает чёткую ошибку («найдено 3 совпадения на строках 42, 118, 305 — добавь контекст»).

### Почему `bash` — универсальный композиционный интерфейс

Почему даже в эпоху MCP и сотен API-интеграций ядром остаётся `bash`? Потому что Unix CLI — это **композиционный язык с 50-летней историей в обучающей выборке LLM**.

Вместо подключения 15 специализированных MCP-обёрток (`get_git_log`, `git_blame`, `count_lines`, `parse_json_log`, `run_single_test`) агент в одном вызове `bash` склеивает конвейер:

```bash
rg -n "WebhookDispatcher" app/services/ | head -n 30
```

или:

```bash
jq -r 'select(.status >= 500) | .tenant_id' incident/logs.jsonl | sort | uniq -c | sort -rn | head -n 10
```

Это резко снижает и число round-trip шагов (а каждый шаг — это новый прогон контекста через LLM!), и размер блока `tools` в префиксе.

---

## 4. Scaffolds как инженерные решения: «HarnessTax» и цена обвязки

Насколько результат агента зависит от модели, а насколько — от **harness**? Этот вопрос в индустрии часто описывают через интуицию **HarnessTax**: разница в точности и стоимости между одной и той же моделью в «голой» и в тщательно настроенной обвязке.

Лучшие строгие эмпирические данные здесь даёт **Table 3 из статьи SWE-agent** (CS329Z Lecture 18, сл. 62) — серия абляций на SWE-bench Lite при *одной и той же* модели (базовый SWE-agent = **18.0%**):

| Компонент обвязки | Вариант | % Resolved | Дельта к базе | Почему так происходит |
| :--- | :--- | :---: | :---: | :--- |
| **Редактор (Editor)** | `edit` с линтером | **18.0%** | — | Мгновенная петля исправления синтаксиса |
| | `edit` без линтера | 15.0% | **↓ 3.0 п.п.** | Модель тратит шаги на слепые правки поверх сломанного AST |
| | Без `edit` (только `bash`) | 10.3% | **↓ 7.7 п.п.** | `sed`/экранирование кавычек сжигает траекторию |
| **Поиск (Search)** | Суммаризированный | **18.0%** | — | Модель видит карту совпадений без мусора |
| | Постраничный (iterative) | 12.0% | **↓ 6.0 п.п.** | Агент застревает в цикле `next`/`next`/`next` |
| | Без спец-поиска | 15.7% | **↓ 2.3 п.п.** | Сырой `grep` переполняет контекст |
| **Просмотрщик (Viewer)** | Окно 100 строк | **18.0%** | — | Оптимум сигнал / шум |
| | Окно 30 строк | 14.3% | **↓ 3.7 п.п.** | Слишком узко — теряется сигнатура и импорты |
| | Весь файл целиком | 12.7% | **↓ 5.3 п.п.** | Перегрузка контекста, потеря фокуса |
| **Контекст (Context)** | Последние 5 наблюдений | **18.0%** | — | Чистое рабочее окно |
| | Вся история | 15.0% | **↓ 3.0 п.п.** | Старый шум отвлекает внимание |
| | Без few-shot демо | 16.3% | **↓ 1.7 п.п.** | Хуже форматирование и дисциплина шагов |

Обратите внимание: **только неудачный выбор размера окна и режима поиска** ронял точность одной и той же модели с 18.0% до 12.0% — это **−33% относительной потери качества** без замены единого веса!

При этом работает и обратный закон (CS329Z Lecture 18 + CS146S W4b): **не переинженируйте harness под слабости сегодняшней модели**. Как формулирует Борис Черны: *«Стройте под модель, которая выйдет через шесть месяцев»*. Жёсткие правила «ВСЕГДА ДЕЛАЙ X», многостраничные `CLAUDE.md` и узкие workflow-костыли быстро превращаются в отрицательный HarnessTax на новом поколении моделей. Правильное разделение труда (Anthropic best practices):

- **То, что модель взвешивает** (советы, архитектура проекта, команды запуска тестов) → компактный `CLAUDE.md` / `AGENTS.md` (до ~200 строк).
- **То, что harness гарантирует** (запрет опасных команд, авто-форматирование, обязательный прогон тестов перед завершением, права доступа) → детерминированные **hooks** и **permission rules** в конфиге.

---

## 5. CLI-first агенты vs AI IDE vs облачные async-агенты

В гостевой лекции CS146S W3b (Silas Alberti, Cognition) и W4a/W4b (Boris Cherny) инструменты чётко раскладываются по оси **синхронность × среда**:

- **Local Sync (AI IDE — Cursor, Windsurf, автокомплит):** цикл 5–90 секунд, 1-на-1, фокус внимания человека в потоке. Идеально для тонкой доводки алгоритма, чтения незнакомой архитектуры, отладки в дебаггере и правки UI.
- **Опасная середина («Semi-Async», 3–5 минут):** худший режим! Слишком медленно, чтобы не выпасть из flow, но слишком быстро, чтобы переключиться на другую задачу.
- **CLI-first / Local Parallel (Claude Code + `git worktree`):** композируется с терминалом, скриптами, тестами и CI. Запускается как интерактивно, так и в headless-режиме (`claude -p ... --output-format stream-json`). Позволяет Senior-разработчику вести 2–5 параллельных веток в разных `worktree`.
- **Cloud Async (Devin, фоновые PR-агенты):** цикл от 10 минут до нескольких часов, 1-ко-многим. Оправдано, когда у задачи чёткая спецификация, воспроизводимый Docker-тест и независимое окружение (например, миграции, фиксы однотипных багов по Sentry, генерация регрессионных тестов).

> [!TIP]
> **Практическая формула Senior-бэкендера:**
> **Explore & Plan (sync)** → делегируй реализацию + тесты в **CLI/async** (в изолированном `git worktree` или контейнере) → вернись на **Review & Edge-cases (sync)** с готовым PR и зелёным CI.

---

## Практический разбор: архитектура и код

### 1. Хирургический `edit`-инструмент с проверкой синтаксиса (идея SWE-agent + Claude Code)

Ниже — компактная реализация безопасного `str_replace`-редактора с обязательной уникальностью якоря и автоматическим Python AST-линтером (для Go/TS аналогично вызывается `gofmt`/`tsc --noEmit`).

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

    updated = original.replace(old_string, new_string) if replace_all else original.replace(old_string, new_string, 1)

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

### 2. Минимальный цикл агента в духе `mini-SWE-agent` + headless-конфиг

Ядро автономного bash-агента действительно укладывается в несколько десятков строк (обрезка вывода обязательна, чтобы один `find /` не убил контекст):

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

        proc = subprocess.run(cmd, shell=True, cwd=cwd, capture_output=True, text=True, timeout=60)
        raw = f"[exit_code={proc.returncode}]\n{proc.stdout}{proc.stderr}".strip()
        if not raw:
            raw = f"[exit_code={proc.returncode}] (no output)"
        if len(raw) > MAX_OUTPUT_CHARS:
            # Сохраняем и начало, и конец (traceback почти всегда в конце!)
            raw = raw[:3000] + "\n... [output truncated] ...\n" + raw[-4500:]

        messages.append({"role": "user", "content": raw})

    return "ERROR: max_steps exceeded without submission."
```

### 3. Детерминированные права и хуки в `.claude/settings.json`

Вместо того чтобы умолять агента заглавными буквами в `CLAUDE.md` не трогать секреты и не забывать про тесты, правила выносятся в harness:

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
            "command": "ruff check --fix \"$CLAUDE_TOOL_INPUT_FILE_PATH\" 2>/dev/null || true"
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

И пример композиции с Unix CLI в headless-режиме (адаптировано из слайдов Бориса Черны, CS146S W4b):

```bash
get-prod-logs --since 1h | claude -p "Correlate 5xx spikes with recent commits" \
  --allowedTools "Bash(git log:*)" "Bash(git show:*)" \
  --output-format json | jq -r '.result'
```

---

## Подводные камни, trade-offs и режимы отказа

| Антипаттерн в дизайне harness | Последствие | Как исправить |
| :--- | :--- | :--- |
| **Подключение всех MCP-серверов сразу** | Блоат `tools`-префикса на десятки тысяч токенов, просадка качества и цены | Оставлять только нужные MCP; процедуры выносить в `SKILL.md` (progressive disclosure) |
| **Динамические поля в начале системного промпта** | Инвалидация prefix cache, рост счета за `input` в 5–10× | Вынести timestamp/git status в конец `user`-сообщения |
| **Вывод логов без лимита / обрезка только хвоста** | Потеря контекста или traceback в конце вывода сборки | Head+tail truncation (например, 3K + 4.5K символов) с явной пометкой `[truncated]` |
| **Раздутый `CLAUDE.md` с CAPS-запретами** | Overconstraining, рост токенов на каждом шаге | Держать <200 строк фактов о проекте; жёсткие запреты — в `settings.json` и hooks |
| **Один длинный тред на 5 разных задач** | Попадание в *dumb zone* и деградация от нерелевантных прошлых файлов | `/clear` между задачами, делегирование разведки в subagents, ручная compaction на логической границе |

> [!WARNING]
> **Не прячьте `stderr` и `exit_code`.** Одна из частых ошибок самодельных harness — возвращать модели пустую строку при тихой ошибке команды или глотать `exit_code != 0`. В SWE-agent (CS329Z Lecture 18) явное уведомление о пустом выводе и точном коде возврата устраняет целый класс зацикливаний, когда агент думает, что патч сработал, и идёт дальше по сломанному состоянию.

> [!IMPORTANT]
> **Граница верификации (из CS146S W4a/W6):** самый сильный рычаг качества coding-агента — не длинный промпт, а **дешёвый и надёжный oracle** (`pytest`, `go test`, typecheck, контрактные тесты). Агент с плохим промптом и отличным тест-сьютом почти всегда побеждает агента с гениальным промптом без тестов.

---

## Ключевые выводы (Cheat Sheet)

- **Harness = ACI = Scaffold.** Современный coding-агент — это простой ReAct-цикл + обвязка из промпта, инструментов, изоляции, compaction, subagents и hooks.
- **Сила обвязки доказана числами.** В абляции SWE-agent (SWE-bench Lite) отсутствие авто-линтера роняет score на −3.0 п.п., отсутствие `edit`-тула — на −7.7 п.п., плохой поиск — на −6.0 п.п., а чтение целых файлов — на −5.3 п.п.
- **Точечный `edit` и композиционный `bash` — золотой стандарт.** Search-replace экономит output-токены (в 5× дороже input) и исключает тихую потерю строк; `bash` заменяет десятки узких API-обёрток.
- **Берегите префикс и контекст.** Держите `system` и `tools` статичными для prefix caching (чтение из кеша до **20× дешевле** `input`), используйте progressive disclosure (`SKILL.md`), subagents и своевременный compaction.
- **Коэволюция с моделями.** С каждым поколением моделей системные промпты и костыли в harness сжимаются (`mini-SWE-agent`: ~100 строк Python). Стройте жёсткие инварианты в hooks/permissions, а промпты держите короткими.
- **Выбирайте режим по времени цикла:** sync (AI IDE) — для сложных решений и ревью; CLI-first (`git worktree`) и async (cloud-песочница) — для параллельного исполнения хорошо специфицированных задач.

---

## Первоисточники и что почитать дальше

- [SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering (Yang et al., NeurIPS 2024, arXiv:2405.15793)](https://arxiv.org/abs/2405.15793)
- [OpenHands: An Open Platform for AI Software Developers as Generalist Agents (Wang et al., 2024, arXiv:2407.16741)](https://arxiv.org/abs/2407.16741)
- [mini-SWE-agent — The 100-line AI Agent (SWE-agent / Princeton & Stanford)](https://github.com/SWE-agent/mini-swe-agent)
- [Claude Code Documentation — Best Practices & Headless Mode](https://code.claude.com/docs/en/headless)
- [Stanford CS329Z: Engineering AI Agents (Lecture 18: LMs that Code, John Yang)](https://cs329z.stanford.edu/)
- [Stanford CS146S: The Modern Software Developer (W3b Cognition, W4a/W4b Boris Cherny, Fall 2026 Harness Deep Dive)](https://themodernsoftware.dev/)
