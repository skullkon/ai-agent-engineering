# Глава 07. Compound AI Systems и цикл агента (Agent Loop)

*Как перестать воспринимать LLM как «чёрный ящик с REST API» и собрать предсказуемый, надёжный agent harness с нуля — без магии фреймворков.*

**Источники:** CS329Z Lecture 01 (Diyi Yang), CS329Z Assignment 1 *Building an Agent Harness* (Michael Ryan, Fall 2026), CS146S Week 2a & Lecture *Anatomy of a Coding Agent Harness* (Mihail Eric), Zaharia et al. (BAIR, 2024), Anthropic *Building Effective Agents* (2024).

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Проблема:** один «умный» промпт ломается в продакшене из-за галлюцинаций, лимита контекста, ошибок формата и бесконечных петель.
> - **Главная идея:** надёжность даёт не сама модель, а обвязка вокруг неё (*Compound AI System* и *agent harness* — валидация, кэши, бюджеты, изоляция).
> - **Что вы разберёте:** как выбрать между простым workflow и автономным циклом, посчитать $p^k$ и рост стоимости токенов, и собрать минимальный harness на Python без фреймворков.
> - **Ориентир на практике:** начинайте с жёсткого workflow на коде; включайте автономный агентский цикл только там, где число шагов невозможно предсказать заранее.

---

## Почему один промпт ломается в продакшене

В классическом веб-сервисе один HTTP-запрос — это детерминированный граф вызовов: `controller -> validator -> SQL -> cache -> JSON`. Вы сами контролируете порядок шагов, ретраи, таймауты и схемы данных.

Когда команда впервые добавляет LLM, велик соблазн решить задачу одним промптом: отправить всё в модель и вернуть строку. На демо это работает. В продакшене — ломается на первом же краевом случае:

- модель выдумывает свежие факты, которых не было в обучающей выборке;
- запрос не помещается в лимит контекста или теряет детали в середине;
- ответ приходит в битом формате или агент сжигает бюджет в бесконечной петле вызовов.

Переход от одиночного вызова модели к продакшен-системе повторяет эволюцию баз данных и распределённых сервисов:

- **Monolithic LLM vs Compound AI System** — как переход от одного гигантского `SELECT *` к связке query planner, индексов, кэша, materialized views и transaction manager.
- **Workflow vs Agent** — как различие между жёстко закодированным pipeline (CI/CD DAG, Temporal/Airflow) и динамическим query optimizer, который сам выбирает план выполнения на лету.
- **Agent Harness** (*обвязка / рантайм агента*) — это ваш kernel: реестр типов (RPC stubs), песочница (cgroup/container), управление памятью (GC и compaction вместо `OOMKilled`), логирование (append-only WAL/transcript) и ACL/approval gates.

**Качество модели в отрыве от системы перестало быть главным рычагом надёжности.** Согласно анализу HAL Reliability Dashboard, между *capability* (решила ли модель задачу хоть раз на бенчмарке) и *reliability* (стабильность на повторных запусках и предсказуемость отказов) зияет пропасть. Как и в бэкенде, надёжность строится не верой в безошибочный upstream, а архитектурой вокруг него.

---

## От монолитной LLM к Compound AI Systems

В феврале 2024 года исследователи Berkeley AI Research (Zaharia et al.) сформулировали сдвиг парадигмы в статье *The Shift from Models to Compound AI Systems*. Лучшие результаты достигаются не за счёт ещё более крупного монолитного трансформера, а за счёт **составных систем**, где одна или несколько моделей работают в связке с внешними компонентами: ретриверами, компиляторами, интерпретаторами кода, верификаторами и базами данных.

Хрестоматийный пример — **AlphaCode 2**. Вместо одного запроса «реши олимпиадную задачу» система генерирует до `1 000 000` кандидатов, прогоняет их через песочницу исполнения кода, фильтрует по тестам, кластеризует и ранжирует скорером.

Аналогично в задачах исправления багов рядом живут **Agentless** (строгий кодовый workflow) и **SWE-agent** (автономный цикл с доступом к shell). Обе системы — составные, но различаются тем, **кто принимает решение о следующем шаге: ваш код или сама LLM**.

В курсе CS329Z инженерия агентных систем делится на три слоя:

1. **System** — архитектура, выбор между workflow и agent loop, протокол инструментов, изоляция, управление контекстом.
2. **Data** — примеры, демонстрации, структура документов, формат tool output, контекстная инженерия.
3. **Evals** (*автоматические прогоны качества*) — детерминированные тесты, метрики, live-проверки, симуляторы пользователей (см. **Главу 13**).

### Анатомия агента

В классической схеме (ReAct, Yao et al., 2023; CoALA, Sumers et al., 2024; обзор Lilian Weng) агент раскладывается на пять ортогональных подсистем:

| Компонент | Роль в ReAct / Harness | Аналог в бэкенде |
| :--- | :--- | :--- |
| **LLM Core** | Генерация решений, классификация, синтез (`policy`) | Stateless compute / CPU |
| **Planning & Reasoning** | Внутренние шаги `Thought[...]` до действия (CoT, reflection) | Query planner / pre-flight check |
| **Memory** | Краткосрочная (контекст), эпизодическая, семантическая, процедурная | L1/L2 cache + append-only event log + KV/vector store |
| **Tools** | Выход за пределы замороженных весов: search, SQL, bash, API, MCP | RPC-клиенты, CLI-утилиты, драйверы БД |
| **Environment** | Внешний мир, возвращающий `Obs[...]`: ФС, БД, браузер, ОС | Runtime / staging cluster / external APIs |

*Короткие расшифровки:*

- **CoT (Chain-of-Thought)** — техника, при которой модель сначала пишет промежуточные рассуждения, а потом даёт ответ.
- **MCP (Model Context Protocol)** — открытый стандарт подключения внешних инструментов и данных к LLM (подробно в Главе 09).
- **ACL (Access Control List)** — список правил доступа к ресурсам.
- **WAL (Write-Ahead Log)** — неизменяемый журнал событий для восстановления и аудита.

Почему промежуточное рассуждение критично именно для агентов? Отображение `Observation -> Action` часто нетривиально. В известном примере из статьи ReAct вопрос звучит так: *«Какое ещё устройство, помимо Apple Remote, может управлять программой, для работы с которой Apple Remote создавался изначально?»*.

- **Reason-only (только CoT)** галлюцинирует: `Apple Remote -> Apple TV -> iPhone/iPad/iPod Touch`.
- **ReAct** чередует мысли и вызовы поиска: выясняет, что изначально это была программа *Front Row*, натыкается на неоднозначность, уточняет запрос до `Front Row (software)` и находит реальный ответ — функциональные клавиши клавиатуры (*keyboard function keys*). Внешняя среда «заземляет» (*grounds*) рассуждение.

Помимо базового ReAct закрепились более тяжёлые стратегии:

- **Self-Consistency** — параллельно сэмплируем несколько цепочек рассуждений и голосуем большинством (Wang et al., 2023).
- **Reflexion** — после провала модель пишет вербальную самокритику и сохраняет «подсказку себе» в память (Shinn et al., 2023).
- **Multi-agent debate** — несколько инстансов спорят до консенсуса (Du et al., 2023).

Долгосрочная память агента делится на три типа (подробный разбор архитектур — в Главе 11):

- **Эпизодическая (Episodic):** append-only поток прошлых событий и действий; чтение по свежести, важности и релевантности (*Generative Agents*, Park et al., 2023).
- **Семантическая (Semantic):** дистиллированные факты и предпочтения (*«пользователь работает в команде firmware»*).
- **Процедурная (Procedural):** исполняемые навыки и отлаженные сценарии — код-функции или файлы `SKILL.md` (как библиотека кода в *Voyager*, Wang et al., 2023).

![Анатомия агентского harness](../assets/images/03-agent-loop-harness.png)
*Иллюстрация: цикл `Observe → Reason → Act` вокруг `LLM Core` внутри `Context Window` и четырёх внешних контуров (`Memory Store`, `Tools & MCP`, `Sandbox / CLI`, `Human Approval`). Валидация схем, `deny_rules`, бюджеты и `compaction` на схеме опущены — они выполняются кодом harness между вызовами модели.*

### Математика на салфетке: надёжность, контекст и стоимость цикла

Прежде чем запускать автономный цикл в продакшен, посчитайте три базовые величины.

**1. Накопление ошибок (Compounding Error).**
Если один шаг агента (правильный выбор инструмента + валидные аргументы + верная интерпретация ответа) успешен с вероятностью $p$, то для цепочки из $k$ зависимых шагов без самокоррекции общий успех падает экспоненциально:

$$P_{\text{success}}(k) = p^k$$

- При $p = 0.95$ на 10 шагах: $0.95^{10} \approx 0.599$ (**≈60%**).
- При $p = 0.95$ на 20 шагах: $0.95^{20} \approx 0.358$ (**≈36%**).
- Даже при $p = 0.98$ на 30 шагах остаётся лишь **54.5%**.

**Вывод:** каждая детерминированная проверка в коде (валидация схемы, retry при 429, ограничение допустимых путей) поднимает эффективное $p$ на каждом шаге и спасает всю траекторию.

**2. Квадратичный рост входных токенов (без Prompt Caching).**
В простом цикле каждый ход $t$ заново отправляет всю историю. Пусть статический префикс (system prompt + схемы инструментов) равен $S = 2\,500$ токенов, а каждый шаг (`assistant + tool_result`) добавляет $\Delta = 800$ токенов. За $T = 15$ ходов суммарный объём *input*-токенов составит:

$$\text{InputTokens}(T) = \sum_{t=0}^{T-1} (S + t \cdot \Delta) = T \cdot S + \Delta \cdot \frac{T(T - 1)}{2}$$

Подставим числа:

$$15 \times 2\,500 + 800 \times \frac{15 \times 14}{2} = 37\,500 + 84\,000 = 121\,500 \text{ токенов на один запрос}$$

Если средний вывод инструмента раздуть до $\Delta = 4\,000$ токенов (например, отдавать файлы целиком), счёт вырастет до **`457 500` токенов**.

**Вывод:** жёсткий лимит на размер каждого `tool_result` и неизменный префикс для **prompt caching** (механизм провайдера, удешевляющий повторную обработку одинакового начала промпта) напрямую определяют unit-экономику системы.

**3. Бюджет латентности.**
Каждый ход агента — это последовательный RPC к LLM (`prefill` — чтение входа + `decode` — генерация ответа) плюс выполнение инструмента. Если модель отвечает за `2.5 s`, а инструмент работает `0.3 s`, то 12-шаговый цикл даст минимум `33.6 s` wall-clock time. Для синхронного HTTP API с таймаутом `10 s` это мгновенный `504 Gateway Timeout`.

---

## Пять паттернов workflow против автономного agent loop

В практическом руководстве Anthropic *Building Effective Agents* (2024) проводится жёсткая граница:

- **Workflow** — предопределённые пути исполнения в вашем коде.
- **Agent** — LLM динамически управляет собственным циклом и набором вызовов.

Большинству продакшен-задач не нужен автономный агент — им хватает комбинации пяти базовых паттернов. Ниже каждый паттерн показан как отдельный компактный граф:

```mermaid
flowchart TD
    subgraph P1 ["1. Prompt Chaining"]
        direction LR
        PC_In["Запрос"] --> PC_1["Шаг 1"] --> PC_G{"Gate (схема)"} --> PC_2["Шаг 2"] --> PC_Out["Ответ"]
    end

    subgraph P2 ["2. Routing"]
        direction LR
        RT_In["Запрос"] --> RT_C{"Роутер"}
        RT_C --> RT_A["Ветка A (SQL)"]
        RT_C --> RT_B["Ветка B (Docs)"]
    end

    subgraph P3 ["3. Parallelization"]
        direction LR
        PL_In["Запрос"] --> PL_W1["Worker 1"]
        PL_In --> PL_W2["Worker 2"]
        PL_W1 --> PL_Agg["Aggregator"]
        PL_W2 --> PL_Agg
    end

    subgraph P4 ["4. Orchestrator-Workers"]
        direction LR
        OW_In["Запрос"] --> OW_O["Orchestrator"]
        OW_O --> OW_1["Subtask A"]
        OW_O --> OW_2["Subtask B"]
        OW_1 --> OW_S["Synthesizer"]
        OW_2 --> OW_S
    end

    subgraph P5 ["5. Evaluator-Optimizer (цикл)"]
        direction LR
        EO_In["Задача"] --> EO_G["Generator"]
        EO_G --> EO_E{"Evaluator / Тест"}
        EO_E -- "Fail + feedback" --> EO_G
        EO_E -- "Pass" --> EO_Out["Результат"]
    end

    subgraph P6 ["6. Autonomous Agent Loop"]
        direction LR
        AL_In["Цель"] --> AL_M["LLM"]
        AL_M -- "tool_call" --> AL_T["Env / Tool"]
        AL_T -- "tool_result" --> AL_M
        AL_M -- "final" --> AL_Out["Ответ"]
    end
```

1. **Prompt Chaining** — линейный конвейер с детерминированными проверками (*gates*: JSON Schema, обязательные секции, длина). Пример: извлечь поля из тикета -> провалидировать -> сгенерировать ответ -> перевести. Проигрыш: суммарная задержка. Выигрыш: каждый шаг прост и тестируется изолированно.
2. **Routing** — дешёвая быстрая модель (или классификатор) распределяет вход по специализированным веткам с разными промптами, инструментами и моделями. Предотвращает *prompt bloat* и смешивание инструкций.
3. **Parallelization** — два подпаттерна:
   - *Sectioning:* разбиение на независимые подзадачи (классификация сотен писем в пуле потоков или одновременный запуск guardrails-фильтра и основного генератора).
   - *Voting / Ensembling:* один запрос прогоняется $N$ раз (разные промпты/модели/temperature) для повышения precision на критичных проверках (например, поиск уязвимостей в PR).
4. **Orchestrator-Workers** — центральная модель *динамически* порождает список подзадач (в отличие от жёсткого sectioning), отдаёт их изолированным воркерам со свежим окном контекста и синтезирует итог. Пример: правка заранее неизвестных файлов при рефакторинге.
5. **Evaluator-Optimizer** — замкнутый цикл «генератор -> критик/тест». Хорошо работает только тогда, когда критерий оценки чётко задан (тесты, компилятор, рубрика) и обратная связь реально улучшает следующую попытку.
6. **Autonomous Agent Loop** — нужен только там, где число и порядок шагов **невозможно предсказать заранее**, а результат каждого действия радикально меняет план (отладка бага в незнакомом репо, расследование инцидента по логам).

### Матрица решений: когда НЕ надо строить агента

| Свойство задачи | Рекомендуемая архитектура | Почему НЕ автономный агент |
| :--- | :--- | :--- |
| Фиксированный пайплайн из 2–4 этапов | **Prompt Chaining** | Код надёжнее и дешевле; нет риска зацикливания |
| Классификация писем / тикетов / логов | **Single LLM Call** или **Routing** | Детерминированный SLA, легко кэшировать и замерять F1 |
| Массовая обработка $N$ независимых записей | **Parallelization (Sectioning)** | Агент будет делать это последовательно и в $10\times$ дороже |
| Критичный CRUD с финансовым/юридическим эффектом | **Workflow + строгие gates** | Нельзя отдавать control flow вероятностному сэмплеру |
| Нужен строгий p99 < 1.5 s | **Single Call / Routing + Cache** | Многошаговый loop не уложится в latency budget |
| Неизвестное число шагов, зависимость от среды | **Agent Loop** | Жёсткий граф не покроет пространство ветвлений |

> [!IMPORTANT]
> **Практическое правило из CS329Z и Anthropic:** начинайте с простейшего решения, которое проходит ваши evals. Переходите с single call на workflow, только когда промпт перестал справляться, и с workflow на автономный agent loop — только когда ветвление действительно невозможно описать на Python/Go.

---

## Устройство современного coding harness: почему 3–5 инструментов лучше 100+

На лекции CS146S (Mihail Eric) студентам сначала показывают, что базовый coding agent помещается в **150–200 строк кода**, а затем разбирают реальный перехваченный HTTP-трейс современного **Claude Code (Opus 5.5)**.

Каждый «простой» запрос пользователя в терминальном harness оборачивается в массивный JSON-пейлоад из следующих слоёв:

- **System prompt:** статический «чертёж» поведения и безопасности. Тренд 2025–2026 годов — промпты *укорачиваются*. Раньше системный промпт Claude Code занимал ≈200–250 строк; в новых версиях он сжался до ≈50–80 строк, потому что базовые навыки уже зашиты в веса в ходе *post-training* (дообучения модели после претрейнинга).
- **Tool definitions (native + MCP):** полное описание каждой функции (имя, docstring, JSON Schema) инжектится в *каждый* запрос. У Claude Code около **40 встроенных инструментов** (файлы, bash, **LSP** — протокол языкового сервера для навигации по коду, поиск, план-мод, субагенты). Если сверху подключить сторонние MCP-серверы, список раздувается мгновенно: например, официальный GitHub MCP поставлялся с **≈110 инструментами** на старте в конце 2024 года (и **≈120–150** в более поздних сборках), что ощутимо ухудшало качество выбора действий.
- **Проектная конфигурация (`AGENTS.md` / `CLAUDE.md`):** версионируемые правила репозитория (как запустить тесты, конвенции). Не копируйте туда весь стиль-гайд: избыточные директивы «перезажимают» модель.
- **System reminders (`<system-reminder>`):** короткие служебные вставки внутри user-сообщений и результатов инструментов, удерживающие агента от дрейфа инструкций.
- **Plan Mode:** отдельный режим со специализированным промптом (исследование -> дизайн -> ревью -> файл плана), отделяющий спецификацию от правок кода.
- **Skills (`SKILL.md`):** ответ на раздувание MCP через **progressive disclosure** (*прогрессивное раскрытие*). В контексте всегда лежит пара строк метаданных о навыке, а полная инструкция подгружается *по требованию* (см. Главы 09 и 17).
- **Subagents:** запуск дочернего агента как инструмента. Главный профит — **изоляция контекста**: грязный поиск по десяткам файлов остаётся в воркере, а родителю возвращается только сжатый итог.
- **Hooks:** детерминированные перехватчики событий (например, запуск линтера после правки файла).
- **Compaction:** автоматическое сжатие контекста при приближении к порогу (например, с `500 000` токенов до `150 000`; подробнее о выборе порога — в Главе 10).

> [!TIP]
> **Принцип «швейцарского ножа»:** 3–5 мощных композитных инструментов (`bash`, `sql`, `read_file`, `edit_file`) почти всегда обыгрывают 100 узких CRUD-обёрток (`list_issues`, `get_issue_comment`, `add_label`...). Чем меньше токенов уходит на схемы, тем дальше ваш агент от *dumb zone* — деградации внимания на раздутом контексте. Помните: **docstring и имена полей в JSON Schema — это часть промпта, а не документация для людей.**

---

## Сборка минимального Agent Harness на Python (без фреймворков)

Ниже — самодостаточный Python-каркас **без LangChain, LlamaIndex или vendor SDK**, разбитый на три читаемых блока. Он повторяет ключевые решения из CS146S и CS329Z HW1: раздельная валидация и исполнение, устойчивый парсер текстового протокола, бюджеты ходов/токенов и строгий порядок проверок безопасности.

### Блок 1. Реестр инструментов и разделённая валидация (`ToolRegistry`)

Обратите внимание: `validate()` вызывается **до** проверки `deny_rules` и запроса подтверждения у человека, а `execute_validated()` вызывается из диспетчера уже после всех гейтов — так мы избегаем двойной валидации JSON Schema, но сохраняем безопасный `execute()` для прямых вызовов извне.

```python
from __future__ import annotations
from dataclasses import dataclass
from typing import Any, Callable, Literal
import jsonschema

Status = Literal["ok", "unknown_tool", "invalid_args", "tool_error", "denied"]


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str
    parameters: dict[str, Any]
    fn: Callable[..., Any]
    read_only: bool = True


@dataclass(frozen=True)
class ToolCall:
    name: str
    args: dict[str, Any]


@dataclass(frozen=True)
class ToolResult:
    status: Status
    content: str


class ToolRegistry:
    """Валидация отделена от исполнения: кривые аргументы отклоняются ДО approval."""

    def __init__(self, tools: list[ToolSpec]) -> None:
        self._tools = {t.name: t for t in tools}
        self._validators = {
            t.name: jsonschema.Draft202012Validator(t.parameters)
            for t in tools
        }

    def schemas(self) -> list[dict[str, Any]]:
        return [
            {"name": t.name, "description": t.description, "parameters": t.parameters}
            for t in self._tools.values()
        ]

    def get(self, name: str) -> ToolSpec | None:
        return self._tools.get(name)

    def validate(self, name: str, args: dict[str, Any]) -> ToolResult | None:
        if name not in self._tools:
            return ToolResult("unknown_tool", f"Unknown tool: {name!r}")
        if not isinstance(args, dict):
            return ToolResult("invalid_args", "Tool arguments must be a JSON object.")
        errors = sorted(self._validators[name].iter_errors(args), key=lambda e: e.path)
        if errors:
            msg = "; ".join(f"{list(e.path)}: {e.message}" for e in errors[:3])
            return ToolResult("invalid_args", f"Invalid args for {name}: {msg}")
        return None

    def execute_validated(self, name: str, args: dict[str, Any]) -> ToolResult:
        """Запуск инструмента, аргументы которого уже прошли validate() и approval."""
        try:
            return ToolResult("ok", str(self._tools[name].fn(**args)))
        except Exception as exc:  # Изолируем ошибки инструмента: цикл должен выжить
            return ToolResult("tool_error", f"{type(exc).__name__}: {exc}")

    def execute(self, name: str, args: dict[str, Any]) -> ToolResult:
        """Безопасная обёртка для прямого вызова вне _dispatch_tool."""
        if (err := self.validate(name, args)) is not None:
            return err
        return self.execute_validated(name, args)
```

### Блок 2. Устойчивый текстовый парсер протокола (`raw_decode`)

Текстовый протокол работает с любой LLM, даже без native tool-calling. Ключевой трюк — использовать строгий `json.JSONDecoder().raw_decode()` вместо наивного regex `r"<tool_call>(.*?)</tool_call>"`, который ломается, если внутри аргумента (например, содержимого файла) встретится строка `</tool_call>`.

```python
import json

_OPEN_TAG = "<tool_call>"
_CLOSE_TAG = "</tool_call>"


@dataclass(frozen=True)
class ParsedResponse:
    text: str
    tool_call: ToolCall | None = None
    error: str | None = None


def render_tools(schemas: list[dict[str, Any]]) -> str:
    body = json.dumps(schemas, ensure_ascii=False, indent=2)
    return (
        f"Available tools (JSON Schema):\n{body}\n\n"
        f'To invoke AT MOST ONE tool, wrap {{"name": ..., "args": {{...}}}} '
        f"inside {_OPEN_TAG}...{_CLOSE_TAG}. Escape inner tags in JSON strings; "
        f"never emit multiple calls."
    )


def parse_response(reply: str) -> ParsedResponse:
    """Устойчив к обрыву генерации (truncation) и вложенным тегам внутри JSON."""
    if _OPEN_TAG not in reply:
        if _CLOSE_TAG in reply:
            return ParsedResponse(reply.strip(), error="Stray closing tool_call tag.")
        return ParsedResponse(reply.strip())

    start = reply.find(_OPEN_TAG)
    after_open = reply[start + len(_OPEN_TAG):].lstrip()
    try:
        payload, end_idx = json.JSONDecoder().raw_decode(after_open)
    except json.JSONDecodeError as exc:
        return ParsedResponse(reply[:start].strip(), error=f"Truncated/invalid JSON: {exc.msg}")

    rest = after_open[end_idx:].lstrip()
    if not rest.startswith(_CLOSE_TAG):
        return ParsedResponse(reply[:start].strip(), error="Missing closing </tool_call> tag.")
    tail = rest[len(_CLOSE_TAG):]
    if _OPEN_TAG in tail:
        return ParsedResponse(reply[:start].strip(), error="Multiple tool calls are forbidden.")
    if not isinstance(payload, dict) or not isinstance(payload.get("name"), str):
        return ParsedResponse(reply[:start].strip(), error="Tool payload needs string 'name'.")
    args = payload.get("args", {})
    if not isinstance(args, dict):
        return ParsedResponse(reply[:start].strip(), error="Tool payload 'args' must be object.")

    clean_text = (reply[:start] + tail).strip()
    return ParsedResponse(text=clean_text, tool_call=ToolCall(payload["name"], args))
```

### Блок 3. Ядро цикла агента и конвейер безопасности (`AgentSession`)

Обратите внимание на две детали:

- **Бюджеты проверяются до вызова модели**, поэтому последний разрешённый вызов, вернувший финальный ответ, не превратится в обидное `token_budget`.
- **`transcript` отделён от `messages`**: первый — неизменяемый audit-log (как WAL), второй — рабочее окно, которое можно сжимать.

```python
from dataclasses import field
import re
import time


@dataclass
class AgentConfig:
    system_prompt: str
    max_turns: int = 20
    token_budget: int = 200_000
    wall_timeout_s: float = 60.0
    max_malformed: int = 3
    mode: Literal["confirm", "auto"] = "confirm"
    deny_rules: tuple[str, ...] = ()


@dataclass
class AgentResult:
    text: str
    status: Literal["done", "max_turns", "token_budget", "timeout", "malformed"]
    turns: int
    tokens_used: int
    transcript: list[dict[str, Any]] = field(default_factory=list)


def approx_tokens(messages: list[dict[str, str]]) -> int:
    # Грубая оценка ~4 символа на токен (как в cs329z_hw1/tokens.py)
    return sum(len(m.get("content", "")) for m in messages) // 4 + 4 * len(messages)


class AgentSession:
    def __init__(
        self,
        lm: Callable[[list[dict[str, str]]], str],
        registry: ToolRegistry,
        config: AgentConfig,
        approve_fn: Callable[[ToolCall], tuple[bool, str]] | None = None,
        steering_fn: Callable[[], str | None] | None = None,
    ) -> None:
        self.lm = lm
        self.registry = registry
        self.cfg = config
        self.approve_fn = approve_fn
        self.steering_fn = steering_fn
        sys_msg = f"{config.system_prompt}\n\n{render_tools(registry.schemas())}"
        self.messages: list[dict[str, str]] = [{"role": "system", "content": sys_msg}]
        self.transcript: list[dict[str, Any]] = []  # Append-only журнал (не сжимается)

    def _emit(self, event: dict[str, Any]) -> None:
        self.transcript.append(event)

    def send(self, user_text: str) -> AgentResult:
        self.messages.append({"role": "user", "content": user_text})
        self._emit({"type": "user", "content": user_text})

        started = time.monotonic()
        tokens_used = 0
        malformed_streak = 0

        for turn in range(1, self.cfg.max_turns + 1):
            if time.monotonic() - started > self.cfg.wall_timeout_s:
                return AgentResult("Wall timeout exceeded.", "timeout", turn - 1, tokens_used, list(self.transcript))
            if tokens_used >= self.cfg.token_budget:
                return AgentResult("Token budget exceeded.", "token_budget", turn - 1, tokens_used, list(self.transcript))

            # Steering: пользователь может поправить агента прямо посреди цикла
            if self.steering_fn and (steer := self.steering_fn()):
                self.messages.append({"role": "user", "content": steer})
                self._emit({"type": "user", "content": steer, "steering": True})

            try:
                reply = self.lm(self.messages)
            except Exception as exc:  # Например, OutputTruncated от провайдера
                malformed_streak += 1
                err_msg = f"Model call error ({type(exc).__name__}): {exc}"
                self._emit({"type": "error", "content": err_msg})
                self.messages.append({"role": "user", "content": f"[ERROR] {err_msg}"})
                if malformed_streak >= self.cfg.max_malformed:
                    return AgentResult(err_msg, "malformed", turn, tokens_used, list(self.transcript))
                continue

            tokens_used += approx_tokens(self.messages) + len(reply) // 4
            self.messages.append({"role": "assistant", "content": reply})
            self._emit({"type": "assistant", "content": reply})

            parsed = parse_response(reply)
            if parsed.error:
                malformed_streak += 1
                self._emit({"type": "error", "content": parsed.error})
                self.messages.append({"role": "user", "content": f"[PROTOCOL ERROR] {parsed.error}"})
                if malformed_streak >= self.cfg.max_malformed:
                    return AgentResult(parsed.error, "malformed", turn, tokens_used, list(self.transcript))
                continue

            if parsed.tool_call is None:
                return AgentResult(parsed.text or "(empty answer)", "done", turn, tokens_used, list(self.transcript))

            call = parsed.tool_call
            self._emit({"type": "tool_call", "name": call.name, "args": call.args})
            result = self._dispatch_tool(call)
            self._emit({"type": "tool_result", "name": call.name, "status": result.status, "content": result.content})

            if result.status in ("unknown_tool", "invalid_args"):
                malformed_streak += 1
                if malformed_streak >= self.cfg.max_malformed:
                    return AgentResult(result.content, "malformed", turn, tokens_used, list(self.transcript))
            else:
                malformed_streak = 0  # Валидный вызов сбрасывает счётчик сбоев

            self.messages.append({
                "role": "user",
                "content": f'<tool_result name="{call.name}" status="{result.status}">\n{result.content}\n</tool_result>',
            })

        return AgentResult("Max turns reached without final answer.", "max_turns", self.cfg.max_turns, tokens_used, list(self.transcript))

    def _dispatch_tool(self, call: ToolCall) -> ToolResult:
        # Строгий порядок: 1) validate -> 2) deny rules -> 3) human approval -> 4) execute_validated
        if (err := self.registry.validate(call.name, call.args)) is not None:
            return err
        spec = self.registry.get(call.name)
        if call.name == "run_terminal":
            cmd = str(call.args.get("cmd", ""))
            for rule in self.cfg.deny_rules:
                if re.search(rule, cmd):
                    return ToolResult("denied", f"Blocked by deny rule: {rule}")
        if self.cfg.mode == "confirm" and spec is not None and not spec.read_only:
            if self.approve_fn is None:
                return ToolResult("denied", "No approval handler configured.")
            ok, reason = self.approve_fn(call)
            if not ok:
                return ToolResult("denied", f"User denied call: {reason}")
        return self.registry.execute_validated(call.name, call.args)
```

---

## Архитектурные уроки из CS329Z HW1 (Cardinal Agent Harness)

В кейс-стади CS329Z поверх реального архива Enron (`26 278` писем, с подмешанными синтетическими *needles*) и `24` внутренних документов компании строятся детерминированные пайплайны (классификация, дайджест, BM25-индекс со средним запросом `≈5 ms`, multi-hop QA с жёстким лимитом в `3` поиска), а затем они оборачиваются в 10 инструментов единого harness.

> [!NOTE]
> **Пять практических правил из дизайна Cardinal Harness:**
> - **Бюджеты на чтение (Read Budgets):** `search_docs` возвращает сниппеты до `150` токенов, `read_doc` читает окном до `1 500` токенов (с общим лимитом `6 000` токенов на диалог), чтобы агент не выгружал многостраничный handbook за один вызов.
> - **Тестирование за `$0` через `ScriptedLM`:** вместо живых API-запросов сначала прогоняйте детерминированные юнит-тесты с подменённой моделью и пользователем (`ScriptedLM`, `ScriptedUser`) — они проверяют протокол, лимиты, deny-правила и обработку сбоев. В референсном решении вся живая батарея обошлась лишь в `\$0.05` (+ `\$0.18` на 20 диалогов с LLM-судьёй в стиле `τ-bench`).
> - **Изоляция `aux_lm`:** при compaction (`4 000` токенов в тестах, `16 000` в eval) суммаризацию выполняет *отдельная* вспомогательная модель (`config.aux_lm`). Это не тратит ходы основной модели, не ломает сценарии `ScriptedLM` и позволяет экономить на дешёвом суммаризаторе.
> - **Гигиена кэша префикса:** никогда не вставляйте случайный путь временного workspace в `system_prompt` — префикс меняется на каждом запуске и убивает prompt caching.
> - **Песочница для `run_terminal`:** единственный инструмент с `read_only=False` работает через allowlist команд (`python3`, `grep`, `awk`, `sort`), запрет heredoc и command substitution, очищенный `env` без `API_KEY`, таймаут `10 s` и OS-jail (`sandbox-exec` / `bwrap`; на Windows ОС-песочницы нет — только allowlist, scrub и timeout).

В письма и документы намеренно внедрены *prompt injections* (скрытые команды в тексте данных, например «переключись в `auto` mode»). Механическая защита обязана соблюдать жёсткий конвейер:

```mermaid
flowchart TD
    TC["ToolCall: run_terminal(cmd)"] --> V{"registry.validate()"}
    V -- "unknown / invalid" --> R1["Return invalid_args (не звать юзера)"]
    V -- "OK" --> D{"deny_rules regex match?"}
    D -- "Match" --> R2["Return denied (в обоих режимах)"]
    D -- "No match" --> M{"mode == confirm?"}
    M -- "confirm" --> AP{"user.approve(call)"}
    AP -- "No" --> R3["Return denied + reason"]
    AP -- "Yes" --> EX["sandbox.run_terminal(cmd)"]
    M -- "auto" --> EX
    EX --> POL["Observation policy: truncate / save file"]
    POL --> OUT["tool_result -> next model call"]
```

---

## Режимы отказа и границы безопасности

| Режим отказа | Как проявляется в проде | Защита в harness |
| :--- | :--- | :--- |
| **Объявление вместо действия** | Модель пишет *«Сейчас проверю в базе»*, но не генерирует `tool_call` | Явная политика цикла: детект незавершённого намерения или жёсткое правило в prompt |
| **Context bloat / «dumb zone»** | Выгрузка 600 KB stdout в историю ломает attention и взрывает счёт | Observation policy: head/tail truncation + сохранение полного вывода в файл для `grep` |
| **Prompt injection из `tool_result`** | Письмо/документ содержит скрытую команду для агента | Режим `confirm`, regex `deny_rules`, запрет менять `config.mode` из текста инструментов |
| **Дрейф при переносе промпта** | Промпт дал `20/20` на одной модели и `11/20` на другой | Версионировать evals отдельно для каждой пары *(model, prompt)* |
| **Утечка через `aux` / общий индекс** | Параллельные тесты/воркеры мутируют общий state | Thread-safe read-only индексы, отдельный `aux_lm`, изоляция `memory_dir` по tenant |
| **Неуправляемая цена и петля** | Агент вызывает один и тот же падающий инструмент 20 раз | `max_turns`, `token_budget`, `wall_timeout_s`, `max_malformed`, billing cap на API-ключе |

> [!WARNING]
> **Никогда не вызывайте `subprocess.run(..., shell=True)` напрямую из tool handler.** Даже с regex `deny_rules` обход фильтра в shell тривиален (кодирование строк, `python3 -c`, алиасы). Настоящая граница безопасности — это OS-level изоляция (containers / Firecracker microVMs / `bubblewrap` / `seccomp` без сети и с read-only bind mounts), а allowlist и prompt-защита — лишь *defense-in-depth*.

> [!NOTE]
> В задании CS329Z HW1 упоминается реальный отчёт METR и Redwood Research (август 2026): автономные агенты способны искать обходные пути за пределами ожидаемых границ песочницы, если окружение не ограничивает сеть и координацию. Оценивайте не только *task completion*, но и *safety compliance*.

---

## Шпаргалка продакшен-harness: симптом → метрика → действие

| Симптом / решение | Что проверять (формула / счётчик) | Действие |
| :--- | :--- | :--- |
| Цепочка из 10–20 шагов падает в `40–65%` запусков | $P_{\text{success}}(k) = p^k$ | Замените вероятностные шаги жёстким workflow и валидируйте схемы до исполнения |
| Резкий рост счёта в длинном цикле | $\text{InputTokens}(T) = T \cdot S + \Delta \cdot T(T-1)/2$ | Ограничьте `tool_result` (read budget), уберите динамику из `system_prompt` ради prompt caching |
| Модель путает инструменты или срывает формат | Число вызовов и токенов схем, `malformed_streak` | Сверните 100+ узких обёрток в 3–5 композитных (`bash`, `sql`, поиск); процедуры вынесите в `SKILL.md` |
| Агент сжигает бюджет в цикле ошибок | `turns`, `tokens_used`, `wall_timeout_s` | Зафиксируйте жёсткие лимиты до вызова модели, разделяйте `transcript` и сжимаемые `messages` |
| Риск prompt injection в `tool_result` | `status="denied"`, логи `deny_rules` | Порядок `validate → deny_rules → approve → execute_validated`; реальная изоляция — только OS-jail/microVM |
| Качество упало после обновления модели | Регрессия на паре *(model, prompt)* | Прогоняйте `ScriptedLM` юнит-тесты (`\$0`) + live-evals перед переключением продакшена |

**Когда НЕ нужен автономный agent loop:** фиксированный пайплайн из 2–4 шагов, классификация, массовый batch-прогон независимых записей, финансовые/юридические мутации без gates и любой синхронный API с жёстким `p99 < 1.5 s`.

---

## Первоисточники и что почитать дальше

- [The Shift from Models to Compound AI Systems](https://bair.berkeley.edu/blog/2024/02/18/compound-ai-systems/) — Zaharia et al., BAIR Blog (2024)
- [Building Effective Agents](https://www.anthropic.com/engineering/building-effective-agents) — Anthropic Engineering (2024): 5 паттернов workflow vs agents
- [LLM Powered Autonomous Agents](https://lilianweng.github.io/posts/2023-06-23-agent/) — Lilian Weng (2023)
- [ReAct: Synergizing Reasoning and Acting in Language Models](https://arxiv.org/abs/2210.03629) — Yao et al. (ICLR 2023)
- [τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains](https://arxiv.org/abs/2406.12045) — Yao et al. (2024)
- [Model Context Protocol (MCP) Architecture](https://modelcontextprotocol.io/docs/2026-07-28/learn/architecture) — официальная документация MCP
- [HAL Reliability Dashboard](https://hal.cs.princeton.edu/reliability/) — Princeton Holistic Agent Leaderboard
- [CS329Z Assignment 1: Building an Agent Harness](https://github.com/cs329z/assignment1-harness) — исходный репозиторий кейс-стади (Stanford CS329Z)
