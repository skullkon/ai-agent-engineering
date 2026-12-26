# Глава 09. Вызов инструментов и Model Context Protocol (MCP)

Как модели научились вызывать внешние API, почему прямолинейный перенос 100 REST-эндпоинтов в tool schemas убивает точность и бюджет токенов, и как устроен MCP в продакшене.

**Источники:** CS329Z Lecture 4 (Tool Use, Function Calling, MCP, Benchmarks), CS146S 10-1-26 (MCP Theory & Tool Design), CS146S F25 W2B (Building Custom MCP Server), CS146S W3 (Agent Skills).

## Зачем это бэкенд-инженеру

Предобученная LLM — это статический снимок знаний на дату отсечения обучающей выборки. На языке распределённых систем это **read-only реплика**, отстающая от мастера на месяцы, к тому же без возможности выполнить транзакцию. Чтобы модель стала полезным компонентом продакшена — проверяла статус деплоя, читала свежие логи, создавала тикет в Jira или выполняла списание — ей нужен слой **tool use** (вызов инструментов).

При переходе от демо к реальному бэкенду вы моментально упираетесь в те же классы проблем, что и при проектировании RPC/API-шлюзов:

- **Комбинаторный взрыв интеграций ($M \times N$):** если у вас $M$ агентных клиентов (IDE, CLI, внутренние боты) и $N$ корпоративных сервисов, писать кастомные коннекторы с авторизацией, ретраями и валидацией для каждой пары — неподдерживаемое болото. MCP переводит это в $M + N$ (прямой потомок идеи LSP в редакторах кода).
- **Бюджет рабочего буфера (контекст как L1-кэш):** в отличие от REST, где спецификация OpenAPI лежит на диске и не передаётся в каждом запросе, описания всех доступных инструментов *инжектятся в промпт модели*. Раздутый каталог из 150 эндпоинтов съедает десятки тысяч токенов ещё до первого вопроса пользователя и снижает качество маршрутизации (в терминах CS146S — выталкивает модель из *smart zone* в *dumb zone*).
- **Двусторонний контракт надёжности:** обычный API проектируют под детерминированного клиента (SDK, сгенерированный код). Потребитель агентных инструментов — вероятностный планировщик, который склонен галлюцинировать аргументы, пропускать предусловия и зацикливаться на одинаковых ретраях.

Хорошая новость: проектирование инструментов для LLM подчиняется понятным инженерным законам. Разберём их от первых научных работ до современного продакшен-стека MCP.

## Эволюция вызова инструментов: от Toolformer к MCP

История tool use делится на две эпохи: **подгонка модели под конкретные инструменты** (через fine-tuning) и **стандартизация рантайм-контрактов**, чтобы любая модель могла работать с любым новым API без переобучения.

### 1. Самообучение и масштабирование через веса модели

Первым прорывом стал **Toolformer** (Schick et al., Meta AI, 2023): модель **GPT-J (6.7B)** научилась сама решать, *какой* инструмент вызвать, *когда* и с *какими* аргументами, без ручной разметки. Использовались пять текстовых API: `Calculator`, `QA` (система вопрос-ответ), `Search` (поиск по Wikipedia), `Translation` и `Calendar`.

Ключевая идея Toolformer — **self-supervised loss filter** (фильтр по кросс-энтропийному лоссу). Модель генерировала кандидаты вызовов вида `[Tool(args) -> result]` прямо внутри неразмеченного текста, исполняла их и оставляла вызов в обучающем датасете только тогда, когда наличие результата реально снижало ошибку предсказания будущих токенов по сравнению с двумя базовыми случаями — вообще без вызова ($\emptyset$) и с вызовом, но без ответа ($c_i \to \emptyset$):

$$L_i(c_i \to r_i) < \min\bigl(L_i(c_i \to \emptyset),\, L_i(\emptyset)\bigr) - \tau_f$$

где $\tau_f$ — минимальный порог выигрыша. Вторая часть условия критически важна: оно гарантирует, что модель не просто «любит писать синтаксис вызова», а получает измеримую выгоду именно от *внешнего ответа*.

Дальнейшие работы пытались масштабировать этот подход на сотни и тысячи API. Сводка из CS329Z (Lecture 4):

| Метод | Формат вызова | Что обучается | Источник меток | Масштаб |
| :--- | :--- | :--- | :--- | :--- |
| **Toolformer** (2023) | Текстовая разметка в потоке | Веса модели (GPT-J 6B) | Self-supervised loss filter | 5 инструментов |
| **ToolkenGPT** (2023) | Один новый токен-эмбеддинг | Эмбеддинги токенов | Ground-truth / синтетика | 234 инструмента |
| **ToolLLM** (2023) | ReAct-трейс | Веса модели (LLaMA 7B) | Трейсы ChatGPT (RapidAPI) | 16 000+ API |
| **Gorilla** (2023) | Текст / фрагмент кода API | Веса модели (LLaMA 7B) | GPT-4 self-instruct | 1 645 API |

Особо важен **Gorilla** (Patil et al., 2023), обученный на **1 645 вызовах** из HuggingFace Hub, PyTorch Hub и TensorFlow Hub. Авторы ввели два приёма, которые до сих пор актуальны в продакшене:
1. **Retrieval-Aware Training (RAT):** при дообучении в контекст намеренно подмешивали как релевантную, так и *ошибочную* документацию, чтобы модель училась опираться на актуальную схему из RAG и игнорировать мусор.
2. **AST Sub-Tree Matching:** метрика галлюцинаций, проверяющая синтаксическое дерево сгенерированного вызова (имя функции и набор аргументов) против эталонной спецификации API.

### 2. Стандартные интерфейсы: три поколения

Ограничение подхода «обучить модель под API» очевидно для бэкенд-инженера: в компании десятки микросервисов меняют контракты каждую неделю — переобучать веса под каждый релиз невозможно. Поэтому индустрия перешла к описанию контрактов **в рантайме**:

| Поколение | Интерфейс | Как передаётся контракт | Главное ограничение |
| :--- | :--- | :--- | :--- |
| **1. Human-facing** | **REST API** | Документация + URL + HTTP-методы | Модель должна сама знать URL, заголовки, форму ответа; нет машиночитаемого контракта для LLM |
| **2. Model-facing** | **Function Calling** | JSON Schema на каждый инструмент в промпте + constrained output | Схемы и клей жёстко зашиты в кодовую базу каждого приложения; переписываются под каждый клиент |
| **3. Ecosystem-facing** | **MCP** | Унифицированный протокол (JSON-RPC 2.0), `tools/list` и `tools/call` | Требует управления контекстом (tool bloat), авторизацией и жизненным циклом серверов |

### 3. Как оценивают tool use: BFCL, ToolBench и $\tau$-bench

Прежде чем строить свои инструменты, полезно понимать, как индустрия измеряет надёжность вызова функций — это задаёт планку и для ваших внутренних `evals`:

- **BFCL (Berkeley Function-Calling Leaderboard, Patil et al., 2025):** проверяет *одиночные*, *множественные* (выбор нужной функции среди похожих), *параллельные* вызовы (например, одновременно `add(2,3)` и `add(4,5)`), а также **relevance detection** (умение отказаться от вызова, если ни один инструмент не подходит — например, попросили умножение, а доступен только `add`). Оценка ведётся тремя способами: оффлайн по AST, через реальное исполнение и по конечному состоянию среды (state-based multi-turn).
- **ToolBench / ToolLLM (Qin et al., 2023):** краулинг **6 000+** реальных API (свыше **16 000** эндпоинтов) из RapidAPI. Фокус — многошаговые цепочки (multi-step chains) и выбор нужного API из огромного каталога.
- **$\tau$-bench (Yao et al., 2024):** проверяет связку **Tool–Agent–User** в реалистичных доменах (**Retail** — 115 задач, **Airline** — 50 задач), где агент обязан не просто дёргать функции, но и соблюдать строгие бизнес-политики в многоходовом диалоге.

Главный инженерный урок $\tau$-bench — метрика **$\text{pass}^k$**, показывающая вероятность того, что агент успешно решит задачу **во всех $k$ независимых запусках** из $n$ (при $c$ удачных попытках):

$$\text{pass}^k = \frac{\binom{c}{k}}{\binom{n}{k}}$$

В отличие от оптимистичной `pass@k` («хотя бы 1 раз из $k$ получилось»), в продакшене вам нужна именно $\text{pass}^k$: клиент не хочет, чтобы возврат заказа сработал только с третьего раза. В оригинальной статье GPT-4o показывал $\text{pass}^1 < 50\%$ в среднем по двум доменам, а на Retail при достаточно приличном **$\text{pass}^1 \approx 60\%$** консистентность к восьмой попытке обваливалась до **$\text{pass}^8 < 25\%$**.

> [!IMPORTANT]
> **Урок для SLO:** одиночный успешный прогон в ноутбуке (или `pass@1 = 0.7`) не означает готовность к проду. Если агент делает цепочку из 5 зависимых tool calls с точностью 0.90 на каждый шаг, итоговая надёжность без валидации и ретраев падает до $0.90^5 \approx 59\%$.

## Почему «100 сырых REST-эндпоинтов» ломают агента: эргономика инструментов

Ранняя волна внедрения MCP (конец 2024 — начало 2025) породила антипаттерн: прогнать корпоративный `openapi.json` через генератор и получить 1-в-1 обёртку над каждым REST-эндпоинтом. Как показывает опыт CS146S (лекция 10-1-26), это стабильно заканчивается провалом.

**Что происходит в реальности (back-of-the-envelope расчёт):**
Допустим, вы подключили «полный» GitHub MCP server (~120–150 инструментов — на заре Cursor у IDE вообще стоял жёсткий лимит в **88 инструментов**) плюс Jira и Slack. Описание одного инструмента (имя, docstring, вложенная JSON Schema с полями и `description`) весит в среднем **250–350 токенов**:

$$200 \text{ инструментов} \times 300 \text{ токенов} \approx 60\,000 \text{ токенов}$$

Это «налог на каталог», который попадает в префикс *до первого слова пользователя*. В реальном JSONL-трейсе Claude Code, показанном на лекции CS146S, из ~10 000 строк около **9 300** составляли форматированные схемы инструментов, и лишь **600–700 строк** — сам диалог. При 20 последовательных ходах агента без prompt caching вы оплатите $20 \times 60\,000 = 1.2\text{M}$ входных токенов только на повторение одних и тех же схем (а с кэшированием всё равно сохраняется риск промаха по кэшу и деградация внимания модели).

### Пять правил дизайна AI-native инструментов

1. **Проектируйте от результата (outcome-oriented), а не от сущностей БД.**
   *Плохо (3 шага, 3 LLM round-trips):* `get_email_by_user_id` $\to$ `list_accounts_by_email` $\to$ `send_payment_to_account`.
   *Хорошо (1 вызов):* `send_payment_to_user(recipient_email, amount, currency, idempotency_key)`. Сервер внутри сам делает детерминированные джойны и проверки.
2. **Консолидируйте похожие операции.** Вместо трёх отдельных инструментов `search_meetings`, `search_transcripts`, `search_slack_threads` выставляйте один `search_workspace(source: Literal["meetings", "transcripts", "slack"], query: str, limit: int = 10)`. Меньше выбор — меньше ошибок классификации.
3. **Строгая типизация и явные контракты.** Запретите `*args`, `**kwargs` и нетипизированные `dict`. Используйте `Pydantic`, `Literal`/`enum`, форматы дат (ISO-8601), единицы измерения прямо в названии или описании поля (`timeout_seconds`, `amount_minor_units`). Помните: **имя функции, docstring, типы и ошибки — всё это часть промпта.**
4. **Двухканальные ошибки с подсказкой для самокоррекции.** В MCP различаются:
   - *Ошибки протокола (JSON-RPC error codes, например `-32601` method not found, `-32602` invalid params)* — проблема транспорта или вызова несуществующего метода.
   - *Ошибки выполнения инструмента (`isError: true` в обычном ответе `result`)* — бизнес-ошибка, 404, валидация, таймаут апстрима.
   Никогда не возвращайте голый stack trace или советы в духе «запустите `cli login` в терминале» (агент работает в tool loop, а не за вашим ноутбуком). Хорошее сообщение отвечает на три вопроса: *что случилось*, *какой инструмент/аргумент исправит ситуацию* и *можно ли безопасно повторить вызов*.
5. **Пагинация, усечение (`truncation`) и идемпотентность.** Инструмент `list_orders` не имеет права возвращать 50 МБ JSON и взрывать контекст: всегда ставьте жёсткий `limit` (например, 20–50 записей), возвращайте `next_cursor`, `total_count` и компактную проекцию полей (`response_format="summary" | "detailed"`). Для любых мутаций требуйте `idempotency_key`, чтобы повторная попытка агента после сетевого сбоя не создала дубль платежа или тикета.

## Глубокий разбор Model Context Protocol (MCP)

MCP — открытый протокол (представлен Anthropic в ноябре 2024 года), стандартизирующий обмен контекстом и вызовами инструментов поверх **JSON-RPC 2.0**. Его архитектура напрямую вдохновлена Language Server Protocol (LSP), но ориентирована на проактивные агентные сценарии.

### Топология: Host, Client, Server и $M + N$

```mermaid
flowchart LR
    subgraph Host["MCP Host (Cursor / Claude Desktop / Backend Agent)"]
        LLM["LLM Runtime"]
        C1["MCP Client 1 (session)"]
        C2["MCP Client 2 (session)"]
        C3["MCP Client 3 (session)"]
    end

    S1["MCP Server: GitHub (Streamable HTTP)"]
    S2["MCP Server: Postgres (Streamable HTTP)"]
    S3["MCP Server: Local Repo (stdio)"]

    LLM <--> C1
    LLM <--> C2
    LLM <--> C3
    C1 <-->|"JSON-RPC 2.0 / OAuth 2.1"| S1
    C2 <-->|"JSON-RPC 2.0 / OAuth 2.1"| S2
    C3 <-->|"JSON-RPC 2.0 / env vars"| S3
```

* **Host** — приложение верхнего уровня (IDE, десктопный клиент, ваш оркестратор агентов). Управляет жизненным циклом, правами доступа и сбором контекста для LLM.
* **MCP Client** — SDK-библиотека внутри хоста, поддерживающая **stateful-сессию 1:1** с конкретным сервером.
* **MCP Server** — лёгкая обёртка вокруг источника данных или сервиса. Может работать локально (процесс на вашей машине) или удалённо (микросервис за балансировщиком).

### Три базовых примитива

1. **Tools (`tools/list`, `tools/call`)** — *model-controlled* действия (аналог POST/GET RPC). Модель сама решает, когда их вызвать, на основе `name`, `description` и JSON `inputSchema`. Ответ возвращается в массиве `content` (например, `[{"type": "text", "text": "..."}]`) с необязательным флагом `isError`.
2. **Resources (`resources/list`, `resources/read`)** — *app-controlled* read-only данные с URI (например, `db://prod/schema`, `file:///repo/README.md`). Хост сам решает, когда подтянуть ресурс в контекст (аналог прикреплённых файлов или GET-справочников).
3. **Prompts (`prompts/list`, `prompts/get`)** — *user-controlled* переиспользуемые шаблоны команд (например, `/review-pr`, `/debug-incident`), которые пользователь явно выбирает в UI.

### Примеры JSON-RPC 2.0 на проводе (`tools/list` и `tools/call`)

Полезно видеть реальный фрейм протокола (адаптировано из CS329Z Lecture 4): именно этот JSON попадает в контекст модели после discovery и в ответ на вызов.

```json
// 1. Discovery: запрос клиента к серверу
{ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }

// Ответ сервера (усечённо)
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "tools": [
      {
        "name": "weather_current",
        "title": "Weather Information",
        "description": "Текущая погода для города или координат",
        "inputSchema": {
          "type": "object",
          "properties": {
            "location": { "type": "string" },
            "units": { "type": "string", "enum": ["metric", "imperial"] }
          },
          "required": ["location"]
        }
      }
    ],
    "ttlMs": 300000
  }
}

// 2. Execution: вызов с бизнес-ошибкой (isError: true, а НЕ JSON-RPC error!)
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "isError": true,
    "content": [
      {
        "type": "text",
        "text": "Город 'Stnfrod' не найден. Проверьте написание или передайте координаты. Retryable: false."
      }
    ]
  }
}
```

### Транспорты: `stdio` vs Streamable HTTP

| Транспорт | Где применяется | Механика | Авторизация |
| :--- | :--- | :--- | :--- |
| **`stdio`** | Локальные CLI/IDE-интеграции | Хост запускает сервер как дочерний процесс, JSON-RPC идёт через `stdin`/`stdout` (`stderr` — только для логов!) | Переменные окружения / локальный конфиг (**OAuth 2.1 не используется**) |
| **Streamable HTTP** | Удалённые, multi-tenant и k8s-серверы | Единый HTTP-endpoint (заменил легаси схему `HTTP + SSE` с двумя эндпоинтами); поддерживает обычные JSON-ответы и SSE-стриминг по требованию | **OAuth 2.1** (Bearer-токены) или mTLS / JWT |

> [!WARNING]
> **Классический баг `stdio`-транспорта:** любой случайный `print("debug...")` в Python или `console.log()` в Node.js попадает в `stdout` и мгновенно ломает парсер JSON-RPC на стороне клиента. Все логи `stdio`-сервера обязаны идти строго в `stderr` или в файл.

### Авторизация для удалённого MCP: Inbound/Outbound и OAuth 2.1

Как показано в CS329Z (Lecture 4, слайд 56), удалённый MCP-сервер разделяет два контура доверия:
- **Inbound auth** (`Agent -> MCP Server`): проверка, имеет ли право конкретный агент/пользователь вызывать этот сервер.
- **Outbound auth** (`MCP Server -> Upstream API`): учётные данные самого сервера (или делегированный токен) для доступа к БД, LMS, GitHub и т. д.

Для публичных и корпоративных удалённых серверов спецификация MCP (2025–2026) закрепляет профиль **OAuth 2.1**:

```mermaid
sequenceDiagram
    participant C as "MCP Client (Host)"
    participant M as "MCP Server (Resource Server)"
    participant A as "Authorization Server"

    C->>M: "POST /mcp (tools/list без токена)"
    M-->>C: "401 Unauthorized + ссылка на RFC 9728 Metadata"
    C->>M: "GET /.well-known/oauth-protected-resource"
    M-->>C: "authorization_servers + scopes"
    C->>A: "Auth Code + PKCE (S256) + resource (RFC 8707)"
    A-->>C: "Audience-bound Access Token"
    C->>M: "POST /mcp (Authorization: Bearer token)"
    M-->>C: "200 OK (tools/list response)"
```

Обратите внимание на два важных стандарта в этой схеме:
- **RFC 9728 (Protected Resource Metadata):** позволяет клиенту автоматически обнаружить Authorization Server по первому `401`.
- **RFC 8707 (Resource Indicators):** жёстко привязывает выпущенный `access_token` к конкретному URI MCP-сервера (`aud`), предотвращая атаки класса **token passthrough** (когда скомпрометированный сервер переиспользует клиентский токен для походов в другие API).

### Борьба с Tool Bloat: Registry, Code Mode и Agent Skills

Если серверов десятки, даже аккуратные консолидированные инструменты начинают переполнять контекст. В индустрии закрепились три паттерна масштабирования:

1. **RAG / Progressive Discovery поверх MCP Registry:** перед вызовом основной LLM лёгкий роутер ищет по индексу (векторному или BM25) топ-$k$ (например, 5–10) релевантных инструментов и инжектит в контекст только их схемы.
2. **Code Mode (CS146S 10-1-26):** вместо загрузки 200 схем в промпт перед MCP-серверами ставится *мета-слой* всего с двумя инструментами — **`search`** и **`execute`**. Например, на запрос «найди Jira-тикет и обнови его данными из Google Drive» модель сначала вызывает `search` (лексически или семантически находит нужные описания методов), а затем генерирует фрагмент кода, который в изолированной песочнице/VM связывает три вызова подряд и возвращает модели только итоговый результат. По данным индустрии (и CS146S), это даёт **>90% сокращения токенов** на описаниях инструментов и убирает лишние LLM round-trips на промежуточные данные:

```typescript
// Схема Code Mode: генерируется LLM в рантайме и выполняется в изолированной VM
const tools = await mcp.search(["jira", "google_drive"]);
// Подтянули только 3 нужные функции вместо 200 схем в системном промпте:
const tickets = await tools.jira_search_jql({ jql: "key = 'PAY-482'" });
const specDoc = await tools.gdrive_get_content({ file_id: tickets[0].linked_doc_id });
return await tools.jira_update_issue({
  key: "PAY-482",
  comment: `Synced requirements (${specDoc.updated_at}): ${specDoc.summary}`,
});
```

3. **Agent Skills (`agentskills.io`, CS146S W3):** дополняют MCP *процедурным* знанием. Вместо того чтобы класть 500 строк чек-листа в системный промпт, в контексте постоянно живёт только короткий `description` из YAML-фронтматтера `SKILL.md` (что делает скилл и *когда* его запускать). Тело файла и справочные документы загружаются лениво — только в момент реального срабатывания триггера:

```markdown
---
name: incident-triage
description: >-
  Первичный разбор 5xx-инцидентов в платёжном сервисе: сверяет метрики,
  последние деплои и логи. Запускать при жалобах на всплеск ошибок или таймаутов.
  НЕ запускать для обычного рефакторинга или вопросов по схеме БД.
---
# Инструкция (загружается только при срабатывании)
1. Сначала проверь `deploy_history(service, last_hours=2)` — 70% инцидентов связаны с релизом.
2. Запроси сэмпл ошибок через `search_logs(level="error", limit=20)` (не тяни полный дамп!).
3. Подробные runbook'и по кодам отказа см. в `references/payment-codes.md`.
```

Обратите внимание на анти-триггер «НЕ запускать...» и проверку ложных срабатываний (*near-miss*): в задании CS146S W3 студенты обязательно тестируют 3 промпта, которые *должны* активировать скилл, и 1 похожий запрос, который *не должен*.

В корпоративной среде поверх десятков серверов добавляется **MCP Gateway** — единая точка для централизованного OAuth/RBAC, rate-limiting, аудита вызовов и фильтрации разрешённых инструментов по ролям.

## Практический разбор: архитектура и код

Ниже — сравнение «наивной» REST-обёртки и продуманного AI-native инструмента на **FastMCP** (Python). Обратите внимание на консолидацию, строгую типизацию, лимит размера ответа, `idempotency_key` и самоисправляемый `ToolError`.

```python
from typing import Literal
from pydantic import BaseModel, Field
from fastmcp import FastMCP
from fastmcp.exceptions import ToolError

mcp = FastMCP(name="billing-ops")

# --- АНТИПАТТЕРН: 1-в-1 обёртка над REST API ---
@mcp.tool()
async def get_raw_orders(**kwargs) -> dict:  # нет типов и схемы!
    """Fetch orders from billing."""
    try:
        # 1) возвращает все поля всех 5000 заказов -> взрыв контекста
        return await legacy_billing_client.get("/v1/orders", params=kwargs)
    except Exception as e:
        # 2) голый stack/текст, модель не понимает, что делать дальше
        raise Exception(f"Request failed: {e}")

# --- ХОРОШИЙ ДИЗАЙН: outcome-oriented, типизированный, безопасный ---
class OrderSummary(BaseModel):
    order_id: str
    status: Literal["pending", "paid", "refunded", "disputed"]
    amount_cents: int
    currency: str
    created_at_iso: str

class SearchOrdersResult(BaseModel):
    items: list[OrderSummary]
    total_matched: int
    next_cursor: str | None = None
    truncated: bool = False

@mcp.tool()
async def search_customer_orders(
    customer_email: str = Field(..., description="Email клиента в нижнем регистре"),
    status: Literal["any", "pending", "paid", "refunded", "disputed"] = "any",
    limit: int = Field(default=20, ge=1, le=50, description="Макс. записей на страницу"),
    cursor: str | None = Field(default=None, description="next_cursor из прошлого ответа"),
) -> SearchOrdersResult:
    """Находит заказы клиента по email (без ручного поиска customer_id).

    Возвращает компактную сводку. Если truncated=true, уточните status
    или передайте cursor для следующей страницы.
    """
    if "@" not in customer_email:
        raise ToolError(
            "Некорректный email. Передайте полный адрес (например, 'alex@example.com') "
            "или уточните его у пользователя. Повтор без исправления не поможет."
        )
    customer = await billing_repo.find_customer_by_email(customer_email.strip().lower())
    if not customer:
        raise ToolError(
            f"Клиент '{customer_email}' не найден в биллинге. Проверьте опечатку "
            "либо спросите у пользователя другой email. Retryable: false."
        )
    page = await billing_repo.list_orders(
        customer_id=customer.id,
        status=None if status == "any" else status,
        limit=limit,
        cursor=cursor,
    )
    return SearchOrdersResult(
        items=[OrderSummary.from_orm(o) for o in page.items],
        total_matched=page.total,
        next_cursor=page.next_cursor,
        truncated=page.next_cursor is not None,
    )

@mcp.tool()
async def refund_order(
    order_id: str = Field(..., pattern=r"^ord_[a-zA-Z0-9]+$"),
    amount_cents: int = Field(..., gt=0, description="Сумма возврата в минимальных единицах валюты"),
    reason: Literal["duplicate", "fraud", "customer_request", "service_failure"] = ...,
    idempotency_key: str = Field(..., min_length=8, description="Уникальный ключ операции (например UUID)"),
) -> dict:
    """Оформляет полный или частичный возврат средств. Идемпотентно по idempotency_key."""
    order = await billing_repo.get_order(order_id)
    if not order:
        raise ToolError(
            f"Заказ '{order_id}' не найден. Сначала вызовите search_customer_orders, "
            "чтобы получить актуальный order_id. Retryable: false."
        )
    if amount_cents > order.refundable_cents:
        raise ToolError(
            f"Нельзя вернуть {amount_cents} центов: доступно к возврату только "
            f"{order.refundable_cents} {order.currency}. Уменьшите сумму или эскалируйте. Retryable: false."
        )
    tx = await billing_repo.create_refund(
        order_id=order_id,
        amount_cents=amount_cents,
        reason=reason,
        idempotency_key=idempotency_key,
    )
    return {"refund_id": tx.id, "status": tx.status, "amount_cents": tx.amount_cents}
```

Если же нужно быстро поднять прототип из готового OpenAPI-спека с раздельными inbound/outbound токенами (как в CS329Z L4), `FastMCP` поддерживает это из коробки — но для продакшена сгенерированный список эндпоинтов почти всегда стоит затем прореживать и консолидировать:

```python
import os, httpx
from fastmcp import FastMCP
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier

api = httpx.AsyncClient(
    base_url="https://internal-lms.example.com/api/v1",
    headers={"Authorization": f"Bearer {os.environ['LMS_API_TOKEN']}"},  # outbound
    timeout=10.0,
)
spec = (await api.get("/openapi.json")).json()

inbound_auth = StaticTokenVerifier(
    tokens={os.environ["AGENT_ACCESS_TOKEN"]: {"client_id": "ops-agent"}}  # inbound
)
mcp = FastMCP.from_openapi(openapi_spec=spec, client=api, name="LMS", auth=inbound_auth)
# В проде используйте transport="http" (Streamable HTTP) и OAuth 2.1 вместо StaticTokenVerifier.
```

> [!TIP]
> **Практический цикл рефакторинга (CS146S):** не пытайтесь угадать идеальный набор инструментов в вакууме. Соберите MVP под реальные сценарии, снимите 50–100 трейсов вызовов модели, найдите повторяющиеся цепочки из 2–4 шагов и места, где LLM путает аргументы, — и *консолидируйте* их в outcome-oriented инструменты.

## Подводные камни, trade-offs и режимы отказа

Таксономия сбоев tool use из CS329Z (Lecture 4, слайд 67) удобно делится на три уровня:

1. **Одиночный вызов (Single call):**
   - *Wrong selection:* вызван не тот инструмент или вызван инструмент там, где достаточно текстового ответа.
   - *Hallucinated args:* выдуманные поля, перепутанные единицы измерения (`dollars` vs `cents`, `ms` vs `s`), неверный тип.
   - *Hallucinated tool:* попытка вызвать несуществующий метод (особенно при нечёткой или устаревшей документации).
2. **Многошаговая цепочка (Multi-step chain):**
   - *Sequencing failure:* агент пропустил обязательный подготовительный шаг (например, сразу вызвал `refund_order` без проверки баланса/политики).
   - *Blind retry storm:* при детерминированной ошибке валидации (`400`) агент повторяет идентичный вызов 5 раз подряд вместо того, чтобы сменить стратегию или остановиться.
3. **Диалог и продакшен-контур (Conversation):**
   - *Policy violation:* формально валидный вызов нарушает бизнес-правило (возврат после истечения 30 дней).
   - *Assumptions instead of asking:* при неоднозначности (два однофамильца) агент угадывает вместо уточняющего вопроса.
   - *Non-determinism:* сегодня прошло, завтра упало (проблема $\text{pass}^k$).

### Сравнение подходов к интеграции инструментов

| Подход | Расход контекста на схемы | Повторное использование | Безопасность / Auth | Когда выбирать |
| :--- | :--- | :--- | :--- | :--- |
| **Сырой REST + OpenAPI** | Очень высокий | Среднее | Вручную на каждый вызов | Почти никогда для LLM напрямую |
| **Inline Function Calling** | Средний (контролируется в коде) | Низкое (привязано к одному приложению) | На уровне вашего бэкенда | Внутренний сервис с 5–15 фиксированными функциями |
| **Классический MCP (1:1)** | Высокий (100+ тулов = bloat) | Высокое ($M + N$) | Стандартизировано (OAuth 2.1) | 10–40 продуманных outcome-oriented инструментов |
| **Code-Mode MCP (`search` + `execute`)** | Минимальный (>90% экономии) | Высокое | Требуется изолированный sandbox/VM | Крупные платформы, десятки серверов и 100+ API |
| **CLI через `bash`** | Нулевой (модель знает `--help`) | Очень высокое | Сложно гранулировать права (blast radius) | Dev-агенты в локальных/изолированных контейнерах |

> [!WARNING]
> **Тихие частичные сбои (Silent Partial Failures):** если инструмент делает batch-операцию над 10 объектами и возвращает `{"ok": true, "processed": 7}`, модель нередко решает, что успешны все 10. Всегда явно перечисляйте `succeeded_ids` и `failed: [{id, reason, retryable}]` в теле ответа.

> [!NOTE]
> **Не путайте CLI и MCP:** для coding-агентов хорошо документированный CLI (`gh`, `kubectl`, `git`) часто эффективнее MCP, потому что не тратит контекст на JSON Schema и использует уже имеющиеся знания модели. MCP выигрывает там, где нужны единый кросс-клиентский протокол, централизованный OAuth 2.1, аудит и жёсткие типизированные границы для не-разработческих систем.

## Ключевые выводы (Cheat Sheet)

- **Веса vs схемы:** эпоха fine-tuning под каждый API (Toolformer, Gorilla) сменилась рантайм-контрактами (Function Calling, MCP), но уроки Gorilla (RAT против плохого retrieval, AST-оценка) остаются базой evals.
- **Считайте $\text{pass}^k$, а не `pass@1`:** в продакшене ($\tau$-bench) важнее стабильность при многократных запусках и соблюдение политик, чем единичный удачный трейс.
- **REST $\neq$ MCP Tool:** прямолинейный маппинг эндпоинтов даёт tool bloat (десятки тысяч токенов префикса) и цепочки хрупких вызовов. Консолидируйте инструменты вокруг *бизнес-результата*.
- **Все метаданные — часть промпта:** строгие Pydantic-типы, понятные `description`, лимиты пагинации и `idempotency_key` важнее «умного» системного промпта.
- **Самоисправляемые ошибки:** разделяйте ошибки протокола JSON-RPC и бизнес-ошибки (`isError: true` / `ToolError`); всегда указывайте *почему* упало, *чем* починить (инструментом, не CLI) и можно ли ретраить.
- **Продакшен-MCP:** используйте **Streamable HTTP** + **OAuth 2.1** (PKCE `S256`, RFC 9728, RFC 8707) для удалённых серверов, `stdio` (логи только в `stderr`) — для локальных.
- **Масштабирование каталога:** при росте числа серверов переходите от загрузки всех схем к progressive discovery (RAG по тулам), **Code Mode** (`search` + `execute` в sandbox) и ленивым **Agent Skills**.

## Первоисточники и что почитать дальше

- Schick et al. (2023), *Toolformer: Language Models Can Teach Themselves to Use Tools* — [arXiv:2302.04761](https://arxiv.org/abs/2302.04761)
- Patil et al. (2023), *Gorilla: Large Language Model Connected with Massive APIs* — [arXiv:2305.15334](https://arxiv.org/abs/2305.15334)
- Qin et al. (2023), *ToolLLM / ToolBench* — [github.com/OpenBMB/ToolBench](https://github.com/OpenBMB/ToolBench)
- Patil et al. (2025), *Berkeley Function-Calling Leaderboard (BFCL)* — [gorilla.cs.berkeley.edu/leaderboard.html](https://gorilla.cs.berkeley.edu/leaderboard.html)
- Yao et al. (2024), *$\tau$-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains* — [arXiv:2406.12045](https://arxiv.org/abs/2406.12045)
- Model Context Protocol — [Authorization & Spec (modelcontextprotocol.io)](https://modelcontextprotocol.io/specification/latest/basic/authorization)
- FastMCP — [OpenAPI Integration](https://gofastmcp.com/integrations/openapi) и [Token Verification](https://gofastmcp.com/servers/auth/token-verification)
- Anthropic Engineering — [Writing effective tools for agents — with agents](https://www.anthropic.com/engineering/writing-tools-for-agents)
- Стандарт скиллов агентов (CS146S Week 3) — [agentskills.io](https://agentskills.io) и [Claude Code Skills Docs](https://code.claude.com/docs/en/skills)
