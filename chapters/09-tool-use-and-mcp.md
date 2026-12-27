# Глава 09. Вызов инструментов и Model Context Protocol (MCP)

*Как модели научились вызывать внешние API, почему перенос 100 сырых REST-эндпоинтов в tool schemas убивает точность и бюджет токенов, и как устроен MCP в продакшене.*

**Источники:** CS329Z Lecture 4 (Tool Use, Function Calling, MCP, Benchmarks), CS146S 10-1-26 (MCP Theory & Tool Design), CS146S F25 W2B (Building Custom MCP Server), CS146S W3 (Agent Skills).

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Проблема:** прямолинейный проброс корпоративного OpenAPI в агента даёт `150+` инструментов, съедает `≈60k` токенов префикса и ломает маршрутизацию.
> - **Главная идея:** переходите от «обучить модель под API» к стандартным рантайм-контрактам (**MCP**), проектируйте инструменты от бизнес-результата (*outcome-oriented*) и масштабируйте каталог через `Code Mode` / прогрессивное раскрытие.
> - **Что вы разберёте:** разницу `pass@k` vs `pass^k` на числах, пять правил AI-native API, протокол MCP (JSON-RPC 2.0, `stdio` vs Streamable HTTP, OAuth 2.1 inbound/outbound) и рабочий код на `FastMCP`.
> - **Ориентир на практике:** каждое имя функции, тип Pydantic, docstring и сообщение об ошибке — часть промпта, а не документация «для галочки».

---

## Почему прямая раздача корпоративных API ломает LLM-клиент

Предобученная LLM — это статический снимок знаний на дату обучения. На языке распределённых систем это **read-only реплика**, отстающая от мастера на месяцы и не умеющая выполнять транзакции. Чтобы модель проверяла деплой, читала свежие логи или оформляла возврат, ей нужен слой **tool use** (вызов инструментов).

В реальном бэкенде здесь возникают те же проблемы, что и в RPC/API-шлюзах:

- **Комбинаторный взрыв интеграций ($M \times N$):** $M$ агентных клиентов × $N$ корпоративных сервисов = неподдерживаемое болото коннекторов. **MCP** переводит это в **$M + N$** (прямой потомок идеи LSP в редакторах кода).
- **Бюджет рабочего буфера:** в отличие от REST, где спецификация OpenAPI лежит на диске, описания всех доступных инструментов *инжектятся в каждый запрос к модели*. Каталог из 150 эндпоинтов съедает десятки тысяч токенов ещё до вопроса пользователя.
- **Вероятностный клиент:** обычный SDK детерминирован; LLM склонна галлюцинировать аргументы, пропускать предусловия и зацикливаться на одинаковых ретраях.

---

## Эволюция: от дообучения весов к рантайм-контрактам

> [!NOTE]
> **Почему больше не дообучают веса под API**
> В 2023 году волна работ (**Toolformer** на 5 API с self-supervised loss filter, **ToolkenGPT** с обучаемыми токен-эмбеддингами на 234 API, **ToolLLM** на 16 000+ RapidAPI) пыталась «вшить» знание конкретных инструментов прямо в веса модели. Для продакшена это тупик: микросервисы меняют контракты еженедельно, а переобучать веса под каждый релиз невозможно.
>
> **Что действительно пережило эту эпоху — два урока Gorilla (Patil et al., 2023, 1 645 API):**
> 1. **Retrieval-Aware Training (RAT):** подмешивание устаревшей/ошибочной документации в контекст учит модель опираться на актуальную схему из RAG.
> 2. **AST Sub-Tree Matching:** проверка синтаксического дерева вызова против спецификации API — основа современных оффлайн-evals.

### Три поколения интерфейсов

| Поколение | Интерфейс | Как передаётся контракт | Главное ограничение |
| :--- | :--- | :--- | :--- |
| **1. Human-facing** | **REST API** | Документация + URL + HTTP-методы | Нет машиночитаемого контракта для LLM |
| **2. Model-facing** | **Function Calling** | JSON Schema в промпте + constrained output | Клей жёстко зашит в код каждого приложения |
| **3. Ecosystem-facing** | **MCP** | Унифицированный JSON-RPC 2.0 (`tools/list`, `tools/call`) | Нужен контроль tool bloat, auth и жизненного цикла серверов |

### Как оценивают tool use: BFCL, ToolBench и $\tau$-bench

Три главных ориентира (и шаблоны для ваших внутренних `evals`):

- **BFCL (Berkeley Function-Calling Leaderboard):** одиночные, множественные и параллельные вызовы + **relevance detection** (умение *не* вызывать инструмент, если подходящего нет). Проверка по AST, исполнению и конечному состоянию среды.
- **ToolBench / ToolLLM:** 6 000+ реальных API (свыше 16 000 эндпоинтов RapidAPI); фокус на длинных многошаговых цепочках.
- **$\tau$-bench (Yao et al., 2024):** связка *Tool–Agent–User* в доменах Retail (115 задач) и Airline (50 задач), где нужно ещё и соблюдать бизнес-политики.

Главный инженерный урок $\tau$-bench — метрика **$\text{pass}^k$**: вероятность, что агент успешно решит задачу **во всех $k$ независимых запусках** из $n$ (при $c$ удачных попытках):

$$\text{pass}^k = \frac{\binom{c}{k}}{\binom{n}{k}}$$

**Конкретный числовой пример ($n = 10$ запусков, $c = 7$ успешных):**

| Метрика | Смысл | Формула | Значение |
| :--- | :--- | :--- | :---: |
| `pass@1` = `pass^1` | Средний успех одной попытки | $7 / 10$ | **`70.0%`** |
| `pass@3` *(оптимистичная)* | Удалось *хотя бы 1 раз* из 3 | $1 - \binom{3}{3}/\binom{10}{3}$ | **`99.2%`** |
| **`pass^3`** *(продакшен)* | Удалось *все 3 раза подряд* | $\binom{7}{3}/\binom{10}{3} = 35 / 120$ | **`29.2%`** |
| **`pass^5`** *(продакшен)* | Удалось *все 5 раз подряд* | $\binom{7}{5}/\binom{10}{5} = 21 / 252$ | **`8.3%`** |
| **`pass^8`** *(продакшен)* | Удалось *все 8 раз подряд* | $\binom{7}{8} = 0$ | **`0.0%`** |

Контраст `99.2%` vs `29.2%` на одной и той же модели объясняет, почему демо «вроде работает», а продакшен сыплется. В оригинальном $\tau$-bench GPT-4o при **$\text{pass}^1 \approx 60\%$** на Retail обваливался до **$\text{pass}^8 < 25\%$**.

> [!IMPORTANT]
> **Урок для SLO:** если агент делает цепочку из 5 зависимых tool calls с точностью `0.90` на шаг, итоговая надёжность без валидации и ретраев падает до $0.90^5 \approx 59\%$.

---

## Почему «100 сырых REST-эндпоинтов» ломают агента

Классический антипаттерн: прогнать корпоративный `openapi.json` через генератор и получить обёртку 1-в-1.

**Расчёт на салфетке:**
В первых релизах MCP (конец 2024 года) официальный GitHub MCP поставлялся с **≈110 инструментами**; в более поздних сборках этот диапазон доходил до **≈120–150** (причём ранний Cursor вообще держал жёсткий потолок в **88 инструментов**). Добавьте Jira и Slack — выйдет ≈200 схем по 250–350 токенов каждая:

$$200 \text{ инструментов} \times 300 \text{ токенов} \approx 60\,000 \text{ токенов префикса}$$

В реальном JSONL-трейсе Claude Code из лекции CS146S из ≈10 000 строк около **9 300** занимали схемы инструментов, и лишь **600–700 строк** — сам диалог. При 20 ходах без prompt caching вы оплачиваете $20 \times 60\,000 = 1.2\text{M}$ входных токенов просто за повторение одних и тех же описаний.

### Пять правил дизайна AI-native инструментов

1. **Проектируйте от результата (outcome-oriented), а не от таблиц БД.**
   *Плохо (3 шага):* `get_email_by_user_id` -> `list_accounts_by_email` -> `send_payment_to_account`.
   *Хорошо (1 вызов):* `send_payment_to_user(recipient_email, amount, currency, idempotency_key)`. Сервер внутри сам делает детерминированные джойны.
2. **Консолидируйте похожие операции.** Вместо трёх функций `search_meetings`, `search_transcripts`, `search_slack_threads` выставляйте одну `search_workspace(source: Literal["meetings", "transcripts", "slack"], query: str, limit: int = 10)`.
3. **Строгая типизация и явные контракты.** Запретите `*args`, `**kwargs` и сырые `dict`. Используйте Pydantic, `Literal`/`enum`, ISO-8601 и единицы измерения прямо в имени поля (`timeout_seconds`, `amount_minor_units`).
4. **Двухканальные ошибки для самокоррекции.** В MCP разделяют:
   - *ошибки протокола* (JSON-RPC `-32601`, `-32602`) — проблема транспорта или несуществующего метода;
   - *ошибки выполнения* (`isError: true` в `result`) — бизнес-ошибка, 404, валидация, таймаут.
   Никогда не возвращайте голый stack trace или «запустите `cli login`». Отвечайте на три вопроса: *что случилось*, *какой инструмент/аргумент это исправит* и *можно ли безопасно повторить (`retryable`)*.
5. **Пагинация, усечение и идемпотентность.** Жёсткий `limit` (20–50 записей), `next_cursor`, `total_count`, компактная проекция (`summary` vs `detailed`) и обязательный `idempotency_key` на любых мутациях.

---

## Глубокий разбор Model Context Protocol (MCP)

MCP — открытый протокол (Anthropic, ноябрь 2024), стандартизирующий обмен контекстом и вызовами поверх **JSON-RPC 2.0**.

### Топология: Host, Client, Server и $M + N$

```mermaid
flowchart TD
    subgraph Host["MCP Host (IDE / Backend Agent)"]
        LLM["LLM Runtime"]
        C1["MCP Client 1 (session)"]
        C2["MCP Client 2 (session)"]
        C3["MCP Client 3 (session)"]
        LLM <--> C1
        LLM <--> C2
        LLM <--> C3
    end

    S1["MCP Server: GitHub (Streamable HTTP)"]
    S2["MCP Server: Postgres (Streamable HTTP)"]
    S3["MCP Server: Local Repo (stdio)"]

    C1 <-->|"JSON-RPC 2.0 / OAuth 2.1"| S1
    C2 <-->|"JSON-RPC 2.0 / OAuth 2.1"| S2
    C3 <-->|"JSON-RPC 2.0 / env vars"| S3
```

- **Host** — верхнеуровневое приложение (IDE, оркестратор), управляющее правами и сборкой контекста.
- **MCP Client** — SDK внутри хоста, держит stateful-сессию `1:1` с сервером.
- **MCP Server** — лёгкая обёртка вокруг сервиса или данных (локальный процесс или микросервис).

### Три базовых примитива

1. **Tools (`tools/list`, `tools/call`)** — *model-controlled* действия (модель сама решает, когда вызвать).
2. **Resources (`resources/list`, `resources/read`)** — *app-controlled* read-only данные по URI (`db://prod/schema`, `file:///repo/README.md`).
3. **Prompts (`prompts/list`, `prompts/get`)** — *user-controlled* переиспользуемые шаблоны команд (`/review-pr`, `/debug-incident`).

### JSON-RPC 2.0 на проводе (`tools/list` и `tools/call`)

```json
// 1. Discovery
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

// 2. Бизнес-ошибка: isError: true внутри result (а НЕ JSON-RPC error!)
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
| **`stdio`** | Локальные CLI/IDE | Дочерний процесс; JSON-RPC через `stdin`/`stdout` (**логи только в `stderr`**) | `env` / локальный конфиг (без OAuth 2.1) |
| **Streamable HTTP** | Удалённые, multi-tenant, k8s | Единый HTTP-endpoint (заменил легаси `HTTP + SSE`); JSON + опциональный SSE | **OAuth 2.1** (Bearer) или mTLS / JWT |

> [!WARNING]
> **Классический баг `stdio`:** любой случайный `print("debug...")` или `console.log()` попадает в `stdout` и мгновенно ломает парсер JSON-RPC у клиента. Все логи `stdio`-сервера пишите строго в `stderr` или файл.

### Авторизация для удалённого MCP: Inbound, Outbound и OAuth 2.1

Удалённый MCP-сервер разделяет два независимых контура доверия:

- **Inbound auth** (`Agent -> MCP Server`): проверка прав самого агента/пользователя.
- **Outbound auth** (`MCP Server -> Upstream API`): учётные данные сервера (или делегированный токен) для похода в БД, GitHub, LMS и т. д.

```mermaid
sequenceDiagram
    participant C as "MCP Client (Host)"
    participant M as "MCP Server (Resource Server)"
    participant A as "Authorization Server"
    participant U as "Upstream API (GitHub / DB)"

    C->>M: "POST /mcp (tools/list без токена)"
    M-->>C: "401 Unauthorized + RFC 9728 Metadata URL"
    C->>M: "GET /.well-known/oauth-protected-resource"
    M-->>C: "authorization_servers + scopes"
    C->>A: "Auth Code + PKCE (S256) + resource (RFC 8707)"
    A-->>C: "Audience-bound Access Token (Inbound)"
    C->>M: "POST /mcp (Authorization: Bearer token)"
    M->>U: "Запрос с Outbound credential (service token / scoped key)"
    U-->>M: "Данные из Upstream API"
    M-->>C: "200 OK (tools/call result)"
```

- **RFC 9728 (Protected Resource Metadata):** автоматическое обнаружение Authorization Server по первому `401`.
- **RFC 8707 (Resource Indicators):** привязка `access_token` к конкретному URI MCP-сервера (`aud`) — защита от **token passthrough** (переиспользования клиентского токена скомпрометированным сервером против чужих API).

### Борьба с Tool Bloat: Registry, Code Mode и Agent Skills

#### 1. Progressive Discovery поверх MCP Registry
Лёгкий роутер ищет по BM25/векторному индексу топ-5..10 нужных инструментов и инжектит только их схемы.

#### 2. Code Mode (CS146S 10-1-26)
Перед десятками серверов ставится мета-слой из двух инструментов — **`search`** и **`execute`**. Модель находит нужные методы и генерирует фрагмент кода, выполняемый в изолированной VM, связывая 3–5 вызовов за один ход. Экономия на описаниях схем — **>90% токенов**:

```typescript
// Code Mode: выполняется в изолированной песочнице/VM
const tools = await mcp.search(["jira", "google_drive"]);
const tickets = await tools.jira_search_jql({ jql: "key = 'PAY-482'" });
const specDoc = await tools.gdrive_get_content({ file_id: tickets[0].linked_doc_id });
return await tools.jira_update_issue({
  key: "PAY-482",
  comment: `Synced requirements (${specDoc.updated_at}): ${specDoc.summary}`,
});
```

#### 3. Agent Skills (`SKILL.md`, подробно в Главе 17)
Процедурные чек-листы не кладутся в системный промпт целиком — в контексте живёт только короткий YAML-заголовок с триггером и *анти-триггером*:

```yaml
---
name: incident-triage
description: >-
  Первичный разбор 5xx-инцидентов в платёжном сервисе. Запускать при всплеске
  ошибок или таймаутов. НЕ запускать для рефакторинга или вопросов по схеме БД.
---
```

Полное тело инструкции и runbook'и подгружаются лениво, только когда сработал триггер.

В крупной компании поверх серверов добавляется **MCP Gateway** — единая точка для централизованного OAuth/RBAC, rate-limiting, аудита и фильтрации инструментов по ролям.

---

## Реализация outcome-oriented MCP-сервера на FastMCP

Сравнение «наивной» REST-обёртки и AI-native инструментов на **FastMCP** (Python, Pydantic v2). Обратите внимание на `model_validate`, пагинацию, `idempotency_key` и самоисправляемые `ToolError`.

```python
import asyncio
import os
from typing import Literal
import httpx
from pydantic import BaseModel, ConfigDict, Field
from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier

mcp = FastMCP(name="billing-ops")


# --- АНТИПАТТЕРН: 1-в-1 обёртка над REST API ---
@mcp.tool()
async def get_raw_orders(**kwargs) -> dict:  # нет типов и схемы!
    """Fetch orders from billing."""
    try:
        return await legacy_billing_client.get("/v1/orders", params=kwargs)
    except Exception as e:
        raise Exception(f"Request failed: {e}")  # голый текст ошибки


# --- ХОРОШИЙ ДИЗАЙН: outcome-oriented, Pydantic v2, безопасный ---
class OrderSummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)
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

    Если truncated=true, уточните status или передайте cursor для следующей страницы.
    """
    if "@" not in customer_email:
        raise ToolError(
            "Некорректный email. Передайте полный адрес (например, 'alex@example.com'). "
            "Retryable: false."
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
        items=[OrderSummary.model_validate(o) for o in page.items],  # Pydantic v2!
        total_matched=page.total,
        next_cursor=page.next_cursor,
        truncated=page.next_cursor is not None,
    )


@mcp.tool()
async def refund_order(
    order_id: str = Field(..., pattern=r"^ord_[a-zA-Z0-9]+$"),
    amount_cents: int = Field(..., gt=0, description="Сумма в минимальных единицах валюты"),
    reason: Literal["duplicate", "fraud", "customer_request", "service_failure"] = ...,
    idempotency_key: str = Field(..., min_length=8, description="Уникальный ключ (UUID)"),
) -> dict:
    """Оформляет полный или частичный возврат средств. Идемпотентно по idempotency_key."""
    order = await billing_repo.get_order(order_id)
    if not order:
        raise ToolError(
            f"Заказ '{order_id}' не найден. Сначала вызовите search_customer_orders. "
            "Retryable: false."
        )
    if amount_cents > order.refundable_cents:
        raise ToolError(
            f"Доступно к возврату только {order.refundable_cents} {order.currency}. "
            "Уменьшите сумму или эскалируйте. Retryable: false."
        )
    tx = await billing_repo.create_refund(
        order_id=order_id,
        amount_cents=amount_cents,
        reason=reason,
        idempotency_key=idempotency_key,
    )
    return {"refund_id": tx.id, "status": tx.status, "amount_cents": tx.amount_cents}


# --- Прототипирование из OpenAPI с раздельными inbound/outbound токенами ---
async def build_openapi_mcp() -> FastMCP:
    api = httpx.AsyncClient(
        base_url="https://internal-lms.example.com/api/v1",
        headers={"Authorization": f"Bearer {os.environ['LMS_API_TOKEN']}"},  # outbound
        timeout=10.0,
    )
    spec = (await api.get("/openapi.json")).json()
    inbound_auth = StaticTokenVerifier(
        tokens={os.environ["AGENT_ACCESS_TOKEN"]: {"client_id": "ops-agent"}}  # inbound
    )
    # В проде используйте transport="http" (Streamable HTTP) и OAuth 2.1 вместо StaticTokenVerifier
    return FastMCP.from_openapi(openapi_spec=spec, client=api, name="LMS", auth=inbound_auth)


async def main() -> None:
    lms_mcp = await build_openapi_mcp()
    await lms_mcp.run_async(transport="http", host="0.0.0.0", port=8000)


if __name__ == "__main__":
    asyncio.run(main())
```

> [!TIP]
> **Цикл рефакторинга (CS146S):** соберите MVP, снимите 50–100 реальных трейсов, найдите повторяющиеся цепочки из 2–4 вызовов и места, где LLM путает аргументы, — и *консолидируйте* их в outcome-oriented инструменты.

---

## Подводные камни, trade-offs и режимы отказа

Таксономия сбоев tool use из CS329Z (Lecture 4, слайд 67):

| Уровень | Характерные сбои | Защита в MCP-сервере / harness |
| :--- | :--- | :--- |
| **Одиночный вызов** | *Wrong selection*, *hallucinated args* (`dollars` vs `cents`, `ms` vs `s`), несуществующий метод | Outcome-oriented имена, единицы в имени поля (`amount_cents`, `timeout_seconds`), Pydantic v2 |
| **Многошаговая цепочка** | *Sequencing failure* (пропуск проверки политики), *blind retry storm* (5× `400`) | Консолидация шагов на сервере, флаг `retryable: false` в `isError: true`, лимит ретраев |
| **Диалог и прод** | Нарушение бизнес-политик, угадывание между однофамильцами, недетерминизм (`pass^k`) | Явный `ToolError` с причиной и вариантом починки, `idempotency_key`, замер `pass^k` в CI |

| Подход | Расход контекста на схемы | Переиспользование | Безопасность / Auth | Когда выбирать |
| :--- | :--- | :--- | :--- | :--- |
| **Сырой REST + OpenAPI** | Очень высокий | Среднее | Вручную | Почти никогда для LLM напрямую |
| **Inline Function Calling** | Средний | Низкое (одно приложение) | В вашем бэкенде | 5–15 фиксированных функций |
| **Классический MCP (1:1)** | Высокий (100+ тулов = bloat) | Высокое ($M + N$) | Стандартизировано (OAuth 2.1) | 10–40 outcome-oriented тулов |
| **Code-Mode MCP (`search` + `execute`)** | Минимальный (`>90%` экономии) | Высокое | Нужен sandbox/VM | Десятки серверов и 100+ API |
| **CLI через `bash`** | Нулевой (есть `--help`) | Очень высокое | Сложно гранулировать права | Dev-агенты в контейнерах |

> [!WARNING]
> **Тихие частичные сбои:** если batch-инструмент вернул `{"ok": true, "processed": 7}`, модель нередко считает, что успешны все 10. Всегда явно перечисляйте `succeeded_ids` и `failed: [{id, reason, retryable}]`.

> [!NOTE]
> **CLI vs MCP:** для coding-агентов знакомый CLI (`gh`, `kubectl`, `git`) часто выгоднее MCP, потому что не тратит контекст на JSON Schema. MCP побеждает там, где нужны кросс-клиентский протокол, централизованный OAuth 2.1, аудит и жёсткие типизированные контракты.

---

## Шпаргалка MCP: симптом → причина / метрика → действие

| Симптом / решение | Что проверить | Действие |
| :--- | :--- | :--- |
| Демо проходит, в проде частые сбои | `pass^k` вместо `pass@1` (при `n=10, c=7`: `pass^3 = 29.2%`, `pass@3 = 99.2%`) | Замеряйте `pass^3`–`pass^5` на критичных сценариях; убирайте хрупкие цепочки в один вызов |
| Префикс раздулся на `50k+` токенов | Число тулов × `≈300` ток. в `tools/list` | Сверните CRUD в outcome-oriented методы либо включите Registry / `Code Mode` (`search` + `execute`) |
| `stdio`-клиент падает на парсинге JSON | Вывод в `stdout` вне JSON-RPC | Перенаправьте все логи строго в `stderr` или файл |
| Агент повторяет один и тот же упавший вызов | Голый stack trace или HTTP `500` без контекста | Возвращайте `isError: true` (`ToolError`) с причиной, следующим шагом и `Retryable: false` |
| Риск token passthrough между серверами | Наличие `aud` / RFC 8707 + RFC 9728 | Разделите Inbound OAuth 2.1 (PKCE `S256`) и Outbound credentials |
| Частичный успех batch-операции маскирует ошибки | Ответ вида `{"ok": true, "processed": 7}` | Возвращайте явные списки `succeeded_ids` и `failed: [{id, reason, retryable}]` |

**Быстрый выбор транспорта и подхода:** `5–15` внутренних функций → inline Function Calling; `10–40` кросс-клиентских контрактов с OAuth/аудитом → Streamable HTTP MCP; `100+` API → Code-Mode MCP в песочнице; dev-агент в контейнере с готовым `--help` → CLI через `bash`.

---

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
