# Глава 19. Фоновые агенты, Software Factory и AI-Native команда

*Как перейти от интерактивного «копилота» в IDE к флотам асинхронных агентов, замкнутым контурам самопроверки, AI-SRE и управляемой экономике корпоративных LLM/MCP-шлюзов.*

**Источники:** CS329Z Fall 2026 (L19 *Proactive Agents*, Fireside Chat с Andrew Ng); CS146S Fall 2025 (W9a *AI DevOps*); открытые инженерные публикации CS146S Fall 2026 (Spotify Engineering, Stripe Dev Blog, Ramp Builders, LangChain Open SWE, Warp Oz/Factories, Cloudflare Blog, Uber Engineering).

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Какую проблему решает:** интерактивный чат в IDE упирается в внимание одного человека (`O(1)`), а бесконтрольный запуск агентов в команде заваливает ревью и сжигает годовой AI-бюджет за квартал.
> - **Главная идея:** фоновый агент — это распределённый воркер в изолированной песочнице с **детерминированными рельсами** (*Blueprints*), самопроверкой и корпоративным шлюзом (**MCP Portal / LLM Gateway**).
> - **Что вы разберёте:** кейсы Spotify, Stripe, Ramp, Open SWE и Warp (плюс MVP для команды на 30–100 человек), архитектуру AI-SRE, FinOps-уроки Uber/Cloudflare, краткий взгляд на проактивных агентов (`GUM`/`NAP`/`Coco`) и готовый Blueprint-код.

---

## Зачем это бэкенд-инженеру

В первых поколениях AI-инструментов разработчик оставался **синхронным event loop'ом**: открывал чат в IDE, ждал генерацию, руками гонял тесты и копировал трейс ошибки обратно в промпт. Пропускная способность такой схемы ограничена вниманием одного человека — нельзя «нянчить» десять сессий, если каждой каждые 30 секунд нужен клик *Approve*.

В бэкенде мы уже проходили этот переход двадцать лет назад: от тяжёлой работы внутри HTTP-запроса — к **очередям сообщений, эфемерным воркерам, идемпотентным пайплайнам и control planes**. Фоновый (background) агент — это по сути Celery/Sidekiq/Temporal-воркер, который:

1. Стартует по событию (webhook из Slack, Linear, GitHub, CI или Datadog).
2. Получает изолированную песочницу (контейнер, microVM или EC2 devbox).
3. Сам замыкает цикл проверки (сборка, тесты, линтеры, скриншоты, телеметрия).
4. Отдаёт проверяемый артефакт (review-ready PR, отчёт о причине сбоя или патч).

На уровне компании здесь сразу всплывают знакомые SRE- и platform-проблемы: **закон Амдала** (узкое место переезжает в code review), **переменный OpEx** (Uber сжёг годовой AI-бюджет за 4 месяца) и Zero Trust доступ к инструментам.

---

## 1. От интерактивного ассистента к флоту фоновых агентов

### Анатомия асинхронного агента

Главное отличие фонового агента от IDE-плагина — **замкнутый контур верификации (closed-loop execution)**. Без человека в цикле агент обязан сам играть роль рантайма: компилировать, запускать тесты, читать ошибки и прикладывать доказательства работы к PR.

```mermaid
flowchart TD
    T["Триггер (Slack / Linear / GitHub / CI / Datadog)"] --> Q["Оркестратор и очередь задач"]
    Q --> S["Эфемерная песочница (EC2 / Modal VM / E2B / K8s)"]
    S --> H["Гидратация контекста (AGENTS.md, Docs, MCP)"]
    H --> L["Гибридный цикл: детерминированные шаги + LLM"]
    L --> V{"Самопроверка: тесты, типы, линтер, UI?"}
    V -->|"Fail и attempts < max_attempts"| L
    V -->|"Fail и attempts >= max_attempts"| ESC["Эскалация человеку (черновик + логи сбоя)"]
    V -->|"Pass"| PR["Review-ready PR + артефакты (логи, скриншоты, трейс)"]
    PR --> HR["Человек: Review, Taste & Merge"]
```

| Компонент | Бэкенд-аналог | Зачем нужен агентам |
| :--- | :--- | :--- |
| **Triggers** | Webhook / Event Bus (Kafka, SQS) | Убирают ручное копирование контекста из тикета или алерта |
| **Ephemeral Sandboxes** | Stateless Worker Pods / Firecracker | Изолируют shell, ограничивают network egress и blast radius |
| **Pre-warmed Images** | Connection Pool / Warm Lambda | Режут холодный старт установки зависимостей с минут до секунд |
| **Hybrid Blueprints** | DAG / State Machine (Temporal) | Не тратят токены там, где хватает скрипта (линт, тесты, git push) |
| **Proof Artifacts** | Distributed Traces & Integration Tests | Разгружают ревьюера: PR приходит с доказательством, а не «поверь мне» |

### Экономика флота и узкое место ревью

Допустим, в команде из 50 инженеров время генерации PR падает со $120$ мин почти до нуля активного времени (агент крутится в фоне 10 мин), а время качественного ревью остаётся $T_{\text{review}} = 15$ мин.

Раньше инженер выдавал $3$ PR/день. Теперь он легко ставит в очередь $15$ агентских PR/день. Без жёсткой авто-верификации:

$$\text{Load}_{\text{review}} = 15 \times 15\text{ мин} = 3{,}75\text{ ч/день на инженера}$$

При доле недочиненных PR $p_{\text{fail}} = 0{,}3$ команда сжигает больше часа в день на код, который не попадёт в `main`. Срабатывает **закон Амдала**: бесконечное ускорение кодирования упирается в непараллелизуемое ревью.

> [!IMPORTANT]
> Главная метрика Software Factory — не число PR и не расход токенов, а **time-to-merged-correct-PR** с учётом стоимости ревью и *revert rate*. Без замкнутой самопроверки фоновые агенты превращаются в DDoS на внимание Senior-инженеров.

---

## 2. Реальные кейсы индустрии: Spotify, Stripe, Ramp, Open SWE и Warp

Кейсы 2025–2026 годов сходятся в одном выводе: **побеждает не «самая умная модель», а зрелая внутренняя платформа (DX)** — быстрые песочницы, строгие типы и предсказуемый CI.

| Компания / Система | Песочница и рантайм | Оркестрация и цикл | Триггеры и верификация | Масштаб / практический урок |
| :--- | :--- | :--- | :--- | :--- |
| **Spotify — Honk** | K8s-контейнеры поверх *Fleet Management* (*Fleetshift*) | Замена AST/regex-скриптов на агентский цикл (Claude Code / Agent SDK) | Массовые миграции кода и датасетов; сборка, тесты, ретраи | **1 500+ PR** (Part 1). Платформа (**Backstage** — внутренний портал разработчиков) важнее промпта |
| **Stripe — Minions** | Предпрогретые **AWS EC2 devboxes** (старт за секунды), строгий egress | Форк **Goose** (open-source coding-агент Block) + **Blueprints** (код + LLM) | Slack-треды / эмодзи; единый MCP-сервер, **Sorbet** (статический тайпчекер Ruby), линтеры, CI | **1 300+ PR/неделю** с 0% ручного кода (100% ревью людьми) |
| **Ramp — Inspect** | **Modal VM** — зеркало локального стека (Postgres, Redis, Vite, Temporal) | Мультиплеер-агент с доступом к корп. инструментам | Slack, GitHub, Linear, Chrome; Buildkite, Sentry, Datadog, LaunchDarkly + **скриншоты/preview UI** | **30–40%+** всех смерженных PR. Сам доказывает, что код работает |
| **LangChain — Open SWE** | Облачные песочницы **E2B** (Firecracker-микроVM) или **Daytona** (облачные dev-песочницы) | Open-source граф (*LangGraph*): *Manager/Planner → Programmer → Reviewer* | GitHub Issues, Slack, Linear; `AGENTS.md`, *double texting* (правка задачи на лету) | Эталонная открытая база (`langchain-ai/open-swe`) |
| **Warp — Oz / Factories** | Облачные Docker/VM или **self-hosted воркеры** в приватной сети | BYO-harness: Claude Code, OpenAI Codex или агент Warp | Slack, Linear, GitHub/GitLab, cron, webhooks; артефакты и транскрипты | Инфраструктурный слой без lock-in на одного вендора |
| **MVP: команда 30–100 инженеров** | Готовые Docker/GitHub Actions раннеры (или E2B/Daytona с кэшем зависимостей) | Один Blueprint-скрипт (Python + `claude -p` / Codex CLI) с `max_attempts = 3` | Лейбл `agent-fix` в Linear/GitHub; обязательный прогон тестов + лимит диффа (`<= 400 LOC`) | **1–2 узких сценария** (фиксы Sentry, миграции версий) вместо «универсальной фабрики» с первого дня |

### Четыре практических паттерна из этих кейсов

- **От хрупких скриптов к семантике (Spotify):** инфраструктуру создания PR и гейтов оставили прежней — агент просто заменил AST/regex там, где нужно понимание контекста (например, миграции Java `AutoValue` → `Record`).
- **Детерминированные рельсы (Stripe Blueprints):** не просите LLM «решать», запускать ли линтер или `git push`. Критические шаги заданы обычным кодом, LLM вызывается строго в узлах рассуждения и правки кода.
- **«Докажи, что работает» (Ramp):** дайте агенту доступ к БД, логам (Sentry/Datadog) и браузерным скриншотам, иначе человек снова станет для него рантаймом.
- **Вмешательство на лету (Open SWE / Inspect):** возможность «дописать» уточнение в работающую сессию (*double texting*) экономит полный перезапуск пайплайна.

![AI-Native Software Factory](../assets/images/08-software-factory.png)
*Концептуальная схема AI-Native Software Factory: от событийных триггеров через пул изолированных песочниц и контур самопроверки к review-ready PR, AI-SRE и корпоративным шлюзам.*

---

## 3. Software Factory и Post-Deployment SRE-агенты

По данным гостевой лекции **Resolve AI** (CS146S W9a), **написание кода занимает лишь ~30% времени инженера**. Остальные **70%** — эксплуатация в продакшне, где простои обходятся компаниям Global 2000 примерно в **\$400 млрд в год**.

AI-SRE системы (**Resolve AI**, **Datadog Bits AI Agent**, **Splunk Observability Assistant**) формализуют ночной триаж инцидентов: подтверждают масштаб → проверяют **Four Golden Signals** (начиная с БД) → коррелируют с деплоями/флагами (*What Changed?*) → локализуют *blast radius* → предлагают безопасную митигацию → готовят черновик **RCA** (*Root Cause Analysis* — поиск первопричины инцидента).

**Четыре золотых сигнала для AI-SRE:**

- **Latency:** считать *отдельно* для успешных и упавших запросов (быстрые 500-ки прячут деградацию, медленные ошибки — главный тревожный сигнал).
- **Traffic:** текущий спрос (RPS, транзакции БД, активные сессии).
- **Errors:** явные (HTTP 500), неявные (неверный payload при `200 OK`) и нарушения SLO.
- **Saturation:** перегрузка пулов коннектов, CPU, IOPS, блокировок и лага репликации (система деградирует *до* 100%).

Главные метрики AI-SRE — **MTTR** (Mean Time to Repair), число вовлечённых инженеров и влияние на SLA. Качество держится на динамическом графе топологии сервисов, опоре на реальные трейсы (**evidence-based RCA**) и аудируемости гипотез.

### Границы автономии в продакшне

| Действие | Безопасный уровень | Зачем нужен guardrail |
| :--- | :--- | :--- |
| Сбор логов, метрик, трейсов, корреляция с деплоями | **Автономно** (Read-only) | Низкий риск; ускоряет первые 15 мин инцидента |
| Черновик RCA-отчёта и PR с фиксом запроса/индекса | **Автономно → Human Review** | Проходит стандартные тесты, CI и ревью |
| Откат feature flag или canary при строгом SLO-брейке | **Guardrailed Auto-Rollback** | Обратимая операция внутри детерминированного ранбука |
| Рестарт primary БД, DDL-миграции, отключение биллинга | **Только Human Approval** | Высокий blast radius и риск потери данных |

> [!WARNING]
> **Две скрытые угрозы AI-SRE:**
> 1. **Monitoring gardening:** качество RCA упирается в чистоту телеметрии. Без размеченных OpenTelemetry-спанов агент уверенно галлюцинирует поверх мусорных логов.
> 2. **Indirect Prompt Injection:** агент читает сырые ошибки, заголовки HTTP и пользовательские payload'ы — вредоносный `User-Agent` может попытаться спровоцировать вызов инструмента.

---

## 4. AI-Native команда, корпоративные шлюзы и экономика

Когда сотни сессий и тысячи фоновых агентов ходят в прод-инструменты и LLM API напрямую с ноутбуков, хаос неизбежен. Появляются два обязательных слоя платформы: **Enterprise MCP Portal** и **LLM / GenAI Gateway**.

### Enterprise MCP Portal (референс Cloudflare)

В архитектуре *Scaling MCP adoption* Cloudflare закрывает хаос MCP через Zero Trust:

- **Единый вход (MCP Server Portals):** вместо 40 случайных endpoint'ов агенты идут через **Cloudflare Access** (SSO, MFA, device posture) с *Enterprise-Managed Authorization (EMA)*.
- **RBAC и `WriteGuard`:** политика **default-deny** на мутации. В downstream-сервисы пробрасывается делегированный токен пользователя (`Cf-Access-Token`), чтобы приложение применяло собственный RBAC.
- **Shadow MCP & SIEM:** инспекция TLS/HTTP выявляет несанкционированные MCP-серверы; аудит *кто → какой tool → какие аргументы* стримится через Logpush в SIEM.
- **`Code Mode` для MCP:** схлопывание сотен JSON-схем всего к двум функциям — `search` и `execute` — в изолированных **V8 Worker isolates**. По данным Cloudflare, это режет токены на описания инструментов **до 94%**.

### Uber Engineering: Omni MCP и урок «годовой бюджет за 4 месяца»

- **Платформа:** Uber построил **GenAI Gateway** (Go-прокси с роутингом, PII-редакцией и атрибуцией) и **Omni MCP** — компактные мета-инструменты (`discover_server`, `discover_tools`, `get_tool_schema`) плюс **Response Projection** (обрезка лишних полей JSON до попадания в контекст).
- **Кризис бюджета (апрель 2026):** после массового раскатывания Claude Code (~95% вовлечённость) и внутренних лидербордов, непреднамеренно стимулировавших *«tokenmaxxing»*, CTO Uber Praveen Neppalli Naga подтвердил, что **годовой AI-бюджет сгорел за 4 месяца**. В отличие от фиксированной seat-лицензии, агентный кодинг — переменный OpEx порядка **\$500–\$2 000 на инженера в месяц**.
- **Управляемые дефолты:** потолок **\$1 500/мес на инженера на инструмент**, авто-компактификация на **400K токенов**, reasoning *medium* вместо *high* и ограничение стартового набора MCP-инструментов.

> [!TIP]
> **Ловушка mid-session model routing.** Переключение с дорогой модели на дешёвую посреди длинного диалога инвалидирует кэш префикса (**cold-cache prefill**): новая модель заново пересчитывает все ходы `1…k` по полной цене. **Маршрутизируйте по сложности на старте сессии или отдельного саб-агента**, а не в середине переписки.

### Software Taste: что остаётся за человеком

В fireside-чате CS329Z **Andrew Ng** подчёркивает: агенты быстро забирают **верифицируемые задачи** (спецификация → код → зелёный тест). Ценность смещается в **субъективное суждение**: какую задачу вообще решать, где провести границы сервисов, какие инварианты заложить и как собрать evals. Организационная перестройка команд под AI-native разработку займёт около **десятилетия**.

---

## 5. Взгляд вперёд: проактивные агенты (GUM, NAP, OpenClaw)

Фоновые агенты пока **реактивны** (ждут тикет или алерт). В лекции CS329Z L19 (*Proactive Agents*, Diyi Yang) показан следующий рубеж — **always-on проактивные агенты** (*OpenClaw*, Perplexity Computer, Gemini Spark, Claude Duet), развивающие классические идеи *mixed-initiative* систем (оценка вероятности реальной цели пользователя $p = p(G \mid E)$ при наблюдаемых событиях $E$).

Ключевые инженерные результаты, важные для бэкенд-архитектора:

- **Модель пользователя и математика прерываний (`GUM / GUMBO`, UIST 2025):** LLM строит структурированные факты о пользователе с калибровкой уверенности (на **3 600 письмах от 18 участников** — точность **76,2%**; на тесте подсказок **46%** оценены $\ge 5/7$, **10%** — `7/7`). Чтобы не превратиться в раздражающую «Скрепку», агент прерывает человека только при положительной ожидаемой полезности:
  $$P(\tau) > \frac{C_{\text{FP}}}{B + C_{\text{FP}} + C_{\text{FN}}}$$
  где $P(\tau)$ — уверенность, что подсказка полезна; $B$ — выгода; $C_{\text{FP}}$ — цена ложного прерывания (огромна во время дебаггинга!); $C_{\text{FN}}$ — цена пропущенной помощи.
- **Предсказание следующего действия (`NAP / LongNAP`, COLM 2026):** на датасете **NAPsack** (1 800 ч экрана, 1,9 млн скриншотов, 360K действий) длинный контекст с ретривалом улучшил предсказание на **39,4%**.
- **Двухагентный локальный рантайм (`Coco`, NVIDIA Labs):** разделение дешёвого *Observer* и тяжёлого *Execution*-агента подняло macro-F1 тайминга с **0,199 до 0,515 (2,59×, $N = 10$)**. При запуске **Qwen3.5-35B-A3B-FP8 на DGX Spark** пропуск неизменённых кадров и стабильный префикс снизили **TTFT** (*Time To First Token* — время до первого токена) с **1,75 с до 0,94 с**, а **KV-cache hit rate** (долю токенов префикса, взятых из кэша без пересчёта) подняли с **26,7% до 45,2%**.
- **Шесть рисков приватности:** *contextual privacy* (перенос фактов между контекстами), непрерывное наблюдение, данные **третьих лиц** (*bystander data* — нужна авто-редакция), чувствительные выводы (только opt-in), несанкционированный шаринг (нужен confirm) и prompt injection из писем/чатов.

> [!NOTE]
> Открытый вопрос архитектуры проактивных систем: **«Чей это агент?»** У локальных связок вроде `OpenClaw` / `Coco` стимулы совпадают с вашими, тогда как платформенный ассистент может оптимизировать удержание или продажи.

---

## Практический разбор: архитектура и код

### 1. Гибридный Blueprint для фонового агента (Python)

Детерминированные шаги (линт, типы, подсчёт диффа, условный UI-превью) оборачивают ограниченный цикл агента. Важная деталь: **`git diff --numstat` игнорирует новые (untracked) файлы**, поэтому перед подсчётом выполняем `git add -N .` (intent-to-add без стейджинга содержимого).

```python
from dataclasses import dataclass, field
from typing import Protocol

UI_EXTENSIONS = (".tsx", ".jsx", ".vue", ".svelte", ".css", ".scss", ".html")


class Sandbox(Protocol):
    def run(self, cmd: str) -> tuple[int, str]: ...
    def capture_ui_preview(self) -> str: ...  # Скриншот / live preview


class AgentLoop(Protocol):
    def fix(self, task: str, feedback: str) -> None: ...


@dataclass
class ProofBundle:
    tests_passed: bool
    lint_passed: bool
    diff_lines: int
    attempts: int
    artifacts: list[str] = field(default_factory=list)


def run_minion_blueprint(
    task: str,
    sandbox: Sandbox,
    agent: AgentLoop,
    max_attempts: int = 3,
    max_diff_lines: int = 400,
) -> tuple[str, ProofBundle]:
    """Гибридный пайплайн в духе Stripe Minions + Ramp Inspect."""
    feedback = ""
    artifacts: list[str] = []
    diff_lines = 0

    for attempt in range(1, max_attempts + 1):
        # 1. Агентный узел: только правка кода
        agent.fix(task=task, feedback=feedback)

        # 2. Детерминированные узлы: линт, типы, тесты
        lint_rc, lint_out = sandbox.run("ruff check . && mypy src/")
        test_rc, test_out = sandbox.run("pytest -q --maxfail=3")

        # Важно: git add -N . делает новые untracked-файлы видимыми для git diff --numstat
        sandbox.run("git add -N .")
        _, diff_stat = sandbox.run("git diff --numstat")
        changed_paths: list[str] = []
        diff_lines = 0
        for line in diff_stat.splitlines():
            parts = line.split("\t")
            if len(parts) >= 3:
                added, deleted, path = parts[0], parts[1], parts[2]
                changed_paths.append(path)
                if added.isdigit() and deleted.isdigit():
                    diff_lines += int(added) + int(deleted)

        if lint_rc == 0 and test_rc == 0:
            # 3. Защита от «раздутого» PR (review bottleneck guard)
            if diff_lines > max_diff_lines:
                return "ESCALATE_LARGE_DIFF", ProofBundle(
                    True, True, diff_lines, attempt, artifacts
                )
            # Скриншот снимаем только если реально тронуты UI-файлы
            if any(p.endswith(UI_EXTENSIONS) or p.startswith("frontend/") for p in changed_paths):
                artifacts.append(sandbox.capture_ui_preview())
            return "OPEN_REVIEW_READY_PR", ProofBundle(
                True, True, diff_lines, attempt, artifacts
            )

        feedback = f"Attempt {attempt} failed.\nLINT:\n{lint_out[-1500:]}\nTEST:\n{test_out[-2500:]}"

    return "ESCALATE_TO_HUMAN", ProofBundle(False, False, diff_lines, max_attempts, artifacts)
```

### 2. Шлюз прерываний GUMBO (Python)

Отдельный примитив для проактивных уведомлений (высокий `cost_fp` защищает поток разработчика):

```python
def should_interrupt(
    p_useful: float,
    benefit: float = 1.0,
    cost_fp: float = 4.0,   # В глубоком фокусе цена ложного пинга высока
    cost_fn: float = 0.5,
) -> bool:
    """Формула ожидаемой полезности GUMBO: прерывать только при E[U_int] > E[U_silent]."""
    e_interrupt = p_useful * benefit + (1.0 - p_useful) * (-cost_fp)
    e_silent = p_useful * (-cost_fn)
    return e_interrupt > e_silent
```

### 3. Политика корпоративного LLM/MCP Gateway (YAML)

```yaml
gateway:
  name: corp-ai-gateway
  defaults:
    # Управляемые дефолты по мотивам кейса Uber (апрель 2026)
    auto_compaction_tokens: 400000
    reasoning_effort: "medium"
    routing_policy: "per-session"       # Не меняем модель посреди сессии (prefix cache!)
    startup_mcp_mode: "omni-discovery"  # Мета-инструменты вместо дампа всех схем

  budgets:
    per_engineer_monthly_usd: 1500
    hard_cap_action: "downgrade_or_block_with_escalation"
    attribution_tags: ["team_id", "repo", "trigger_type", "pr_id"]

  models:
    background_migrations: "sonnet-class"
    simple_ci_lint_fix: "fast-small-class"
    architecture_review: "frontier-reasoning-class"

mcp_portal:
  auth: "sso-mfa-device-posture"        # Аналог Cloudflare Access + EMA
  shadow_mcp_detection: "block_and_alert"
  write_guard:
    default_policy: "deny"
    allow_read: ["github", "datadog", "sentry", "launchdarkly"]
    require_human_approval:
      - "db_execute_ddl"
      - "k8s_restart_primary"
      - "prod_deploy_promote"
  audit_sink: "siem-logpush"
```

---

## Подводные камни, trade-offs и режимы отказа

| Режим отказа | Как проявляется | Митигация |
| :--- | :--- | :--- |
| **PR Review Flood (AI Slop)** | Агенты открывают 50 PR/день, ревьюеры выгорают и жмут *LGTM* | Жёсткие пороги CI, лимит `max_diff_lines`, обязательный `ProofBundle`, трекинг *revert rate* |
| **Open-Loop Hallucination** | Агент пишет «готово», не запустив миграцию или тесты | Зеркальные песочницы (Modal/EC2/E2B) + запрет на PR при красном прогоне |
| **Tokenmaxxing & Budget Burn** | Ретрай-лупы и лидерборды по токенам сжигают бюджет | Per-engineer caps, `max_attempts`, авто-компактификация, KPI по **смерженным PR** |
| **Cold-Cache Model Routing** | Смена модели посреди сессии удваивает счёт за prefill | Роутинг на старте задачи или в изолированного саб-агента |
| **Shadow MCP & лишние права** | Неаудируемые личные MCP; агент лезет в прод-БД | Единый MCP Portal, default-deny `WriteGuard`, делегированные токены, аудит |
| **Prompt Injection через логи** | Вредоносный stack trace дёргает инструмент AI-SRE | Read-only по умолчанию, изоляция недоверенных строк, human approval на мутации |
| **Alert / Proactive Fatigue** | Агент дёргает каждые 5 мин — его выключают в первый день | Порог ожидаемой полезности GUMBO с высоким $C_{\text{FP}}$ в состоянии потока |

---

## Ключевые выводы (Cheat Sheet)

- **Побеждает платформа, а не промпт.** Spotify (Backstage), Stripe (EC2 devboxes / Sorbet) и Ramp (Modal VMs) доказали: потолок флота задают тесты, типы, песочницы и CI. Команде на 30–100 человек лучше начать с MVP из 1–2 узких сценариев.
- **Гибридная оркестрация (Blueprints) бьёт чистый `ReAct`.** Оборачивайте LLM-шаги в детерминированный код (`max_attempts`, подсчёт диффа с `git add -N .`, условные скриншоты UI, эскалация при провале).
- **«Prove your work» спасает ревью.** Прикладывайте к PR логи, тесты и телеметрию, а не сырой дифф.
- **70% работы — эксплуатация.** AI-SRE ускоряет сбор evidence по четырём золотым сигналам и снижает MTTR, но требует чистого OpenTelemetry и жёстких границ human approval.
- **Агентный кодинг — переменный OpEx.** Централизуйте доступ через **Enterprise MCP Portal** (`WriteGuard`, `Code Mode` / `Omni MCP`) и **LLM Gateway** (бюджеты, авто-компактификация, роутинг по сессиям).
- **Проактивность — это калибровка тайминга и приватности.** Порог $P(\tau) > \frac{C_{\text{FP}}}{B + C_{\text{FP}} + C_{\text{FN}}}$, разделение *Observer / Execution* и редакция *bystander data*.
- **Главная ценность Senior-инженера — Software Taste.** Выбор задачи, инварианты архитектуры, evals и орг-трансформация команды.

---

## Первоисточники и что почитать дальше

- **Spotify Engineering (Honk Series):**
  - [1,500+ PRs Later: Spotify's Journey with Our Background Coding Agent (Part 1)](https://engineering.atspotify.com/2025/11/spotifys-background-coding-agent-part-1)
  - [Background Coding Agents: Context Engineering (Part 2)](https://engineering.atspotify.com/2025/11/background-coding-agents-context-engineering)
  - [Predictable Results Through Strong Feedback Loops (Part 3)](https://engineering.atspotify.com/2025/12/background-coding-agents-predictable-results-through-strong-feedback-loops)
  - [Supercharging Downstream Consumer Dataset Migrations (Part 4)](https://engineering.atspotify.com/2026/04/background-coding-agents-supercharging-downstream-consumer-dataset-migrations)
- **Stripe Dev Blog:**
  - [Minions: Stripe's one-shot, end-to-end coding agents (Part 1)](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents)
  - [Minions: Stripe's one-shot, end-to-end coding agents (Part 2)](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2)
- **Ramp Builders & Open Source Factories:**
  - [Ramp: Why We Built Our Background Agent (Inspect)](https://builders.ramp.com/post/why-we-built-our-background-agent)
  - [LangChain Open SWE (GitHub)](https://github.com/langchain-ai/open-swe)
  - [Warp: Introducing Oz — Orchestration Platform for Cloud Agents](https://www.warp.dev/blog/introducing-oz-the-orchestration-platform-for-cloud-agents)
  - [Warp: Introducing Warp Factories](https://www.warp.dev/blog/introducing-warp-factories-open-flexible-infrastructure-for-building-your-software-factory)
- **Enterprise MCP, Gateways и FinOps:**
  - [Cloudflare: Scaling MCP Adoption (Enterprise Reference Architecture)](https://blog.cloudflare.com/enterprise-mcp/)
  - Uber Engineering: *GenAI Gateway* и *Designing MCP Gateway (Omni MCP)* (`uber.com/blog`)
- **Проактивные агенты (CS329Z L19):**
  - [OpenClaw on Demand (Hugging Face Blog)](https://huggingface.co/blog/chansung/openclaw-on-demand)
  - [Anthropic: Building Always-On Agents](https://claude.com/resources/articles/building-always-on-agents)
  - [Coco: Collaborative Agents (GitHub)](https://github.com/collaborative-agents/coco) и [Deep Personalization (NVIDIA Labs)](https://nvlabs.github.io/deep-personalization/)
  - Shaikh et al. (UIST 2025): *Creating General User Models from Computer Use* (GUM / GUMBO); Shaikh et al. (COLM 2026): *Learning Next Action Predictors from Human-Computer Interaction* (NAP / LongNAP).
- **AI DevOps & SRE:** материалы гостевой лекции Resolve AI (CS146S Fall 2025, W9a, [themodernsoftware.dev](https://themodernsoftware.dev/)).
