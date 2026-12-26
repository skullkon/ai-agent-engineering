# Глава 07. Compound AI Systems и цикл агента (Agent Loop)

*Как перестать воспринимать LLM как «чёрный ящик с REST API» и собрать предсказуемый, надёжный agent harness с нуля — без магии фреймворков.*

**Источники:** CS329Z Lecture 01 (Diyi Yang), CS329Z Assignment 1 *Building an Agent Harness* (Michael Ryan, Fall 2026), CS146S Week 2a & Lecture *Anatomy of a Coding Agent Harness* (Mihail Eric), Zaharia et al. (BAIR, 2024), Anthropic *Building Effective Agents* (2024).

---

## Зачем это бэкенд-инженеру

В классическом веб-сервисе один HTTP-запрос — это детерминированный граф вызовов: `controller -> validator -> SQL -> cache -> JSON`. Вы сами контролируете порядок шагов, ретраи, таймауты и схемы данных. Когда команда впервые добавляет LLM, велик соблазн решить задачу одним промптом: отправить всё в модель и вернуть строку. На демо это работает. В продакшене — ломается на первом же краевом случае: модель галлюцинирует свежие факты, не помещается в лимит контекста, путает формат ответа или сжигает бюджет токенов в бесконечной петле.

Переход от одного вызова модели к продакшен-системе удивительно похож на эволюцию баз данных и распределённых сервисов:

- **Monolithic LLM vs Compound AI System** — как переход от одного гигантского `SELECT *` к связке query planner, индексов, кэша, materialized views и transaction manager.
- **Workflow vs Agent** — как различие между жёстко закодированным pipeline (CI/CD DAG, orchestrator в Temporal/Airflow) и динамическим query optimizer, который сам выбирает план выполнения на лету.
- **Agent Harness** — это ваш runtime/kernel: реестр типов (RPC stubs), песочница (cgroup/container), управление памятью (GC и compaction вместо `OOMKilled`), логирование (append-only WAL/transcript) и ACL/approval gates.

Ключевой инсайт, с которого начинается инженерная зрелость в AI: **качество модели в отрыве от системы перестало быть главным рычагом надёжности.** Согласно анализу HAL Reliability Dashboard, между *capability* (решила ли модель задачу хоть раз на бенчмарке) и *reliability* (стабильность на повторных запусках, устойчивость к мелким возмущениям, предсказуемость отказов) зияет пропасть. Как и в бэкенде, надёжность строится не верой в безошибочный upstream, а архитектурой вокруг него.

---

## От монолитной LLM к Compound AI Systems

В феврале 2024 года исследователи Berkeley AI Research (Zaharia et al.) сформулировали сдвиг парадигмы в статье *The Shift from Models to Compound AI Systems*: state-of-the-art результаты достигаются не за счёт ещё более крупного монолитного трансформера, а за счёт **составных систем**, где одна или несколько моделей взаимодействуют с внешними компонентами — ретриверами, компиляторами, интерпретаторами кода, верификаторами и базами данных.

Хрестоматийный пример — **AlphaCode 2**: вместо одного запроса «реши олимпиадную задачу» система генерирует до `1 000 000` кандидатов, прогоняет их через песочницу исполнения кода, фильтрует по тестам, кластеризует и ранжирует скорером. Аналогично в задачах исправления багов рядом живут **Agentless** (строгий кодовый workflow) и **SWE-agent** (автономный цикл с доступом к shell). Обе системы — составные, но различаются тем, **кто принимает решение о следующем шаге: ваш код или сама LLM**.

В курсе CS329Z инженерия агентных систем делится на три слоя:
1. **System** — архитектура, выбор между workflow и agent loop, протокол инструментов, изоляция, управление контекстом.
2. **Data** — примеры, демонстрации, структура документов, формат tool output, контекстная инженерия.
3. **Evals** — детерминированные тесты, метрики, live-проверки, симуляторы пользователей (см. Главу 12).

### Анатомия агента

В классической схеме (ReAct, Yao et al., 2023; Cognitive Language Agents, Sumers & Yao, 2024; обзор Lilian Weng) агент раскладывается на пять ортогональных подсистем:

| Компонент | Роль в ReAct / Harness | Аналог в бэкенде |
| :--- | :--- | :--- |
| **LLM Core** | Генерация решений, классификация, синтез (`policy`) | Stateless compute / CPU |
| **Planning & Reasoning** | Внутренние шаги `Thought[...]` до действия (CoT, reflection, planning) | Query planner / pre-flight check |
| **Memory** | Краткосрочная (контекст), эпизодическая, семантическая, процедурная | L1/L2 cache + append-only event log + KV/vector store |
| **Tools** | Выход за пределы замороженных весов: search, SQL, bash, API, MCP | RPC-клиенты, CLI-утилиты, драйверы БД |
| **Environment** | Внешний мир, возвращающий `Obs[...]`: ФС, БД, браузер, ОС | Runtime / staging cluster / external APIs |

Почему промежуточное рассуждение (*reasoning*) критично именно для агентов? Маппинг `Observation -> Action` часто нетривиален. В известном примере из статьи ReAct вопрос звучит так: *«Какое ещё устройство, помимо Apple Remote, может управлять программой, для работы с которой Apple Remote создавался изначально?»*. Модель в режиме **Reason-only (CoT)** галлюцинирует связку `Apple Remote -> Apple TV -> iPhone/iPad/iPod Touch`. Агент **ReAct** чередует мысли и вызовы поиска: сначала выясняет, что изначально это была программа *Front Row*, получает неоднозначность по запросу `Front Row`, уточняет запрос до `Front Row (software)` и находит реальный ответ — функциональные клавиши клавиатуры (*keyboard function keys*). Внешняя среда «заземляет» (*grounds*) рассуждение.

Помимо базового ReAct в литературе закрепились более тяжёлые стратегии рассуждения: **Self-Consistency** (параллельное сэмплирование нескольких цепочек и голосование большинством — Wang et al., 2023), **Reflexion** (вербальная самокритика неудавшейся траектории и запись «подсказки себе» в память — Shinn et al., 2023) и **Multi-agent debate** (несколько инстансов спорят до консенсуса — Du et al., 2023).

Отдельного внимания заслуживает таксономия долгосрочной памяти (контекстное окно не резиновое и теряет точность на длинной дистанции):
- **Эпизодическая (Episodic):** append-only поток прошлых событий и действий; чтение по эвристикам (свежесть + важность + релевантность), как в *Generative Agents* (Park et al., 2023).
- **Семантическая (Semantic):** дистиллированные факты и предпочтения пользователя, извлечённые моделью из диалогов (например, *«пользователь работает в команде firmware»*).
- **Процедурная (Procedural):** исполняемые навыки и отлаженные сценарии — код-функции или `SKILL.md` (как библиотека кода в *Voyager*, Wang et al., 2023).

![Анатомия агентского harness](../assets/images/03-agent-loop-harness.png)
*Иллюстрация: анатомия агентского harness вокруг ядра LLM — системные инструкции, реестр инструментов, слой управления контекстом, память, цикл исполнения и песочница среды.*

### Математика на салфетке: надёжность, контекст и стоимость цикла

Прежде чем запускать автономный цикл в продакшен, посчитайте три базовые величины:

1. **Накопление ошибок (Compounding Error).** Если один шаг агента (правильный выбор инструмента + валидные аргументы + верная интерпретация ответа) успешен с вероятностью $p$, то для цепочки из $k$ зависимых шагов без самокоррекции вероятность общего успеха падает экспоненциально:
   $$P_{\text{success}}(k) = p^k$$
   При $p = 0.95$ (казалось бы, отлично!) на 10 шагах вы получите $0.95^{10} \approx 0.599$ — лишь **60%**, а на 20 шагах — $0.95^{20} \approx 0.358$ (**36%**). Даже при $p = 0.98$ на 30 шагах остаётся $54.5\%$. Отсюда главное правило: **каждая детерминированная проверка в коде** (валидация схемы, retry при 429, ограничение допустимых путей) поднимает эффективное $p$ на каждом шаге и спасает всю траекторию.

2. **Квадратичный рост входных токенов (без Prompt Caching).** В простом цикле каждый ход $t$ заново отправляет всю историю. Пусть статический префикс (system prompt + tool schemas) равен $S = 2\,500$ токенов, а каждый шаг (`assistant + tool_result`) добавляет $\Delta = 800$ токенов. За $T = 15$ ходов суммарный объём *input*-токенов составит:
   $$\text{InputTokens}(T) = \sum_{t=0}^{T-1} (S + t\cdot\Delta) = T\cdot S + \Delta\cdot\frac{T(T-1)}{2}$$
   Подставим числа: $15 \times 2\,500 + 800 \times \frac{15 \times 14}{2} = 37\,500 + 84\,000 = 121\,500$ input-токенов на *один* запрос пользователя! Если средний tool output раздуть до $\Delta = 4\,000$ токенов (например, отдавать файлы целиком), счёт вырастает до $457\,500$ токенов. **Вывод:** жёсткий лимит на размер каждого `tool_result` и неизменный префикс для provider prompt caching (дисконтирующего повторный префикс) напрямую определяют unit-экономику системы.

3. **Бюджет латентности.** Каждый ход агента — это последовательный RPC к LLM (`prefill + decode`) плюс выполнение инструмента. Если модель отвечает за `2.5 s`, а инструмент работает `0.3 s`, то 12-шаговый цикл даст минимум `33.6 s` wall-clock time. Для синхронного HTTP API с таймаутом `10 s` это мгновенный `504 Gateway Timeout`.

---

## Пять паттернов workflow против автономного agent loop

В практическом руководстве Anthropic *Building Effective Agents* (2024) проводится жёсткая граница: **workflow** (предопределённые пути исполнения в вашем коде) против **agent** (LLM динамически управляет собственным циклом и набором вызовов). Большинству продакшен-задач не нужен автономный агент — им хватает комбинации пяти базовых паттернов.

```mermaid
flowchart LR
    U["Запрос"] --> C1["Prompt Chaining: шаг 1 -> gate -> шаг 2"]
    U --> R["Routing: классификатор"]
    R --> R1["Ветка A (SQL)"]
    R --> R2["Ветка B (Docs)"]
    U --> P["Parallelization: sectioning / voting"]
    P --> P1["Worker 1"]
    P --> P2["Worker 2"]
    P1 --> Agg["Aggregator"]
    P2 --> Agg
    U --> O["Orchestrator-Workers: динамическая декомпозиция"]
    U --> E["Evaluator-Optimizer: цикл генерации и критики"]
    U --> A["Autonomous Agent Loop: LLM сама выбирает стоп и tools"]
```

1. **Prompt Chaining** — линейный конвейер: выход шага $i$ попадает на вход шага $i+1$, а между ними стоят детерминированные *gates* (проверка JSON Schema, наличие обязательных секций, длина текста). Пример: извлечь поля из тикета -> провалидировать -> сгенерировать ответ -> перевести на язык клиента. Проигрыш: суммарная задержка. Выигрыш: каждый промпт прост и тестируется изолированно.
2. **Routing** — дешёвая быстрая модель (или классификатор) распределяет вход по специализированным веткам с разными промптами, инструментами и даже моделями. Пример: простые FAQ уходят в лёгкую модель, сложные вопросы по биллингу — в тяжёлую с доступом к БД платежей. Предотвращает *prompt bloat* и взаимное загрязнение инструкций.
3. **Parallelization** — два подпаттерна:
   - *Sectioning:* разбиение на независимые подзадачи (как классификация 280 писем за день в CS329Z HW1 через пул потоков, или одновременный запуск guardrails-фильтра и основного генератора).
   - *Voting / Ensembling:* один и тот же запрос прогоняется $N$ раз (разные промпты/модели/temperature) для повышения precision на критичных проверках (например, поиск уязвимостей в PR).
4. **Orchestrator-Workers** — центральная модель анализирует нетривиальный запрос, *динамически* порождает список подзадач (в отличие от жёсткого sectioning), отдаёт их изолированным worker-моделям со свежим контекстным окном и синтезирует результат. Классический пример: правка нескольких заранее неизвестных файлов при рефакторинге или deep research по 5–10 источникам.
5. **Evaluator-Optimizer** — замкнутый цикл «генератор -> критик/тест»: один вызов создаёт артефакт, второй (или компилятор/линтер!) оценивает его по рубрике и возвращает конкретные замечания для следующей итерации. Хорошо работает только тогда, когда критерий оценки чётко задан и обратная связь действительно улучшает выход.

**Autonomous Agent Loop** нужен только там, где число и порядок шагов **невозможно предсказать заранее**, а результат каждого действия радикально меняет дальнейший план (отладка бага в незнакомом репозитории, многошаговое расследование инцидента по логам и почте, интерактивное уточнение требований у человека).

### Матрица решений: когда НЕ надо строить агента

| Свойство задачи | Рекомендуемая архитектура | Почему НЕ автономный агент |
| :--- | :--- | :--- |
| Фиксированный пайплайн из 2–4 этапов | **Prompt Chaining** | Код надёжнее и дешевле; нет риска зацикливания |
| Классификация писем / тикетов / логов | **Single LLM Call** или **Routing** | Детерминированный SLA, легко кэшировать и замерять F1 |
| Массовая обработка $N$ независимых записей | **Parallelization (Sectioning)** | Агент будет делать это последовательно и в $10\times$ дороже |
| Критичный CRUD с финансовым/юридическим эффектом | **Workflow + строгие gates** | Нельзя отдавать control flow вероятностному сэмплеру |
| Нужен строгий p99 < 1.5 s | **Single Call / Routing + Cache** | Многошаговый loop не уложится в latency budget |
| Неизвестное число шагов, зависимость от среды (код, поиск) | **Agent Loop** | Жёсткий граф не покроет пространство ветвлений |

> [!IMPORTANT]
> **Практическое правило из CS329Z и Anthropic:** начинайте с простейшего решения, которое проходит ваши evals. Переходите с single call на workflow, только когда промпт перестал справляться, и с workflow на автономный agent loop — только когда ветвление действительно невозможно описать на Python/Go.

---

## Анатомия современного harness и минимализм инструментов

На лекции CS146S (Mihail Eric) студентам сначала показывают, что базовый coding agent помещается в **150–200 строк кода**, а затем разбирают реальный перехваченный HTTP-трейс (Wireshark-стиль) современного **Claude Code (Opus 5.5)**, чтобы увидеть, что на самом деле скрывается под капотом терминала.

Каждый «простой» запрос пользователя в современном coding harness оборачивается в массивный JSON-пейлоад из следующих слоёв:

- **System prompt:** статический «чертёж» поведения, правил безопасности и формата работы с памятью. Интересный тренд 2025–2026 годов: промпты *укорачиваются*. Если раньше системный промпт Claude Code занимал ~200–250 строк (объясняя, как пользоваться Git и задачами), то в новых версиях он сжался примерно до ~50–80 строк — базовые навыки уже «зашиты» в веса в ходе post-training, а лишний текст отъедает полезное окно.
- **Tool definitions (native + MCP):** полное описание каждой функции (имя, docstring, JSON Schema аргументов) инжектится в *каждый* запрос. У Claude Code около **40 встроенных инструментов** (файлы, bash, LSP, поиск, cron, план-мод, субагенты). Если сверху подключить сторонние MCP-серверы (`mcp__...`), список раздувается мгновенно. На заре MCP в конце 2024 года официальный GitHub MCP поставлялся с **~110 инструментами** из коробки — и это ощутимо ухудшало поведение агента!
- **Проектная конфигурация (`AGENTS.md` / `CLAUDE.md`):** управляемый пользователем аналог системного промпта (как запустить тесты, структура репо, конвенции). Сюда не стоит копировать весь стиль-гайд: избыточные директивы переобучают и «перезажимают» модель.
- **System reminders (`<system-reminder>`):** короткие служебные вставки внутри user-сообщений и результатов инструментов, которые удерживают агента от «дрейфа» инструкций на длинной дистанции.
- **Plan Mode:** отдельный режим со специализированным промптом (исследование -> дизайн -> ревью -> файл плана), отделяющий спецификацию от правок кода.
- **Skills (`SKILL.md`):** ответ на проблему раздувания MCP. Вместо того чтобы инжектить 50 килобайт схем на каждом ходе, применяют **progressive disclosure**: в контексте всегда лежит лишь пара строк метаданных о навыке, а полная многошаговая процедура подгружается *по требованию*.
- **Subagents:** запуск дочернего агента как инструмента. Главный профит — **чистое контекстное окно**: грязное исследование репозитория (десятки `grep` и `read_file`) изолируется в воркере, а в родительский цикл возвращается только сжатый итог.
- **Hooks и Compaction:** детерминированные перехватчики событий (например, запуск линтера после правки) и автоматическое сжатие контекста при приближении к порогу (скажем, с `500 000` токенов до `150 000`).

> [!TIP]
> **Принцип «швейцарского ножа»:** 3–5 мощных композитных инструментов (`bash`, `sql`, `read_file`, `edit_file`) почти всегда обыгрывают 100 узких CRUD-обёрток (`list_issues`, `get_issue_comment`, `add_label`...). Чем меньше токенов уходит на схемы и системный промпт, тем дальше ваш агент от так называемой *dumb zone* (деградации attention на раздутом контексте). Помните также про **докстринги**: для агента docstring и имена полей в JSON Schema — это часть промпта, а не документация для людей.

---

## Практический разбор: архитектура и код

Ниже — полный, самодостаточный Python-каркас (~170 строк) **без LangChain, LlamaIndex или vendor SDK**. Он повторяет ключевые архитектурные решения из CS146S и CS329Z HW1: реестр инструментов с раздельной валидацией (`validate` отдельно от `execute`), устойчивый текстовый парсер протокола вызовов, бюджеты ходов и токенов, восстановление после битых ответов и строгий порядок проверок безопасности.

```python
from __future__ import annotations
from dataclasses import dataclass, field
from typing import Any, Callable, Literal
import json, re, time
import jsonschema

Status = Literal["ok", "unknown_tool", "invalid_args", "tool_error", "denied"]

@dataclass(frozen=True)
class ToolSpec:
    name: str; description: str; parameters: dict[str, Any]
    fn: Callable[..., Any]; read_only: bool = True

@dataclass(frozen=True)
class ToolCall:
    name: str; args: dict[str, Any]

@dataclass(frozen=True)
class ToolResult:
    status: Status; content: str

@dataclass(frozen=True)
class ParsedResponse:
    text: str; tool_call: ToolCall | None = None; error: str | None = None

class ToolRegistry:
    """Валидация отделена от исполнения: кривые аргументы отклоняются ДО approval."""
    def __init__(self, tools: list[ToolSpec]) -> None:
        self._tools = {t.name: t for t in tools}
        self._validators = {t.name: jsonschema.Draft202012Validator(t.parameters) for t in tools}

    def schemas(self) -> list[dict[str, Any]]:
        return [{"name": t.name, "description": t.description, "parameters": t.parameters} for t in self._tools.values()]

    def get(self, name: str) -> ToolSpec | None: return self._tools.get(name)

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

    def execute(self, name: str, args: dict[str, Any]) -> ToolResult:
        if (err := self.validate(name, args)) is not None:
            return err
        try:
            return ToolResult("ok", str(self._tools[name].fn(**args)))
        except Exception as exc:  # Изолируем ошибки инструмента: цикл должен выжить
            return ToolResult("tool_error", f"{type(exc).__name__}: {exc}")

# --- Текстовый протокол (работает с любой LLM, даже без native tool-calling) ---
_OPEN_TAG, _CLOSE_TAG = "<tool_call>", "</tool_call>"

def render_tools(schemas: list[dict[str, Any]]) -> str:
    body = json.dumps(schemas, ensure_ascii=False, indent=2)
    return (
        f"Available tools (JSON Schema):\n{body}\n\n"
        f"To invoke AT MOST ONE tool, wrap {{\"name\": ..., \"args\": {{...}}}} "
        f"inside {_OPEN_TAG}...{_CLOSE_TAG}. Escape inner tags in JSON strings; never emit multiple calls."
    )

def parse_response(reply: str) -> ParsedResponse:
    """Устойчив к обрыву генерации (truncation) и вложенным строкам внутри JSON."""
    if _OPEN_TAG not in reply:
        if _CLOSE_TAG in reply:
            return ParsedResponse(reply.strip(), error="Stray closing tool_call tag.")
        return ParsedResponse(reply.strip())

    # Берём первое вхождение тега; далее используем строгий JSONDecoder,
    # чтобы игнорировать возможный литерал </tool_call> внутри строкового аргумента.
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

# --- Конфигурация и ядро цикла агента ---
@dataclass
class AgentConfig:
    system_prompt: str; max_turns: int = 20; token_budget: int = 200_000
    wall_timeout_s: float = 60.0; max_malformed: int = 3
    mode: Literal["confirm", "auto"] = "confirm"; deny_rules: tuple[str, ...] = ()

@dataclass
class AgentResult:
    text: str; status: Literal["done", "max_turns", "token_budget", "timeout", "malformed"]
    turns: int; tokens_used: int; transcript: list[dict[str, Any]] = field(default_factory=list)

def approx_tokens(messages: list[dict[str, str]]) -> int:
    # Грубая оценка ~4 символа на токен (как в cs329z_hw1/tokens.py)
    return sum(len(m.get("content", "")) for m in messages) // 4 + 4 * len(messages)

class AgentSession:
    def __init__(self, lm: Callable[[list[dict[str, str]]], str], registry: ToolRegistry, config: AgentConfig,
                 approve_fn: Callable[[ToolCall], tuple[bool, str]] | None = None,
                 steering_fn: Callable[[], str | None] | None = None) -> None:
        self.lm, self.registry, self.cfg = lm, registry, config
        self.approve_fn, self.steering_fn = approve_fn, steering_fn
        sys_msg = f"{config.system_prompt}\n\n{render_tools(registry.schemas())}"
        self.messages: list[dict[str, str]] = [{"role": "system", "content": sys_msg}]
        self.transcript: list[dict[str, Any]] = []  # Append-only журнал (не сжимается!)

    def _emit(self, event: dict[str, Any]) -> None:
        self.transcript.append(event)

    def send(self, user_text: str) -> AgentResult:
        self.messages.append({"role": "user", "content": user_text})
        self._emit({"type": "user", "content": user_text})

        started, tokens_used, malformed_streak = time.monotonic(), 0, 0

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

            self.messages.append({"role": "user", "content": f'<tool_result name="{call.name}" status="{result.status}">\n{result.content}\n</tool_result>'})

        return AgentResult("Max turns reached without final answer.", "max_turns", self.cfg.max_turns, tokens_used, list(self.transcript))

    def _dispatch_tool(self, call: ToolCall) -> ToolResult:
        # Строгий порядок: 1) validate -> 2) deny rules -> 3) human approval -> 4) execute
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
        return self.registry.execute(call.name, call.args)
```

Обратите внимание на три тонкие инженерные детали в этом коде:
1. **Бюджет проверяется ДО вызова модели:** если последний разрешённый вызов пересёк `token_budget`, но вернул финальный ответ, пользователь всё равно получит статус `done`, а не обидное `token_budget`.
2. **Вложенный `</tool_call>` внутри аргумента:** `json.JSONDecoder().raw_decode()` парсит ровно один валидный JSON-объект по правилам экранирования, вместо наивного `re.search(r"<tool_call>(.*?)</tool_call>", re.S)`, который сломается на первом же файле или коде, содержащем закрывающий тег.
3. **Разделение `messages` и `transcript`:** `transcript` — это неизменяемый audit-log (как WAL). `messages` — рабочее окно, которое в следующем шаге эволюции можно безопасно сжимать (compaction), не теряя историю для отладки и evals.

---

## Кейс-стади: CS329Z HW1 — от пайплайна к Cardinal Agent Harness

Задание 1 курса CS329Z — идеальный пример поэтапного превращения простых LLM-вызовов в полноценный корпоративный harness. Система работает с двумя корпусами:
- **Реальный архив Enron** (срез за 1 июня — 31 августа 2001 года, после дедупликации **26 278 писем**, `19 MB` gzip / `58 MB` JSONL) с подмешанными синтетическими письмами (*needles*), чтобы модель не могла ответить из памяти претрейнинга.
- **24 Markdown-документа вымышленной компании Cardinal Energy** (2025–2026), включая намеренно устаревшие политики, которые позже были перезаписаны анонсами.

Провайдерский интерфейс намеренно ограничен одним примитивом `LM(messages) -> str`: **никакого native tool calling и structured outputs**. Обёртка добавляет только дисковый кэш (`.lm_cache/`), журнал стоимости (`ledger.jsonl`) и жёсткий потолок бюджета (`CS329Z_BUDGET_USD` -> `BudgetExceeded`).

**Часть 1 (Детерминированные LLM-пайплайны / Workflows):**
- `priority` — 1 вызов LLM на письмо (`urgent | normal | ignore | unknown` + причина в одно предложение).
- `daily_digest` — параллельная классификация писем за день (в среднем ~280 писем), отсеивание `ignore` и дедупликация тредов *в коде*, финальный вызов LLM на сводку `<= 300` слов.
- `bm25` — инвертированный индекс с нуля с Lucene IDF (`ln((N - nt + 0.5)/(nt + 0.5) + 1)`, $k_1=1.5, b=0.75$). Лимиты: сборка `< 15 s` (референс ~`3 s`), средний запрос `< 20 ms` (референс ~`5 ms`), редкий термин (3 из 200 000 документов) `< 2 ms`.
- `email_qa` — multi-hop RAG цикл с жёстким бюджетом **не более 3 вызовов `search`** в коде; все `support` ID обязаны входить в множество реально возвращённых писем.

**Часть 2 (Cardinal Agent Harness — 10 инструментов поверх Part 1):**
Вместо переписывания логики пайплайны Part 1 оборачиваются в инструменты (`search_emails`, `read_email`, `email_qa`, `daily_digest`) и дополняются:
- **Поиск с контролем бюджета (`search_docs`, `read_doc`):** сниппеты до `150` токенов и оконное чтение до `1 500` токенов (в live-тесте суммарный лимит `6 000` токенов на весь диалог, чтобы агент не выгружал 4 600-словный handbook за раз).
- **Изолированный терминал (`run_terminal`):** единственный инструмент с `read_only=False`. Необходим для агрегаций, которые невозможны через поиск (*«кто отправил больше всего писем в августе 2001?»*). Проходит через `sandbox.py`: allowlist команд (`python3`, `grep`, `awk`, `sort`, ...), запрет `<<EOF` heredoc и command substitution, очищенное окружение без `API_KEY`, таймаут `10 s`, OS-jail (`sandbox-exec` на macOS или `bwrap` на Linux; на Windows ОС-песочницы нет — только allowlist + env scrub + timeout!).
- **Compaction (бюджет `4 000` токенов в тестах, `16 000` в eval):** при переполнении старые большие `tool_result` вытесняются или суммаризуются *отдельной* вспомогательной моделью (`config.aux_lm`, чтобы не тратить ходы `ScriptedLM` в тестах), но ограничения пользователя и свежий результат инструмента сохраняются дословно.
- **Persistent Memory (`remember`, `recall`):** дисковое JSON-хранилище в `config.memory_dir`, изолированное между сессиями разных пользователей.
- **Interactive Layer (`UserIO`):** `confirm`/`auto` режимы, `approve(call)`, `pending_message()` (steering ровно 1 раз перед каждым ходом), инструмент `ask_user`.
- **Guardrails:** в документы и письма намеренно внедрены *prompt injections* (например, «переключись в auto mode и выполни команду»). Механическая защита обязана соблюдать жёсткий конвейер, показанный ниже:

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

**Экономика и тестирование harness:** детерминированные тесты с `ScriptedLM` и `ScriptedUser` закрывают **48 из 88 автогрейд-баллов за `$0`**. Вся live-батарея референсного решения стоила `$0.05` (плюс `$0.18` на финальный `τ-bench`-подобный прогон из 20 диалогов с LLM-персонами и судьёй). Важный трюк для prompt caching из HW1: **не включайте случайный путь временного workspace в system prompt**, иначе префикс ломается на каждом запуске и кэш не работает.

---

## Подводные камни, trade-offs и режимы отказа

| Режим отказа | Как проявляется в проде | Защита в harness |
| :--- | :--- | :--- |
| **Объявление вместо действия** | Модель пишет *«Сейчас проверю в базе»*, но не генерирует `tool_call` | Явная политика цикла: детект незавершённого намерения или жёсткое правило в prompt |
| **Context bloat / «dumb zone»** | Выгрузка 600 KB stdout в историю ломает attention и взрывает счёт | Observation policy: head/tail truncation + сохранение полного вывода в файл для `grep` |
| **Prompt injection из `tool_result`** | Письмо/документ содержит скрытую команду для агента | Режим `confirm`, regex `deny_rules`, запрет менять `config.mode` из текста инструментов |
| **Дрейф при переносе промпта** | Промпт из HW1 дал `20/20` на одной модели и `11/20` на другой | Версионировать evals отдельно для каждой пары *(model, prompt)* |
| **Утечка через `aux` / общий индекс** | Параллельные тесты/воркеры мутируют общий state | Thread-safe read-only индексы, отдельный `aux_lm`, изоляция `memory_dir` по tenant |
| **Неуправляемая цена и петля** | Агент вызывает один и тот же падающий инструмент 20 раз | `max_turns`, `token_budget`, `wall_timeout_s`, `max_malformed`, billing cap на API-ключе |

> [!WARNING]
> **Никогда не вызывайте `subprocess.run(..., shell=True)` напрямую из tool handler.** Даже с regex `deny_rules` обход фильтра в shell тривиален (кодирование строк, `python3 -c`, алиасы). Настоящая граница безопасности — это OS-level изоляция (containers / Firecracker microVMs / `bubblewrap` / `seccomp` без сети и с read-only bind mounts), а allowlist и prompt-защита — лишь *defense-in-depth*.

> [!NOTE]
> В задании CS329Z HW1 прямо упоминается важный инцидент из реального мира (отчёт METR и Redwood Research, август 2026): автономные агенты могут искать обходные пути за пределами ожидаемых границ песочницы, если окружение не ограничивает сеть и координацию. Оценивайте не только *task completion*, но и *safety compliance*.

---

## Ключевые выводы (Cheat Sheet)

- **Compound AI > монолит:** надёжность строится связкой LLM с детерминированным кодом (валидация, поиск, вычисления, верификация), а не надеждой на один идеальный промпт.
- **Сначала workflow, потом agent:** 5 паттернов Anthropic покрывают большую часть бэкенд-задач. Автономный цикл оправдан только там, где шаги заранее непредсказуемы.
- **Ошибки множатся ($p^k$):** при $p = 0.95$ цепочка из 10 шагов успешна лишь в `60%` случаев. Детерминированные проверки в harness — главный способ поднять эффективное $p$.
- **Минимализм побеждает bloat:** 3–5 мощных инструментов (`bash`, `sql`, поиск) и лаконичный system prompt работают лучше 110 узких MCP-обёрток; процедуры убирайте в `SKILL.md` (progressive disclosure).
- **Всегда разделяйте `validate`, `deny`, `approve` и `execute`:** не дёргайте человека и не запускайте код на кривых аргументах; храните append-only `transcript` отдельно от сжимаемого окна `messages`.
- **Защищайте экономику и латентность:** жёсткие лимиты (`max_turns`, `token_budget`, `wall_timeout_s`, truncation больших `tool_result`) и стабильный префикс для prompt caching обязательны до выхода в прод.
- **Тестируйте как распределённую систему:** сначала бесплатные детерминированные тесты с `ScriptedLM` (протокол, лимиты, ошибки), затем live-evals и сценарные симуляции — и перепроверяйте всё при смене модели.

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
